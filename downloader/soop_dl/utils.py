"""Console, filesystem, formatting, and FFmpeg helper utilities."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from pathlib import Path
import re
import shutil
import sys

from .models import BroadcastInfo, CatchArchiveInfo

KST = timezone(timedelta(hours=9))
_FORBIDDEN_RE = re.compile(r'[<>:"/\\|?*\x00-\x1f]+')
_WHITESPACE_RE = re.compile(r"\s+")


def configure_console() -> None:
    """Force UTF-8 stdio with replacement errors so Korean/emoji titles never crash Windows consoles."""
    for stream_name in ("stdout", "stderr"):
        stream = getattr(sys, stream_name, None)
        if stream is not None and hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8", errors="replace")
            except (OSError, ValueError):
                pass


def sanitize_filename(name: str, max_len: int = 80) -> str:
    """Remove Windows-invalid characters and clamp length cleanly."""
    cleaned = _FORBIDDEN_RE.sub("_", name or "")
    cleaned = _WHITESPACE_RE.sub(" ", cleaned).strip(" ._")
    if len(cleaned) > max_len:
        cleaned = cleaned[:max_len].rstrip(" ._")
    return cleaned or "stream"


def format_duration(seconds: float) -> str:
    total = max(0, int(round(seconds)))
    hours, rem = divmod(total, 3600)
    minutes, secs = divmod(rem, 60)
    return f"{hours:02d}:{minutes:02d}:{secs:02d}"


def format_bytes(num_bytes: int) -> str:
    value = float(max(0, num_bytes))
    for unit in ("B", "KB", "MB", "GB", "TB"):
        if value < 1024.0 or unit == "TB":
            return f"{int(value)} B" if unit == "B" else f"{value:.2f} {unit}"
        value /= 1024.0
    return f"{value:.2f} TB"


def find_ffmpeg() -> str:
    path = shutil.which("ffmpeg")
    if not path:
        raise RuntimeError(
            "未找到 ffmpeg。请先安装 FFmpeg 并加入 PATH（Windows 可运行 winget install Gyan.FFmpeg）。"
        )
    return path


def find_ffprobe() -> str | None:
    return shutil.which("ffprobe")


def _extract_date_prefix(catch_info: CatchArchiveInfo | None, btime: int) -> str:
    if catch_info and catch_info.file_start:
        match = re.match(r"(\d{4})-(\d{2})-(\d{2})", catch_info.file_start.strip())
        if match:
            return "".join(match.groups())
    if btime > 0:
        start_dt = datetime.now(tz=KST) - timedelta(seconds=btime)
        return start_dt.strftime("%Y%m%d")
    return datetime.now(tz=KST).strftime("%Y%m%d")


def build_default_output_path(
    output_arg: str | None,
    info: BroadcastInfo,
    catch_info: CatchArchiveInfo | None,
    container: str,
) -> Path:
    ext = container.lstrip(".").lower() or "mp4"
    if output_arg:
        candidate = Path(output_arg)
        if candidate.suffix.lower() in {".mp4", ".mkv", ".ts"} and not candidate.is_dir():
            candidate.parent.mkdir(parents=True, exist_ok=True)
            return candidate
        target_dir = candidate
    else:
        target_dir = Path.cwd()

    target_dir.mkdir(parents=True, exist_ok=True)
    date_prefix = _extract_date_prefix(catch_info, info.btime)
    safe_bj = sanitize_filename(info.bj_id, max_len=32)
    safe_bno = sanitize_filename(info.broad_no, max_len=24)
    safe_title = sanitize_filename(info.title, max_len=64)
    filename = f"{date_prefix}_{safe_bj}_{safe_bno}_{safe_title}.{ext}"
    return target_dir / filename
