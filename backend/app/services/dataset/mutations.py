"""Annotation mutations: submit, review, rollback, history and conflict payloads."""

from __future__ import annotations

import asyncio
from datetime import timedelta
from pathlib import Path
from typing import Any

from sqlalchemy import desc, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import Settings
from app.core.security import safe_resolve_under
from app.db.base import utcnow
from app.db.models import Annotation, Dataset, DatasetItem
from app.services.auth_service import record_audit
from app.services.dataset_common import (
    _as_utc,
    _clean_unit_confidence,
    _mask_token_for,
)
from app.services.dataset.items import _serialize_item
from app.services.dataset.leases import (
    _lock_item_row,
    lock_conflict_response,
)
from app.services.dataset.locking import (
    normalize_actor,
    normalize_session_id,
    owns_active_lock,
)
from app.services.imaging import (
    rasterize_polygons_to_mask,
    validate_brush_masks,
    validate_polygons,
    validate_region_ids,
    validate_yolo_boxes,
)


MACHINE_ANNOTATION_SOURCES = frozenset({"ai_mcp", "preannotation"})

# Human review protection states: once an item is waiting for review or has
# been approved, annotation writes (human or machine) and rollbacks must be
# rejected server-side. Review decisions remain the only way to change state.
PROTECTED_ANNOTATION_STATUSES = frozenset({"approved", "in_review"})


async def _annotation_protected_response(
    db: AsyncSession, item: DatasetItem
) -> tuple[int, dict[str, Any]]:
    return 409, {
        "ok": False,
        "error": "human_annotation_protected",
        "item": await _serialize_item(db, item),
    }


def _valid_class_ids(ds: Dataset) -> set[int]:
    return {
        int(c["id"]) for c in (ds.classes or []) if isinstance(c, dict) and "id" in c
    }


def _positive_item_dims(item: DatasetItem) -> tuple[int, int]:
    width = int(item.width) if item.width and int(item.width) > 0 else 0
    height = int(item.height) if item.height and int(item.height) > 0 else 0
    return width, height


def _seg_raster_dimensions(
    item: DatasetItem, brush_masks: list[dict[str, Any]]
) -> tuple[int, int]:
    """Raster size for the composite mask: brush dimensions when present.

    Validated brushes already match known item dimensions; when an item has no
    recorded dimensions the mask's own dimensions become the raster size.
    """
    if brush_masks:
        mask = brush_masks[0]["mask"]
        return int(mask["width"]), int(mask["height"])
    return int(item.width or 1280), int(item.height or 720)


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
    brush_masks: list[dict[str, Any]] | None = None,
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
    clean_sid = normalize_session_id(session_id)
    # Approved / in-review items are protected from annotation writes for every
    # source (human, MCP and preannotation). Check protection before lock state:
    # a protected item is read-only regardless of who holds its annotation lease,
    # and MCP callers rely on this specific error code. `force_overwrite` only
    # bypasses base_version conflicts on editable items, never human review
    # protection.
    if item.status in PROTECTED_ANNOTATION_STATUSES:
        return await _annotation_protected_response(db, item)

    blocked = await lock_conflict_response(
        db,
        item,
        actor=actor,
        session_id=clean_sid,
        now=now,
        include_expiry=True,
    )
    if blocked is not None:
        return blocked

    if source == "ai_mcp" and not owns_active_lock(item, actor, now, clean_sid):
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
    if brush_masks is not None and not isinstance(brush_masks, list):
        return 400, {
            "ok": False,
            "error": "invalid_annotation: brush_masks must be a list",
        }

    valid_cls = _valid_class_ids(ds)
    item_w, item_h = _positive_item_dims(item)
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
        existing_ann = (
            await db.get(Annotation, item.current_annotation_id)
            if item.current_annotation_id
            else None
        )
        if ds.task_type == "seg":
            if brush_masks is None:
                raw_brush = (
                    list(existing_ann.brush_masks or []) if existing_ann else []
                )
            else:
                raw_brush = brush_masks
            clean_brush_masks = validate_brush_masks(
                raw_brush,
                valid_cls,
                item_width=item_w,
                item_height=item_h,
            )
        else:
            if brush_masks:
                raise ValueError(
                    "brush_masks are only supported for segmentation datasets"
                )
            raw_brush = (
                list(existing_ann.brush_masks or [])
                if (brush_masks is None and existing_ann)
                else []
            )
            clean_brush_masks = validate_brush_masks(
                raw_brush,
                valid_cls,
                item_width=item_w,
                item_height=item_h,
            )
        # Stable region ids are one annotation-wide namespace: a polygon and a
        # brush mask cannot share an id, including preserved existing brushes.
        validate_region_ids(clean_polys, clean_brush_masks)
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
        raster_w, raster_h = _seg_raster_dimensions(item, clean_brush_masks)
        await asyncio.to_thread(
            rasterize_polygons_to_mask,
            raster_w,
            raster_h,
            clean_polys,
            mpath,
            clean_brush_masks,
        )

    ann = Annotation(
        item_id=item.id,
        version=next_ver,
        source=source,
        model_hint=str(model_hint or "").strip()[:120],
        confidence=clean_confidence,
        author=normalize_actor(actor),
        boxes=clean_boxes,
        polygons=clean_polys,
        brush_masks=clean_brush_masks,
        mask_rel_path=mask_rel,
        mask_token=_mask_token_for(mask_rel),
        note=str(note or "").strip()[:500],
    )
    db.add(ann)
    await db.flush()

    item.current_annotation_id = ann.id
    item.annotation_version = next_ver
    if as_draft and keep_lock:
        item.lock_owner = normalize_actor(actor)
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
        item.reviewed_by = normalize_actor(actor)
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
            "brush_count": len(clean_brush_masks),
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
    blocked = await lock_conflict_response(
        db,
        item,
        actor=reviewer,
        session_id=session_id,
        now=now,
    )
    if blocked is not None:
        return blocked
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
    item.reviewed_by = normalize_actor(reviewer)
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
                "brush_count": len(a.brush_masks or []),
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
    # Rollback rewrites the current annotation and pushes the item back into
    # review, so it must never be able to alter an item already awaiting review
    # or approved. Report the protection guardrail before lock conflicts for
    # the same reason as submit_annotation.
    if item.status in PROTECTED_ANNOTATION_STATUSES:
        return await _annotation_protected_response(db, item)

    blocked = await lock_conflict_response(
        db,
        item,
        actor=actor,
        session_id=session_id,
        now=now,
    )
    if blocked is not None:
        return blocked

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

    valid_cls = _valid_class_ids(ds)
    item_w, item_h = _positive_item_dims(item)
    try:
        clean_brush_masks = validate_brush_masks(
            list(ann.brush_masks or []),
            valid_cls,
            item_width=item_w,
            item_height=item_h,
        )
        validate_region_ids(list(ann.polygons or []), clean_brush_masks)
    except (ValueError, TypeError) as exc:
        return 400, {"ok": False, "error": f"invalid_annotation: {exc}"}

    mask_rel = ""
    if ds.task_type == "seg":
        mask_rel = f"{ds.id}/masks/{item.split}/{item.token or item.id}_v{next_ver}.png"
        mpath = safe_resolve_under(Path(settings.datasets_dir), mask_rel)
        if mpath is None:
            return 400, {"ok": False, "error": "invalid_mask_path"}
        raster_w, raster_h = _seg_raster_dimensions(item, clean_brush_masks)
        await asyncio.to_thread(
            rasterize_polygons_to_mask,
            raster_w,
            raster_h,
            ann.polygons or [],
            mpath,
            clean_brush_masks,
        )

    new_ann = Annotation(
        item_id=item.id,
        version=next_ver,
        source="rollback",
        model_hint="",
        confidence=None,
        author=normalize_actor(actor),
        boxes=list(ann.boxes or []),
        polygons=list(ann.polygons or []),
        brush_masks=clean_brush_masks,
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
        detail={
            "from_version": target_version,
            "new_version": next_ver,
            "brush_count": len(clean_brush_masks),
        },
    )
    await db.commit()
    return 200, {
        "ok": True,
        "version": next_ver,
        "item": await _serialize_item(db, item),
    }
