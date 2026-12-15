"""Access tier upgrade requests and review flow."""

from __future__ import annotations

import secrets
from typing import Any

from sqlalchemy import desc, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import Settings
from app.core.rbac import tier_rank
from app.db.base import utcnow
from app.db.models import AccessRequest
from app.services.auth_core import (
    _as_utc,
    _identity_for_login,
    _identity_owned_by,
    record_audit,
)
from app.services.auth_rbac import mutate_roster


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
