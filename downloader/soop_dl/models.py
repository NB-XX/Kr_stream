"""Data models for SOOP broadcast, Catch archive, HLS playlists, and resume state."""

from __future__ import annotations

from dataclasses import asdict, dataclass, field
import json
import os
from pathlib import Path
from typing import Any


@dataclass(frozen=True)
class ParsedTarget:
    bj_id: str
    broad_no: str | None = None


@dataclass
class BroadcastInfo:
    bj_id: str
    broad_no: str
    bj_nick: str
    title: str
    is_live: bool
    btime: int = 0
    resolution: str = ""
    rmd: str = "https://livestream-manager.sooplive.com"
    is_password: bool = False
    is_1440p: bool = False
    subscription_only: bool = False
    view_presets: list[dict[str, Any]] = field(default_factory=list)
    raw_result: int = 0
    message: str = ""


@dataclass
class CatchArchiveInfo:
    broad_no: str
    bj_id: str
    playlist_url: str
    manifest_url: str
    media_path: str
    total_duration: float
    file_start: str
    start_status: str | None
    end_status: str | None
    idx: str
    raw: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class ByteRange:
    length: int
    offset: int

    @property
    def http_range_header(self) -> str:
        return f"bytes={self.offset}-{self.offset + self.length - 1}"

    @property
    def key(self) -> str:
        return f"{self.length}@{self.offset}"


@dataclass(frozen=True)
class MapSegment:
    uri: str
    canonical_key: str
    byte_range: ByteRange | None = None


@dataclass(frozen=True)
class MediaSegment:
    index: int
    uri: str
    canonical_key: str
    duration: float
    byte_range: ByteRange | None = None
    init_map: MapSegment | None = None
    discontinuity: bool = False
    epoch_id: int = 0


@dataclass(frozen=True)
class VariantStream:
    uri: str
    bandwidth: int
    resolution: str = ""
    name: str = ""
    codecs: str = ""


@dataclass
class ParsedPlaylist:
    is_master: bool
    base_url: str
    variants: list[VariantStream] = field(default_factory=list)
    segments: list[MediaSegment] = field(default_factory=list)
    is_endlist: bool = False
    target_duration: float = 0.0
    media_sequence: int = 0
    total_duration: float = 0.0


@dataclass
class PartState:
    epoch_id: int
    ext: str
    filename: str
    init_map_key: str | None = None
    init_written: bool = False
    bytes_written: int = 0
    segment_count: int = 0
    duration: float = 0.0


@dataclass
class DownloadState:
    bj_id: str
    broad_no: str
    bj_nick: str
    title: str
    file_start: str = ""
    quality: str = "best"
    downloaded_keys: list[str] = field(default_factory=list)
    parts: list[PartState] = field(default_factory=list)
    total_segments: int = 0
    total_duration: float = 0.0
    total_bytes: int = 0

    def save(self, path: Path) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp_path = path.with_suffix(path.suffix + ".tmp")
        payload = asdict(self)
        with tmp_path.open("w", encoding="utf-8") as f:
            json.dump(payload, f, ensure_ascii=False, indent=2)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_path, path)

    @classmethod
    def load(cls, path: Path) -> "DownloadState":
        with path.open("r", encoding="utf-8") as f:
            raw = json.load(f)
        parts = [PartState(**p) for p in raw.get("parts", [])]
        return cls(
            bj_id=raw["bj_id"],
            broad_no=str(raw["broad_no"]),
            bj_nick=raw.get("bj_nick", raw["bj_id"]),
            title=raw.get("title", ""),
            file_start=raw.get("file_start", ""),
            quality=raw.get("quality", "best"),
            downloaded_keys=list(raw.get("downloaded_keys", [])),
            parts=parts,
            total_segments=int(raw.get("total_segments", 0)),
            total_duration=float(raw.get("total_duration", 0.0)),
            total_bytes=int(raw.get("total_bytes", 0)),
        )
