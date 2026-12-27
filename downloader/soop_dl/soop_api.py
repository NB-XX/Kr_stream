"""SOOP API client: target parsing, live status, Catch archive lookup, and live HLS fallback."""

from __future__ import annotations

import re
from typing import Any
from urllib.parse import quote, urljoin

import requests

from .models import BroadcastInfo, CatchArchiveInfo, ParsedTarget

_SOOP_URL_RE = re.compile(
    r"https?://(?:(?:play|ch|www)\.)?(?:sooplive\.(?:com|co\.kr)|afreecatv\.com)/([a-zA-Z0-9_]+)(?:/([0-9]+))?",
    re.IGNORECASE,
)
_BARE_ID_RE = re.compile(r"^[a-zA-Z0-9_-]{2,30}$")
_RESERVED_PATHS = {"watch", "vod", "video", "live", "station", "player", "vodclip"}
_KR_GEO_IPS = ("211.234.118.1", "121.134.0.1", "118.235.0.1")


class SoopApiError(RuntimeError):
    """Base error for SOOP API calls."""


class LoginRequiredError(SoopApiError):
    """Raised when an endpoint requires SOOP login cookies."""


class CatchUnavailableError(SoopApiError):
    """Raised when Catch archive is disabled, missing, or not yet generated."""


def parse_soop_target(input_str: str) -> ParsedTarget:
    raw = (input_str or "").strip()
    if not raw:
        raise ValueError("请输入 SOOP 直播链接或主播 ID。")

    match = _SOOP_URL_RE.match(raw)
    if match:
        bj_id = match.group(1)
        broad_no = match.group(2)
        if bj_id.lower() in _RESERVED_PATHS:
            raise ValueError(f"不支持的 SOOP 链接路径: {raw}")
        return ParsedTarget(bj_id=bj_id, broad_no=broad_no)

    if _BARE_ID_RE.match(raw):
        return ParsedTarget(bj_id=raw, broad_no=None)

    raise ValueError(f"无法识别的 SOOP 目标: {raw}（示例: https://play.sooplive.com/gosegu2/299563851）")


def fetch_station_info(session: requests.Session, bj_id: str, timeout: float = 15.0) -> dict[str, Any] | None:
    endpoints = (
        f"https://chapi.sooplive.co.kr/api/{quote(bj_id)}/station",
        f"https://chapi.sooplive.com/api/{quote(bj_id)}/station",
    )
    for ep in endpoints:
        domain = "sooplive.co.kr" if ".co.kr" in ep else "sooplive.com"
        try:
            resp = session.get(
                ep,
                headers={
                    "Origin": f"https://ch.{domain}",
                    "Referer": f"https://ch.{domain}/{bj_id}",
                    "Accept": "application/json",
                },
                timeout=timeout,
            )
            if resp.ok:
                return resp.json()
        except requests.RequestException:
            continue
    return None


def fetch_broadcast_info(
    session: requests.Session,
    bj_id: str,
    broad_no: str | None = None,
    room_password: str = "",
    timeout: float = 15.0,
) -> BroadcastInfo:
    clean_id = bj_id.strip()
    bno_from_station = broad_no or ""
    nick_from_station = clean_id
    title_from_station = ""
    sub_only_station = False
    is_pwd_station = False

    station = fetch_station_info(session, clean_id, timeout=timeout)
    if station:
        nick_from_station = (station.get("station") or {}).get("user_nick") or clean_id
        broad = station.get("broad")
        if isinstance(broad, dict) and broad.get("broad_no"):
            if not bno_from_station:
                bno_from_station = str(broad["broad_no"])
            title_from_station = broad.get("broad_title") or ""
            sub_only_station = int(broad.get("subscription_only") or 0) > 0
            is_pwd_station = bool(broad.get("is_password"))

    endpoints = (
        f"https://live.sooplive.com/afreeca/player_live_api.php?bjid={quote(clean_id)}",
        f"https://live.sooplive.co.kr/afreeca/player_live_api.php?bjid={quote(clean_id)}",
    )
    base_headers = {
        "Content-Type": "application/x-www-form-urlencoded",
        "Origin": "https://play.sooplive.com",
        "Referer": f"https://play.sooplive.com/{clean_id}",
    }

    channel: dict[str, Any] | None = None
    last_err: Exception | None = None

    for ep in endpoints:
        try:
            form = {
                "bid": clean_id,
                "bno": bno_from_station,
                "type": "live",
                "pwd": room_password,
                "player_type": "html5",
                "stream_type": "common",
                "quality": "original",
                "mode": "landing",
                "from_api": "0",
                "is_revive": "false",
            }
            resp = session.post(ep, data=form, headers=base_headers, timeout=timeout)
            resp.raise_for_status()
            data = resp.json()
            ch = data.get("CHANNEL")
            if not isinstance(ch, dict):
                continue

            result = int(ch.get("RESULT", 0))
            if result == -2:
                # Overseas copyright lock: retry with Korean IP headers only in this branch.
                for ip in _KR_GEO_IPS:
                    kr_form = {
                        **form,
                        "quality": "HD",
                        "geo_cc": "KR",
                        "acpt_lang": "ko_KR",
                        "svc_lang": "ko_KR",
                    }
                    kr_headers = {
                        **base_headers,
                        "X-Forwarded-For": ip,
                        "Client-IP": ip,
                        "X-Real-IP": ip,
                    }
                    try:
                        kr_resp = session.post(ep, data=kr_form, headers=kr_headers, timeout=timeout)
                        if kr_resp.ok:
                            kr_ch = kr_resp.json().get("CHANNEL")
                            if isinstance(kr_ch, dict) and int(kr_ch.get("RESULT", 0)) == 1:
                                channel = kr_ch
                                break
                    except requests.RequestException:
                        continue
                if channel is not None:
                    break
                channel = ch
                break

            channel = ch
            break
        except requests.RequestException as exc:
            last_err = exc
        except ValueError as exc:
            last_err = exc

    if channel is None:
        raise SoopApiError(f"请求 SOOP 直播信息失败: {last_err or '空响应'}")

    result = int(channel.get("RESULT", 0))
    view_presets = channel.get("VIEWPRESET") or []
    is_1440p = (
        channel.get("S1440P") == 1
        or channel.get("RESOLUTION") == "2560x1440"
        or any(str(p.get("label_resolution")) == "1440" for p in view_presets if isinstance(p, dict))
    )
    is_pwd = channel.get("BPWD") == "Y" or is_pwd_station
    sub_only = sub_only_station or int(channel.get("P_MIN_TIER") or 0) > 0
    resolved_bno = str(channel.get("BNO") or bno_from_station or "")
    bj_nick = channel.get("BJNICK") or nick_from_station
    title = channel.get("TITLE") or title_from_station

    if result != 1:
        msg_map = {
            0: "主播当前未开播",
            -2: "该直播间受海外地区版权限制",
            -6: "需要登录、年龄验证或房间密码错误",
            -14: "该直播为会员订阅限定直播",
        }
        return BroadcastInfo(
            bj_id=clean_id,
            broad_no=resolved_bno,
            bj_nick=bj_nick,
            title=title,
            is_live=False,
            btime=0,
            resolution=str(channel.get("RESOLUTION") or ""),
            rmd=str(channel.get("RMD") or "https://livestream-manager.sooplive.com"),
            is_password=is_pwd,
            is_1440p=is_1440p,
            subscription_only=sub_only,
            view_presets=view_presets if isinstance(view_presets, list) else [],
            raw_result=result,
            message=msg_map.get(result, f"直播不可用 (RESULT={result})"),
        )

    return BroadcastInfo(
        bj_id=clean_id,
        broad_no=resolved_bno,
        bj_nick=bj_nick,
        title=title,
        is_live=True,
        btime=int(channel.get("BTIME") or 0),
        resolution=str(channel.get("RESOLUTION") or ""),
        rmd=str(channel.get("RMD") or "https://livestream-manager.sooplive.com"),
        is_password=is_pwd,
        is_1440p=is_1440p,
        subscription_only=sub_only,
        view_presets=view_presets if isinstance(view_presets, list) else [],
        raw_result=result,
    )


def fetch_catch_archive(
    session: requests.Session,
    bj_id: str,
    broad_no: str,
    endpoints: tuple[str, ...] | None = None,
    timeout: float = 20.0,
) -> CatchArchiveInfo:
    clean_id = bj_id.strip()
    clean_bno = str(broad_no).strip()
    if not clean_bno:
        raise CatchUnavailableError("缺少广播编号 (broad_no)，无法查询 Catch 归档。")

    target_endpoints = endpoints or (
        "https://stbbs.sooplive.com/api/video/get_clip_video_info.php",
        "https://stbbs.sooplive.co.kr/api/video/get_clip_video_info.php",
    )
    form = {
        "broad_no": clean_bno,
        "bj_id": clean_id,
        "nCheck": "CHK",
        "szMediaFile": "",
        "idx": "-1",
        "nTotalDuration": "0",
        "file_order": "-1",
    }

    last_err: Exception | None = None
    for ep in target_endpoints:
        is_kr = ".co.kr" in ep
        origin = "https://stbbs.sooplive.co.kr" if is_kr else "https://stbbs.sooplive.com"
        referer = (
            f"{origin}/vodclip/index.php/?bj_id={quote(clean_id)}"
            f"&broad_no={quote(clean_bno)}&type=catch&system=html5&second=0&midroll=0"
        )
        headers = {
            "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
            "Origin": origin,
            "Referer": referer,
            "X-Requested-With": "XMLHttpRequest",
            "Accept": "application/json, text/javascript, */*; q=0.01",
        }
        try:
            resp = session.post(ep, data=form, headers=headers, timeout=timeout)
            if not resp.ok:
                last_err = CatchUnavailableError(f"Catch 接口返回 HTTP {resp.status_code}")
                continue
            data = resp.json()
        except (requests.RequestException, ValueError) as exc:
            last_err = exc
            continue

        if isinstance(data, dict) and data.get("url"):
            playlist_url = str(data["url"])
            media_manifest_path = str(data.get("media_manifest_path") or "")
            manifest_url = urljoin(playlist_url, media_manifest_path) if media_manifest_path else playlist_url
            return CatchArchiveInfo(
                broad_no=str(data.get("broad_no") or clean_bno),
                bj_id=str(data.get("bj_id") or clean_id),
                playlist_url=playlist_url,
                manifest_url=manifest_url,
                media_path=str(data.get("media_path") or ""),
                total_duration=float(data.get("nTotalDuration") or 0.0),
                file_start=str(data.get("file_start") or ""),
                start_status=data.get("start_status"),
                end_status=data.get("end_status"),
                idx=str(data.get("idx") or ""),
                raw=data,
            )

        msg = str((data or {}).get("msg") or "")
        result = (data or {}).get("result")
        if result == 0 and ("로그인" in msg or "login" in msg.lower()):
            raise LoginRequiredError(
                "SOOP Catch 归档接口需要登录态。请提供登录凭证："
                "--cookie / --cookies / --cookies-from-browser / --username + --password"
            )
        last_err = CatchUnavailableError(msg or "该直播暂无 Catch 归档（可能未开启或尚未生成）。")

    if isinstance(last_err, SoopApiError):
        raise last_err
    raise CatchUnavailableError(f"无法获取 SOOP Catch 归档: {last_err}")


def fetch_live_hls_url(
    session: requests.Session,
    info: BroadcastInfo,
    quality: str = "original",
    room_password: str = "",
    timeout: float = 15.0,
) -> str:
    """Resolve real-time live HLS edge URL (fallback only when Catch archive is unavailable)."""
    clean_id = info.bj_id
    bno = info.broad_no
    headers = {
        "Content-Type": "application/x-www-form-urlencoded",
        "Origin": "https://play.sooplive.com",
        "Referer": f"https://play.sooplive.com/{clean_id}",
    }

    aid = ""
    for ep in (
        f"https://live.sooplive.com/afreeca/player_live_api.php?bjid={quote(clean_id)}",
        f"https://live.sooplive.co.kr/afreeca/player_live_api.php?bjid={quote(clean_id)}",
    ):
        try:
            resp = session.post(
                ep,
                data={
                    "bid": clean_id,
                    "bno": bno,
                    "type": "aid",
                    "pwd": room_password,
                    "player_type": "html5",
                    "stream_type": "common",
                    "quality": "original",
                    "mode": "landing",
                    "from_api": "0",
                    "is_revive": "false",
                },
                headers=headers,
                timeout=timeout,
            )
            if resp.ok:
                ch = resp.json().get("CHANNEL") or {}
                if int(ch.get("RESULT", 0)) == 1 and ch.get("AID"):
                    aid = str(ch["AID"])
                    break
        except (requests.RequestException, ValueError):
            continue

    if not aid:
        for wep in (
            "https://api.m.sooplive.com/broad/a/watch",
            "https://api.m.sooplive.co.kr/broad/a/watch",
        ):
            params = {
                "broad_no": bno,
                "bj_id": clean_id,
                "type": "aid",
                "stream_type": "common",
                "quality": "original",
            }
            if room_password:
                params["broad_pwd"] = room_password
                params["pwd"] = room_password
            try:
                resp = session.post(
                    wep,
                    data=params,
                    headers={
                        **headers,
                        "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15",
                    },
                    timeout=timeout,
                )
                if resp.ok:
                    wdata = (resp.json().get("data") or {})
                    key = wdata.get("chromecast_authentication_key") or wdata.get("hls_authentication_key")
                    if key:
                        aid = str(key)
                        break
            except (requests.RequestException, ValueError):
                continue

    if not aid:
        raise SoopApiError("未能获取 SOOP 实时流播放凭证 (AID)。")

    rmd = info.rmd.rstrip("/")
    preset = quality.lower()
    if preset in ("best", "original", "master", ""):
        broad_keys = [f"{bno}-common-master-hls", f"{bno}-common-original-hls"]
    else:
        preset_map = {"1440p": "original", "1080p": "original", "720p": "hd4k", "540p": "hd", "360p": "sd"}
        qkey = preset_map.get(preset, preset)
        broad_keys = [f"{bno}-common-{qkey}-hls", f"{bno}-common-master-hls"]

    for bkey in broad_keys:
        assign_url = (
            f"{rmd}/broad_stream_assign.html?return_type=gcp_cdn&use_cors=true"
            f"&broad_key={quote(bkey)}&player_mode=landing"
        )
        try:
            resp = session.get(
                assign_url,
                headers={"Origin": "https://play.sooplive.com", "Referer": f"https://play.sooplive.com/{clean_id}"},
                timeout=timeout,
            )
            if resp.ok:
                view_url = (resp.json() or {}).get("view_url")
                if view_url:
                    return f"{view_url}?aid={aid}"
        except (requests.RequestException, ValueError):
            continue

    raise SoopApiError("未能获取 SOOP 实时流 HLS 地址。")
