"""Regression tests for the PR review fixes (auth/config/admin/ops)."""

from __future__ import annotations

import httpx
import pytest
from sqlalchemy import select
from starlette.requests import Request

from app.core.config import Settings, load_settings
from app.db.models import AccessRoster, BlockedUser, GitHubCandidate, McpToken, User
from app.services.auth_service import (
    GitHubIdentityConflictError,
    create_mcp_token,
    get_mcp_user,
    get_roster_snapshot,
    mutate_roster,
    resolve_user_access,
    update_mcp_token,
    upsert_github_user,
)
from app.services.github_service import GitHubService
from app.core.security import sha256_hex


@pytest.mark.asyncio
async def test_renamed_member_block_set_tier_and_snapshot(test_env):
    settings = test_env["settings"]
    session_factory = test_env["app"].state.session_factory

    async with session_factory() as db:
        await upsert_github_user(db, {"github_id": 9101, "login": "ren_old", "name": "Ren"})
        ok, _ = await mutate_roster(
            db, settings, actor="architect9331", action="set_tier", login="ren_old", tier="maintainer"
        )
        assert ok
        ok_tok, _, tok = await create_mcp_token(db, login="ren_old", tier="maintainer", label="T")
        assert ok_tok
        token_id = tok["id"]

    async with session_factory() as db:
        await upsert_github_user(db, {"github_id": 9101, "login": "ren_new", "name": "Ren"})
        # Candidate under the new login must not show up as a new candidate.
        db.add(
            GitHubCandidate(
                login="ren_new",
                github_id=9101,
                is_contributor=True,
                contributions=42,
            )
        )
        await db.commit()
        snap = await get_roster_snapshot(db, settings)
        assert any(m["login"] == "ren_old" for m in snap["members"])
        assert not any(c["login"] == "ren_new" for c in snap["candidates"])

        # set_tier by the old (snapshot) key still targets the renamed identity.
        ok, err = await mutate_roster(
            db, settings, actor="architect9331", action="set_tier", login="ren_old", tier="core"
        )
        assert ok, err
        assert await resolve_user_access(db, settings, "ren_new", github_id=9101) == (True, "core")

    async with session_factory() as db:
        # Block by old key must remove the roster row, create a pinned block, and
        # revoke the token belonging to the renamed identity.
        ok, err = await mutate_roster(
            db, settings, actor="architect9331", action="block", login="ren_old"
        )
        assert ok, err
        roster = (
            await db.execute(select(AccessRoster).where(AccessRoster.github_id == 9101))
        ).scalars().all()
        assert roster == []
        blocked = (
            await db.execute(select(BlockedUser).where(BlockedUser.github_id == 9101))
        ).scalars().all()
        assert len(blocked) == 1
        assert await resolve_user_access(db, settings, "ren_new", github_id=9101) == (False, "blocked")
        token = await db.get(McpToken, token_id)
        assert token is not None and token.revoked_at is not None


@pytest.mark.asyncio
async def test_renamed_member_remove_by_old_key(test_env):
    settings = test_env["settings"]
    session_factory = test_env["app"].state.session_factory
    async with session_factory() as db:
        await upsert_github_user(db, {"github_id": 9201, "login": "rem_old", "name": "Rem"})
        ok, _ = await mutate_roster(
            db, settings, actor="architect9331", action="set_tier", login="rem_old", tier="core"
        )
        assert ok
    async with session_factory() as db:
        await upsert_github_user(db, {"github_id": 9201, "login": "rem_new", "name": "Rem"})
    async with session_factory() as db:
        ok, err = await mutate_roster(
            db, settings, actor="architect9331", action="remove", login="rem_old"
        )
        assert ok, err
        assert await resolve_user_access(db, settings, "rem_new", github_id=9201) == (False, "not_in_allowlist")


@pytest.mark.asyncio
async def test_recycled_username_candidate_permissions_reset(test_env):
    settings = test_env["settings"]
    session_factory = test_env["app"].state.session_factory

    def handler(request: httpx.Request) -> httpx.Response:
        if "/contributors" in str(request.url):
            return httpx.Response(
                200,
                json=[{"id": 2222, "login": "recycled_user", "avatar_url": "", "contributions": 3}],
            )
        if "/pulls" in str(request.url):
            return httpx.Response(200, json=[])
        if "/collaborators" in str(request.url):
            return httpx.Response(200, json=[])
        return httpx.Response(404, json={})

    async with session_factory() as db:
        db.add(
            GitHubCandidate(
                login="recycled_user",
                github_id=1111,
                is_collaborator=True,
                repo_role="maintainer",
                is_pr_author=True,
                is_contributor=True,
                contributions=500,
            )
        )
        await db.commit()

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http_client:
        svc = GitHubService(settings, http_client=http_client)
        async with session_factory() as db:
            res = await svc.sync_repo_candidates(db)
            assert res["ok"] is True or "error" in res
        async with session_factory() as db:
            row = await db.get(GitHubCandidate, "recycled_user")
            assert row is not None
            assert row.github_id == 2222
            assert row.is_collaborator is False
            assert row.repo_role == ""
            assert row.is_pr_author is False
            assert row.is_contributor is True
            assert row.contributions == 3


@pytest.mark.asyncio
async def test_upsert_login_collision_raises_conflict_not_500(test_env):
    session_factory = test_env["app"].state.session_factory
    async with session_factory() as db:
        await upsert_github_user(db, {"github_id": 9301, "login": "taken_login", "name": "A"})
        await upsert_github_user(db, {"github_id": 9302, "login": "other_login", "name": "B"})
        with pytest.raises(GitHubIdentityConflictError):
            await upsert_github_user(db, {"github_id": 9302, "login": "taken_login", "name": "B"})
        row = (await db.execute(select(User).where(User.github_id == 9302))).scalar_one()
        assert row.login == "other_login"


@pytest.mark.asyncio
async def test_mcp_scopes_fail_closed_when_tier_narrowed(test_env):
    settings = test_env["settings"]
    session_factory = test_env["app"].state.session_factory
    raw = "mpt_" + "a" * 48
    async with session_factory() as db:
        # L1 user carries a token whose only scope needs L3.
        db.add(
            McpToken(
                id=sha256_hex(raw)[:12],
                token_hash=sha256_hex(raw),
                prefix="mpt_aaaaaaaa…aaaa",
                login="carol_contrib",
                github_id=None,
                label="stale",
                scopes=["dataset:read"],
            )
        )
        await db.commit()

    req = Request(
        {
            "type": "http",
            "method": "POST",
            "path": "/mcp",
            "headers": [(b"authorization", f"Bearer {raw}".encode())],
        }
    )
    async with session_factory() as db:
        ctx = await get_mcp_user(request=req, db=db, settings=settings)
        assert ctx["token_scopes"] == []
        assert ctx["scopes_narrowed"] is True


@pytest.mark.asyncio
async def test_update_token_admin_locked_understands_legacy_read_scope(test_env):
    settings = test_env["settings"]
    session_factory = test_env["app"].state.session_factory
    async with session_factory() as db:
        rec = McpToken(
            id="legacyread01",
            token_hash=sha256_hex("legacy-raw"),
            prefix="mpt_legacy…raw1",
            login="alice_maint",
            github_id=None,
            label="legacy",
            scopes=["read"],
            admin_locked=True,
        )
        db.add(rec)
        await db.commit()
        ok, err, data = await update_mcp_token(
            db,
            settings,
            token_id="legacyread01",
            actor="alice_maint",
            is_owner=False,
            scopes=["telemetry:read"],
        )
        assert ok, err
        assert data["scopes"] == ["telemetry:read"]


def test_config_rejects_ephemeral_secret_for_non_local_origin(monkeypatch):
    monkeypatch.setenv("MP_PUBLIC_ORIGIN", "https://telemetry.example.com")
    monkeypatch.setenv("MP_SESSION_SECRET", "change-me")
    with pytest.raises(RuntimeError):
        load_settings(None)
    assert Settings(public_origin="http://0.0.0.0:19426", session_secret="x" * 64).is_local_origin is False


def test_config_local_placeholder_secret_warns_and_generates(monkeypatch, caplog):
    monkeypatch.setenv("MP_PUBLIC_ORIGIN", "http://127.0.0.1:19426")
    monkeypatch.setenv("MP_SESSION_SECRET", "change-me")
    with caplog.at_level("WARNING"):
        s = load_settings(None)
    assert s.session_secret and s.session_secret != "change-me"
    assert any("MP_SESSION_SECRET" in r.message for r in caplog.records)


@pytest.mark.asyncio
async def test_admin_audit_status_filter_and_api_headers(test_env):
    client = test_env["client"]
    owner = test_env["cookie_for"]("architect9331", "owner")
    r = await client.get("/api/me", cookies=owner)
    assert r.headers.get("cache-control") == "no-store"
    assert "noindex" in (r.headers.get("x-robots-tag") or "")

    from app.db.models import AuditLog
    from app.db.base import utcnow

    async with test_env["app"].state.session_factory() as db:
        db.add(AuditLog(ts=utcnow(), actor="a", category="probe", action="ok_act", detail={"ok": True}))
        db.add(AuditLog(ts=utcnow(), actor="a", category="probe", action="err_act", detail={"ok": False}))
        await db.commit()

    r_err = await client.get("/api/admin/audit?category=probe&status=error&limit=50", cookies=owner)
    assert r_err.status_code == 200
    logs = r_err.json()["logs"]
    assert logs and all(row["action"] == "err_act" for row in logs)
    r_ok = await client.get("/api/admin/audit?category=probe&status=ok&limit=50", cookies=owner)
    assert all(row["action"] == "ok_act" for row in r_ok.json()["logs"])


def test_direct_settings_rejects_placeholder_secret_for_non_local_origin():
    with pytest.raises(RuntimeError):
        Settings(
            public_origin="https://telemetry.example.com",
            session_secret="change-me",
            enable_network_sync=False,
        )


@pytest.mark.asyncio
async def test_mcp_bearer_scheme_is_case_insensitive(test_env):
    settings = test_env["settings"]
    session_factory = test_env["app"].state.session_factory
    raw = "mpt_" + "b" * 48
    async with session_factory() as db:
        db.add(
            McpToken(
                id=sha256_hex(raw)[:12],
                token_hash=sha256_hex(raw),
                prefix="mpt_bbbbbbbb…bbbb",
                login="carol_contrib",
                github_id=None,
                label="case",
                scopes=["telemetry:read"],
            )
        )
        await db.commit()
    req = Request(
        {
            "type": "http",
            "method": "POST",
            "path": "/mcp",
            "headers": [(b"authorization", f"bearer {raw}".encode())],
        }
    )
    async with session_factory() as db:
        ctx = await get_mcp_user(request=req, db=db, settings=settings)
        assert ctx["login"] == "carol_contrib"


def test_heavy_regex_covers_feedback_attachment_route():
    from app.main import _HEAVY_PATH_RE

    assert _HEAVY_PATH_RE.match("/api/feedback/attachment/ticket123/att456")
    assert not _HEAVY_PATH_RE.match("/api/feedback/list")


@pytest.mark.asyncio
async def test_paging_caps_mark_sources_incomplete(test_env):
    from app.core.config import Settings

    settings = Settings(
        public_origin="https://telemetry.maapetit.com",
        database_url="sqlite+aiosqlite:///:memory:",
        session_secret="test-" + "z" * 48,
        github_api_token="ghp_test",
        enable_network_sync=False,
    )
    session_factory = test_env["app"].state.session_factory

    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if "/contributors" in url:
            return httpx.Response(
                200,
                json=[{"id": 5000 + i, "login": f"contrib{i}", "contributions": 1} for i in range(100)],
            )
        if "/collaborators" in url:
            return httpx.Response(
                200,
                json=[{"id": 6000 + i, "login": f"collab{i}", "permissions": {"push": True}} for i in range(100)],
            )
        if "/pulls" in url:
            return httpx.Response(200, json=[])
        return httpx.Response(404, json={})

    async with session_factory() as db:
        db.add(GitHubCandidate(login="existing_collab", github_id=7001, is_collaborator=True))
        await db.commit()

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http_client:
        svc = GitHubService(settings, http_client=http_client)
        async with session_factory() as db:
            await svc.sync_repo_candidates(db)
        async with session_factory() as db:
            row = await db.get(GitHubCandidate, "existing_collab")
            # Truncated paging must be treated as partial, so existing flags are kept.
            assert row is not None and row.is_collaborator is True
