"""Dataset item serialization, list queries, file resolution and locate support."""

from __future__ import annotations

from pathlib import Path
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import Settings
from app.core.security import safe_resolve_under
from app.db.base import utcnow
from app.db.models import Annotation, Dataset, DatasetItem
from app.services.dataset_common import (
    INT32_MAX,
    _IN_CHUNK,
    _chunked,
)
from app.services.dataset.datasets import _dataset_dict
from app.services.dataset.leases import (
    _serialize_item_payload,
    available_lock_condition,
)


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
    locate_item_id: int | None = None,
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
        conds.append(
            available_lock_condition(
                actor=actor,
                session_id=client_session_id,
                now=utcnow(),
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

    locate: dict[str, Any] | None = None
    if locate_item_id is not None:
        target_id = int(locate_item_id)
        found = False
        index: int | None = None
        # DatasetItem.id is a 32-bit integer on PostgreSQL: skip id probes that
        # cannot match any row instead of binding an out-of-range value.
        if 0 < target_id <= INT32_MAX:
            matched_id = (
                await db.execute(
                    select(DatasetItem.id).where(
                        *conds, DatasetItem.id == target_id
                    )
                )
            ).scalar_one_or_none()
            if matched_id is not None:
                found = True
                before = (
                    await db.execute(
                        select(func.count(DatasetItem.id)).where(
                            *conds, DatasetItem.id < target_id
                        )
                    )
                ).scalar_one()
                index = int(before or 0)
        locate = {
            "item_id": target_id,
            "found": found,
            "index": index,
            "offset": (index // limit) * limit if index is not None else None,
            "page": index // limit if index is not None else None,
            "limit": limit,
            "total_matched": total_matched,
        }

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
    payload: dict[str, Any] = {
        "ok": True,
        "dataset": _dataset_dict(ds, all_status_counts, split_counts=all_split_counts),
        "total_all": total_all,
        "total_matched": total_matched,
        "offset": offset,
        "limit": limit,
        "items": page,
    }
    if locate is not None:
        payload["locate"] = locate
    return 200, payload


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
