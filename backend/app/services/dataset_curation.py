"""Sample curation: ingest, gallery queries, duplicate detection, triage, promotion."""

from __future__ import annotations

import asyncio
from collections import Counter, defaultdict
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import re
import shutil
from typing import Any

from sqlalchemy import desc, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import Settings
from app.core.security import safe_resolve_under
from app.db.base import utcnow
from app.db.models import Dataset, DatasetItem, OfficialRelease, RawSample
from app.services.auth_service import record_audit
from app.services.dataset_common import _clean_unit_confidence
from app.services.github_service import normalize_version
from app.services.imaging import hamming_distance_hex, inspect_image_and_phash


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

    existing_rel = {r[0] for r in (await db.execute(select(RawSample.rel_path))).all()}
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
                if not fpath.is_file() or fpath.suffix.lower() not in (
                    ".jpg",
                    ".jpeg",
                    ".png",
                ):
                    continue
                scanned += 1
                rel = f"{event}/{lighting}/{fpath.name}"
                if rel in existing_rel:
                    continue
                token = hashlib.sha256(rel.encode("utf-8")).hexdigest()[:20]
                m = _SAMPLE_NAME_RE.match(fpath.name)
                ts_raw = m.group("ts") if m else ""
                version = m.group("ver") if m else ""
                width, height, sha, phash, size_bytes = await asyncio.to_thread(
                    _probe_sample_file, fpath
                )

                meta: dict[str, Any] = {}
                sidecar = fpath.with_suffix(".json")
                if sidecar.is_file():
                    try:
                        raw_meta = json.loads(
                            sidecar.read_text(encoding="utf-8", errors="replace")
                        )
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
                    func.lower(func.ltrim(func.trim(RawSample.version), "vV")).in_(
                        official
                    ),
                )
            )

    async def _facet_counts(col: Any) -> Counter[str]:
        rows = (
            await db.execute(
                select(col, func.count(RawSample.id)).where(*base_conds).group_by(col)
            )
        ).all()
        return Counter({str(k or ""): int(c) for k, c in rows})

    scene_f = await _facet_counts(RawSample.scene)
    event_f = await _facet_counts(RawSample.event)
    light_f = await _facet_counts(RawSample.lighting)
    ver_f = Counter(
        {k: v for k, v in (await _facet_counts(RawSample.version)).items() if k}
    )
    triage_f = await _facet_counts(RawSample.triage_status)
    total_all = int(
        (
            await db.execute(select(func.count(RawSample.id)).where(*base_conds))
        ).scalar_one()
        or 0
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
        (await db.execute(select(func.count(RawSample.id)).where(*conds))).scalar_one()
        or 0
    )
    offset = max(0, int(offset))
    limit = max(1, min(72, int(limit)))
    rows = (
        (
            await db.execute(
                select(RawSample)
                .where(*conds)
                .order_by(desc(RawSample.captured_at), desc(RawSample.id))
                .offset(offset)
                .limit(limit)
            )
        )
        .scalars()
        .all()
    )
    page = [_sample_dict(r) for r in rows]

    return {
        "total_all": total_all,
        "total_matched": total_matched,
        "offset": offset,
        "limit": limit,
        "facets": {
            "scenes": [
                {"id": k, "label": SCENE_LABELS.get(k, k), "count": c}
                for k, c in scene_f.most_common()
            ],
            "events": [
                {
                    "id": k,
                    "label": EVENT_LABELS.get(k, (k, "other"))[0],
                    "scene": EVENT_LABELS.get(k, (k, "other"))[1],
                    "count": c,
                }
                for k, c in event_f.most_common()
            ],
            "lighting": [
                {"id": k, "label": LIGHTING_LABELS.get(k, k), "count": c}
                for k, c in light_f.most_common()
            ],
            "versions": [{"id": k, "count": c} for k, c in ver_f.most_common(12)],
            "triage_statuses": [
                {"id": k, "count": c} for k, c in triage_f.most_common()
            ],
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
            clusters.append(
                {
                    "kind": "near_phash",
                    "anchor_phash": ph,
                    "samples": [g[3] for g in group],
                }
            )
        if len(clusters) >= limit:
            break
    return clusters


async def find_sample_duplicates(
    db: AsyncSession,
    *,
    max_hamming: int = 4,
    limit: int = 50,
) -> dict[str, Any]:
    # Quarantined samples may contain PII/UIDs and must never be exposed to the
    # external AI duplicate-hint path (`curation_next_batch(include_duplicates)`).
    # Discarded samples are excluded for the same reason: they are not curation
    # candidates any more.
    rows = (
        (
            await db.execute(
                select(RawSample)
                .where(~RawSample.triage_status.in_(("discard", "quarantine")))
                .order_by(RawSample.id.asc())
            )
        )
        .scalars()
        .all()
    )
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
    # The MCP/AI path must never touch quarantine — not even with an Owner token.
    # Only a human Owner through the admin restore endpoint (`source == "human"`)
    # may move a sample out of quarantine.
    if source == "ai_mcp" and sample.triage_status == "quarantine":
        return 403, {"ok": False, "error": "quarantine_owner_only"}
    if source == "ai_mcp" and sample.triage_source == "human":
        return 409, {"ok": False, "error": "human_triage_protected"}
    if sample.triage_status == "quarantine" and not (
        allow_quarantine_restore or is_owner
    ):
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
    sample = (
        await db.execute(select(RawSample).where(RawSample.token == token.strip()))
    ).scalar_one_or_none()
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
    rows = (
        (await db.execute(select(RawSample).where(RawSample.token.in_(clean_tokens))))
        .scalars()
        .all()
    )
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
    sample = (
        await db.execute(select(RawSample).where(RawSample.token == token.strip()))
    ).scalar_one_or_none()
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
    samples = (
        (await db.execute(select(RawSample).where(RawSample.token.in_(clean_tokens))))
        .scalars()
        .all()
    )
    if not samples:
        return 404, {"ok": False, "error": "no_matching_samples"}

    existing_shas = {
        r[0]
        for r in (
            await db.execute(
                select(DatasetItem.sha256).where(DatasetItem.dataset_id == ds.id)
            )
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
    return 200, {
        "ok": True,
        "promoted": len(promoted),
        "skipped": skipped,
        "items": promoted,
    }
