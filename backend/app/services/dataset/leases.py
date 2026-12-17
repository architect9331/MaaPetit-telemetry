"""Annotation lease predicates, lock checks, claim, claim-next and release."""

from __future__ import annotations

from datetime import datetime, timedelta
from typing import Any

from sqlalchemy import and_, case, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import Settings
from app.db.base import utcnow
from app.db.models import Annotation, Dataset, DatasetItem
from app.services.auth_service import record_audit
from app.services.dataset_common import (
    INT32_MAX,
    INT32_MIN,
    _as_utc,
    _mask_token_for,
)

# Legacy claim-next priority order; the tuple order is significant (rejected
# first, annotating last). Omitted/`all` status filters use this ordering.
CLAIMABLE_STATUS_PRIORITY: tuple[tuple[str, int], ...] = (
    ("rejected", 0),
    ("ai_draft", 1),
    ("pending", 2),
    ("annotating", 3),
)
CLAIMABLE_STATUSES: tuple[str, ...] = tuple(
    status for status, _priority in CLAIMABLE_STATUS_PRIORITY
)
_PRIORITY_BY_STATUS: dict[str, int] = dict(CLAIMABLE_STATUS_PRIORITY)


def normalize_actor(actor: Any) -> str:
    """Canonical lock owner form: trimmed, lower-cased login."""
    return str(actor or "").strip().lower()


def normalize_session_id(session_id: Any) -> str:
    """Canonical client session id (bounded to the column width)."""
    return str(session_id or "").strip()[:64]


def own_lock_condition(actor: str, session_id: str = "") -> Any:
    """SQL predicate matching locks this caller may continue holding.

    Blank session ids only match legacy locks stored with a blank session id;
    they never wildcard another tab's lock.
    """
    actor_l = normalize_actor(actor)
    clean_sid = normalize_session_id(session_id)
    session_cond = DatasetItem.lock_session_id == ""
    if clean_sid:
        session_cond = or_(session_cond, DatasetItem.lock_session_id == clean_sid)
    return (DatasetItem.lock_owner == actor_l) & session_cond


def available_lock_condition(
    actor: str = "",
    session_id: str = "",
    now: datetime | None = None,
) -> Any:
    """Single SQL predicate for items available to a caller."""
    current = now or utcnow()
    return or_(
        DatasetItem.lock_owner == "",
        DatasetItem.lock_expires_at.is_(None),
        DatasetItem.lock_expires_at <= current,
        own_lock_condition(actor, session_id),
    )


def is_lock_active(item: DatasetItem, now: datetime | None = None) -> bool:
    """Python lock predicate matching ``available_lock_condition``.

    A lock is active only when an owner is present and the expiry is in the
    future. A missing/empty owner or a NULL expiry means no active lock; this
    matches the SQL availability predicate (``lock_owner == '' OR
    lock_expires_at IS NULL OR lock_expires_at <= now``).
    """
    if not item.lock_owner or item.lock_expires_at is None:
        return False
    current = now or utcnow()
    return _as_utc(item.lock_expires_at) > current


def _serialize_item_payload(
    item: DatasetItem, ann: Annotation | None
) -> dict[str, Any]:
    """Serialize one dataset item (shared by item listing and lease mutations)."""
    now = utcnow()
    lock_active = is_lock_active(item, now)
    mask_token = ""
    if ann and ann.mask_rel_path:
        mask_token = ann.mask_token or _mask_token_for(ann.mask_rel_path)

    return {
        "id": item.id,
        "dataset_id": item.dataset_id,
        "token": item.token,
        "image_token": item.token,
        "mask_token": mask_token,
        "name": item.filename,
        "split": item.split,
        "width": item.width,
        "height": item.height,
        "status": item.status,
        "lock_owner": item.lock_owner if lock_active else "",
        "lock_session_id": item.lock_session_id if lock_active else "",
        "lock_expires_at": int(_as_utc(item.lock_expires_at).timestamp())
        if (lock_active and item.lock_expires_at)
        else 0,
        "boxes": ann.boxes if ann else [],
        "box_count": len(ann.boxes) if ann else 0,
        "polygons": ann.polygons if ann else [],
        "polygon_count": len(ann.polygons) if ann else 0,
        "brush_masks": (ann.brush_masks or []) if ann else [],
        "brush_count": len(ann.brush_masks or []) if ann else 0,
        "annotation_version": int(
            getattr(item, "annotation_version", 0) or (ann.version if ann else 0)
        ),
        "annotation_source": ann.source if ann else "",
        "annotation_author": ann.author if ann else "",
        "review_note": item.review_note,
        "reviewed_by": item.reviewed_by,
    }


async def _serialize_item(db: AsyncSession, item: DatasetItem) -> dict[str, Any]:
    ann: Annotation | None = None
    if item.current_annotation_id:
        ann = await db.get(Annotation, item.current_annotation_id)
    return _serialize_item_payload(item, ann)


async def _lock_item_row(db: AsyncSession, item_id: int) -> DatasetItem | None:
    """Lock and freshly reload a DatasetItem, bypassing any stale identity-map state.

    The session uses `expire_on_commit=False`; without `populate_existing` a
    `SELECT ... FOR UPDATE` would return the already-loaded (stale) ORM object
    and silently ignore concurrent human approvals/lock changes.
    """
    bind = db.get_bind()
    if bind is not None and bind.dialect.name == "postgresql":
        return (
            await db.execute(
                select(DatasetItem)
                .where(DatasetItem.id == item_id)
                .with_for_update()
                .execution_options(populate_existing=True)
            )
        ).scalar_one_or_none()
    return await db.get(DatasetItem, item_id, populate_existing=True)


def _check_lock_conflict(
    item: DatasetItem,
    now: datetime,
    actor: str,
    session_id: str = "",
) -> tuple[bool, bool]:
    """Return (has_conflict, same_user_other_tab).

    A missing/empty `client_session_id` must NOT be treated as "matches any
    session" — that let a caller silently overwrite a lock held by the same
    account in another tab (or by an MCP agent).
    """
    if not is_lock_active(item, now):
        return False, False
    actor_l = normalize_actor(actor)
    if item.lock_owner != actor_l:
        return True, False
    clean_sid = normalize_session_id(session_id)
    if item.lock_session_id and item.lock_session_id != clean_sid:
        return True, True
    return False, False


def owns_active_lock(
    item: DatasetItem,
    actor: str,
    now: datetime | None = None,
    session_id: str = "",
) -> bool:
    """True when ``item`` is actively leased to this exact actor + session."""
    current = now or utcnow()
    return bool(
        is_lock_active(item, current)
        and item.lock_owner == normalize_actor(actor)
        and item.lock_session_id == normalize_session_id(session_id)
    )


def lock_conflict_payload(
    item: DatasetItem,
    *,
    same_user_other_tab: bool,
    error: str = "item_locked",
    include_session_id: bool = False,
    include_expiry: bool = False,
) -> dict[str, Any]:
    """Build the shared lease-conflict response payload from one checked lock."""
    payload: dict[str, Any] = {
        "ok": False,
        "error": error,
        "lock_owner": item.lock_owner,
        "same_user_other_tab": same_user_other_tab,
    }
    if include_session_id:
        payload["lock_session_id"] = item.lock_session_id
    if include_expiry:
        payload["lock_expires_at"] = (
            int(_as_utc(item.lock_expires_at).timestamp())
            if item.lock_expires_at
            else 0
        )
    return payload


async def lock_conflict_response(
    db: AsyncSession,
    item: DatasetItem,
    *,
    actor: str,
    session_id: str = "",
    now: datetime | None = None,
    status_code: int = 409,
    error: str = "item_locked",
    include_session_id: bool = False,
    include_expiry: bool = False,
    include_item: bool = True,
) -> tuple[int, dict[str, Any]] | None:
    """Central lock-conflict check + payload; returns ``None`` when unblocked."""
    current = now or utcnow()
    conflict, same_user_other_tab = _check_lock_conflict(
        item, current, actor, session_id
    )
    if not conflict:
        return None
    payload = lock_conflict_payload(
        item,
        same_user_other_tab=same_user_other_tab,
        error=error,
        include_session_id=include_session_id,
        include_expiry=include_expiry,
    )
    if include_item:
        payload["item"] = await _serialize_item(db, item)
    return status_code, payload


async def claim_dataset_item(
    db: AsyncSession,
    settings: Settings,
    *,
    item_id: int,
    actor: str,
    session_id: str = "",
    force: bool = False,
    allow_own_takeover: bool = False,
) -> tuple[int, dict[str, Any]]:
    item = await _lock_item_row(db, item_id)
    if item is None:
        return 404, {"ok": False, "error": "item_not_found"}

    now = utcnow()
    clean_sid = normalize_session_id(session_id)
    conflict, same_user_other_tab = _check_lock_conflict(item, now, actor, clean_sid)
    if conflict and not force and not (same_user_other_tab and allow_own_takeover):
        payload = lock_conflict_payload(
            item,
            same_user_other_tab=same_user_other_tab,
            include_session_id=True,
            include_expiry=True,
        )
        payload["item"] = await _serialize_item(db, item)
        return 409, payload

    item.lock_owner = normalize_actor(actor)
    item.lock_session_id = clean_sid
    item.lock_expires_at = now + timedelta(seconds=settings.annotation_lock_ttl_seconds)
    await db.commit()
    return 200, {"ok": True, "item": await _serialize_item(db, item)}


async def claim_next_dataset_item(
    db: AsyncSession,
    settings: Settings,
    *,
    dataset_id: str,
    actor: str,
    session_id: str = "",
    exclude_item_id: int | None = None,
    status: str = "",
    after_id: int | None = None,
) -> tuple[int, dict[str, Any]]:
    ds = await db.get(Dataset, str(dataset_id or "").strip())
    if ds is None:
        return 404, {"ok": False, "error": "dataset_not_found"}

    now = utcnow()
    actor_l = normalize_actor(actor)
    clean_sid = normalize_session_id(session_id)
    status_filter = str(status or "").strip()
    explicit_status = bool(status_filter and status_filter != "all")
    if explicit_status:
        # An explicit status narrows the queue to that exact status (including
        # review-queue navigation such as `in_review`).
        status_cond = DatasetItem.status == status_filter
    else:
        # Omitted/`all` keeps the historical claimable-status set and priority
        # order (rejected -> ai_draft -> pending -> annotating).
        status_cond = DatasetItem.status.in_(CLAIMABLE_STATUSES)

    prio = case(
        *[
            (DatasetItem.status == status_value, priority)
            for status_value, priority in CLAIMABLE_STATUS_PRIORITY
        ],
        else_=4,
    )
    base_conds = [
        DatasetItem.dataset_id == ds.id,
        status_cond,
        available_lock_condition(actor, clean_sid, now),
    ]
    if exclude_item_id is not None:
        exclude_int = int(exclude_item_id)
        # No row can match an id outside PostgreSQL's 32-bit INTEGER range, and
        # binding it on PostgreSQL raises asyncpg DataError.
        if INT32_MIN <= exclude_int <= INT32_MAX:
            base_conds.append(DatasetItem.id != exclude_int)

    bind = db.get_bind()
    is_pg = bind is not None and bind.dialect.name == "postgresql"

    def _build_stmt(*extra_conds: Any) -> Any:
        stmt = (
            select(DatasetItem)
            .where(*base_conds, *extra_conds)
            .order_by(prio.asc(), DatasetItem.id.asc())
            .limit(1)
        )
        if is_pg:
            stmt = stmt.with_for_update(skip_locked=True)
        return stmt.execution_options(populate_existing=True)

    async def _fetch(*extra_conds: Any) -> DatasetItem | None:
        return (await db.execute(_build_stmt(*extra_conds))).scalar_one_or_none()

    if after_id is None:
        item = await _fetch()
    else:
        after_int = int(after_id)
        if explicit_status:
            # Every row in an exact-status queue shares one priority, so the
            # circular cursor order is simply id ascending (then wrap). An
            # out-of-int32 cursor can match neither side, so both cases wrap
            # to the first available row without binding an unsafe value.
            if INT32_MIN <= after_int <= INT32_MAX:
                item = await _fetch(DatasetItem.id > after_int)
                if item is None:
                    item = await _fetch(DatasetItem.id < after_int)
            else:
                item = await _fetch()
        else:
            # Omitted/`all` queue order is (priority, id). Place the cursor at
            # the same (priority, id) key so advancing and wrapping follow the
            # actual queue order instead of reordering by bare numeric id.
            cursor_prio = 4
            if INT32_MIN <= after_int <= INT32_MAX:
                cursor_status = (
                    await db.execute(
                        select(DatasetItem.status).where(
                            DatasetItem.dataset_id == ds.id,
                            DatasetItem.id == after_int,
                        )
                    )
                ).scalar_one_or_none()
                if cursor_status is not None:
                    cursor_prio = _PRIORITY_BY_STATUS.get(str(cursor_status), 4)
            if cursor_prio >= 4:
                # Cursor missing or no longer claimable: it sorts after every
                # claimable priority, so the next position wraps to queue head.
                item = await _fetch()
            else:
                after_cond = or_(
                    prio > cursor_prio,
                    and_(prio == cursor_prio, DatasetItem.id > after_int),
                )
                wrap_cond = or_(
                    prio < cursor_prio,
                    and_(prio == cursor_prio, DatasetItem.id < after_int),
                )
                item = await _fetch(after_cond)
                if item is None:
                    item = await _fetch(wrap_cond)

    if item is None:
        return 200, {"ok": True, "empty": True, "item": None}

    item.lock_owner = actor_l
    item.lock_session_id = clean_sid
    item.lock_expires_at = now + timedelta(seconds=settings.annotation_lock_ttl_seconds)
    await db.commit()
    return 200, {"ok": True, "empty": False, "item": await _serialize_item(db, item)}


async def release_dataset_item(
    db: AsyncSession,
    *,
    item_id: int,
    actor: str,
    session_id: str = "",
    force: bool = False,
) -> tuple[int, dict[str, Any]]:
    item = await _lock_item_row(db, item_id)
    if item is None:
        return 404, {"ok": False, "error": "item_not_found"}

    now = utcnow()
    conflict, same_user_other_tab = _check_lock_conflict(item, now, actor, session_id)
    if conflict and not force:
        return 403, lock_conflict_payload(
            item,
            same_user_other_tab=same_user_other_tab,
            error="locked_by_another_user",
        )

    prev_owner = item.lock_owner
    item.lock_owner = ""
    item.lock_session_id = ""
    item.lock_expires_at = None
    if item.status == "annotating" and item.current_annotation_id is None:
        item.status = "pending"
    # Only an explicit force that actually overrode a lock conflict is a
    # force-unlock: an Owner releasing a free item or their own lock must not
    # leave a misleading `force_unlock` audit entry.
    if force and conflict and prev_owner:
        await record_audit(
            db,
            actor=actor,
            actor_tier="owner",
            category="annotation",
            action="force_unlock",
            target=str(item.id),
            detail={"prev_owner": prev_owner, "dataset_id": item.dataset_id},
        )
    await db.commit()
    return 200, {"ok": True, "item": await _serialize_item(db, item)}
