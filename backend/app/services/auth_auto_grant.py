"""Repository auto-grant policy, GitHub candidate import, and auto-onboarding."""

from __future__ import annotations

import logging
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import Settings
from app.core.rbac import suggest_tier_for_repo_member
from app.db.base import utcnow
from app.db.models import (
    AccessRoster,
    BlockedUser,
    CatalogOverride,
    GitHubCandidate,
    User,
)
from app.services.auth_core import (
    CANDIDATE_REFRESH_SECONDS,
    _identity_for_login,
    _is_stale,
    record_audit,
)
from app.services.auth_identity import resolve_user_access
from app.services.github_service import GitHubService

logger = logging.getLogger(__name__)


async def get_repo_access_policy(db: AsyncSession, settings: Settings) -> dict[str, Any]:
    """Return effective GitHub repository auto-grant policy (DB override or Settings defaults)."""
    row = await db.get(CatalogOverride, ("rbac_policy", "repo_auto_grant"))
    raw = row.value if (row is not None and isinstance(row.value, dict)) else {}
    return {
        "auto_grant_repo_developers": bool(
            raw.get("auto_grant_repo_developers", settings.auto_grant_repo_developers)
        ),
        "repo_core_min_contributions": max(
            1,
            min(500, int(raw.get("repo_core_min_contributions", settings.repo_core_min_contributions))),
        ),
    }


async def update_repo_access_policy(
    db: AsyncSession,
    settings: Settings,
    *,
    actor: str,
    auto_grant_repo_developers: bool | None = None,
    repo_core_min_contributions: int | None = None,
) -> dict[str, Any]:
    """Persist repository auto-grant policy override and record an RBAC audit log entry."""
    current = await get_repo_access_policy(db, settings)
    if auto_grant_repo_developers is not None:
        current["auto_grant_repo_developers"] = bool(auto_grant_repo_developers)
    if repo_core_min_contributions is not None:
        current["repo_core_min_contributions"] = max(1, min(500, int(repo_core_min_contributions)))

    row = await db.get(CatalogOverride, ("rbac_policy", "repo_auto_grant"))
    if row is None:
        db.add(CatalogOverride(section="rbac_policy", key="repo_auto_grant", value=current, updated_by=actor))
    else:
        row.value = current
        row.updated_by = actor
    await record_audit(
        db,
        actor=actor,
        actor_tier="owner",
        category="rbac",
        action="update_repo_policy",
        target=settings.repo,
        detail=current,
    )
    await db.commit()
    return current


def _candidate_tier_and_note(
    cand: GitHubCandidate,
    *,
    repo: str,
    core_min_contributions: int,
) -> tuple[str | None, str]:
    suggested = suggest_tier_for_repo_member(
        is_collaborator=cand.is_collaborator,
        repo_role=cand.repo_role,
        is_contributor=cand.is_contributor,
        is_pr_author=cand.is_pr_author,
        contributions=cand.contributions,
        core_min_contributions=core_min_contributions,
    )
    if cand.is_collaborator and cand.repo_role:
        detail = f"collaborator:{cand.repo_role}"
    elif cand.is_collaborator:
        detail = "collaborator"
    elif cand.is_contributor:
        detail = f"contributor · {int(cand.contributions or 0)} commits"
    else:
        detail = "PR 作者"
    return suggested, f"来自 {repo} ({detail})"[:200]


async def auto_grant_repo_developer_if_eligible(
    db: AsyncSession,
    settings: Settings,
    gh: GitHubService,
    login: str,
    *,
    user_token: str = "",
) -> tuple[bool, str]:
    """Automatically onboard verified `settings.repo` developers into `AccessRoster` with mapped LV."""
    ok, reason_or_tier = await resolve_user_access(db, settings, login)
    if ok or reason_or_tier != "not_in_allowlist":
        return ok, reason_or_tier

    policy = await get_repo_access_policy(db, settings)
    if not policy["auto_grant_repo_developers"]:
        return False, "not_in_allowlist"

    norm = str(login or "").strip().lower()
    gh_id = await _identity_for_login(db, norm)
    cand = await db.get(GitHubCandidate, norm)

    # A candidate row is a snapshot: refresh it once it is too old to trust, not
    # only when it is missing. Otherwise a demoted collaborator keeps auto-granting
    # at the tier their stale `repo_role` earned them. The table-wide sync age is
    # still the rate limit, so one login cannot hammer the GitHub API.
    cand_needs_refresh = cand is None or _is_stale(cand.synced_at, CANDIDATE_REFRESH_SECONDS)
    if cand_needs_refresh and settings.enable_network_sync:
        latest_synced = (await db.execute(select(func.max(GitHubCandidate.synced_at)))).scalar_one_or_none()
        if latest_synced is None or _is_stale(latest_synced, CANDIDATE_REFRESH_SECONDS):
            await gh.sync_repo_candidates(db, user_token=user_token)
            cand = await db.get(GitHubCandidate, norm)

    if settings.github_api_token.strip() and settings.enable_network_sync:
        live_role = await gh.lookup_collaborator_role(norm)
        # `None` = unknown (outage); leave the snapshot alone. Anything else is the
        # authoritative current answer, *including* "" (not a collaborator), so a
        # removed or demoted collaborator loses the old role here instead of keeping
        # it behind a "only ever raise" comparison.
        if live_role is not None:
            now = utcnow()
            if cand is None:
                if live_role:
                    cand = GitHubCandidate(
                        login=norm,
                        github_id=gh_id,
                        is_collaborator=True,
                        repo_role=live_role,
                        synced_at=now,
                    )
                    db.add(cand)
                    await db.commit()
            else:
                cand.is_collaborator = bool(live_role)
                cand.repo_role = live_role
                cand.synced_at = now
                await db.commit()

    if cand is None:
        return False, "not_in_allowlist"

    cand_gh_id = int(cand.github_id) if cand.github_id is not None else None
    if gh_id is not None and cand_gh_id is not None and cand_gh_id != int(gh_id):
        # The login was recycled: this candidate row describes a different GitHub
        # account. Auto-granting off it would hand out someone else's tier.
        logger.warning(
            "auto_grant_identity_mismatch login=%s resolved_gh_id=%s candidate_gh_id=%s",
            norm,
            gh_id,
            cand_gh_id,
        )
        return False, "not_in_allowlist"

    suggested, note = _candidate_tier_and_note(
        cand,
        repo=settings.repo,
        core_min_contributions=policy["repo_core_min_contributions"],
    )
    if not suggested:
        return False, "not_in_allowlist"

    db.add(
        AccessRoster(
            login=norm,
            github_id=gh_id if gh_id is not None else cand.github_id,
            tier=suggested,
            note=note,
            added_by="github_auto",
        )
    )
    try:
        await db.flush()
    except IntegrityError:
        # Concurrent first-login auto-grant: another request inserted the roster row first.
        await db.rollback()
        ok_race, tier_race = await resolve_user_access(db, settings, norm)
        if ok_race:
            return True, tier_race
        return False, "not_in_allowlist"
    await record_audit(
        db,
        actor="github_auto",
        actor_tier="",
        category="rbac",
        action="auto_grant_repo_member",
        target=norm,
        detail={
            "tier": suggested,
            "repo": settings.repo,
            "repo_role": cand.repo_role,
            "contributions": cand.contributions,
            "is_collaborator": cand.is_collaborator,
            "is_contributor": cand.is_contributor,
            "is_pr_author": cand.is_pr_author,
        },
    )
    await db.commit()
    return True, suggested


async def import_candidates_recommended(
    db: AsyncSession,
    settings: Settings,
    *,
    actor: str,
) -> dict[str, Any]:
    """Batch-import all eligible unapproved repo candidates into `AccessRoster` at recommended LV."""
    policy = await get_repo_access_policy(db, settings)
    roster_rows = (await db.execute(select(AccessRoster))).scalars().all()
    blocked_rows = (await db.execute(select(BlockedUser))).scalars().all()
    users = (await db.execute(select(User))).scalars().all()
    users_by_login = {u.login: u for u in users}
    users_by_ghid = {int(u.github_id): u for u in users if u.github_id is not None}
    # Dedupe by identity as well as by login. A member who renamed keeps their
    # `github_id` while the candidate list still carries the new login, so a
    # login-only check would insert a *second* roster row for the same account --
    # which later makes every github_id lookup ambiguous.
    existing_logins = {r.login for r in roster_rows}
    blocked_logins = {b.login for b in blocked_rows}
    for r in roster_rows:
        if r.github_id is not None:
            u = users_by_ghid.get(int(r.github_id))
            if u is not None and u.login:
                existing_logins.add(u.login)
    for b in blocked_rows:
        if b.github_id is not None:
            u = users_by_ghid.get(int(b.github_id))
            if u is not None and u.login:
                blocked_logins.add(u.login)
    excluded = existing_logins | blocked_logins | settings.normalized_owners
    known_gh_ids = {int(r.github_id) for r in roster_rows if r.github_id is not None} | {
        int(b.github_id) for b in blocked_rows if b.github_id is not None
    }

    cands = (await db.execute(select(GitHubCandidate))).scalars().all()
    by_tier: dict[str, int] = {"contributor": 0, "core": 0, "maintainer": 0}
    imported_logins: list[str] = []
    for c in cands:
        c_gh_id = int(c.github_id) if c.github_id is not None else None
        if c_gh_id is None:
            cu = users_by_login.get(c.login)
            if cu is not None and cu.github_id is not None:
                c_gh_id = int(cu.github_id)
        if c.login in excluded:
            continue
        if c_gh_id is not None and c_gh_id in known_gh_ids:
            # Same GitHub account already has a roster/block row under another login.
            continue
        suggested, note = _candidate_tier_and_note(
            c,
            repo=settings.repo,
            core_min_contributions=policy["repo_core_min_contributions"],
        )
        if not suggested:
            continue
        db.add(
            AccessRoster(
                login=c.login,
                github_id=c_gh_id if c_gh_id is not None else c.github_id,
                tier=suggested,
                note=note,
                added_by=actor,
            )
        )
        by_tier[suggested] = by_tier.get(suggested, 0) + 1
        imported_logins.append(c.login)
        if c_gh_id is not None:
            known_gh_ids.add(c_gh_id)

    if imported_logins:
        await record_audit(
            db,
            actor=actor,
            actor_tier="owner",
            category="rbac",
            action="import_repo_candidates",
            target=settings.repo,
            detail={"imported": len(imported_logins), "by_tier": by_tier, "logins": imported_logins[:20]},
        )
    await db.commit()
    return {"ok": True, "imported": len(imported_logins), "by_tier": by_tier}
