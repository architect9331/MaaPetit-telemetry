"""Focused tests for lease-aware dataset item queries."""

from __future__ import annotations

from datetime import timedelta

import pytest

from app.db.base import utcnow
from app.db.models import Dataset, DatasetItem


@pytest.mark.asyncio
async def test_dataset_items_available_filter_preserves_stats_and_pagination(test_env):
    app = test_env["app"]
    client = test_env["client"]
    cookie_for = test_env["cookie_for"]
    maintainer = cookie_for("alice_maint", "maintainer")

    async with app.state.session_factory() as db:
        db.add(
            Dataset(
                id="lease_filter_ds",
                name="Lease filter",
                task_type="yolo",
                classes=[{"id": 0, "name": "fish", "label": "fish"}],
                created_by="alice_maint",
            )
        )
        now = utcnow()
        rows = [
            DatasetItem(
                dataset_id="lease_filter_ds",
                token="lease-unlocked",
                filename="01-unlocked.png",
                rel_image_path="lease_filter_ds/images/train/01-unlocked.png",
                split="train",
                status="pending",
            ),
            DatasetItem(
                dataset_id="lease_filter_ds",
                token="lease-expired",
                filename="02-expired.png",
                rel_image_path="lease_filter_ds/images/train/02-expired.png",
                split="train",
                status="pending",
                lock_owner="other_user",
                lock_session_id="other-tab",
                lock_expires_at=now - timedelta(minutes=1),
            ),
            DatasetItem(
                dataset_id="lease_filter_ds",
                token="lease-other-user",
                filename="03-other-user.png",
                rel_image_path="lease_filter_ds/images/train/03-other-user.png",
                split="train",
                status="pending",
                lock_owner="other_user",
                lock_session_id="other-tab",
                lock_expires_at=now + timedelta(minutes=10),
            ),
            DatasetItem(
                dataset_id="lease_filter_ds",
                token="lease-other-session",
                filename="04-other-session.png",
                rel_image_path="lease_filter_ds/images/train/04-other-session.png",
                split="train",
                status="pending",
                lock_owner="alice_maint",
                lock_session_id="other-tab",
                lock_expires_at=now + timedelta(minutes=10),
            ),
            DatasetItem(
                dataset_id="lease_filter_ds",
                token="lease-current-session",
                filename="05-current-session.png",
                rel_image_path="lease_filter_ds/images/train/05-current-session.png",
                split="train",
                status="pending",
                lock_owner="alice_maint",
                lock_session_id="workbench-tab",
                lock_expires_at=now + timedelta(minutes=10),
            ),
            DatasetItem(
                dataset_id="lease_filter_ds",
                token="lease-approved",
                filename="06-approved.png",
                rel_image_path="lease_filter_ds/images/val/06-approved.png",
                split="val",
                status="approved",
            ),
        ]
        db.add_all(rows)
        await db.commit()

    # The default remains the complete dataset, and explicitly disabling the
    # filter has the same result.
    default_body = (
        await client.get("/api/datasets/lease_filter_ds/items", cookies=maintainer)
    ).json()
    disabled_body = (
        await client.get(
            "/api/datasets/lease_filter_ds/items?available_only=false",
            cookies=maintainer,
        )
    ).json()
    assert [item["id"] for item in default_body["items"]] == [
        item["id"] for item in disabled_body["items"]
    ]
    assert default_body["total_matched"] == disabled_body["total_matched"] == 6

    # Full-dataset facets remain unchanged while the available result is
    # filtered and paginated in SQL.
    first_page = (
        await client.get(
            "/api/datasets/lease_filter_ds/items"
            "?available_only=true&client_session_id=workbench-tab&limit=2&offset=0",
            cookies=maintainer,
        )
    ).json()
    second_page = (
        await client.get(
            "/api/datasets/lease_filter_ds/items"
            "?available_only=true&client_session_id=workbench-tab&limit=2&offset=2",
            cookies=maintainer,
        )
    ).json()

    assert first_page["total_all"] == second_page["total_all"] == 6
    assert first_page["total_matched"] == second_page["total_matched"] == 4
    assert first_page["dataset"]["status_counts"] == {"pending": 5, "approved": 1}
    assert first_page["dataset"]["split_counts"] == {"train": 5, "val": 1}
    assert [item["name"] for item in first_page["items"]] == [
        "01-unlocked.png",
        "02-expired.png",
    ]
    assert [item["name"] for item in second_page["items"]] == [
        "05-current-session.png",
        "06-approved.png",
    ]


@pytest.mark.asyncio
async def test_dataset_items_available_filter_uses_authenticated_actor(test_env):
    app = test_env["app"]
    client = test_env["client"]
    cookie_for = test_env["cookie_for"]
    maintainer = cookie_for("alice_maint", "maintainer")
    owner = cookie_for("architect9331", "owner")

    async with app.state.session_factory() as db:
        db.add(
            Dataset(
                id="lease_actor_ds",
                name="Lease actor",
                task_type="yolo",
                classes=[{"id": 0, "name": "fish", "label": "fish"}],
                created_by="alice_maint",
            )
        )
        now = utcnow()
        db.add_all(
            [
                DatasetItem(
                    dataset_id="lease_actor_ds",
                    token="actor-owned",
                    filename="01-actor-owned.png",
                    rel_image_path="lease_actor_ds/images/train/01-actor-owned.png",
                    lock_owner="alice_maint",
                    lock_session_id="maintainer-tab",
                    lock_expires_at=now + timedelta(minutes=10),
                ),
                DatasetItem(
                    dataset_id="lease_actor_ds",
                    token="owner-owned",
                    filename="02-owner-owned.png",
                    rel_image_path="lease_actor_ds/images/train/02-owner-owned.png",
                    lock_owner="architect9331",
                    lock_session_id="owner-tab",
                    lock_expires_at=now + timedelta(minutes=10),
                ),
            ]
        )
        await db.commit()

    maintainer_items = (
        await client.get(
            "/api/datasets/lease_actor_ds/items"
            "?available_only=true&client_session_id=maintainer-tab",
            cookies=maintainer,
        )
    ).json()["items"]
    owner_items = (
        await client.get(
            "/api/datasets/lease_actor_ds/items"
            "?available_only=true&client_session_id=owner-tab",
            cookies=owner,
        )
    ).json()["items"]
    assert [item["name"] for item in maintainer_items] == ["01-actor-owned.png"]
    assert [item["name"] for item in owner_items] == ["02-owner-owned.png"]


@pytest.mark.asyncio
async def test_dataset_items_available_filter_empty_session_does_not_match_any_tab(
    test_env,
):
    app = test_env["app"]
    client = test_env["client"]
    maintainer = test_env["cookie_for"]("alice_maint", "maintainer")

    async with app.state.session_factory() as db:
        db.add(
            Dataset(
                id="lease_empty_sid_ds",
                name="Lease empty sid",
                task_type="yolo",
                classes=[{"id": 0, "name": "fish", "label": "fish"}],
                created_by="alice_maint",
            )
        )
        now = utcnow()
        db.add_all(
            [
                DatasetItem(
                    dataset_id="lease_empty_sid_ds",
                    token="sid-unlocked",
                    filename="01-unlocked.png",
                    rel_image_path="lease_empty_sid_ds/images/train/01-unlocked.png",
                    split="train",
                    status="pending",
                ),
                DatasetItem(
                    dataset_id="lease_empty_sid_ds",
                    token="sid-other-user",
                    filename="02-other-user.png",
                    rel_image_path="lease_empty_sid_ds/images/train/02-other-user.png",
                    split="train",
                    status="pending",
                    lock_owner="other_user",
                    lock_session_id="other-tab",
                    lock_expires_at=now + timedelta(minutes=10),
                ),
                DatasetItem(
                    dataset_id="lease_empty_sid_ds",
                    token="sid-own-tab",
                    filename="03-own-tab.png",
                    rel_image_path="lease_empty_sid_ds/images/train/03-own-tab.png",
                    split="train",
                    status="pending",
                    lock_owner="alice_maint",
                    lock_session_id="workbench-tab",
                    lock_expires_at=now + timedelta(minutes=10),
                ),
                DatasetItem(
                    dataset_id="lease_empty_sid_ds",
                    token="sid-own-legacy",
                    filename="04-own-legacy.png",
                    rel_image_path="lease_empty_sid_ds/images/train/04-own-legacy.png",
                    split="train",
                    status="pending",
                    lock_owner="alice_maint",
                    lock_session_id="",
                    lock_expires_at=now + timedelta(minutes=10),
                ),
            ]
        )
        await db.commit()

    empty_sid = (
        await client.get(
            "/api/datasets/lease_empty_sid_ds/items"
            "?available_only=true&client_session_id=",
            cookies=maintainer,
        )
    ).json()
    whitespace_sid = (
        await client.get(
            "/api/datasets/lease_empty_sid_ds/items"
            "?available_only=true&client_session_id=%20%20",
            cookies=maintainer,
        )
    ).json()

    # An empty session id matches unlocked items and legacy locks without a
    # session id, but must never match a live lock held by one of the actor's
    # tabs (or by another account).
    expected = ["01-unlocked.png", "04-own-legacy.png"]
    assert [item["name"] for item in empty_sid["items"]] == expected
    assert [item["name"] for item in whitespace_sid["items"]] == expected
    assert empty_sid["total_matched"] == whitespace_sid["total_matched"] == 2


@pytest.mark.asyncio
async def test_dataset_items_available_filter_treats_missing_expiry_as_unlocked(
    test_env,
):
    app = test_env["app"]
    client = test_env["client"]
    maintainer = test_env["cookie_for"]("alice_maint", "maintainer")

    async with app.state.session_factory() as db:
        db.add(
            Dataset(
                id="lease_null_expiry_ds",
                name="Lease null expiry",
                task_type="yolo",
                classes=[{"id": 0, "name": "fish", "label": "fish"}],
                created_by="alice_maint",
            )
        )
        db.add_all(
            [
                DatasetItem(
                    dataset_id="lease_null_expiry_ds",
                    token="null-expiry-other",
                    filename="01-null-expiry-other.png",
                    rel_image_path=(
                        "lease_null_expiry_ds/images/train/01-null-expiry-other.png"
                    ),
                    split="train",
                    status="pending",
                    lock_owner="other_user",
                    lock_session_id="other-tab",
                    lock_expires_at=None,
                ),
                DatasetItem(
                    dataset_id="lease_null_expiry_ds",
                    token="null-expiry-own",
                    filename="02-null-expiry-own.png",
                    rel_image_path=(
                        "lease_null_expiry_ds/images/train/02-null-expiry-own.png"
                    ),
                    split="train",
                    status="pending",
                    lock_owner="alice_maint",
                    lock_session_id="workbench-tab",
                    lock_expires_at=None,
                ),
                DatasetItem(
                    dataset_id="lease_null_expiry_ds",
                    token="active-other",
                    filename="03-active-other.png",
                    rel_image_path="lease_null_expiry_ds/images/train/03-active-other.png",
                    split="train",
                    status="pending",
                    lock_owner="other_user",
                    lock_session_id="other-tab",
                    lock_expires_at=utcnow() + timedelta(minutes=10),
                ),
            ]
        )
        await db.commit()

    body = (
        await client.get(
            "/api/datasets/lease_null_expiry_ds/items"
            "?available_only=true&client_session_id=workbench-tab",
            cookies=maintainer,
        )
    ).json()
    # Lock activity requires both an owner and a future expiry everywhere else
    # (_check_lock_conflict, _serialize_item_payload), so an owner with a NULL
    # expiry is treated as an inactive/legacy lock and stays claimable.
    assert [item["name"] for item in body["items"]] == [
        "01-null-expiry-other.png",
        "02-null-expiry-own.png",
    ]
    assert body["total_matched"] == 2
