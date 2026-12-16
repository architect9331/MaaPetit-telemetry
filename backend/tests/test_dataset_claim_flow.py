"""Sequential claim contention and claim-next distribution tests (SQLite/PostgreSQL)."""

from __future__ import annotations

import secrets
from datetime import timedelta

import pytest

from app.db.base import utcnow
from app.db.models import Annotation, Dataset, DatasetItem


async def _seed_dataset(test_env, dataset_id: str, n_items: int) -> list[int]:
    app = test_env["app"]
    async with app.state.session_factory() as db:
        db.add(
            Dataset(
                id=dataset_id,
                name=f"Claim flow {dataset_id}",
                task_type="yolo",
                classes=[{"id": 0, "name": "fish", "label": "鱼影"}],
                created_by="architect9331",
            )
        )
        await db.flush()
        items = []
        for i in range(n_items):
            tok = secrets.token_hex(8)
            item = DatasetItem(
                dataset_id=dataset_id,
                token=tok,
                filename=f"{i}.png",
                rel_image_path=f"{dataset_id}/images/train/{i}.png",
                width=64,
                height=64,
                split="train",
                status="pending",
            )
            db.add(item)
            items.append(item)
        await db.commit()
        return [it.id for it in items]


@pytest.mark.asyncio
async def test_sequential_claim_conflict_and_claim_next_distribution(test_env):
    client = test_env["client"]
    cookie_for = test_env["cookie_for"]
    first = cookie_for("alice_maint", "maintainer")
    second = cookie_for("architect9331", "owner")
    item1, item2 = await _seed_dataset(test_env, "claim_flow_ds", 2)

    claimed = await client.post(
        f"/api/datasets/items/{item1}/claim",
        json={"client_session_id": "tab-a"},
        cookies=first,
    )
    assert claimed.status_code == 200

    clash = await client.post(
        f"/api/datasets/items/{item1}/claim",
        json={"client_session_id": "tab-b"},
        cookies=second,
    )
    assert clash.status_code == 409
    assert clash.json()["error"] == "item_locked"

    next_res = await client.post(
        "/api/datasets/claim_flow_ds/claim-next",
        json={"client_session_id": "tab-b"},
        cookies=second,
    )
    assert next_res.status_code == 200
    next_body = next_res.json()
    assert next_body["empty"] is False
    assert next_body["item"]["id"] == item2

    none_left = await client.post(
        "/api/datasets/claim_flow_ds/claim-next",
        json={"client_session_id": "tab-a", "exclude_item_id": item1},
        cookies=first,
    )
    assert none_left.status_code == 200
    assert none_left.json()["empty"] is True
    assert none_left.json()["item"] is None


@pytest.mark.asyncio
async def test_available_filter_matches_legacy_blank_session_ownership(test_env):
    app = test_env["app"]
    client = test_env["client"]
    maintainer = test_env["cookie_for"]("alice_maint", "maintainer")
    async with app.state.session_factory() as db:
        db.add(
            Dataset(
                id="blank_session_ds",
                name="Blank session",
                task_type="yolo",
                classes=[{"id": 0, "name": "fish", "label": "鱼影"}],
                created_by="alice_maint",
            )
        )
        await db.flush()
        item = DatasetItem(
            dataset_id="blank_session_ds",
            token="legacy-session-lock",
            filename="legacy.png",
            rel_image_path="blank_session_ds/images/train/legacy.png",
            status="pending",
            lock_owner="alice_maint",
            lock_session_id="",
            lock_expires_at=utcnow() + timedelta(minutes=5),
        )
        db.add(item)
        await db.commit()
        item_id = item.id

    visible = await client.get(
        "/api/datasets/blank_session_ds/items"
        "?available_only=true&client_session_id=tab-a",
        cookies=maintainer,
    )
    assert visible.status_code == 200
    assert [row["id"] for row in visible.json()["items"]] == [item_id]
    resumed = await client.post(
        "/api/datasets/blank_session_ds/claim-next",
        json={"client_session_id": "tab-a"},
        cookies=maintainer,
    )
    assert resumed.status_code == 200
    assert resumed.json()["item"]["id"] == item_id


@pytest.mark.asyncio
async def test_review_rejects_stale_status_or_annotation_version(test_env):
    app = test_env["app"]
    client = test_env["client"]
    owner = test_env["cookie_for"]("architect9331", "owner")
    ids = await _seed_dataset(test_env, "review_precondition_ds", 2)
    async with app.state.session_factory() as db:
        first, second = [await db.get(DatasetItem, item_id) for item_id in ids]
        first.status = "in_review"
        first.annotation_version = 1
        second.status = "approved"
        second.annotation_version = 1
        for item in (first, second):
            annotation = Annotation(
                item_id=item.id,
                version=1,
                source="human",
                author="alice_maint",
                boxes=[],
                polygons=[],
            )
            db.add(annotation)
            await db.flush()
            item.current_annotation_id = annotation.id
        await db.commit()

    stale_version = await client.post(
        f"/api/datasets/items/{ids[0]}/review",
        json={"decision": "approved", "base_version": 0, "expected_status": "in_review"},
        cookies=owner,
    )
    assert stale_version.status_code == 409
    assert stale_version.json()["error"] == "version_conflict"

    stale_status = await client.post(
        f"/api/datasets/items/{ids[1]}/review",
        json={"decision": "approved", "base_version": 1, "expected_status": "in_review"},
        cookies=owner,
    )
    assert stale_status.status_code == 409
    assert stale_status.json()["error"] == "version_conflict"
