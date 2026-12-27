"""Concurrent catch-up + live-tailing HLS archive downloader with crash-safe resume and FFmpeg remux."""

from __future__ import annotations

from collections.abc import Callable
from concurrent.futures import FIRST_COMPLETED, Future, ThreadPoolExecutor, wait
from dataclasses import dataclass
from pathlib import Path
import shutil
import signal
import subprocess
import threading
import time
from typing import Any
from urllib.parse import urlparse

import requests

from requests.adapters import HTTPAdapter

from .hls_parser import ParsedPlaylist, PlaylistError, parse_m3u8, select_variant
from .models import (
    BroadcastInfo,
    ByteRange,
    CatchArchiveInfo,
    DownloadState,
    MapSegment,
    MediaSegment,
    PartState,
)
from .soop_api import (
    CatchUnavailableError,
    LoginRequiredError,
    SoopApiError,
    fetch_broadcast_info,
    fetch_catch_archive,
)
from .utils import find_ffmpeg, format_bytes, format_duration

CATCH_CDN_HEADERS = {
    "Origin": "https://stbbs.sooplive.com",
    "Referer": "https://stbbs.sooplive.com/vodclip/",
}


class TokenExpiredError(RuntimeError):
    """Raised when a signed CDN URL returns 401/403/410 and requires Catch archive refresh."""


class DownloadError(RuntimeError):
    """Raised when segment download or remuxing fails unrecoverably."""


@dataclass
class ProgressSnapshot:
    phase: str
    segments_done: int
    segments_total: int
    duration_done: float
    duration_total: float
    bytes_done: int
    speed_bps: float
    message: str = ""


class SoopLiveDownloader:
    def __init__(
        self,
        session: requests.Session,
        info: BroadcastInfo,
        output_path: Path,
        *,
        quality: str = "best",
        workers: int = 12,
        poll_interval: float = 10.0,
        follow: bool = True,
        resume: bool = True,
        keep_temp: bool = False,
        idle_timeout: float = 600.0,
        room_password: str = "",
        ffmpeg_path: str | None = None,
        catch_endpoints: tuple[str, ...] | None = None,
        catch_headers: dict[str, str] | None = None,
        on_progress: Callable[[ProgressSnapshot], None] | None = None,
        log: Callable[[str], None] | None = None,
        verbose: bool = False,
        reconnect_backoff_max: float = 30.0,
    ) -> None:
        self.session = session
        self.info = info
        self.output_path = output_path
        self.quality = quality
        self.workers = max(1, int(workers))
        self.poll_interval = max(1.0, float(poll_interval))
        self.follow = follow
        self.resume = resume
        self.keep_temp = keep_temp
        self.idle_timeout = max(30.0, float(idle_timeout))
        self.room_password = room_password
        self.ffmpeg_path = ffmpeg_path or find_ffmpeg()
        self.catch_endpoints = catch_endpoints
        self.catch_headers = dict(catch_headers) if catch_headers is not None else dict(CATCH_CDN_HEADERS)
        self.on_progress = on_progress
        self.log = log or (lambda msg: print(msg, flush=True))
        self.verbose = verbose
        self.reconnect_backoff_max = max(1.0, float(reconnect_backoff_max))
        self._last_flush_count = 0
        self._active_media_url: str | None = None

        self.work_dir = self.output_path.parent / f".soop_work_{self.info.bj_id}_{self.info.broad_no}"
        self.state_path = self.work_dir / "state.json"

        self._stop_event = threading.Event()
        self._signal_count = 0
        self._speed_window_start = time.monotonic()
        self._speed_window_bytes = 0
        self._last_speed_bps = 0.0
        self._init_map_cache: dict[str, bytes] = {}
        self._state: DownloadState | None = None
        self._downloaded_keys: set[str] = set()

    def request_stop(self) -> None:
        self._stop_event.set()

    def _emit_progress(
        self,
        phase: str,
        segments_total: int,
        duration_total: float,
        message: str = "",
    ) -> None:
        if not self.on_progress or self._state is None:
            return
        self.on_progress(
            ProgressSnapshot(
                phase=phase,
                segments_done=self._state.total_segments,
                segments_total=max(segments_total, self._state.total_segments),
                duration_done=self._state.total_duration,
                duration_total=max(duration_total, self._state.total_duration),
                bytes_done=self._state.total_bytes,
                speed_bps=self._last_speed_bps,
                message=message,
            )
        )

    def _record_bytes_for_speed(self, n: int) -> None:
        self._speed_window_bytes += n
        elapsed = time.monotonic() - self._speed_window_start
        if elapsed >= 0.8:
            self._last_speed_bps = self._speed_window_bytes / elapsed
            self._speed_window_start = time.monotonic()
            self._speed_window_bytes = 0

    def _prepare_work_dir(self, catch_info: CatchArchiveInfo) -> DownloadState:
        if not self.resume and self.work_dir.exists():
            shutil.rmtree(self.work_dir, ignore_errors=True)

        self.work_dir.mkdir(parents=True, exist_ok=True)
        if self.resume and self.state_path.exists():
            state = DownloadState.load(self.state_path)
            if state.bj_id == self.info.bj_id and state.broad_no == self.info.broad_no:
                # Truncate each part file to the exact committed offset (crash safety).
                valid_parts: list[PartState] = []
                for part in state.parts:
                    part_file = self.work_dir / part.filename
                    if not part_file.exists():
                        if part.bytes_written > 0:
                            self.log(f"警告: 缺失断点文件 {part.filename}，将重新下载。")
                            shutil.rmtree(self.work_dir, ignore_errors=True)
                            self.work_dir.mkdir(parents=True, exist_ok=True)
                            return self._new_state(catch_info)
                        continue
                    actual_size = part_file.stat().st_size
                    if actual_size > part.bytes_written:
                        with part_file.open("r+b") as f:
                            f.truncate(part.bytes_written)
                    elif actual_size < part.bytes_written:
                        self.log(f"警告: 断点文件 {part.filename} 大小不足，将重新下载。")
                        shutil.rmtree(self.work_dir, ignore_errors=True)
                        self.work_dir.mkdir(parents=True, exist_ok=True)
                        return self._new_state(catch_info)
                    valid_parts.append(part)
                state.parts = valid_parts
                self._downloaded_keys = set(state.downloaded_keys)
                self.log(
                    f"检测到断点状态: 已完成 {state.total_segments} 个分片 "
                    f"({format_duration(state.total_duration)} / {format_bytes(state.total_bytes)})，继续下载..."
                )
                return state

        return self._new_state(catch_info)

    def _new_state(self, catch_info: CatchArchiveInfo) -> DownloadState:
        self._downloaded_keys = set()
        return DownloadState(
            bj_id=self.info.bj_id,
            broad_no=self.info.broad_no,
            bj_nick=self.info.bj_nick,
            title=self.info.title,
            file_start=catch_info.file_start,
            quality=self.quality,
        )

    def _fetch_text(self, url: str, timeout: float = 20.0) -> str:
        resp = self.session.get(url, headers=self.catch_headers, timeout=timeout)
        if resp.status_code in (401, 403, 410):
            raise TokenExpiredError(f"M3U8 访问受限 (HTTP {resp.status_code})")
        resp.raise_for_status()
        return resp.text

    def fetch_resolved_playlist(
        self,
        catch_info: CatchArchiveInfo,
        *,
        force_resolve: bool = False,
    ) -> ParsedPlaylist:
        if self._active_media_url and not force_resolve:
            try:
                text = self._fetch_text(self._active_media_url)
                parsed = parse_m3u8(text, base_url=self._active_media_url)
                if not parsed.is_master:
                    return parsed
                variant = select_variant(parsed.variants, self.quality)
                sub_text = self._fetch_text(variant.uri)
                self._active_media_url = variant.uri
                return parse_m3u8(sub_text, base_url=variant.uri)
            except (requests.RequestException, TokenExpiredError, PlaylistError) as exc:
                if self.verbose:
                    self.log(f"[debug] 活跃播放列表刷新失败，回退重解析 ({self._active_media_url}): {exc}")
                self._active_media_url = None

        # Always prefer media_manifest_path (full broadcast from 00:00:00) over temp playlist_url (last ~25 min).
        urls: list[str] = []
        if catch_info.manifest_url:
            urls.append(catch_info.manifest_url)
        if catch_info.playlist_url and catch_info.playlist_url not in urls:
            urls.append(catch_info.playlist_url)

        last_err: Exception | None = None
        playlist: ParsedPlaylist | None = None
        resolved_base = ""
        for url in urls:
            try:
                text = self._fetch_text(url)
                playlist = parse_m3u8(text, base_url=url)
                resolved_base = url
                break
            except (requests.RequestException, TokenExpiredError, PlaylistError) as exc:
                last_err = exc
                if self.verbose:
                    self.log(f"[debug] 读取播放列表失败 ({url}): {exc}")

        if playlist is None:
            raise last_err or DownloadError("无法读取 Catch HLS 播放列表。")

        if playlist.is_master:
            variant = select_variant(playlist.variants, self.quality)
            if self.verbose:
                self.log(
                    f"[debug] 选中清晰度: name={variant.name or 'n/a'} "
                    f"res={variant.resolution or 'n/a'} bw={variant.bandwidth}"
                )
            sub_text = self._fetch_text(variant.uri)
            self._active_media_url = variant.uri
            return parse_m3u8(sub_text, base_url=variant.uri)

        self._active_media_url = resolved_base
        return playlist

    def _reset_session_pools(self) -> None:
        """Drop stale HTTP keep-alive sockets after network drops while preserving cookies and proxies."""
        pool_size = max(24, self.workers * 2)
        for prefix in ("http://", "https://"):
            old_adapter = self.session.adapters.get(prefix)
            if old_adapter is not None:
                try:
                    old_adapter.close()
                except Exception:
                    pass
            self.session.mount(prefix, HTTPAdapter(pool_connections=pool_size, pool_maxsize=pool_size))

    def _with_cache_buster(self, url: str) -> str:
        sep = "&" if "?" in url else "?"
        return f"{url}{sep}_={int(time.time() * 1000)}"

    def _download_bytes(
        self,
        url: str,
        byte_range: ByteRange | None = None,
        max_retries: int = 5,
        timeout: float = 30.0,
    ) -> bytes:
        headers = dict(self.catch_headers)
        if byte_range is not None:
            headers["Range"] = byte_range.http_range_header

        request_url = url
        last_err: Exception | None = None
        for attempt in range(max_retries):
            if self._stop_event.is_set() and attempt > 0:
                break
            try:
                resp = self.session.get(request_url, headers=headers, timeout=timeout)
                if resp.status_code in (401, 403, 410):
                    raise TokenExpiredError(f"分片鉴权失效 (HTTP {resp.status_code}): {url}")
                if resp.status_code == 416 and byte_range is not None:
                    # SOOP CDN edges can cache a stale object length for live-growing fVOD MP4s;
                    # append a cache-busting query param to fetch the updated object from origin.
                    request_url = self._with_cache_buster(url)
                    raise requests.HTTPError(f"HTTP 416 (CDN 缓存过期，将穿透重试)", response=resp)
                if resp.status_code in (429, 500, 502, 503, 504):
                    raise requests.HTTPError(f"HTTP {resp.status_code}", response=resp)

                if byte_range is not None:
                    if resp.status_code == 206:
                        data = resp.content
                        if len(data) != byte_range.length:
                            raise DownloadError(
                                f"Byte-range 长度不匹配: 期望 {byte_range.length}, 实际 {len(data)}"
                            )
                        return data
                    if resp.status_code == 200:
                        data = resp.content
                        if len(data) == byte_range.length:
                            return data
                        if len(data) >= byte_range.offset + byte_range.length:
                            return data[byte_range.offset : byte_range.offset + byte_range.length]
                        raise DownloadError(
                            f"服务器未支持 Range 请求且响应长度不足: {len(data)}"
                        )
                resp.raise_for_status()
                data = resp.content
                content_length = resp.headers.get("Content-Length")
                if content_length is not None and not resp.headers.get("Content-Encoding"):
                    try:
                        expected_len = int(content_length)
                        if expected_len > 0 and len(data) != expected_len:
                            raise DownloadError(
                                f"响应长度不完整: 期望 {expected_len}, 实际 {len(data)}"
                            )
                    except ValueError:
                        pass
                return data
            except TokenExpiredError:
                raise
            except (requests.RequestException, DownloadError, OSError) as exc:
                last_err = exc
                if attempt + 1 < max_retries and not self._stop_event.is_set():
                    backoff = min(8.0, 0.5 * (2 ** attempt))
                    self._sleep_interruptible(backoff)

        raise DownloadError(f"分片下载失败 ({url}): {last_err}")

    def _segment_ext(self, seg: MediaSegment) -> str:
        if seg.init_map is not None:
            return ".m4s"
        path = urlparse(seg.uri).path.lower()
        if path.endswith(".m4s") or path.endswith(".mp4"):
            return ".m4s"
        return ".ts"

    def _get_init_map_bytes(self, init_map: MapSegment) -> bytes:
        cached = self._init_map_cache.get(init_map.canonical_key)
        if cached is not None:
            return cached
        data = self._download_bytes(init_map.uri, byte_range=init_map.byte_range)
        self._init_map_cache[init_map.canonical_key] = data
        return data

    def _flush_segment(self, seg: MediaSegment, data: bytes) -> None:
        assert self._state is not None
        ext = self._segment_ext(seg)
        map_key = seg.init_map.canonical_key if seg.init_map is not None else None

        current_part: PartState | None = self._state.parts[-1] if self._state.parts else None
        need_new_part = (
            current_part is None
            or seg.discontinuity
            or current_part.ext != ext
            or current_part.init_map_key != map_key
        )
        if need_new_part:
            part_idx = len(self._state.parts)
            filename = f"part_{part_idx:03d}{ext}"
            current_part = PartState(
                epoch_id=seg.epoch_id,
                ext=ext,
                filename=filename,
                init_map_key=map_key,
                init_written=False,
                bytes_written=0,
                segment_count=0,
                duration=0.0,
            )
            self._state.parts.append(current_part)

        part_path = self.work_dir / current_part.filename
        with part_path.open("ab") as f:
            if seg.init_map is not None and not current_part.init_written:
                init_bytes = self._get_init_map_bytes(seg.init_map)
                f.write(init_bytes)
                current_part.init_written = True
                current_part.bytes_written += len(init_bytes)
                self._state.total_bytes += len(init_bytes)
                self._record_bytes_for_speed(len(init_bytes))

            f.write(data)
            f.flush()

        current_part.bytes_written += len(data)
        current_part.segment_count += 1
        current_part.duration += seg.duration
        self._state.downloaded_keys.append(seg.canonical_key)
        self._downloaded_keys.add(seg.canonical_key)
        self._state.total_segments += 1
        self._state.total_duration += seg.duration
        self._state.total_bytes += len(data)
        self._record_bytes_for_speed(len(data))

    def _download_segments_ordered(
        self,
        segments: list[MediaSegment],
        total_playlist_segments: int,
        total_playlist_duration: float,
        phase: str,
    ) -> tuple[str, Exception | None]:
        """Download segments concurrently via a bounded sliding window and flush strictly in order.

        Returns ("ok", None), ("token_expired", err), or ("network_error", err).
        """
        assert self._state is not None
        self._last_flush_count = 0
        if not segments:
            return ("ok", None)

        max_in_flight = max(self.workers * 3, 24)
        max_buffer = max_in_flight * 2
        next_submit = 0
        next_flush = 0
        total_pending = len(segments)
        in_flight: dict[Future[bytes], int] = {}
        completed: dict[int, bytes] = {}
        flushed_since_save = 0
        last_save_at = time.monotonic()
        status = "ok"
        error_out: Exception | None = None

        with ThreadPoolExecutor(max_workers=self.workers) as executor:
            while next_flush < total_pending:
                while (
                    status == "ok"
                    and not self._stop_event.is_set()
                    and next_submit < total_pending
                    and len(in_flight) < max_in_flight
                    and (next_submit - next_flush) < max_buffer
                ):
                    seg = segments[next_submit]
                    fut = executor.submit(self._download_bytes, seg.uri, seg.byte_range)
                    in_flight[fut] = next_submit
                    next_submit += 1

                if not in_flight:
                    break

                done, _pending = wait(in_flight.keys(), return_when=FIRST_COMPLETED)
                for fut in done:
                    idx = in_flight.pop(fut)
                    try:
                        completed[idx] = fut.result()
                    except TokenExpiredError as exc:
                        if status == "ok":
                            status = "token_expired"
                            error_out = exc
                        for other in in_flight:
                            other.cancel()
                    except Exception as exc:
                        if status == "ok":
                            status = "network_error"
                            error_out = exc
                        for other in in_flight:
                            other.cancel()

                while next_flush in completed:
                    seg = segments[next_flush]
                    data = completed.pop(next_flush)
                    next_flush += 1
                    if seg.canonical_key in self._downloaded_keys:
                        continue
                    try:
                        self._flush_segment(seg, data)
                    except TokenExpiredError as exc:
                        status = "token_expired"
                        error_out = exc
                        for other in in_flight:
                            other.cancel()
                        break
                    except (requests.RequestException, DownloadError, OSError) as exc:
                        status = "network_error"
                        error_out = exc
                        for other in in_flight:
                            other.cancel()
                        break
                    self._last_flush_count += 1
                    flushed_since_save += 1
                    self._emit_progress(phase, total_playlist_segments, total_playlist_duration)

                now = time.monotonic()
                if flushed_since_save > 0 and (flushed_since_save >= 8 or now - last_save_at >= 2.0):
                    self._state.save(self.state_path)
                    flushed_since_save = 0
                    last_save_at = now

                if (status != "ok" or self._stop_event.is_set()) and not in_flight:
                    break

        if flushed_since_save > 0:
            self._state.save(self.state_path)

        return (status, error_out)

    def _sleep_interruptible(self, seconds: float) -> None:
        end = time.monotonic() + max(0.0, seconds)
        while not self._stop_event.is_set():
            remaining = end - time.monotonic()
            if remaining <= 0:
                return
            time.sleep(min(0.5, remaining))

    def _fetch_initial_catch(self) -> CatchArchiveInfo:
        retries = 5
        last_err: Exception | None = None
        for attempt in range(retries):
            try:
                return fetch_catch_archive(
                    self.session,
                    self.info.bj_id,
                    self.info.broad_no,
                    endpoints=self.catch_endpoints,
                )
            except LoginRequiredError:
                raise
            except (CatchUnavailableError, SoopApiError, requests.RequestException) as exc:
                last_err = exc
                if attempt + 1 < retries and not self._stop_event.is_set():
                    delay = min(15.0, 2.0 * (2 ** attempt))
                    self.log(f"获取 Catch 归档波动 ({exc})，{delay:.0f}s 后重试...")
                    self._reset_session_pools()
                    self._sleep_interruptible(delay)
        raise last_err or CatchUnavailableError("无法获取 Catch 归档。")

    def mux_parts(self) -> Path:
        assert self._state is not None
        non_empty = [p for p in self._state.parts if p.bytes_written > 0 and (self.work_dir / p.filename).exists()]
        if not non_empty:
            raise DownloadError("未下载到任何有效媒体数据，跳过封装。")

        self.output_path.parent.mkdir(parents=True, exist_ok=True)
        is_mp4 = self.output_path.suffix.lower() == ".mp4"
        cmd: list[str] = [self.ffmpeg_path, "-y", "-hide_banner", "-loglevel", "warning"]

        if len(non_empty) == 1:
            part_path = self.work_dir / non_empty[0].filename
            cmd += ["-i", str(part_path), "-c", "copy"]
        else:
            concat_path = self.work_dir / "concat.txt"
            lines = []
            for p in non_empty:
                posix = (self.work_dir / p.filename).resolve().as_posix().replace("'", "'\\''")
                lines.append(f"file '{posix}'")
            concat_path.write_text("\n".join(lines) + "\n", encoding="utf-8")
            cmd += ["-f", "concat", "-safe", "0", "-i", str(concat_path), "-c", "copy"]

        if is_mp4:
            cmd += ["-movflags", "+faststart"]
        cmd.append(str(self.output_path))

        self.log(f"正在使用 FFmpeg 无损封装 -> {self.output_path.name} ...")
        proc = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")
        if proc.returncode != 0 or not self.output_path.exists() or self.output_path.stat().st_size == 0:
            err_tail = (proc.stderr or proc.stdout or "").strip()
            raise DownloadError(
                f"FFmpeg 封装失败 (exit={proc.returncode})。原始分片已保留在 {self.work_dir}\n{err_tail}"
            )

        if not self.keep_temp:
            shutil.rmtree(self.work_dir, ignore_errors=True)

        return self.output_path

    def _install_signal_handlers(self) -> tuple[Any, Any]:
        if threading.current_thread() is not threading.main_thread():
            return (None, None)

        prev_int = signal.getsignal(signal.SIGINT)
        prev_term = signal.getsignal(signal.SIGTERM) if hasattr(signal, "SIGTERM") else None

        def _handler(signum: int, _frame: Any) -> None:
            self._signal_count += 1
            if self._signal_count == 1:
                self._stop_event.set()
                self.log("\n收到停止信号，正在完成当前写入并无损封装...（再按一次 Ctrl+C 强制退出并保留断点）")
            else:
                signal.signal(signal.SIGINT, prev_int if prev_int is not None else signal.SIG_DFL)
                raise KeyboardInterrupt

        signal.signal(signal.SIGINT, _handler)
        if hasattr(signal, "SIGTERM"):
            signal.signal(signal.SIGTERM, _handler)
        return (prev_int, prev_term)

    def _restore_signal_handlers(self, prev: tuple[Any, Any]) -> None:
        if threading.current_thread() is not threading.main_thread():
            return
        prev_int, prev_term = prev
        if prev_int is not None:
            signal.signal(signal.SIGINT, prev_int)
        if prev_term is not None and hasattr(signal, "SIGTERM"):
            signal.signal(signal.SIGTERM, prev_term)

    def run(self, initial_catch: CatchArchiveInfo | None = None) -> Path:
        catch_info = initial_catch or self._fetch_initial_catch()
        self._state = self._prepare_work_dir(catch_info)

        prev_handlers = self._install_signal_handlers()
        try:
            ended_confirm_polls = 0
            no_new_polls = 0
            idle_since: float | None = None
            grace_tail_remaining: int | None = None
            first_poll = True
            need_catch_refresh = False
            token_refresh_retries = 0
            reconnect_attempts = 0

            while not self._stop_event.is_set():
                if not first_poll and need_catch_refresh:
                    try:
                        new_catch = fetch_catch_archive(
                            self.session,
                            self.info.bj_id,
                            self.info.broad_no,
                            endpoints=self.catch_endpoints,
                        )
                        if new_catch.manifest_url != catch_info.manifest_url or new_catch.playlist_url != catch_info.playlist_url:
                            self._active_media_url = None
                        catch_info = new_catch
                        need_catch_refresh = False
                    except LoginRequiredError:
                        raise
                    except (CatchUnavailableError, SoopApiError, requests.RequestException) as exc:
                        reconnect_attempts += 1
                        delay = min(self.reconnect_backoff_max, 2.0 * (2 ** min(reconnect_attempts - 1, 4)))
                        self.log(f"网络波动/刷新 Catch 失败 ({exc})，{delay:.0f}s 后自动重连...")
                        self._reset_session_pools()
                        self._sleep_interruptible(delay)
                        no_new_polls += 1
                        if idle_since is None:
                            idle_since = time.monotonic()
                        if time.monotonic() - idle_since >= self.idle_timeout:
                            self.log("等待新归档超时，结束录制并封装已下载内容。")
                            break
                        continue
                first_poll = False

                try:
                    playlist = self.fetch_resolved_playlist(catch_info)
                except TokenExpiredError:
                    token_refresh_retries += 1
                    if token_refresh_retries > 5:
                        raise DownloadError("Catch 播放列表鉴权连续失效，已中止并保留断点。")
                    self.log("播放列表鉴权过期，立即刷新 Catch 链接...")
                    self._active_media_url = None
                    need_catch_refresh = True
                    self._sleep_interruptible(1.0)
                    continue
                except (requests.RequestException, PlaylistError) as exc:
                    reconnect_attempts += 1
                    delay = min(self.reconnect_backoff_max, 2.0 * (2 ** min(reconnect_attempts - 1, 4)))
                    self.log(f"网络波动/拉取播放列表异常 ({exc})，{delay:.0f}s 后自动重连...")
                    self._active_media_url = None
                    need_catch_refresh = True
                    self._reset_session_pools()
                    self._sleep_interruptible(delay)
                    if idle_since is None:
                        idle_since = time.monotonic()
                    if time.monotonic() - idle_since >= self.idle_timeout:
                        self.log("拉取播放列表持续失败超时，结束录制并封装已下载内容。")
                        break
                    continue

                token_refresh_retries = 0
                pending = [s for s in playlist.segments if s.canonical_key not in self._downloaded_keys]
                total_segs = len(playlist.segments)
                total_dur = playlist.total_duration or catch_info.total_duration

                if pending:
                    phase = "追赶历史归档" if len(pending) > 4 else "实时追录中"
                    self._emit_progress(phase, total_segs, total_dur)
                    dl_status, dl_err = self._download_segments_ordered(pending, total_segs, total_dur, phase)
                    if self._last_flush_count > 0:
                        no_new_polls = 0
                        ended_confirm_polls = 0
                        idle_since = None
                        reconnect_attempts = 0
                    if dl_status == "token_expired" and not self._stop_event.is_set():
                        self.log("CDN 分片鉴权过期，立即刷新 Catch 链接继续下载...")
                        self._active_media_url = None
                        need_catch_refresh = True
                        continue
                    if dl_status == "network_error" and not self._stop_event.is_set():
                        reconnect_attempts += 1
                        delay = min(self.reconnect_backoff_max, 2.0 * (2 ** min(reconnect_attempts - 1, 4)))
                        self.log(
                            f"网络波动/连接中断 ({dl_err})，{delay:.0f}s 后自动重连并从断点续传..."
                        )
                        self._reset_session_pools()
                        self._sleep_interruptible(delay)
                        if idle_since is None:
                            idle_since = time.monotonic()
                        if time.monotonic() - idle_since >= self.idle_timeout:
                            self.log("网络中断超时，已保存断点并封装已下载内容。")
                            break
                        continue
                else:
                    no_new_polls += 1
                    reconnect_attempts = 0
                    self._last_speed_bps = 0.0
                    self._speed_window_bytes = 0
                    self._speed_window_start = time.monotonic()
                    if idle_since is None:
                        idle_since = time.monotonic()

                if not self.follow:
                    self._emit_progress("历史归档完成", total_segs, total_dur)
                    break

                if self._stop_event.is_set():
                    break

                # When the active media playlist ends with #EXT-X-ENDLIST and no segments remain, check Catch for rollover/end.
                if playlist.is_endlist and not pending:
                    try:
                        refreshed = fetch_catch_archive(
                            self.session,
                            self.info.bj_id,
                            self.info.broad_no,
                            endpoints=self.catch_endpoints,
                        )
                        old_manifest_path = urlparse(catch_info.manifest_url).path
                        new_manifest_path = urlparse(refreshed.manifest_url).path
                        catch_info = refreshed
                        if new_manifest_path and new_manifest_path != old_manifest_path:
                            self._active_media_url = None
                            continue
                    except (CatchUnavailableError, SoopApiError, requests.RequestException):
                        pass

                # Check broadcast end conditions.
                if catch_info.end_status and not pending:
                    ended_confirm_polls += 1
                    if ended_confirm_polls >= 2:
                        self.log("检测到直播已结束（end_status 已确认），开始封装...")
                        break
                    self._emit_progress("确认下播收尾中", total_segs, total_dur)
                    self._sleep_interruptible(min(self.poll_interval, 5.0))
                    continue

                if grace_tail_remaining is not None:
                    if pending:
                        grace_tail_remaining = 2
                    else:
                        grace_tail_remaining -= 1
                    if grace_tail_remaining <= 0:
                        self.log("已拉取下播后最后归档分片，开始封装...")
                        break
                    self._emit_progress("收尾等待末段归档", total_segs, total_dur)
                    self._sleep_interruptible(self.poll_interval)
                    continue

                if not pending:
                    if no_new_polls % 2 == 0:
                        try:
                            live_check = fetch_broadcast_info(
                                self.session,
                                self.info.bj_id,
                                broad_no=self.info.broad_no,
                                room_password=self.room_password,
                            )
                            if not live_check.is_live or (
                                live_check.broad_no and live_check.broad_no != self.info.broad_no
                            ):
                                self.log("检测到主播已下播或切换场次，继续等待末段归档...")
                                grace_tail_remaining = 3
                                self._sleep_interruptible(self.poll_interval)
                                continue
                        except (SoopApiError, requests.RequestException):
                            pass

                    if idle_since is not None and (time.monotonic() - idle_since >= self.idle_timeout):
                        self.log(f"已连续 {int(self.idle_timeout)}s 无新分片，结束录制并封装。")
                        break

                    self._emit_progress("等待新分片", total_segs, total_dur)
                    self._sleep_interruptible(self.poll_interval)

            self._state.save(self.state_path)
            return self.mux_parts()
        finally:
            self._restore_signal_handlers(prev_handlers)
