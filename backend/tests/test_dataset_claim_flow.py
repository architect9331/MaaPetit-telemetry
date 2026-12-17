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
    stale_version_body = stale_version.json()
    assert stale_version_body["error"] == "version_conflict"
    assert stale_version_body["server_version"] == 1
    assert stale_version_body["base_version"] == 0
    assert stale_version_body["item"]["id"] == ids[0]

    stale_status = await client.post(
        f"/api/datasets/items/{ids[1]}/review",
        json={"decision": "approved", "base_version": 1, "expected_status": "in_review"},
        cookies=owner,
    )
    assert stale_status.status_code == 409
    stale_status_body = stale_status.json()
    assert stale_status_body["error"] == "status_conflict"
    assert stale_status_body["expected_status"] == "in_review"
    assert stale_status_body["server_status"] == "approved"
    assert stale_status_body["server_version"] == 1
    assert stale_status_body["item"]["id"] == ids[1]
    # A status-only conflict must not look like annotation content drift, which
    # is what clients use to decide whether to open the merge dialog.
    assert "base_version" not in stale_status_body


async def _seed_reviewable_item(
    test_env,
    dataset_id: str,
    *,
    status: str = "in_review",
    version: int = 1,
) -> int:
    ids = await _seed_dataset(test_env, dataset_id, 1)
    app = test_env["app"]
    async with app.state.session_factory() as db:
        item = await db.get(DatasetItem, ids[0])
        item.status = status
        item.annotation_version = version
        annotation = Annotation(
            item_id=item.id,
            version=version,
            source="human",
            author="alice_maint",
            boxes=[],
            polygons=[],
        )
        db.add(annotation)
        await db.flush()
        item.current_annotation_id = annotation.id
        await db.commit()
    return ids[0]


@pytest.mark.asyncio
async def test_review_status_conflict_without_base_version(test_env):
    client = test_env["client"]
    owner = test_env["cookie_for"]("architect9331", "owner")
    item_id = await _seed_reviewable_item(
        test_env, "review_status_only_ds", status="approved", version=2
    )

    res = await client.post(
        f"/api/datasets/items/{item_id}/review",
        json={"decision": "approved", "expected_status": "in_review"},
        cookies=owner,
    )
    assert res.status_code == 409
    body = res.json()
    assert body["ok"] is False
    assert body["error"] == "status_conflict"
    assert body["expected_status"] == "in_review"
    assert body["server_status"] == "approved"
    assert body["server_version"] == 2
    assert body["item"]["id"] == item_id
    assert "base_version" not in body


@pytest.mark.asyncio
async def test_review_status_conflict_takes_precedence_over_version_conflict(test_env):
    client = test_env["client"]
    owner = test_env["cookie_for"]("architect9331", "owner")
    item_id = await _seed_reviewable_item(
        test_env, "review_both_conflicts_ds", status="approved", version=2
    )

    res = await client.post(
        f"/api/datasets/items/{item_id}/review",
        json={
            "decision": "approved",
            "base_version": 1,
            "expected_status": "in_review",
        },
        cookies=owner,
    )
    assert res.status_code == 409
    body = res.json()
    assert body["ok"] is False
    assert body["error"] == "status_conflict"
    assert body["expected_status"] == "in_review"
    assert body["server_status"] == "approved"
    assert body["server_version"] == 2
    assert body["item"]["id"] == item_id
    assert "base_version" not in body


@pytest.mark.asyncio
async def test_review_accepts_matching_status_and_version(test_env):
    client = test_env["client"]
    owner = test_env["cookie_for"]("architect9331", "owner")
    item_id = await _seed_reviewable_item(test_env, "review_match_ds")

    res = await client.post(
        f"/api/datasets/items/{item_id}/review",
        json={"decision": "approved", "base_version": 1, "expected_status": "in_review"},
        cookies=owner,
    )
    assert res.status_code == 200
    body = res.json()
    assert body["ok"] is True
    assert body["item"]["status"] == "approved"


@pytest.mark.asyncio
async def test_review_omitting_optional_preconditions_succeeds(test_env):
    client = test_env["client"]
    owner = test_env["cookie_for"]("architect9331", "owner")

    # base_version provided, expected_status omitted
    version_only_id = await _seed_reviewable_item(test_env, "review_omit_status_ds")
    version_only = await client.post(
        f"/api/datasets/items/{version_only_id}/review",
        json={"decision": "approved", "base_version": 1},
        cookies=owner,
    )
    assert version_only.status_code == 200
    assert version_only.json()["item"]["status"] == "approved"

    # both optional preconditions omitted (backward-compatible minimal payload)
    minimal_id = await _seed_reviewable_item(test_env, "review_omit_both_ds")
    minimal = await client.post(
        f"/api/datasets/items/{minimal_id}/review",
        json={"decision": "rejected"},
        cookies=owner,
    )
    assert minimal.status_code == 200
    assert minimal.json()["item"]["status"] == "rejected"
