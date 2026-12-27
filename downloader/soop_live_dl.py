#!/usr/bin/env python3
"""SOOP 直播从头下载命令行工具（基于 Catch/fVOD 归档 + FFmpeg 无损封装）。"""

from __future__ import annotations

import argparse
from pathlib import Path
import subprocess
import sys
import time

import requests

# Ensure sibling package `soop_dl` is importable regardless of cwd.
_SCRIPT_DIR = Path(__file__).resolve().parent
if str(_SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(_SCRIPT_DIR))

from soop_dl.auth import AuthError, create_session, has_soop_login_cookie, load_auth_into_session
from soop_dl.downloader import DownloadError, ProgressSnapshot, SoopLiveDownloader
from soop_dl.hls_parser import PlaylistError
from soop_dl.soop_api import (
    CatchUnavailableError,
    LoginRequiredError,
    SoopApiError,
    fetch_broadcast_info,
    fetch_catch_archive,
    fetch_live_hls_url,
    parse_soop_target,
)
from soop_dl.utils import (
    build_default_output_path,
    configure_console,
    find_ffmpeg,
    format_bytes,
    format_duration,
)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="soop_live_dl",
        description="从开播头开始下载正在直播的 SOOP 直播，追上进度后持续追录并无损封装为 MP4/MKV。",
    )
    parser.add_argument("url", help="SOOP 直播链接或主播 ID，例如 https://play.sooplive.com/gosegu2/299563851")

    auth = parser.add_argument_group("登录凭证（SOOP Catch 归档接口需要登录）")
    auth.add_argument("--cookie", help="原始 Cookie 请求头字符串（也可通过环境变量 SOOP_COOKIE 传入）")
    auth.add_argument("--cookies", help="Netscape cookies.txt 或单行 k=v Cookie 文件路径")
    auth.add_argument(
        "--cookies-from-browser",
        choices=("chrome", "edge", "firefox", "brave", "whale"),
        help="从本地浏览器读取 SOOP Cookie",
    )
    auth.add_argument("-u", "--username", help="SOOP 账号（也可通过环境变量 SOOP_USER 传入）")
    auth.add_argument("-p", "--password", help="SOOP 密码（也可通过环境变量 SOOP_PASS 传入）")
    auth.add_argument("--save-cookies", help="登录后将 Cookie 保存为 cookies.txt 路径")

    opts = parser.add_argument_group("下载选项")
    opts.add_argument("-o", "--output", help="输出文件路径或目录（默认保存至当前目录）")
    opts.add_argument("--format", dest="container", choices=("mp4", "mkv"), default="mp4", help="输出容器格式（默认 mp4）")
    opts.add_argument(
        "-q",
        "--quality",
        default="best",
        help="清晰度：best / original / 1440p / 1080p / 720p / 540p / 360p（默认 best）",
    )
    opts.add_argument("-w", "--workers", type=int, default=12, help="并发下载分片线程数（默认 12）")
    opts.add_argument("--poll-interval", type=float, default=10.0, help="追录轮询间隔秒数（默认 10）")
    opts.add_argument("--snapshot", action="store_true", help="仅下载开播至今已生成的归档，完成后立即退出")
    opts.add_argument("--info-only", action="store_true", help="仅查看直播与 Catch 归档信息，不下载")
    opts.add_argument("--no-resume", action="store_true", help="忽略已有断点，从头重新下载")
    opts.add_argument("--keep-temp", action="store_true", help="封装完成后保留临时分片目录")
    opts.add_argument("--room-password", default="", help="密码房访问密码")
    opts.add_argument("--proxy", help="显式代理地址，例如 http://127.0.0.1:7890")
    opts.add_argument(
        "--fallback-live",
        action="store_true",
        help="当 Catch 归档不可用时，回退为从当前直播边缘录制（无法包含开播前内容）",
    )
    opts.add_argument("--idle-timeout", type=float, default=600.0, help="无新分片最长等待秒数（默认 600）")
    opts.add_argument("--no-progress", action="store_true", help="使用纯文本进度输出")
    opts.add_argument("-v", "--verbose", action="store_true", help="输出调试日志")
    return parser


def _print_broadcast_info(info, auth_label: str, logged_in: bool) -> None:
    status = "直播中" if info.is_live else f"未直播 ({info.message})"
    print(f"主播: {info.bj_nick} ({info.bj_id})")
    print(f"场次编号: {info.broad_no or '未知'}")
    print(f"标题: {info.title or '(无标题)'}")
    print(f"状态: {status}")
    if info.is_live:
        print(f"已播时长: {format_duration(info.btime)} | 分辨率: {info.resolution or '未知'}")
    print(f"鉴权来源: {auth_label} ({'已含登录凭证' if logged_in else '未登录'})")


def _record_live_fallback(session, info, output_path: Path, quality: str, room_password: str) -> int:
    ffmpeg = find_ffmpeg()
    hls_url = fetch_live_hls_url(session, info, quality=quality, room_password=room_password)
    print(f"回退至实时流边缘录制 -> {output_path}")
    print("提示: 此模式无法回溯开播前内容。按 q 或 Ctrl+C 停止录制。")
    cmd = [
        ffmpeg,
        "-y",
        "-hide_banner",
        "-loglevel",
        "warning",
        "-headers",
        f"Referer: https://play.sooplive.com/{info.bj_id}\r\nOrigin: https://play.sooplive.com\r\n",
        "-i",
        hls_url,
        "-c",
        "copy",
    ]
    if output_path.suffix.lower() == ".mp4":
        cmd += ["-movflags", "+faststart"]
    cmd.append(str(output_path))
    try:
        proc = subprocess.run(cmd)
        return proc.returncode
    except KeyboardInterrupt:
        return 0


def _make_progress_renderer(use_rich: bool):
    if use_rich and sys.stdout.isatty():
        try:
            from rich.progress import BarColumn, Progress, SpinnerColumn, TextColumn, TimeElapsedColumn

            progress = Progress(
                SpinnerColumn(),
                TextColumn("[bold cyan]{task.fields[phase]}[/]"),
                BarColumn(),
                TextColumn("{task.completed}/{task.total} 段"),
                TextColumn("[green]{task.fields[dur]}[/]"),
                TextColumn("[magenta]{task.fields[size]}[/]"),
                TextColumn("[yellow]{task.fields[speed]}[/]"),
                TimeElapsedColumn(),
                transient=False,
            )
            task_id = progress.add_task(
                "dl",
                total=1,
                phase="初始化",
                dur="00:00:00 / 00:00:00",
                size="0 B",
                speed="-",
            )
            progress.start()

            def _update(snap: ProgressSnapshot) -> None:
                progress.update(
                    task_id,
                    completed=snap.segments_done,
                    total=max(1, snap.segments_total),
                    phase=snap.phase,
                    dur=f"{format_duration(snap.duration_done)} / {format_duration(snap.duration_total)}",
                    size=format_bytes(snap.bytes_done),
                    speed=f"{format_bytes(int(snap.speed_bps))}/s" if snap.speed_bps > 0 else "-",
                )

            return _update, progress.stop, progress.console.print
        except ImportError:
            pass

    last_print = [0.0]
    import time

    def _plain_update(snap: ProgressSnapshot) -> None:
        now = time.monotonic()
        if now - last_print[0] < 1.5 and snap.segments_done < snap.segments_total:
            return
        last_print[0] = now
        speed = f"{format_bytes(int(snap.speed_bps))}/s" if snap.speed_bps > 0 else "-"
        print(
            f"[{snap.phase}] {snap.segments_done}/{snap.segments_total} 段 | "
            f"{format_duration(snap.duration_done)} / {format_duration(snap.duration_total)} | "
            f"{format_bytes(snap.bytes_done)} | {speed}",
            flush=True,
        )

    return _plain_update, (lambda: None), (lambda msg: print(msg, flush=True))


def main(argv: list[str] | None = None) -> int:
    configure_console()
    args = build_parser().parse_args(argv)

    try:
        target = parse_soop_target(args.url)
    except ValueError as exc:
        print(f"参数错误: {exc}", file=sys.stderr)
        return 2

    auto_cookies_file = args.cookies
    if (
        not auto_cookies_file
        and not args.cookie
        and not args.cookies_from_browser
        and not (args.username and args.password)
    ):
        for candidate in (Path.cwd() / "cookies.txt", _SCRIPT_DIR / "cookies.txt"):
            if candidate.is_file():
                auto_cookies_file = str(candidate)
                break

    session = create_session(proxy=args.proxy, pool_size=max(24, args.workers * 2))
    try:
        auth_label = load_auth_into_session(
            session,
            cookie_str=args.cookie,
            cookies_file=auto_cookies_file,
            cookies_from_browser=args.cookies_from_browser,
            username=args.username,
            password=args.password,
            save_cookies_path=args.save_cookies,
        )
    except AuthError as exc:
        print(f"鉴权错误: {exc}", file=sys.stderr)
        return 1

    info = None
    for attempt in range(3):
        try:
            info = fetch_broadcast_info(
                session,
                target.bj_id,
                broad_no=target.broad_no,
                room_password=args.room_password,
            )
            break
        except (SoopApiError, requests.RequestException) as exc:
            if attempt + 1 < 3:
                print(f"查询直播信息波动 ({exc})，2s 后重试...", file=sys.stderr)
                time.sleep(2.0)
            else:
                print(f"查询直播信息失败: {exc}", file=sys.stderr)
                return 1
    assert info is not None

    _print_broadcast_info(info, auth_label, has_soop_login_cookie(session))

    if not info.broad_no:
        print("未获取到场次编号 (broad_no)，主播可能未开播。", file=sys.stderr)
        return 1

    if args.info_only:
        try:
            catch_info = fetch_catch_archive(session, info.bj_id, info.broad_no)
            print("Catch 归档: 可用")
            print(f"  开播归档时间: {catch_info.file_start or '未知'}")
            print(f"  当前归档时长: {format_duration(catch_info.total_duration)}")
            print(f"  归档状态: start={catch_info.start_status} end={catch_info.end_status}")
            print(f"  播放列表: {catch_info.playlist_url}")
            return 0
        except LoginRequiredError as exc:
            print(f"Catch 归档: {exc}")
            return 0
        except CatchUnavailableError as exc:
            print(f"Catch 归档: 不可用 ({exc})")
            return 0

    catch_info = None
    for attempt in range(3):
        try:
            catch_info = fetch_catch_archive(session, info.bj_id, info.broad_no)
            break
        except LoginRequiredError as exc:
            print(f"\n错误: {exc}", file=sys.stderr)
            return 1
        except (CatchUnavailableError, requests.RequestException) as exc:
            if attempt + 1 < 3 and isinstance(exc, requests.RequestException):
                print(f"查询 Catch 归档波动 ({exc})，2s 后重试...", file=sys.stderr)
                time.sleep(2.0)
                continue
            if args.fallback_live and info.is_live:
                print(f"\n警告: Catch 归档不可用 ({exc})，启用 --fallback-live。", file=sys.stderr)
                out = build_default_output_path(args.output, info, None, args.container)
                return _record_live_fallback(session, info, out, args.quality, args.room_password)
            print(
                f"\n错误: Catch 归档不可用 ({exc})。"
                "\n提示: 若需从当前时刻开始录制（不含开播前内容），可附加 --fallback-live。",
                file=sys.stderr,
            )
            return 1
    assert catch_info is not None

    output_path = build_default_output_path(args.output, info, catch_info, args.container)
    print(f"输出文件: {output_path}")
    print(f"模式: {'仅下载至今归档 (--snapshot)' if args.snapshot else '从头追赶并持续追录'}")

    on_progress, stop_progress, log_fn = _make_progress_renderer(not args.no_progress)
    downloader = SoopLiveDownloader(
        session=session,
        info=info,
        output_path=output_path,
        quality=args.quality,
        workers=args.workers,
        poll_interval=args.poll_interval,
        follow=not args.snapshot,
        resume=not args.no_resume,
        keep_temp=args.keep_temp,
        idle_timeout=args.idle_timeout,
        room_password=args.room_password,
        on_progress=on_progress,
        log=log_fn,
        verbose=args.verbose,
    )
    try:
        final_path = downloader.run(initial_catch=catch_info)
        stop_progress()
        size_str = format_bytes(final_path.stat().st_size) if final_path.exists() else "未知"
        print(f"\n完成: {final_path} ({size_str})")
        return 0
    except KeyboardInterrupt:
        stop_progress()
        print(f"\n已强制退出。断点数据保留在: {downloader.work_dir}（重新运行相同命令可继续）", file=sys.stderr)
        return 130
    except (DownloadError, SoopApiError, PlaylistError, RuntimeError) as exc:
        stop_progress()
        print(f"\n失败: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
