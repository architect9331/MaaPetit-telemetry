"""Lock predicates shared by dataset queries, datasets and lease operations.

Kept below ``items``/``leases`` in the import graph so serialization (``items``)
and lease mutations (``leases``) can both depend on lock semantics without
creating a module cycle. Public predicates are re-exported by ``leases``.
"""

from __future__ import annotations

from datetime import datetime
from typing import Any

from sqlalchemy import or_

from app.db.base import utcnow
from app.db.models import DatasetItem
from app.services.dataset_common import _as_utc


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
