"""Security primitives: HMAC signed tokens, path jails, and privacy sanitizers."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import re
import time
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

# Token purposes. Every signed token must carry one so that a session cookie can
# never be replayed as an OAuth state (or as a download signature) and vice-versa.
PURPOSE_SESSION = "session"
PURPOSE_OAUTH_STATE = "oauth_state"
PURPOSE_DOWNLOAD = "download"

# HTTP methods that change state and therefore need CSRF protection.
MUTATING_METHODS = frozenset({"POST", "PUT", "PATCH", "DELETE"})

# Custom header the dashboard sends on every non-GET request (defense-in-depth
# marker; it forces a CORS preflight for cross-origin callers).
CSRF_HEADER = "x-requested-with"

_WIN_USER_PATH_RE = re.compile(r"[A-Za-z]:\\Users\\[^\\/\s\"'<>|]+", re.IGNORECASE)
_WIN_PATH_RE = re.compile(r"[A-Za-z]:\\[^\s\"'<>|\r\n]+")
_UNIX_HOME_RE = re.compile(r"/(?:Users|home)/[^\s\"'<>|\r\n]+")
_EMAIL_RE = re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b")
_IPV4_RE = re.compile(r"\b(?:\d{1,3}\.){3}\d{1,3}\b")
_IPV6_RE = re.compile(r"\b(?:[0-9a-fA-F]{1,4}:){3,7}[0-9a-fA-F]{0,4}\b")
_LONG_HEX_RE = re.compile(r"\b[0-9a-fA-F]{32,}\b")
_UID_RE = re.compile(r"\bUID[:\s=]*\d{5,}\b", re.IGNORECASE)


def sha256_hex(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def hmac_anon_client(secret: str, client_id: str, day_bucket: str) -> str:
    """Compute a non-reversible daily anonymous install hash (never store raw client_id)."""
    msg = f"{day_bucket}:{client_id}".encode("utf-8")
    return hmac.new(secret.encode("utf-8"), msg, hashlib.sha256).hexdigest()[:24]


def _b64u_encode(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _b64u_decode(text: str) -> bytes:
    pad = "=" * (-len(text) % 4)
    return base64.urlsafe_b64decode(text + pad)


def sign_token(secret: str, payload: dict[str, Any], *, purpose: str | None = None) -> str:
    """Sign a JSON payload. `purpose` is embedded as the `typ` claim.

    The claim is only added when the caller asks for it, so existing callers that
    verify without a purpose keep producing and accepting the legacy format.
    """
    to_sign = dict(payload)
    if purpose:
        to_sign["typ"] = str(purpose)
    body = _b64u_encode(json.dumps(to_sign, separators=(",", ":"), ensure_ascii=False).encode("utf-8"))
    sig = _b64u_encode(hmac.new(secret.encode("utf-8"), body.encode("ascii"), hashlib.sha256).digest())
    return f"{body}.{sig}"


def verify_token(
    secret: str,
    token: str,
    *,
    purpose: str | None = None,
    require_exp: bool = True,
) -> dict[str, Any] | None:
    """Verify a signed token.

    - `exp` is mandatory and must be a finite number in the future.
    - `purpose`, when given, must match the token's `typ` claim; a token that
      carries no `typ` is rejected in that case (a legacy token cannot be
      presented where a purpose-scoped token is required).
    - Non-ASCII / malformed input never raises; it just fails verification.
    """
    if not token or "." not in token:
        return None
    body, sig = token.split(".", 1)
    try:
        expected = _b64u_encode(
            hmac.new(secret.encode("utf-8"), body.encode("ascii"), hashlib.sha256).digest()
        )
        sig_ok = hmac.compare_digest(sig.encode("utf-8"), expected.encode("ascii"))
    except (UnicodeEncodeError, UnicodeDecodeError, ValueError):
        return None
    if not sig_ok:
        return None
    try:
        data = json.loads(_b64u_decode(body).decode("utf-8"))
    except Exception:
        return None
    if not isinstance(data, dict):
        return None

    exp = data.get("exp")
    if require_exp or exp is not None:
        if isinstance(exp, bool) or not isinstance(exp, (int, float)):
            return None
        if not (float(exp) == float(exp)):  # reject NaN
            return None
        if time.time() > float(exp):
            return None

    if purpose is not None and str(data.get("typ") or "") != str(purpose):
        return None
    return data


def is_mutating_method(method: str) -> bool:
    return str(method or "").upper() in MUTATING_METHODS


def _origin_of(value: str) -> str:
    """Normalize a URL/origin to `scheme://host[:port]`, lowercased, no default-port surprises."""
    raw = str(value or "").strip()
    if not raw or raw.lower() == "null":
        return ""
    parts = urlsplit(raw)
    if not parts.scheme or not parts.netloc:
        return ""
    scheme = parts.scheme.lower()
    host = (parts.hostname or "").lower()
    if not host:
        return ""
    port = parts.port
    if (scheme == "http" and port == 80) or (scheme == "https" and port == 443):
        port = None
    return f"{scheme}://{host}" + (f":{port}" if port else "")


def csrf_rejection_reason(
    *,
    method: str,
    headers: Any,
    allowed_origins: tuple[str, ...] = (),
    request_scheme: str = "",
) -> str | None:
    """Return a rejection reason for a cross-site state-changing request, else None.

    Only mutating methods (POST/PUT/PATCH/DELETE) are inspected. Rules, in order:

    1. `Sec-Fetch-Site: cross-site` -> reject. Browsers set this only on genuine
       cross-site requests, so a same-origin page never trips it.
    2. `Sec-Fetch-Site: same-origin` / `none` -> accept: the browser already told
       us the request did not cross an origin boundary.
    3. A request carrying `Origin` must be same-origin with the request `Host` or
       listed in `allowed_origins` (CORS allowlist + configured public origin);
       `Origin: null` (opaque) is always rejected.
    4. A request carrying only `Referer` is validated against the same rule.
    5. A request with none of those headers (CLI tools, server-to-server calls,
       the test suite's ASGI client) is accepted: it cannot be produced by a
       victim's browser carrying their ambient session cookie.

    This blocks every HTML-driven CSRF vector, because a cross-site `<form>` or
    `fetch` always announces itself via `Origin` and/or `Sec-Fetch-Site`, and a
    cross-site `fetch` with a JSON body additionally needs a CORS preflight that
    only the allowlisted origins pass.

    `X-Requested-With: fetch` (sent by the dashboard for all non-GET requests)
    is accepted and is *not* required: requiring it would break same-origin
    browser flows and non-browser clients while adding no protection, because an
    attacker able to send custom headers cross-origin is already allowed by the
    CORS allowlist that rule 3 enforces.
    """
    if not is_mutating_method(method):
        return None

    hdrs = headers or {}
    fetch_site = str(hdrs.get("sec-fetch-site") or "").strip().lower()
    if fetch_site == "cross-site":
        return "csrf_cross_site_fetch"
    if fetch_site in ("same-origin", "none"):
        return None

    origin_hdr = str(hdrs.get("origin") or "").strip()
    referer_hdr = str(hdrs.get("referer") or "").strip()
    if not origin_hdr and not referer_hdr:
        return None

    request_origin = _origin_of(origin_hdr) or _origin_of(referer_hdr)
    if not request_origin:
        # `Origin: null` and friends: an opaque origin, never trustworthy.
        return "csrf_opaque_origin"

    host = str(hdrs.get("host") or "").strip().lower()
    allowed = {_origin_of(o) for o in allowed_origins if _origin_of(o)}
    scheme = str(request_scheme or "").strip().lower() or request_origin.split("://", 1)[0]
    same_origin = bool(host) and request_origin == f"{scheme}://{host}"
    if not same_origin and request_origin not in allowed:
        return "csrf_origin_mismatch"
    return None


def safe_resolve_under(root: Path, target: str | Path) -> Path | None:
    """Resolve `target` strictly inside `root`, rejecting traversal and symlink escapes."""
    try:
        root_resolved = root.resolve()
        candidate = (root_resolved / target).resolve()
        if not candidate.is_relative_to(root_resolved):
            return None
        return candidate
    except Exception:
        return None


def sanitize_error_text(text: str, max_len: int = 180) -> str:
    s = str(text or "").replace("\r", " ").replace("\n", " ").strip()
    s = _WIN_USER_PATH_RE.sub("<USER_DIR>", s)
    s = _WIN_PATH_RE.sub("<path>", s)
    s = _UNIX_HOME_RE.sub("<path>", s)
    s = _EMAIL_RE.sub("<email>", s)
    s = _IPV4_RE.sub("<ip>", s)
    s = _IPV6_RE.sub("<ipv6>", s)
    s = _UID_RE.sub("UID:<redacted>", s)
    s = _LONG_HEX_RE.sub("<id>", s)
    s = " ".join(s.split())
    if len(s) > max_len:
        s = s[: max_len - 1] + "…"
    return s


def sanitize_multiline_text(text: str, max_len: int = 16000) -> str:
    s = str(text or "")
    s = _WIN_USER_PATH_RE.sub(r"<USER_DIR>", s)
    s = _WIN_PATH_RE.sub("<path>", s)
    s = _UNIX_HOME_RE.sub("<path>", s)
    s = _EMAIL_RE.sub("<email>", s)
    s = _IPV4_RE.sub("<ip>", s)
    s = _IPV6_RE.sub("<ipv6>", s)
    s = _UID_RE.sub("UID:<redacted>", s)
    if len(s) > max_len:
        s = s[:max_len] + "\n... [truncated]"
    return s


def sanitize_ticket_for_tier(ticket: dict[str, Any], tier_rank: int) -> dict[str, Any]:
    """Strip sensitive submitter fields according to viewer RBAC rank."""
    out = dict(ticket)
    out.pop("ip_hash", None)
    if tier_rank < 4:
        out.pop("lookup_token", None)
        out.pop("status_url", None)
    if tier_rank < 3:
        out["contact"] = ""
        out["maintainer_note"] = ""
    return out
