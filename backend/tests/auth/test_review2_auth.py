"""Regression tests for PR #1 round-2 auth review fixes.

Covers:
  * clearing MCP tokens for a renamed member addresses the stable github_id;
  * roster mutations by the old (snapshot) login key target the original member
    even after a new account registers that old username;
  * blocking an in-roster member never raises IntegrityError when the target
    login primary key is already bound to another GitHub identity;
  * ``get_roster_snapshot`` exposes ``current_login`` and excludes renamed
    identities from candidates.
"""

from __future__ import annotations

import pytest
from sqlalchemy import select

from app.db.models import AccessRoster, BlockedUser, GitHubCandidate, McpToken, User
from app.services.auth_service import (
    build_user_context,
    create_mcp_token,
    get_roster_snapshot,
    mutate_roster,
    resolve_user_access,
    revoke_user_mcp_tokens,
    upsert_github_user,
)


async def _setup_renamed_member(
    test_env,
    *,
    github_id: int,
    old_login: str,
    new_login: str,
    tier: str = "maintainer",
    with_token: bool = True,
) -> str:
    settings = test_env["settings"]
    session_factory = test_env["app"].state.session_factory
    token_id = ""
    async with session_factory() as db:
        await upsert_github_user(db, {"github_id": github_id, "login": old_login, "name": old_login})
        ok, err = await mutate_roster(
            db, settings, actor="architect9331", action="set_tier", login=old_login, tier=tier
        )
        assert ok, err
        if with_token:
            ok_tok, err_tok, tok = await create_mcp_token(
                db, login=old_login, tier=tier, label=f"token-{old_login}"
            )
            assert ok_tok, err_tok
            token_id = tok["id"]
    async with session_factory() as db:
        await upsert_github_user(db, {"github_id": github_id, "login": new_login, "name": new_login})
    return token_id


@pytest.mark.asyncio
async def test_renamed_member_clear_tokens_uses_ledger_identity_not_squatter(test_env):
    session_factory = test_env["app"].state.session_factory
    tok_a = await _setup_renamed_member(
        test_env,
        github_id=9501,
        old_login="clr_old",
        new_login="clr_new",
    )

    # Old login is recycled by another account which also holds its own token.
    async with session_factory() as db:
        await upsert_github_user(db, {"github_id": 9502, "login": "clr_old", "name": "Squatter"})
        ok_b, err_b, tok_b = await create_mcp_token(
            db, login="clr_old", tier="contributor", label="squatter-token"
        )
        assert ok_b, err_b
        tok_b_id = tok_b["id"]

    async with session_factory() as db:
        row_a = await db.get(McpToken, tok_a)
        assert row_a is not None and row_a.login == "clr_new"

        ok, count = await revoke_user_mcp_tokens(
            db, target_login="clr_old", actor="architect9331"
        )
        assert ok is True
        assert count == 1

        row_a = await db.get(McpToken, tok_a)
        row_b = await db.get(McpToken, tok_b_id)
        assert row_a is not None and row_a.revoked_at is not None
        assert row_b is not None and row_b.revoked_at is None


@pytest.mark.asyncio
async def test_admin_api_clear_tokens_for_renamed_member(test_env):
    client = test_env["client"]
    owner = test_env["cookie_for"]("architect9331", "owner")
    tok_a = await _setup_renamed_member(
        test_env,
        github_id=9510,
        old_login="apiapi_old",
        new_login="apiapi_new",
    )

    res = await client.post(
        "/api/admin/mcp",
        json={"action": "revoke_user_tokens", "login": "apiapi_old"},
        cookies=owner,
    )
    assert res.status_code == 200
    tokens = {t["id"]: t for t in res.json()["tokens"]}
    assert tokens[tok_a]["status"] == "revoked"


@pytest.mark.asyncio
async def test_block_renamed_member_by_old_key_hits_original_not_squatter(test_env):
    settings = test_env["settings"]
    session_factory = test_env["app"].state.session_factory
    tok_a = await _setup_renamed_member(
        test_env,
        github_id=9520,
        old_login="blk_old",
        new_login="blk_new",
    )

    async with session_factory() as db:
        await upsert_github_user(db, {"github_id": 9521, "login": "blk_old", "name": "Squatter"})
        ok_b, err_b, tok_b = await create_mcp_token(
            db, login="blk_old", tier="contributor", label="squatter-token"
        )
        assert ok_b, err_b
        tok_b_id = tok_b["id"]

    async with session_factory() as db:
        ok, err = await mutate_roster(
            db, settings, actor="architect9331", action="block", login="blk_old", note="abuse"
        )
        assert ok, err

        # Original member row is gone from roster and blocked by its stable id.
        assert (
            await db.execute(select(AccessRoster).where(AccessRoster.github_id == 9520))
        ).scalars().all() == []
        blocked = (
            await db.execute(select(BlockedUser).where(BlockedUser.github_id == 9520))
        ).scalars().all()
        assert len(blocked) == 1
        assert not (
            await db.execute(select(BlockedUser).where(BlockedUser.github_id == 9521))
        ).scalars().all()

        assert await resolve_user_access(db, settings, "blk_new", github_id=9520) == (False, "blocked")
        assert await resolve_user_access(db, settings, "blk_old", github_id=9521) == (
            False,
            "not_in_allowlist",
        )
        row_a = await db.get(McpToken, tok_a)
        row_b = await db.get(McpToken, tok_b_id)
        assert row_a is not None and row_a.revoked_at is not None
        assert row_b is not None and row_b.revoked_at is None


@pytest.mark.asyncio
async def test_downgrade_renamed_member_by_old_key_hits_original_not_squatter(test_env):
    settings = test_env["settings"]
    session_factory = test_env["app"].state.session_factory
    tok_a = await _setup_renamed_member(
        test_env,
        github_id=9530,
        old_login="deg_old",
        new_login="deg_new",
        tier="maintainer",
    )

    async with session_factory() as db:
        await upsert_github_user(db, {"github_id": 9531, "login": "deg_old", "name": "Squatter"})
        ok_b, err_b, tok_b = await create_mcp_token(
            db, login="deg_old", tier="contributor", label="squatter-token"
        )
        assert ok_b, err_b
        tok_b_id = tok_b["id"]

    async with session_factory() as db:
        ok, err = await mutate_roster(
            db, settings, actor="architect9331", action="set_tier", login="deg_old", tier="contributor"
        )
        assert ok, err

        roster_a = (
            await db.execute(select(AccessRoster).where(AccessRoster.github_id == 9530))
        ).scalar_one()
        assert roster_a.tier == "contributor"
        assert (
            await db.execute(select(AccessRoster).where(AccessRoster.github_id == 9531))
        ).scalars().all() == []
        assert await resolve_user_access(db, settings, "deg_new", github_id=9530) == (
            True,
            "contributor",
        )
        assert await resolve_user_access(db, settings, "deg_old", github_id=9531) == (
            False,
            "not_in_allowlist",
        )
        row_a = await db.get(McpToken, tok_a)
        row_b = await db.get(McpToken, tok_b_id)
        assert row_a is not None and row_a.revoked_at is not None
        assert row_b is not None and row_b.revoked_at is None


@pytest.mark.asyncio
async def test_remove_renamed_member_by_old_key_hits_original_not_squatter(test_env):
    settings = test_env["settings"]
    session_factory = test_env["app"].state.session_factory
    tok_a = await _setup_renamed_member(
        test_env,
        github_id=9540,
        old_login="rmv_old",
        new_login="rmv_new",
    )

    async with session_factory() as db:
        await upsert_github_user(db, {"github_id": 9541, "login": "rmv_old", "name": "Squatter"})
        ok_b, err_b, tok_b = await create_mcp_token(
            db, login="rmv_old", tier="contributor", label="squatter-token"
        )
        assert ok_b, err_b
        tok_b_id = tok_b["id"]

    async with session_factory() as db:
        ok, err = await mutate_roster(
            db, settings, actor="architect9331", action="remove", login="rmv_old"
        )
        assert ok, err

        assert (
            await db.execute(select(AccessRoster).where(AccessRoster.github_id == 9540))
        ).scalars().all() == []
        assert (
            await db.execute(select(AccessRoster).where(AccessRoster.github_id == 9541))
        ).scalars().all() == []
        assert (
            await db.execute(select(BlockedUser).where(BlockedUser.github_id.in_([9540, 9541])))
        ).scalars().all() == []
        assert await resolve_user_access(db, settings, "rmv_old", github_id=9541) == (
            False,
            "not_in_allowlist",
        )
        row_a = await db.get(McpToken, tok_a)
        row_b = await db.get(McpToken, tok_b_id)
        assert row_a is not None and row_a.revoked_at is not None
        assert row_b is not None and row_b.revoked_at is None


@pytest.mark.asyncio
async def test_block_in_roster_member_with_conflicting_block_pk_returns_error_not_500(test_env):
    client = test_env["client"]
    owner = test_env["cookie_for"]("architect9331", "owner")
    settings = test_env["settings"]
    session_factory = test_env["app"].state.session_factory

    async with session_factory() as db:
        db.add(AccessRoster(login="conflict_key", github_id=9550, tier="maintainer", added_by="owner"))
        db.add(BlockedUser(login="conflict_key", github_id=9551, reason="other identity", blocked_by="owner"))
        await db.commit()

    async with session_factory() as db:
        ok, err = await mutate_roster(
            db, settings, actor="architect9331", action="block", login="conflict_key", note="new block"
        )
        assert ok is False
        assert err == "login_bound_to_other_identity"
        roster = await db.get(AccessRoster, "conflict_key")
        blocked = await db.get(BlockedUser, "conflict_key")
        assert roster is not None and roster.github_id == 9550
        assert blocked is not None and blocked.github_id == 9551

    res = await client.post(
        "/api/admin/access",
        json={"action": "block", "login": "conflict_key", "note": "new block"},
        cookies=owner,
    )
    assert res.status_code == 400
    assert res.json()["error"] == "login_bound_to_other_identity"


@pytest.mark.asyncio
async def test_unblock_in_roster_collision_targets_blocked_identity(test_env):
    client = test_env["client"]
    owner = test_env["cookie_for"]("architect9331", "owner")
    settings = test_env["settings"]
    session_factory = test_env["app"].state.session_factory

    async with session_factory() as db:
        db.add(AccessRoster(login="unblock_key", github_id=9570, tier="maintainer", added_by="owner"))
        db.add(BlockedUser(login="unblock_key", github_id=9571, reason="blocked", blocked_by="owner"))
        await db.commit()

    async with session_factory() as db:
        ok, err = await mutate_roster(
            db, settings, actor="architect9331", action="unblock", login="unblock_key"
        )
        assert ok is True
        assert err == "ok"
        assert await db.get(BlockedUser, "unblock_key") is None
        roster = await db.get(AccessRoster, "unblock_key")
        assert roster is not None and roster.github_id == 9570

    # Re-seed and exercise the admin HTTP route with an @-prefixed login.
    async with session_factory() as db:
        db.add(BlockedUser(login="unblock_key", github_id=9571, reason="blocked", blocked_by="owner"))
        await db.commit()

    res = await client.post(
        "/api/admin/access",
        json={"action": "unblock", "login": "@unblock_key"},
        cookies=owner,
    )
    assert res.status_code == 200
    async with session_factory() as db:
        assert await db.get(BlockedUser, "unblock_key") is None
        roster = await db.get(AccessRoster, "unblock_key")
        assert roster is not None and roster.github_id == 9570


@pytest.mark.asyncio
async def test_roster_snapshot_returns_current_login_and_excludes_renamed_candidates(test_env):
    settings = test_env["settings"]
    session_factory = test_env["app"].state.session_factory
    await _setup_renamed_member(
        test_env,
        github_id=9560,
        old_login="snap_old",
        new_login="snap_new",
        tier="maintainer",
        with_token=False,
    )

    async with session_factory() as db:
        db.add_all(
            [
                GitHubCandidate(
                    login="snap_new",
                    github_id=None,
                    is_contributor=True,
                    contributions=30,
                ),
                GitHubCandidate(
                    login="snap_alias",
                    github_id=9560,
                    is_collaborator=True,
                    repo_role="write",
                ),
                GitHubCandidate(
                    login="snap_cand_other",
                    github_id=9561,
                    is_contributor=True,
                    contributions=20,
                ),
            ]
        )
        await db.commit()
        snap = await get_roster_snapshot(db, settings)

        member = next((m for m in snap["members"] if m["login"] == "snap_old"), None)
        assert member is not None
        assert member["current_login"] == "snap_new"
        assert member["github_id"] == 9560
        # Existing fields stay available for compatibility.
        for key in ("tier", "tier_rank", "tier_code", "tier_label", "added_at", "updated_at", "active_token_count"):
            assert key in member

        cand_logins = {c["login"] for c in snap["candidates"]}
        assert "snap_new" not in cand_logins
        assert "snap_alias" not in cand_logins
        assert "snap_cand_other" in cand_logins

        # A session carrying the old login + stable gh id resolves to the current login.
        ctx = await build_user_context(db, settings, login="snap_old", github_id=9560)
        assert ctx is not None
        assert ctx["login"] == "snap_new"
        assert ctx["github_id"] == 9560


@pytest.mark.asyncio
async def test_import_candidates_skips_renamed_identity_with_null_candidate_github_id(test_env):
    from app.services.auth_service import import_candidates_recommended

    settings = test_env["settings"]
    session_factory = test_env["app"].state.session_factory
    await _setup_renamed_member(
        test_env,
        github_id=9570,
        old_login="imp_old",
        new_login="imp_new",
        tier="maintainer",
        with_token=False,
    )

    async with session_factory() as db:
        user = (await db.execute(select(User).where(User.github_id == 9570))).scalar_one()
        assert user.login == "imp_new"
        db.add(
            GitHubCandidate(
                login="imp_new",
                github_id=None,
                is_collaborator=True,
                repo_role="write",
            )
        )
        await db.commit()

    async with session_factory() as db:
        res = await import_candidates_recommended(db, settings, actor="architect9331")
        assert res["imported"] == 0
        rows = (
            await db.execute(select(AccessRoster).where(AccessRoster.github_id == 9570))
        ).scalars().all()
        assert len(rows) == 1
