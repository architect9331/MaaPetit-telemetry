"""Regression tests for PR #1 round-2 misc fixes (bundles, feedback, middleware)."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from types import SimpleNamespace
import zipfile

import pytest

from app.core.config import FeedbackConfig, Settings
from app.services import bundles_service as bundles_mod
from app.services.bundles_service import BundlesService
from app.services.feedback_service import FeedbackService, _attachment_ids


def _settings(**kwargs) -> Settings:
    base = dict(
        public_origin="http://127.0.0.1:19426",
        database_url="sqlite+aiosqlite:///:memory:",
        session_secret="test-" + "z" * 48,
        enable_network_sync=False,
    )
    base.update(kwargs)
    return Settings(**base)


def _bundle_name() -> str:
    return "ab" * 32 + ".zip"


def _make_bundle(path: Path, entries: dict[str, bytes]) -> None:
    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for name, data in entries.items():
            zf.writestr(name, data)


# --------------------------------------------------------------------------- #
# Bundles: extension-based MIME + stat race
# --------------------------------------------------------------------------- #


@pytest.mark.parametrize(
    ("ext", "expected"),
    [
        (".png", "image/png"),
        (".jpg", "image/jpeg"),
        (".jpeg", "image/jpeg"),
        (".webp", "image/webp"),
        (".gif", "image/gif"),
        (".bmp", "image/bmp"),
    ],
)
def test_bundle_entry_image_mime_matches_extension(tmp_path, ext, expected):
    name = _bundle_name()
    _make_bundle(tmp_path / name, {f"images/shot{ext}": b"binary-image-bytes"})
    svc = BundlesService(tmp_path)

    code, raw, ctype = svc.read_entry_image(name, f"images/shot{ext}")

    assert code == 200
    assert raw == b"binary-image-bytes"
    assert ctype == expected


def test_bundle_inspect_returns_404_when_pruned_during_read(tmp_path, monkeypatch):
    name = _bundle_name()
    bundle_path = tmp_path / name
    _make_bundle(bundle_path, {"app.log": b"hello"})
    real_zip = zipfile.ZipFile

    class _PruneOnClose:
        def __init__(self, file, mode="r", *args, **kwargs):
            self._file = file
            self._inner = real_zip(file, mode, *args, **kwargs)

        def __enter__(self):
            return self._inner.__enter__()

        def __exit__(self, *exc):
            try:
                return self._inner.__exit__(*exc)
            finally:
                Path(self._file).unlink(missing_ok=True)

    monkeypatch.setattr(bundles_mod.zipfile, "ZipFile", _PruneOnClose)

    code, payload = BundlesService(tmp_path).inspect_bundle(name)

    assert code == 404
    assert payload == {"ok": False, "error": "bundle_not_found"}


def test_bundle_inspect_still_works_for_existing_file(tmp_path):
    name = _bundle_name()
    _make_bundle(tmp_path / name, {"app.log": b"hello"})
    code, payload = BundlesService(tmp_path).inspect_bundle(name)
    assert code == 200
    assert payload["bundle"]["name"] == name
    assert payload["bundle"]["entries"][0]["name"] == "app.log"


# --------------------------------------------------------------------------- #
# HeavyEndpointLimitMiddleware: lightweight GET is not rate-limited
# --------------------------------------------------------------------------- #


class _DummyASGI:
    def __init__(self) -> None:
        self.called = 0

    async def __call__(self, scope, receive, send):
        self.called += 1
        await send({"type": "http.response.start", "status": 204, "headers": []})
        await send({"type": "http.response.body", "body": b""})


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "path",
    ["/api/admin/sync", "/api/datasets/fish_det/releases"],
)
async def test_heavy_limit_exempts_lightweight_get(path):
    import asyncio

    from app.main import HeavyEndpointLimitMiddleware

    inner = _DummyASGI()
    mw = HeavyEndpointLimitMiddleware(inner)
    sem = asyncio.Semaphore(1)
    await sem.acquire()
    scope = {
        "type": "http",
        "method": "GET",
        "path": path,
        "headers": [],
        "app": SimpleNamespace(state=SimpleNamespace(heavy_sem=sem)),
    }
    sent: list[dict] = []

    async def receive():
        return {"type": "http.request", "body": b"", "more_body": False}

    async def send(message):
        sent.append(message)

    try:
        await mw(scope, receive, send)
    finally:
        sem.release()

    assert inner.called == 1
    assert sent[0]["status"] == 204


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "path",
    ["/api/admin/sync", "/api/datasets/fish_det/releases", "/api/diff"],
)
async def test_heavy_limit_blocks_post_or_other_heavy_get(path):
    import asyncio

    from app.main import HeavyEndpointLimitMiddleware

    inner = _DummyASGI()
    mw = HeavyEndpointLimitMiddleware(inner)
    sem = asyncio.Semaphore(1)
    await sem.acquire()
    method = "POST" if path != "/api/diff" else "GET"
    scope = {
        "type": "http",
        "method": method,
        "path": path,
        "headers": [],
        "app": SimpleNamespace(state=SimpleNamespace(heavy_sem=sem)),
    }
    sent: list[dict] = []

    async def receive():
        return {"type": "http.request", "body": b"", "more_body": False}

    async def send(message):
        sent.append(message)

    try:
        await mw(scope, receive, send)
    finally:
        sem.release()

    assert inner.called == 0
    assert sent[0]["status"] == 429


# --------------------------------------------------------------------------- #
# FeedbackService: shared caches, URL validation, attachment ref parsing
# --------------------------------------------------------------------------- #


@pytest.mark.asyncio
async def test_feedback_upstream_and_mock_caches_are_shared_across_instances(
    tmp_path, monkeypatch
):
    mock_file = tmp_path / "fb_mock.json"
    mock_file.write_text(
        json.dumps({"items": [{"ticket_id": "FB-20261214-ABCD", "status": "pending"}]}),
        encoding="utf-8",
    )
    settings = _settings(feedback=FeedbackConfig(mock_file=str(mock_file)))

    svc1 = FeedbackService(settings)
    svc2 = FeedbackService(settings)
    await svc1._ensure_mock_loaded()
    await svc2._ensure_mock_loaded()
    assert svc1._mock_data is not None
    assert svc1._mock_data is svc2._mock_data

    # Upstream resolution is cached process-wide per (base_url, token, config path).
    calls: list[tuple[str, str]] = []
    orig = FeedbackService._resolve_upstream_uncached

    def _spy(self):
        result = orig(self)
        calls.append(result)
        return result

    monkeypatch.setattr(FeedbackService, "_resolve_upstream_uncached", _spy)
    token = "tok-" + "q" * 24
    upstream_settings = _settings(
        feedback=FeedbackConfig(base_url="http://feedback-cache.local", admin_token=token)
    )
    first = FeedbackService(upstream_settings). _resolve_upstream()
    second = FeedbackService(upstream_settings)._resolve_upstream()
    assert first == second == ("http://feedback-cache.local", token)
    assert len(calls) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "bad_url",
    [
        "javascript:alert(1)",
        "file:///etc/passwd",
        "data:text/html,<script>alert(1)</script>",
        "ftp://example.com/issue/1",
        "//evil.example/issue/1",
        "https://example.com/issue/1\nX-Injected: 1",
    ],
)
async def test_feedback_update_rejects_non_http_issue_url(tmp_path, bad_url):
    mock_file = tmp_path / "fb_mock.json"
    mock_file.write_text(
        json.dumps(
            {"items": [{"ticket_id": "FB-20261214-ABCD", "status": "pending", "title": "t"}]}
        ),
        encoding="utf-8",
    )
    settings = _settings(feedback=FeedbackConfig(mock_file=str(mock_file)))
    svc = FeedbackService(settings)

    code, payload = await svc.update_feedback(
        "FB-20261214-ABCD", {"github_issue_url": bad_url}, tier_rank=3
    )

    assert code == 400
    assert payload["error"] == "invalid_github_issue_url"


@pytest.mark.asyncio
async def test_feedback_update_accepts_http_issue_url(tmp_path):
    mock_file = tmp_path / "fb_mock.json"
    mock_file.write_text(
        json.dumps(
            {"items": [{"ticket_id": "FB-20261214-ABCD", "status": "pending", "title": "t"}]}
        ),
        encoding="utf-8",
    )
    settings = _settings(feedback=FeedbackConfig(mock_file=str(mock_file)))
    svc = FeedbackService(settings)

    url = "https://github.com/architect9331/MaaPetit/issues/42"
    code, payload = await svc.update_feedback(
        "FB-20261214-ABCD", {"github_issue_url": url}, tier_rank=3
    )

    assert code == 200
    assert payload["ticket"]["github_issue_url"] == url


def test_attachment_ids_strip_query_and_fragment():
    ticket = {
        "attachments": [
            {"id": "a" * 24 + "?download=1#frag"},
            {"url": "https://files.example.com/api/attachments/" + "b" * 24 + "?token=x#top"},
            {"path": "/var/data/attachments/" + "c" * 24 + "#section"},
            "d" * 24 + "?inline=1",
        ]
    }

    ids = _attachment_ids(ticket)

    for prefix in ("a", "b", "c", "d"):
        assert prefix * 24 in ids
    assert all("?" not in ref and "#" not in ref for ref in ids)


@pytest.mark.asyncio
async def test_try_scheduler_lock_advisory_lock_paths():
    from app.main import _try_scheduler_lock

    class _Dialect:
        name = "postgresql"

    class _Conn:
        def __init__(self, result=True, exc=None):
            self.result = result
            self.exc = exc
            self.closed = False
            self.calls = []

        async def scalar(self, stmt, params):
            if self.exc is not None:
                raise self.exc
            self.calls.append((str(stmt), params))
            return self.result

        async def close(self):
            self.closed = True

    class _Engine:
        dialect = _Dialect()

        def __init__(self, conn):
            self.conn = conn
            self.options = {}

        def execution_options(self, **kwargs):
            self.options.update(kwargs)
            return self

        async def connect(self):
            return self.conn

    # Non-PostgreSQL deployments skip the cross-process lock entirely.
    sqlite_engine = SimpleNamespace(dialect=SimpleNamespace(name="sqlite"))
    assert await _try_scheduler_lock(sqlite_engine) is True

    # PostgreSQL: acquired lock returns the live connection;
    # a busy lock closes the probe connection and reports contention.
    held_conn = _Conn(result=True)
    engine = _Engine(held_conn)
    lock = await _try_scheduler_lock(engine)
    assert lock is held_conn
    assert engine.options == {"isolation_level": "AUTOCOMMIT"}
    assert held_conn.calls and "pg_try_advisory_lock" in held_conn.calls[0][0]

    busy_conn = _Conn(result=False)
    assert await _try_scheduler_lock(_Engine(busy_conn)) is False
    assert busy_conn.closed is True

    # Cancellation during the probe must close the connection and propagate so
    # lifespan shutdown is never stalled.
    cancelled_conn = _Conn(exc=asyncio.CancelledError())
    with pytest.raises(asyncio.CancelledError):
        await _try_scheduler_lock(_Engine(cancelled_conn))
    assert cancelled_conn.closed is True

    # Operational DB errors close the connection and return False so the loop retries later.
    error_conn = _Conn(exc=RuntimeError("db_down"))
    assert await _try_scheduler_lock(_Engine(error_conn)) is False
    assert error_conn.closed is True


@pytest.mark.asyncio
async def test_attachment_ownership_resolves_query_string_refs(tmp_path):
    att_id = "e" * 24
    mock_file = tmp_path / "fb_mock.json"
    mock_file.write_text(
        json.dumps(
            {
                "items": [
                    {
                        "ticket_id": "FB-20261214-ABCD",
                        "attachments": [
                            {"url": f"https://files.example.com/attachments/{att_id}?token=x#frag"}
                        ],
                    }
                ]
            }
        ),
        encoding="utf-8",
    )
    settings = _settings(feedback=FeedbackConfig(mock_file=str(mock_file)))
    svc = FeedbackService(settings)

    owned, code = await svc.attachment_belongs_to_ticket("FB-20261214-ABCD", att_id)

    assert owned is True
    assert code == 200
