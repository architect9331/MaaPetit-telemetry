"""Dataset CRUD, class configuration, list/status/split views and batch operations."""

from __future__ import annotations

from collections import Counter
from pathlib import Path
import random
from typing import Any

from sqlalchemy import delete, desc, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.base import utcnow
from app.db.models import Annotation, Dataset, DatasetItem, DatasetRelease
from app.services.auth_service import record_audit
from app.services.dataset_common import (
    DATASET_ID_RE,
    _annotations_by_item,
    _as_utc,
    _item_disk_paths,
    _still_referenced,
    _unlink_paths,
)
from app.services.dataset.locking import _check_lock_conflict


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
        for bm in ann.brush_masks or []:
            if isinstance(bm, dict) and "cls" in bm:
                referenced_ids.add(int(bm["cls"]))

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
