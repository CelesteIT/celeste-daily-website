"""Celeste Daily private monthly sales milestone display.

TO START A NEW MONTH: change only the three CAMPAIGN_ values below, then deploy.

Vercel Python BaseHTTPRequestHandler; no third-party dependencies.
Sales come from the aggregator dashboard (/api/live-sales), the same figures as its
Today and Month to Date cards. This page never calls Odoo itself.
Never expose source credentials to HTML, JS, cookies, or API responses.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import logging
import os
import threading
import time
import urllib.request
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation
from http import cookies
from http.server import BaseHTTPRequestHandler
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

LOG = logging.getLogger(__name__)
ASSETS = Path(__file__).resolve().parent / "celebration_assets"
TZ = timezone(timedelta(hours=5, minutes=30))

# ---- Campaign settings: the only lines to edit for a new month ----
CAMPAIGN_YEAR = 2026
CAMPAIGN_MONTH = 12
CAMPAIGN_TARGET_MILLIONS = 280
# -------------------------------------------------------------------

EVENT_START = date(CAMPAIGN_YEAR, CAMPAIGN_MONTH, 1)
_NEXT_MONTH = (EVENT_START + timedelta(days=32)).replace(day=1)
EVENT_LAST_DAY = _NEXT_MONTH - timedelta(days=1)
EVENT_END = datetime(_NEXT_MONTH.year, _NEXT_MONTH.month, 1, tzinfo=TZ)
TARGET = Decimal(CAMPAIGN_TARGET_MILLIONS) * Decimal("1000000.00")
MONTH_NAME = ("January", "February", "March", "April", "May", "June", "July", "August",
              "September", "October", "November", "December")[CAMPAIGN_MONTH - 1]
EVENT_KEY = f"CELESTE_{CAMPAIGN_YEAR}_{CAMPAIGN_MONTH:02d}_{CAMPAIGN_TARGET_MILLIONS}M"
COOKIE_NAME = f"celeste_{CAMPAIGN_TARGET_MILLIONS}m_{CAMPAIGN_YEAR}{CAMPAIGN_MONTH:02d}_event"  # New sign-in per campaign.
COOKIE_MAX_AGE = 86400
SOURCE_CACHE_SECONDS = 25  # The screen refreshes every 30 seconds; this only merges several open screens.
MAX_SOURCE_AGE_SECONDS = 180
MAX_SOURCE_BYTES = 2_000_000
_source_lock = threading.Lock()
_cache = None
_cache_until = 0.0


def now_local() -> datetime:
    return datetime.now(TZ)


def _required_env(name: str, minimum: int = 1) -> str:
    value = os.environ.get(name, "").strip()
    if len(value) < minimum:
        raise RuntimeError(f"Required celebration configuration is missing/too short: {name}")
    return value


def _access_settings() -> tuple[str, bytes]:
    return (
        _required_env("CELEBRATION_ACCESS_PASSWORD", minimum=16),
        _required_env("CELEBRATION_SESSION_SECRET", minimum=32).encode("utf-8"),
    )


def _event_open() -> bool:
    return EVENT_START <= now_local().date() <= EVENT_LAST_DAY


def _session_token(secret: bytes) -> tuple[str, int]:
    # Sessions expire at each Colombo midnight (re-login daily) and at event end.
    now = now_local()
    midnight = datetime.combine(now.date() + timedelta(days=1), datetime.min.time(), tzinfo=TZ)
    remaining = int((min(EVENT_END, midnight) - now).total_seconds())
    if remaining <= 0 or not _event_open():
        raise RuntimeError("Celebration campaign is not active.")
    lifetime = min(COOKIE_MAX_AGE, remaining)
    expiry = int(time.time()) + lifetime
    body = f"v1.{expiry}"
    digest = hmac.new(secret, body.encode("ascii"), hashlib.sha256).hexdigest()
    return f"{body}.{digest}", lifetime


def _session_valid(header: str, secret: bytes) -> bool:
    if not _event_open():
        return False
    jar = cookies.SimpleCookie()
    try:
        jar.load(header)
        token = jar[COOKIE_NAME].value
        version, expiry, signature = token.split(".")
        if version != "v1" or not expiry.isascii() or not expiry.isdecimal():
            return False
        if len(signature) != 64 or not all(ch in "0123456789abcdef" for ch in signature):
            return False
        issued_expiry = int(expiry)
        today_midnight = datetime.combine(now_local().date() + timedelta(days=1), datetime.min.time(), tzinfo=TZ)
        if not (time.time() < issued_expiry <= min(EVENT_END, today_midnight).timestamp() + 1):
            return False
        expected = hmac.new(secret, f"v1.{expiry}".encode("ascii"), hashlib.sha256).hexdigest()
        return hmac.compare_digest(signature, expected)
    except (KeyError, ValueError, cookies.CookieError):
        return False


def _money(value, field: str) -> Decimal:
    try:
        number = Decimal(str(value if value is not None else "0"))
    except (InvalidOperation, ValueError) as exc:
        raise ValueError(f"Invalid {field} value") from exc
    if not number.is_finite() or number < 0:
        raise ValueError(f"Invalid {field} value")
    return number


def _order_count(value) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        raise ValueError("Invalid order count")
    return value


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    # A redirect means Cloudflare Access refused the token. Never send the token onwards.
    def redirect_request(self, *args, **kwargs):
        return None


def _block_total(block, label: str) -> Decimal:
    if not isinstance(block, dict):
        raise ValueError(f"Missing {label} sales")
    return _money(block.get("sales"), f"{label}.sales")


def _validated_sales(data: dict, business_day: date) -> tuple[Decimal, Decimal, int]:
    """Returns (month to date, today, today's orders) after checking the aggregator's own totals."""
    day = business_day.isoformat()
    if not isinstance(data, dict) or data.get("status") != "LIVE":
        raise ValueError("Aggregator response is not live")
    filters, summary, month = data.get("filters"), data.get("summary"), data.get("mtd")
    if not all(isinstance(part, dict) for part in (filters, summary, month)):
        raise ValueError("Aggregator sales contract is missing")
    if filters.get("date_from") != day or filters.get("date_to") != day or filters.get("location_ids"):
        raise ValueError("Aggregator returned a different day or only some locations")
    if month.get("as_of") != day:
        raise ValueError("Aggregator month to date is for a different day")
    for block, label in ((summary, "summary"), (month, "mtd")):
        if block.get("total_sales") is None:
            raise ValueError(f"Missing {label} total")
    today = _money(summary["total_sales"], "summary.total_sales")
    monthly = _money(month["total_sales"], "mtd.total_sales")
    if abs(_block_total(data.get("uber"), "uber") + _block_total(data.get("pickme"), "pickme") - today) > Decimal("0.02"):
        raise ValueError("Today's Uber and PickMe sales do not add up")
    if abs(_block_total(month.get("uber"), "mtd.uber") + _block_total(month.get("pickme"), "mtd.pickme") - monthly) > Decimal("0.02"):
        raise ValueError("Month Uber and PickMe sales do not add up")
    if monthly < today or (business_day > EVENT_START and monthly == today):
        raise ValueError("Month to date is incomplete")
    cent = Decimal("0.01")
    return monthly.quantize(cent), today.quantize(cent), _order_count(summary.get("total_orders"))


def _fetch_source(business_day: date) -> tuple[dict, datetime]:
    base = _required_env("CELEBRATION_SOURCE_URL").rstrip("/")
    if not base.startswith("https://"):
        raise RuntimeError("CELEBRATION_SOURCE_URL must use HTTPS")
    day = business_day.isoformat()
    request = urllib.request.Request(
        f"{base}/api/live-sales?date_from={day}&date_to={day}",
        headers={
            "CF-Access-Client-Id": _required_env("CELEBRATION_SOURCE_CLIENT_ID"),
            "CF-Access-Client-Secret": _required_env("CELEBRATION_SOURCE_CLIENT_SECRET"),
            "Accept": "application/json",
            "User-Agent": "CelesteDailyCelebration/3.0",
        },
    )
    started = now_local()  # Conservative freshness timestamp, before the request.
    with urllib.request.build_opener(_NoRedirect).open(request, timeout=45) as response:
        if response.status != 200:
            raise ValueError("Unexpected aggregator HTTP status")
        raw = response.read(MAX_SOURCE_BYTES + 1)
    if len(raw) > MAX_SOURCE_BYTES:
        raise ValueError("Aggregator response exceeds the safe size limit")
    return json.loads(raw), started


def _live_sales(business_day: date) -> tuple[Decimal, Decimal, int, datetime]:
    global _cache, _cache_until
    with _source_lock:
        if (_cache is not None and _cache["day"] == business_day and time.monotonic() < _cache_until):
            return _cache["result"]
        data, started = _fetch_source(business_day)
        result = (*_validated_sales(data, business_day), started)
        _cache = {"day": business_day, "result": result}
        _cache_until = time.monotonic() + SOURCE_CACHE_SECONDS
        return result


def celebration_snapshot() -> dict:
    if not _event_open():
        raise ValueError("Campaign is not active")
    business_day = now_local().date()
    yesterday = business_day - timedelta(days=1)
    monthly, today, orders, read_at = _live_sales(business_day)
    current = now_local()
    if current.date() != business_day or not _event_open():
        raise ValueError("Campaign business date changed during upstream read")
    if (current - read_at).total_seconds() > MAX_SOURCE_AGE_SECONDS:
        raise ValueError("Aggregator response is stale")
    remaining = max(Decimal("0.00"), TARGET - monthly)
    above = max(Decimal("0.00"), monthly - TARGET)
    return {
        "event": EVENT_KEY,
        "business_date": business_day.isoformat(),
        "source": "CELESTE_AGGREGATOR",
        "status": "LIVE",
        "historical_sales": float(monthly - today),
        "history_through": yesterday.isoformat() if yesterday >= EVENT_START else None,
        "history_verified_at": read_at.isoformat(),
        "today_sales": float(today),
        "monthly_sales": float(monthly),
        "target": float(TARGET),
        "remaining": float(remaining),
        "above_target": float(above),
        "progress_percent": float(monthly / TARGET * Decimal("100")),
        "target_achieved": monthly >= TARGET,
        "order_count_today": orders,
        "live_read_at": read_at.isoformat(),
        "server_time": current.isoformat(),
        "deadline": EVENT_END.isoformat(),
    }


def _render(template: str) -> bytes:
    # Fills campaign wording from the settings above; no sales figures pass through here.
    for name, value in {
        "MONTH": MONTH_NAME,
        "YEAR": str(CAMPAIGN_YEAR),
        "MILLIONS": str(CAMPAIGN_TARGET_MILLIONS),
        "TARGET": str(int(TARGET)),
        "EVENT_KEY": EVENT_KEY,
        "EVENT_START": EVENT_START.isoformat(),
        "EVENT_LAST_DAY": EVENT_LAST_DAY.isoformat(),
        "DEADLINE": EVENT_END.isoformat(),
    }.items():
        template = template.replace("{{" + name + "}}", value)
    return template.encode("utf-8")


_SIMPLE_HEAD = """<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex,nofollow,noarchive"><meta name="theme-color" content="#000000">
<title>Celeste Daily | The road to {{MILLIONS}} million</title>
<link rel="stylesheet" href="/celebration/celebration.css"></head>
<body class="simple"><main class="simple-shell">
<div class="brand"><img class="brand-emblem" src="/celebration/emblem.png" alt=""><img class="brand-wordmark" src="/celebration/wordmark.png" alt="Celeste"></div>
"""

_LOGIN_HTML = _SIMPLE_HEAD + """<h1>The road to {{MILLIONS}} million</h1>
<p>Sign in to follow {{MONTH}}'s live sales.</p>
{{ERROR}}<form method="post" action="/celebration/login" autocomplete="off">
<label for="password">Access password</label>
<input type="password" name="password" id="password" minlength="16" maxlength="256" required autocomplete="off" autofocus>
<button type="submit">Open live sales</button></form>
</main></body></html>"""

_CLOSED_HTML = _SIMPLE_HEAD + """<h1>This campaign is closed</h1>
<p>The {{MONTH}} {{YEAR}} dashboard only runs during that month. Contact the IT team to start a new one.</p>
</main></body></html>"""


class handler(BaseHTTPRequestHandler):
    def _headers(self, status: int, content_type: str, length: int, extra: dict | None = None) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(length))
        self.send_header("Cache-Control", "private, no-store, max-age=0")
        self.send_header("Pragma", "no-cache")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Robots-Tag", "noindex, nofollow, noarchive")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Vary", "Cookie")
        self.send_header(
            "Content-Security-Policy",
            "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; "
            "font-src 'self' https://fonts.gstatic.com; connect-src 'self'; img-src 'self' data:; "
            "form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
        )
        for name, value in (extra or {}).items():
            self.send_header(name, value)
        self.end_headers()

    def _send(self, status: int, body: bytes, content_type: str, extra: dict | None = None) -> None:
        self._headers(status, content_type, len(body), extra)
        self.wfile.write(body)

    def _json(self, status: int, result: dict) -> None:
        self._send(status, json.dumps(result, separators=(",", ":")).encode("utf-8"), "application/json; charset=utf-8")

    def _view(self) -> str:
        parts = urlsplit(self.path)
        selection = parse_qs(parts.query).get("view", [])
        if len(selection) == 1 and selection[0] in {"page", "css", "js", "data", "login", "logout", "emblem", "wordmark"}:
            return selection[0]
        # Local smoke tests / local direct invocation of this function.
        return {
            "/celebration": "page", "/celebration/": "page",
            "/celebration/celebration.css": "css", "/celebration/celebration.js": "js",
            "/celebration/emblem.png": "emblem", "/celebration/wordmark.png": "wordmark",
            "/celebration/api/sales": "data", "/celebration/login": "login",
            "/celebration/logout": "logout",
        }.get(parts.path, "unknown")

    def _authenticated(self) -> bool:
        try:
            _, secret = _access_settings()
        except RuntimeError:
            return False
        return _session_valid(self.headers.get("Cookie", ""), secret)

    def _login_page(self, error: bool = False) -> None:
        body = _render(_LOGIN_HTML.replace(
            "{{ERROR}}",
            '<div class="login-error">That password is not correct. Check it and try again.</div>' if error else "",
        ))
        self._send(403 if error else 200, body, "text/html; charset=utf-8")

    def _login_same_origin(self) -> bool:
        # Prevent cross-site form posts where Origin is provided by modern browsers.
        fetch_site = self.headers.get("Sec-Fetch-Site", "")
        if fetch_site and fetch_site not in ("same-origin", "none"):
            return False
        origin = self.headers.get("Origin", "")

        if origin.strip().lower() == "null":
            # Permit only browser-confirmed same-origin form navigation.
            # Cross-site and ambiguous fetch metadata remain rejected.
            return (
                fetch_site == "same-origin"
                and self.headers.get("Sec-Fetch-Mode", "").lower() == "navigate"
                and self.headers.get("Sec-Fetch-Dest", "").lower() == "document"
            )

        if not origin:
            return True

        uri = urlsplit(origin)
        if uri.scheme != "https":
            return False
        hosts = {
            value.lower() for value in (
                self.headers.get("Host", ""),
                self.headers.get("X-Forwarded-Host", ""),
                os.environ.get("VERCEL_URL", ""),
            ) if value
        }
        return uri.netloc.lower() in hosts

    def do_GET(self) -> None:
        view = self._view()
        if view in ("emblem", "wordmark"):
            # These static logos contain no private financial information.
            name = "_celeste_emblem.png" if view == "emblem" else "_celeste_wordmark.png"
            try:
                data = (ASSETS / name).read_bytes()
            except OSError:
                self._send(503, b"Logo unavailable", "text/plain; charset=utf-8")
                return
            self._send(200, data, "image/png")
            return
        if view in ("css", "js"):
            name = "_celebration_style.css" if view == "css" else "_celebration_client.js"
            try:
                data = (ASSETS / name).read_bytes()
            except OSError:
                self._send(503, b"Asset unavailable", "text/plain; charset=utf-8")
                return
            self._send(200, data, "text/css; charset=utf-8" if view == "css" else "application/javascript; charset=utf-8")
            return
        if view == "page":
            try:
                _access_settings()  # Fail closed if password/session settings are missing.
            except RuntimeError:
                self._send(503, b"Celebration access has not been configured.", "text/plain; charset=utf-8")
                return
            if not _event_open():
                self._send(409, _render(_CLOSED_HTML), "text/html; charset=utf-8")
                return
            if not self._authenticated():
                self._login_page()
                return
            try:
                data = (ASSETS / "_celebration_page.html").read_bytes()
            except OSError:
                self._send(503, b"Celebration page unavailable", "text/plain; charset=utf-8")
                return
            self._send(200, _render(data.decode("utf-8")), "text/html; charset=utf-8")
            return
        if view == "data":
            if not self._authenticated():
                self._json(401, {"detail": "Celebration sign-in required"})
                return
            if not _event_open():
                self._json(409, {"detail": "This campaign is not active"})
                return
            try:
                result = celebration_snapshot()
            except Exception:
                LOG.exception("Celebration LIVE source is unavailable")
                self._json(503, {"detail": "Verified LIVE sales temporarily unavailable"})
                return
            self._json(200, result)
            return
        self._json(404, {"detail": "Not found"})

    def do_POST(self) -> None:
        view = self._view()
        if view not in ("login", "logout"):
            self._json(404, {"detail": "Not found"})
            return
        if not self._login_same_origin():
            self._json(403, {"detail": "Forbidden"})
            return
        try:
            access_password, secret = _access_settings()
        except RuntimeError:
            self._json(503, {"detail": "Celebration access unavailable"})
            return
        if view == "logout":
            self._send(303, b"", "text/plain; charset=utf-8", {
                "Location": "/celebration",
                "Set-Cookie": f"{COOKIE_NAME}=; Path=/celebration; Secure; HttpOnly; SameSite=Strict; Max-Age=0",
            })
            return
        if not _event_open():
            self._json(409, {"detail": "This campaign is not active"})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except (TypeError, ValueError):
            length = -1
        if not (0 < length <= 2048):
            self._json(400, {"detail": "Invalid request"})
            return
        if not self.headers.get("Content-Type", "").lower().startswith("application/x-www-form-urlencoded"):
            self._json(415, {"detail": "Unsupported request"})
            return
        try:
            params = parse_qs(self.rfile.read(length).decode("utf-8"), keep_blank_values=True)
            submitted = params.get("password", [])
            valid = len(submitted) == 1 and hmac.compare_digest(submitted[0], access_password)
        except (UnicodeDecodeError, ValueError):
            valid = False
        if not valid:
            self._login_page(error=True)
            return
        try:
            token, lifetime = _session_token(secret)
        except RuntimeError:
            self._json(409, {"detail": "This campaign is not active"})
            return
        self._send(303, b"", "text/plain; charset=utf-8", {
            "Location": "/celebration",
            "Set-Cookie": f"{COOKIE_NAME}={token}; Path=/celebration; Secure; HttpOnly; SameSite=Strict; Max-Age={lifetime}",
        })
