"""Dataset/sample exports, ZIP releases, and release lifecycle (build/list/delete)."""

from __future__ import annotations

import asyncio
from collections import Counter
import csv
from datetime import timedelta
import hashlib
import io
import json
import os
from pathlib import Path
import re
import tempfile
from typing import Any
import uuid
import yaml
import zipfile

from sqlalchemy import delete, desc, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import Settings
from app.core.security import safe_resolve_under
from app.db.base import utcnow
from app.db.models import Annotation, Dataset, DatasetItem, DatasetRelease, RawSample
from app.services.auth_service import record_audit
from app.services.dataset_common import _IN_CHUNK, _as_utc, _chunked, _unlink_paths
from app.services.imaging import format_yolo_txt


VALID_EXPORT_FORMATS: tuple[str, ...] = (
    "standard",
    "yolo_txt",
    "coco_json",
    "labels_only",
)


def _format_yolo_seg_txt(polygons: list[dict[str, Any]]) -> str:
    lines: list[str] = []
    for p in polygons:
        if not isinstance(p, dict):
            continue
        cls = int(p.get("cls", 0))
        pts = p.get("points") or []
        if len(pts) < 3:
            continue
        coords = " ".join(f"{float(x):.6f} {float(y):.6f}" for x, y in pts)
        lines.append(f"{cls} {coords}")
    return ("\n".join(lines) + "\n") if lines else ""


def _release_dict(rel_row: DatasetRelease, ds: Dataset | None = None) -> dict[str, Any]:
    out: dict[str, Any] = {
        "id": rel_row.id,
        "dataset_id": rel_row.dataset_id,
        "version_tag": rel_row.version_tag,
        "item_count": rel_row.item_count,
        "split_counts": rel_row.split_counts,
        "zip_filename": rel_row.zip_filename,
        "zip_sha256": rel_row.zip_sha256,
        "zip_size_bytes": rel_row.zip_size_bytes,
        "status": rel_row.status,
        "created_by": rel_row.created_by,
        "created_at": int(_as_utc(rel_row.created_at).timestamp()),
    }
    if ds is not None:
        out["dataset_name"] = ds.name
        out["task_type"] = ds.task_type
    return out


async def _collect_dataset_archive(
    db: AsyncSession,
    settings: Settings,
    ds: Dataset,
    *,
    export_format: str = "standard",
    include_statuses: list[str] | None = None,
    splits: list[str] | None = None,
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """Load everything needed for a dataset ZIP on the event loop; disk I/O happens in a worker thread."""
    fmt = export_format if export_format in VALID_EXPORT_FORMATS else "standard"
    statuses = [s.strip() for s in (include_statuses or ["approved"]) if s.strip()]
    split_filter = [s.strip() for s in (splits or []) if s.strip()]

    stmt = (
        select(DatasetItem)
        .where(DatasetItem.dataset_id == ds.id)
        .order_by(DatasetItem.id.asc())
    )
    if statuses:
        stmt = stmt.where(DatasetItem.status.in_(statuses))
    if split_filter:
        stmt = stmt.where(DatasetItem.split.in_(split_filter))
    export_items = list((await db.execute(stmt)).scalars().all())

    meta = {
        "id": ds.id,
        "name": ds.name,
        "task_type": ds.task_type,
        "classes": [dict(c) for c in (ds.classes or []) if isinstance(c, dict)],
        "export_format": fmt,
        "statuses": statuses,
        "splits": split_filter,
    }
    if not export_items:
        return meta, []

    ann_ids = [
        it.current_annotation_id for it in export_items if it.current_annotation_id
    ]
    ann_map: dict[int, Annotation] = {}
    if ann_ids:
        # Chunked: a large dataset would otherwise exceed PostgreSQL's 32767
        # bind-parameter limit for a single `IN (...)`.
        for chunk in _chunked(sorted(set(ann_ids)), _IN_CHUNK):
            ann_rows = (
                (await db.execute(select(Annotation).where(Annotation.id.in_(chunk))))
                .scalars()
                .all()
            )
            ann_map.update({a.id: a for a in ann_rows})

    entries: list[dict[str, Any]] = []
    ds_root = Path(settings.datasets_dir)
    used_names: dict[str, set[str]] = {}
    used_stems: dict[str, set[str]] = {}
    for it in export_items:
        img_path = safe_resolve_under(ds_root, it.rel_image_path)
        if fmt != "labels_only" and (img_path is None or not img_path.is_file()):
            continue
        ann = (
            ann_map.get(it.current_annotation_id) if it.current_annotation_id else None
        )
        mask_path: Path | None = None
        if (
            ds.task_type != "yolo"
            and fmt in ("standard", "labels_only")
            and ann
            and ann.mask_rel_path
        ):
            mpath = safe_resolve_under(ds_root, ann.mask_rel_path)
            if mpath is not None and mpath.is_file():
                mask_path = mpath
        # Archive member names must be unique per split, and so must their stems:
        # labels/masks are written as `<stem>.txt`/`<stem>.png`, so `x.png` and
        # `x.jpg` would collide on the label/mask member even though the image
        # member names differ.
        split_used = used_names.setdefault(it.split, set())
        split_stems = used_stems.setdefault(it.split, set())
        arc_name_p = Path(it.filename)
        arc_name = it.filename
        # Compare case-insensitively: `Img.png` and `img.jpg` are distinct members
        # on a case-sensitive filesystem but collide once unzipped on Windows/macOS.
        if arc_name.lower() in split_used or arc_name_p.stem.lower() in split_stems:
            arc_name = f"{arc_name_p.stem}__{it.token or it.id}{arc_name_p.suffix}"
        split_used.add(arc_name.lower())
        split_stems.add(Path(arc_name).stem.lower())
        entries.append(
            {
                "id": it.id,
                "filename": it.filename,
                "arc_name": arc_name,
                "split": it.split,
                "status": it.status,
                "width": int(it.width or 1280),
                "height": int(it.height or 720),
                "version": int(ann.version) if ann else 0,
                "author": ann.author if ann else "",
                "boxes": list(ann.boxes or []) if ann else [],
                "polys": list(ann.polygons or []) if ann else [],
                "image_path": img_path if fmt != "labels_only" else None,
                "mask_path": mask_path,
            }
        )
    return meta, entries


def _write_dataset_archive_to_zip_sync(
    zf: zipfile.ZipFile,
    meta: dict[str, Any],
    entries: list[dict[str, Any]],
    *,
    version_tag: str,
) -> tuple[int, dict[str, int]]:
    fmt = meta["export_format"]
    task_type = meta["task_type"]
    classes = meta["classes"]
    if not entries:
        return 0, {}

    split_counts: Counter[str] = Counter()
    summary_buf = io.StringIO()
    summary_writer = csv.writer(summary_buf)
    summary_writer.writerow(
        [
            "item_id",
            "filename",
            "split",
            "status",
            "width",
            "height",
            "version",
            "annotation_count",
            "author",
        ]
    )

    categories = [
        {
            "id": int(c["id"]),
            "name": str(c.get("name") or c.get("label") or c["id"]),
            "supercategory": "maapetit",
        }
        for c in classes
        if "id" in c
    ]
    coco_by_split: dict[str, dict[str, Any]] = {}
    ann_seq = 1

    for it in entries:
        split_counts[it["split"]] += 1
        img_path = it["image_path"]
        arc_name = it.get("arc_name") or it["filename"]
        if fmt != "labels_only" and img_path is not None:
            zf.write(img_path, arcname=f"images/{it['split']}/{arc_name}")

        stem = Path(arc_name).stem
        iw = it["width"]
        ih = it["height"]
        boxes = it["boxes"]
        polys = it["polys"]
        ann_count = len(boxes) if task_type == "yolo" else len(polys)
        summary_writer.writerow(
            [
                it["id"],
                arc_name,
                it["split"],
                it["status"],
                iw,
                ih,
                it["version"],
                ann_count,
                it["author"],
            ]
        )

        if fmt == "coco_json":
            sp_coco = coco_by_split.setdefault(
                it["split"],
                {"images": [], "annotations": [], "categories": categories},
            )
            sp_coco["images"].append(
                {
                    "id": it["id"],
                    "file_name": f"images/{it['split']}/{arc_name}",
                    "width": iw,
                    "height": ih,
                }
            )
            if task_type == "yolo":
                for b in boxes:
                    bw = float(b.get("w", 0)) * iw
                    bh = float(b.get("h", 0)) * ih
                    bx = float(b.get("cx", 0)) * iw - bw / 2
                    by = float(b.get("cy", 0)) * ih - bh / 2
                    sp_coco["annotations"].append(
                        {
                            "id": ann_seq,
                            "image_id": it["id"],
                            "category_id": int(b.get("cls", 0)),
                            "bbox": [
                                round(bx, 2),
                                round(by, 2),
                                round(bw, 2),
                                round(bh, 2),
                            ],
                            "area": round(max(0.0, bw * bh), 2),
                            "segmentation": [],
                            "iscrowd": 0,
                        }
                    )
                    ann_seq += 1
            else:
                for p in polys:
                    pts = p.get("points") or []
                    if len(pts) < 3:
                        continue
                    xs = [float(x) * iw for x, _ in pts]
                    ys = [float(y) * ih for _, y in pts]
                    min_x, max_x = min(xs), max(xs)
                    min_y, max_y = min(ys), max(ys)
                    flat_seg = [
                        round(coord, 2) for x, y in zip(xs, ys) for coord in (x, y)
                    ]
                    area = 0.5 * abs(
                        sum(
                            xs[k] * ys[(k + 1) % len(xs)]
                            - xs[(k + 1) % len(xs)] * ys[k]
                            for k in range(len(xs))
                        )
                    )
                    sp_coco["annotations"].append(
                        {
                            "id": ann_seq,
                            "image_id": it["id"],
                            "category_id": int(p.get("cls", 0)),
                            "bbox": [
                                round(min_x, 2),
                                round(min_y, 2),
                                round(max_x - min_x, 2),
                                round(max_y - min_y, 2),
                            ],
                            "area": round(area, 2),
                            "segmentation": [flat_seg],
                            "iscrowd": 0,
                        }
                    )
                    ann_seq += 1
        else:
            if task_type == "yolo":
                zf.writestr(f"labels/{it['split']}/{stem}.txt", format_yolo_txt(boxes))
            else:
                if fmt in ("yolo_txt", "labels_only"):
                    zf.writestr(
                        f"labels/{it['split']}/{stem}.txt", _format_yolo_seg_txt(polys)
                    )
                mask_path = it["mask_path"]
                if fmt in ("standard", "labels_only") and mask_path is not None:
                    zf.write(mask_path, arcname=f"masks/{it['split']}/{stem}.png")

    if fmt == "coco_json":
        for sp, payload in coco_by_split.items():
            zf.writestr(
                f"annotations/instances_{sp}.json",
                json.dumps(payload, ensure_ascii=False, indent=2) + "\n",
            )

    names_map = {
        int(c["id"]): str(c.get("name") or c.get("label") or c["id"])
        for c in classes
        if "id" in c
    }
    data_yaml = {
        "path": ".",
        "train": "images/train",
        "val": "images/val",
        "test": "images/test",
        "names": names_map,
    }
    zf.writestr(
        "data.yaml", yaml.safe_dump(data_yaml, allow_unicode=True, sort_keys=False)
    )
    zf.writestr("summary.csv", summary_buf.getvalue())
    manifest = {
        "id": meta["id"],
        "name": meta["name"],
        "version": version_tag,
        "export_format": fmt,
        "statuses": meta["statuses"],
        "task_type": task_type,
        "classes": classes,
        "splits": dict(split_counts),
        "total_items": sum(split_counts.values()),
    }
    zf.writestr(
        "manifest.json", json.dumps(manifest, ensure_ascii=False, indent=2) + "\n"
    )
    return sum(split_counts.values()), dict(split_counts)


async def _write_dataset_archive_file(
    db: AsyncSession,
    settings: Settings,
    ds: Dataset,
    zip_path: Path,
    *,
    version_tag: str,
    export_format: str = "standard",
    include_statuses: list[str] | None = None,
    splits: list[str] | None = None,
) -> tuple[int, dict[str, int]]:
    meta, entries = await _collect_dataset_archive(
        db,
        settings,
        ds,
        export_format=export_format,
        include_statuses=include_statuses,
        splits=splits,
    )
    if not entries:
        return 0, {}

    def _build() -> tuple[int, dict[str, int]]:
        with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
            return _write_dataset_archive_to_zip_sync(
                zf, meta, entries, version_tag=version_tag
            )

    return await asyncio.to_thread(_build)


def _sha256_file_and_size(path: Path) -> tuple[str, int]:
    """Stream-hash a file in 1 MiB chunks so large archives never load into memory."""
    h = hashlib.sha256()
    total = 0
    with path.open("rb") as fh:
        while chunk := fh.read(1024 * 1024):
            h.update(chunk)
            total += len(chunk)
    return h.hexdigest(), total


_RELEASE_BUILD_STALE_SECONDS = 30 * 60


async def _release_reservation_is_stale(db: AsyncSession, dup: DatasetRelease) -> bool:
    """Delete an abandoned `building` placeholder and report that its tag is free.

    Deletion is conditional on the row STILL being a stale `building` row: if a
    concurrent build already promoted it to `ready` after we read `dup`, we must
    not delete the live release (or free its tag for a second writer).
    """
    if dup.status != "building" or dup.created_at is None:
        return False
    if (
        _as_utc(dup.created_at) + timedelta(seconds=_RELEASE_BUILD_STALE_SECONDS)
    ) > utcnow():
        return False
    res = await db.execute(
        delete(DatasetRelease).where(
            DatasetRelease.id == dup.id,
            DatasetRelease.status == "building",
        )
    )
    await db.commit()
    return int(res.rowcount or 0) > 0


async def _discard_release_reservation(db: AsyncSession, rel_id: int) -> bool:
    """Best-effort removal of a `building` placeholder; never raises.

    Called on every failure path so a rejected build never leaves a tag blocked
    (or a phantom release row) behind. Takes the row id (not the ORM object) so a
    poisoned session can be rolled back first without depending on expired state.
    Returns True only when THIS call actually removed the reservation row.
    """
    rid = int(rel_id or 0)
    if not rid:
        return False
    try:
        await db.rollback()
    except Exception:
        pass
    try:
        row = await db.get(DatasetRelease, rid, populate_existing=True)
        if row is not None and row.status == "building":
            await db.delete(row)
            await db.commit()
            return True
    except Exception:
        try:
            await db.rollback()
        except Exception:
            pass
    return False


async def build_dataset_release(
    db: AsyncSession,
    settings: Settings,
    *,
    dataset_id: str,
    version_tag: str,
    export_format: str = "standard",
    include_statuses: list[str] | None = None,
    splits: list[str] | None = None,
    actor: str,
    actor_tier: str,
) -> tuple[int, dict[str, Any]]:
    ds = await db.get(Dataset, dataset_id.strip())
    if ds is None:
        return 404, {"ok": False, "error": "dataset_not_found"}
    vtag = re.sub(r"[^a-zA-Z0-9._-]", "", str(version_tag or "").strip())[:64]
    if not vtag:
        return 400, {"ok": False, "error": "invalid_version_tag"}

    # Keep the human-facing download name stable, but give the on-disk archive a
    # release-id suffix so a failed/superseded build can only ever clean up its
    # OWN file. The id is assigned by the DB insert below, so the path is filled
    # in after the reservation row exists.
    zip_filename = f"{ds.id}-{vtag}.zip"

    dup = (
        await db.execute(
            select(DatasetRelease).where(
                DatasetRelease.dataset_id == ds.id, DatasetRelease.version_tag == vtag
            )
        )
    ).scalar_one_or_none()
    if dup is not None and not await _release_reservation_is_stale(db, dup):
        return 409, {"ok": False, "error": "release_tag_already_exists"}

    # Claim the (dataset_id, version_tag) slot in the DB *before* touching the
    # archive on disk. The unique constraint is the arbiter: a second concurrent
    # request for the same tag fails the insert (-> 409) instead of silently
    # overwriting the winner's ZIP and only then blowing up on commit.
    rel_row = DatasetRelease(
        dataset_id=ds.id,
        version_tag=vtag,
        item_count=0,
        split_counts={},
        zip_filename=zip_filename,
        zip_rel_path="",
        zip_sha256="",
        zip_size_bytes=0,
        status="building",
        created_by=actor.lower(),
    )
    db.add(rel_row)
    try:
        await db.commit()
    except IntegrityError:
        await db.rollback()
        return 409, {"ok": False, "error": "release_tag_already_exists"}
    rel_id = int(rel_row.id)

    zip_rel_path = f"archives/{ds.id}-{vtag}-{rel_id}.zip"
    zip_path = safe_resolve_under(Path(settings.datasets_dir), zip_rel_path)
    if zip_path is None:
        await _discard_release_reservation(db, rel_id)
        return 400, {"ok": False, "error": "invalid_archive_path"}
    try:
        rel_row.zip_rel_path = zip_rel_path
        await db.commit()
        # Anything that fails before the build loop starts has no published file
        # yet, so the reservation must be released instead of lingering as a
        # `building` row until the stale-reclaim window.
        await asyncio.to_thread(zip_path.parent.mkdir, parents=True, exist_ok=True)
    except BaseException:
        await _discard_release_reservation(db, rel_id)
        raise

    # Build into a sibling temp file and publish with an atomic os.replace so a
    # concurrent reader (or a second concurrent release build) never observes a
    # half-written ZIP at the final path.
    tmp_path = (
        zip_path.parent / f".{zip_filename}.{os.getpid()}.{uuid.uuid4().hex[:8]}.tmp"
    )
    published = False
    try:
        total_cnt, split_counts = await _call_archive_writer(
            db,
            settings,
            ds,
            tmp_path,
            version_tag=vtag,
            export_format=export_format,
            include_statuses=include_statuses or ["approved"],
            splits=splits,
        )

        if total_cnt == 0:
            await asyncio.to_thread(tmp_path.unlink, missing_ok=True)
            await _discard_release_reservation(db, rel_id)
            return 400, {"ok": False, "error": "no_matching_items_for_export"}

        zsha, zsize = await asyncio.to_thread(_sha256_file_and_size, tmp_path)

        # Re-verify — under a row lock on PostgreSQL — that our reservation is
        # still the live `building` owner of this tag. End the read transaction
        # first so a concurrent stale-reclaim is visible on SQLite too.
        # A stale build that was reclaimed by a newer build must abort HERE,
        # before touching the shared archive path, so it can never overwrite
        # the newer ready ZIP.
        await db.commit()
        verify_stmt = select(DatasetRelease).where(DatasetRelease.id == rel_id)
        bind = db.get_bind()
        if bind is not None and bind.dialect.name == "postgresql":
            verify_stmt = verify_stmt.with_for_update()
        live_row = (
            await db.execute(verify_stmt.execution_options(populate_existing=True))
        ).scalar_one_or_none()
        if live_row is None or live_row.status != "building":
            await asyncio.to_thread(tmp_path.unlink, missing_ok=True)
            return 409, {"ok": False, "error": "release_build_superseded"}
        rel_row = live_row

        await asyncio.to_thread(os.replace, tmp_path, zip_path)
        published = True
    except BaseException:
        await asyncio.to_thread(tmp_path.unlink, missing_ok=True)
        await _discard_release_reservation(db, rel_id)
        raise

    rel_row.item_count = total_cnt
    rel_row.split_counts = split_counts
    rel_row.zip_sha256 = zsha
    rel_row.zip_size_bytes = zsize
    rel_row.status = "ready"
    try:
        await record_audit(
            db,
            actor=actor,
            actor_tier=actor_tier,
            category="dataset",
            action="build_dataset_release",
            target=f"{ds.id}:{vtag}",
            detail={
                "item_count": total_cnt,
                "zip_sha256": zsha,
                "export_format": export_format,
            },
        )
        await db.commit()
    except BaseException:
        # Clean our own archive BEFORE freeing the version tag. The path contains
        # this release id, so it can never alias a newer builder's ZIP; deleting
        # first also avoids a window where a reclaimer starts a new build while
        # the stale file is still being unlinked.
        if published:
            await _unlink_paths([zip_path])
        await _discard_release_reservation(db, rel_id)
        raise
    await db.refresh(rel_row)
    return 201, {"ok": True, "release": _release_dict(rel_row, ds)}


async def export_dataset_adhoc(
    db: AsyncSession,
    settings: Settings,
    *,
    dataset_id: str,
    export_format: str = "standard",
    include_statuses: list[str] | None = None,
    splits: list[str] | None = None,
    actor: str,
    actor_tier: str,
) -> tuple[int, Path | dict[str, Any], str]:
    ds = await db.get(Dataset, dataset_id.strip())
    if ds is None:
        return 404, {"ok": False, "error": "dataset_not_found"}, ""
    fmt = export_format if export_format in VALID_EXPORT_FORMATS else "standard"
    tmp_f = tempfile.NamedTemporaryFile(
        prefix="mp_ds_export_", suffix=".zip", delete=False
    )
    tmp_path = Path(tmp_f.name)
    tmp_f.close()
    try:
        total_cnt, split_counts = await _call_archive_writer(
            db,
            settings,
            ds,
            tmp_path,
            version_tag=f"adhoc-{fmt}",
            export_format=fmt,
            include_statuses=include_statuses or ["approved"],
            splits=splits,
        )
        if total_cnt == 0:
            await asyncio.to_thread(tmp_path.unlink, missing_ok=True)
            return 400, {"ok": False, "error": "no_matching_items_for_export"}, ""

        await record_audit(
            db,
            actor=actor,
            actor_tier=actor_tier,
            category="dataset",
            action="export_adhoc",
            target=ds.id,
            detail={"format": fmt, "items": total_cnt, "splits": split_counts},
            commit=True,
        )
        return 200, tmp_path, f"{ds.id}-{fmt}.zip"
    except BaseException:
        await asyncio.to_thread(tmp_path.unlink, missing_ok=True)
        raise


async def _lock_release_row(db: AsyncSession, rel_id: int) -> DatasetRelease | None:
    """Lock and freshly reload a DatasetRelease row (cross-tab delete/build race).

    Mirrors `_lock_item_row`: PostgreSQL takes a real row lock, while SQLite
    tests still get `populate_existing=True` so a stale identity-map object
    cannot hide a concurrent status change (e.g. building -> ready).
    """
    bind = db.get_bind()
    if bind is not None and bind.dialect.name == "postgresql":
        return (
            await db.execute(
                select(DatasetRelease)
                .where(DatasetRelease.id == rel_id)
                .with_for_update()
                .execution_options(populate_existing=True)
            )
        ).scalar_one_or_none()
    return await db.get(DatasetRelease, rel_id, populate_existing=True)


async def delete_dataset_release(
    db: AsyncSession,
    settings: Settings,
    *,
    dataset_id: str,
    release_id: int,
    actor: str,
    actor_tier: str,
) -> tuple[int, dict[str, Any]]:
    rel = await _lock_release_row(db, int(release_id))
    if rel is None or rel.dataset_id != dataset_id.strip():
        return 404, {"ok": False, "error": "release_not_found"}
    # A `building` row is an in-flight reservation, not a published release; it
    # is hidden everywhere else, so deleting it would race the builder and leave
    # an orphaned archive. The builder owns cleanup on failure.
    if rel.status == "building":
        return 409, {"ok": False, "error": "release_build_in_progress"}
    zpath = safe_resolve_under(Path(settings.datasets_dir), rel.zip_rel_path)
    tag = rel.version_tag
    await db.delete(rel)
    await record_audit(
        db,
        actor=actor,
        actor_tier=actor_tier,
        category="dataset",
        action="delete_release",
        target=f"{dataset_id}:{tag}",
    )
    # Commit first: a failed DB delete must never remove the archive of a release
    # that still exists. Only after the row is gone is the file unreachable.
    await db.commit()
    if zpath is not None and await asyncio.to_thread(zpath.is_file):
        await _unlink_paths([zpath])
    return 200, {"ok": True}


async def list_all_releases(
    db: AsyncSession, dataset_id: str = ""
) -> list[dict[str, Any]]:
    ds_map = {d.id: d for d in (await db.execute(select(Dataset))).scalars().all()}
    # `building` rows are in-flight reservations, not published releases: keep
    # them out of the listing so a half-built tag never shows up (or is offered
    # for download) while its ZIP is still being written.
    stmt = (
        select(DatasetRelease)
        .where(DatasetRelease.status != "building")
        .order_by(desc(DatasetRelease.id))
    )
    if dataset_id.strip():
        stmt = stmt.where(DatasetRelease.dataset_id == dataset_id.strip())
    rows = (await db.execute(stmt)).scalars().all()
    return [_release_dict(r, ds_map.get(r.dataset_id)) for r in rows]


async def export_samples_archive(
    db: AsyncSession,
    settings: Settings,
    *,
    fmt: str = "zip",
    triage_status: str = "",
    scene: str = "",
    lighting: str = "",
    tokens: list[str] | None = None,
    actor: str,
    actor_tier: str,
) -> tuple[int, Path | bytes | dict[str, Any], str]:
    stmt = select(RawSample).order_by(desc(RawSample.id))
    clean_toks = [t.strip() for t in (tokens or []) if t.strip()]
    if clean_toks:
        stmt = stmt.where(RawSample.token.in_(clean_toks))
    else:
        if triage_status:
            stmt = stmt.where(RawSample.triage_status == triage_status.strip())
        if scene:
            stmt = stmt.where(RawSample.scene == scene.strip())
        if lighting:
            stmt = stmt.where(RawSample.lighting == lighting.strip())
    rows = (await db.execute(stmt.limit(500))).scalars().all()
    if not rows:
        return 404, {"ok": False, "error": "no_matching_samples"}, ""

    csv_buf = io.StringIO()
    writer = csv.writer(csv_buf)
    writer.writerow(
        [
            "token",
            "scene",
            "event",
            "lighting",
            "version",
            "width",
            "height",
            "triage_status",
            "triage_by",
            "sha256",
        ]
    )
    for r in rows:
        writer.writerow(
            [
                r.token,
                r.scene,
                r.event,
                r.lighting,
                r.version,
                r.width,
                r.height,
                r.triage_status,
                r.triage_by,
                r.sha256,
            ]
        )

    await record_audit(
        db,
        actor=actor,
        actor_tier=actor_tier,
        category="curation",
        action="export_samples",
        target=f"fmt:{fmt}",
        detail={"count": len(rows), "triage_status": triage_status, "scene": scene},
        commit=True,
    )

    if fmt == "csv":
        return 200, csv_buf.getvalue().encode("utf-8"), "samples_manifest.csv"

    tmp_f = tempfile.NamedTemporaryFile(
        prefix="mp_samples_export_", suffix=".zip", delete=False
    )
    tmp_path = Path(tmp_f.name)
    tmp_f.close()
    csv_text = csv_buf.getvalue()
    manifest_text = (
        json.dumps(
            {
                "total_samples": len(rows),
                "triage_status": triage_status,
                "scene": scene,
                "lighting": lighting,
            },
            ensure_ascii=False,
            indent=2,
        )
        + "\n"
    )
    samples_root = Path(settings.samples_dir)
    zip_members: list[tuple[Path, str]] = []
    for r in rows:
        fpath = safe_resolve_under(samples_root, r.rel_path)
        if fpath is not None and fpath.is_file():
            zip_members.append(
                (fpath, f"images/{r.scene}/{r.token}{fpath.suffix.lower()}")
            )

    def _build_samples_zip() -> None:
        with zipfile.ZipFile(tmp_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
            zf.writestr("samples_manifest.csv", csv_text)
            zf.writestr("manifest.json", manifest_text)
            for src, arcname in zip_members:
                zf.write(src, arcname=arcname)

    try:
        await asyncio.to_thread(_build_samples_zip)
        return 200, tmp_path, "maapetit_samples.zip"
    except BaseException:
        await asyncio.to_thread(tmp_path.unlink, missing_ok=True)
        raise


async def _call_archive_writer(*args: Any, **kwargs: Any) -> tuple[int, dict[str, int]]:
    """Route through the facade so the historical test seam keeps working.

    Existing tests monkeypatch ``app.services.dataset_service._write_dataset_archive_file``;
    after the domain split the implementation lives here, so resolve the facade
    attribute dynamically at call time.
    """
    from app.services import dataset_service as facade

    writer = getattr(facade, "_write_dataset_archive_file", _write_dataset_archive_file)
    return await writer(*args, **kwargs)
