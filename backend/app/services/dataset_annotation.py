"""Dataset management, collaborative annotation locking, review and batch operations."""

from __future__ import annotations

import asyncio
from collections import Counter
from datetime import datetime, timedelta
import random
from pathlib import Path
from typing import Any

from sqlalchemy import case, delete, desc, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import Settings
from app.core.security import safe_resolve_under
from app.db.base import utcnow
from app.db.models import Annotation, Dataset, DatasetItem, DatasetRelease
from app.services.auth_service import record_audit
from app.services.dataset_common import (
    DATASET_ID_RE,
    _IN_CHUNK,
    _annotations_by_item,
    _as_utc,
    _chunked,
    _clean_unit_confidence,
    _item_disk_paths,
    _mask_token_for,
    _still_referenced,
    _unlink_paths,
)
from app.services.imaging import (
    rasterize_polygons_to_mask,
    validate_polygons,
    validate_yolo_boxes,
)


VALID_SPLITS: tuple[str, ...] = ("train", "val", "test", "val_corners")


def _dataset_dict(
    ds: Dataset,
    counts: dict[str, int] | None = None,
    latest_release: DatasetRelease | None = None,
    split_counts: dict[str, int] | None = None,
) -> dict[str, Any]:
    return {
        "id": ds.id,
        "name": ds.name,
        "description": ds.description,
        "task_type": ds.task_type,
        "classes": ds.classes,
        "classes_version": int(getattr(ds, "classes_version", 1) or 1),
        "default_split_ratios": ds.default_split_ratios,
        "created_by": ds.created_by,
        "created_at": int(_as_utc(ds.created_at).timestamp()),
        "updated_at": int(_as_utc(ds.updated_at).timestamp()),
        "status_counts": counts or {},
        "split_counts": split_counts or {},
        "total_items": sum((counts or {}).values()),
        "zip_filename": latest_release.zip_filename if latest_release else "",
        "zip_size_bytes": latest_release.zip_size_bytes if latest_release else 0,
        "zip_sha256": latest_release.zip_sha256 if latest_release else "",
        "latest_release_id": latest_release.id if latest_release else None,
    }


def _validate_and_normalize_classes(
    classes: Any,
    task_type: str,
) -> tuple[list[dict[str, Any]] | None, str]:
    if not isinstance(classes, list) or not (1 <= len(classes) <= 255):
        return None, "invalid_classes_count"
    min_id = 1 if task_type == "seg" else 0
    seen_ids: set[int] = set()
    cleaned: list[dict[str, Any]] = []
    for raw in classes:
        if not isinstance(raw, dict):
            return None, "invalid_class_entry"
        raw_id = raw.get("id")
        if isinstance(raw_id, bool):
            return None, "invalid_class_id"
        if isinstance(raw_id, float) and not raw_id.is_integer():
            return None, "invalid_class_id"
        try:
            cls_id = int(raw_id)
        except (KeyError, TypeError, ValueError):
            return None, "invalid_class_id"
        if cls_id < min_id or cls_id > 255:
            return None, f"class_id_out_of_range:{cls_id}"
        if cls_id in seen_ids:
            return None, f"duplicate_class_id:{cls_id}"
        seen_ids.add(cls_id)

        clean_label = str(raw.get("label") or raw.get("name") or "").strip()[:60]
        clean_name = str(raw.get("name") or clean_label).strip()[:60]
        if not clean_label or not clean_name:
            return None, "class_label_required"

        raw_col = raw.get("color")
        if isinstance(raw_col, (list, tuple)) and len(raw_col) == 4:
            try:
                norm_col = [max(0, min(255, int(v))) for v in raw_col]
            except (TypeError, ValueError):
                norm_col = [0, 113, 227, 160]
        else:
            norm_col = [0, 113, 227, 160]

        cleaned.append(
            {
                "id": cls_id,
                "name": clean_name,
                "label": clean_label,
                "color": norm_col,
            }
        )
    return cleaned, ""


async def create_dataset(
    db: AsyncSession,
    *,
    dataset_id: str,
    name: str,
    task_type: str,
    classes: list[dict[str, Any]],
    description: str = "",
    actor: str,
    actor_tier: str,
) -> tuple[int, dict[str, Any]]:
    ds_id = str(dataset_id or "").strip()
    if not DATASET_ID_RE.match(ds_id):
        return 400, {"ok": False, "error": "invalid_dataset_id"}
    if task_type not in ("yolo", "seg"):
        return 400, {"ok": False, "error": "invalid_task_type"}
    if await db.get(Dataset, ds_id) is not None:
        return 409, {"ok": False, "error": "dataset_already_exists"}
    if not classes:
        return 400, {"ok": False, "error": "classes_required"}
    cleaned_classes, class_err = _validate_and_normalize_classes(classes, task_type)
    if class_err or cleaned_classes is None:
        return 400, {"ok": False, "error": class_err or "invalid_classes_count"}

    ds = Dataset(
        id=ds_id,
        name=str(name or ds_id).strip()[:120],
        description=str(description or "").strip(),
        task_type=task_type,
        classes=cleaned_classes,
        created_by=actor,
    )
    db.add(ds)
    await record_audit(
        db,
        actor=actor,
        actor_tier=actor_tier,
        category="dataset",
        action="create_dataset",
        target=ds_id,
        detail={"task_type": task_type, "num_classes": len(classes)},
    )
    await db.commit()
    return 201, {"ok": True, "dataset": _dataset_dict(ds)}


async def update_dataset_classes(
    db: AsyncSession,
    *,
    dataset_id: str,
    classes: list[dict[str, Any]],
    base_classes_version: int | None = None,
    actor: str,
    actor_tier: str,
) -> tuple[int, dict[str, Any]]:
    ds = await db.get(Dataset, str(dataset_id or "").strip())
    if ds is None:
        return 404, {"ok": False, "error": "dataset_not_found"}
    current_cls_ver = int(getattr(ds, "classes_version", 1) or 1)
    if (
        base_classes_version is not None
        and int(base_classes_version) != current_cls_ver
    ):
        return 409, {
            "ok": False,
            "error": "classes_version_conflict",
            "classes_version": current_cls_ver,
            "dataset": _dataset_dict(ds),
        }
    cleaned_opt, class_err = _validate_and_normalize_classes(classes, ds.task_type)
    if class_err or cleaned_opt is None:
        return 400, {"ok": False, "error": class_err or "invalid_classes_count"}
    cleaned = cleaned_opt

    used_rows = (
        (
            await db.execute(
                select(Annotation)
                .join(DatasetItem, DatasetItem.current_annotation_id == Annotation.id)
                .where(DatasetItem.dataset_id == ds.id)
            )
        )
        .scalars()
        .all()
    )
    referenced_ids: set[int] = set()
    for ann in used_rows:
        for b in ann.boxes or []:
            if isinstance(b, dict) and "cls" in b:
                referenced_ids.add(int(b["cls"]))
        for p in ann.polygons or []:
            if isinstance(p, dict) and "cls" in p:
                referenced_ids.add(int(p["cls"]))

    new_ids = {c["id"] for c in cleaned}
    removed_in_use = sorted(referenced_ids - new_ids)
    if removed_in_use:
        return 409, {"ok": False, "error": "class_in_use", "class_ids": removed_in_use}

    ds.classes = cleaned
    ds.classes_version = current_cls_ver + 1
    ds.updated_at = utcnow()
    await record_audit(
        db,
        actor=actor,
        actor_tier=actor_tier,
        category="dataset",
        action="update_classes",
        target=ds.id,
        detail={
            "num_classes": len(cleaned),
            "class_ids": sorted(new_ids),
            "classes_version": ds.classes_version,
        },
    )
    await db.commit()
    await db.refresh(ds)
    return 200, {"ok": True, "dataset": _dataset_dict(ds)}


async def list_datasets(db: AsyncSession) -> list[dict[str, Any]]:
    datasets = (
        (await db.execute(select(Dataset).order_by(Dataset.id.asc()))).scalars().all()
    )
    if not datasets:
        return []

    ds_ids = [ds.id for ds in datasets]
    # Three batched queries total instead of 3 * N (one round-trip per dataset).
    status_rows = (
        await db.execute(
            select(
                DatasetItem.dataset_id, DatasetItem.status, func.count(DatasetItem.id)
            )
            .where(DatasetItem.dataset_id.in_(ds_ids))
            .group_by(DatasetItem.dataset_id, DatasetItem.status)
        )
    ).all()
    counts_by_ds: dict[str, dict[str, int]] = {}
    for did, st, cnt in status_rows:
        counts_by_ds.setdefault(str(did), {})[str(st)] = int(cnt)

    split_rows = (
        await db.execute(
            select(
                DatasetItem.dataset_id, DatasetItem.split, func.count(DatasetItem.id)
            )
            .where(DatasetItem.dataset_id.in_(ds_ids))
            .group_by(DatasetItem.dataset_id, DatasetItem.split)
        )
    ).all()
    splits_by_ds: dict[str, dict[str, int]] = {}
    for did, sp, cnt in split_rows:
        splits_by_ds.setdefault(str(did), {})[str(sp)] = int(cnt)

    # Latest ready release per dataset: window function keeps this to one query.
    rank_col = func.row_number().over(
        partition_by=DatasetRelease.dataset_id, order_by=desc(DatasetRelease.id)
    )
    rel_sub = (
        select(DatasetRelease.id.label("rel_id"), rank_col.label("rn"))
        .where(DatasetRelease.dataset_id.in_(ds_ids), DatasetRelease.status == "ready")
        .subquery()
    )
    rel_rows = (
        (
            await db.execute(
                select(DatasetRelease)
                .join(rel_sub, DatasetRelease.id == rel_sub.c.rel_id)
                .where(rel_sub.c.rn == 1)
            )
        )
        .scalars()
        .all()
    )
    latest_by_ds = {r.dataset_id: r for r in rel_rows}

    return [
        _dataset_dict(
            ds,
            counts_by_ds.get(ds.id, {}),
            latest_by_ds.get(ds.id),
            split_counts=splits_by_ds.get(ds.id, {}),
        )
        for ds in datasets
    ]


def _serialize_item_payload(
    item: DatasetItem, ann: Annotation | None
) -> dict[str, Any]:
    now = utcnow()
    lock_active = bool(
        item.lock_owner and item.lock_expires_at and _as_utc(item.lock_expires_at) > now
    )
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


async def query_dataset_items(
    db: AsyncSession,
    dataset_id: str,
    *,
    split: str = "",
    status: str = "",
    q: str = "",
    offset: int = 0,
    limit: int = 24,
    actor: str = "",
    available_only: bool = False,
    client_session_id: str = "",
) -> tuple[int, dict[str, Any]]:
    ds = await db.get(Dataset, dataset_id.strip())
    if ds is None:
        return 404, {"ok": False, "error": "dataset_not_found"}

    base_conds = [DatasetItem.dataset_id == ds.id]
    status_rows = (
        await db.execute(
            select(DatasetItem.status, func.count(DatasetItem.id))
            .where(*base_conds)
            .group_by(DatasetItem.status)
        )
    ).all()
    all_status_counts = {str(st): int(cnt) for st, cnt in status_rows}
    split_rows = (
        await db.execute(
            select(DatasetItem.split, func.count(DatasetItem.id))
            .where(*base_conds)
            .group_by(DatasetItem.split)
        )
    ).all()
    all_split_counts = {str(sp): int(cnt) for sp, cnt in split_rows}
    total_all = sum(all_status_counts.values())

    conds = list(base_conds)
    if split and split != "all":
        conds.append(DatasetItem.split == split)
    if status and status != "all":
        conds.append(DatasetItem.status == status)
    if q:
        ql = q.strip().lower()
        if ql:
            conds.append(func.lower(DatasetItem.filename).contains(ql, autoescape=True))
    if available_only:
        now = utcnow()
        actor_l = str(actor or "").strip().lower()
        clean_sid = str(client_session_id or "").strip()[:64]
        conds.append(
            or_(
                DatasetItem.lock_owner == "",
                DatasetItem.lock_expires_at.is_(None),
                DatasetItem.lock_expires_at <= now,
                (
                    (DatasetItem.lock_owner == actor_l)
                    & or_(
                        DatasetItem.lock_session_id == "",
                        DatasetItem.lock_session_id == clean_sid,
                    )
                ),
            )
        )

    total_matched = int(
        (
            await db.execute(select(func.count(DatasetItem.id)).where(*conds))
        ).scalar_one()
        or 0
    )
    offset = max(0, int(offset))
    limit = max(1, min(120, int(limit)))
    page_items = (
        (
            await db.execute(
                select(DatasetItem)
                .where(*conds)
                .order_by(DatasetItem.id.asc())
                .offset(offset)
                .limit(limit)
            )
        )
        .scalars()
        .all()
    )
    ann_ids = {
        it.current_annotation_id for it in page_items if it.current_annotation_id
    }
    ann_map: dict[int, Annotation] = {}
    if ann_ids:
        for chunk in _chunked(sorted(ann_ids), _IN_CHUNK):
            ann_rows = (
                (await db.execute(select(Annotation).where(Annotation.id.in_(chunk))))
                .scalars()
                .all()
            )
            ann_map.update({a.id: a for a in ann_rows})
    page = [
        _serialize_item_payload(
            it,
            ann_map.get(it.current_annotation_id) if it.current_annotation_id else None,
        )
        for it in page_items
    ]
    return 200, {
        "ok": True,
        "dataset": _dataset_dict(ds, all_status_counts, split_counts=all_split_counts),
        "total_all": total_all,
        "total_matched": total_matched,
        "offset": offset,
        "limit": limit,
        "items": page,
    }


async def resolve_dataset_file_info(
    db: AsyncSession,
    settings: Settings,
    token: str,
) -> tuple[Path | None, str, str | None]:
    """Resolve an image/mask token to (path, content_type, dataset_id)."""
    tok = str(token or "").strip()
    item = (
        await db.execute(select(DatasetItem).where(DatasetItem.token == tok))
    ).scalar_one_or_none()
    if item is not None:
        fpath = safe_resolve_under(Path(settings.datasets_dir), item.rel_image_path)
        if fpath is not None and fpath.is_file():
            ctype = "image/png" if fpath.suffix.lower() == ".png" else "image/jpeg"
            return fpath, ctype, item.dataset_id

    # Mask token lookup (22-hex sha256 of mask_rel_path), indexed on annotations.mask_token
    ann = (
        (await db.execute(select(Annotation).where(Annotation.mask_token == tok)))
        .scalars()
        .first()
    )
    if ann is not None and ann.mask_rel_path:
        mpath = safe_resolve_under(Path(settings.datasets_dir), ann.mask_rel_path)
        if mpath is not None and mpath.is_file():
            owner_item = await db.get(DatasetItem, ann.item_id)
            return (
                mpath,
                "image/png",
                (owner_item.dataset_id if owner_item is not None else None),
            )
    return None, "", None


async def resolve_dataset_file(
    db: AsyncSession,
    settings: Settings,
    token: str,
) -> tuple[Path | None, str]:
    fpath, ctype, _ = await resolve_dataset_file_info(db, settings, token)
    return fpath, ctype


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


MACHINE_ANNOTATION_SOURCES = frozenset({"ai_mcp", "preannotation"})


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
    active = bool(
        item.lock_owner and item.lock_expires_at and _as_utc(item.lock_expires_at) > now
    )
    if not active:
        return False, False
    actor_l = actor.strip().lower()
    if item.lock_owner != actor_l:
        return True, False
    clean_sid = str(session_id or "").strip()[:64]
    if item.lock_session_id and item.lock_session_id != clean_sid:
        return True, True
    return False, False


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
    clean_sid = str(session_id or "").strip()[:64]
    conflict, same_user_other_tab = _check_lock_conflict(item, now, actor, clean_sid)
    if conflict and not force and not (same_user_other_tab and allow_own_takeover):
        return 409, {
            "ok": False,
            "error": "item_locked",
            "lock_owner": item.lock_owner,
            "lock_session_id": item.lock_session_id,
            "same_user_other_tab": same_user_other_tab,
            "lock_expires_at": int(_as_utc(item.lock_expires_at).timestamp())
            if item.lock_expires_at
            else 0,
            "item": await _serialize_item(db, item),
        }

    item.lock_owner = actor.lower()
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
) -> tuple[int, dict[str, Any]]:
    ds = await db.get(Dataset, str(dataset_id or "").strip())
    if ds is None:
        return 404, {"ok": False, "error": "dataset_not_found"}

    now = utcnow()
    actor_l = actor.lower()
    clean_sid = str(session_id or "").strip()[:64]
    if clean_sid:
        own_cond = (DatasetItem.lock_owner == actor_l) & (
            (DatasetItem.lock_session_id == "")
            | (DatasetItem.lock_session_id == clean_sid)
        )
    else:
        # A caller without a session id may only continue a lock that has no
        # session id of its own: matching on `lock_owner` alone would let it
        # steal the lock a sibling tab (or an MCP agent) of the same account holds.
        own_cond = (DatasetItem.lock_owner == actor_l) & (
            DatasetItem.lock_session_id == ""
        )

    prio = case(
        (DatasetItem.status == "rejected", 0),
        (DatasetItem.status == "ai_draft", 1),
        (DatasetItem.status == "pending", 2),
        (DatasetItem.status == "annotating", 3),
        else_=4,
    )
    stmt = (
        select(DatasetItem)
        .where(
            DatasetItem.dataset_id == ds.id,
            DatasetItem.status.in_(("rejected", "ai_draft", "pending", "annotating")),
            or_(
                DatasetItem.lock_owner == "",
                DatasetItem.lock_expires_at.is_(None),
                DatasetItem.lock_expires_at <= now,
                own_cond,
            ),
        )
        .order_by(prio.asc(), DatasetItem.id.asc())
        .limit(1)
    )
    if exclude_item_id is not None:
        stmt = stmt.where(DatasetItem.id != int(exclude_item_id))

    bind = db.get_bind()
    if bind is not None and bind.dialect.name == "postgresql":
        stmt = stmt.with_for_update(skip_locked=True)
    stmt = stmt.execution_options(populate_existing=True)

    item = (await db.execute(stmt)).scalar_one_or_none()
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
        return 403, {
            "ok": False,
            "error": "locked_by_another_user",
            "lock_owner": item.lock_owner,
            "same_user_other_tab": same_user_other_tab,
        }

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


async def _version_conflict_response(
    db: AsyncSession,
    item: DatasetItem,
    *,
    server_version: int,
    base_version: int | None,
) -> tuple[int, dict[str, Any]]:
    return 409, {
        "ok": False,
        "error": "version_conflict",
        "server_version": server_version,
        "base_version": (
            int(base_version) if base_version is not None else server_version
        ),
        "item": await _serialize_item(db, item),
    }


async def submit_annotation(
    db: AsyncSession,
    settings: Settings,
    *,
    item_id: int,
    actor: str,
    actor_tier: str,
    source: str = "human",
    boxes: list[dict[str, Any]] | None = None,
    polygons: list[dict[str, Any]] | None = None,
    model_hint: str = "",
    confidence: float | None = None,
    note: str = "",
    as_draft: bool = False,
    auto_approve: bool = False,
    base_version: int | None = None,
    session_id: str = "",
    keep_lock: bool = False,
    force_overwrite: bool = False,
) -> tuple[int, dict[str, Any]]:
    item = await _lock_item_row(db, item_id)
    if item is None:
        return 404, {"ok": False, "error": "item_not_found"}
    ds = await db.get(Dataset, item.dataset_id)
    if ds is None:
        return 404, {"ok": False, "error": "dataset_not_found"}

    now = utcnow()
    clean_sid = str(session_id or "").strip()[:64]
    # Machine submissions must always report the human-protection guardrail before
    # lock state: an approved / in-review item is protected regardless of who holds
    # its annotation lease, and MCP callers rely on this specific error code.
    if (
        source in MACHINE_ANNOTATION_SOURCES
        and item.status in ("approved", "in_review")
        and not force_overwrite
    ):
        return 409, {
            "ok": False,
            "error": "human_annotation_protected",
            "item": await _serialize_item(db, item),
        }

    conflict, same_user_other_tab = _check_lock_conflict(item, now, actor, clean_sid)
    if conflict:
        return 409, {
            "ok": False,
            "error": "item_locked",
            "lock_owner": item.lock_owner,
            "same_user_other_tab": same_user_other_tab,
            "lock_expires_at": int(_as_utc(item.lock_expires_at).timestamp())
            if item.lock_expires_at
            else 0,
            "item": await _serialize_item(db, item),
        }

    if source == "ai_mcp":
        lock_active = bool(
            item.lock_owner == actor.strip().lower()
            and item.lock_expires_at
            and _as_utc(item.lock_expires_at) > now
            and item.lock_session_id == clean_sid
        )
        if not lock_active:
            return 409, {
                "ok": False,
                "error": "lock_required",
                "hint": "Call labeling_lock with action='claim' for this item before submitting AI annotations.",
                "item": await _serialize_item(db, item),
            }

    try:
        clean_confidence = _clean_unit_confidence(confidence)
    except ValueError as exc:
        return 400, {"ok": False, "error": f"invalid_annotation: {exc}"}

    # Distinguish "not supplied" from a falsy non-list (`""`, `{}`, `0`, `False`):
    # `boxes or []` used to turn those into an empty list and silently wipe the
    # item's existing annotations instead of rejecting the malformed payload.
    if boxes is not None and not isinstance(boxes, list):
        return 400, {"ok": False, "error": "invalid_annotation: boxes must be a list"}
    if polygons is not None and not isinstance(polygons, list):
        return 400, {
            "ok": False,
            "error": "invalid_annotation: polygons must be a list",
        }

    valid_cls = {
        int(c["id"]) for c in (ds.classes or []) if isinstance(c, dict) and "id" in c
    }
    try:
        clean_boxes = (
            validate_yolo_boxes(boxes if boxes is not None else [], valid_cls)
            if ds.task_type == "yolo"
            else []
        )
        clean_polys = (
            validate_polygons(polygons if polygons is not None else [], valid_cls)
            if ds.task_type == "seg"
            else []
        )
    except (ValueError, TypeError) as exc:
        return 400, {"ok": False, "error": f"invalid_annotation: {exc}"}

    max_ver = (
        await db.execute(
            select(func.max(Annotation.version)).where(Annotation.item_id == item.id)
        )
    ).scalar_one_or_none() or 0
    current_ver = max(int(getattr(item, "annotation_version", 0) or 0), int(max_ver))

    if (
        base_version is not None
        and int(base_version) != current_ver
        and not force_overwrite
    ):
        return await _version_conflict_response(
            db,
            item,
            server_version=current_ver,
            base_version=base_version,
        )

    next_ver = current_ver + 1

    mask_rel = ""
    if ds.task_type == "seg":
        # Namespaced by item token: two items whose filenames share a stem (e.g.
        # from different source subdirectories) must not overwrite each other's
        # mask file or mask_token.
        mask_rel = f"{ds.id}/masks/{item.split}/{item.token or item.id}_v{next_ver}.png"
        mpath = safe_resolve_under(Path(settings.datasets_dir), mask_rel)
        if mpath is None:
            return 400, {"ok": False, "error": "invalid_mask_path"}
        await asyncio.to_thread(
            rasterize_polygons_to_mask,
            item.width or 1280,
            item.height or 720,
            clean_polys,
            mpath,
        )

    ann = Annotation(
        item_id=item.id,
        version=next_ver,
        source=source,
        model_hint=str(model_hint or "").strip()[:120],
        confidence=clean_confidence,
        author=actor.lower(),
        boxes=clean_boxes,
        polygons=clean_polys,
        mask_rel_path=mask_rel,
        mask_token=_mask_token_for(mask_rel),
        note=str(note or "").strip()[:500],
    )
    db.add(ann)
    await db.flush()

    item.current_annotation_id = ann.id
    item.annotation_version = next_ver
    if as_draft and keep_lock:
        item.lock_owner = actor.lower()
        item.lock_session_id = clean_sid
        item.lock_expires_at = now + timedelta(
            seconds=settings.annotation_lock_ttl_seconds
        )
    else:
        item.lock_owner = ""
        item.lock_session_id = ""
        item.lock_expires_at = None

    # Critical human-in-the-loop guardrail: machine submissions (AI MCP / bulk
    # preannotation) NEVER auto-approve.
    if source in MACHINE_ANNOTATION_SOURCES:
        item.status = "ai_draft" if as_draft else "in_review"
    elif as_draft:
        item.status = "annotating"
    elif auto_approve:
        item.status = "approved"
        item.reviewed_by = actor.lower()
        item.reviewed_at = now
    else:
        item.status = "in_review"

    await record_audit(
        db,
        actor=actor,
        actor_tier=actor_tier,
        category="annotation",
        action="submit_annotation",
        target=f"{ds.id}:{item.id}:v{next_ver}",
        detail={
            "source": source,
            "status": item.status,
            "box_count": len(clean_boxes),
            "polygon_count": len(clean_polys),
            "model_hint": ann.model_hint,
            "force_overwrite": force_overwrite,
        },
    )
    await db.commit()
    return 200, {
        "ok": True,
        "annotation_id": ann.id,
        "version": next_ver,
        "item": await _serialize_item(db, item),
    }


async def review_dataset_item(
    db: AsyncSession,
    *,
    item_id: int,
    reviewer: str,
    reviewer_tier: str,
    decision: str,
    note: str = "",
    session_id: str = "",
    base_version: int | None = None,
    expected_status: str | None = None,
) -> tuple[int, dict[str, Any]]:
    if decision not in ("approved", "rejected"):
        return 400, {"ok": False, "error": "invalid_decision"}
    item = await _lock_item_row(db, item_id)
    if item is None:
        return 404, {"ok": False, "error": "item_not_found"}
    now = utcnow()
    conflict, same_user_other_tab = _check_lock_conflict(
        item, now, reviewer, session_id
    )
    if conflict:
        return 409, {
            "ok": False,
            "error": "item_locked",
            "lock_owner": item.lock_owner,
            "same_user_other_tab": same_user_other_tab,
            "item": await _serialize_item(db, item),
        }
    if item.current_annotation_id is None:
        return 409, {"ok": False, "error": "no_annotation_to_review"}

    current_annotation = await db.get(Annotation, item.current_annotation_id)
    current_version = max(
        int(getattr(item, "annotation_version", 0) or 0),
        int(current_annotation.version if current_annotation else 0),
    )
    version_conflict = base_version is not None and int(base_version) != current_version
    status_conflict = expected_status is not None and str(expected_status) != item.status
    # Status precondition failures take precedence over version conflicts: a
    # status-only conflict must not masquerade as annotation content drift
    # (server_version == base_version), which would make the client open a
    # merge dialog for an item that is no longer reviewable in its old state.
    if status_conflict:
        return 409, {
            "ok": False,
            "error": "status_conflict",
            "expected_status": expected_status,
            "server_status": item.status,
            "server_version": current_version,
            "item": await _serialize_item(db, item),
        }
    if version_conflict:
        return await _version_conflict_response(
            db,
            item,
            server_version=current_version,
            base_version=base_version,
        )

    item.status = decision
    item.reviewed_by = reviewer.lower()
    item.review_note = str(note or "").strip()[:500]
    item.reviewed_at = now
    item.lock_owner = ""
    item.lock_session_id = ""
    item.lock_expires_at = None
    await record_audit(
        db,
        actor=reviewer,
        actor_tier=reviewer_tier,
        category="annotation",
        action=f"review_{decision}",
        target=f"{item.dataset_id}:{item.id}",
        detail={"note": item.review_note},
    )
    await db.commit()
    return 200, {"ok": True, "item": await _serialize_item(db, item)}


async def get_annotation_history(
    db: AsyncSession, item_id: int
) -> tuple[int, dict[str, Any]]:
    item = await db.get(DatasetItem, item_id)
    if item is None:
        return 404, {"ok": False, "error": "item_not_found"}
    anns = (
        (
            await db.execute(
                select(Annotation)
                .where(Annotation.item_id == item.id)
                .order_by(desc(Annotation.version))
            )
        )
        .scalars()
        .all()
    )
    return 200, {
        "ok": True,
        "item": await _serialize_item(db, item),
        "history": [
            {
                "id": a.id,
                "version": a.version,
                "source": a.source,
                "model_hint": a.model_hint,
                "confidence": a.confidence,
                "author": a.author,
                "box_count": len(a.boxes),
                "polygon_count": len(a.polygons),
                "note": a.note,
                "created_at": int(_as_utc(a.created_at).timestamp()),
            }
            for a in anns
        ],
    }


async def rollback_annotation(
    db: AsyncSession,
    settings: Settings,
    *,
    item_id: int,
    target_version: int,
    actor: str,
    actor_tier: str,
    session_id: str = "",
) -> tuple[int, dict[str, Any]]:
    item = await _lock_item_row(db, item_id)
    if item is None:
        return 404, {"ok": False, "error": "item_not_found"}
    ds = await db.get(Dataset, item.dataset_id)
    if ds is None:
        return 404, {"ok": False, "error": "dataset_not_found"}

    now = utcnow()
    conflict, same_user_other_tab = _check_lock_conflict(item, now, actor, session_id)
    if conflict:
        return 409, {
            "ok": False,
            "error": "item_locked",
            "lock_owner": item.lock_owner,
            "same_user_other_tab": same_user_other_tab,
            "item": await _serialize_item(db, item),
        }

    ann = (
        await db.execute(
            select(Annotation).where(
                Annotation.item_id == item.id, Annotation.version == target_version
            )
        )
    ).scalar_one_or_none()
    if ann is None:
        return 404, {"ok": False, "error": "annotation_version_not_found"}

    max_ver = (
        await db.execute(
            select(func.max(Annotation.version)).where(Annotation.item_id == item.id)
        )
    ).scalar_one_or_none() or 0
    next_ver = max(int(getattr(item, "annotation_version", 0) or 0), int(max_ver)) + 1

    mask_rel = ""
    if ds.task_type == "seg":
        mask_rel = f"{ds.id}/masks/{item.split}/{item.token or item.id}_v{next_ver}.png"
        mpath = safe_resolve_under(Path(settings.datasets_dir), mask_rel)
        if mpath is None:
            return 400, {"ok": False, "error": "invalid_mask_path"}
        await asyncio.to_thread(
            rasterize_polygons_to_mask,
            item.width or 1280,
            item.height or 720,
            ann.polygons or [],
            mpath,
        )

    new_ann = Annotation(
        item_id=item.id,
        version=next_ver,
        source="rollback",
        model_hint="",
        confidence=None,
        author=actor.lower(),
        boxes=list(ann.boxes or []),
        polygons=list(ann.polygons or []),
        mask_rel_path=mask_rel,
        mask_token=_mask_token_for(mask_rel),
        note=f"回滚自 v{target_version}",
    )
    db.add(new_ann)
    await db.flush()

    item.current_annotation_id = new_ann.id
    item.annotation_version = next_ver
    item.status = "in_review"
    item.lock_owner = ""
    item.lock_session_id = ""
    item.lock_expires_at = None
    await record_audit(
        db,
        actor=actor,
        actor_tier=actor_tier,
        category="annotation",
        action="rollback_annotation",
        target=f"{ds.id}:{item.id}:v{next_ver}",
        detail={"from_version": target_version, "new_version": next_ver},
    )
    await db.commit()
    return 200, {
        "ok": True,
        "version": next_ver,
        "item": await _serialize_item(db, item),
    }


async def batch_update_dataset_items(
    db: AsyncSession,
    settings: Settings | None = None,
    *,
    dataset_id: str,
    item_ids: list[int],
    action: str,
    split: str = "",
    note: str = "",
    actor: str,
    actor_tier: str,
    force: bool = False,
) -> tuple[int, dict[str, Any]]:
    ds = await db.get(Dataset, dataset_id.strip())
    if ds is None:
        return 404, {"ok": False, "error": "dataset_not_found"}
    if action not in ("set_split", "approve", "reject", "reset_pending", "delete"):
        return 400, {"ok": False, "error": "invalid_batch_action"}
    if action == "set_split" and split not in VALID_SPLITS:
        return 400, {"ok": False, "error": "invalid_split"}

    clean_ids = sorted({int(i) for i in item_ids if int(i) > 0})[:200]
    if not clean_ids:
        return 400, {"ok": False, "error": "item_ids_required"}

    stmt = select(DatasetItem).where(
        DatasetItem.dataset_id == ds.id, DatasetItem.id.in_(clean_ids)
    )
    bind = db.get_bind()
    if bind is not None and bind.dialect.name == "postgresql":
        # Deterministic lock order (id ASC) prevents deadlocks between concurrent
        # batch/auto-split/claim operations on overlapping items.
        stmt = stmt.order_by(DatasetItem.id.asc()).with_for_update()
    rows = (await db.execute(stmt)).scalars().all()
    if not rows:
        return 404, {"ok": False, "error": "no_matching_items"}

    now = utcnow()
    updated = 0
    skipped = 0
    stale_files: list[Path] = []
    ann_by_item: dict[int, list[Annotation]] = {}
    if action == "delete":
        ann_by_item = await _annotations_by_item(db, [it.id for it in rows])
    for it in rows:
        conflict, _ = _check_lock_conflict(it, now, actor, "")
        if conflict and not force:
            skipped += 1
            continue

        if action == "set_split":
            it.split = split
            updated += 1
        elif action == "approve":
            if it.current_annotation_id is None:
                skipped += 1
                continue
            it.status = "approved"
            it.reviewed_by = actor.lower()
            it.reviewed_at = now
            it.lock_owner = ""
            it.lock_session_id = ""
            it.lock_expires_at = None
            updated += 1
        elif action == "reject":
            it.status = "rejected"
            it.review_note = str(note or "").strip()[:500]
            it.reviewed_by = actor.lower()
            it.reviewed_at = now
            it.lock_owner = ""
            it.lock_session_id = ""
            it.lock_expires_at = None
            updated += 1
        elif action == "reset_pending":
            it.status = "pending"
            it.lock_owner = ""
            it.lock_session_id = ""
            it.lock_expires_at = None
            updated += 1
        elif action == "delete":
            # Collect the on-disk artifacts before the rows disappear; they are
            # unlinked (off the event loop) once the DB delete has committed.
            if settings is not None:
                stale_files.extend(
                    _item_disk_paths(
                        settings.datasets_dir, it, ann_by_item.get(it.id, [])
                    )
                )
            it.current_annotation_id = None
            await db.flush()
            await db.execute(delete(Annotation).where(Annotation.item_id == it.id))
            await db.delete(it)
            updated += 1

    await record_audit(
        db,
        actor=actor,
        actor_tier=actor_tier,
        category="dataset",
        action=f"batch_{action}",
        target=ds.id,
        detail={
            "requested": len(clean_ids),
            "updated": updated,
            "skipped": skipped,
            "split": split,
        },
    )
    await db.commit()

    if stale_files and settings is not None:
        # Skip anything a surviving row still points at before unlinking.
        keep = await _still_referenced(db, settings.datasets_dir, stale_files)
        if keep:
            stale_files = [p for p in stale_files if p not in keep]
        await _unlink_paths(stale_files)

    all_rows = (
        (await db.execute(select(DatasetItem).where(DatasetItem.dataset_id == ds.id)))
        .scalars()
        .all()
    )
    return 200, {
        "ok": True,
        "updated": updated,
        "skipped": skipped,
        "status_counts": dict(Counter(r.status for r in all_rows)),
        "split_counts": dict(Counter(r.split for r in all_rows)),
    }


async def auto_split_dataset(
    db: AsyncSession,
    *,
    dataset_id: str,
    train_ratio: int = 80,
    val_ratio: int = 15,
    test_ratio: int = 5,
    seed: int = 42,
    status_filter: str = "",
    actor: str,
    actor_tier: str,
) -> tuple[int, dict[str, Any]]:
    ds = await db.get(Dataset, dataset_id.strip())
    if ds is None:
        return 404, {"ok": False, "error": "dataset_not_found"}
    if (
        train_ratio < 0
        or val_ratio < 0
        or test_ratio < 0
        or (train_ratio + val_ratio + test_ratio) != 100
    ):
        return 400, {"ok": False, "error": "ratios_must_sum_to_100"}

    stmt = (
        select(DatasetItem)
        .where(DatasetItem.dataset_id == ds.id)
        .order_by(DatasetItem.id.asc())
    )
    if status_filter:
        stmt = stmt.where(DatasetItem.status == status_filter.strip())
    bind = db.get_bind()
    if bind is not None and bind.dialect.name == "postgresql":
        # Lock rows in a deterministic order so a concurrent annotator can neither
        # slip a submission in mid-rebalance nor deadlock with this transaction.
        stmt = stmt.with_for_update()
    items = list((await db.execute(stmt)).scalars().all())
    if not items:
        return 400, {"ok": False, "error": "no_items_to_split"}

    now = utcnow()
    locked = [it for it in items if _check_lock_conflict(it, now, actor, "")[0]]
    if locked:
        return 409, {
            "ok": False,
            "error": "items_locked",
            "locked_item_ids": [it.id for it in locked[:20]],
            "locked_count": len(locked),
            "hint": "Release the annotation locks (or force-unlock as Owner) before auto-splitting.",
        }

    rng = random.Random(int(seed))
    rng.shuffle(items)
    n = len(items)
    n_test = round(n * test_ratio / 100) if test_ratio > 0 else 0
    n_val = round(n * val_ratio / 100) if val_ratio > 0 else 0
    if n_test + n_val > n:
        n_test = min(n_test, n)
        n_val = max(0, n - n_test)
    n_train = n - n_val - n_test

    for idx, it in enumerate(items):
        if idx < n_train:
            it.split = "train"
        elif idx < n_train + n_val:
            it.split = "val"
        else:
            it.split = "test"

    await record_audit(
        db,
        actor=actor,
        actor_tier=actor_tier,
        category="dataset",
        action="auto_split_dataset",
        target=ds.id,
        detail={
            "ratios": [train_ratio, val_ratio, test_ratio],
            "seed": seed,
            "total": n,
        },
    )
    await db.commit()

    all_rows = (
        (await db.execute(select(DatasetItem).where(DatasetItem.dataset_id == ds.id)))
        .scalars()
        .all()
    )
    return 200, {
        "ok": True,
        "updated": n,
        "split_counts": dict(Counter(r.split for r in all_rows)),
    }
