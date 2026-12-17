"""Audit regression tests for the HTTP security layer, admin console, and diagnostics.

Covers Lane B findings:
  H4  feedback attachment proxy (stored XSS / memory buffer / cross-ticket access)
  H5  CSRF protection + GET logout removal
  M1  signed token purpose / mandatory exp / non-ASCII input
  M6  catalog override reserved sections + delete auditing
  M8  GlitchTip cross-project IDOR + note normalization
  low CSV formula injection, lock expiry timezone handling, docs exposure, security headers
"""

from __future__ import annotations

import csv
import io
import json
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest

from app.core import security as security_module
from app.core.config import FeedbackConfig, Settings
from app.core.security import (
    PURPOSE_OAUTH_STATE,
    PURPOSE_SESSION,
    csrf_rejection_reason,
    sign_token,
    verify_token,
)
from app.services.feedback_service import (
    MAX_ATTACHMENT_BYTES,
    attachment_response_headers,
    safe_attachment_filename,
)

SECRET = "unit-test-secret-value-0123456789"
TICKET = "FB-20261214-ABCD"
ATT_ID = "b" * 24
FROZEN_NOW = 1_800_000_000.0


def _freeze_security_clock(monkeypatch) -> float:
    """Pin verify_token's wall clock without touching the process-wide time module."""
    monkeypatch.setattr(
        security_module, "time", SimpleNamespace(time=lambda: FROZEN_NOW)
    )
    return FROZEN_NOW


# --------------------------------------------------------------------------- #
# M1: signed tokens
# --------------------------------------------------------------------------- #

def test_token_purpose_isolation(monkeypatch):
    now = _freeze_security_clock(monkeypatch)
    session_tok = sign_token(SECRET, {"login": "alice", "exp": now + 60}, purpose=PURPOSE_SESSION)
    # The same token must not be accepted where an OAuth state is required.
    assert verify_token(SECRET, session_tok, purpose=PURPOSE_SESSION) is not None
    assert verify_token(SECRET, session_tok, purpose=PURPOSE_OAUTH_STATE) is None

    # Legacy tokens without a `typ` claim still verify when no purpose is demanded...
    legacy = sign_token(SECRET, {"login": "alice", "exp": now + 60})
    assert verify_token(SECRET, legacy) is not None
    # ...but are refused wherever a purpose is required.
    assert verify_token(SECRET, legacy, purpose=PURPOSE_SESSION) is None


def test_token_requires_numeric_exp(monkeypatch):
    now = _freeze_security_clock(monkeypatch)
    assert verify_token(SECRET, sign_token(SECRET, {"login": "alice"})) is None
    assert verify_token(SECRET, sign_token(SECRET, {"login": "alice", "exp": "9999999999"})) is None
    assert verify_token(SECRET, sign_token(SECRET, {"login": "alice", "exp": True})) is None
    assert verify_token(SECRET, sign_token(SECRET, {"exp": now - 1})) is None
    assert verify_token(SECRET, sign_token(SECRET, {"exp": now})) is not None
    assert verify_token(SECRET, sign_token(SECRET, {"exp": now + 60})) is not None


def test_token_with_non_ascii_never_raises(monkeypatch):
    now = _freeze_security_clock(monkeypatch)
    # Previously body.encode("ascii") sat outside the try block -> UnicodeEncodeError(500).
    for bad in ("ábc.def", "náïve-signature.á", "测试.测试", "body.签名"):
        assert verify_token(SECRET, bad) is None
    # A payload with non-ASCII content also round-trips (ensure_ascii=False on the body).
    tok = sign_token(SECRET, {"login": "用户", "exp": now + 60})
    assert verify_token(SECRET, tok)["login"] == "用户"


# --------------------------------------------------------------------------- #
# H5: CSRF rules
# --------------------------------------------------------------------------- #

ALLOWED = ("https://telemetry.maapetit.com",)


@pytest.mark.parametrize("method", ["GET", "HEAD", "OPTIONS"])
def test_csrf_ignores_safe_methods(method):
    assert csrf_rejection_reason(
        method=method,
        headers={"origin": "https://evil.example", "sec-fetch-site": "cross-site"},
        allowed_origins=ALLOWED,
    ) is None


def test_csrf_rejects_cross_site_signals():
    # Sec-Fetch-Site: cross-site is rejected outright.
    assert csrf_rejection_reason(
        method="POST",
        headers={"sec-fetch-site": "cross-site", "host": "telemetry.maapetit.com"},
        allowed_origins=ALLOWED,
    ) == "csrf_cross_site_fetch"
    # Cross-origin Origin header is rejected.
    assert csrf_rejection_reason(
        method="POST",
        headers={"origin": "https://evil.example", "host": "telemetry.maapetit.com"},
        allowed_origins=ALLOWED,
    ) == "csrf_origin_mismatch"
    # Opaque origins are rejected.
    assert csrf_rejection_reason(
        method="POST",
        headers={"origin": "null", "host": "telemetry.maapetit.com"},
        allowed_origins=ALLOWED,
    ) == "csrf_opaque_origin"
    # A cross-site Referer without Origin is rejected too.
    assert csrf_rejection_reason(
        method="DELETE",
        headers={"referer": "https://evil.example/page", "host": "telemetry.maapetit.com"},
        allowed_origins=ALLOWED,
    ) == "csrf_origin_mismatch"


def test_csrf_allows_same_origin_and_allowlisted_origins():
    same = {"origin": "https://telemetry.maapetit.com", "host": "telemetry.maapetit.com",
            "x-requested-with": "fetch"}
    assert csrf_rejection_reason(method="POST", headers=same, allowed_origins=ALLOWED) is None
    # Explicit Sec-Fetch-Site: same-origin short-circuits.
    assert csrf_rejection_reason(
        method="PATCH",
        headers={"sec-fetch-site": "same-origin", "host": "telemetry.maapetit.com"},
        allowed_origins=ALLOWED,
    ) is None
    # CORS-allowlisted dev origin passes.
    assert csrf_rejection_reason(
        method="POST",
        headers={"origin": "http://127.0.0.1:5178", "host": "127.0.0.1:19426"},
        allowed_origins=(*ALLOWED, "http://127.0.0.1:5178"),
    ) is None


def test_csrf_allows_non_browser_clients_without_origin():
    # The test suite / CLI clients send neither Origin nor Sec-Fetch-Site.
    assert csrf_rejection_reason(method="POST", headers={"host": "testserver"}, allowed_origins=ALLOWED) is None
    assert csrf_rejection_reason(method="POST", headers={}, allowed_origins=ALLOWED) is None


@pytest.mark.asyncio
async def test_csrf_enforced_on_http_endpoints(test_env):
    client = test_env["client"]
    owner = test_env["cookie_for"]("architect9331", "owner")

    # Cross-site Origin on a cookie-authenticated mutation -> 403
    r_cross = await client.post(
        "/api/mcp/tokens",
        json={"label": "csrf-probe"},
        cookies=owner,
        headers={"Origin": "https://evil.example"},
    )
    assert r_cross.status_code == 403
    assert r_cross.json()["error"] == "csrf_origin_mismatch"

    # Sec-Fetch-Site: cross-site -> 403 even without Origin
    r_fetch = await client.post(
        "/api/mcp/tokens",
        json={"label": "csrf-probe"},
        cookies=owner,
        headers={"Sec-Fetch-Site": "cross-site"},
    )
    assert r_fetch.status_code == 403

    # Same-origin browser request with the dashboard header -> allowed
    r_same = await client.post(
        "/api/mcp/tokens",
        json={"label": "csrf-probe"},
        cookies=owner,
        headers={"Origin": "https://telemetry.maapetit.com", "X-Requested-With": "fetch"},
    )
    assert r_same.status_code == 201

    # The earlier direct-client style (no Origin at all) still works.
    r_plain = await client.post("/api/mcp/tokens", json={"label": "plain"}, cookies=owner)
    assert r_plain.status_code == 201

    # GET must not be able to log the user out cross-site.
    r_logout_get = await client.get("/auth/logout", cookies=owner)
    assert r_logout_get.status_code in (404, 405)
    r_logout_post = await client.post("/auth/logout", cookies=owner)
    assert r_logout_post.status_code == 200


# --------------------------------------------------------------------------- #
# M9: security headers + shared http client + docs exposure
# --------------------------------------------------------------------------- #

@pytest.mark.asyncio
async def test_security_headers_and_shared_http_client(test_env):
    client = test_env["client"]
    app = test_env["app"]

    r = await client.get("/health")
    assert r.headers["x-content-type-options"] == "nosniff"
    assert r.headers["x-frame-options"] == "DENY"
    assert "frame-ancestors 'none'" in r.headers["content-security-policy"]

    # The lifespan must publish one shared upstream client.
    shared = getattr(app.state, "http_client", None)
    assert isinstance(shared, httpx.AsyncClient)
    assert not shared.is_closed


def test_docs_hidden_on_https_public_origin(tmp_path):
    from app.main import create_app

    prod = Settings(
        public_origin="https://telemetry.maapetit.com",
        database_url="sqlite+aiosqlite:///:memory:",
        enable_network_sync=False,
    )
    app_prod = create_app(prod)
    assert app_prod.docs_url is None and app_prod.openapi_url is None

    dev = Settings(
        public_origin="http://127.0.0.1:19426",
        database_url="sqlite+aiosqlite:///:memory:",
        enable_network_sync=False,
    )
    app_dev = create_app(dev)
    assert app_dev.docs_url == "/docs" and app_dev.openapi_url == "/openapi.json"


def test_heavy_endpoints_are_semaphore_guarded():
    from app.main import _HEAVY_PATH_RE

    for path in (
        "/api/diff",
        "/api/samples/export",
        "/api/bundles/download",
        "/api/datasets/fish_det_v1/export",
        "/api/datasets/fish_det_v1/releases/r1/download",
    ):
        assert _HEAVY_PATH_RE.match(path), path
    for path in ("/api/dashboard", "/api/feedback/list", "/api/me"):
        assert not _HEAVY_PATH_RE.match(path), path


@pytest.mark.asyncio
async def test_heavy_endpoint_returns_429_when_busy(test_env):
    app = test_env["app"]
    client = test_env["client"]
    l2 = test_env["cookie_for"]("bob_core", "core")

    sem = app.state.heavy_sem
    # Drain the semaphore as if two exports were already building archives.
    acquired = 0
    while not sem.locked() and acquired < 32:
        await sem.acquire()
        acquired += 1
    try:
        r = await client.get("/api/diff", cookies=l2)
        assert r.status_code == 429
        assert r.json()["error"] == "too_many_concurrent_requests"
    finally:
        for _ in range(acquired):
            sem.release()


# --------------------------------------------------------------------------- #
# H4: attachment proxy
# --------------------------------------------------------------------------- #
def test_attachment_headers_block_stored_xss():
    html_headers = attachment_response_headers('inline; filename="report.html"', ATT_ID, "text/html; charset=utf-8")
    assert html_headers["X-Content-Type-Options"] == "nosniff"
    assert html_headers["Content-Type"] == "application/octet-stream"
    assert html_headers["Content-Disposition"].startswith("attachment;")
    assert "report.html" in html_headers["Content-Disposition"]

    svg_headers = attachment_response_headers("inline", ATT_ID, "image/svg+xml")
    assert svg_headers["Content-Type"] == "application/octet-stream"
    assert svg_headers["Content-Disposition"].startswith("attachment;")

    png_headers = attachment_response_headers('inline; filename="shot.png"', ATT_ID, "image/png")
    assert png_headers["Content-Type"] == "image/png"
    assert png_headers["Content-Disposition"].startswith("inline;")


def test_attachment_filename_sanitization():
    assert safe_attachment_filename('attachment; filename="../../etc/passwd"', ATT_ID, "image/png") == "passwd.png"
    nasty = safe_attachment_filename('attachment; filename="a b\"><script>.png"', ATT_ID, "image/png")
    assert '"' not in nasty and "<" not in nasty and " " not in nasty
    assert safe_attachment_filename("", ATT_ID, "application/pdf").startswith("attachment-")


def _attachment_app(tmp_path: Path, attachment_bytes: bytes, *, content_type: str, content_length: int | None):
    from app.main import create_app

    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if url.endswith(f"/api/v1/admin/feedbacks/{TICKET}"):
            return httpx.Response(
                200,
                json={"ticket": {"ticket_id": TICKET, "attachments": [{"id": ATT_ID, "filename": "x"}]}},
            )
        if url.endswith(f"/api/v1/admin/attachments/{ATT_ID}"):
            headers = {"Content-Type": content_type, "Content-Disposition": 'inline; filename="evil.html"'}
            if content_length is not None:
                headers["Content-Length"] = str(content_length)
            return httpx.Response(200, headers=headers, content=attachment_bytes)
        return httpx.Response(404, json={"error": "unmocked", "url": url})

    settings = Settings(
        public_origin="https://telemetry.maapetit.com",
        database_url="sqlite+aiosqlite:///:memory:",
        session_secret=SECRET,
        owner_logins=["architect9331"],
        feedback=FeedbackConfig(base_url="http://feedback.local", admin_token="fb_tok"),
        enable_network_sync=False,
    )
    mock_http = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    app = create_app(settings, http_client=mock_http, auto_create_tables=True)
    return app, mock_http, settings


def _owner_cookies(settings: Settings) -> dict[str, str]:
    from app.services.auth_service import SESSION_COOKIE, issue_session_token

    tok = issue_session_token(settings, {"login": "architect9331"}, "owner")
    return {SESSION_COOKIE: tok}


@pytest.mark.asyncio
async def test_attachment_proxy_forces_download_and_rejects_oversize(tmp_path):
    from asgi_lifespan import LifespanManager

    app, mock_http, settings = _attachment_app(
        tmp_path, b"<html><script>alert(1)</script></html>", content_type="text/html", content_length=None
    )
    cookies = _owner_cookies(settings)
    try:
        async with LifespanManager(app):
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app), base_url="http://testserver"
            ) as client:
                r = await client.get(
                    f"/api/feedback/attachment/{TICKET}/{ATT_ID}", cookies=cookies
                )
                assert r.status_code == 200
                assert r.headers["x-content-type-options"] == "nosniff"
                assert r.headers["content-type"].startswith("application/octet-stream")
                assert r.headers["content-disposition"].startswith("attachment;")
                # The download-only CSP overrides the global frame-ancestors policy.
                assert "sandbox" in r.headers["content-security-policy"]
                assert r.content == b"<html><script>alert(1)</script></html>"
    finally:
        await mock_http.aclose()

    # Declared Content-Length over the ceiling -> 413 instead of a truncated 200.
    app_big, mock_big, settings_big = _attachment_app(
        tmp_path, b"", content_type="image/png", content_length=MAX_ATTACHMENT_BYTES + 1
    )
    try:
        async with LifespanManager(app_big):
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app_big), base_url="http://testserver"
            ) as client:
                r_big = await client.get(
                    f"/api/feedback/attachment/{TICKET}/{ATT_ID}", cookies=_owner_cookies(settings_big)
                )
                assert r_big.status_code == 413
    finally:
        await mock_big.aclose()


@pytest.mark.asyncio
async def test_attachment_oversize_without_content_length_is_413(tmp_path, monkeypatch):
    """A chunked upstream response must still yield 413, not a silent truncation."""
    from asgi_lifespan import LifespanManager

    from app.services import feedback_service as fb_mod

    monkeypatch.setattr(fb_mod, "MAX_ATTACHMENT_BYTES", 1024)

    app, mock_http, settings = _attachment_app(
        tmp_path, b"\0" * 4096, content_type="image/png", content_length=None
    )
    try:
        async with LifespanManager(app):
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app), base_url="http://testserver"
            ) as client:
                r = await client.get(
                    f"/api/feedback/attachment/{TICKET}/{ATT_ID}", cookies=_owner_cookies(settings)
                )
                assert r.status_code == 413
                assert "attachment_too_large" in r.text
    finally:
        await mock_http.aclose()


@pytest.mark.asyncio
async def test_attachment_rejects_foreign_ticket_and_bad_ids(test_env):
    client = test_env["client"]
    owner = test_env["cookie_for"]("architect9331", "owner")

    # Attachment id not listed on the ticket -> 404 (no cross-ticket IDOR).
    r_foreign = await client.get(f"/api/feedback/attachment/{TICKET}/{ATT_ID}", cookies=owner)
    assert r_foreign.status_code == 404

    # Malformed ids are rejected before any upstream call.
    r_bad_ticket = await client.get(f"/api/feedback/attachment/not-a-ticket/{ATT_ID}", cookies=owner)
    assert r_bad_ticket.status_code == 400
    r_bad_att = await client.get(f"/api/feedback/attachment/{TICKET}/../../etc/passwd", cookies=owner)
    assert r_bad_att.status_code in (400, 404)


# --------------------------------------------------------------------------- #
# M6: catalog override hardening
# --------------------------------------------------------------------------- #

@pytest.mark.asyncio
async def test_catalog_blocks_reserved_sections_and_audits_delete(test_env):
    client = test_env["client"]
    owner = test_env["cookie_for"]("architect9331", "owner")

    for section, key, value in (
        ("mcp_policy", "settings", {"global_write_enabled": "yes-please"}),
        ("rbac_policy", "repo_auto_grant", "not-a-dict"),
    ):
        r_put = await client.put(
            "/api/admin/catalog",
            json={"section": section, "key": key, "value": value},
            cookies=owner,
        )
        assert r_put.status_code == 400
        assert r_put.json()["error"] == "reserved_catalog_section"
        r_del = await client.delete(f"/api/admin/catalog?section={section}&key={key}", cookies=owner)
        assert r_del.status_code == 400

    # The policy endpoint must still return sane values after the blocked writes.
    r_pol = await client.get("/api/admin/mcp", cookies=owner)
    assert r_pol.status_code == 200
    policy = r_pol.json()["policy"]
    assert isinstance(policy["global_write_enabled"], bool)
    assert isinstance(policy["max_active_tokens_per_user"], int)

    # Type confusion on a normal section is rejected too.
    r_type = await client.put(
        "/api/admin/catalog",
        json={"section": "actions", "key": "fishing_coastal", "value": "just-a-string"},
        cookies=owner,
    )
    assert r_type.status_code == 400
    assert r_type.json()["error"] == "invalid_catalog_value_type"

    # A valid override still works, and its DELETE is audited.
    assert (
        await client.put(
            "/api/admin/catalog",
            json={"section": "actions", "key": "future_mining", "value": {"label": "自动挖矿"}},
            cookies=owner,
        )
    ).status_code == 200
    r_del_ok = await client.delete("/api/admin/catalog?section=actions&key=future_mining", cookies=owner)
    assert r_del_ok.status_code == 200

    audit = (await client.get("/api/admin/audit?category=system&limit=50", cookies=owner)).json()
    deletes = [row for row in audit["logs"] if row["action"] == "catalog_override_delete"]
    assert any(row["target"] == "actions:future_mining" for row in deletes)


# --------------------------------------------------------------------------- #
# M8: GlitchTip cross-project IDOR
# --------------------------------------------------------------------------- #

def _glitchtip_app(tmp_path: Path, issue_project_id: int):
    from app.main import create_app

    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if url.endswith("/api/0/issues/42/"):
            if request.method == "PUT":
                return httpx.Response(
                    200,
                    json={"id": "42", "status": "resolved",
                          "project": {"id": issue_project_id}},
                )
            return httpx.Response(
                200,
                json={"id": "42", "shortId": "OTHER-42", "title": "foreign issue",
                      "project": {"id": issue_project_id, "slug": "other"}},
            )
        if url.endswith("/api/0/issues/42/events/latest/"):
            return httpx.Response(200, json={"dateCreated": "2026-12-14T12:00:00Z"})
        if url.endswith("/api/0/issues/42/events/"):
            return httpx.Response(200, json=[])
        if url.endswith("/api/0/issues/42/comments/"):
            if request.method == "GET":
                return httpx.Response(200, json=[])
            return httpx.Response(
                200,
                json={"id": "9", "dateCreated": "2026-12-14T12:00:00Z",
                      "data": {"text": "note from /home/secretuser/run.py"},
                      "actor": {"name": "unrelated-upstream-field"}},
            )
        return httpx.Response(404, json={"error": "unmocked", "url": url})

    from app.core.config import GlitchTipConfig

    settings = Settings(
        public_origin="https://telemetry.maapetit.com",
        database_url="sqlite+aiosqlite:///:memory:",
        session_secret=SECRET,
        owner_logins=["architect9331"],
        glitchtip=GlitchTipConfig(org="maapetit", project_id=1, token="gt_tok"),
        enable_network_sync=False,
    )
    mock_http = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    app = create_app(settings, http_client=mock_http, auto_create_tables=True)
    return app, mock_http, settings


@pytest.mark.asyncio
async def test_glitchtip_blocks_other_project_issues_and_sanitizes_notes(tmp_path):
    from asgi_lifespan import LifespanManager

    # Issue 42 belongs to project 7, we are configured for project 1 -> reject everywhere.
    app, mock_http, settings = _glitchtip_app(tmp_path, issue_project_id=7)
    cookies = _owner_cookies(settings)
    try:
        async with LifespanManager(app):
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app), base_url="http://testserver"
            ) as client:
                assert (
                    await client.get("/api/errors/detail?id=42", cookies=cookies)
                ).status_code == 404
                r_status = await client.post(
                    "/api/errors/action",
                    json={"issue_id": "42", "action": "status", "status": "resolved"},
                    cookies=cookies,
                )
                assert r_status.status_code == 404
                r_note = await client.post(
                    "/api/errors/action",
                    json={"issue_id": "42", "action": "note", "text": "hello"},
                    cookies=cookies,
                )
                assert r_note.status_code == 404
    finally:
        await mock_http.aclose()

    # Own-project issue: the note is normalized and sanitized instead of echoed raw.
    app_ok, mock_ok, settings_ok = _glitchtip_app(tmp_path, issue_project_id=1)
    cookies_ok = _owner_cookies(settings_ok)
    try:
        async with LifespanManager(app_ok):
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app_ok), base_url="http://testserver"
            ) as client:
                assert (
                    await client.get("/api/errors/detail?id=42", cookies=cookies_ok)
                ).status_code == 200
                r_note = await client.post(
                    "/api/errors/action",
                    json={"issue_id": "42", "action": "note", "text": "hello"},
                    cookies=cookies_ok,
                )
                assert r_note.status_code == 200
                comment = r_note.json()["comment"]
                assert set(comment) == {"id", "date_created", "text"}
                assert "secretuser" not in comment["text"]
    finally:
        await mock_ok.aclose()


# --------------------------------------------------------------------------- #
# low: CSV formula injection + lock expiry timezone
# --------------------------------------------------------------------------- #

@pytest.mark.asyncio
async def test_audit_csv_escapes_formula_injection(test_env):
    app = test_env["app"]
    client = test_env["client"]
    owner = test_env["cookie_for"]("architect9331", "owner")

    from app.db.models import AuditLog

    async with app.state.session_factory() as db:
        db.add(
            AuditLog(
                ts=datetime(2026, 12, 14, 12, 0, 0, tzinfo=timezone.utc),
                actor="=cmd|' /C calc'!A0",
                actor_tier="",
                category="system",
                action="+SUM(A1:A2)",
                target="@evil",
                detail={"note": "-1+1"},
            )
        )
        await db.commit()

    r_csv = await client.get("/api/admin/audit?format=csv&limit=200", cookies=owner)
    assert r_csv.status_code == 200
    rows = list(csv.reader(io.StringIO(r_csv.text)))
    evil = [row for row in rows if row and row[2] == "'=cmd|' /C calc'!A0"]
    assert evil, "formula-prefixed actor must be neutralized with a leading quote"
    assert evil[0][5] == "'+SUM(A1:A2)"
    assert evil[0][6] == "'@evil"
    assert not any(cell.startswith(("=", "+", "-", "@")) for row in rows[1:] for cell in row)


@pytest.mark.asyncio
async def test_annotation_lock_expiry_handles_non_utc_timestamps(test_env, monkeypatch):
    app = test_env["app"]
    client = test_env["client"]
    owner = test_env["cookie_for"]("architect9331", "owner")

    from app.api import admin as admin_mod
    from app.db.models import Dataset, DatasetItem

    fixed_now = datetime(2026, 12, 14, 12, 0, 0, tzinfo=timezone.utc)
    monkeypatch.setattr(admin_mod, "utcnow", lambda: fixed_now)
    tz_plus8 = timezone(timedelta(hours=8))
    future_plus8 = fixed_now.astimezone(tz_plus8) + timedelta(hours=1)
    async with app.state.session_factory() as db:
        db.add(
            Dataset(
                id="lock_ds",
                name="Lock dataset",
                task_type="yolo",
                classes=[{"id": 0, "name": "fish"}],
                created_by="architect9331",
            )
        )
        await db.flush()
        db.add(
            DatasetItem(
                dataset_id="lock_ds",
                token="locktoken1",
                filename="a.png",
                rel_image_path="lock_ds/images/train/a.png",
                status="claimed",
                lock_owner="bob_core",
                # Future moment expressed in UTC+8: a naive tzinfo overwrite would
                # have marked this lock expired.
                lock_expires_at=future_plus8,
            )
        )
        await db.commit()

    lock_rows = (await client.get("/api/admin/annotations/locks", cookies=owner)).json()["locks"]
    row = next(r for r in lock_rows if r["lock_owner"] == "bob_core")
    assert row["expired"] is False
    assert row["lock_expires_at"] > int(fixed_now.timestamp())
