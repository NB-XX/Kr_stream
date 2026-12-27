from __future__ import annotations

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
from urllib.parse import urlparse

_DOWNLOADER_DIR = Path(__file__).resolve().parent.parent
if str(_DOWNLOADER_DIR) not in sys.path:
    sys.path.insert(0, str(_DOWNLOADER_DIR))

from soop_dl.auth import create_session
from soop_dl.downloader import SoopLiveDownloader
from soop_dl.hls_parser import parse_m3u8, select_variant
from soop_dl.models import BroadcastInfo, DownloadState, PartState
from soop_dl.soop_api import parse_soop_target
from soop_dl.utils import find_ffmpeg, find_ffprobe


class TestTargetAndParser(unittest.TestCase):
    def test_parse_soop_target(self) -> None:
        self.assertEqual(
            parse_soop_target("https://play.sooplive.com/gosegu2/299563851"),
            parse_soop_target("https://play.sooplive.co.kr/gosegu2/299563851"),
        )
        t1 = parse_soop_target("https://play.sooplive.com/gosegu2/299563851")
        self.assertEqual(t1.bj_id, "gosegu2")
        self.assertEqual(t1.broad_no, "299563851")

        t2 = parse_soop_target("https://play.sooplive.com/gosegu2")
        self.assertEqual(t2.bj_id, "gosegu2")
        self.assertIsNone(t2.broad_no)

        t3 = parse_soop_target("https://ch.sooplive.com/jingburger1")
        self.assertEqual(t3.bj_id, "jingburger1")
        self.assertIsNone(t3.broad_no)

        t4 = parse_soop_target("https://play.afreecatv.com/lilpa0309/123456")
        self.assertEqual(t4.bj_id, "lilpa0309")
        self.assertEqual(t4.broad_no, "123456")

        t5 = parse_soop_target("gosegu2")
        self.assertEqual(t5.bj_id, "gosegu2")
        self.assertIsNone(t5.broad_no)

        with self.assertRaises(ValueError):
            parse_soop_target("")
        with self.assertRaises(ValueError):
            parse_soop_target("https://example.com/foo/bar")

    def test_hls_parser_master_and_quality_selection(self) -> None:
        master = """#EXTM3U
#EXT-X-VERSION:6
#EXT-X-INDEPENDENT-SEGMENTS
#EXT-X-STREAM-INF:NAME="hd",BANDWIDTH=1000000,RESOLUTION=960x540,CODECS="avc1.640020,mp4a.40.2"
../REGL_1000k.mp4/manifest.m3u8?cv=v1&ut=1
#EXT-X-STREAM-INF:NAME="hd4k",BANDWIDTH=4000000,RESOLUTION=1280x720,CODECS="avc1.640020,mp4a.40.2"
../REGL_4000k.mp4/manifest.m3u8?cv=v1&ut=1
#EXT-X-STREAM-INF:NAME="original",BANDWIDTH=8000000,RESOLUTION=1920x1080,CODECS="avc1.64002A,mp4a.40.2"
../REGL_orig.mp4/manifest.m3u8?cv=v1&ut=1
"""
        parsed = parse_m3u8(master, "https://vod.sooplive.com/spkt/vod/a/manifest.m3u8")
        self.assertTrue(parsed.is_master)
        self.assertEqual(len(parsed.variants), 3)
        self.assertEqual(select_variant(parsed.variants, "best").name, "original")
        self.assertEqual(select_variant(parsed.variants, "original").name, "original")
        self.assertEqual(select_variant(parsed.variants, "1080p").name, "original")
        self.assertEqual(select_variant(parsed.variants, "720p").name, "hd4k")
        self.assertEqual(select_variant(parsed.variants, "540p").name, "hd")
        self.assertTrue(
            select_variant(parsed.variants, "best").uri.startswith(
                "https://vod.sooplive.com/spkt/vod/REGL_orig.mp4/manifest.m3u8"
            )
        )

    def test_hls_parser_fmp4_and_canonical_dedup(self) -> None:
        m3u8_a = """#EXTM3U
#EXT-X-VERSION:6
#EXT-X-TARGETDURATION:9
#EXT-X-MEDIA-SEQUENCE:0
#EXT-X-MAP:URI="init.m4s?cv=v1&ut=111&rp=p03"
#EXTINF:8.333000,
seg-0.m4s?cv=v1&ut=111&rp=p03
#EXTINF:8.333000,
seg-1.m4s?cv=v1&ut=111&rp=p03
"""
        m3u8_b = """#EXTM3U
#EXT-X-VERSION:6
#EXT-X-TARGETDURATION:9
#EXT-X-MEDIA-SEQUENCE:0
#EXT-X-MAP:URI="init.m4s?cv=v1&ut=222&rp=p04"
#EXTINF:8.333000,
seg-0.m4s?cv=v1&ut=222&rp=p04
#EXTINF:8.333000,
seg-1.m4s?cv=v1&ut=222&rp=p04
#EXTINF:8.334000,
seg-2.m4s?cv=v1&ut=222&rp=p04
"""
        pa = parse_m3u8(m3u8_a, "https://cdn-a.sooplive.com/fvod/123/manifest.m3u8")
        pb = parse_m3u8(m3u8_b, "https://cdn-b.sooplive.com/fvod/123/manifest.m3u8")
        self.assertFalse(pa.is_master)
        self.assertEqual(pa.segments[0].canonical_key, pb.segments[0].canonical_key)
        self.assertEqual(pa.segments[1].canonical_key, pb.segments[1].canonical_key)
        self.assertEqual(pa.segments[0].init_map.canonical_key, pb.segments[0].init_map.canonical_key)
        self.assertEqual(pb.segments[0].epoch_id, 0)
        self.assertEqual(pb.segments[2].epoch_id, 0)

    def test_hls_parser_byterange_explicit_and_implicit(self) -> None:
        m3u8 = """#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:2
#EXT-X-MAP:URI="main.mp4",BYTERANGE="740@0"
#EXTINF:2.0,
#EXT-X-BYTERANGE:1000@740
main.mp4
#EXTINF:2.0,
#EXT-X-BYTERANGE:1200
main.mp4
#EXT-X-DISCONTINUITY
#EXT-X-MAP:URI="main2.mp4",BYTERANGE="700@0"
#EXTINF:2.0,
#EXT-X-BYTERANGE:800@700
main2.mp4
#EXTINF:2.0,
#EXT-X-BYTERANGE:900
main2.mp4
"""
        parsed = parse_m3u8(m3u8, "https://cdn.example.com/fvod/list.m3u8")
        self.assertEqual(len(parsed.segments), 4)
        self.assertEqual(parsed.segments[0].init_map.byte_range.http_range_header, "bytes=0-739")
        self.assertEqual(parsed.segments[0].byte_range.http_range_header, "bytes=740-1739")
        self.assertEqual(parsed.segments[1].byte_range.http_range_header, "bytes=1740-2939")
        self.assertEqual(parsed.segments[0].epoch_id, 0)
        self.assertEqual(parsed.segments[1].epoch_id, 0)
        self.assertTrue(parsed.segments[2].discontinuity)
        self.assertEqual(parsed.segments[2].epoch_id, 1)
        self.assertEqual(parsed.segments[2].byte_range.http_range_header, "bytes=700-1499")
        self.assertEqual(parsed.segments[3].byte_range.http_range_header, "bytes=1500-2399")


def _generate_fmp4_hls_fixture(target_dir: Path, single_file: bool = False) -> tuple[list[tuple[str, float, str | None]], Path]:
    ffmpeg = find_ffmpeg()
    m3u8_path = target_dir / "index.m3u8"
    cmd = [
        ffmpeg,
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=320x180:rate=15:duration=6",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:duration=6",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-g",
        "30",
        "-keyint_min",
        "30",
        "-sc_threshold",
        "0",
        "-c:a",
        "aac",
        "-b:a",
        "64k",
        "-f",
        "hls",
        "-hls_time",
        "2",
        "-hls_list_size",
        "0",
        "-hls_segment_type",
        "fmp4",
        "-hls_fmp4_init_filename",
        "init.mp4",
    ]
    if single_file:
        cmd += ["-hls_flags", "single_file", "-hls_segment_filename", "stream.mp4"]
    else:
        cmd += ["-hls_segment_filename", "seg-%d.m4s"]
    cmd.append("index.m3u8")

    proc = subprocess.run(cmd, cwd=str(target_dir), capture_output=True, text=True, encoding="utf-8", errors="replace")
    if proc.returncode != 0:
        raise RuntimeError(f"Failed to generate fMP4 HLS fixture:\n{proc.stderr}")

    entries: list[tuple[str, float, str | None]] = []
    pending_dur = 0.0
    pending_br: str | None = None
    for line in m3u8_path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line.startswith("#EXTINF:"):
            pending_dur = float(line[len("#EXTINF:"):].split(",", 1)[0])
        elif line.startswith("#EXT-X-BYTERANGE:"):
            pending_br = line.split(":", 1)[1].strip()
        elif line and not line.startswith("#"):
            entries.append((line, pending_dur, pending_br))
            pending_dur = 0.0
            pending_br = None
    return entries, m3u8_path


def _ffprobe_info(media_path: Path) -> dict:
    ffprobe = find_ffprobe()
    if not ffprobe:
        raise unittest.SkipTest("ffprobe not installed")
    proc = subprocess.run(
        [ffprobe, "-v", "error", "-print_format", "json", "-show_format", "-show_streams", str(media_path)],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    if proc.returncode != 0:
        raise AssertionError(f"ffprobe failed for {media_path}: {proc.stderr}")
    return json.loads(proc.stdout)


class TestEndToEndDownloader(unittest.TestCase):
    def setUp(self) -> None:
        self.tmpdir = Path(tempfile.mkdtemp(prefix="soop_dl_test_"))

    def tearDown(self) -> None:
        shutil.rmtree(self.tmpdir, ignore_errors=True)

    def _start_server(self, handler_cls):
        server = ThreadingHTTPServer(("127.0.0.1", 0), handler_cls)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        return server, f"http://127.0.0.1:{port}"

    def _make_info(self) -> BroadcastInfo:
        return BroadcastInfo(
            bj_id="gosegu2",
            broad_no="299563851",
            bj_nick="고세구!",
            title="测试直播",
            is_live=True,
            btime=600,
            resolution="320x180",
            raw_result=1,
        )

    def test_e2e_growing_live_catch_archive_and_ffmpeg_mux(self) -> None:
        fixture_dir = self.tmpdir / "fixture"
        fixture_dir.mkdir()
        entries, _ = _generate_fmp4_hls_fixture(fixture_dir, single_file=False)
        self.assertGreaterEqual(len(entries), 3)

        state = {"api_calls": 0, "manifest_gets": 0, "seg_hits": {}, "lock": threading.Lock()}
        base_url_holder = {"url": ""}

        class MockSoopHandler(BaseHTTPRequestHandler):
            def log_message(self, fmt, *args):
                pass

            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                _ = self.rfile.read(length)
                if self.path == "/api/video/get_clip_video_info.php":
                    with state["lock"]:
                        state["api_calls"] += 1
                        call_no = state["api_calls"]
                    end_status = "broad_end" if call_no >= 2 else None
                    payload = {
                        "idx": "100",
                        "start_status": "broad_start",
                        "end_status": end_status,
                        "broad_no": "299563851",
                        "bj_id": "gosegu2",
                        "file_start": "2026-12-25 19:00:00",
                        "media_path": "/fvod/20261225/gosegu2_299563851.mp4",
                        "media_manifest_path": "/fvod/20261225/manifest.m3u8",
                        "url": f"{base_url_holder['url']}/fvod/20261225/temp.m3u8?ut={call_no * 100}",
                        "nTotalDuration": sum(d for _, d, _ in entries),
                        "result": 1,
                    }
                    raw = json.dumps(payload).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(raw)))
                    self.end_headers()
                    self.wfile.write(raw)
                    return
                self.send_response(404)
                self.end_headers()

            def do_GET(self):
                parsed = urlparse(self.path)
                if parsed.path.endswith("temp.m3u8") or parsed.path.endswith("manifest.m3u8"):
                    with state["lock"]:
                        state["manifest_gets"] += 1
                        get_no = state["manifest_gets"]
                    visible = entries[:2] if get_no == 1 else entries
                    token = get_no * 100
                    lines = [
                        "#EXTM3U",
                        "#EXT-X-VERSION:6",
                        "#EXT-X-TARGETDURATION:3",
                        "#EXT-X-MEDIA-SEQUENCE:0",
                        f'#EXT-X-MAP:URI="init.mp4?ut={token}"',
                    ]
                    for name, dur, _ in visible:
                        lines.append(f"#EXTINF:{dur:.6f},")
                        lines.append(f"{name}?ut={token}")
                    if get_no >= 2:
                        lines.append("#EXT-X-ENDLIST")
                    raw = ("\n".join(lines) + "\n").encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/vnd.apple.mpegurl")
                    self.send_header("Content-Length", str(len(raw)))
                    self.end_headers()
                    self.wfile.write(raw)
                    return

                filename = Path(parsed.path).name
                fpath = fixture_dir / filename
                if fpath.is_file():
                    with state["lock"]:
                        state["seg_hits"][filename] = state["seg_hits"].get(filename, 0) + 1
                    raw = fpath.read_bytes()
                    self.send_response(200)
                    self.send_header("Content-Type", "video/iso.segment")
                    self.send_header("Content-Length", str(len(raw)))
                    self.end_headers()
                    self.wfile.write(raw)
                    return
                self.send_response(404)
                self.end_headers()

        server, base_url = self._start_server(MockSoopHandler)
        base_url_holder["url"] = base_url
        try:
            out_file = self.tmpdir / "out" / "growing.mp4"
            dl = SoopLiveDownloader(
                session=create_session(),
                info=self._make_info(),
                output_path=out_file,
                workers=4,
                poll_interval=1.0,
                follow=True,
                catch_endpoints=(f"{base_url}/api/video/get_clip_video_info.php",),
                log=lambda _m: None,
            )
            result_path = dl.run()
            self.assertEqual(result_path, out_file)
            self.assertTrue(out_file.exists())
            self.assertFalse(dl.work_dir.exists())

            # Deduplication check: each segment downloaded exactly once despite rotated ?ut= query tokens.
            for name, _, _ in entries:
                self.assertEqual(state["seg_hits"].get(name), 1, f"{name} hits={state['seg_hits']}")

            probe = _ffprobe_info(out_file)
            codec_types = {s["codec_type"] for s in probe.get("streams", [])}
            self.assertIn("video", codec_types)
            self.assertIn("audio", codec_types)
            duration = float(probe["format"]["duration"])
            self.assertGreater(duration, 5.0)
            self.assertLess(duration, 7.5)
        finally:
            server.shutdown()
            server.server_close()

    def test_e2e_resume_after_partial_download(self) -> None:
        fixture_dir = self.tmpdir / "fixture_resume"
        fixture_dir.mkdir()
        entries, _ = _generate_fmp4_hls_fixture(fixture_dir, single_file=False)
        self.assertGreaterEqual(len(entries), 3)

        init_bytes = (fixture_dir / "init.mp4").read_bytes()
        seg0_bytes = (fixture_dir / entries[0][0]).read_bytes()

        out_file = self.tmpdir / "out_resume" / "resumed.mp4"
        work_dir = out_file.parent / ".soop_work_gosegu2_299563851"
        work_dir.mkdir(parents=True)

        # Simulate crash mid-write: append trailing garbage past committed bytes_written.
        committed = init_bytes + seg0_bytes
        (work_dir / "part_000.m4s").write_bytes(committed + b"GARBAGE_BYTES_AFTER_CRASH")

        seg0_canonical = f"/fvod/{entries[0][0]}|full"
        init_canonical = "/fvod/init.mp4|full"
        saved_state = DownloadState(
            bj_id="gosegu2",
            broad_no="299563851",
            bj_nick="고세구!",
            title="测试直播",
            file_start="2026-12-25 19:00:00",
            quality="best",
            downloaded_keys=[seg0_canonical],
            parts=[
                PartState(
                    epoch_id=0,
                    ext=".m4s",
                    filename="part_000.m4s",
                    init_map_key=init_canonical,
                    init_written=True,
                    bytes_written=len(committed),
                    segment_count=1,
                    duration=entries[0][1],
                )
            ],
            total_segments=1,
            total_duration=entries[0][1],
            total_bytes=len(committed),
        )
        saved_state.save(work_dir / "state.json")

        seg_hits: dict[str, int] = {}
        base_url_holder = {"url": ""}

        class ResumeHandler(BaseHTTPRequestHandler):
            def log_message(self, fmt, *args):
                pass

            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                _ = self.rfile.read(length)
                payload = {
                    "idx": "101",
                    "start_status": "broad_start",
                    "end_status": "broad_end",
                    "broad_no": "299563851",
                    "bj_id": "gosegu2",
                    "file_start": "2026-12-25 19:00:00",
                    "url": f"{base_url_holder['url']}/fvod/manifest.m3u8",
                    "nTotalDuration": sum(d for _, d, _ in entries),
                    "result": 1,
                }
                raw = json.dumps(payload).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_GET(self):
                parsed = urlparse(self.path)
                if parsed.path.endswith(".m3u8"):
                    lines = [
                        "#EXTM3U",
                        "#EXT-X-VERSION:6",
                        "#EXT-X-TARGETDURATION:3",
                        '#EXT-X-MAP:URI="init.mp4"',
                    ]
                    for name, dur, _ in entries:
                        lines.append(f"#EXTINF:{dur:.6f},")
                        lines.append(name)
                    raw = ("\n".join(lines) + "\n").encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/vnd.apple.mpegurl")
                    self.send_header("Content-Length", str(len(raw)))
                    self.end_headers()
                    self.wfile.write(raw)
                    return
                fname = Path(parsed.path).name
                fpath = fixture_dir / fname
                if fpath.is_file():
                    seg_hits[fname] = seg_hits.get(fname, 0) + 1
                    raw = fpath.read_bytes()
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(raw)))
                    self.end_headers()
                    self.wfile.write(raw)
                    return
                self.send_response(404)
                self.end_headers()

        server, base_url = self._start_server(ResumeHandler)
        base_url_holder["url"] = base_url
        try:
            dl = SoopLiveDownloader(
                session=create_session(),
                info=self._make_info(),
                output_path=out_file,
                workers=4,
                follow=False,
                resume=True,
                catch_endpoints=(f"{base_url}/api/video/get_clip_video_info.php",),
                log=lambda _m: None,
            )
            dl.run()
            self.assertNotIn(entries[0][0], seg_hits)
            self.assertNotIn("init.mp4", seg_hits)
            for name, _, _ in entries[1:]:
                self.assertEqual(seg_hits.get(name), 1)
            probe = _ffprobe_info(out_file)
            duration = float(probe["format"]["duration"])
            self.assertGreater(duration, 5.0)
        finally:
            server.shutdown()
            server.server_close()

    def test_e2e_byterange_fmp4(self) -> None:
        fixture_dir = self.tmpdir / "fixture_br"
        fixture_dir.mkdir()
        _generate_fmp4_hls_fixture(fixture_dir, single_file=True)
        m3u8_bytes = (fixture_dir / "index.m3u8").read_bytes()
        stream_bytes = (fixture_dir / "stream.mp4").read_bytes()
        range_requests = {"count": 0}
        base_url_holder = {"url": ""}

        class ByteRangeHandler(BaseHTTPRequestHandler):
            def log_message(self, fmt, *args):
                pass

            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                _ = self.rfile.read(length)
                payload = {
                    "idx": "102",
                    "start_status": "broad_start",
                    "end_status": "broad_end",
                    "broad_no": "299563851",
                    "bj_id": "gosegu2",
                    "file_start": "2026-12-25 19:00:00",
                    "url": f"{base_url_holder['url']}/br/index.m3u8",
                    "nTotalDuration": 6.0,
                    "result": 1,
                }
                raw = json.dumps(payload).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_GET(self):
                parsed = urlparse(self.path)
                if parsed.path.endswith("index.m3u8"):
                    self.send_response(200)
                    self.send_header("Content-Type", "application/vnd.apple.mpegurl")
                    self.send_header("Content-Length", str(len(m3u8_bytes)))
                    self.end_headers()
                    self.wfile.write(m3u8_bytes)
                    return
                if parsed.path.endswith("stream.mp4"):
                    rng = self.headers.get("Range")
                    if rng:
                        m = re.match(r"bytes=(\d+)-(\d+)", rng)
                        if m:
                            range_requests["count"] += 1
                            s, e = int(m.group(1)), int(m.group(2))
                            chunk = stream_bytes[s : e + 1]
                            self.send_response(206)
                            self.send_header("Content-Range", f"bytes {s}-{e}/{len(stream_bytes)}")
                            self.send_header("Content-Length", str(len(chunk)))
                            self.end_headers()
                            self.wfile.write(chunk)
                            return
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(stream_bytes)))
                    self.end_headers()
                    self.wfile.write(stream_bytes)
                    return
                self.send_response(404)
                self.end_headers()

        server, base_url = self._start_server(ByteRangeHandler)
        base_url_holder["url"] = base_url
        try:
            out_file = self.tmpdir / "out_br" / "byterange.mp4"
            dl = SoopLiveDownloader(
                session=create_session(),
                info=self._make_info(),
                output_path=out_file,
                workers=2,
                follow=False,
                catch_endpoints=(f"{base_url}/api/video/get_clip_video_info.php",),
                log=lambda _m: None,
            )
            dl.run()
            self.assertGreaterEqual(range_requests["count"], 2)
            probe = _ffprobe_info(out_file)
            codec_types = {s["codec_type"] for s in probe.get("streams", [])}
            self.assertIn("video", codec_types)
            self.assertIn("audio", codec_types)
            self.assertGreater(float(probe["format"]["duration"]), 5.0)
        finally:
            server.shutdown()
            server.server_close()

    def test_e2e_network_fluctuation_reconnect(self) -> None:
        fixture_dir = self.tmpdir / "fixture_net"
        fixture_dir.mkdir()
        entries, _ = _generate_fmp4_hls_fixture(fixture_dir, single_file=False)
        self.assertGreaterEqual(len(entries), 3)
        flaky_seg = entries[1][0]
        state = {"api_calls": 0, "seg_hits": {}, "seg1_failures": 0, "lock": threading.Lock()}
        base_url_holder = {"url": ""}

        class FlakyHandler(BaseHTTPRequestHandler):
            def log_message(self, fmt, *args):
                pass

            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                _ = self.rfile.read(length)
                with state["lock"]:
                    state["api_calls"] += 1
                    call_no = state["api_calls"]
                payload = {
                    "idx": "103",
                    "start_status": "broad_start",
                    "end_status": "broad_end",
                    "broad_no": "299563851",
                    "bj_id": "gosegu2",
                    "file_start": "2026-12-25 19:00:00",
                    "url": f"{base_url_holder['url']}/net/manifest.m3u8?ut={call_no}",
                    "nTotalDuration": sum(d for _, d, _ in entries),
                    "result": 1,
                }
                raw = json.dumps(payload).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_GET(self):
                parsed = urlparse(self.path)
                if parsed.path.endswith(".m3u8"):
                    lines = [
                        "#EXTM3U",
                        "#EXT-X-VERSION:6",
                        "#EXT-X-TARGETDURATION:3",
                        '#EXT-X-MAP:URI="init.mp4"',
                    ]
                    for name, dur, _ in entries:
                        lines.append(f"#EXTINF:{dur:.6f},")
                        lines.append(name)
                    raw = ("\n".join(lines) + "\n").encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/vnd.apple.mpegurl")
                    self.send_header("Content-Length", str(len(raw)))
                    self.end_headers()
                    self.wfile.write(raw)
                    return

                fname = Path(parsed.path).name
                if fname == flaky_seg:
                    with state["lock"]:
                        if state["seg1_failures"] < 6:
                            state["seg1_failures"] += 1
                            self.send_response(503)
                            self.end_headers()
                            return
                fpath = fixture_dir / fname
                if fpath.is_file():
                    with state["lock"]:
                        state["seg_hits"][fname] = state["seg_hits"].get(fname, 0) + 1
                    raw = fpath.read_bytes()
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(raw)))
                    self.end_headers()
                    self.wfile.write(raw)
                    return
                self.send_response(404)
                self.end_headers()

        server, base_url = self._start_server(FlakyHandler)
        base_url_holder["url"] = base_url
        try:
            out_file = self.tmpdir / "out_net" / "reconnected.mp4"
            dl = SoopLiveDownloader(
                session=create_session(),
                info=self._make_info(),
                output_path=out_file,
                workers=4,
                poll_interval=1.0,
                follow=True,
                reconnect_backoff_max=1.0,
                catch_endpoints=(f"{base_url}/api/video/get_clip_video_info.php",),
                log=lambda _m: None,
            )
            dl.run()
            self.assertEqual(state["api_calls"], 1)
            self.assertEqual(state["seg1_failures"], 6)
            # seg-0 committed before seg-1 failed, so it must NOT be re-downloaded.
            self.assertEqual(state["seg_hits"].get(entries[0][0]), 1)
            # seg-1 failed and recovered; seg-2 was buffered behind the gap and re-fetched cleanly.
            self.assertEqual(state["seg_hits"].get(entries[1][0]), 1)
            self.assertGreaterEqual(state["seg_hits"].get(entries[2][0], 0), 1)
            probe = _ffprobe_info(out_file)
            self.assertGreater(float(probe["format"]["duration"]), 5.0)
        finally:
            server.shutdown()
            server.server_close()

    def test_416_stale_cdn_cache_buster_retry(self) -> None:
        from urllib.parse import parse_qs
        from soop_dl.models import ByteRange

        payload = b"0123456789ABCDEF"
        requests_seen: list[str] = []

        class StaleCdnHandler(BaseHTTPRequestHandler):
            def log_message(self, fmt, *args):
                pass

            def do_GET(self):
                parsed = urlparse(self.path)
                requests_seen.append(self.path)
                qs = parse_qs(parsed.query)
                if "_" not in qs:
                    self.send_response(416)
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                chunk = payload[4:12]
                self.send_response(206)
                self.send_header("Content-Range", f"bytes 4-11/{len(payload)}")
                self.send_header("Content-Length", str(len(chunk)))
                self.end_headers()
                self.wfile.write(chunk)

        server, base_url = self._start_server(StaleCdnHandler)
        try:
            dl = SoopLiveDownloader(
                session=create_session(),
                info=self._make_info(),
                output_path=self.tmpdir / "cb.mp4",
                log=lambda _m: None,
            )
            data = dl._download_bytes(
                f"{base_url}/fvod/live.mp4?o=4&n=8",
                byte_range=ByteRange(length=8, offset=4),
            )
            self.assertEqual(data, payload[4:12])
            self.assertEqual(len(requests_seen), 2)
            self.assertNotIn("_=", requests_seen[0])
            self.assertIn("_=", requests_seen[1])
        finally:
            server.shutdown()
            server.server_close()


if __name__ == "__main__":
    unittest.main()
