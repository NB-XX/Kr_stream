"""RFC 8216 HLS playlist parser with canonical segment keys, fMP4 EXT-X-MAP, and byte-range tracking."""

from __future__ import annotations

import re
from urllib.parse import urljoin, urlparse

from .models import ByteRange, MapSegment, MediaSegment, ParsedPlaylist, VariantStream

_ATTR_RE = re.compile(r'([A-Z0-9-]+)=("([^"]*)"|[^,]*)')


class PlaylistError(RuntimeError):
    """Raised on invalid or unsupported HLS playlists."""


def canonicalize_uri(uri: str) -> str:
    """Strip ephemeral CDN host and rotating auth query parameters, keeping normalized path."""
    parsed = urlparse(uri)
    path = parsed.path or uri
    return re.sub(r"/{2,}", "/", path)


def make_segment_key(uri: str, byte_range: ByteRange | None) -> str:
    br_key = byte_range.key if byte_range is not None else "full"
    return f"{canonicalize_uri(uri)}|{br_key}"


def parse_attribute_list(raw: str) -> dict[str, str]:
    attrs: dict[str, str] = {}
    for match in _ATTR_RE.finditer(raw):
        key = match.group(1)
        value = match.group(3) if match.group(3) is not None else match.group(2).strip()
        attrs[key] = value
    return attrs


def _parse_byterange(raw: str, previous_end: int | None) -> ByteRange:
    value = raw.strip().strip('"')
    if "@" in value:
        length_s, offset_s = value.split("@", 1)
        return ByteRange(length=int(length_s), offset=int(offset_s))
    length = int(value)
    offset = 0 if previous_end is None else previous_end
    return ByteRange(length=length, offset=offset)


def parse_m3u8(text: str, base_url: str) -> ParsedPlaylist:
    lines = [line.strip() for line in text.replace("\r\n", "\n").replace("\r", "\n").split("\n")]
    is_master = any(line.startswith("#EXT-X-STREAM-INF:") for line in lines)

    if is_master:
        variants: list[VariantStream] = []
        pending_inf: dict[str, str] | None = None
        for line in lines:
            if not line:
                continue
            if line.startswith("#EXT-X-STREAM-INF:"):
                pending_inf = parse_attribute_list(line[len("#EXT-X-STREAM-INF:"):])
            elif not line.startswith("#") and pending_inf is not None:
                bw_raw = pending_inf.get("BANDWIDTH") or pending_inf.get("AVERAGE-BANDWIDTH") or "0"
                try:
                    bandwidth = int(bw_raw)
                except ValueError:
                    bandwidth = 0
                variants.append(
                    VariantStream(
                        uri=urljoin(base_url, line),
                        bandwidth=bandwidth,
                        resolution=pending_inf.get("RESOLUTION", ""),
                        name=pending_inf.get("NAME", ""),
                        codecs=pending_inf.get("CODECS", ""),
                    )
                )
                pending_inf = None
        return ParsedPlaylist(is_master=True, base_url=base_url, variants=variants)

    segments: list[MediaSegment] = []
    is_endlist = False
    target_duration = 0.0
    media_sequence = 0
    total_duration = 0.0

    current_map: MapSegment | None = None
    pending_duration: float | None = None
    pending_br_raw: str | None = None
    pending_discontinuity = False
    epoch_id = 0
    epoch_has_segments = False
    last_end_by_canonical_uri: dict[str, int] = {}
    last_uri_canonical: str | None = None

    for line in lines:
        if not line:
            continue
        if line.startswith("#EXT-X-ENDLIST"):
            is_endlist = True
        elif line.startswith("#EXT-X-TARGETDURATION:"):
            try:
                target_duration = float(line.split(":", 1)[1].strip())
            except ValueError:
                pass
        elif line.startswith("#EXT-X-MEDIA-SEQUENCE:"):
            try:
                media_sequence = int(line.split(":", 1)[1].strip())
            except ValueError:
                pass
        elif line.startswith("#EXT-X-TOTAL_DURATION:"):
            try:
                total_duration = float(line.split(":", 1)[1].strip())
            except ValueError:
                pass
        elif line.startswith("#EXT-X-KEY:"):
            attrs = parse_attribute_list(line[len("#EXT-X-KEY:"):])
            method = attrs.get("METHOD", "NONE").upper()
            if method != "NONE":
                raise PlaylistError(f"暂不支持加密的 HLS 流 (METHOD={method})。")
        elif line.startswith("#EXT-X-DISCONTINUITY"):
            if line == "#EXT-X-DISCONTINUITY":
                pending_discontinuity = True
        elif line.startswith("#EXT-X-MAP:"):
            attrs = parse_attribute_list(line[len("#EXT-X-MAP:"):])
            raw_map_uri = attrs.get("URI")
            if not raw_map_uri:
                continue
            map_uri = urljoin(base_url, raw_map_uri)
            map_br: ByteRange | None = None
            if "BYTERANGE" in attrs:
                map_br = _parse_byterange(attrs["BYTERANGE"], previous_end=0)
            map_key = make_segment_key(map_uri, map_br)
            if current_map is not None and map_key != current_map.canonical_key and epoch_has_segments:
                pending_discontinuity = True
            current_map = MapSegment(uri=map_uri, canonical_key=map_key, byte_range=map_br)
        elif line.startswith("#EXT-X-BYTERANGE:"):
            pending_br_raw = line.split(":", 1)[1].strip()
        elif line.startswith("#EXTINF:"):
            raw_dur = line[len("#EXTINF:"):].split(",", 1)[0].strip()
            try:
                pending_duration = float(raw_dur)
            except ValueError:
                pending_duration = 0.0
        elif not line.startswith("#"):
            if pending_duration is None:
                continue
            seg_uri = urljoin(base_url, line)
            seg_canonical_uri = canonicalize_uri(seg_uri)
            seg_br: ByteRange | None = None
            if pending_br_raw is not None:
                prev_end = (
                    last_end_by_canonical_uri.get(seg_canonical_uri)
                    if seg_canonical_uri == last_uri_canonical
                    else None
                )
                seg_br = _parse_byterange(pending_br_raw, prev_end)
                last_end_by_canonical_uri[seg_canonical_uri] = seg_br.offset + seg_br.length
                last_uri_canonical = seg_canonical_uri
            else:
                last_uri_canonical = seg_canonical_uri

            is_disc = False
            if pending_discontinuity and epoch_has_segments:
                epoch_id += 1
                is_disc = True
            pending_discontinuity = False

            segments.append(
                MediaSegment(
                    index=media_sequence + len(segments),
                    uri=seg_uri,
                    canonical_key=make_segment_key(seg_uri, seg_br),
                    duration=pending_duration,
                    byte_range=seg_br,
                    init_map=current_map,
                    discontinuity=is_disc,
                    epoch_id=epoch_id,
                )
            )
            epoch_has_segments = True
            pending_duration = None
            pending_br_raw = None

    if total_duration <= 0.0 and segments:
        total_duration = sum(s.duration for s in segments)

    return ParsedPlaylist(
        is_master=False,
        base_url=base_url,
        segments=segments,
        is_endlist=is_endlist,
        target_duration=target_duration,
        media_sequence=media_sequence,
        total_duration=total_duration,
    )


def _resolution_height(resolution: str) -> int:
    if "x" in resolution.lower():
        try:
            return int(resolution.lower().split("x", 1)[1])
        except ValueError:
            return 0
    return 0


def select_variant(variants: list[VariantStream], quality: str = "best") -> VariantStream:
    if not variants:
        raise PlaylistError("主播放列表中没有可用的清晰度变体。")

    q = (quality or "best").strip().lower()
    sorted_best = sorted(variants, key=lambda v: (_resolution_height(v.resolution), v.bandwidth), reverse=True)

    if q in ("best", "original", "max", ""):
        for v in sorted_best:
            if v.name.lower() == "original":
                return v
        return sorted_best[0]

    # Exact preset name match (e.g. hd8k, hd4k, hd, sd)
    for v in variants:
        if v.name.lower() == q:
            return v

    # Resolution height match (e.g. 1440p, 1080p, 720p, 540p, 360p)
    res_match = re.match(r"^(\d{3,4})p?$", q)
    if res_match:
        target_h = int(res_match.group(1))
        exact = [v for v in sorted_best if _resolution_height(v.resolution) == target_h]
        if exact:
            return exact[0]
        lower_or_eq = [v for v in sorted_best if 0 < _resolution_height(v.resolution) <= target_h]
        if lower_or_eq:
            return lower_or_eq[0]

    return sorted_best[0]
