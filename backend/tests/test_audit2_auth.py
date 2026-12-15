"""Round-2 audit regression tests for Lane A (identity, RBAC, GitHub sync).

Covers:
  * H3 - a renamed member's re-import must not create a second row for the same
    `github_id`, and an ambiguous identity lookup must not 500.
  * M3 - a caller without a resolved `github_id` must never operate on a record
    that is bound to a real GitHub identity.
  * M4 - a sync without a GitHub API token is not authoritative (must not clear
    collaborator roles), and a candidate whose `github_id` disagrees with the
    resolved identity must not be auto-granted.
  * Low - an Owner-locked token that has no dataset restriction may still be
    narrowed by its owner.
"""

from __future__ import annotations

import os
from pathlib import Path
import sqlite3
import subprocess
import sys

import httpx
import pytest
from sqlalchemy import select, text

from app.services.auth_service import (
    _identity_owned_by,
    _token_owner_filter,
    auto_grant_repo_developer_if_eligible,
    import_candidates_recommended,
    issue_session_token,
    list_mcp_tokens,
    mutate_roster,
    resolve_user_access,
    update_mcp_token,
    update_repo_access_policy,
    upsert_github_user,
)
from app.db.models import AccessRoster, BlockedUser, GitHubCandidate, McpToken, User
from app.api.mcp_routes import _token_belongs_to
from app.services.github_service import GitHubService

BACKEND_DIR = Path(__file__).resolve().parents[1]


# --------------------------------------------------------------------------- #
# H3 - duplicate github_id in access_roster locks the platform out
# --------------------------------------------------------------------------- #
@pytest.mark.asyncio
async def test_reimport_after_rename_does_not_duplicate_github_id(test_env):
    """Renaming a member and then importing candidates must not insert a twin row."""
    settings = test_env["settings"]
    session_factory = test_env["app"].state.session_factory

    async with session_factory() as db:
        await upsert_github_user(db, {"github_id": 6001, "login": "rename_old", "name": "R"})
        ok, _ = await mutate_roster(
            db, settings, actor="architect9331", action="set_tier", login="rename_old", tier="maintainer"
        )
        assert ok

    # The member renames; their roster row keeps github_id 6001 under the old login.
    async with session_factory() as db:
        await upsert_github_user(db, {"github_id": 6001, "login": "rename_new", "name": "R"})

    # The candidate list still advertises the account (new login, same github_id).
    async with session_factory() as db:
        db.add(
            GitHubCandidate(
                login="rename_new",
                github_id=6001,
                is_contributor=True,
                contributions=50,
                is_collaborator=True,
                repo_role="write",
            )
        )
        await db.commit()

    async with session_factory() as db:
        res = await import_candidates_recommended(db, settings, actor="architect9331")
        # The candidate is recognised as an already-known identity, not imported twice.
        assert res["imported"] == 0
        assert res["by_tier"] == {"contributor": 0, "core": 0, "maintainer": 0}

    async with session_factory() as db:
        rows = (
            await db.execute(select(AccessRoster).where(AccessRoster.github_id == 6001))
        ).scalars().all()
        assert len(rows) == 1, "one github_id must have at most one roster row"
        # And authentication still resolves instead of raising MultipleResultsFound.
        assert await resolve_user_access(db, settings, "rename_new", github_id=6001) == (True, "maintainer")


@pytest.mark.asyncio
async def test_block_after_rename_is_not_duplicated_by_import(test_env):
    """A blocked identity must never be re-imported, even under a new login."""
    settings = test_env["settings"]
    session_factory = test_env["app"].state.session_factory

    async with session_factory() as db:
        await upsert_github_user(db, {"github_id": 6100, "login": "blocked_old", "name": "B"})
        ok, _ = await mutate_roster(db, settings, actor="architect9331", action="block", login="blocked_old")
        assert ok

    async with session_factory() as db:
        await upsert_github_user(db, {"github_id": 6100, "login": "blocked_new", "name": "B"})
        db.add(
            GitHubCandidate(
                login="blocked_new",
                github_id=6100,
                is_contributor=True,
                contributions=80,
            )
        )
        await db.commit()

    async with session_factory() as db:
        before = (await db.execute(select(AccessRoster))).scalars().all()
        await import_candidates_recommended(db, settings, actor="architect9331")
        after = (await db.execute(select(AccessRoster))).scalars().all()
        assert len(after) == len(before)
        assert not any(r.login in ("blocked_old", "blocked_new") for r in after)

        blocked_rows = (
            await db.execute(select(BlockedUser).where(BlockedUser.github_id == 6100))
        ).scalars().all()
        assert len(blocked_rows) == 1


@pytest.mark.asyncio
async def test_ambiguous_identity_lookup_degrades_instead_of_500(test_env):
    """Pre-existing duplicate rows must not turn every request into a 500."""
    settings = test_env["settings"]
    session_factory = test_env["app"].state.session_factory

    async with session_factory() as db:
        # Simulate a database that predates the unique index (e.g. 0007 not applied).
        await db.execute(text("DROP INDEX IF EXISTS uq_access_roster_github_id"))
        await db.commit()
    try:
        async with session_factory() as db:
            db.add(AccessRoster(login="dup_a", github_id=6200, tier="core", added_by="legacy"))
            db.add(AccessRoster(login="dup_b", github_id=6200, tier="core", added_by="legacy"))
            await db.commit()

            ok, tier = await resolve_user_access(db, settings, "dup_a", github_id=6200)
            assert ok is True
            assert tier == "core"
    finally:
        # Leave the shared test database exactly as the schema expects.
        async with session_factory() as db:
            await db.execute(
                text("DELETE FROM access_roster WHERE login IN ('dup_a', 'dup_b')")
            )
            await db.execute(
                text(
                    "CREATE UNIQUE INDEX IF NOT EXISTS uq_access_roster_github_id "
                    "ON access_roster (github_id) WHERE github_id IS NOT NULL"
                )
            )
            await db.commit()


@pytest.mark.asyncio
async def test_partial_unique_index_blocks_duplicate_github_id(test_env):
    """The schema itself must reject a second row for one GitHub identity."""
    session_factory = test_env["app"].state.session_factory

    async with session_factory() as db:
        db.add(AccessRoster(login="uniq_a", github_id=6300, tier="core", added_by="t"))
        await db.commit()

        db.add(AccessRoster(login="uniq_b", github_id=6300, tier="core", added_by="t"))
        with pytest.raises(Exception):
            await db.commit()
        await db.rollback()

    # Legacy login-only rows (github_id IS NULL) remain unconstrained.
    async with session_factory() as db:
        db.add(AccessRoster(login="legacy_a", github_id=None, tier="core", added_by="t"))
        db.add(AccessRoster(login="legacy_b", github_id=None, tier="core", added_by="t"))
        await db.commit()
        assert len(
            (
                await db.execute(select(AccessRoster).where(AccessRoster.github_id.is_(None)))
            ).scalars().all()
        ) >= 2


# --------------------------------------------------------------------------- #
# M3 - identity-less callers must not reach bound records
# --------------------------------------------------------------------------- #
@pytest.mark.asyncio
async def test_identity_without_github_id_cannot_own_bound_token(test_env):
    client = test_env["client"]
    cookie_for = test_env["cookie_for"]
    session_factory = test_env["app"].state.session_factory

    # `alice_maint` is on the roster but has no `users` row, so a session cookie
    # for it resolves to github_id = None.
    async with session_factory() as db:
        db.add(
            McpToken(
                id="tokbound0001",
                token_hash="d" * 64,
                prefix="mpt_b",
                login="alice_maint",
                github_id=4242,
                label="Bound",
                scopes=["telemetry:read"],
                allowed_datasets=[],
                is_disabled=False,
            )
        )
        await db.commit()

    cookies = cookie_for("alice_maint", "maintainer")

    # It must not be visible in the identity-less caller's own token list.
    listed = await client.get("/api/mcp/tokens", cookies=cookies)
    assert listed.status_code == 200
    assert all(t["id"] != "tokbound0001" for t in listed.json()["tokens"])

    # And it must not be modifiable or revocable by presenting only the login.
    patched = await client.patch(
        "/api/mcp/tokens/tokbound0001", json={"label": "hijacked"}, cookies=cookies
    )
    assert patched.status_code == 403
    revoked = await client.delete("/api/mcp/tokens/tokbound0001", cookies=cookies)
    assert revoked.status_code == 403

    async with session_factory() as db:
        row = (await db.execute(select(McpToken).where(McpToken.id == "tokbound0001"))).scalar_one()
        assert row.label == "Bound"
        assert row.revoked_at is None


@pytest.mark.asyncio
async def test_admin_revocation_is_not_narrowed_by_the_identity_filter(test_env):
    """Fail closed: an Owner takedown must still revoke tokens bound to the identity."""
    from app.services.auth_service import revoke_user_mcp_tokens

    session_factory = test_env["app"].state.session_factory

    async with session_factory() as db:
        db.add(
            McpToken(
                id="tokadminrev1",
                token_hash="1" * 64,
                prefix="mpt_r",
                login="revoke_target",
                github_id=8181,
                label="R",
                scopes=["telemetry:read"],
                allowed_datasets=[],
                is_disabled=False,
            )
        )
        await db.commit()

    # No `users` row for the login -> the resolved github_id is unknown, but the
    # administrative revocation must fall back to the login and still revoke.
    async with session_factory() as db:
        ok, count = await revoke_user_mcp_tokens(db, target_login="revoke_target", actor="architect9331")
        assert ok is True
        assert count == 1
        row = (await db.execute(select(McpToken).where(McpToken.id == "tokadminrev1"))).scalar_one()
        assert row.revoked_at is not None

    # With a known identity, a token pinned to that id is revoked even under a
    # different (renamed) login column.
    async with session_factory() as db:
        await upsert_github_user(db, {"github_id": 8282, "login": "revoke_target2", "name": "R2"})
        db.add(
            McpToken(
                id="tokadminrev2",
                token_hash="2" * 64,
                prefix="mpt_s",
                login="revoke_old_login",
                github_id=8282,
                label="R2",
                scopes=["telemetry:read"],
                allowed_datasets=[],
                is_disabled=False,
            )
        )
        await db.commit()

        ok, count = await revoke_user_mcp_tokens(db, target_login="revoke_target2", actor="architect9331")
        assert ok is True
        assert count == 1
        row = (await db.execute(select(McpToken).where(McpToken.id == "tokadminrev2"))).scalar_one()
        assert row.revoked_at is not None


@pytest.mark.asyncio
async def test_owner_filter_requires_github_id_for_bound_tokens(test_env):
    session_factory = test_env["app"].state.session_factory

    async with session_factory() as db:
        db.add(
            McpToken(
                id="tokbound0002",
                token_hash="e" * 64,
                prefix="mpt_c",
                login="filter_user",
                github_id=5555,
                label="F",
                scopes=["telemetry:read"],
                allowed_datasets=[],
                is_disabled=False,
            )
        )
        db.add(
            McpToken(
                id="toklegacy001",
                token_hash="f" * 64,
                prefix="mpt_d",
                login="filter_user",
                github_id=None,
                label="F",
                scopes=["telemetry:read"],
                allowed_datasets=[],
                is_disabled=False,
            )
        )
        await db.commit()

        # github_id=None only reaches unbound (legacy) rows.
        rows = (
            await db.execute(select(McpToken).where(_token_owner_filter("filter_user", None)))
        ).scalars().all()
        assert {r.id for r in rows} == {"toklegacy001"}

        # An explicit github_id reaches the bound row plus legacy rows for the login.
        rows = (
            await db.execute(select(McpToken).where(_token_owner_filter("filter_user", 5555)))
        ).scalars().all()
        assert {r.id for r in rows} == {"tokbound0002", "toklegacy001"}

        # With no `users` row the login resolves to no github_id, so the bound
        # token stays out of reach of the login-only listing.
        listed = await list_mcp_tokens(db, login="filter_user")
        assert {t["id"] for t in listed} == {"toklegacy001"}

        # Once the identity is known, the bound token is listable again.
        await upsert_github_user(db, {"github_id": 5555, "login": "filter_user", "name": "F"})
        await db.commit()
        listed = await list_mcp_tokens(db, login="filter_user")
        assert {t["id"] for t in listed} == {"tokbound0002", "toklegacy001"}


def test_identity_owned_by_and_signed_link_binding():
    bound = McpToken(
        id="t1", token_hash="a" * 64, prefix="p", login="someone", github_id=777,
        label="l", scopes=[], allowed_datasets=[], is_disabled=False,
    )
    legacy = McpToken(
        id="t2", token_hash="b" * 64, prefix="p", login="someone", github_id=None,
        label="l", scopes=[], allowed_datasets=[], is_disabled=False,
    )

    # Bound record: only the matching numeric id owns it.
    assert _identity_owned_by(bound, "someone", 777) is True
    assert _identity_owned_by(bound, "someone", 888) is False
    assert _identity_owned_by(bound, "someone", None) is False
    # Unbound legacy record: the login is still the only link.
    assert _identity_owned_by(legacy, "someone", None) is True

    # Signed download links follow the same rule.
    assert _token_belongs_to(bound, "someone", 777) is True
    assert _token_belongs_to(bound, "someone", None) is False
    assert _token_belongs_to(legacy, "someone", None) is True


# --------------------------------------------------------------------------- #
# M4 - GitHub sync & auto-grant
# --------------------------------------------------------------------------- #
@pytest.mark.asyncio
async def test_sync_without_api_token_keeps_collaborator_roles(test_env):
    """No API token means collaborators were never fetched - not an authoritative sync."""
    settings = test_env["settings"]
    session_factory = test_env["app"].state.session_factory
    old_tok = settings.github_api_token
    settings.github_api_token = ""

    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if "/contributors" in url:
            return httpx.Response(200, json=[{"id": 42, "login": "kept_collab", "contributions": 30}])
        if "/pulls" in url:
            return httpx.Response(200, json=[])
        if "/collaborators" in url:
            return httpx.Response(200, json=[])
        return httpx.Response(200, json=[])

    try:
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            svc = GitHubService(settings, http_client=client)
            async with session_factory() as db:
                db.add(
                    GitHubCandidate(
                        login="kept_collab",
                        github_id=42,
                        is_collaborator=True,
                        repo_role="maintain",
                        is_contributor=True,
                        contributions=30,
                    )
                )
                await db.commit()

                res = await svc.sync_repo_candidates(db)
                assert res["authoritative"] is False
                assert res["stale_cleared"] == 0

                row = (
                    await db.execute(select(GitHubCandidate).where(GitHubCandidate.login == "kept_collab"))
                ).scalar_one()
                assert row.is_collaborator is True
                assert row.repo_role == "maintain"
                assert row.contributions == 30
    finally:
        settings.github_api_token = old_tok


@pytest.mark.asyncio
async def test_auto_grant_refuses_candidate_with_mismatched_github_id(test_env):
    """A recycled login must not inherit the previous holder's candidate row."""
    settings = test_env["settings"]
    session_factory = test_env["app"].state.session_factory
    old_sync = settings.enable_network_sync
    settings.enable_network_sync = False

    async with httpx.AsyncClient(transport=httpx.MockTransport(lambda r: httpx.Response(200, json=[]))) as client:
        gh = GitHubService(settings, http_client=client)
        try:
            async with session_factory() as db:
                await update_repo_access_policy(
                    db, settings, actor="architect9331", auto_grant_repo_developers=True
                )
                # The candidate row belongs to GitHub account 1111 ...
                db.add(
                    GitHubCandidate(
                        login="recycled_login",
                        github_id=1111,
                        is_contributor=True,
                        contributions=90,
                        is_collaborator=True,
                        repo_role="admin",
                    )
                )
                # ... but the login now belongs to a different account.
                await upsert_github_user(db, {"github_id": 2222, "login": "recycled_login", "name": "New"})
                await db.commit()

                ok, reason = await auto_grant_repo_developer_if_eligible(db, settings, gh, "recycled_login")
                assert ok is False
                assert reason == "not_in_allowlist"

            async with session_factory() as db:
                roster = (
                    await db.execute(select(AccessRoster).where(AccessRoster.login == "recycled_login"))
                ).scalars().all()
                assert roster == []
        finally:
            settings.enable_network_sync = old_sync


@pytest.mark.asyncio
async def test_auto_grant_still_works_when_identity_matches(test_env):
    """The fail-closed guard must not block the legitimate path."""
    settings = test_env["settings"]
    session_factory = test_env["app"].state.session_factory
    old_sync = settings.enable_network_sync
    settings.enable_network_sync = False

    async with httpx.AsyncClient(transport=httpx.MockTransport(lambda r: httpx.Response(200, json=[]))) as client:
        gh = GitHubService(settings, http_client=client)
        try:
            async with session_factory() as db:
                await update_repo_access_policy(
                    db, settings, actor="architect9331", auto_grant_repo_developers=True
                )
                db.add(
                    GitHubCandidate(
                        login="honest_dev",
                        github_id=3333,
                        is_contributor=True,
                        contributions=90,
                    )
                )
                await upsert_github_user(db, {"github_id": 3333, "login": "honest_dev", "name": "H"})
                await db.commit()

                ok, tier = await auto_grant_repo_developer_if_eligible(db, settings, gh, "honest_dev")
                assert ok is True
                assert tier == "core"
        finally:
            settings.enable_network_sync = old_sync


@pytest.mark.asyncio
async def test_stale_candidate_is_refreshed_before_auto_grant(test_env):
    """A demoted collaborator must not keep auto-granting at the stale tier."""
    from datetime import timedelta

    from app.db.base import utcnow

    settings = test_env["settings"]
    session_factory = test_env["app"].state.session_factory
    old_sync, old_tok = settings.enable_network_sync, settings.github_api_token
    settings.enable_network_sync = True
    settings.github_api_token = "ghp_refresh_token"

    calls: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        calls.append(url)
        if "/collaborators/" in url and url.endswith("/permission"):
            # demoted from maintain -> triage
            return httpx.Response(200, json={"permission": "read", "role_name": "triage"})
        if "/collaborators" in url:
            return httpx.Response(200, json=[{"id": 4444, "login": "demoted_dev", "role_name": "triage"}])
        if "/contributors" in url:
            return httpx.Response(200, json=[{"id": 4444, "login": "demoted_dev", "contributions": 3}])
        if "/pulls" in url:
            return httpx.Response(200, json=[])
        return httpx.Response(200, json=[])

    try:
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            gh = GitHubService(settings, http_client=client)
            async with session_factory() as db:
                await update_repo_access_policy(
                    db, settings, actor="architect9331", auto_grant_repo_developers=True
                )
                db.add(
                    GitHubCandidate(
                        login="demoted_dev",
                        github_id=4444,
                        is_collaborator=True,
                        repo_role="maintain",
                        synced_at=utcnow() - timedelta(hours=3),
                    )
                )
                await upsert_github_user(db, {"github_id": 4444, "login": "demoted_dev", "name": "D"})
                await db.commit()

                ok, tier = await auto_grant_repo_developer_if_eligible(db, settings, gh, "demoted_dev")
                assert ok is True
                # Demoted to triage -> "core" instead of the stale "maintainer".
                assert tier == "core"
                assert any("/collaborators/" in u for u in calls)
    finally:
        settings.enable_network_sync = old_sync
        settings.github_api_token = old_tok


# --------------------------------------------------------------------------- #
# Low - admin-locked token with no dataset restriction may still be narrowed
# --------------------------------------------------------------------------- #
@pytest.mark.asyncio
async def test_member_may_pick_datasets_on_owner_locked_unrestricted_token(test_env):
    client = test_env["client"]
    cookie_for = test_env["cookie_for"]
    l3_cookies = cookie_for("alice_maint", "maintainer")
    owner_cookies = cookie_for("architect9331", "owner")

    tok = (
        await client.post(
            "/api/mcp/tokens",
            json={"label": "LOCK", "scopes": ["telemetry:read", "dataset:read"]},
            cookies=l3_cookies,
        )
    ).json()["token"]
    tid = tok["id"]
    assert tok["allowed_datasets"] == []

    # Owner narrows the scopes only -> admin_locked, but datasets stay unrestricted.
    r_lock = await client.patch(
        f"/api/mcp/tokens/{tid}", json={"scopes": ["telemetry:read", "dataset:read"]}, cookies=owner_cookies
    )
    assert r_lock.status_code == 200
    assert r_lock.json()["token"]["admin_locked"] is True
    assert r_lock.json()["token"]["allowed_datasets"] == []

    # Picking a dataset narrows an unrestricted token, so it must be allowed.
    r_pick = await client.patch(
        f"/api/mcp/tokens/{tid}", json={"allowed_datasets": ["ai_det_v1"]}, cookies=l3_cookies
    )
    assert r_pick.status_code == 200
    assert r_pick.json()["token"]["allowed_datasets"] == ["ai_det_v1"]

    # Widening beyond the Owner-set ceiling is still refused.
    r_widen = await client.patch(
        f"/api/mcp/tokens/{tid}",
        json={"allowed_datasets": ["ai_det_v1", "ai_seg_v1"]},
        cookies=l3_cookies,
    )
    assert r_widen.status_code == 403
    assert r_widen.json()["error"] == "admin_locked"


@pytest.mark.asyncio
async def test_member_still_cannot_clear_an_owner_set_dataset_restriction(test_env):
    client = test_env["client"]
    cookie_for = test_env["cookie_for"]
    l3_cookies = cookie_for("alice_maint", "maintainer")
    owner_cookies = cookie_for("architect9331", "owner")

    tok = (
        await client.post(
            "/api/mcp/tokens",
            json={"label": "DS2", "scopes": ["telemetry:read", "dataset:read"], "allowed_datasets": ["ai_det_v1"]},
            cookies=l3_cookies,
        )
    ).json()["token"]
    tid = tok["id"]

    r_lock = await client.patch(
        f"/api/mcp/tokens/{tid}", json={"allowed_datasets": ["ai_det_v1"]}, cookies=owner_cookies
    )
    assert r_lock.status_code == 200
    assert r_lock.json()["token"]["admin_locked"] is True

    # `[]` is unrestricted -> clearing a real restriction stays a widening.
    r_clear = await client.patch(
        f"/api/mcp/tokens/{tid}", json={"allowed_datasets": []}, cookies=l3_cookies
    )
    assert r_clear.status_code == 403
    assert r_clear.json()["error"] == "dataset_escalation_not_allowed"


# --------------------------------------------------------------------------- #
# 0007 migration round-trips on SQLite
# --------------------------------------------------------------------------- #
def _run_alembic(db_path: Path, *args: str) -> None:
    env = dict(os.environ)
    env["MP_DATABASE_URL"] = f"sqlite+aiosqlite:///{db_path}"
    proc = subprocess.run(
        [sys.executable, "-m", "alembic", *args],
        cwd=str(BACKEND_DIR),
        env=env,
        capture_output=True,
        text=True,
        timeout=180,
    )
    assert proc.returncode == 0, f"alembic {' '.join(args)} failed:\n{proc.stdout}\n{proc.stderr}"


def test_migration_0007_upgrades_dedupes_and_downgrades(tmp_path: Path):
    db_path = tmp_path / "mig0007.db"
    _run_alembic(db_path, "upgrade", "head")

    con = sqlite3.connect(db_path)
    try:
        indexes = {
            row[0]
            for row in con.execute(
                "SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'uq_%'"
            )
        }
        assert {"uq_access_roster_github_id", "uq_blocked_users_github_id"} <= indexes

        # The partial index refuses a duplicate github_id ...
        con.execute(
            "INSERT INTO access_roster (login, github_id, tier, note, added_by, created_at, updated_at) "
            "VALUES ('m1', 9001, 'core', '', '', '2026-01-01', '2026-01-01')"
        )
        with pytest.raises(sqlite3.IntegrityError):
            con.execute(
                "INSERT INTO access_roster (login, github_id, tier, note, added_by, created_at, updated_at) "
                "VALUES ('m2', 9001, 'core', '', '', '2026-01-01', '2026-01-01')"
            )
        # ... while legacy NULL rows stay unconstrained.
        con.execute(
            "INSERT INTO access_roster (login, github_id, tier, note, added_by, created_at, updated_at) "
            "VALUES ('m3', NULL, 'core', '', '', '2026-01-01', '2026-01-01')"
        )
        con.execute(
            "INSERT INTO access_roster (login, github_id, tier, note, added_by, created_at, updated_at) "
            "VALUES ('m4', NULL, 'core', '', '', '2026-01-01', '2026-01-01')"
        )
        con.commit()

        # Downgrade drops the indexes ...
        _run_alembic(db_path, "downgrade", "0006_auth_identity_hardening")
        indexes = {
            row[0]
            for row in con.execute(
                "SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'uq_%'"
            )
        }
        assert "uq_access_roster_github_id" not in indexes
        assert "uq_blocked_users_github_id" not in indexes

        # ... so the old duplicate rows can be seeded, and the re-upgrade must
        # collapse them (keeping the strongest tier) instead of failing.
        con.execute("DELETE FROM access_roster")
        con.execute("DELETE FROM blocked_users")
        con.execute(
            "INSERT INTO access_roster (login, github_id, tier, note, added_by, created_at, updated_at) "
            "VALUES ('dup_old', 5599, 'contributor', '', '', '2026-01-01', '2026-01-01')"
        )
        con.execute(
            "INSERT INTO access_roster (login, github_id, tier, note, added_by, created_at, updated_at) "
            "VALUES ('dup_new', 5599, 'maintainer', '', '', '2026-01-01', '2026-01-01')"
        )
        con.execute(
            "INSERT INTO blocked_users (login, github_id, reason, blocked_by, created_at) "
            "VALUES ('blk_old', 7788, '', '', '2026-01-01')"
        )
        con.execute(
            "INSERT INTO blocked_users (login, github_id, reason, blocked_by, created_at) "
            "VALUES ('blk_new', 7788, '', '', '2026-01-01')"
        )
        con.commit()

        _run_alembic(db_path, "upgrade", "head")
        roster = list(con.execute("SELECT login, github_id, tier FROM access_roster"))
        assert roster == [("dup_new", 5599, "maintainer")]
        assert len(list(con.execute("SELECT login FROM blocked_users"))) == 1
    finally:
        con.close()
