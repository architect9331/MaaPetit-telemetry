"""Shared identity primitives, ownership filters, and audit helpers for auth services."""

from __future__ import annotations

from datetime import datetime, timezone
import sys
from typing import Any

from sqlalchemy import and_, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.base import utcnow
from app.db.models import (
    AccessRequest,
    AccessRoster,
    AuditLog,
    BlockedUser,
    McpToken,
    User,
)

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
    # Preserve the historical ability to monkeypatch `auth_service.record_audit`
    # (used by rollback tests): submodules call this shared wrapper, which defers
    # to an overridden facade attribute when one is present.
    facade = sys.modules.get("app.services.auth_service")
    hook = getattr(facade, "record_audit", None) if facade is not None else None
    if hook is not None and hook is not record_audit:
        return await hook(
            db,
            actor=actor,
            actor_tier=actor_tier,
            category=category,
            action=action,
            target=target,
            detail=detail,
            commit=commit,
        )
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


def _as_utc(dt: datetime) -> datetime:
    return dt.replace(tzinfo=timezone.utc) if dt.tzinfo is None else dt.astimezone(timezone.utc)


def _is_stale(ts: datetime | None, ttl_seconds: int) -> bool:
    """True when `ts` is missing or older than `ttl_seconds`."""
    if ts is None:
        return True
    return (_as_utc(utcnow()) - _as_utc(ts)).total_seconds() > ttl_seconds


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
    *,
    action: str = "",
) -> int | None:
    """Resolve the immutable identity targeted by a roster/admin operation.

    The RBAC ledger primary key (the login snapshot key admins address renamed
    members by) takes precedence over `users.login`. If a renamed member's old
    login was registered by a new account, resolving `users.login` first would
    target that new account's `github_id` and leave the old row untouched. Only
    when no ledger row holds the login do we fall back to the User table (for
    example, adding a brand-new member).

    `unblock` targets the BlockedUser ledger specifically: when the same login
    key is occupied by a roster row bound to a different github_id, checking
    AccessRoster first would resolve the wrong identity and leave the blocked
    row unreachable.
    """
    if github_id is not None:
        return int(github_id)
    norm = str(login or "").strip().lower()
    if not norm:
        return None
    models = (BlockedUser, AccessRoster) if action == "unblock" else (AccessRoster, BlockedUser)
    for model in models:
        row = await db.get(model, norm)
        if row is not None:
            stored = getattr(row, "github_id", None)
            return int(stored) if stored is not None else None
    return await _identity_for_login(db, norm, None)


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


def _revocation_filter(login: str, github_id: int | None) -> Any:
    """SQL filter for *revoking* every token of an identity.

    When the target's github_id is known, bound tokens are matched strictly by id;
    the login fallback only covers legacy rows written before the id was pinned.
    This keeps an administrative takedown from also revoking a *different*
    account's token when the old login was recycled. When the id is unknown, the
    login is all we have, so fail closed and revoke by login as before.
    """
    norm = str(login or "").strip().lower()
    if github_id is None:
        return McpToken.login == norm
    return or_(
        McpToken.github_id == int(github_id),
        and_(McpToken.github_id.is_(None), McpToken.login == norm),
    )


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
