"""Shared helpers for backend tests (dataset seeding, cookies)."""

from __future__ import annotations

import secrets
from typing import Any

from app.db.models import Dataset, DatasetItem

MAINTAINER_LOGIN = "alice_maint"
OWNER_LOGIN = "architect9331"


def cookies_for(
    test_env: dict[str, Any],
    login: str = MAINTAINER_LOGIN,
    tier: str = "maintainer",
) -> dict[str, str]:
    """Issue session cookies for a roster member through the test fixture."""
    return test_env["cookie_for"](login, tier)


async def seed_dataset_items(
    test_env: dict[str, Any],
    dataset_id: str,
    n_items: int | None = None,
    *,
    statuses: list[str] | None = None,
    status: str = "pending",
    splits: list[str] | None = None,
    split: str = "train",
    task_type: str = "yolo",
    classes: list[dict[str, Any]] | None = None,
    with_sha256: bool = False,
) -> list[int]:
    """Insert a dataset plus N items directly and return their ids in order."""
    app = test_env["app"]
    if statuses is not None:
        count = len(statuses)
    else:
        count = int(n_items or 0)
    item_classes = classes or [{"id": 0, "name": "fish", "label": "鱼影"}]
    async with app.state.session_factory() as db:
        db.add(
            Dataset(
                id=dataset_id,
                name=f"Test dataset {dataset_id}",
                task_type=task_type,
                classes=item_classes,
                created_by=OWNER_LOGIN,
            )
        )
        await db.flush()
        items: list[DatasetItem] = []
        for i in range(count):
            tok = secrets.token_hex(8)
            kwargs: dict[str, Any] = {}
            if with_sha256:
                kwargs["sha256"] = secrets.token_hex(32)
            item = DatasetItem(
                dataset_id=dataset_id,
                token=tok,
                filename=f"{i}.png",
                rel_image_path=f"{dataset_id}/images/train/{i}.png",
                width=64,
                height=64,
                split=splits[i] if splits else split,
                status=statuses[i] if statuses else status,
                **kwargs,
            )
            db.add(item)
            items.append(item)
        await db.commit()
        return [it.id for it in items]
