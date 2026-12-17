"""Dataset domain package.

Modules:
- ``datasets``: dataset CRUD, class config, list/status/split info, batch ops
- ``items``: item serialization, list queries, file resolution, locate
- ``leases``: lock predicates, lock/conflict checks, claim/claim-next/release
- ``mutations``: submit, review, rollback, history and conflict payloads
"""

from __future__ import annotations

from app.services.dataset.datasets import (
    VALID_SPLITS,
    _dataset_dict,
    _validate_and_normalize_classes,
    auto_split_dataset,
    batch_update_dataset_items,
    create_dataset,
    list_datasets,
    update_dataset_classes,
)
from app.services.dataset.items import (
    query_dataset_items,
    resolve_dataset_file,
    resolve_dataset_file_info,
)
from app.services.dataset.leases import (
    CLAIMABLE_STATUSES,
    _check_lock_conflict,
    _lock_item_row,
    _serialize_item,
    _serialize_item_payload,
    available_lock_condition,
    claim_dataset_item,
    claim_next_dataset_item,
    is_lock_active,
    lock_conflict_payload,
    lock_conflict_response,
    normalize_actor,
    normalize_session_id,
    own_lock_condition,
    owns_active_lock,
    release_dataset_item,
)
from app.services.dataset.mutations import (
    MACHINE_ANNOTATION_SOURCES,
    _version_conflict_response,
    get_annotation_history,
    review_dataset_item,
    rollback_annotation,
    submit_annotation,
)

__all__ = [
    "VALID_SPLITS",
    "_dataset_dict",
    "_validate_and_normalize_classes",
    "create_dataset",
    "update_dataset_classes",
    "list_datasets",
    "batch_update_dataset_items",
    "auto_split_dataset",
    "_serialize_item_payload",
    "_serialize_item",
    "query_dataset_items",
    "resolve_dataset_file_info",
    "resolve_dataset_file",
    "CLAIMABLE_STATUSES",
    "normalize_actor",
    "normalize_session_id",
    "is_lock_active",
    "owns_active_lock",
    "own_lock_condition",
    "available_lock_condition",
    "lock_conflict_payload",
    "lock_conflict_response",
    "_lock_item_row",
    "_check_lock_conflict",
    "claim_dataset_item",
    "claim_next_dataset_item",
    "release_dataset_item",
    "MACHINE_ANNOTATION_SOURCES",
    "_version_conflict_response",
    "submit_annotation",
    "review_dataset_item",
    "get_annotation_history",
    "rollback_annotation",
]
