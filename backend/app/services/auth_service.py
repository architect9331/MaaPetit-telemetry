"""Authentication, RBAC allowlist, MCP PAT tokens, access requests, and unified audit logs."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
import logging
import secrets
import time
from typing import Any

from fastapi import Depends, HTTPException, Request, status
from sqlalchemy import and_, desc, func, or_, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import Settings, get_settings
from app.core.rbac import (
    ASSIGNABLE_TIERS,
    TIERS,
    permissions_for_tier,
    suggest_tier_for_repo_member,
    tier_meta,
    tier_rank,
)
from app.core.security import (
    PURPOSE_DOWNLOAD,
    PURPOSE_SESSION,
    sha256_hex,
    sign_token,
    verify_token,
)
from app.db.base import utcnow
from app.db.models import (
    AccessRequest,
    AccessRoster,
    AuditLog,
    BlockedUser,
    CatalogOverride,
    GitHubCandidate,
    McpToken,
    User,
)
from app.db.session import get_db
from app.mcp.tools import expand_effective_scopes, normalize_requested_scopes
from app.services.github_service import GitHubService

logger = logging.getLogger(__name__)

SESSION_COOKIE = "mp_telemetry_session"
STATE_COOKIE = "mp_telemetry_oauth_state"
SESSION_TTL_SECONDS = 7 * 86400
MAX_ACTIVE_TOKENS_PER_USER = 5
DOWNLOAD_SIG_TTL_SECONDS = 600
# How long a `github_candidates` snapshot stays trustworthy for auto-grant decisions.
CANDIDATE_REFRESH_SECONDS = 900
DEFAULT_MCP_POLICY: dict[str, Any] = {
    "global_write_enabled": True,
    "max_active_tokens_per_user": MAX_ACTIVE_TOKENS_PER_USER,
    "max_token_ttl_days": 0,
}


async def record_audit(
    db: AsyncSession,
    *,
    actor: str,
    actor_tier: str = "",
    category: str,
    action: str,
    target: str = "",
    detail: dict[str, Any] | None = None,
    commit: bool = False,
) -> AuditLog:
    row = AuditLog(
        ts=utcnow(),
        actor=str(actor or "system"),
        actor_tier=str(actor_tier or ""),
        category=category,
        action=action,
        target=str(target or "")[:255],
        detail=detail or {},
    )
    db.add(row)
    if commit:
        await db.commit()
    return row


async def _one_or_first(db: AsyncSession, stmt: Any) -> Any | None:
    """Return the first row of `stmt`, never raising when the query matches several.

    Identity lookups must degrade to "use the first match" instead of a
    `MultipleResultsFound` 500: a pre-existing duplicate row in an RBAC ledger
    must not lock every authenticated request out of the platform.
    """
    return (await db.execute(stmt)).scalars().first()


async def _identity_for_login(db: AsyncSession, login: str, github_id: int | None = None) -> int | None:
    """Resolve the immutable GitHub numeric id for a login (or pass through an explicit id)."""
    if github_id is not None:
        return int(github_id)
    norm = str(login or "").strip().lower()
    if not norm:
        return None
    row = await _one_or_first(db, select(User.github_id).where(User.login == norm))
    return int(row) if row is not None else None


async def _identity_for_roster_mutation(
    db: AsyncSession,
    login: str,
    github_id: int | None = None,
) -> int | None:
    """Resolve the immutable identity targeted by a roster operation.

    A renamed member keeps their old login as the AccessRoster/BlockedUser primary
    key while their User row carries the new login. Admin UIs still address the row
    by that old key, so when the User lookup misses, fall back to the github_id
    pinned on the existing ledger row.
    """
    if github_id is not None:
        return int(github_id)
    norm = str(login or "").strip().lower()
    gh_id = await _identity_for_login(db, norm, None)
    if gh_id is not None:
        return gh_id
    if not norm:
        return None
    for model in (AccessRoster, BlockedUser):
        row = await db.get(model, norm)
        if row is not None and getattr(row, "github_id", None) is not None:
            return int(row.github_id)
    return None


async def _find_identity_row(
    db: AsyncSession,
    model: type[Any],
    login: str,
    github_id: int | None,
) -> Any | None:
    """Look up an RBAC ledger row by immutable github_id, falling back to login.

    The login fallback only applies to legacy rows whose `github_id` is still NULL;
    a row that is already bound to a *different* github_id is never matched, so
    re-registering a renamed member's old login cannot inherit their row.
    """
    norm = str(login or "").strip().lower()
    if github_id is not None:
        row = await _one_or_first(
            db,
            select(model).where(model.github_id == int(github_id)),
        )
        if row is not None:
            return row
        row = await db.get(model, norm)
        if row is None:
            return None
        stored = getattr(row, "github_id", None)
        if stored is not None and int(stored) != int(github_id):
            return None
        return row
    # Identity unknown (no GitHub session/token id available): only a legacy row that
    # was never bound to an identity may be matched by login. A row pinned to a real
    # github_id is off-limits, otherwise squatting a renamed member's login would
    # inherit their tier/block.
    row = await db.get(model, norm)
    if row is None:
        return None
    if getattr(row, "github_id", None) is not None:
        return None
    return row


def _identity_owned_by(row: Any, login: str, github_id: int | None) -> bool:
    """True when `row` (token/request/roster entry) belongs to this identity.

    A row pinned to a github_id is only owned by that same github_id: whoever
    lacks the numeric id (an unauthenticated/named-only caller) cannot claim it
    by presenting the login string. That closes two holes at once -- a recycled
    login cannot inherit another account's tokens, and a caller without an
    identity cannot operate a bound account's tokens at all.
    """
    norm = str(login or "").strip().lower()
    row_gh_id = getattr(row, "github_id", None)
    if row_gh_id is not None:
        # Row is bound to a real GitHub identity: only that exact identity owns it.
        # A caller without a numeric id never does, even with the matching login.
        return github_id is not None and int(row_gh_id) == int(github_id)
    # Unbound (legacy) row: the login string is the only link available, and
    # `sync_identity_columns` pins the identity once the caller proves one.
    return str(getattr(row, "login", "") or "").strip().lower() == norm


def _token_owner_filter(login: str, github_id: int | None) -> Any:
    """SQL filter selecting every token owned by an identity (legacy rows included).

    Mirrors `_identity_owned_by`: a token bound to a github_id is only reachable
    with that same github_id. Without an id, only unbound (legacy) rows match.
    """
    norm = str(login or "").strip().lower()
    if github_id is None:
        return and_(McpToken.github_id.is_(None), McpToken.login == norm)
    return or_(
        McpToken.github_id == int(github_id),
        and_(McpToken.github_id.is_(None), McpToken.login == norm),
    )


async def sync_identity_columns(db: AsyncSession, login: str, github_id: int | None) -> None:
    """Bind immutable github_id onto legacy (NULL) ledger rows for this login.

    Called right after a successful GitHub identity check so the identity gets
    pinned before any later rename can happen. Flushed, not committed.

    A ledger table may hold only one row per github_id, so a legacy login-only
    row is left untouched when that identity already owns another row there --
    pinning it would collide with the partial unique index and abort the login.
    """
    if github_id is None:
        return
    norm = str(login or "").strip().lower()
    if not norm:
        return
    for model in (AccessRoster, BlockedUser, McpToken, AccessRequest):
        rows = (
            await db.execute(
                select(model).where(model.login == norm, model.github_id.is_(None))
            )
        ).scalars().all()
        if not rows:
            continue
        if model in (AccessRoster, BlockedUser):
            # These two ledgers hold one row per github_id (partial unique index), so
            # pinning a legacy login-only row would collide when the identity already
            # owns another row there. Leave the stale row alone instead of aborting
            # the whole login.
            occupied = (
                (await db.execute(select(model.github_id).where(model.github_id == int(github_id))))
                .scalars()
                .all()
            )
            if occupied:
                continue
        for row in rows:
            row.github_id = int(github_id)


async def resolve_user_access(
    db: AsyncSession,
    settings: Settings,
    login: str,
    *,
    github_id: int | None = None,
) -> tuple[bool, str]:
    norm = str(login or "").strip().lower()
    if not norm:
        return False, "unauthenticated"
    if norm in settings.normalized_owners:
        return True, "owner"
    gh_id = await _identity_for_login(db, norm, github_id)
    blocked = await _find_identity_row(db, BlockedUser, norm, gh_id)
    if blocked is not None:
        return False, "blocked"
    roster = await _find_identity_row(db, AccessRoster, norm, gh_id)
    if roster is not None and roster.tier in ASSIGNABLE_TIERS:
        return True, roster.tier
    return False, "not_in_allowlist"


class GitHubIdentityConflictError(HTTPException):
    """Raised when a login resolves to a user row owned by a different GitHub account.

    Subclasses `HTTPException` so an uncaught conflict surfaces as a 403 from the
    OAuth callback instead of a 500.
    """

    def __init__(self, detail: str) -> None:
        super().__init__(status_code=status.HTTP_403_FORBIDDEN, detail=detail)


async def upsert_github_user(db: AsyncSession, profile: dict[str, Any]) -> User:
    login = str(profile.get("login") or "").strip().lower()
    gh_id = profile.get("github_id")
    now = utcnow()

    user: User | None = None
    if gh_id is not None:
        user = await _one_or_first(db, select(User).where(User.github_id == int(gh_id)))
    if user is None:
        user = await _one_or_first(db, select(User).where(User.login == login))

    if user is None:
        user = User(
            github_id=int(gh_id) if gh_id is not None else None,
            login=login,
            display_name=str(profile.get("name") or login)[:160],
            avatar_url=str(profile.get("avatar_url") or "")[:512],
            profile_url=str(profile.get("profile_url") or f"https://github.com/{login}")[:512],
            email=str(profile.get("email") or "")[:255],
            last_login_at=now,
        )
        db.add(user)
    else:
        # A login match must never re-bind an account that belongs to a different,
        # immutable GitHub identity: that is exactly how a renamed high-privilege
        # member's login gets squatted by another account.
        if gh_id is not None:
            existing_gh_id = int(user.github_id) if user.github_id is not None else None
            if existing_gh_id is not None and existing_gh_id != int(gh_id):
                await record_audit(
                    db,
                    actor=login,
                    actor_tier="",
                    category="rbac",
                    action="github_identity_conflict",
                    target=login,
                    detail={
                        "session_github_id": int(gh_id),
                        "stored_github_id": existing_gh_id,
                        "stored_login": user.login,
                    },
                    commit=True,
                )
                raise GitHubIdentityConflictError(
                    f"login '{login}' is already bound to github_id {existing_gh_id}"
                )
            user.github_id = int(gh_id)
        if gh_id is not None and user.login != login:
            conflict = await _one_or_first(
                db,
                select(User).where(User.login == login, User.id != user.id),
            )
            if conflict is not None:
                await record_audit(
                    db,
                    actor=login,
                    actor_tier="",
                    category="rbac",
                    action="github_login_conflict",
                    target=login,
                    detail={
                        "session_github_id": int(gh_id),
                        "conflicting_user_id": int(conflict.id) if conflict.id is not None else 0,
                        "conflicting_github_id": int(conflict.github_id) if conflict.github_id is not None else None,
                    },
                    commit=True,
                )
                raise GitHubIdentityConflictError(
                    f"login '{login}' is already used by another user account"
                )
        user.login = login
        user.display_name = str(profile.get("name") or user.display_name or login)[:160]
        user.avatar_url = str(profile.get("avatar_url") or user.avatar_url or "")[:512]
        user.profile_url = str(profile.get("profile_url") or user.profile_url or "")[:512]
        user.email = str(profile.get("email") or user.email or "")[:255]
        user.last_login_at = now
    # Pin the immutable identity onto any legacy login-only ledger rows so a later
    # rename cannot orphan them, then let them follow the rename.
    await db.flush()
    if gh_id is not None:
        await sync_identity_columns(db, login, int(gh_id))
        await _rename_identity_rows(db, int(gh_id), login)
    await db.commit()
    await db.refresh(user)
    return user


async def _rename_identity_rows(db: AsyncSession, github_id: int, login: str) -> None:
    """Keep the denormalized login column on pinned ledger rows in sync after a rename.

    `AccessRoster`/`BlockedUser` use login as their primary key, so those rows are
    addressed by `github_id` alone and are left untouched here -- re-keying a PK
    would risk orphaning audit references for no functional gain.
    """
    for model in (McpToken, AccessRequest):
        rows = (
            await db.execute(select(model).where(model.github_id == int(github_id)))
        ).scalars().all()
        for row in rows:
            if getattr(row, "login", None) != login:
                row.login = login


def issue_session_token(settings: Settings, user_info: dict[str, Any], tier: str) -> str:
    now = int(time.time())
    payload = {
        "login": str(user_info["login"]).lower(),
        "name": str(user_info.get("name") or user_info["login"]),
        "avatar_url": str(user_info.get("avatar_url") or ""),
        "tier": tier,
        "iat": now,
        "exp": now + SESSION_TTL_SECONDS,
    }
    gh_id = user_info.get("github_id")
    if gh_id is not None:
        try:
            payload["ghid"] = int(gh_id)
        except (TypeError, ValueError):
            pass
    return sign_token(settings.session_secret, payload, purpose=PURPOSE_SESSION)


async def build_user_context(
    db: AsyncSession,
    settings: Settings,
    *,
    login: str,
    name: str = "",
    avatar_url: str = "",
    token_scopes: list[str] | None = None,
    token_id: str = "",
    allowed_datasets: list[str] | None = None,
    github_id: int | None = None,
) -> dict[str, Any] | None:
    ok, live_tier = await resolve_user_access(db, settings, login, github_id=github_id)
    if not ok:
        return None
    norm = str(login).strip().lower()
    gh_id = await _identity_for_login(db, norm, github_id)
    user_row = await _one_or_first(db, select(User).where(User.login == norm))
    meta = tier_meta(live_tier)
    resolved_avatar = avatar_url or (user_row.avatar_url if user_row else "")
    resolved_name = name or (user_row.display_name if user_row else "") or norm
    return {
        "login": norm,
        "github_id": gh_id,
        "name": resolved_name,
        "avatar_url": resolved_avatar,
        "role": live_tier,
        "tier": live_tier,
        "tier_rank": meta["rank"],
        "tier_code": meta["code"],
        "tier_label": meta["label"],
        "is_admin": live_tier == "owner",
        "permissions": permissions_for_tier(live_tier),
        "token_scopes": token_scopes or ["read", "annotate", "ui"],
        "token_id": token_id,
        "allowed_datasets": [str(x).strip() for x in (allowed_datasets or []) if str(x).strip()],
    }


def _revocation_filter(login: str, github_id: int | None) -> Any:
    """SQL filter for *revoking* every token of an identity.

    Deliberately broader than `_token_owner_filter`: an administrative takedown
    must fail closed. When the target's github_id is known, both the id and the
    login are revoked (the login covers rows written before the id was pinned);
    when it is not known, the login alone is all we can go on.
    """
    norm = str(login or "").strip().lower()
    if github_id is None:
        return McpToken.login == norm
    return or_(McpToken.github_id == int(github_id), McpToken.login == norm)


async def _revoke_tokens_for_identity(
    db: AsyncSession,
    *,
    login: str,
    github_id: int | None,
) -> int:
    """Revoke every live MCP token belonging to an identity. Flushes, does not commit."""
    rows = (
        await db.execute(
            select(McpToken).where(
                _revocation_filter(login, github_id),
                McpToken.revoked_at.is_(None),
            )
        )
    ).scalars().all()
    now = utcnow()
    for r in rows:
        r.revoked_at = now
    return len(rows)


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
    gh_id = await _identity_for_roster_mutation(db, norm, github_id)
    existing = await _find_identity_row(db, AccessRoster, norm, gh_id)
    prev_tier = existing.tier if existing else ""
    tier_downgraded = False
    if existing is None and action in ("set_tier", "block"):
        # The login key is occupied by a row pinned to a different GitHub identity;
        # writing here would hijack that member's ledger entry.
        keyed = await db.get(AccessRoster, norm) if action == "set_tier" else await db.get(BlockedUser, norm)
        if keyed is not None and getattr(keyed, "github_id", None) is not None:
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
        if await _find_identity_row(db, BlockedUser, norm, gh_id) is None:
            db.add(
                BlockedUser(
                    login=norm,
                    github_id=gh_id,
                    reason=clean_note,
                    blocked_by=actor,
                )
            )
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


def _as_utc(dt: datetime) -> datetime:
    return dt.replace(tzinfo=timezone.utc) if dt.tzinfo is None else dt.astimezone(timezone.utc)


def _is_stale(ts: datetime | None, ttl_seconds: int) -> bool:
    """True when `ts` is missing or older than `ttl_seconds`."""
    if ts is None:
        return True
    return (_as_utc(utcnow()) - _as_utc(ts)).total_seconds() > ttl_seconds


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
    # Dedupe by identity as well as by login. A member who renamed keeps their
    # `github_id` while the candidate list still carries the new login, so a
    # login-only check would insert a *second* roster row for the same account --
    # which later makes every github_id lookup ambiguous.
    existing_logins = {r.login for r in roster_rows}
    blocked_logins = {b.login for b in blocked_rows}
    excluded = existing_logins | blocked_logins | settings.normalized_owners
    known_gh_ids = {int(r.github_id) for r in roster_rows if r.github_id is not None} | {
        int(b.github_id) for b in blocked_rows if b.github_id is not None
    }

    cands = (await db.execute(select(GitHubCandidate))).scalars().all()
    by_tier: dict[str, int] = {"contributor": 0, "core": 0, "maintainer": 0}
    imported_logins: list[str] = []
    for c in cands:
        if c.login in excluded:
            continue
        if c.github_id is not None and int(c.github_id) in known_gh_ids:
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
                github_id=c.github_id,
                tier=suggested,
                note=note,
                added_by=actor,
            )
        )
        by_tier[suggested] = by_tier.get(suggested, 0) + 1
        imported_logins.append(c.login)
        if c.github_id is not None:
            known_gh_ids.add(int(c.github_id))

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

    def _active_token_count(login: str, gh_id: int | None) -> int:
        if gh_id is not None:
            by_gh = tok_gh_counts.get(gh_id, 0)
            if by_gh:
                return by_gh
        return tok_login_counts.get(login, 0)

    members = []
    for r in sorted(roster_rows, key=lambda x: (-tier_rank(x.tier), x.login)):
        meta = tier_meta(r.tier)
        r_gh_id = int(r.github_id) if r.github_id is not None else None
        u = users_by_ghid.get(r_gh_id) if r_gh_id is not None else None
        if u is None:
            u = users_by_login.get(r.login)
        members.append({
            "login": r.login,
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
            "active_token_count": _active_token_count(r.login, r_gh_id),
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

async def get_mcp_policy(db: AsyncSession) -> dict[str, Any]:
    row = await db.get(CatalogOverride, ("mcp_policy", "settings"))
    raw = row.value if (row is not None and isinstance(row.value, dict)) else {}
    return {
        "global_write_enabled": bool(raw.get("global_write_enabled", DEFAULT_MCP_POLICY["global_write_enabled"])),
        "max_active_tokens_per_user": max(1, min(20, int(raw.get("max_active_tokens_per_user", DEFAULT_MCP_POLICY["max_active_tokens_per_user"])))),
        "max_token_ttl_days": max(0, min(3650, int(raw.get("max_token_ttl_days", DEFAULT_MCP_POLICY["max_token_ttl_days"])))),
    }


async def update_mcp_policy(
    db: AsyncSession,
    *,
    actor: str,
    global_write_enabled: bool | None = None,
    max_active_tokens_per_user: int | None = None,
    max_token_ttl_days: int | None = None,
) -> dict[str, Any]:
    current = await get_mcp_policy(db)
    if global_write_enabled is not None:
        current["global_write_enabled"] = bool(global_write_enabled)
    if max_active_tokens_per_user is not None:
        current["max_active_tokens_per_user"] = max(1, min(20, int(max_active_tokens_per_user)))
    if max_token_ttl_days is not None:
        current["max_token_ttl_days"] = max(0, min(3650, int(max_token_ttl_days)))

    row = await db.get(CatalogOverride, ("mcp_policy", "settings"))
    if row is None:
        db.add(CatalogOverride(section="mcp_policy", key="settings", value=current, updated_by=actor))
    else:
        row.value = current
        row.updated_by = actor
    await record_audit(
        db,
        actor=actor,
        actor_tier="owner",
        category="mcp",
        action="update_policy",
        target="global",
        detail=current,
    )
    await db.commit()
    return current


def _token_status(t: McpToken, now=None) -> str:
    if t.revoked_at is not None:
        return "revoked"
    cur = now or utcnow()
    if t.expires_at is not None:
        exp = t.expires_at.replace(tzinfo=cur.tzinfo) if t.expires_at.tzinfo is None else t.expires_at
        if exp <= cur:
            return "expired"
    if t.is_disabled:
        return "disabled"
    return "active"


def _token_dict(t: McpToken, *, raw_secret: str | None = None, now=None) -> dict[str, Any]:
    d: dict[str, Any] = {
        "id": t.id,
        "prefix": t.prefix,
        "login": t.login,
        "label": t.label,
        "scopes": list(t.scopes or ["telemetry:read"]),
        "allowed_datasets": list(t.allowed_datasets or []),
        "is_disabled": bool(t.is_disabled),
        "disabled_by_admin": bool(getattr(t, "disabled_by_admin", False)),
        "admin_locked": bool(getattr(t, "admin_locked", False)),
        "call_count": int(t.call_count or 0),
        "last_tool": str(t.last_tool or ""),
        "created_at": int(_as_utc(t.created_at).timestamp()),
        "last_used_at": int(_as_utc(t.last_used_at).timestamp()) if t.last_used_at else 0,
        "expires_at": int(_as_utc(t.expires_at).timestamp()) if t.expires_at else 0,
        "revoked_at": int(_as_utc(t.revoked_at).timestamp()) if t.revoked_at else 0,
        "status": _token_status(t, now=now),
    }
    if raw_secret is not None:
        d["token"] = raw_secret
    return d


def _clean_allowed_datasets(raw: list[str] | None) -> list[str]:
    out: list[str] = []
    seen: set[str] = set()
    for item in raw or []:
        ds = str(item or "").strip()
        if ds and ds not in seen:
            seen.add(ds)
            out.append(ds)
    return out


async def create_mcp_token(
    db: AsyncSession,
    *,
    login: str,
    tier: str,
    label: str = "",
    allow_annotate: bool = False,
    scopes: list[str] | None = None,
    expires_in_days: int | None = None,
    allowed_datasets: list[str] | None = None,
) -> tuple[bool, str, dict[str, Any]]:
    norm = str(login or "").strip().lower()
    if not norm:
        return False, "invalid_login", {}
    gh_id = await _identity_for_login(db, norm)

    policy = await get_mcp_policy(db)
    now = utcnow()
    existing = (
        await db.execute(
            select(McpToken).where(
                _token_owner_filter(norm, gh_id),
                McpToken.revoked_at.is_(None),
            )
        )
    ).scalars().all()
    active = [t for t in existing if _token_status(t, now=now) != "expired"]
    max_tokens = int(policy["max_active_tokens_per_user"])
    if len(active) >= max_tokens:
        return False, f"max_{max_tokens}_active_tokens_reached", {}

    norm_scopes = normalize_requested_scopes(
        scopes,
        rank=tier_rank(tier),
        allow_annotate=allow_annotate,
    )
    if not norm_scopes:
        return False, "no_valid_scopes_for_tier", {}

    max_ttl = int(policy["max_token_ttl_days"])
    eff_days: int | None = None
    if expires_in_days is not None and int(expires_in_days) > 0:
        eff_days = max(1, min(3650, int(expires_in_days)))
    if max_ttl > 0:
        if eff_days is None:
            eff_days = max_ttl
        else:
            eff_days = min(eff_days, max_ttl)
    exp_dt = (now + timedelta(days=eff_days)) if eff_days is not None else None
    clean_datasets = _clean_allowed_datasets(allowed_datasets)

    raw_secret = f"mpt_{secrets.token_hex(24)}"
    h = sha256_hex(raw_secret)
    tid = h[:12]
    prefix = f"{raw_secret[:10]}…{raw_secret[-4:]}"
    clean_label = str(label or "").strip()[:60] or "Coding Agent"

    rec = McpToken(
        id=tid,
        token_hash=h,
        prefix=prefix,
        login=norm,
        github_id=gh_id,
        label=clean_label,
        scopes=norm_scopes,
        allowed_datasets=clean_datasets,
        is_disabled=False,
        call_count=0,
        last_tool="",
        created_at=now,
        expires_at=exp_dt,
    )
    db.add(rec)
    await record_audit(
        db,
        actor=norm,
        actor_tier=tier,
        category="mcp",
        action="create_token",
        target=tid,
        detail={
            "label": clean_label,
            "scopes": norm_scopes,
            "allowed_datasets": clean_datasets,
            "expires_in_days": eff_days,
        },
    )
    await db.commit()
    return True, "ok", _token_dict(rec, raw_secret=raw_secret, now=now)


async def update_mcp_token(
    db: AsyncSession,
    settings: Settings,
    *,
    token_id: str,
    actor: str,
    is_owner: bool,
    label: str | None = None,
    scopes: list[str] | None = None,
    allowed_datasets: list[str] | None = None,
    is_disabled: bool | None = None,
) -> tuple[bool, str, dict[str, Any]]:
    rec = await db.get(McpToken, str(token_id or "").strip())
    if rec is None:
        return False, "token_not_found", {}
    actor_gh_id = await _identity_for_login(db, actor)
    if not is_owner and not _identity_owned_by(rec, actor, actor_gh_id):
        return False, "forbidden", {}
    if rec.revoked_at is not None:
        return False, "already_revoked", {}

    # A token owner must not be able to undo an administrator's lock: re-enabling a
    # token an Owner disabled, or widening scopes/datasets back up past what the
    # Owner left them at.
    if not is_owner and is_disabled is False and rec.disabled_by_admin:
        return False, "disabled_by_admin", {}

    changes: dict[str, Any] = {}
    if label is not None:
        clean_label = str(label).strip()[:60] or "Coding Agent"
        if clean_label != rec.label:
            rec.label = clean_label
            changes["label"] = clean_label

    if scopes is not None:
        ok_owner, owner_tier = await resolve_user_access(db, settings, rec.login)
        owner_rank = tier_rank(owner_tier) if ok_owner else 0
        norm_scopes = normalize_requested_scopes(scopes, rank=owner_rank)
        if not norm_scopes:
            return False, "no_valid_scopes_for_tier", {}
        if not is_owner and rec.admin_locked:
            # Compare canonical effective scopes: legacy migrated tokens store
            # ["read"], which must expand to the same scopes as new canonical ids
            # before checking that the member only narrows.
            stored_eff = expand_effective_scopes(list(rec.scopes or []), owner_rank)
            if not set(norm_scopes) <= stored_eff:
                # Scopes are always re-normalized against the member's live tier, so a
                # demotion cannot keep elevated scopes. An Owner-set ceiling is enforced
                # by `admin_locked`: the member may narrow further but never widen.
                return False, "admin_locked", {}
        rec.scopes = norm_scopes
        changes["scopes"] = norm_scopes

    if allowed_datasets is not None:
        clean_datasets = _clean_allowed_datasets(allowed_datasets)
        if not is_owner and not clean_datasets and (rec.allowed_datasets or []):
            # `[]` means "unrestricted", so clearing a restriction is a widening.
            return False, "dataset_escalation_not_allowed", {}
        # The Owner-set ceiling only restricts when the stored value *is* a
        # restriction. `[]` is "unrestricted" -- the widest possible scope -- so
        # picking datasets on a token that has no dataset restriction narrows it
        # and must not be reported as widening.
        current_datasets = [str(d) for d in (rec.allowed_datasets or [])]
        if not is_owner and rec.admin_locked and current_datasets and not set(clean_datasets) <= set(current_datasets):
            return False, "admin_locked", {}
        rec.allowed_datasets = clean_datasets
        changes["allowed_datasets"] = clean_datasets

    if is_disabled is not None:
        rec.is_disabled = bool(is_disabled)
        changes["is_disabled"] = rec.is_disabled
        if is_owner:
            rec.disabled_by_admin = bool(is_disabled)
            changes["disabled_by_admin"] = rec.disabled_by_admin

    if is_owner and changes and ("scopes" in changes or "allowed_datasets" in changes):
        rec.admin_locked = True
        changes["admin_locked"] = True

    await record_audit(
        db,
        actor=actor,
        actor_tier="owner" if is_owner else "",
        category="mcp",
        action="update_token",
        target=rec.id,
        detail={"owner_login": rec.login, **changes},
    )
    await db.commit()
    await db.refresh(rec)
    return True, "ok", _token_dict(rec)


async def rotate_mcp_token(
    db: AsyncSession,
    settings: Settings,
    *,
    token_id: str,
    actor: str,
    is_owner: bool,
) -> tuple[bool, str, dict[str, Any]]:
    old_rec = await db.get(McpToken, str(token_id or "").strip())
    if old_rec is None:
        return False, "token_not_found", {}
    actor_gh_id = await _identity_for_login(db, actor)
    if not is_owner and not _identity_owned_by(old_rec, actor, actor_gh_id):
        return False, "forbidden", {}
    if old_rec.revoked_at is not None:
        return False, "already_revoked", {}

    # Rotating must not be a way to launder an admin disable/expiry into a fresh,
    # fully-privileged token. Non-owners may only rotate tokens that are healthy.
    if not is_owner:
        if old_rec.is_disabled or old_rec.disabled_by_admin:
            return False, "token_disabled", {}
        if _token_status(old_rec) == "expired":
            return False, "token_expired", {}

    now = utcnow()
    ok_owner, owner_tier = await resolve_user_access(db, settings, old_rec.login)
    if not ok_owner:
        return False, "access_revoked", {}

    norm_scopes = normalize_requested_scopes(list(old_rec.scopes or []), rank=tier_rank(owner_tier))
    if not norm_scopes:
        return False, "no_valid_scopes_for_tier", {}
    old_rec.revoked_at = now

    raw_secret = f"mpt_{secrets.token_hex(24)}"
    h = sha256_hex(raw_secret)
    tid = h[:12]
    prefix = f"{raw_secret[:10]}…{raw_secret[-4:]}"
    new_rec = McpToken(
        id=tid,
        token_hash=h,
        prefix=prefix,
        login=old_rec.login,
        github_id=old_rec.github_id,
        label=old_rec.label,
        scopes=norm_scopes,
        allowed_datasets=list(old_rec.allowed_datasets or []),
        is_disabled=False,
        disabled_by_admin=False,
        admin_locked=bool(old_rec.admin_locked),
        call_count=0,
        last_tool="",
        created_at=now,
        expires_at=old_rec.expires_at,
    )
    db.add(new_rec)
    await record_audit(
        db,
        actor=actor,
        actor_tier="owner" if is_owner else owner_tier,
        category="mcp",
        action="rotate_token",
        target=tid,
        detail={"replaced_token_id": old_rec.id, "owner_login": old_rec.login},
    )
    await db.commit()
    return True, "ok", _token_dict(new_rec, raw_secret=raw_secret, now=now)


async def revoke_user_mcp_tokens(
    db: AsyncSession,
    *,
    target_login: str,
    actor: str,
) -> tuple[bool, int]:
    norm = str(target_login or "").strip().lstrip("@").lower()
    if not norm:
        return False, 0
    gh_id = await _identity_for_login(db, norm)
    rows = (
        await db.execute(
            select(McpToken).where(
                _revocation_filter(norm, gh_id),
                McpToken.revoked_at.is_(None),
            )
        )
    ).scalars().all()
    now = utcnow()
    for r in rows:
        r.revoked_at = now
    await record_audit(
        db,
        actor=actor,
        actor_tier="owner",
        category="mcp",
        action="revoke_user_tokens",
        target=norm,
        detail={"revoked_count": len(rows)},
    )
    await db.commit()
    return True, len(rows)


async def verify_mcp_bearer_token(
    db: AsyncSession, raw_token: str
) -> tuple[str, list[str], str, list[str], int | None] | None:
    tok = str(raw_token or "").strip()
    if not tok.startswith("mpt_"):
        return None
    h = sha256_hex(tok)
    rec = (
        await db.execute(
            select(McpToken).where(McpToken.token_hash == h, McpToken.revoked_at.is_(None))
        )
    ).scalar_one_or_none()
    if rec is None or rec.is_disabled:
        return None
    now = utcnow()
    if rec.expires_at is not None:
        exp = rec.expires_at.replace(tzinfo=now.tzinfo) if rec.expires_at.tzinfo is None else rec.expires_at
        if exp <= now:
            return None
    rec.last_used_at = now
    await db.commit()

    # Prefer the current login of the bound GitHub identity so a rename neither
    # breaks the token nor lets a recycled login inherit it.
    login = rec.login
    if rec.github_id is not None:
        user_row = await _one_or_first(db, select(User).where(User.github_id == int(rec.github_id)))
        if user_row is not None and user_row.login:
            login = user_row.login
    return (
        login,
        list(rec.scopes or ["telemetry:read"]),
        rec.id,
        list(rec.allowed_datasets or []),
        int(rec.github_id) if rec.github_id is not None else None,
    )


async def list_mcp_tokens(
    db: AsyncSession,
    *,
    login: str = "",
    include_revoked: bool = False,
) -> list[dict[str, Any]]:
    stmt = select(McpToken).order_by(desc(McpToken.created_at))
    if login:
        norm = login.strip().lower()
        gh_id = await _identity_for_login(db, norm)
        stmt = stmt.where(_token_owner_filter(norm, gh_id))
    if not include_revoked:
        stmt = stmt.where(McpToken.revoked_at.is_(None))
    rows = (await db.execute(stmt)).scalars().all()
    now = utcnow()
    return [_token_dict(t, now=now) for t in rows]


async def revoke_mcp_token(
    db: AsyncSession,
    *,
    token_id: str,
    actor: str,
    is_owner: bool,
) -> tuple[bool, str]:
    rec = await db.get(McpToken, str(token_id or "").strip())
    if rec is None:
        return False, "token_not_found"
    actor_gh_id = await _identity_for_login(db, actor)
    if not is_owner and not _identity_owned_by(rec, actor, actor_gh_id):
        return False, "forbidden"
    if rec.revoked_at is not None:
        return False, "already_revoked"
    rec.revoked_at = utcnow()
    await record_audit(
        db,
        actor=actor,
        actor_tier="owner" if is_owner else "",
        category="mcp",
        action="revoke_token",
        target=rec.id,
        detail={"owner_login": rec.login},
    )
    await db.commit()
    return True, "ok"


async def create_access_request(
    db: AsyncSession,
    *,
    login: str,
    current_tier: str,
    requested_tier: str,
    reason: str,
) -> tuple[bool, str, dict[str, Any]]:
    norm = str(login or "").strip().lower()
    req_tier = str(requested_tier or "").strip().lower()
    if req_tier not in ("core", "maintainer"):
        return False, "invalid_requested_tier", {}
    if tier_rank(req_tier) <= tier_rank(current_tier):
        return False, "already_at_or_above_requested_tier", {}
    clean_reason = str(reason or "").strip()[:500]
    if len(clean_reason) < 4:
        return False, "reason_too_short", {}
    gh_id = await _identity_for_login(db, norm)

    pending = (
        await db.execute(
            select(AccessRequest).where(
                AccessRequest.requested_tier == req_tier,
                AccessRequest.status == "pending",
            )
        )
    ).scalars().all()
    existing = next((r for r in pending if _identity_owned_by(r, norm, gh_id)), None)
    if existing is not None:
        return False, "duplicate_pending_request", _req_dict(existing)

    rid = f"req_{secrets.token_hex(6)}"
    row = AccessRequest(
        id=rid,
        login=norm,
        github_id=gh_id,
        current_tier=current_tier,
        requested_tier=req_tier,
        reason=clean_reason,
        status="pending",
    )
    db.add(row)
    await record_audit(
        db,
        actor=norm,
        actor_tier=current_tier,
        category="rbac",
        action="submit_access_request",
        target=rid,
        detail={"requested_tier": req_tier},
    )
    await db.commit()
    return True, "ok", _req_dict(row)


def _req_dict(r: AccessRequest) -> dict[str, Any]:
    return {
        "id": r.id,
        "login": r.login,
        "current_tier": r.current_tier,
        "requested_tier": r.requested_tier,
        "reason": r.reason,
        "status": r.status,
        "reviewed_by": r.reviewed_by,
        "review_note": r.review_note,
        "created_at": int(_as_utc(r.created_at).timestamp()),
        "reviewed_at": int(_as_utc(r.reviewed_at).timestamp()) if r.reviewed_at else 0,
    }


async def list_access_requests(db: AsyncSession, *, login: str = "", status: str = "") -> list[dict[str, Any]]:
    stmt = select(AccessRequest).order_by(desc(AccessRequest.created_at))
    if login:
        stmt = stmt.where(AccessRequest.login == login.strip().lower())
    if status:
        stmt = stmt.where(AccessRequest.status == status.strip().lower())
    rows = (await db.execute(stmt)).scalars().all()
    return [_req_dict(r) for r in rows]


async def review_access_request(
    db: AsyncSession,
    settings: Settings,
    *,
    request_id: str,
    decision: str,
    reviewer: str,
    note: str = "",
) -> tuple[bool, str, dict[str, Any]]:
    row = await db.get(AccessRequest, str(request_id or "").strip())
    if row is None:
        return False, "request_not_found", {}
    if row.status != "pending":
        return False, "already_reviewed", _req_dict(row)
    if decision not in ("approved", "rejected"):
        return False, "invalid_decision", {}

    row.status = decision
    row.reviewed_by = reviewer
    row.review_note = str(note or "").strip()[:300]
    row.reviewed_at = utcnow()
    if decision == "approved":
        # Single transaction: the roster change, the request status and the audit
        # log entry all commit together or roll back together.
        ok, err = await mutate_roster(
            db,
            settings,
            actor=reviewer,
            action="set_tier",
            login=row.login,
            tier=row.requested_tier,
            note=f"Approved request {row.id}: {row.review_note}"[:200],
            github_id=row.github_id,
            commit=False,
        )
        if not ok:
            await db.rollback()
            return False, err, {}
    await record_audit(
        db,
        actor=reviewer,
        actor_tier="owner",
        category="rbac",
        action=f"access_request_{decision}",
        target=row.id,
        detail={"login": row.login, "requested_tier": row.requested_tier, "note": row.review_note},
    )
    try:
        await db.commit()
    except Exception:
        await db.rollback()
        raise
    return True, "ok", _req_dict(row)


def issue_download_sig(
    settings: Settings,
    *,
    kind: str,
    target: str,
    login: str,
    entry: str = "",
    token_id: str = "",
) -> str:
    payload: dict[str, Any] = {
        "k": kind,
        "t": target,
        "u": login,
        "exp": int(time.time()) + DOWNLOAD_SIG_TTL_SECONDS,
    }
    if entry:
        payload["e"] = entry
    if token_id:
        payload["tid"] = token_id
    return sign_token(settings.session_secret, payload, purpose=PURPOSE_DOWNLOAD)


def verify_download_sig(settings: Settings, sig: str) -> dict[str, Any] | None:
    data = verify_token(settings.session_secret, sig, purpose=PURPOSE_DOWNLOAD)
    if not data or not data.get("k") or not data.get("t"):
        return None
    return data


# ------------------------------------------------------------------ #
# FastAPI dependencies
# ------------------------------------------------------------------ #
def _dev_bypass_login(settings: Settings) -> str:
    """Return the configured dev-bypass login, or "" when the bypass must stay off.

    The bypass authenticates without GitHub, so it is only honoured for a
    loopback/public-origin deployment. Exposing it behind a real https domain
    would let anyone impersonate the configured account.
    """
    login = settings.dev_bypass_login.strip().lower()
    if not login:
        return ""
    if not settings.is_local_origin:
        logger.warning(
            "dev_bypass_login is configured but public_origin=%r is not local; bypass disabled.",
            settings.normalized_origin,
        )
        return ""
    return login


async def get_optional_user(
    request: Request,
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> dict[str, Any] | None:
    cookie_tok = request.cookies.get(SESSION_COOKIE, "")
    if cookie_tok:
        payload = verify_token(settings.session_secret, cookie_tok, purpose=PURPOSE_SESSION)
        if payload and payload.get("login"):
            ctx = await build_user_context(
                db,
                settings,
                login=str(payload["login"]),
                name=str(payload.get("name") or ""),
                avatar_url=str(payload.get("avatar_url") or ""),
                github_id=payload.get("ghid"),
            )
            if ctx is not None:
                return ctx

    bypass_login = _dev_bypass_login(settings)
    if bypass_login:
        tier = settings.dev_bypass_tier.strip().lower()
        if tier not in TIERS:
            # Fail closed: an unrecognized tier must never silently become Owner.
            logger.warning(
                "dev_bypass_tier=%r is not a valid tier; disabling dev_bypass_login.",
                settings.dev_bypass_tier,
            )
            return None
        meta = tier_meta(tier)
        return {
            "login": bypass_login,
            "github_id": None,
            "name": bypass_login,
            "avatar_url": "",
            "role": tier,
            "tier": tier,
            "tier_rank": meta["rank"],
            "tier_code": meta["code"],
            "tier_label": meta["label"],
            "is_admin": tier == "owner",
            "permissions": permissions_for_tier(tier),
            "token_scopes": ["read", "annotate", "ui"],
        }
    return None


async def get_current_user(user: dict[str, Any] | None = Depends(get_optional_user)) -> dict[str, Any]:
    if user is None:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="unauthorized")
    return user


def require_tier(min_rank: int):
    async def _dep(user: dict[str, Any] = Depends(get_current_user)) -> dict[str, Any]:
        if int(user["tier_rank"]) < min_rank:
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="forbidden")
        return user

    return _dep


def require_permission(perm: str):
    async def _dep(user: dict[str, Any] = Depends(get_current_user)) -> dict[str, Any]:
        if not user.get("permissions", {}).get(perm):
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=f"missing_permission:{perm}")
        return user

    return _dep


async def get_mcp_user(
    request: Request,
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> dict[str, Any]:
    auth_hdr = request.headers.get("Authorization", "").strip()
    scheme, _, rest = auth_hdr.partition(" ")
    if scheme.lower() != "bearer" or not rest.strip():
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="missing_bearer_token")
    raw_tok = rest.strip()
    verified = await verify_mcp_bearer_token(db, raw_tok)
    if verified is None:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="invalid_or_revoked_mcp_token")
    login, scopes, token_id, allowed_datasets, token_gh_id = verified
    ctx = await build_user_context(
        db,
        settings,
        login=login,
        token_scopes=scopes,
        token_id=token_id,
        allowed_datasets=allowed_datasets,
        github_id=token_gh_id,
    )
    if ctx is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="access_revoked_or_blocked")
    # Re-check the token's scopes against the member's *live* tier on every call:
    # a downgrade must immediately pare back scopes that the new rank cannot hold.
    live_rank = int(ctx["tier_rank"])
    narrowed = normalize_requested_scopes(list(scopes or []), rank=live_rank)
    # Fail closed: if the member's live tier can no longer hold any scope this
    # token was granted, keep the narrowed (possibly empty) set. Falling back to
    # ["telemetry:read"] here would silently grant a scope the token never had.
    ctx["token_scopes"] = narrowed
    ctx["scopes_narrowed"] = set(narrowed) != set(scopes or [])
    return ctx
