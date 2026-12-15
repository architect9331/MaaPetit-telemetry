"""Sample curation, dataset management, collaborative annotation locking, review & ZIP release service."""

from __future__ import annotations

import asyncio
from collections import Counter, defaultdict
import csv
from datetime import datetime, timedelta, timezone
import hashlib
import io
import json
import math
import os
from pathlib import Path
import random
import re
import shutil
import tempfile
from typing import Any
import uuid
import yaml
import zipfile

from sqlalchemy import case, delete, desc, func, or_, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import Settings
from app.core.security import safe_resolve_under
from app.db.base import utcnow
from app.db.models import (
    Annotation,
    Dataset,
    DatasetItem,
    DatasetRelease,
    OfficialRelease,
    RawSample,
)
from app.services.auth_service import record_audit
from app.services.github_service import normalize_version
from app.services.imaging import (
    format_yolo_txt,
    hamming_distance_hex,
    inspect_image_and_phash,
    parse_yolo_txt,
    rasterize_polygons_to_mask,
    validate_polygons,
    validate_yolo_boxes,
)

DATASET_ID_RE = re.compile(r"^[a-z0-9_-]{2,40}$")
_SAMPLE_NAME_RE = re.compile(
    r"^(?P<ts>\d{8}-\d{6})_v(?P<ver>[^_]+)_(?P<client>[0-9a-fA-F]+)_(?P<hash>[0-9a-fA-F]+)\.(?P<ext>jpg|jpeg|png)$"
)

EVENT_LABELS: dict[str, tuple[str, str]] = {
    "startup_ocean": ("海岸启动采样", "coastal"),
    "lighting_shift": ("光照时段切换", "coastal"),
    "gold_fish": ("海岸金边鱼影", "coastal"),
    "reticle_hit": ("抛竿瞄准命中", "coastal"),
    "reticle_miss": ("抛竿瞄准未中", "coastal"),
    "reticle_timeout": ("瞄准超时取消", "coastal"),
    "ocean_not_found": ("未找到海面/白线", "coastal"),
    "turnaround": ("海岸/路线掉头", "coastal"),
    "inland_startup": ("鱼塘启动采样", "inland_lake"),
    "inland_reticle_miss": ("鱼塘瞄准未中", "inland_lake"),
    "inland_reticle_hit": ("鱼塘瞄准命中", "inland_lake"),
    "inland_line_lost": ("鱼塘丢白线", "inland_lake"),
    "inland_gold_fish": ("鱼塘金边鱼影", "inland_lake"),
    "bazaar_startup": ("街市绕桥启动", "bazaar_bridge"),
    "bazaar_gold_fish": ("街市金边鱼影", "bazaar_bridge"),
    "bazaar_pose_lost": ("街市桥位丢失", "bazaar_bridge"),
    "bazaar_cast_escape": ("街市抛竿逃脱", "bazaar_bridge"),
    "tree_startup": ("砍树白线启动", "tree_chopping"),
    "tree_line_lost": ("砍树白线丢失", "tree_chopping"),
}

SCENE_LABELS: dict[str, str] = {
    "coastal": "海岸巡逻钓鱼",
    "inland_lake": "鱼塘自动钓鱼",
    "bazaar_bridge": "星空街市绕桥",
    "tree_chopping": "自动砍树白线",
    "other": "其他场景",
}

LIGHTING_LABELS: dict[str, str] = {
    "day_bright": "白天明亮",
    "day_overcast": "白天阴天",
    "sunset_warm": "黄昏暖光",
    "dusk_cool": "傍晚冷光",
    "night_dark": "夜间暗光",
    "night_blue": "夜间蓝光",
    "unknown": "未分类光照",
}

ALLOWED_META_KEYS = (
    "mode",
    "sub_event",
    "line_detector",
    "seg_backend",
    "ai_conf",
    "bite_outcome",
    "cancel_reason",
    "frame_kind",
    "lighting_hint",
)


# PostgreSQL allows at most 32767 bind parameters per statement, so large
# `IN (...)` lists must be split into chunks.
_IN_CHUNK = 500


def _chunked(values: list[Any], size: int) -> list[list[Any]]:
    if size <= 0:
        size = 500
    return [values[i : i + size] for i in range(0, len(values), size)]


def _item_disk_paths(datasets_dir: Path | str, item: DatasetItem, ann_rows: list[Annotation]) -> list[Path]:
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


async def _still_referenced(db: AsyncSession, datasets_dir: Path | str, paths: list[Path]) -> set[Path]:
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
            await db.execute(select(DatasetItem.rel_image_path).where(DatasetItem.rel_image_path.in_(chunk)))
        ).scalars().all()
        ann_rows = (
            await db.execute(select(Annotation.mask_rel_path).where(Annotation.mask_rel_path.in_(chunk)))
        ).scalars().all()
        for rel in list(item_rows) + list(ann_rows):
            p = rel_to_path.get(str(rel))
            if p is not None:
                referenced.add(p)
    return referenced


async def _annotations_by_item(db: AsyncSession, item_ids: list[int]) -> dict[int, list[Annotation]]:
    """Load all annotations for the given items, grouped by item id."""
    out: dict[int, list[Annotation]] = {}
    if not item_ids:
        return out
    for chunk in _chunked(item_ids, _IN_CHUNK):
        rows = (
            await db.execute(select(Annotation).where(Annotation.item_id.in_(chunk)))
        ).scalars().all()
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


def _parse_sample_ts(raw: str) -> datetime | None:
    if len(raw) == 15 and raw[8] == "-":
        try:
            return datetime.strptime(raw, "%Y%m%d-%H%M%S").replace(tzinfo=timezone.utc)
        except ValueError:
            return None
    return None


def _sample_dict(s: RawSample) -> dict[str, Any]:
    ev_label, _ = EVENT_LABELS.get(s.event, (s.event, s.scene))
    return {
        "id": s.token,
        "sample_id": s.id,
        "event": s.event,
        "event_label": ev_label,
        "scene": s.scene,
        "scene_label": SCENE_LABELS.get(s.scene, s.scene),
        "lighting": s.lighting,
        "lighting_label": LIGHTING_LABELS.get(s.lighting, s.lighting),
        "version": s.version,
        "ts": s.captured_at.strftime("%Y-%m-%d %H:%M:%S") if s.captured_at else "",
        "width": s.width,
        "height": s.height,
        "size_kb": round(s.size_bytes / 1024.0, 1),
        "sha256": s.sha256,
        "phash": s.phash,
        "meta": s.meta,
        "triage_status": s.triage_status,
        "triage_source": s.triage_source,
        "triage_by": s.triage_by,
        "triage_note": s.triage_note,
        "triage_confidence": s.triage_confidence,
    }


def _probe_sample_file(fpath: Path) -> tuple[int, int, str, str, int]:
    """Read+decode one sample image off the event loop.

    Returns `(width, height, sha256, phash, size_bytes)`. Pure filesystem/Pillow
    work on a plain `Path`, so it is safe to hand to `asyncio.to_thread` (no ORM
    object or session is touched here).
    """
    width, height, sha, phash = inspect_image_and_phash(fpath)
    return width, height, sha, phash, fpath.stat().st_size


async def sync_samples_dir(db: AsyncSession, settings: Settings) -> dict[str, Any]:
    """Incrementally ingest UID-masked images under `samples_dir` into `raw_samples`."""
    root = Path(settings.samples_dir)
    if not root.is_dir():
        return {"ok": True, "available": False, "inserted": 0, "scanned": 0}

    existing_rel = {
        r[0] for r in (await db.execute(select(RawSample.rel_path))).all()
    }
    inserted = 0
    scanned = 0
    for event_dir in sorted(root.iterdir()):
        if not event_dir.is_dir():
            continue
        event = event_dir.name
        _, default_scene = EVENT_LABELS.get(event, (event, "other"))
        for light_dir in sorted(event_dir.iterdir()):
            if not light_dir.is_dir():
                continue
            lighting = light_dir.name
            for fpath in sorted(light_dir.iterdir()):
                if not fpath.is_file() or fpath.suffix.lower() not in (".jpg", ".jpeg", ".png"):
                    continue
                scanned += 1
                rel = f"{event}/{lighting}/{fpath.name}"
                if rel in existing_rel:
                    continue
                token = hashlib.sha256(rel.encode("utf-8")).hexdigest()[:20]
                m = _SAMPLE_NAME_RE.match(fpath.name)
                ts_raw = m.group("ts") if m else ""
                version = m.group("ver") if m else ""
                width, height, sha, phash, size_bytes = await asyncio.to_thread(_probe_sample_file, fpath)

                meta: dict[str, Any] = {}
                sidecar = fpath.with_suffix(".json")
                if sidecar.is_file():
                    try:
                        raw_meta = json.loads(sidecar.read_text(encoding="utf-8", errors="replace"))
                        if isinstance(raw_meta, dict):
                            for mk in ALLOWED_META_KEYS:
                                if mk in raw_meta and raw_meta[mk] not in (None, ""):
                                    meta[mk] = raw_meta[mk]
                    except Exception:
                        pass

                scene = str(meta.get("mode") or default_scene)
                if scene not in SCENE_LABELS:
                    scene = default_scene

                db.add(
                    RawSample(
                        token=token,
                        rel_path=rel,
                        sha256=sha,
                        phash=phash,
                        width=width,
                        height=height,
                        size_bytes=size_bytes,
                        scene=scene,
                        event=event,
                        lighting=lighting,
                        version=version,
                        captured_at=_parse_sample_ts(ts_raw),
                        meta=meta,
                        triage_status="pending",
                    )
                )
                existing_rel.add(rel)
                inserted += 1

    if inserted:
        await db.commit()
    return {"ok": True, "available": True, "scanned": scanned, "inserted": inserted}


async def query_samples(
    db: AsyncSession,
    *,
    scene: str = "",
    event: str = "",
    lighting: str = "",
    version: str = "",
    triage_status: str = "",
    include_unreleased: bool = False,
    exclude_quarantine: bool = False,
    offset: int = 0,
    limit: int = 36,
) -> dict[str, Any]:
    base_conds: list[Any] = []
    if exclude_quarantine:
        base_conds.append(RawSample.triage_status != "quarantine")
    if not include_unreleased:
        official = {
            normalize_version(str(v or "")).lower()
            for v in (await db.execute(select(OfficialRelease.version))).scalars().all()
            if str(v or "").strip()
        }
        if official:
            base_conds.append(
                or_(
                    RawSample.version == "",
                    func.lower(func.ltrim(func.trim(RawSample.version), "vV")).in_(official),
                )
            )

    async def _facet_counts(col: Any) -> Counter[str]:
        rows = (
            await db.execute(select(col, func.count(RawSample.id)).where(*base_conds).group_by(col))
        ).all()
        return Counter({str(k or ""): int(c) for k, c in rows})

    scene_f = await _facet_counts(RawSample.scene)
    event_f = await _facet_counts(RawSample.event)
    light_f = await _facet_counts(RawSample.lighting)
    ver_f = Counter({k: v for k, v in (await _facet_counts(RawSample.version)).items() if k})
    triage_f = await _facet_counts(RawSample.triage_status)
    total_all = int(
        (await db.execute(select(func.count(RawSample.id)).where(*base_conds))).scalar_one() or 0
    )

    conds = list(base_conds)
    if scene:
        conds.append(RawSample.scene == scene)
    if event:
        conds.append(RawSample.event == event)
    if lighting:
        conds.append(RawSample.lighting == lighting)
    if version:
        conds.append(RawSample.version == version)
    if triage_status:
        conds.append(RawSample.triage_status == triage_status)

    total_matched = int(
        (await db.execute(select(func.count(RawSample.id)).where(*conds))).scalar_one() or 0
    )
    offset = max(0, int(offset))
    limit = max(1, min(72, int(limit)))
    rows = (
        await db.execute(
            select(RawSample)
            .where(*conds)
            .order_by(desc(RawSample.captured_at), desc(RawSample.id))
            .offset(offset)
            .limit(limit)
        )
    ).scalars().all()
    page = [_sample_dict(r) for r in rows]

    return {
        "total_all": total_all,
        "total_matched": total_matched,
        "offset": offset,
        "limit": limit,
        "facets": {
            "scenes": [{"id": k, "label": SCENE_LABELS.get(k, k), "count": c} for k, c in scene_f.most_common()],
            "events": [
                {
                    "id": k,
                    "label": EVENT_LABELS.get(k, (k, "other"))[0],
                    "scene": EVENT_LABELS.get(k, (k, "other"))[1],
                    "count": c,
                }
                for k, c in event_f.most_common()
            ],
            "lighting": [{"id": k, "label": LIGHTING_LABELS.get(k, k), "count": c} for k, c in light_f.most_common()],
            "versions": [{"id": k, "count": c} for k, c in ver_f.most_common(12)],
            "triage_statuses": [{"id": k, "count": c} for k, c in triage_f.most_common()],
        },
        "items": page,
    }


def _phash_blocks(phash: str, blocks: int) -> list[str]:
    """Split a 16-hex (64-bit) dHash into `blocks` disjoint, non-empty bit groups.

    The pigeonhole LSH guarantee needs the groups to *partition* all 64 bits
    into `blocks` non-empty slices: a 16-hex slice is at most 16 groups, so a
    string-based split produced an empty trailing group for `blocks = 17`
    (`max_hamming=16`), which every sample shares — collapsing the candidate set
    to the whole corpus. Splitting on bit boundaries keeps each group non-empty
    for every supported threshold, so the guarantee holds at `max_hamming=16` too.
    """
    if blocks <= 1:
        return [phash]
    if len(phash) != 16:
        return [phash]
    try:
        value = int(phash, 16)
    except ValueError:
        return [phash]
    n_groups = min(int(blocks), 64)
    out: list[str] = []
    for i in range(n_groups):
        lo = (i * 64) // n_groups
        hi = ((i + 1) * 64) // n_groups
        width = hi - lo
        group = (value >> lo) & ((1 << width) - 1)
        out.append(f"{group:0{(width + 3) // 4}x}")
    return out


def _find_near_duplicate_groups(
    records: list[tuple[int, str, str, dict[str, Any]]],
    *,
    max_hamming: int,
    limit: int,
) -> list[dict[str, Any]]:
    """Near-duplicate dHash clustering via pigeonhole LSH bucketing.

    `records` are plain `(sample_id, phash, sha256, serialized_sample)` tuples so
    nothing ORM-bound crosses the thread boundary. Splitting the 64-bit dHash into
    `max_hamming + 1` disjoint blocks guarantees that any pair within
    `max_hamming` bits shares at least one block exactly, so only same-block pairs
    are compared instead of the full O(N^2) matrix.
    """
    if not records or limit <= 0:
        return []
    h = max(0, min(16, int(max_hamming)))
    n_blocks = h + 1

    buckets: dict[tuple[int, str], list[int]] = defaultdict(list)
    by_id: dict[int, tuple[int, str, str, dict[str, Any]]] = {}
    keys_by_id: dict[int, list[tuple[int, str]]] = {}
    for rec in records:
        sid, ph, _sha, _payload = rec
        by_id[sid] = rec
        keys = [(bi, blk) for bi, blk in enumerate(_phash_blocks(ph, n_blocks))]
        keys_by_id[sid] = keys
        for key in keys:
            buckets[key].append(sid)

    clusters: list[dict[str, Any]] = []
    seen_ids: set[int] = set()
    for rec in records:
        sid, ph, sha, _payload = rec
        if sid in seen_ids or not ph:
            continue
        candidate_ids: set[int] = set()
        for key in keys_by_id[sid]:
            for other_id in buckets.get(key, ()):
                if other_id != sid and other_id not in seen_ids:
                    candidate_ids.add(other_id)
        if not candidate_ids:
            continue
        group = [rec]
        for other_id in sorted(candidate_ids):
            other = by_id[other_id]
            if not other[1] or sha == other[2]:
                continue
            if hamming_distance_hex(ph, other[1]) <= h:
                group.append(other)
                seen_ids.add(other_id)
        if len(group) > 1:
            seen_ids.add(sid)
            clusters.append({
                "kind": "near_phash",
                "anchor_phash": ph,
                "samples": [g[3] for g in group],
            })
        if len(clusters) >= limit:
            break
    return clusters


async def find_sample_duplicates(
    db: AsyncSession,
    *,
    max_hamming: int = 4,
    limit: int = 50,
) -> dict[str, Any]:
    rows = (
        await db.execute(select(RawSample).where(RawSample.triage_status != "discard").order_by(RawSample.id.asc()))
    ).scalars().all()
    exact_groups: dict[str, list[RawSample]] = {}
    for r in rows:
        if r.sha256:
            exact_groups.setdefault(r.sha256, []).append(r)

    exact_clusters = [
        {"kind": "exact_sha256", "sha256": k, "samples": [_sample_dict(s) for s in grp]}
        for k, grp in exact_groups.items()
        if len(grp) > 1
    ]

    # The pairwise dHash comparison is pure CPU: keep it off the event loop.
    # Serialize rows first so no ORM-bound object crosses the thread boundary.
    near_records = [
        (int(r.id), (r.phash or "").strip().lower(), r.sha256 or "", _sample_dict(r))
        for r in rows
        if len((r.phash or "").strip()) == 16
    ]
    near_clusters = await asyncio.to_thread(
        _find_near_duplicate_groups, near_records, max_hamming=max_hamming, limit=limit
    )

    return {
        "exact_duplicate_groups": exact_clusters[:limit],
        "near_duplicate_groups": near_clusters,
    }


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


def _triage_guard(
    sample: RawSample,
    *,
    status: str,
    source: str,
    actor_tier: str,
    allow_quarantine_restore: bool,
) -> tuple[int, dict[str, Any]] | None:
    """Human-in-the-loop guardrails for sample triage.

    - AI agents may never overwrite a decision a human already made.
    - Quarantined samples (potentially containing PII/UIDs) may only be changed
      by the Owner or by an explicit restore path.
    """
    is_owner = str(actor_tier or "").strip().lower() == "owner"
    if source == "ai_mcp" and sample.triage_source == "human":
        return 409, {"ok": False, "error": "human_triage_protected"}
    if sample.triage_status == "quarantine" and not (allow_quarantine_restore or is_owner):
        return 403, {"ok": False, "error": "quarantine_owner_only"}
    return None


async def triage_sample(
    db: AsyncSession,
    *,
    token: str,
    status: str,
    actor: str,
    actor_tier: str,
    source: str = "human",
    note: str = "",
    confidence: float | None = None,
    allow_quarantine_restore: bool = False,
) -> tuple[int, dict[str, Any]]:
    if status not in ("pending", "keep", "discard", "quarantine"):
        return 400, {"ok": False, "error": "invalid_triage_status"}
    clean_source = str(source or "human").strip() or "human"
    try:
        clean_confidence = _clean_unit_confidence(confidence)
    except ValueError:
        return 400, {"ok": False, "error": "invalid_confidence"}
    sample = (await db.execute(select(RawSample).where(RawSample.token == token.strip()))).scalar_one_or_none()
    if sample is None:
        return 404, {"ok": False, "error": "sample_not_found"}
    blocked = _triage_guard(
        sample,
        status=status,
        source=clean_source,
        actor_tier=actor_tier,
        allow_quarantine_restore=allow_quarantine_restore,
    )
    if blocked is not None:
        return blocked

    sample.triage_status = status
    sample.triage_source = clean_source
    sample.triage_by = actor
    sample.triage_note = str(note or "").strip()[:400]
    sample.triage_confidence = clean_confidence
    sample.triaged_at = utcnow()
    await record_audit(
        db,
        actor=actor,
        actor_tier=actor_tier,
        category="curation",
        action="triage_sample",
        target=sample.token,
        detail={"status": status, "source": clean_source, "note": sample.triage_note},
    )
    await db.commit()
    return 200, {"ok": True, "sample": _sample_dict(sample)}


async def batch_triage_samples(
    db: AsyncSession,
    *,
    tokens: list[str],
    status: str,
    actor: str,
    actor_tier: str,
    source: str = "human",
    note: str = "",
    allow_quarantine_restore: bool = False,
) -> tuple[int, dict[str, Any]]:
    if status not in ("pending", "keep", "discard", "quarantine"):
        return 400, {"ok": False, "error": "invalid_triage_status"}
    clean_source = str(source or "human").strip() or "human"
    clean_tokens = [str(t).strip() for t in tokens if str(t).strip()][:200]
    if not clean_tokens:
        return 400, {"ok": False, "error": "empty_tokens"}
    rows = (await db.execute(select(RawSample).where(RawSample.token.in_(clean_tokens)))).scalars().all()
    # Validate the whole batch before mutating anything: a batch that touches a
    # protected/quarantined sample must fail closed instead of partially writing.
    for s in rows:
        blocked = _triage_guard(
            s,
            status=status,
            source=clean_source,
            actor_tier=actor_tier,
            allow_quarantine_restore=allow_quarantine_restore,
        )
        if blocked is not None:
            code, payload = blocked
            return code, {**payload, "token": s.token}
    now = utcnow()
    for s in rows:
        s.triage_status = status
        s.triage_source = clean_source
        s.triage_by = actor
        s.triage_note = str(note or "").strip()[:400]
        s.triaged_at = now
    await record_audit(
        db,
        actor=actor,
        actor_tier=actor_tier,
        category="curation",
        action="batch_triage",
        target=f"{len(rows)} samples",
        detail={"status": status, "source": clean_source, "tokens": clean_tokens[:20]},
    )
    await db.commit()
    return 200, {"ok": True, "updated": len(rows), "status": status}


async def purge_quarantined_sample(
    db: AsyncSession,
    settings: Settings,
    *,
    token: str,
    actor: str,
) -> tuple[int, dict[str, Any]]:
    sample = (await db.execute(select(RawSample).where(RawSample.token == token.strip()))).scalar_one_or_none()
    if sample is None:
        return 404, {"ok": False, "error": "sample_not_found"}
    if sample.triage_status != "quarantine":
        return 409, {"ok": False, "error": "sample_not_quarantined"}

    fpath = safe_resolve_under(Path(settings.samples_dir), sample.rel_path)
    if fpath is not None and fpath.is_file():
        fpath.unlink()
        sidecar = fpath.with_suffix(".json")
        if sidecar.is_file():
            sidecar.unlink()

    rel = sample.rel_path
    await db.delete(sample)
    await record_audit(
        db,
        actor=actor,
        actor_tier="owner",
        category="curation",
        action="purge_quarantined_sample",
        target=token,
        detail={"rel_path": rel},
    )
    await db.commit()
    return 200, {"ok": True, "purged": token}


async def promote_samples_to_dataset(
    db: AsyncSession,
    settings: Settings,
    *,
    dataset_id: str,
    sample_tokens: list[str],
    split: str,
    actor: str,
    actor_tier: str,
    source: str = "human",
) -> tuple[int, dict[str, Any]]:
    ds = await db.get(Dataset, dataset_id.strip())
    if ds is None:
        return 404, {"ok": False, "error": "dataset_not_found"}
    if split not in ("train", "val", "test", "val_corners"):
        return 400, {"ok": False, "error": "invalid_split"}

    clean_tokens = [str(t).strip() for t in sample_tokens if str(t).strip()]
    samples = (await db.execute(select(RawSample).where(RawSample.token.in_(clean_tokens)))).scalars().all()
    if not samples:
        return 404, {"ok": False, "error": "no_matching_samples"}

    existing_shas = {
        r[0]
        for r in (
            await db.execute(select(DatasetItem.sha256).where(DatasetItem.dataset_id == ds.id))
        ).all()
        if r[0]
    }

    promoted: list[dict[str, Any]] = []
    skipped = 0
    used_names: set[str] = set()
    for s in samples:
        # Never promote discarded/quarantined samples into a training dataset.
        if s.triage_status in ("quarantine", "discard"):
            skipped += 1
            continue
        if s.sha256 and s.sha256 in existing_shas:
            skipped += 1
            continue
        src_path = safe_resolve_under(Path(settings.samples_dir), s.rel_path)
        if src_path is None or not src_path.is_file():
            skipped += 1
            continue
        # Two samples from different subdirectories can share a filename; namespace
        # the on-disk name with the sample token so promotions never overwrite
        # each other's image (and therefore never collide on item token either).
        dst_name = src_path.name
        rel_img = f"{ds.id}/images/{split}/{dst_name}"
        dst_path = safe_resolve_under(Path(settings.datasets_dir), rel_img)
        if dst_path is None:
            skipped += 1
            continue
        if dst_name in used_names or await asyncio.to_thread(dst_path.exists):
            dst_name = f"{src_path.stem}__{s.token}{src_path.suffix}"
            rel_img = f"{ds.id}/images/{split}/{dst_name}"
            dst_path = safe_resolve_under(Path(settings.datasets_dir), rel_img)
            if dst_path is None:
                skipped += 1
                continue
        used_names.add(dst_name)
        await asyncio.to_thread(dst_path.parent.mkdir, parents=True, exist_ok=True)
        await asyncio.to_thread(shutil.copy2, src_path, dst_path)

        item_tok = hashlib.sha256(rel_img.encode("utf-8")).hexdigest()[:22]
        item = DatasetItem(
            dataset_id=ds.id,
            sample_id=s.id,
            token=item_tok,
            filename=dst_name,
            rel_image_path=rel_img,
            sha256=s.sha256,
            width=s.width,
            height=s.height,
            split=split,
            status="pending",
        )
        db.add(item)
        if s.sha256:
            existing_shas.add(s.sha256)
        if s.triage_status == "pending":
            s.triage_status = "keep"
            s.triage_by = actor
            s.triage_source = source
            s.triaged_at = utcnow()
        promoted.append({"token": item_tok, "filename": dst_name, "split": split})

    await record_audit(
        db,
        actor=actor,
        actor_tier=actor_tier,
        category="dataset",
        action="promote_samples",
        target=ds.id,
        detail={"promoted": len(promoted), "skipped": skipped, "split": split},
    )
    await db.commit()
    return 200, {"ok": True, "promoted": len(promoted), "skipped": skipped, "items": promoted}


# ------------------------------------------------------------------ #
# Datasets & Annotations
# ------------------------------------------------------------------ #
VALID_SPLITS: tuple[str, ...] = ("train", "val", "test", "val_corners")
VALID_EXPORT_FORMATS: tuple[str, ...] = ("standard", "yolo_txt", "coco_json", "labels_only")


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

        cleaned.append({
            "id": cls_id,
            "name": clean_name,
            "label": clean_label,
            "color": norm_col,
        })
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
    if base_classes_version is not None and int(base_classes_version) != current_cls_ver:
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
        await db.execute(
            select(Annotation)
            .join(DatasetItem, DatasetItem.current_annotation_id == Annotation.id)
            .where(DatasetItem.dataset_id == ds.id)
        )
    ).scalars().all()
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
        detail={"num_classes": len(cleaned), "class_ids": sorted(new_ids), "classes_version": ds.classes_version},
    )
    await db.commit()
    await db.refresh(ds)
    return 200, {"ok": True, "dataset": _dataset_dict(ds)}


async def list_datasets(db: AsyncSession) -> list[dict[str, Any]]:
    datasets = (await db.execute(select(Dataset).order_by(Dataset.id.asc()))).scalars().all()
    if not datasets:
        return []

    ds_ids = [ds.id for ds in datasets]
    # Three batched queries total instead of 3 * N (one round-trip per dataset).
    status_rows = (
        await db.execute(
            select(DatasetItem.dataset_id, DatasetItem.status, func.count(DatasetItem.id))
            .where(DatasetItem.dataset_id.in_(ds_ids))
            .group_by(DatasetItem.dataset_id, DatasetItem.status)
        )
    ).all()
    counts_by_ds: dict[str, dict[str, int]] = {}
    for did, st, cnt in status_rows:
        counts_by_ds.setdefault(str(did), {})[str(st)] = int(cnt)

    split_rows = (
        await db.execute(
            select(DatasetItem.dataset_id, DatasetItem.split, func.count(DatasetItem.id))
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
        await db.execute(
            select(DatasetRelease).join(rel_sub, DatasetRelease.id == rel_sub.c.rel_id).where(rel_sub.c.rn == 1)
        )
    ).scalars().all()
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


def _serialize_item_payload(item: DatasetItem, ann: Annotation | None) -> dict[str, Any]:
    now = utcnow()
    lock_active = bool(item.lock_owner and item.lock_expires_at and _as_utc(item.lock_expires_at) > now)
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
        "lock_expires_at": int(_as_utc(item.lock_expires_at).timestamp()) if (lock_active and item.lock_expires_at) else 0,
        "boxes": ann.boxes if ann else [],
        "box_count": len(ann.boxes) if ann else 0,
        "polygons": ann.polygons if ann else [],
        "polygon_count": len(ann.polygons) if ann else 0,
        "annotation_version": int(getattr(item, "annotation_version", 0) or (ann.version if ann else 0)),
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


def _as_utc(dt: datetime) -> datetime:
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


async def query_dataset_items(
    db: AsyncSession,
    dataset_id: str,
    *,
    split: str = "",
    status: str = "",
    q: str = "",
    offset: int = 0,
    limit: int = 24,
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

    total_matched = int(
        (await db.execute(select(func.count(DatasetItem.id)).where(*conds))).scalar_one() or 0
    )
    offset = max(0, int(offset))
    limit = max(1, min(120, int(limit)))
    page_items = (
        await db.execute(
            select(DatasetItem)
            .where(*conds)
            .order_by(DatasetItem.id.asc())
            .offset(offset)
            .limit(limit)
        )
    ).scalars().all()
    ann_ids = {it.current_annotation_id for it in page_items if it.current_annotation_id}
    ann_map: dict[int, Annotation] = {}
    if ann_ids:
        for chunk in _chunked(sorted(ann_ids), _IN_CHUNK):
            ann_rows = (
                await db.execute(select(Annotation).where(Annotation.id.in_(chunk)))
            ).scalars().all()
            ann_map.update({a.id: a for a in ann_rows})
    page = [
        _serialize_item_payload(it, ann_map.get(it.current_annotation_id) if it.current_annotation_id else None)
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
    item = (await db.execute(select(DatasetItem).where(DatasetItem.token == tok))).scalar_one_or_none()
    if item is not None:
        fpath = safe_resolve_under(Path(settings.datasets_dir), item.rel_image_path)
        if fpath is not None and fpath.is_file():
            ctype = "image/png" if fpath.suffix.lower() == ".png" else "image/jpeg"
            return fpath, ctype, item.dataset_id

    # Mask token lookup (22-hex sha256 of mask_rel_path), indexed on annotations.mask_token
    ann = (
        await db.execute(select(Annotation).where(Annotation.mask_token == tok))
    ).scalars().first()
    if ann is not None and ann.mask_rel_path:
        mpath = safe_resolve_under(Path(settings.datasets_dir), ann.mask_rel_path)
        if mpath is not None and mpath.is_file():
            owner_item = await db.get(DatasetItem, ann.item_id)
            return mpath, "image/png", (owner_item.dataset_id if owner_item is not None else None)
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


# Sources that are machine-generated. They share the human-in-the-loop guardrails
# (never auto-approve, never overwrite a human-approved/in-review annotation) but
# differ in lock requirements: MCP agents must hold the item lock, bulk
# preannotation imports are an offline batch operation.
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
    active = bool(item.lock_owner and item.lock_expires_at and _as_utc(item.lock_expires_at) > now)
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
            "lock_expires_at": int(_as_utc(item.lock_expires_at).timestamp()) if item.lock_expires_at else 0,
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
            (DatasetItem.lock_session_id == "") | (DatasetItem.lock_session_id == clean_sid)
        )
    else:
        # A caller without a session id may only continue a lock that has no
        # session id of its own: matching on `lock_owner` alone would let it
        # steal the lock a sibling tab (or an MCP agent) of the same account holds.
        own_cond = (DatasetItem.lock_owner == actor_l) & (DatasetItem.lock_session_id == "")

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
    if source in MACHINE_ANNOTATION_SOURCES and item.status in ("approved", "in_review") and not force_overwrite:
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
            "lock_expires_at": int(_as_utc(item.lock_expires_at).timestamp()) if item.lock_expires_at else 0,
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

    valid_cls = {int(c["id"]) for c in (ds.classes or []) if isinstance(c, dict) and "id" in c}
    try:
        clean_boxes = validate_yolo_boxes(boxes or [], valid_cls) if ds.task_type == "yolo" else []
        clean_polys = validate_polygons(polygons or [], valid_cls) if ds.task_type == "seg" else []
    except (ValueError, TypeError) as exc:
        return 400, {"ok": False, "error": f"invalid_annotation: {exc}"}

    max_ver = (
        await db.execute(select(func.max(Annotation.version)).where(Annotation.item_id == item.id))
    ).scalar_one_or_none() or 0
    current_ver = max(int(getattr(item, "annotation_version", 0) or 0), int(max_ver))

    if base_version is not None and int(base_version) != current_ver and not force_overwrite:
        return 409, {
            "ok": False,
            "error": "version_conflict",
            "server_version": current_ver,
            "base_version": int(base_version),
            "item": await _serialize_item(db, item),
        }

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
            rasterize_polygons_to_mask, item.width or 1280, item.height or 720, clean_polys, mpath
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
        item.lock_expires_at = now + timedelta(seconds=settings.annotation_lock_ttl_seconds)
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
    return 200, {"ok": True, "annotation_id": ann.id, "version": next_ver, "item": await _serialize_item(db, item)}


async def review_dataset_item(
    db: AsyncSession,
    *,
    item_id: int,
    reviewer: str,
    reviewer_tier: str,
    decision: str,
    note: str = "",
    session_id: str = "",
) -> tuple[int, dict[str, Any]]:
    if decision not in ("approved", "rejected"):
        return 400, {"ok": False, "error": "invalid_decision"}
    item = await _lock_item_row(db, item_id)
    if item is None:
        return 404, {"ok": False, "error": "item_not_found"}
    now = utcnow()
    conflict, same_user_other_tab = _check_lock_conflict(item, now, reviewer, session_id)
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


async def get_annotation_history(db: AsyncSession, item_id: int) -> tuple[int, dict[str, Any]]:
    item = await db.get(DatasetItem, item_id)
    if item is None:
        return 404, {"ok": False, "error": "item_not_found"}
    anns = (
        await db.execute(select(Annotation).where(Annotation.item_id == item.id).order_by(desc(Annotation.version)))
    ).scalars().all()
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
            select(Annotation).where(Annotation.item_id == item.id, Annotation.version == target_version)
        )
    ).scalar_one_or_none()
    if ann is None:
        return 404, {"ok": False, "error": "annotation_version_not_found"}

    max_ver = (
        await db.execute(select(func.max(Annotation.version)).where(Annotation.item_id == item.id))
    ).scalar_one_or_none() or 0
    next_ver = max(int(getattr(item, "annotation_version", 0) or 0), int(max_ver)) + 1

    mask_rel = ""
    if ds.task_type == "seg":
        mask_rel = f"{ds.id}/masks/{item.split}/{item.token or item.id}_v{next_ver}.png"
        mpath = safe_resolve_under(Path(settings.datasets_dir), mask_rel)
        if mpath is None:
            return 400, {"ok": False, "error": "invalid_mask_path"}
        await asyncio.to_thread(
            rasterize_polygons_to_mask, item.width or 1280, item.height or 720, ann.polygons or [], mpath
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
    return 200, {"ok": True, "version": next_ver, "item": await _serialize_item(db, item)}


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

    stmt = select(DatasetItem).where(DatasetItem.dataset_id == ds.id, DatasetItem.id.in_(clean_ids))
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
                stale_files.extend(_item_disk_paths(settings.datasets_dir, it, ann_by_item.get(it.id, [])))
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
        detail={"requested": len(clean_ids), "updated": updated, "skipped": skipped, "split": split},
    )
    await db.commit()

    if stale_files and settings is not None:
        # Skip anything a surviving row still points at before unlinking.
        keep = await _still_referenced(db, settings.datasets_dir, stale_files)
        if keep:
            stale_files = [p for p in stale_files if p not in keep]
        await _unlink_paths(stale_files)

    all_rows = (await db.execute(select(DatasetItem).where(DatasetItem.dataset_id == ds.id))).scalars().all()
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
    if train_ratio < 0 or val_ratio < 0 or test_ratio < 0 or (train_ratio + val_ratio + test_ratio) != 100:
        return 400, {"ok": False, "error": "ratios_must_sum_to_100"}

    stmt = select(DatasetItem).where(DatasetItem.dataset_id == ds.id).order_by(DatasetItem.id.asc())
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
        detail={"ratios": [train_ratio, val_ratio, test_ratio], "seed": seed, "total": n},
    )
    await db.commit()

    all_rows = (await db.execute(select(DatasetItem).where(DatasetItem.dataset_id == ds.id))).scalars().all()
    return 200, {
        "ok": True,
        "updated": n,
        "split_counts": dict(Counter(r.split for r in all_rows)),
    }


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

    stmt = select(DatasetItem).where(DatasetItem.dataset_id == ds.id).order_by(DatasetItem.id.asc())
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

    ann_ids = [it.current_annotation_id for it in export_items if it.current_annotation_id]
    ann_map: dict[int, Annotation] = {}
    if ann_ids:
        # Chunked: a large dataset would otherwise exceed PostgreSQL's 32767
        # bind-parameter limit for a single `IN (...)`.
        for chunk in _chunked(sorted(set(ann_ids)), _IN_CHUNK):
            ann_rows = (
                await db.execute(select(Annotation).where(Annotation.id.in_(chunk)))
            ).scalars().all()
            ann_map.update({a.id: a for a in ann_rows})

    entries: list[dict[str, Any]] = []
    ds_root = Path(settings.datasets_dir)
    used_names: dict[str, set[str]] = {}
    used_stems: dict[str, set[str]] = {}
    for it in export_items:
        img_path = safe_resolve_under(ds_root, it.rel_image_path)
        if fmt != "labels_only" and (img_path is None or not img_path.is_file()):
            continue
        ann = ann_map.get(it.current_annotation_id) if it.current_annotation_id else None
        mask_path: Path | None = None
        if ds.task_type != "yolo" and fmt in ("standard", "labels_only") and ann and ann.mask_rel_path:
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
    summary_writer.writerow(["item_id", "filename", "split", "status", "width", "height", "version", "annotation_count", "author"])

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
        summary_writer.writerow([
            it["id"],
            arc_name,
            it["split"],
            it["status"],
            iw,
            ih,
            it["version"],
            ann_count,
            it["author"],
        ])

        if fmt == "coco_json":
            sp_coco = coco_by_split.setdefault(
                it["split"],
                {"images": [], "annotations": [], "categories": categories},
            )
            sp_coco["images"].append({
                "id": it["id"],
                "file_name": f"images/{it['split']}/{arc_name}",
                "width": iw,
                "height": ih,
            })
            if task_type == "yolo":
                for b in boxes:
                    bw = float(b.get("w", 0)) * iw
                    bh = float(b.get("h", 0)) * ih
                    bx = float(b.get("cx", 0)) * iw - bw / 2
                    by = float(b.get("cy", 0)) * ih - bh / 2
                    sp_coco["annotations"].append({
                        "id": ann_seq,
                        "image_id": it["id"],
                        "category_id": int(b.get("cls", 0)),
                        "bbox": [round(bx, 2), round(by, 2), round(bw, 2), round(bh, 2)],
                        "area": round(max(0.0, bw * bh), 2),
                        "segmentation": [],
                        "iscrowd": 0,
                    })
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
                    flat_seg = [round(coord, 2) for x, y in zip(xs, ys) for coord in (x, y)]
                    area = 0.5 * abs(
                        sum(xs[k] * ys[(k + 1) % len(xs)] - xs[(k + 1) % len(xs)] * ys[k] for k in range(len(xs)))
                    )
                    sp_coco["annotations"].append({
                        "id": ann_seq,
                        "image_id": it["id"],
                        "category_id": int(p.get("cls", 0)),
                        "bbox": [round(min_x, 2), round(min_y, 2), round(max_x - min_x, 2), round(max_y - min_y, 2)],
                        "area": round(area, 2),
                        "segmentation": [flat_seg],
                        "iscrowd": 0,
                    })
                    ann_seq += 1
        else:
            if task_type == "yolo":
                zf.writestr(f"labels/{it['split']}/{stem}.txt", format_yolo_txt(boxes))
            else:
                if fmt in ("yolo_txt", "labels_only"):
                    zf.writestr(f"labels/{it['split']}/{stem}.txt", _format_yolo_seg_txt(polys))
                mask_path = it["mask_path"]
                if fmt in ("standard", "labels_only") and mask_path is not None:
                    zf.write(mask_path, arcname=f"masks/{it['split']}/{stem}.png")

    if fmt == "coco_json":
        for sp, payload in coco_by_split.items():
            zf.writestr(f"annotations/instances_{sp}.json", json.dumps(payload, ensure_ascii=False, indent=2) + "\n")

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
    zf.writestr("data.yaml", yaml.safe_dump(data_yaml, allow_unicode=True, sort_keys=False))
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
    zf.writestr("manifest.json", json.dumps(manifest, ensure_ascii=False, indent=2) + "\n")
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
            return _write_dataset_archive_to_zip_sync(zf, meta, entries, version_tag=version_tag)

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


# A `building` placeholder older than this is treated as abandoned (the process
# was killed mid-build) so its version tag can be reclaimed instead of being
# blocked forever.
_RELEASE_BUILD_STALE_SECONDS = 30 * 60


async def _release_reservation_is_stale(db: AsyncSession, dup: DatasetRelease) -> bool:
    """Delete an abandoned `building` placeholder and report that its tag is free.

    Deletion is conditional on the row STILL being a stale `building` row: if a
    concurrent build already promoted it to `ready` after we read `dup`, we must
    not delete the live release (or free its tag for a second writer).
    """
    if dup.status != "building" or dup.created_at is None:
        return False
    if (_as_utc(dup.created_at) + timedelta(seconds=_RELEASE_BUILD_STALE_SECONDS)) > utcnow():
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

    zip_filename = f"{ds.id}-{vtag}.zip"
    zip_rel_path = f"archives/{zip_filename}"
    zip_path = safe_resolve_under(Path(settings.datasets_dir), zip_rel_path)
    if zip_path is None:
        return 400, {"ok": False, "error": "invalid_archive_path"}

    dup = (
        await db.execute(
            select(DatasetRelease).where(DatasetRelease.dataset_id == ds.id, DatasetRelease.version_tag == vtag)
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
        zip_rel_path=zip_rel_path,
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

    await asyncio.to_thread(zip_path.parent.mkdir, parents=True, exist_ok=True)

    # Build into a sibling temp file and publish with an atomic os.replace so a
    # concurrent reader (or a second concurrent release build) never observes a
    # half-written ZIP at the final path.
    tmp_path = zip_path.parent / f".{zip_filename}.{os.getpid()}.{uuid.uuid4().hex[:8]}.tmp"
    published = False
    try:
        total_cnt, split_counts = await _write_dataset_archive_file(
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
            detail={"item_count": total_cnt, "zip_sha256": zsha, "export_format": export_format},
        )
        await db.commit()
    except BaseException:
        # Only clean the published ZIP when this call still owned the
        # reservation; never delete a ZIP another build has since published.
        removed = await _discard_release_reservation(db, rel_id)
        if published and removed:
            await asyncio.to_thread(zip_path.unlink, missing_ok=True)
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
    tmp_f = tempfile.NamedTemporaryFile(prefix="mp_ds_export_", suffix=".zip", delete=False)
    tmp_path = Path(tmp_f.name)
    tmp_f.close()
    try:
        total_cnt, split_counts = await _write_dataset_archive_file(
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


async def delete_dataset_release(
    db: AsyncSession,
    settings: Settings,
    *,
    dataset_id: str,
    release_id: int,
    actor: str,
    actor_tier: str,
) -> tuple[int, dict[str, Any]]:
    rel = await db.get(DatasetRelease, int(release_id))
    if rel is None or rel.dataset_id != dataset_id.strip():
        return 404, {"ok": False, "error": "release_not_found"}
    zpath = safe_resolve_under(Path(settings.datasets_dir), rel.zip_rel_path)
    if zpath is not None and zpath.is_file():
        zpath.unlink(missing_ok=True)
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
    await db.commit()
    return 200, {"ok": True}


async def list_all_releases(db: AsyncSession, dataset_id: str = "") -> list[dict[str, Any]]:
    ds_map = {d.id: d for d in (await db.execute(select(Dataset))).scalars().all()}
    # `building` rows are in-flight reservations, not published releases: keep
    # them out of the listing so a half-built tag never shows up (or is offered
    # for download) while its ZIP is still being written.
    stmt = select(DatasetRelease).where(DatasetRelease.status != "building").order_by(desc(DatasetRelease.id))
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
    writer.writerow(["token", "scene", "event", "lighting", "version", "width", "height", "triage_status", "triage_by", "sha256"])
    for r in rows:
        writer.writerow([r.token, r.scene, r.event, r.lighting, r.version, r.width, r.height, r.triage_status, r.triage_by, r.sha256])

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

    tmp_f = tempfile.NamedTemporaryFile(prefix="mp_samples_export_", suffix=".zip", delete=False)
    tmp_path = Path(tmp_f.name)
    tmp_f.close()
    csv_text = csv_buf.getvalue()
    manifest_text = json.dumps(
        {
            "total_samples": len(rows),
            "triage_status": triage_status,
            "scene": scene,
            "lighting": lighting,
        },
        ensure_ascii=False,
        indent=2,
    ) + "\n"
    samples_root = Path(settings.samples_dir)
    zip_members: list[tuple[Path, str]] = []
    for r in rows:
        fpath = safe_resolve_under(samples_root, r.rel_path)
        if fpath is not None and fpath.is_file():
            zip_members.append((fpath, f"images/{r.scene}/{r.token}{fpath.suffix.lower()}"))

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


async def import_legacy_datasets(db: AsyncSession, settings: Settings, *, actor: str = "system") -> dict[str, Any]:
    """Import legacy `datasets_dir/manifest.json` datasets, items, labels/masks, and archives into PG."""
    root = Path(settings.datasets_dir)
    manifest_path = safe_resolve_under(root, "manifest.json")
    if manifest_path is None or not manifest_path.is_file():
        return {"ok": True, "available": False, "datasets": 0, "items": 0}
    raw = json.loads(manifest_path.read_text(encoding="utf-8"))
    ds_list = raw.get("datasets") if isinstance(raw, dict) else []
    if not isinstance(ds_list, list):
        return {"ok": True, "available": False, "datasets": 0, "items": 0}

    imported_ds = 0
    imported_items = 0
    for entry in ds_list:
        if not isinstance(entry, dict):
            continue
        ds_id = str(entry.get("id") or "").strip()
        if not DATASET_ID_RE.match(ds_id):
            continue
        ds_root = safe_resolve_under(root, ds_id)
        if ds_root is None or not ds_root.is_dir():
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

        img_root = safe_resolve_under(root, f"{ds_id}/images")
        if img_root is not None and img_root.is_dir():
            for split_dir in sorted(img_root.iterdir()):
                split_checked = safe_resolve_under(root, f"{ds_id}/images/{split_dir.name}")
                if split_checked is None or not split_checked.is_dir():
                    continue
                split = split_dir.name
                for img_f in sorted(split_checked.iterdir()):
                    img_checked = safe_resolve_under(root, f"{ds_id}/images/{split}/{img_f.name}")
                    if img_checked is None or not img_checked.is_file() or img_checked.suffix.lower() not in (".jpg", ".jpeg", ".png"):
                        continue
                    img_f = img_checked
                    rel_img = f"{ds_id}/images/{split}/{img_f.name}"
                    tok = hashlib.sha256(rel_img.encode("utf-8")).hexdigest()[:22]
                    exists = (
                        await db.execute(select(DatasetItem.id).where(DatasetItem.token == tok))
                    ).scalar_one_or_none()
                    if exists is not None:
                        continue
                    width, height, sha, _ = inspect_image_and_phash(img_f)
                    item = DatasetItem(
                        dataset_id=ds_id,
                        token=tok,
                        filename=img_f.name,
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

                    boxes: list[dict[str, Any]] = []
                    mask_rel = ""
                    if task_type == "yolo":
                        lbl_f = safe_resolve_under(root, f"{ds_id}/labels/{split}/{img_f.stem}.txt")
                        if lbl_f is not None and lbl_f.is_file():
                            boxes = parse_yolo_txt(lbl_f.read_text(encoding="utf-8", errors="replace"))
                    else:
                        m_f = safe_resolve_under(root, f"{ds_id}/masks/{split}/{img_f.stem}.png")
                        if m_f is not None and m_f.is_file():
                            mask_rel = f"{ds_id}/masks/{split}/{m_f.name}"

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
        zpath = safe_resolve_under(root, f"archives/{zname}")
        if zpath is not None and zpath.is_file():
            existing_rel = (
                await db.execute(
                    select(DatasetRelease).where(DatasetRelease.dataset_id == ds_id, DatasetRelease.version_tag == "legacy-v1")
                )
            ).scalar_one_or_none()
            if existing_rel is None:
                zsize = zpath.stat().st_size
                zsha = str(entry.get("zip_sha256") or _sha256_file(zpath))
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
    return {"ok": True, "available": True, "datasets": imported_ds, "items": imported_items}
