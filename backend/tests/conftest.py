"""Shared pytest fixtures for async FastAPI + SQLite/PostgreSQL testing."""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any

from asgi_lifespan import LifespanManager
import httpx
import pytest
import pytest_asyncio
from sqlalchemy import text

from app.core.config import FeedbackConfig, GlitchTipConfig, Settings
from app.db.base import Base
from app.main import create_app
from app.services.auth_service import SESSION_COOKIE, issue_session_token, mutate_roster
from app.services.github_service import GitHubService


def _make_mock_transport() -> httpx.MockTransport:
    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if "github.com/login/oauth/access_token" in url:
            return httpx.Response(200, json={"access_token": "gho_test_token"})
        if url.endswith("api.github.com/user"):
            return httpx.Response(
                200,
                json={
                    "id": 99001,
                    "login": "alice_maint",
                    "name": "Alice Maintainer",
                    "avatar_url": "https://avatars.example.com/alice.png",
                    "html_url": "https://github.com/alice_maint",
                    "email": "alice@example.com",
                },
            )
        if "/contributors" in url:
            return httpx.Response(
                200,
                json=[
                    {"id": 1001, "login": "new_contrib", "avatar_url": "https://avatars.example.com/nc.png", "contributions": 12},
                    {"id": 1002, "login": "dependabot[bot]", "contributions": 5},
                ],
            )
        if "/pulls" in url:
            return httpx.Response(
                200,
                json=[{"user": {"id": 1003, "login": "pr_helper", "avatar_url": "https://avatars.example.com/pr.png"}}],
            )
        if "/collaborators" in url:
            return httpx.Response(200, json=[])
        if "/releases" in url:
            return httpx.Response(
                200,
                json=[
                    {"tag_name": "v0.2.7", "draft": False, "prerelease": False, "published_at": "2026-12-15T00:00:00Z"},
                    {"tag_name": "v0.2.8-draft", "draft": True, "prerelease": True},
                ],
            )
        # GlitchTip mocks
        if "/issues/?project=" in url or "/issues/?" in url:
            return httpx.Response(
                200,
                json=[
                    {
                        "id": "42",
                        "shortId": "MAAPETIT-42",
                        "title": "MaaPetit_CoastalFishing failed at C:\\Users\\Alice\\secret\\bot.py 192.168.1.55",
                        "level": "error",
                        "status": "unresolved",
                        "count": 17,
                        "firstSeen": "2026-12-14T00:00:00Z",
                        "lastSeen": "2026-12-14T12:00:00Z",
                        "project": {"id": 1, "slug": "maapetit"},
                    }
                ],
            )
        if request.url.path.endswith("/issues/42/"):
            return httpx.Response(
                200,
                json={
                    "id": "42",
                    "shortId": "MAAPETIT-42",
                    "title": "MaaPetit_CoastalFishing failed for UID:123456789",
                    "level": "error",
                    "status": "unresolved",
                    "count": 17,
                    "firstSeen": "2026-12-14T00:00:00Z",
                    "lastSeen": "2026-12-14T12:00:00Z",
                    "project": {"id": 1, "slug": "maapetit"},
                },
            )
        if request.url.path.endswith("/issues/42/events/latest/"):
            return httpx.Response(
                200,
                json={
                    "dateCreated": "2026-12-14T12:00:00Z",
                    "message": "Failed on /Users/alice/workspace/run.py user@example.com",
                    "tags": [
                        {"key": "user.id", "value": "secret-uid"},
                        {"key": "app.version", "value": "0.2.6-beta.5"},
                    ],
                    "contexts": {
                        "hardware": {"os": "Windows 11", "cpu_cores": 16},
                        "trace": {"trace_id": "0123456789abcdef0123456789abcdef"},
                    },
                    "context": {
                        "option.cast_strategy": "smart",
                        "attachment.url": "https://host/files/" + ("a" * 64) + ".zip",
                    },
                    "entries": [
                        {
                            "type": "exception",
                            "data": {
                                "values": [
                                    {
                                        "type": "RuntimeError",
                                        "value": "C:\\Users\\Alice\\file.py",
                                        "stacktrace": {"frames": [{"filename": "/home/alice/app.py", "function": "run", "lineNo": 10}]},
                                    }
                                ]
                            },
                        }
                    ],
                },
            )
        if request.url.path.endswith("/issues/42/events/"):
            return httpx.Response(200, json=[])
        if request.url.path.endswith("/issues/42/comments/"):
            return httpx.Response(200, json=[] if request.method == "GET" else {"id": "1", "data": {"text": "noted"}})
        if "/logs/?" in url:
            return httpx.Response(
                200,
                json=[
                    {
                        "id": "log-1",
                        "timestamp": "2026-12-14T12:00:00Z",
                        "level": "error",
                        "traceID": "01234567-89ab-cdef-0123-456789abcdef",
                        "data": {"task.name": "CoastalFishing"},
                        "body": "Error at C:\\Users\\Bob\\maapetit.log IP 10.0.0.5 UID=987654321",
                    }
                ],
            )
        return httpx.Response(404, json={"error": "unmocked_url", "url": url})

    return httpx.MockTransport(handler)


@pytest_asyncio.fixture
async def test_env(tmp_path: Path):
    telemetry_dir = tmp_path / "telemetry"
    samples_dir = tmp_path / "samples"
    bundles_dir = tmp_path / "bundles"
    datasets_dir = tmp_path / "datasets"
    data_dir = tmp_path / "state"
    for d in (telemetry_dir, samples_dir, bundles_dir, datasets_dir, data_dir):
        d.mkdir(parents=True, exist_ok=True)

    fb_mock = tmp_path / "fb_mock.json"
    fb_mock.write_text(
        json.dumps(
            {
                "items": [
                    {
                        "ticket_id": "FB-20261214-ABCD",
                        "category": "bug",
                        "module": "fishing",
                        "title": "Test bug",
                        "description": "Details",
                        "contact": "qq123456",
                        "lookup_token": "secret_tok",
                        "status_url": "https://feedback.maapetit.com/t/FB-20261214-ABCD?token=secret_tok",
                        "ip_hash": "deadbeef",
                        "maintainer_note": "private note",
                        "status": "pending",
                        "priority": "normal",
                        "source": "web",
                        "attachments": [],
                        "followups": [],
                    }
                ]
            }
        ),
        encoding="utf-8",
    )

    test_db_url = os.environ.get("TEST_DATABASE_URL", "").strip()
    is_pg = bool(test_db_url)

    settings = Settings(
        public_origin="https://telemetry.maapetit.com",
        database_url=test_db_url or "sqlite+aiosqlite:///:memory:",
        owner_logins=["architect9331"],
        session_secret="test-secret-key-64-hex-00112233445566778899aabbccddeeff",
        github_client_id="cid_test",
        github_client_secret="csec_test",
        telemetry_dir=telemetry_dir,
        samples_dir=samples_dir,
        bundles_dir=bundles_dir,
        datasets_dir=datasets_dir,
        data_dir=data_dir,
        feedback=FeedbackConfig(mock_file=str(fb_mock)),
        glitchtip=GlitchTipConfig(org="maapetit", project_id=1, token="gt_test_tok"),
        enable_network_sync=False,
        annotation_lock_ttl_seconds=900,
    )

    mock_http = httpx.AsyncClient(transport=_make_mock_transport())
    app = create_app(settings, http_client=mock_http, auto_create_tables=not is_pg)

    async with LifespanManager(app):
        if is_pg:
            async with app.state.engine.begin() as conn:
                tbls = ", ".join(f'"{t.name}"' for t in reversed(Base.metadata.sorted_tables))
                if tbls:
                    await conn.execute(text(f"TRUNCATE TABLE {tbls} RESTART IDENTITY CASCADE"))
            async with app.state.session_factory() as db:
                await GitHubService(settings, http_client=mock_http).seed_official_releases(db)

        async with app.state.session_factory() as db:
            await mutate_roster(db, settings, actor="architect9331", action="set_tier", login="alice_maint", tier="maintainer", note="L3")
            await mutate_roster(db, settings, actor="architect9331", action="set_tier", login="bob_core", tier="core", note="L2")
            await mutate_roster(db, settings, actor="architect9331", action="set_tier", login="carol_contrib", tier="contributor", note="L1")

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            def cookie_for(login: str, tier: str) -> dict[str, str]:
                tok = issue_session_token(settings, {"login": login, "name": login}, tier)
                return {SESSION_COOKIE: tok}

            yield {
                "app": app,
                "client": client,
                "settings": settings,
                "cookie_for": cookie_for,
                "tmp_path": tmp_path,
            }

    await mock_http.aclose()
