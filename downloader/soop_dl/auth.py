"""HTTP session creation and SOOP authentication helpers."""

from __future__ import annotations

from http.cookiejar import Cookie, CookieJar, MozillaCookieJar
import os
from pathlib import Path
import time

import requests
from requests.adapters import HTTPAdapter

DEFAULT_USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/131.0.0.0 Safari/537.36"
)

SOOP_COOKIE_DOMAINS = (".sooplive.com", ".sooplive.co.kr")
SOOP_LOGIN_COOKIE_NAMES = ("UserTicket", "AuthTicket", "PdboxTicket", "BbsTicket")

_LOGIN_ERROR_MESSAGES = {
    -1: "用户名或密码错误。",
    -3: "用户名或密码错误。",
    -4: "该账号已被封禁。",
    -5: "该账号正在注销流程中。",
    -6: "需要完成账号信息变更。",
    -7: "不能使用 Global SOOP 账号登录韩国区 SOOP 接口。",
    -8: "该账号需要监护人同意。",
    -9: "账号登录受限。",
    -10: "账号因异常访问被锁定。",
    -11: "账号开启了二次验证，请改用浏览器 Cookie 或 cookies.txt 登录。",
    -12: "需要完成安全验证，请改用浏览器 Cookie 或 cookies.txt 登录。",
    0: "用户名或密码错误。",
}


class AuthError(RuntimeError):
    """Raised when login or cookie loading fails."""


def create_session(proxy: str | None = None, pool_size: int = 24) -> requests.Session:
    session = requests.Session()
    adapter = HTTPAdapter(pool_connections=pool_size, pool_maxsize=pool_size)
    session.mount("http://", adapter)
    session.mount("https://", adapter)
    session.headers.update({"User-Agent": DEFAULT_USER_AGENT})
    if proxy:
        session.proxies = {"http": proxy, "https": proxy}
    return session


def _is_soop_domain(domain: str) -> bool:
    lower = (domain or "").lower()
    return any(key in lower for key in ("sooplive.com", "sooplive.co.kr", "afreecatv.com"))


def _set_cookie(jar: CookieJar, name: str, value: str, domain: str, path: str = "/", secure: bool = False) -> None:
    clean_value = str(value).replace("\r", "").replace("\n", "")
    cookie = Cookie(
        version=0,
        name=name,
        value=clean_value,
        port=None,
        port_specified=False,
        domain=domain,
        domain_specified=True,
        domain_initial_dot=domain.startswith("."),
        path=path or "/",
        path_specified=True,
        secure=secure,
        expires=None,
        discard=True,
        comment=None,
        comment_url=None,
        rest={},
    )
    jar.set_cookie(cookie)


def mirror_soop_cookies(session: requests.Session) -> int:
    """Ensure cookies loaded from any SOOP/AfreecaTV domain apply to both .sooplive.com and .sooplive.co.kr."""
    collected: dict[str, tuple[str, bool]] = {}
    for cookie in list(session.cookies):
        if _is_soop_domain(cookie.domain):
            collected[cookie.name] = (cookie.value, bool(cookie.secure))
    for name, (value, secure) in collected.items():
        for domain in SOOP_COOKIE_DOMAINS:
            _set_cookie(session.cookies, name, value, domain, path="/", secure=secure)
    return len(collected)


def load_cookie_string(session: requests.Session, cookie_str: str) -> int:
    count = 0
    for part in cookie_str.split(";"):
        item = part.strip()
        if not item or "=" not in item:
            continue
        name, value = item.split("=", 1)
        name = name.strip()
        value = value.strip()
        if not name:
            continue
        for domain in SOOP_COOKIE_DOMAINS:
            _set_cookie(session.cookies, name, value, domain)
        count += 1
    return count


def load_cookies_file(session: requests.Session, cookies_path: Path) -> int:
    if not cookies_path.exists():
        raise AuthError(f"Cookie 文件不存在: {cookies_path}")

    raw_text = cookies_path.read_text(encoding="utf-8", errors="replace").strip()
    if not raw_text:
        raise AuthError(f"Cookie 文件为空: {cookies_path}")

    lines = raw_text.splitlines()
    is_netscape = any(line.startswith("# Netscape HTTP Cookie File") for line in lines[:5]) or any(
        "\t" in line and not line.startswith("#") for line in lines
    )

    if is_netscape:
        loaded = 0
        now = int(time.time())
        for line in lines:
            stripped = line.strip()
            if not stripped or (stripped.startswith("#") and not stripped.startswith("#HttpOnly_")):
                continue
            if stripped.startswith("#HttpOnly_"):
                stripped = stripped[len("#HttpOnly_"):]
            parts = stripped.split("\t")
            if len(parts) < 7:
                continue
            domain, _flag, path, secure_str, expires_str, name, value = parts[:7]
            if not _is_soop_domain(domain):
                continue
            try:
                expires = int(expires_str)
            except ValueError:
                expires = 0
            if expires and expires < now:
                continue
            _set_cookie(
                session.cookies,
                name.strip(),
                value.strip(),
                domain.strip(),
                path=path.strip() or "/",
                secure=secure_str.strip().upper() == "TRUE",
            )
            loaded += 1
        if loaded == 0:
            raise AuthError(f"Cookie 文件中未找到有效的 SOOP Cookie: {cookies_path}")
        mirror_soop_cookies(session)
        return loaded

    # Fallback: single-line / multi-line k=v; k2=v2 file
    joined = "; ".join(line.strip() for line in lines if line.strip() and not line.strip().startswith("#"))
    loaded = load_cookie_string(session, joined)
    if loaded == 0:
        raise AuthError(f"无法解析 Cookie 文件格式: {cookies_path}")
    return loaded


def load_cookies_from_browser(session: requests.Session, browser: str) -> int:
    try:
        from yt_dlp.cookies import extract_cookies_from_browser
    except ImportError as exc:
        raise AuthError("缺少 yt-dlp，无法从浏览器读取 Cookie。请运行 pip install yt-dlp。") from exc

    try:
        jar = extract_cookies_from_browser(browser.strip().lower())
    except Exception as exc:
        err_msg = str(exc)
        hint = (
            "若使用 Windows 版 Chrome/Edge 遇到 DPAPI 或 App-Bound Encryption (v20) 解密失败，"
            "请改用以下任一方式：\n"
            "  1) --cookies-from-browser firefox\n"
            "  2) 使用浏览器扩展导出 cookies.txt 后传入 --cookies cookies.txt\n"
            "  3) 在浏览器 DevTools 复制 Cookie 请求头后传入 --cookie \"...\"\n"
            "  4) 使用账号密码登录：--username <账号> --password <密码>"
        )
        raise AuthError(f"从浏览器 ({browser}) 读取 Cookie 失败: {err_msg}\n{hint}") from exc

    loaded = 0
    for cookie in jar:
        if _is_soop_domain(cookie.domain):
            session.cookies.set_cookie(cookie)
            loaded += 1
    if loaded == 0:
        raise AuthError(f"在浏览器 ({browser}) 中未找到 SOOP 登录 Cookie，请先在该浏览器登录 sooplive.com。")
    mirror_soop_cookies(session)
    return loaded


def login_with_credentials(session: requests.Session, username: str, password: str) -> None:
    payload = {
        "szWork": "login",
        "szType": "json",
        "szUid": username,
        "szPassword": password,
        "isSaveId": "false",
        "szScriptVar": "oLoginRet",
        "szAction": "",
    }
    resp = session.post(
        "https://login.sooplive.com/app/LoginAction.php",
        data=payload,
        headers={
            "Origin": "https://login.sooplive.com",
            "Referer": "https://login.sooplive.com/",
        },
        timeout=20,
    )
    resp.raise_for_status()
    data = resp.json()
    result = int(data.get("RESULT", 0))
    if result != 1:
        reason = _LOGIN_ERROR_MESSAGES.get(result, f"登录失败 (RESULT={result})")
        raise AuthError(reason)
    mirror_soop_cookies(session)


def save_cookies_netscape(session: requests.Session, target_path: Path) -> None:
    target_path.parent.mkdir(parents=True, exist_ok=True)
    jar = MozillaCookieJar(str(target_path))
    for cookie in session.cookies:
        if _is_soop_domain(cookie.domain):
            jar.set_cookie(cookie)
    jar.save(ignore_discard=True, ignore_expires=True)


def has_soop_login_cookie(session: requests.Session) -> bool:
    names = {c.name for c in session.cookies if _is_soop_domain(c.domain)}
    return any(name in names for name in SOOP_LOGIN_COOKIE_NAMES)


def load_auth_into_session(
    session: requests.Session,
    *,
    cookie_str: str | None = None,
    cookies_file: str | None = None,
    cookies_from_browser: str | None = None,
    username: str | None = None,
    password: str | None = None,
    save_cookies_path: str | None = None,
) -> str:
    """Populate session cookies from the highest-priority configured source. Returns a short label."""
    env_cookie = os.environ.get("SOOP_COOKIE")
    env_user = os.environ.get("SOOP_USER")
    env_pass = os.environ.get("SOOP_PASS")

    source = "无登录态"
    if cookie_str or env_cookie:
        load_cookie_string(session, cookie_str or env_cookie or "")
        source = "Cookie 字符串"
    elif cookies_file:
        load_cookies_file(session, Path(cookies_file))
        source = f"Cookie 文件 ({cookies_file})"
    elif (username or env_user) and (password or env_pass):
        login_with_credentials(session, username or env_user or "", password or env_pass or "")
        source = f"账号登录 ({username or env_user})"
    elif cookies_from_browser:
        load_cookies_from_browser(session, cookies_from_browser)
        source = f"浏览器 ({cookies_from_browser})"

    if save_cookies_path and len(session.cookies) > 0:
        save_cookies_netscape(session, Path(save_cookies_path))

    return source
