"""Legacy v2 datasets_dir manifest import (files/images/hashes off the event loop)."""

from __future__ import annotations

import asyncio
import hashlib
import json
from pathlib import Path
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import Settings
from app.core.security import safe_resolve_under
from app.db.base import utcnow
from app.db.models import Annotation, Dataset, DatasetItem, DatasetRelease
from app.services.dataset_common import DATASET_ID_RE, _mask_token_for, _sha256_file
from app.services.imaging import inspect_image_and_phash, parse_yolo_txt


def _read_legacy_manifest(root: Path) -> list[dict[str, Any]] | None:
    """Read the legacy manifest (pure file I/O; safe to run in a worker thread)."""
    manifest_path = safe_resolve_under(root, "manifest.json")
    if manifest_path is None or not manifest_path.is_file():
        return None
    raw = json.loads(manifest_path.read_text(encoding="utf-8"))
    ds_list = raw.get("datasets") if isinstance(raw, dict) else []
    if not isinstance(ds_list, list):
        return None
    return [entry for entry in ds_list if isinstance(entry, dict)]


def _scan_legacy_images(root: Path, ds_id: str) -> list[tuple[str, str, str]] | None:
    """List legacy image files as `(split, filename, rel_path)` without touching the DB."""
    ds_root = safe_resolve_under(root, ds_id)
    if ds_root is None or not ds_root.is_dir():
        return None
    out: list[tuple[str, str, str]] = []
    img_root = safe_resolve_under(root, f"{ds_id}/images")
    if img_root is not None and img_root.is_dir():
        for split_dir in sorted(img_root.iterdir()):
            split_checked = safe_resolve_under(root, f"{ds_id}/images/{split_dir.name}")
            if split_checked is None or not split_checked.is_dir():
                continue
            split = split_dir.name
            for img_f in sorted(split_checked.iterdir()):
                img_checked = safe_resolve_under(
                    root, f"{ds_id}/images/{split}/{img_f.name}"
                )
                if (
                    img_checked is None
                    or not img_checked.is_file()
                    or img_checked.suffix.lower() not in (".jpg", ".jpeg", ".png")
                ):
                    continue
                out.append((split, img_f.name, f"{ds_id}/images/{split}/{img_f.name}"))
    return out


def _probe_legacy_item(
    root: Path,
    ds_id: str,
    split: str,
    filename: str,
    task_type: str,
) -> tuple[int, int, str, list[dict[str, Any]], str] | None:
    """Decode/hash one legacy image and read its label/mask (no ORM; thread-safe)."""
    rel_img = f"{ds_id}/images/{split}/{filename}"
    img_f = safe_resolve_under(root, rel_img)
    if img_f is None or not img_f.is_file():
        return None
    width, height, sha, _ = inspect_image_and_phash(img_f)
    boxes: list[dict[str, Any]] = []
    mask_rel = ""
    if task_type == "yolo":
        lbl_f = safe_resolve_under(
            root, f"{ds_id}/labels/{split}/{Path(filename).stem}.txt"
        )
        if lbl_f is not None and lbl_f.is_file():
            try:
                boxes = parse_yolo_txt(
                    lbl_f.read_text(encoding="utf-8", errors="replace")
                )
            except ValueError:
                # One corrupt label file must not abort the whole migration; the
                # image still gets imported (without boxes) for later curation.
                boxes = []
    else:
        m_f = safe_resolve_under(
            root, f"{ds_id}/masks/{split}/{Path(filename).stem}.png"
        )
        if m_f is not None and m_f.is_file():
            mask_rel = f"{ds_id}/masks/{split}/{m_f.name}"
    return width, height, sha, boxes, mask_rel


def _probe_legacy_archive(
    root: Path, ds_id: str, zname: str, sha_hint: str
) -> tuple[int, str] | None:
    """Stat/hash a legacy archive (pure file I/O; thread-safe)."""
    zpath = safe_resolve_under(root, f"archives/{zname}")
    if zpath is None or not zpath.is_file():
        return None
    return zpath.stat().st_size, str(sha_hint or _sha256_file(zpath))


async def import_legacy_datasets(
    db: AsyncSession, settings: Settings, *, actor: str = "system"
) -> dict[str, Any]:
    """Import legacy `datasets_dir/manifest.json` datasets, items, labels/masks, and archives into PG.

    Disk walking, image decoding, label parsing and hashing are pushed to worker
    threads; the AsyncSession never crosses a thread boundary.
    """
    root = Path(settings.datasets_dir)
    ds_list = await asyncio.to_thread(_read_legacy_manifest, root)
    if ds_list is None:
        return {"ok": True, "available": False, "datasets": 0, "items": 0}

    imported_ds = 0
    imported_items = 0
    for entry in ds_list:
        ds_id = str(entry.get("id") or "").strip()
        if not DATASET_ID_RE.match(ds_id):
            continue
        scanned = await asyncio.to_thread(_scan_legacy_images, root, ds_id)
        if scanned is None:
            continue
        task_type = str(entry.get("task_type") or "seg")
        if task_type not in ("yolo", "seg"):
            task_type = "seg"
        ds = await db.get(Dataset, ds_id)
        if ds is None:
            ds = Dataset(
                id=ds_id,
                name=str(entry.get("name") or ds_id),
                description=str(entry.get("description") or ""),
                task_type=task_type,
                classes=entry.get("classes") or [],
                created_by=actor,
            )
            db.add(ds)
            imported_ds += 1
            await db.flush()

        for split, filename, rel_img in scanned:
            tok = hashlib.sha256(rel_img.encode("utf-8")).hexdigest()[:22]
            exists = (
                await db.execute(select(DatasetItem.id).where(DatasetItem.token == tok))
            ).scalar_one_or_none()
            if exists is not None:
                continue
            probed = await asyncio.to_thread(
                _probe_legacy_item, root, ds_id, split, filename, task_type
            )
            if probed is None:
                continue
            width, height, sha, boxes, mask_rel = probed
            item = DatasetItem(
                dataset_id=ds_id,
                token=tok,
                filename=filename,
                rel_image_path=rel_img,
                sha256=sha,
                width=width,
                height=height,
                split=split,
                status="approved",
                reviewed_by=actor,
                reviewed_at=utcnow(),
            )
            db.add(item)
            await db.flush()

            ann = Annotation(
                item_id=item.id,
                version=1,
                source="import",
                author=actor,
                boxes=boxes,
                polygons=[],
                mask_rel_path=mask_rel,
                mask_token=_mask_token_for(mask_rel),
            )
            db.add(ann)
            await db.flush()
            item.current_annotation_id = ann.id
            item.annotation_version = 1
            imported_items += 1

        zname = str(entry.get("zip_filename") or f"{ds_id}.zip")
        if zname != Path(zname).name or zname in (".", ".."):
            zname = f"{ds_id}.zip"
        existing_rel = (
            await db.execute(
                select(DatasetRelease).where(
                    DatasetRelease.dataset_id == ds_id,
                    DatasetRelease.version_tag == "legacy-v1",
                )
            )
        ).scalar_one_or_none()
        if existing_rel is None:
            probed_archive = await asyncio.to_thread(
                _probe_legacy_archive,
                root,
                ds_id,
                zname,
                str(entry.get("zip_sha256") or ""),
            )
            if probed_archive is not None:
                zsize, zsha = probed_archive
                db.add(
                    DatasetRelease(
                        dataset_id=ds_id,
                        version_tag="legacy-v1",
                        item_count=int(entry.get("total_items") or 0),
                        split_counts=entry.get("splits") or {},
                        zip_filename=zname,
                        zip_rel_path=f"archives/{zname}",
                        zip_sha256=zsha,
                        zip_size_bytes=zsize,
                        status="ready",
                        created_by=actor,
                    )
                )
    await db.commit()
    return {
        "ok": True,
        "available": True,
        "datasets": imported_ds,
        "items": imported_items,
    }
