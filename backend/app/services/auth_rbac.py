"""RBAC roster mutations and roster snapshot assembly."""

from __future__ import annotations

from typing import Any

from sqlalchemy import desc, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import Settings
from app.core.rbac import (
    ASSIGNABLE_TIERS,
    TIERS,
    suggest_tier_for_repo_member,
    tier_meta,
    tier_rank,
)
from app.db.base import utcnow
from app.db.models import (
    AccessRoster,
    AuditLog,
    BlockedUser,
    GitHubCandidate,
    McpToken,
    User,
)
from app.services.auth_auto_grant import get_repo_access_policy
from app.services.auth_core import (
    _as_utc,
    _find_identity_row,
    _identity_for_roster_mutation,
    _revoke_tokens_for_identity,
    record_audit,
)


async def mutate_roster(
    db: AsyncSession,
    settings: Settings,
    *,
    actor: str,
    action: str,
    login: str,
    tier: str = "",
    note: str = "",
    github_id: int | None = None,
    commit: bool = True,
) -> tuple[bool, str]:
    norm = str(login or "").strip().lstrip("@").lower()
    if not norm or len(norm) > 40 or not all(ch.isalnum() or ch in "-_" for ch in norm):
        return False, "invalid_login"
    if norm in settings.normalized_owners:
        return False, "cannot_modify_owner"

    clean_note = str(note or "").strip()[:200]
    gh_id = await _identity_for_roster_mutation(db, norm, github_id, action=action)
    existing = await _find_identity_row(db, AccessRoster, norm, gh_id)
    prev_tier = existing.tier if existing else ""
    tier_downgraded = False

    # Validate the target login key before mutating. Writing a new ledger row whose
    # primary key is occupied by a different GitHub identity would hijack that
    # member's entry or raise an IntegrityError (500). For `block` this check must
    # run even when the target is currently on the roster (`existing is not None`).
    if action == "set_tier" and existing is None:
        keyed = await db.get(AccessRoster, norm)
        if keyed is not None:
            stored = getattr(keyed, "github_id", None)
            if stored is not None and (gh_id is None or int(stored) != int(gh_id)):
                return False, "login_bound_to_other_identity"
    if action == "block":
        keyed_block = await db.get(BlockedUser, norm)
        if keyed_block is not None:
            stored = getattr(keyed_block, "github_id", None)
            if stored is not None and (gh_id is None or int(stored) != int(gh_id)):
                return False, "login_bound_to_other_identity"

    if action == "set_tier":
        target_tier = str(tier or "").strip().lower()
        if target_tier not in ASSIGNABLE_TIERS:
            return False, "invalid_tier"
        blocked = await _find_identity_row(db, BlockedUser, norm, gh_id)
        if blocked is not None:
            await db.delete(blocked)
        if existing is None:
            db.add(
                AccessRoster(
                    login=norm,
                    github_id=gh_id,
                    tier=target_tier,
                    note=clean_note,
                    added_by=actor,
                )
            )
        else:
            # Keep the existing primary key stable: renamed members are addressed
            # through their pinned github_id while admin snapshots still carry the
            # original login key.
            existing.tier = target_tier
            existing.added_by = actor
            if gh_id is not None:
                existing.github_id = gh_id
            if clean_note:
                existing.note = clean_note
        tier_downgraded = bool(prev_tier) and tier_rank(target_tier) < tier_rank(prev_tier)
        await record_audit(
            db,
            actor=actor,
            actor_tier="owner",
            category="rbac",
            action="upgrade_or_set" if prev_tier else "add_member",
            target=norm,
            detail={"tier": target_tier, "prev_tier": prev_tier, "note": clean_note},
        )
    elif action == "remove":
        if existing is not None:
            await db.delete(existing)
        await record_audit(
            db,
            actor=actor,
            actor_tier="owner",
            category="rbac",
            action="remove_member",
            target=norm,
            detail={"prev_tier": prev_tier, "note": clean_note},
        )
    elif action == "block":
        if existing is not None:
            await db.delete(existing)
        blocked = await _find_identity_row(db, BlockedUser, norm, gh_id)
        if blocked is None:
            db.add(
                BlockedUser(
                    login=norm,
                    github_id=gh_id,
                    reason=clean_note,
                    blocked_by=actor,
                )
            )
        elif blocked.github_id is None and gh_id is not None:
            blocked.github_id = int(gh_id)
        await record_audit(
            db,
            actor=actor,
            actor_tier="owner",
            category="rbac",
            action="block_member",
            target=norm,
            detail={"prev_tier": prev_tier, "note": clean_note},
        )
    elif action == "unblock":
        blocked = await _find_identity_row(db, BlockedUser, norm, gh_id)
        if blocked is not None:
            await db.delete(blocked)
        await record_audit(
            db,
            actor=actor,
            actor_tier="owner",
            category="rbac",
            action="unblock_member",
            target=norm,
            detail={"note": clean_note},
        )
    else:
        return False, "invalid_action"

    # Blocking, removing, or demoting a member must not leave their MCP tokens alive:
    # tokens carry scopes minted for the tier they had at creation time.
    tokens_revoked = 0
    if action in ("block", "remove") or tier_downgraded:
        tokens_revoked = await _revoke_tokens_for_identity(
            db,
            login=norm,
            github_id=gh_id,
        )
        if tokens_revoked:
            await record_audit(
                db,
                actor=actor,
                actor_tier="owner",
                category="mcp",
                action="revoke_user_tokens",
                target=norm,
                detail={
                    "revoked_count": tokens_revoked,
                    "reason": f"roster_{action}",
                    "prev_tier": prev_tier,
                },
            )

    if commit:
        await db.commit()
    else:
        await db.flush()
    return True, "ok"


async def get_roster_snapshot(db: AsyncSession, settings: Settings) -> dict[str, Any]:
    policy = await get_repo_access_policy(db, settings)
    roster_rows = (await db.execute(select(AccessRoster))).scalars().all()
    blocked_rows = (await db.execute(select(BlockedUser).order_by(BlockedUser.login))).scalars().all()
    cand_rows = (await db.execute(select(GitHubCandidate).order_by(desc(GitHubCandidate.contributions)))).scalars().all()
    users = (await db.execute(select(User))).scalars().all()
    users_by_login = {u.login: u for u in users}
    users_by_ghid = {int(u.github_id): u for u in users if u.github_id is not None}
    audit_rows = (
        await db.execute(
            select(AuditLog).where(AuditLog.category == "rbac").order_by(desc(AuditLog.id)).limit(40)
        )
    ).scalars().all()

    owners = sorted(settings.normalized_owners)
    approved_logins = {r.login for r in roster_rows} | set(owners)
    blocked_logins_set = {b.login for b in blocked_rows}
    approved_ids = {int(r.github_id) for r in roster_rows if r.github_id is not None}
    blocked_ids = {int(b.github_id) for b in blocked_rows if b.github_id is not None}
    for owner_login in owners:
        owner_user = users_by_login.get(owner_login)
        if owner_user is not None and owner_user.github_id is not None:
            approved_ids.add(int(owner_user.github_id))
    for b in blocked_rows:
        if b.github_id is not None:
            bu = users_by_ghid.get(int(b.github_id))
            if bu is not None and bu.login:
                blocked_logins_set.add(bu.login)

    now = utcnow()
    tok_rows = (
        await db.execute(select(McpToken).where(McpToken.revoked_at.is_(None)))
    ).scalars().all()
    tok_gh_counts: dict[int, int] = {}
    tok_login_counts: dict[str, int] = {}
    for tk in tok_rows:
        if tk.is_disabled:
            continue
        if tk.expires_at is not None:
            exp = _as_utc(tk.expires_at)
            if exp <= now:
                continue
        if tk.github_id is not None:
            gid = int(tk.github_id)
            tok_gh_counts[gid] = tok_gh_counts.get(gid, 0) + 1
        else:
            tok_login_counts[tk.login] = tok_login_counts.get(tk.login, 0) + 1

    def _active_token_count(logins: tuple[str, ...], gh_id: int | None) -> int:
        if gh_id is not None:
            by_gh = tok_gh_counts.get(gh_id, 0)
            if by_gh:
                return by_gh
        return sum(tok_login_counts.get(lg, 0) for lg in {lg for lg in logins if lg})

    members = []
    for r in sorted(roster_rows, key=lambda x: (-tier_rank(x.tier), x.login)):
        meta = tier_meta(r.tier)
        r_gh_id = int(r.github_id) if r.github_id is not None else None
        u = users_by_ghid.get(r_gh_id) if r_gh_id is not None else None
        if u is None:
            candidate_u = users_by_login.get(r.login)
            if candidate_u is not None:
                cu_gh = int(candidate_u.github_id) if candidate_u.github_id is not None else None
                if r_gh_id is None or cu_gh is None or cu_gh == r_gh_id:
                    u = candidate_u
        current_login = (u.login if u is not None and u.login else r.login)
        if current_login:
            # A renamed member's roster key stays the old login, so exclude the
            # current login from candidates as well (not just the github_id).
            approved_logins.add(current_login)
        members.append({
            "login": r.login,
            "current_login": current_login,
            "github_id": r_gh_id,
            "tier": r.tier,
            "tier_rank": meta["rank"],
            "tier_code": meta["code"],
            "tier_label": meta["label"],
            "added_at": int(_as_utc(r.created_at).timestamp()),
            "updated_at": int(_as_utc(r.updated_at).timestamp()),
            "added_by": r.added_by,
            "note": r.note,
            "avatar_url": u.avatar_url if u else "",
            "last_login_at": int(_as_utc(u.last_login_at).timestamp()) if (u and u.last_login_at) else 0,
            "active_token_count": _active_token_count((r.login, current_login), r_gh_id),
        })

    candidates = []
    synced_at = 0
    seen_candidates: set[tuple[str, Any]] = set()
    for c in cand_rows:
        synced_at = max(synced_at, int(_as_utc(c.synced_at).timestamp()))
        c_gh_id = int(c.github_id) if c.github_id is not None else None
        if c_gh_id is None:
            cu = users_by_login.get(c.login)
            if cu is not None and cu.github_id is not None:
                c_gh_id = int(cu.github_id)
        if c_gh_id is not None:
            key: tuple[str, Any] = ("gh", c_gh_id)
        else:
            key = ("login", c.login)
        if key in seen_candidates:
            continue
        if c.login in approved_logins or c.login in blocked_logins_set:
            continue
        if c_gh_id is not None and (c_gh_id in approved_ids or c_gh_id in blocked_ids):
            # Renamed member: roster/blocked row keeps the old login key, but the
            # candidate carries the same GitHub identity under the new login.
            continue
        seen_candidates.add(key)
        sources = []
        if c.is_collaborator:
            sources.append("collaborator")
        if c.is_contributor:
            sources.append("contributor")
        if c.is_pr_author:
            sources.append("pr_author")
        suggested_tier = suggest_tier_for_repo_member(
            is_collaborator=c.is_collaborator,
            repo_role=c.repo_role,
            is_contributor=c.is_contributor,
            is_pr_author=c.is_pr_author,
            contributions=c.contributions,
            core_min_contributions=policy["repo_core_min_contributions"],
        )
        candidates.append({
            "login": c.login,
            "avatar_url": c.avatar_url,
            "contributions": c.contributions,
            "repo_role": c.repo_role,
            "suggested_tier": suggested_tier or "",
            "suggested_tier_code": tier_meta(suggested_tier)["code"] if suggested_tier else "",
            "sources": sources,
        })

    return {
        "repo": settings.repo,
        "strict_allowlist": not policy["auto_grant_repo_developers"],
        "repo_policy": policy,
        "has_github_api_token": bool(settings.github_api_token.strip()),
        "tiers": TIERS,
        "owners": owners,
        "members": members,
        "blocked": [b.login for b in blocked_rows],
        "candidates": candidates,
        "audit_log": [
            {
                "id": a.id,
                "ts": int(_as_utc(a.ts).timestamp()),
                "actor": a.actor,
                "action": a.action,
                "target": a.target,
                "detail": a.detail,
            }
            for a in audit_rows
        ],
        "synced_at": synced_at,
    }
