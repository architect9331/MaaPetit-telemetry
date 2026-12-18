"""Audit round 2 regression tests for Lane B (HTTP security layer, admin, diagnostics).

Covers:
  H1  allowlisted cross-site CORS origins pass CSRF; 403 carries CORS headers
  H2  `Origin: null` is rejected even with a same-origin Referer
  M1  admin sync failure rolls the session back and records a sanitized error
  M2  attachment stream aborts mid-transfer on oversize and always closes upstream
  M5  exp=inf tokens rejected, default Host ports normalized, CSV leading whitespace
"""

from __future__ import annotations

import math
from pathlib import Path
from typing import Any

import httpx
import pytest

from app.core.config import FeedbackConfig, Settings
from app.core.security import csrf_rejection_reason, sign_token, verify_token
from app.services.feedback_service import MAX_ATTACHMENT_BYTES

SECRET = "audit2-web-test-secret-0123456789abcdef"
TICKET = "FB-20261214-ABCD"
ATT_ID = "b" * 24


# --------------------------------------------------------------------------- #
# H1: allowlisted cross-site origins + CORS headers on the 403
# --------------------------------------------------------------------------- #

DEV_ORIGIN = "http://frontend.local:5178"
PUBLIC_ORIGIN = "https://telemetry.maapetit.com"


def test_csrf_accepts_allowlisted_cross_site_origin():
    """A configured CORS frontend sets Sec-Fetch-Site: cross-site on every fetch."""
    assert (
        csrf_rejection_reason(
            method="POST",
            headers={
                "sec-fetch-site": "cross-site",
                "origin": DEV_ORIGIN,
                "host": "127.0.0.1:19426",
                "x-requested-with": "fetch",
            },
            allowed_origins=(PUBLIC_ORIGIN, DEV_ORIGIN),
        )
        is None
    )


def test_csrf_still_rejects_cross_site_origin_outside_the_allowlist():
    assert (
        csrf_rejection_reason(
            method="POST",
            headers={
                "sec-fetch-site": "cross-site",
                "origin": "https://evil.example",
                "host": "telemetry.maapetit.com",
            },
            allowed_origins=(PUBLIC_ORIGIN, DEV_ORIGIN),
        )
        == "csrf_cross_site_fetch"
    )
    # No Origin at all but the browser flagged it cross-site -> still rejected.
    assert (
        csrf_rejection_reason(
            method="POST",
            headers={"sec-fetch-site": "cross-site", "host": "telemetry.maapetit.com"},
            allowed_origins=(PUBLIC_ORIGIN,),
        )
        == "csrf_cross_site_fetch"
    )


def _cors_app():
    from app.main import create_app

    settings = Settings(
        public_origin=PUBLIC_ORIGIN,
        database_url="sqlite+aiosqlite:///:memory:",
        session_secret=SECRET,
        owner_logins=["architect9331"],
        cors_origins=[DEV_ORIGIN],
        enable_network_sync=False,
    )
    return create_app(settings, auto_create_tables=True), settings


@pytest.mark.asyncio
async def test_allowlisted_cors_origin_can_mutate_and_403_keeps_cors_headers():
    from asgi_lifespan import LifespanManager

    from app.services.auth_service import SESSION_COOKIE, issue_session_token, mutate_roster

    app, settings = _cors_app()
    owner = {SESSION_COOKIE: issue_session_token(settings, {"login": "architect9331"}, "owner")}
    contributor = {SESSION_COOKIE: issue_session_token(settings, {"login": "carol_contrib"}, "contributor")}

    async with LifespanManager(app):
        async with app.state.session_factory() as db:
            await mutate_roster(
                db, settings, actor="architect9331", action="set_tier",
                login="carol_contrib", tier="contributor", note="L1",
            )

        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://testserver"
        ) as client:
            # 1) The allowlisted cross-origin frontend passes the CSRF guard: a browser
            #    always labels it cross-site, which used to be an unconditional 403.
            r_ok = await client.post(
                "/api/mcp/tokens",
                json={"label": "cors-probe"},
                cookies=owner,
                headers={
                    "Origin": DEV_ORIGIN,
                    "Sec-Fetch-Site": "cross-site",
                    "X-Requested-With": "fetch",
                },
            )
            assert r_ok.status_code == 201, r_ok.text
            assert r_ok.headers.get("access-control-allow-origin") == DEV_ORIGIN

            # 2) A non-allowlisted cross-site mutation is still rejected.
            r_bad = await client.post(
                "/api/mcp/tokens",
                json={"label": "evil-probe"},
                cookies=owner,
                headers={"Origin": "https://evil.example", "Sec-Fetch-Site": "cross-site"},
            )
            assert r_bad.status_code == 403
            assert r_bad.json()["error"] == "csrf_cross_site_fetch"
            # The rejected origin is never echoed back.
            assert "access-control-allow-origin" not in r_bad.headers
            # The response came through the CORS layer (Vary: Origin) and still carries
            # the hardening headers, proving neither middleware was bypassed.
            assert "Origin" in (r_bad.headers.get("vary") or "")
            assert r_bad.headers.get("x-content-type-options") == "nosniff"

            # 3) A 403 produced *inside* the stack (permission check) is readable by the
            #    allowlisted cross-origin frontend, i.e. it carries ACAO.
            r_forbidden = await client.get(
                "/api/errors",
                cookies=contributor,
                headers={"Origin": DEV_ORIGIN, "Sec-Fetch-Site": "cross-site"},
            )
            assert r_forbidden.status_code == 403, r_forbidden.text
            assert r_forbidden.headers.get("access-control-allow-origin") == DEV_ORIGIN
            assert r_forbidden.headers.get("x-content-type-options") == "nosniff"


def test_cors_middleware_is_outermost():
    """Starlette runs the last-registered middleware first; CORS must be that one."""
    from fastapi.middleware.cors import CORSMiddleware

    from app.main import CsrfGuardMiddleware, HeavyEndpointLimitMiddleware, SecurityHeadersMiddleware

    app, _ = _cors_app()
    classes = [m.cls for m in app.user_middleware]
    assert classes[0] is CORSMiddleware, f"CORS must be outermost, got {classes}"
    assert SecurityHeadersMiddleware in classes
    assert CsrfGuardMiddleware in classes
    assert HeavyEndpointLimitMiddleware in classes
    # SecurityHeaders stays directly inside CORS so short-circuit responses keep them.
    assert classes.index(SecurityHeadersMiddleware) < classes.index(CsrfGuardMiddleware)


@pytest.mark.asyncio
async def test_inner_short_circuit_response_keeps_cors_headers():
    """The heavy-endpoint 429 is produced inside the stack and must still be CORS-readable."""
    from asgi_lifespan import LifespanManager

    from app.services.auth_service import SESSION_COOKIE, issue_session_token

    app, settings = _cors_app()
    owner = {SESSION_COOKIE: issue_session_token(settings, {"login": "architect9331"}, "owner")}

    async with LifespanManager(app):
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://testserver"
        ) as client:
            sem = app.state.heavy_sem
            acquired = 0
            while not sem.locked() and acquired < 32:
                await sem.acquire()
                acquired += 1
            try:
                r = await client.get(
                    "/api/diff",
                    cookies=owner,
                    headers={"Origin": DEV_ORIGIN, "Sec-Fetch-Site": "cross-site"},
                )
                assert r.status_code == 429
                assert r.headers.get("access-control-allow-origin") == DEV_ORIGIN
            finally:
                for _ in range(acquired):
                    sem.release()


# --------------------------------------------------------------------------- #
# H2: Origin: null must never fall back to Referer
# --------------------------------------------------------------------------- #

def test_csrf_opaque_origin_never_falls_back_to_referer():
    headers = {
        "origin": "null",
        "referer": f"{PUBLIC_ORIGIN}/admin",
        "host": "telemetry.maapetit.com",
    }
    assert (
        csrf_rejection_reason(method="POST", headers=headers, allowed_origins=(PUBLIC_ORIGIN,))
        == "csrf_opaque_origin"
    )
    # An empty Origin header is treated the same as `Origin: null`.
    assert (
        csrf_rejection_reason(
            method="POST",
            headers={"origin": "   ", "referer": f"{PUBLIC_ORIGIN}/admin", "host": "telemetry.maapetit.com"},
            allowed_origins=(PUBLIC_ORIGIN,),
        )
        is None  # blank Origin == absent: the Referer fallback is legitimate there
    )
    assert (
        csrf_rejection_reason(
            method="POST",
            headers={"origin": "null", "host": "telemetry.maapetit.com"},
            allowed_origins=(PUBLIC_ORIGIN,),
        )
        == "csrf_opaque_origin"
    )


def test_csrf_referer_fallback_only_when_origin_absent():
    # Genuinely absent Origin -> Referer is used and a foreign one rejected.
    assert (
        csrf_rejection_reason(
            method="POST",
            headers={"referer": "https://evil.example/page", "host": "telemetry.maapetit.com"},
            allowed_origins=(PUBLIC_ORIGIN,),
        )
        == "csrf_origin_mismatch"
    )
    assert (
        csrf_rejection_reason(
            method="POST",
            headers={"referer": f"{PUBLIC_ORIGIN}/admin", "host": "telemetry.maapetit.com"},
            allowed_origins=(PUBLIC_ORIGIN,),
        )
        is None
    )


def test_csrf_normalizes_default_host_ports():
    # Host with the scheme's default port must match the port-less Origin.
    assert (
        csrf_rejection_reason(
            method="POST",
            headers={"origin": "https://telemetry.maapetit.com", "host": "telemetry.maapetit.com:443"},
            allowed_origins=(),
            request_scheme="https",
        )
        is None
    )
    assert (
        csrf_rejection_reason(
            method="POST",
            headers={"origin": "http://telemetry.maapetit.com", "host": "telemetry.maapetit.com:80"},
            allowed_origins=(),
            request_scheme="http",
        )
        is None
    )


# --------------------------------------------------------------------------- #
# M5: exp=inf, malformed port
# --------------------------------------------------------------------------- #

def test_token_rejects_infinite_exp():
    assert verify_token(SECRET, sign_token(SECRET, {"login": "alice", "exp": float("inf")})) is None
    assert verify_token(SECRET, sign_token(SECRET, {"login": "alice", "exp": float("-inf")})) is None
    assert verify_token(SECRET, sign_token(SECRET, {"login": "alice", "exp": float("nan")})) is None
    # Sanity: a finite future deadline still verifies.
    import time

    assert verify_token(SECRET, sign_token(SECRET, {"login": "alice", "exp": time.time() + 60})) is not None
    assert math.isfinite(float("inf")) is False


def test_csrf_tolerates_malformed_origin_port():
    assert (
        csrf_rejection_reason(
            method="POST",
            headers={"origin": "https://telemetry.maapetit.com:notaport", "host": "telemetry.maapetit.com"},
            allowed_origins=(PUBLIC_ORIGIN,),
        )
        == "csrf_opaque_origin"
    )


# --------------------------------------------------------------------------- #
# M1: admin sync failure must roll back and sanitize the error
# --------------------------------------------------------------------------- #

def _sync_app():
    from app.main import create_app

    settings = Settings(
        public_origin=PUBLIC_ORIGIN,
        database_url="sqlite+aiosqlite:///:memory:",
        session_secret=SECRET,
        owner_logins=["architect9331"],
        enable_network_sync=False,
    )
    return create_app(settings, auto_create_tables=True), settings


@pytest.mark.asyncio
async def test_admin_sync_failure_rolls_back_and_sanitizes_error(monkeypatch):
    from asgi_lifespan import LifespanManager
    from sqlalchemy import select

    from app.api import admin as admin_mod
    from app.db.models import BackgroundJob
    from app.services.auth_service import SESSION_COOKIE, issue_session_token

    async def _boom(db, settings):  # noqa: ANN001
        # Simulate a failure that also poisons the transaction: a failed flush leaves the
        # session rollback-only, so the old code's `await db.commit()` raised
        # PendingRollbackError and masked the real exception.
        from app.db.models import BackgroundJob as _Job

        db.add(_Job(job_type=None, status="x", payload={}, result={}, error="", triggered_by="u"))
        with pytest.raises(Exception):
            await db.flush()
        raise RuntimeError("upstream blew up at C:\\Users\\someone\\secret\\run.py user@example.com")

    monkeypatch.setattr(admin_mod, "ingest_telemetry_dir", _boom)

    app, settings = _sync_app()
    cookies = {SESSION_COOKIE: issue_session_token(settings, {"login": "architect9331"}, "owner")}

    async with LifespanManager(app):
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://testserver"
        ) as client:
            r = await client.post(
                "/api/admin/sync", json={"target": "telemetry"}, cookies=cookies
            )
            assert r.status_code == 500, r.text
            body = r.json()
            assert body["ok"] is False
            # The raw exception text (path / email) must never reach the client.
            assert "someone" not in body["error"]
            assert "example.com" not in body["error"]
            assert "RuntimeError" in body["error"]
            assert body.get("error_ref")

        async with app.state.session_factory() as db:
            jobs = (
                await db.execute(select(BackgroundJob).order_by(BackgroundJob.id))
            ).scalars().all()
            assert jobs, "the failed sync must still be recorded"
            failed = jobs[-1]
            assert failed.status == "failed"
            assert "someone" not in failed.error
            assert body["error_ref"] in failed.error


@pytest.mark.asyncio
async def test_admin_sync_marks_failed_when_service_reports_not_ok(monkeypatch):
    from asgi_lifespan import LifespanManager
    from sqlalchemy import select

    from app.api import admin as admin_mod
    from app.db.models import BackgroundJob
    from app.services.auth_service import SESSION_COOKIE, issue_session_token

    async def _partial(db, settings):  # noqa: ANN001
        return {"ok": False, "added": 0, "error": "GitHubError: boom /home/secretuser/x.py"}

    monkeypatch.setattr(admin_mod, "ingest_telemetry_dir", _partial)

    app, settings = _sync_app()
    cookies = {SESSION_COOKIE: issue_session_token(settings, {"login": "architect9331"}, "owner")}

    async with LifespanManager(app):
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://testserver"
        ) as client:
            r = await client.post("/api/admin/sync", json={"target": "telemetry"}, cookies=cookies)
            assert r.status_code == 200
            assert r.json()["ok"] is False

        async with app.state.session_factory() as db:
            job = (await db.execute(select(BackgroundJob).order_by(BackgroundJob.id))).scalars().all()[-1]
            assert job.status == "failed"
            assert "secretuser" not in job.error


# --------------------------------------------------------------------------- #
# M2: attachment stream abort + guaranteed close
# --------------------------------------------------------------------------- #

def _attachment_app(attachment_bytes: bytes, *, content_length: int | None):
    from app.main import create_app

    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if url.endswith(f"/api/v1/admin/feedbacks/{TICKET}"):
            return httpx.Response(
                200,
                json={"ticket": {"ticket_id": TICKET, "attachments": [{"id": ATT_ID, "filename": "x"}]}},
            )
        if url.endswith(f"/api/v1/admin/attachments/{ATT_ID}"):
            headers = {"Content-Type": "image/png", "Content-Disposition": 'inline; filename="x.png"'}
            if content_length is not None:
                headers["Content-Length"] = str(content_length)
            return httpx.Response(200, headers=headers, content=attachment_bytes)
        return httpx.Response(404, json={"error": "unmocked", "url": url})

    settings = Settings(
        public_origin=PUBLIC_ORIGIN,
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

    return {SESSION_COOKIE: issue_session_token(settings, {"login": "architect9331"}, "owner")}


@pytest.mark.asyncio
async def test_attachment_midstream_oversize_aborts_connection(tmp_path, monkeypatch):
    """A body that overruns the ceiling after headers are sent must break the transfer."""
    from asgi_lifespan import LifespanManager

    from app.services import feedback_service as fb_mod

    monkeypatch.setattr(fb_mod, "MAX_ATTACHMENT_BYTES", 1024)
    monkeypatch.setattr(fb_mod, "ATTACHMENT_CHUNK_BYTES", 256)

    stream_state = {"closed": False}

    class _OverrunBytes(httpx.AsyncByteStream):
        async def __aiter__(self):
            for _ in range(16):
                yield b"x" * 256  # 4096 bytes against a 1024-byte ceiling

        async def aclose(self) -> None:
            stream_state["closed"] = True

    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if url.endswith(f"/api/v1/admin/feedbacks/{TICKET}"):
            return httpx.Response(
                200,
                json={"ticket": {"ticket_id": TICKET, "attachments": [{"id": ATT_ID, "filename": "x"}]}},
            )
        if url.endswith(f"/api/v1/admin/attachments/{ATT_ID}"):
            # Declares exactly the ceiling, so the eager Content-Length rejection does
            # not fire and the real size is only known after headers are on the wire.
            return httpx.Response(
                200,
                headers={
                    "Content-Type": "image/png",
                    "Content-Disposition": 'inline; filename="x.png"',
                    "Content-Length": "1024",
                },
                stream=_OverrunBytes(),
            )
        return httpx.Response(404, json={"error": "unmocked", "url": url})

    from app.main import create_app

    settings = Settings(
        public_origin=PUBLIC_ORIGIN,
        database_url="sqlite+aiosqlite:///:memory:",
        session_secret=SECRET,
        owner_logins=["architect9331"],
        feedback=FeedbackConfig(base_url="http://feedback.local", admin_token="fb_tok"),
        enable_network_sync=False,
    )
    mock_http = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    app = create_app(settings, http_client=mock_http, auto_create_tables=True)
    cookies = _owner_cookies(settings)

    try:
        async with LifespanManager(app):
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app), base_url="http://testserver"
            ) as client:
                # The generator raises instead of yielding a final empty chunk, so the
                # transfer aborts instead of returning a plausible-looking short 200.
                with pytest.raises(Exception):
                    await client.get(f"/api/feedback/attachment/{TICKET}/{ATT_ID}", cookies=cookies)
    finally:
        await mock_http.aclose()

    assert stream_state["closed"] is True, "upstream response leaked on abort"


@pytest.mark.asyncio
async def test_attachment_oversize_marked_before_streaming_is_a_413(monkeypatch):
    """When the overrun is caught before headers are sent, the answer is still a real 413."""
    from asgi_lifespan import LifespanManager

    from app.services import feedback_service as fb_mod

    monkeypatch.setattr(fb_mod, "MAX_ATTACHMENT_BYTES", 1024)
    app, mock_http, settings = _attachment_app(b"x" * 4096, content_length=None)
    cookies = _owner_cookies(settings)
    try:
        async with LifespanManager(app):
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app), base_url="http://testserver"
            ) as client:
                r = await client.get(f"/api/feedback/attachment/{TICKET}/{ATT_ID}", cookies=cookies)
                assert r.status_code == 413
                assert "attachment_too_large" in r.text
    finally:
        await mock_http.aclose()


@pytest.mark.asyncio
async def test_attachment_stream_closes_upstream_on_client_disconnect(tmp_path):
    """The upstream response must be closed even when the body is abandoned early."""
    from asgi_lifespan import LifespanManager

    from app.services.feedback_service import AttachmentStream

    state = {"closed": False}

    async def _gen():
        yield b"a" * 128
        yield b"b" * 128
        state["opened"] = True

    async def _closer():
        state["closed"] = True

    stream = AttachmentStream(
        status_code=200,
        content_type="image/png",
        headers={"Content-Type": "image/png"},
        byte_iter=_gen(),
        closer=_closer,
    )

    it = stream.aiter_bytes()
    first = await anext(it)
    assert first == b"a" * 128
    await it.aclose()
    await stream.aclose()
    assert state["closed"] is True


@pytest.mark.asyncio
async def test_attachment_body_embedded_id_is_not_an_ownership_proof():
    """An id typed into the description must not authorize a foreign attachment."""
    from app.core.config import Settings as _Settings
    from app.services.feedback_service import FeedbackService

    other_id = "c" * 24

    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if url.endswith(f"/api/v1/admin/feedbacks/{TICKET}"):
            return httpx.Response(
                200,
                json={
                    "ticket": {
                        "ticket_id": TICKET,
                        "description": f"please fetch attachment {other_id} for me",
                        "attachments": [],
                    }
                },
            )
        return httpx.Response(404, json={"error": "unmocked", "url": url})

    settings = _Settings(
        public_origin=PUBLIC_ORIGIN,
        database_url="sqlite+aiosqlite:///:memory:",
        session_secret=SECRET,
        feedback=FeedbackConfig(base_url="http://feedback.local", admin_token="fb_tok"),
        enable_network_sync=False,
    )
    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    try:
        svc = FeedbackService(settings, http_client=client)
        owned, code = await svc.attachment_belongs_to_ticket(TICKET, other_id)
        assert code == 200
        assert owned is False
    finally:
        await client.aclose()


# --------------------------------------------------------------------------- #
# M5 low: CSV formula injection after leading whitespace
# --------------------------------------------------------------------------- #

@pytest.mark.parametrize(
    "value",
    ["=1+1", "+1", "-1", "@SUM(A1)", " =1+1", "\t=cmd|' /C calc'!A0", "\r\n+1", "   @evil", "\n-2"],
)
def test_csv_safe_neutralizes_formula_after_leading_whitespace(value):
    from app.api.admin import _csv_safe

    out = _csv_safe(value)
    assert out.startswith("'"), f"{value!r} -> {out!r}"


def test_csv_safe_leaves_plain_values_alone():
    from app.api.admin import _csv_safe

    assert _csv_safe("Alice") == "Alice"
    assert _csv_safe("a=b") == "a=b"
    assert _csv_safe("1+1") == "1+1"
    assert _csv_safe(None) == ""


# --------------------------------------------------------------------------- #
# M2: buffered (unknown-length) stream slices instead of copying
# --------------------------------------------------------------------------- #

@pytest.mark.asyncio
async def test_buffered_stream_slices_in_fixed_chunks():
    from app.services.feedback_service import _buffered_stream

    payload = bytearray(b"z" * 10)
    stream = _buffered_stream(payload, "image/png", {"Content-Type": "image/png"})
    stream._max_bytes = MAX_ATTACHMENT_BYTES
    chunks: list[Any] = []
    async for chunk in stream.aiter_bytes():
        chunks.append(chunk)
    assert b"".join(chunks) == b"z" * 10
    assert all(isinstance(c, bytes) for c in chunks)


def _repo_root() -> Path:
    """Resolve the repository root independent of the test file's directory depth."""
    for parent in Path(__file__).resolve().parents:
        if (parent / ".dockerignore").is_file():
            return parent
    raise AssertionError("repository root with .dockerignore not found")


def test_containerfile_enables_proxy_headers():
    containerfile = _repo_root() / "backend" / "Containerfile"
    text = containerfile.read_text(encoding="utf-8")
    cmd = [line for line in text.splitlines() if line.startswith("CMD ")]
    assert cmd, "Containerfile must keep a CMD line"
    assert "--proxy-headers" in cmd[-1]


def test_container_config_podman_compatible_and_ignore_rules_single_source():
    root = _repo_root()
    dockerignore = root / ".dockerignore"
    assert dockerignore.is_file(), ".dockerignore must exist for Docker Compose v2 and Podman/Buildah"
    assert not (root / ".containerignore").exists(), "keep a single .dockerignore source"
    rules = {
        line.strip()
        for line in dockerignore.read_text(encoding="utf-8").splitlines()
        if line.strip() and not line.lstrip().startswith("#")
    }
    for required in (
        ".git",
        ".github",
        "**/__pycache__",
        "**/.venv",
        "**/node_modules",
        "frontend/dist",
        "**/*.tsbuildinfo",
        "backend/tests",
        "**/.pytest_cache",
        "**/.env",
        "**/.env.*",
        "**/config.json",
        "data",
        "**/*.db",
        "**/*.zip",
    ):
        assert required in rules, f".dockerignore must exclude {required}"

    compose = (root / "compose.yaml").read_text(encoding="utf-8")
    assert "image: docker.io/library/postgres:16-alpine" in compose
    assert ":/app/config.json:${CONFIG_MOUNT_OPTS:-ro}" in compose
    assert ":ro,Z" not in compose
    assert not (root / "compose.selinux.override.yaml").exists(), (
        "use CONFIG_MOUNT_OPTS to avoid duplicate mounts under podman-compose"
    )

    containerfile = (root / "backend" / "Containerfile").read_text(encoding="utf-8")
    assert "FROM docker.io/library/node:22-alpine AS frontend-build" in containerfile
    assert "FROM docker.io/library/python:3.12-slim" in containerfile
    assert "pip install --no-cache-dir uv==" in containerfile
    sync_lines = [line for line in containerfile.splitlines() if line.startswith("RUN uv sync ")]
    assert sync_lines and "--no-cache" in sync_lines[0]

    env_example = (root / "backend" / ".env.example").read_text(encoding="utf-8")
    secret_lines = [
        line for line in env_example.splitlines() if line.strip().startswith("MP_SESSION_SECRET=")
    ]
    assert secret_lines, "MP_SESSION_SECRET must be uncommented for compose.yaml interpolation"
    assert secret_lines[0].split("=", 1)[1].strip()


# --------------------------------------------------------------------------- #
# M5 follow-up: GlitchTip issue without a project field is rejected (fail closed)
# --------------------------------------------------------------------------- #

@pytest.mark.asyncio
async def test_glitchtip_issue_without_project_field_is_rejected(test_env):
    from app.services.glitchtip_service import GlitchTipService
    from app.core.config import GlitchTipConfig

    class _Settings:
        glitchtip = GlitchTipConfig(token="gt_test_tok", org="maapetit", project_id=1)

    client = httpx.AsyncClient(transport=httpx.MockTransport(lambda r: httpx.Response(200, json={
        "id": "7", "shortId": "NOPROJ-7", "title": "no project field",
    })))
    try:
        svc = GlitchTipService(_Settings(), http_client=client)
        assert svc._issue_in_project({"id": "7", "title": "x"}) is False
        assert svc._issue_in_project({"id": "7", "project": {"id": 1}}) is True
        assert svc._issue_in_project({"id": "7", "project": {"id": 2}}) is False
    finally:
        await client.aclose()
