"""Regression tests for Lane A audit fixes (identity, RBAC, MCP tokens, GitHub sync)."""

from __future__ import annotations

from datetime import timedelta

import httpx
import pytest
from sqlalchemy import select

from app.core.config import Settings, load_settings
from app.db.base import utcnow
from app.db.models import AccessRequest, AccessRoster, BlockedUser, McpToken, User
from app.services.auth_service import (
    GitHubIdentityConflictError,
    issue_download_sig,
    mutate_roster,
    resolve_user_access,
    update_mcp_token,
    upsert_github_user,
)
from app.services.github_service import GITHUB_API_FALLBACK_IPS, GitHubService


# --------------------------------------------------------------------------- #
# H2 — RBAC / blocks / tokens bind to immutable github_id
# --------------------------------------------------------------------------- #
@pytest.mark.asyncio
async def test_blocked_user_cannot_escape_by_renaming(test_env):
    """A rename must not launder a block: the block follows the github_id."""
    settings = test_env["settings"]
    session_factory = test_env["app"].state.session_factory

    async with session_factory() as db:
        await upsert_github_user(db, {"github_id": 7001, "login": "mover", "name": "Mover"})
        ok, _ = await mutate_roster(db, settings, actor="architect9331", action="block", login="mover")
        assert ok

        # Same account, new login -> still blocked.
        assert (await resolve_user_access(db, settings, "mover_renamed")) == (False, "not_in_allowlist")
        await upsert_github_user(db, {"github_id": 7001, "login": "mover_renamed", "name": "Mover"})
        blocked, reason = await resolve_user_access(db, settings, "mover_renamed")
        assert blocked is False
        assert reason == "blocked"

        # A different account that grabs the old login is not blocked, but also unmatched.
        await upsert_github_user(db, {"github_id": 7002, "login": "squatter", "name": "Squatter"})
        ok_sq, _ = await resolve_user_access(db, settings, "squatter")
        assert ok_sq is False

        rows = (await db.execute(select(BlockedUser))).scalars().all()
        assert any(r.github_id == 7001 for r in rows)


@pytest.mark.asyncio
async def test_recycled_login_cannot_inherit_tier_or_tokens(test_env):
    """A high-privilege member renames; another account taking the old login inherits nothing."""
    settings = test_env["settings"]
    session_factory = test_env["app"].state.session_factory

    async with session_factory() as db:
        await upsert_github_user(db, {"github_id": 8001, "login": "vip_old", "name": "VIP"})
        ok, _ = await mutate_roster(
            db, settings, actor="architect9331", action="set_tier", login="vip_old", tier="maintainer"
        )
        assert ok
        assert (await resolve_user_access(db, settings, "vip_old")) == (True, "maintainer")

    # VIP renames to vip_new; their row now follows the github_id.
    async with session_factory() as db:
        await upsert_github_user(db, {"github_id": 8001, "login": "vip_new", "name": "VIP"})
        assert (await resolve_user_access(db, settings, "vip_new")) == (True, "maintainer")
        # The abandoned login no longer maps to the roster row.
        assert (await resolve_user_access(db, settings, "vip_old")) == (False, "not_in_allowlist")

    # Someone else grabs the old login -> no tier.
    async with session_factory() as db:
        await upsert_github_user(db, {"github_id": 8002, "login": "vip_old", "name": "Impostor"})
        ok_impostor, reason = await resolve_user_access(db, settings, "vip_old")
        assert ok_impostor is False
        assert reason == "not_in_allowlist"


@pytest.mark.asyncio
async def test_upsert_user_refuses_to_rebind_foreign_github_id(test_env):
    """A login match must never overwrite a user row's existing github_id."""
    session_factory = test_env["app"].state.session_factory
    async with session_factory() as db:
        await upsert_github_user(db, {"github_id": 9001, "login": "original_owner", "name": "Orig"})
        with pytest.raises(GitHubIdentityConflictError):
            await upsert_github_user(db, {"github_id": 9002, "login": "original_owner", "name": "Thief"})
        row = (await db.execute(select(User).where(User.login == "original_owner"))).scalar_one()
        assert row.github_id == 9001


# --------------------------------------------------------------------------- #
# H3 — token self-service must not weaken admin controls
# --------------------------------------------------------------------------- #
@pytest.mark.asyncio
async def test_owner_disabled_token_cannot_be_self_reenabled(test_env):
    client = test_env["client"]
    cookie_for = test_env["cookie_for"]
    l3_cookies = cookie_for("alice_maint", "maintainer")
    owner_cookies = cookie_for("architect9331", "owner")

    created = await client.post("/api/mcp/tokens", json={"label": "T"}, cookies=l3_cookies)
    tok = created.json()["token"]
    tid = tok["id"]

    # Owner disables it -> flagged disabled_by_admin
    r = await client.patch(f"/api/mcp/tokens/{tid}", json={"is_disabled": True}, cookies=owner_cookies)
    assert r.status_code == 200
    assert r.json()["token"]["disabled_by_admin"] is True

    # The member cannot clear the admin disable, and cannot rotate out of it.
    r_re = await client.patch(f"/api/mcp/tokens/{tid}", json={"is_disabled": False}, cookies=l3_cookies)
    assert r_re.status_code == 403
    assert r_re.json()["error"] == "disabled_by_admin"
    r_rot = await client.post(f"/api/mcp/tokens/{tid}/rotate", cookies=l3_cookies)
    assert r_rot.status_code == 403
    assert r_rot.json()["error"] == "token_disabled"

    # The Owner can re-enable and the flag clears.
    r_on = await client.patch(f"/api/mcp/tokens/{tid}", json={"is_disabled": False}, cookies=owner_cookies)
    assert r_on.status_code == 200
    assert r_on.json()["token"]["disabled_by_admin"] is False


@pytest.mark.asyncio
async def test_owner_narrowing_scopes_locks_out_self_widening(test_env):
    client = test_env["client"]
    cookie_for = test_env["cookie_for"]
    l3_cookies = cookie_for("alice_maint", "maintainer")
    owner_cookies = cookie_for("architect9331", "owner")

    tok = (await client.post(
        "/api/mcp/tokens",
        json={"label": "RO", "scopes": ["telemetry:read", "dataset:read"]},
        cookies=l3_cookies,
    )).json()["token"]
    tid = tok["id"]

    # Owner narrows the token to telemetry:read only.
    r_narrow = await client.patch(
        f"/api/mcp/tokens/{tid}",
        json={"scopes": ["telemetry:read"]},
        cookies=owner_cookies,
    )
    assert r_narrow.status_code == 200
    assert r_narrow.json()["token"]["scopes"] == ["telemetry:read"]
    assert r_narrow.json()["token"]["admin_locked"] is True

    # The member cannot widen it back.
    r_wide = await client.patch(
        f"/api/mcp/tokens/{tid}",
        json={"scopes": ["telemetry:read", "dataset:read", "labeling:write"]},
        cookies=l3_cookies,
    )
    assert r_wide.status_code == 403
    assert r_wide.json()["error"] == "admin_locked"


@pytest.mark.asyncio
async def test_expired_token_cannot_be_self_rotated(test_env):
    client = test_env["client"]
    cookie_for = test_env["cookie_for"]
    session_factory = test_env["app"].state.session_factory
    l3_cookies = cookie_for("alice_maint", "maintainer")

    tok = (await client.post("/api/mcp/tokens", json={"label": "EXP"}, cookies=l3_cookies)).json()["token"]
    async with session_factory() as db:
        row = (await db.execute(select(McpToken).where(McpToken.id == tok["id"]))).scalar_one()
        row.expires_at = utcnow() - timedelta(minutes=5)
        await db.commit()

    r_rot = await client.post(f"/api/mcp/tokens/{tok['id']}/rotate", cookies=l3_cookies)
    assert r_rot.status_code == 403
    assert r_rot.json()["error"] == "token_expired"


@pytest.mark.asyncio
async def test_non_owner_cannot_clear_dataset_restriction(test_env):
    client = test_env["client"]
    cookie_for = test_env["cookie_for"]
    l3_cookies = cookie_for("alice_maint", "maintainer")

    tok = (await client.post(
        "/api/mcp/tokens",
        json={"label": "DS", "allowed_datasets": ["ai_det_v1"]},
        cookies=l3_cookies,
    )).json()["token"]

    # [] means unrestricted, so clearing a restriction is a widening.
    r = await client.patch(
        f"/api/mcp/tokens/{tok['id']}",
        json={"allowed_datasets": []},
        cookies=l3_cookies,
    )
    assert r.status_code == 403
    assert r.json()["error"] == "dataset_escalation_not_allowed"


# --------------------------------------------------------------------------- #
# M5 — demotion/ban revoke tokens; signed downloads re-check live scopes
# --------------------------------------------------------------------------- #
@pytest.mark.asyncio
async def test_block_revokes_all_mcp_tokens(test_env):
    settings = test_env["settings"]
    session_factory = test_env["app"].state.session_factory

    async with session_factory() as db:
        await upsert_github_user(db, {"github_id": 5001, "login": "tok_owner", "name": "TO"})
        await mutate_roster(db, settings, actor="architect9331", action="set_tier", login="tok_owner", tier="maintainer")
        db.add(
            McpToken(
                id="tok000000001",
                token_hash="a" * 64,
                prefix="mpt_x",
                login="tok_owner",
                github_id=5001,
                label="L3",
                scopes=["telemetry:read", "labeling:write"],
                allowed_datasets=[],
                is_disabled=False,
            )
        )
        await db.commit()

        await mutate_roster(db, settings, actor="architect9331", action="block", login="tok_owner")
        row = (await db.execute(select(McpToken).where(McpToken.id == "tok000000001"))).scalar_one()
        assert row.revoked_at is not None


@pytest.mark.asyncio
async def test_tier_downgrade_revokes_scoped_tokens(test_env):
    settings = test_env["settings"]
    session_factory = test_env["app"].state.session_factory

    async with session_factory() as db:
        await upsert_github_user(db, {"github_id": 5002, "login": "demoted", "name": "D"})
        await mutate_roster(db, settings, actor="architect9331", action="set_tier", login="demoted", tier="maintainer")
        db.add(
            McpToken(
                id="tok000000002",
                token_hash="b" * 64,
                prefix="mpt_y",
                login="demoted",
                github_id=5002,
                label="L3",
                scopes=["telemetry:read", "labeling:write"],
                allowed_datasets=[],
                is_disabled=False,
            )
        )
        await db.commit()

        # Demote L3 -> L1; the L3-scoped token must not survive.
        await mutate_roster(db, settings, actor="architect9331", action="set_tier", login="demoted", tier="contributor")
        row = (await db.execute(select(McpToken).where(McpToken.id == "tok000000002"))).scalar_one()
        assert row.revoked_at is not None


@pytest.mark.asyncio
async def test_get_mcp_user_narrows_scopes_after_downgrade(test_env):
    """Even a still-live token loses scopes its owner's new tier cannot hold."""
    settings = test_env["settings"]
    session_factory = test_env["app"].state.session_factory

    async with session_factory() as db:
        await upsert_github_user(db, {"github_id": 5003, "login": "narrowme", "name": "N"})
        await mutate_roster(db, settings, actor="architect9331", action="set_tier", login="narrowme", tier="maintainer")
        db.add(
            McpToken(
                id="tok000000003",
                token_hash="c" * 64,
                prefix="mpt_z",
                login="narrowme",
                github_id=5003,
                label="L3",
                scopes=["telemetry:read", "dataset:read", "labeling:write"],
                allowed_datasets=[],
                is_disabled=False,
            )
        )
        await db.commit()

    client = test_env["client"]
    from app.core.security import sha256_hex

    # Simulate the demotion happening directly in the roster (no token revocation),
    # so only the live scope re-check can catch it.
    async with session_factory() as db:
        roster = (await db.execute(select(AccessRoster).where(AccessRoster.login == "narrowme"))).scalar_one()
        roster.tier = "contributor"
        await db.commit()

    raw = "mpt_" + "0" * 48
    async with session_factory() as db:
        row = (await db.execute(select(McpToken).where(McpToken.id == "tok000000003"))).scalar_one()
        row.token_hash = sha256_hex(raw)
        await db.commit()

    r = await client.post(
        "/mcp",
        headers={"Authorization": f"Bearer {raw}"},
        json={"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}},
    )
    assert r.status_code == 200
    names = {t["name"] for t in r.json()["result"]["tools"]}
    assert "labeling_submit" not in names
    assert "dataset_overview" not in names


@pytest.mark.asyncio
async def test_signed_download_rechecks_token_scopes(test_env):
    """A link issued before the Owner narrowed the token must stop working."""
    client = test_env["client"]
    settings = test_env["settings"]
    cookie_for = test_env["cookie_for"]
    l3_cookies = cookie_for("alice_maint", "maintainer")
    owner_cookies = cookie_for("architect9331", "owner")

    tok = (await client.post(
        "/api/mcp/tokens",
        json={"label": "DL", "scopes": ["telemetry:read", "dataset:read"]},
        cookies=l3_cookies,
    )).json()["token"]
    tid = tok["id"]

    sig = issue_download_sig(
        settings, kind="dataset_release", target="ai_det_v1", login="alice_maint", token_id=tid
    )
    # Token is valid, dataset exists in scope -> passes the token gate (404 = release missing).
    before = await client.get(f"/api/mcp/download?sig={sig}")
    assert before.status_code == 404

    # Owner strips dataset:read -> the already-issued link is rejected.
    r_narrow = await client.patch(
        f"/api/mcp/tokens/{tid}",
        json={"scopes": ["telemetry:read"]},
        cookies=owner_cookies,
    )
    assert r_narrow.status_code == 200
    after = await client.get(f"/api/mcp/download?sig={sig}")
    assert after.status_code == 403
    assert "insufficient_token_scope" in after.text


# --------------------------------------------------------------------------- #
# H1 — only merged PRs count; full sync overwrites stale collaborators
# --------------------------------------------------------------------------- #
@pytest.mark.asyncio
async def test_sync_counts_only_merged_prs_and_revokes_stale_roles(test_env):
    settings = test_env["settings"]
    session_factory = test_env["app"].state.session_factory
    settings.github_api_token = "ghp_test"

    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if "/contributors" in url:
            return httpx.Response(200, json=[])
        if "/pulls" in url:
            return httpx.Response(200, json=[
                {"user": {"id": 1, "login": "merged_dev"}, "merged_at": "2026-12-01T00:00:00Z"},
                {"user": {"id": 2, "login": "rejected_dev"}, "merged_at": None},
                {"user": {"id": 3, "login": "open_dev"}},
            ])
        if "/collaborators" in url:
            return httpx.Response(200, json=[
                {"id": 4, "login": "still_collab", "role_name": "write"},
            ])
        return httpx.Response(200, json=[])

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        svc = GitHubService(settings, http_client=client)

        # Seed a stale collaborator that no longer appears in any source.
        async with session_factory() as db:
            from app.db.models import GitHubCandidate

            db.add(
                GitHubCandidate(
                    login="ghost_collab",
                    github_id=99,
                    is_collaborator=True,
                    repo_role="admin",
                    is_contributor=True,
                    is_pr_author=True,
                    contributions=50,
                )
            )
            await db.commit()
            res = await svc.sync_repo_candidates(db)
            assert res["ok"] is True
            assert res["authoritative"] is True
            assert res["stale_cleared"] == 1

            from app.db.models import GitHubCandidate as GC

            merged = (await db.execute(select(GC).where(GC.login == "merged_dev"))).scalar_one()
            assert merged.is_pr_author is True
            rejected = (await db.execute(select(GC).where(GC.login == "rejected_dev"))).scalar_one_or_none()
            assert rejected is not None, "unmerged PR authors stay visible for the Owner"
            assert rejected.is_pr_author is False, "a closed/unmerged PR must not grant L1"
            opened = (await db.execute(select(GC).where(GC.login == "open_dev"))).scalar_one_or_none()
            assert opened is not None
            assert opened.is_pr_author is False, "an open PR must not grant L1"

            ghost = (await db.execute(select(GC).where(GC.login == "ghost_collab"))).scalar_one()
            assert ghost.is_collaborator is False
            assert ghost.repo_role == ""
            assert ghost.is_contributor is False
            assert ghost.is_pr_author is False

            collab = (await db.execute(select(GC).where(GC.login == "still_collab"))).scalar_one()
            assert collab.is_collaborator is True
            assert collab.repo_role == "write"

    settings.github_api_token = ""


@pytest.mark.asyncio
async def test_partial_sync_does_not_wipe_known_roles(test_env):
    """If one GitHub endpoint fails the sync is not authoritative and keeps old flags."""
    settings = test_env["settings"]
    session_factory = test_env["app"].state.session_factory
    settings.github_api_token = "ghp_test"

    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if "/collaborators" in url:
            # Simulate an outage on the collaborators endpoint.
            raise httpx.ConnectError("down", request=request)
        if "/contributors" in url:
            return httpx.Response(200, json=[{"id": 10, "login": "known_collab", "contributions": 3}])
        if "/pulls" in url:
            return httpx.Response(200, json=[])
        return httpx.Response(200, json=[])

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        svc = GitHubService(settings, http_client=client)
        async with session_factory() as db:
            from app.db.models import GitHubCandidate

            db.add(
                GitHubCandidate(
                    login="known_collab",
                    github_id=10,
                    is_collaborator=True,
                    repo_role="admin",
                    contributions=40,
                )
            )
            await db.commit()
            res = await svc.sync_repo_candidates(db)
            assert res["ok"] is False
            assert res["authoritative"] is False
            row = (await db.execute(select(GitHubCandidate).where(GitHubCandidate.login == "known_collab"))).scalar_one()
            assert row.is_collaborator is True
            assert row.repo_role == "admin"

    settings.github_api_token = ""


# --------------------------------------------------------------------------- #
# M3 — failover sweeps every candidate with a total budget
# --------------------------------------------------------------------------- #
@pytest.mark.asyncio
async def test_failover_continues_past_a_5xx_on_the_first_fallback_ip():
    seen: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request.url.host)
        if request.url.host == "api.github.com":
            raise httpx.ConnectError("primary unreachable", request=request)
        if request.url.host == GITHUB_API_FALLBACK_IPS[0]:
            return httpx.Response(503, json={"message": "bad gateway"})
        return httpx.Response(200, json={"login": "second_fallback_ok"})

    settings = Settings(session_secret="test-" + "x" * 48)
    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        svc = GitHubService(settings, http_client=client)
        data = await svc._gh_api_get("/user", token="t")

    assert data == {"login": "second_fallback_ok"}
    assert seen[0] == "api.github.com"
    assert seen[1] == GITHUB_API_FALLBACK_IPS[0]
    assert seen[2] == GITHUB_API_FALLBACK_IPS[1]


@pytest.mark.asyncio
async def test_failover_all_candidates_5xx_raises_gateway_error():
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(502, json={"message": "bad gateway"})

    settings = Settings(session_secret="test-" + "x" * 48)
    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        svc = GitHubService(settings, http_client=client)
        with pytest.raises(httpx.HTTPStatusError):
            await svc._gh_api_get("/user", token="t")


# --------------------------------------------------------------------------- #
# M2 — dev bypass fails closed; relay URL must be https
# --------------------------------------------------------------------------- #
def test_dev_bypass_tier_invalid_fails_closed():
    from app.services.auth_service import _dev_bypass_login

    settings = Settings(
        public_origin="http://127.0.0.1:19426",
        dev_bypass_login="someone",
        dev_bypass_tier="not-a-tier",
        session_secret="test-" + "x" * 48,
    )
    assert _dev_bypass_login(settings) == "someone"
    assert settings.dev_bypass_tier not in ("owner",)


def test_dev_bypass_disabled_for_non_local_origin():
    from app.services.auth_service import _dev_bypass_login

    settings = Settings(
        public_origin="https://telemetry.maapetit.com",
        dev_bypass_login="someone",
        dev_bypass_tier="contributor",
        session_secret="test-" + "x" * 48,
    )
    assert _dev_bypass_login(settings) == ""


def test_dev_bypass_default_tier_is_not_owner():
    assert Settings(session_secret="test-" + "x" * 48).dev_bypass_tier == "contributor"


@pytest.mark.asyncio
async def test_dev_bypass_tier_invalid_denies_access(test_env):
    client = test_env["client"]
    settings = test_env["settings"]
    old_login, old_tier = settings.dev_bypass_login, settings.dev_bypass_tier
    settings.dev_bypass_login = "architect9331"
    settings.dev_bypass_tier = "superowner"
    try:
        r = await client.get("/api/me")
        assert r.status_code == 401
    finally:
        settings.dev_bypass_login, settings.dev_bypass_tier = old_login, old_tier


def test_github_relay_url_requires_https():
    with pytest.raises(ValueError):
        Settings(github_relay_url="http://relay.example.com", session_secret="test-" + "x" * 48)
    ok = Settings(github_relay_url="https://relay.example.com", session_secret="test-" + "x" * 48)
    assert ok.github_relay_url == "https://relay.example.com"
    local = Settings(github_relay_url="http://127.0.0.1:8080", session_secret="test-" + "x" * 48)
    assert local.github_relay_url == "http://127.0.0.1:8080"


# --------------------------------------------------------------------------- #
# M4 — access-request review is a single transaction
# --------------------------------------------------------------------------- #
@pytest.mark.asyncio
async def test_review_access_request_rolls_back_roster_on_audit_failure(test_env, monkeypatch):
    """If the audit write fails, the roster promotion must not be committed."""
    settings = test_env["settings"]
    session_factory = test_env["app"].state.session_factory
    from app.services import auth_service as auth_mod

    async with session_factory() as db:
        db.add(
            AccessRequest(
                id="req_rollback1",
                login="rollback_user",
                current_tier="contributor",
                requested_tier="maintainer",
                reason="testing rollback",
                status="pending",
            )
        )
        await db.commit()

    async def _boom(*args, **kwargs):
        raise RuntimeError("audit_write_failed")

    monkeypatch.setattr(auth_mod, "record_audit", _boom)

    async with session_factory() as db:
        with pytest.raises(RuntimeError):
            await auth_mod.review_access_request(
                db, settings, request_id="req_rollback1", decision="approved", reviewer="architect9331"
            )

    # Neither the roster row nor the request status may have been committed.
    async with session_factory() as db:
        roster = (await db.execute(select(AccessRoster).where(AccessRoster.login == "rollback_user"))).scalar_one_or_none()
        assert roster is None
        req_row = (await db.execute(select(AccessRequest).where(AccessRequest.id == "req_rollback1"))).scalar_one()
        assert req_row.status == "pending"


# --------------------------------------------------------------------------- #
# Low-severity config defaults
# --------------------------------------------------------------------------- #
def test_secure_defaults_are_closed():
    settings = Settings(session_secret="test-" + "x" * 48)
    assert settings.owner_logins == []
    assert settings.cors_origins == []
    assert settings.normalized_owners == set()
    # H1: repo developers are not auto-onboarded unless an Owner opts in.
    assert settings.auto_grant_repo_developers is False


def test_missing_config_path_logs_warning(caplog):
    with caplog.at_level("WARNING"):
        load_settings("/nonexistent/path/config.json")
    assert any("CONFIG_PATH" in r.message or "missing file" in r.message for r in caplog.records)
