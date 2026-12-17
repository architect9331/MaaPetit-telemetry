"""Shared constants and ORM-free helpers for the dataset domain submodules."""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone
import hashlib
import math
from pathlib import Path
import re
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.security import safe_resolve_under
from app.db.models import Annotation, DatasetItem


DATASET_ID_RE = re.compile(r"^[a-z0-9_-]{2,40}$")

_IN_CHUNK = 500
# SQLAlchemy model primary keys are 32-bit integers on PostgreSQL (SERIAL /
# INTEGER); binding a Python int outside this range raises asyncpg DataError.
INT32_MIN = -2_147_483_648
INT32_MAX = 2_147_483_647


def _chunked(values: list[Any], size: int) -> list[list[Any]]:
    if size <= 0:
        size = 500
    return [values[i : i + size] for i in range(0, len(values), size)]


def _item_disk_paths(
    datasets_dir: Path | str, item: DatasetItem, ann_rows: list[Annotation]
) -> list[Path]:
    """Resolve every on-disk artifact owned by a dataset item (image + masks)."""
    root = Path(datasets_dir)
    out: list[Path] = []
    img = safe_resolve_under(root, item.rel_image_path)
    if img is not None:
        out.append(img)
    for ann in ann_rows:
        if not ann.mask_rel_path:
            continue
        mpath = safe_resolve_under(root, ann.mask_rel_path)
        if mpath is not None:
            out.append(mpath)
    return out


async def _still_referenced(
    db: AsyncSession, datasets_dir: Path | str, paths: list[Path]
) -> set[Path]:
    """Subset of `paths` still referenced by another item/annotation row.

    Guards against deleting a file that a surviving row points at (legacy data
    may have two items sharing one image path).
    """
    # `_item_disk_paths` hands back fully resolved paths, so the root must be
    # resolved too — otherwise `relative_to` raises for every path and the guard
    # silently returns an empty set (i.e. it stops protecting shared files).
    root = Path(datasets_dir).resolve()
    rel_to_path: dict[str, Path] = {}
    for p in paths:
        try:
            rel_to_path[str(p.relative_to(root)).replace("\\", "/")] = p
        except ValueError:
            continue
    if not rel_to_path:
        return set()

    keys = list(rel_to_path)
    referenced: set[Path] = set()
    for chunk in _chunked(keys, _IN_CHUNK):
        item_rows = (
            (
                await db.execute(
                    select(DatasetItem.rel_image_path).where(
                        DatasetItem.rel_image_path.in_(chunk)
                    )
                )
            )
            .scalars()
            .all()
        )
        ann_rows = (
            (
                await db.execute(
                    select(Annotation.mask_rel_path).where(
                        Annotation.mask_rel_path.in_(chunk)
                    )
                )
            )
            .scalars()
            .all()
        )
        for rel in list(item_rows) + list(ann_rows):
            p = rel_to_path.get(str(rel))
            if p is not None:
                referenced.add(p)
    return referenced


async def _annotations_by_item(
    db: AsyncSession, item_ids: list[int]
) -> dict[int, list[Annotation]]:
    """Load all annotations for the given items, grouped by item id."""
    out: dict[int, list[Annotation]] = {}
    if not item_ids:
        return out
    for chunk in _chunked(item_ids, _IN_CHUNK):
        rows = (
            (await db.execute(select(Annotation).where(Annotation.item_id.in_(chunk))))
            .scalars()
            .all()
        )
        for a in rows:
            out.setdefault(int(a.item_id), []).append(a)
    return out


async def _unlink_paths(paths: list[Path]) -> int:
    """Best-effort delete of disk artifacts; never raises."""

    def _run() -> int:
        removed = 0
        for p in paths:
            try:
                if p.is_file():
                    p.unlink()
                    removed += 1
            except OSError:
                continue
        return removed

    return await asyncio.to_thread(_run)


def _mask_token_for(rel_path: str) -> str:
    if not rel_path:
        return ""
    return hashlib.sha256(rel_path.encode("utf-8")).hexdigest()[:22]


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def _clean_unit_confidence(value: Any, *, label: str = "confidence") -> float | None:
    """Validate an optional machine confidence: finite, non-bool, within [0, 1]."""
    if value is None:
        return None
    if isinstance(value, bool):
        raise ValueError(f"{label} must be numeric")
    try:
        v = float(value)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"{label} must be numeric") from exc
    if not math.isfinite(v) or not (0.0 <= v <= 1.0):
        raise ValueError(f"{label} must be a finite number in [0,1]")
    return v


def _as_utc(dt: datetime) -> datetime:
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)
