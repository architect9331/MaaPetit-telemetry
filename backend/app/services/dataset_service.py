"""Facade for sample curation, dataset management, annotation locking, and releases.

The implementation is split by domain:

- ``dataset_common``: shared constants/helpers
- ``dataset_curation``: sample ingest, gallery queries, dedup, triage, promotion
- ``dataset_annotation``: datasets, items, leases/locks, annotation review, batches
- ``dataset_export``: multi-format exports, ZIP release building/listing/deletion
- ``dataset_legacy``: legacy ``datasets_dir`` manifest import

This module re-exports every name other modules and tests import, so existing
``from app.services.dataset_service import ...`` call sites keep working.
"""

from __future__ import annotations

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

from app.services.dataset_common import (
    DATASET_ID_RE,
    _IN_CHUNK,
    _chunked,
    _item_disk_paths,
    _still_referenced,
    _annotations_by_item,
    _unlink_paths,
    _mask_token_for,
    _sha256_file,
    _clean_unit_confidence,
    _as_utc,
)

from app.services.dataset_curation import (
    EVENT_LABELS,
    SCENE_LABELS,
    LIGHTING_LABELS,
    ALLOWED_META_KEYS,
    sync_samples_dir,
    query_samples,
    find_sample_duplicates,
    triage_sample,
    batch_triage_samples,
    purge_quarantined_sample,
    promote_samples_to_dataset,
    _SAMPLE_NAME_RE,
    _parse_sample_ts,
    _sample_dict,
    _probe_sample_file,
    _phash_blocks,
    _find_near_duplicate_groups,
    _triage_guard,
)

from app.services.dataset_annotation import (
    VALID_SPLITS,
    create_dataset,
    update_dataset_classes,
    list_datasets,
    query_dataset_items,
    resolve_dataset_file_info,
    resolve_dataset_file,
    MACHINE_ANNOTATION_SOURCES,
    claim_dataset_item,
    claim_next_dataset_item,
    release_dataset_item,
    submit_annotation,
    review_dataset_item,
    get_annotation_history,
    rollback_annotation,
    batch_update_dataset_items,
    auto_split_dataset,
    _dataset_dict,
    _validate_and_normalize_classes,
    _serialize_item_payload,
    _serialize_item,
    _lock_item_row,
    _check_lock_conflict,
)

from app.services.dataset_export import (
    VALID_EXPORT_FORMATS,
    build_dataset_release,
    export_dataset_adhoc,
    delete_dataset_release,
    list_all_releases,
    export_samples_archive,
    _format_yolo_seg_txt,
    _release_dict,
    _collect_dataset_archive,
    _write_dataset_archive_to_zip_sync,
    _write_dataset_archive_file,
    _sha256_file_and_size,
    _RELEASE_BUILD_STALE_SECONDS,
    _release_reservation_is_stale,
    _discard_release_reservation,
    _lock_release_row,
)

from app.services.dataset_legacy import (
    import_legacy_datasets,
    _read_legacy_manifest,
    _scan_legacy_images,
    _probe_legacy_item,
    _probe_legacy_archive,
)

__all__ = [
    "DATASET_ID_RE",
    "_IN_CHUNK",
    "_chunked",
    "_item_disk_paths",
    "_still_referenced",
    "_annotations_by_item",
    "_unlink_paths",
    "_mask_token_for",
    "_sha256_file",
    "_clean_unit_confidence",
    "_as_utc",
    "_SAMPLE_NAME_RE",
    "EVENT_LABELS",
    "SCENE_LABELS",
    "LIGHTING_LABELS",
    "ALLOWED_META_KEYS",
    "_parse_sample_ts",
    "_sample_dict",
    "_probe_sample_file",
    "sync_samples_dir",
    "query_samples",
    "_phash_blocks",
    "_find_near_duplicate_groups",
    "find_sample_duplicates",
    "_triage_guard",
    "triage_sample",
    "batch_triage_samples",
    "purge_quarantined_sample",
    "promote_samples_to_dataset",
    "VALID_SPLITS",
    "_dataset_dict",
    "_validate_and_normalize_classes",
    "create_dataset",
    "update_dataset_classes",
    "list_datasets",
    "_serialize_item_payload",
    "_serialize_item",
    "query_dataset_items",
    "resolve_dataset_file_info",
    "resolve_dataset_file",
    "_lock_item_row",
    "MACHINE_ANNOTATION_SOURCES",
    "_check_lock_conflict",
    "claim_dataset_item",
    "claim_next_dataset_item",
    "release_dataset_item",
    "submit_annotation",
    "review_dataset_item",
    "get_annotation_history",
    "rollback_annotation",
    "batch_update_dataset_items",
    "auto_split_dataset",
    "VALID_EXPORT_FORMATS",
    "_format_yolo_seg_txt",
    "_release_dict",
    "_collect_dataset_archive",
    "_write_dataset_archive_to_zip_sync",
    "_write_dataset_archive_file",
    "_sha256_file_and_size",
    "_RELEASE_BUILD_STALE_SECONDS",
    "_release_reservation_is_stale",
    "_discard_release_reservation",
    "build_dataset_release",
    "export_dataset_adhoc",
    "_lock_release_row",
    "delete_dataset_release",
    "list_all_releases",
    "export_samples_archive",
    "_read_legacy_manifest",
    "_scan_legacy_images",
    "_probe_legacy_item",
    "_probe_legacy_archive",
    "import_legacy_datasets",
]
