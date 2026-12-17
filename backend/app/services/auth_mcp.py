"""MCP personal access tokens, token policy, verification, and revocation."""

from __future__ import annotations

from datetime import timedelta
import secrets
from typing import Any

from sqlalchemy import desc, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import Settings
from app.core.rbac import tier_rank
from app.core.security import sha256_hex
from app.db.base import utcnow
from app.db.models import CatalogOverride, McpToken, User
from app.core.scopes import expand_effective_scopes, normalize_requested_scopes
from app.services.auth_core import (
    DEFAULT_MCP_POLICY,
    _as_utc,
    _identity_for_login,
    _identity_for_roster_mutation,
    _identity_owned_by,
    _one_or_first,
    _revoke_tokens_for_identity,
    _token_owner_filter,
    record_audit,
)
from app.services.auth_identity import resolve_user_access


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
        ok_owner, owner_tier = await resolve_user_access(
            db, settings, rec.login, github_id=rec.github_id
        )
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
    ok_owner, owner_tier = await resolve_user_access(
        db, settings, old_rec.login, github_id=old_rec.github_id
    )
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
    github_id: int | None = None,
) -> tuple[bool, int]:
    norm = str(target_login or "").strip().lstrip("@").lower()
    if not norm:
        return False, 0
    # Resolve through the RBAC ledger first: an admin addresses renamed members by
    # their snapshot login key (the old ledger PK), not by users.login.
    gh_id = await _identity_for_roster_mutation(db, norm, github_id)
    revoked = await _revoke_tokens_for_identity(db, login=norm, github_id=gh_id)
    await record_audit(
        db,
        actor=actor,
        actor_tier="owner",
        category="mcp",
        action="revoke_user_tokens",
        target=norm,
        detail={"revoked_count": revoked},
    )
    await db.commit()
    return True, revoked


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
