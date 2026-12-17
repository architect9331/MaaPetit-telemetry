"""Tests for Phase 2 optional dataset navigation capabilities."""

from __future__ import annotations

import pytest

from tests.helpers import cookies_for, seed_dataset_items


@pytest.mark.asyncio
async def test_claim_next_status_filter_after_id_and_wraparound(test_env):
    client = test_env["client"]
    maintainer = cookies_for(test_env, "alice_maint", "maintainer")

    ids = await seed_dataset_items(
        test_env,
        "cn_status_wrap_ds",
        statuses=["rejected", "pending", "pending", "pending"],
    )
    rejected_id, pending_a, pending_b, pending_c = ids

    # An explicit status filters to that status even when a higher-priority
    # rejected item exists at a lower id.
    first = await client.post(
        "/api/datasets/cn_status_wrap_ds/claim-next",
        json={
            "client_session_id": "tab-first",
            "status": "pending",
            "after_id": pending_a,
        },
        cookies=maintainer,
    )
    assert first.status_code == 200
    first_body = first.json()
    assert first_body["empty"] is False
    assert first_body["item"]["id"] == pending_b
    assert first_body["item"]["status"] == "pending"

    # Next item after the cursor in the same filtered queue.
    second = await client.post(
        "/api/datasets/cn_status_wrap_ds/claim-next",
        json={
            "client_session_id": "tab-second",
            "status": "pending",
            "after_id": pending_b,
        },
        cookies=maintainer,
    )
    assert second.status_code == 200
    assert second.json()["item"]["id"] == pending_c

    # Past the end: wrap to the first still-available item in the queue
    # (pending_a; pending_b/pending_c are already leased).
    wrapped = await client.post(
        "/api/datasets/cn_status_wrap_ds/claim-next",
        json={
            "client_session_id": "tab-wrapped",
            "status": "pending",
            "after_id": pending_c,
        },
        cookies=maintainer,
    )
    assert wrapped.status_code == 200
    assert wrapped.json()["empty"] is False
    assert wrapped.json()["item"]["id"] == pending_a
    assert wrapped.json()["item"]["id"] != rejected_id

    # The cursor item itself is never returned as its own wrap-around result.
    [only_id] = await seed_dataset_items(test_env, "cn_single_ds", 1)
    only = await client.post(
        "/api/datasets/cn_single_ds/claim-next",
        json={
            "client_session_id": "tab-only",
            "status": "pending",
            "after_id": only_id,
        },
        cookies=maintainer,
    )
    assert only.status_code == 200
    assert only.json()["empty"] is True
    assert only.json()["item"] is None

    # Omitted status/after_id preserves the historical claimable set and
    # priority ordering (rejected before pending).
    compat_ids = await seed_dataset_items(
        test_env,
        "cn_compat_ds",
        statuses=["pending", "rejected"],
    )
    compat_pending, compat_rejected = compat_ids
    compat = await client.post(
        "/api/datasets/cn_compat_ds/claim-next",
        json={},
        cookies=maintainer,
    )
    assert compat.status_code == 200
    assert compat.json()["item"]["id"] == compat_rejected

    owner = cookies_for(test_env, "architect9331", "owner")
    compat_next = await client.post(
        "/api/datasets/cn_compat_ds/claim-next",
        json={"client_session_id": "tab-compat"},
        cookies=owner,
    )
    assert compat_next.status_code == 200
    assert compat_next.json()["item"]["id"] == compat_pending


@pytest.mark.asyncio
async def test_dataset_items_locate_output_and_pagination_compatibility(test_env):
    client = test_env["client"]
    maintainer = cookies_for(test_env, "alice_maint", "maintainer")

    ids = await seed_dataset_items(
        test_env,
        "locate_caps_ds",
        statuses=["pending", "pending", "pending", "approved", "pending"],
    )
    item_ids = sorted(ids)
    fourth_id = item_ids[3]  # approved item: excluded by status=pending
    last_id = item_ids[4]

    # Existing response fields and requested pagination stay intact when locate
    # info is requested; locate reports the filtered index and page offset.
    located = await client.get(
        f"/api/datasets/locate_caps_ds/items?limit=2&offset=0&locate_item_id={last_id}",
        cookies=maintainer,
    )
    assert located.status_code == 200
    body = located.json()
    assert body["ok"] is True
    assert body["total_all"] == 5
    assert body["total_matched"] == 5
    assert body["offset"] == 0
    assert body["limit"] == 2
    assert [it["id"] for it in body["items"]] == item_ids[:2]
    assert body["dataset"]["id"] == "locate_caps_ds"
    assert body["locate"] == {
        "item_id": last_id,
        "found": True,
        "index": 4,
        "offset": 4,
        "page": 2,
        "limit": 2,
        "total_matched": 5,
    }

    # Filtered locate: an item filtered out by status reports found=False while
    # the filtered listing stays compatible.
    filtered = await client.get(
        f"/api/datasets/locate_caps_ds/items?status=pending&limit=2&locate_item_id={fourth_id}",
        cookies=maintainer,
    )
    fbody = filtered.json()
    assert fbody["total_all"] == 5
    assert fbody["total_matched"] == 4
    assert [it["id"] for it in fbody["items"]] == [
        item_ids[0],
        item_ids[1],
    ]
    assert fbody["locate"]["found"] is False
    assert fbody["locate"]["index"] is None
    assert fbody["locate"]["offset"] is None
    assert fbody["locate"]["page"] is None

    # Filtered locate that is found reports the page of the requested pagination
    # size and leaves offset/items exactly as asked.
    filtered_found = await client.get(
        f"/api/datasets/locate_caps_ds/items"
        f"?status=pending&limit=2&offset=2&locate_item_id={last_id}",
        cookies=maintainer,
    )
    ffbody = filtered_found.json()
    assert ffbody["offset"] == 2
    assert ffbody["limit"] == 2
    assert ffbody["total_matched"] == 4
    assert [it["id"] for it in ffbody["items"]] == [
        item_ids[2],
        last_id,
    ]
    assert ffbody["locate"]["found"] is True
    assert ffbody["locate"]["index"] == 3
    assert ffbody["locate"]["offset"] == 2
    assert ffbody["locate"]["page"] == 1
    assert ffbody["locate"]["limit"] == 2
    assert ffbody["locate"]["total_matched"] == 4

    # Without locate_item_id the response shape is unchanged (no locate key).
    plain = await client.get(
        "/api/datasets/locate_caps_ds/items?limit=2&offset=0",
        cookies=maintainer,
    )
    pbody = plain.json()
    assert "locate" not in pbody
    assert pbody["total_matched"] == 5
    assert [it["id"] for it in pbody["items"]] == item_ids[:2]


@pytest.mark.asyncio
async def test_claim_next_omitted_status_cursor_follows_priority_order_and_wraps(
    test_env,
):
    client = test_env["client"]
    maintainer = cookies_for(test_env, "alice_maint", "maintainer")
    pending_a, rejected_a, pending_b, rejected_b, ai_draft = await seed_dataset_items(
        test_env,
        "cn_prio_cursor_ds",
        statuses=["pending", "rejected", "pending", "rejected", "ai_draft"],
    )

    async def _claim_next(payload: dict) -> dict:
        res = await client.post(
            "/api/datasets/cn_prio_cursor_ds/claim-next",
            json=payload,
            cookies=maintainer,
        )
        assert res.status_code == 200
        return res.json()

    # Queue order for omitted/`all` status is (priority, id):
    # rejected_a, rejected_b, ai_draft, pending_a, pending_b.
    # After pending_a the next cursor entry is pending_b (same priority) even
    # though rejected_a has a lower priority and a greater numeric id.
    same_priority = await _claim_next(
        {"client_session_id": "prio-tab-a", "after_id": pending_a}
    )
    assert same_priority["empty"] is False
    assert same_priority["item"]["id"] == pending_b
    assert same_priority["item"]["status"] == "pending"

    # After the queue tail (pending_b, now also leased) wrap to queue head.
    wrapped = await _claim_next(
        {"client_session_id": "prio-tab-b", "after_id": pending_b}
    )
    assert wrapped["empty"] is False
    assert wrapped["item"]["id"] == rejected_a
    assert wrapped["item"]["status"] == "rejected"

    # After ai_draft (priority 1) the pending bucket follows, starting at its
    # lowest id even though that id is smaller than the cursor id.
    next_priority = await _claim_next(
        {"client_session_id": "prio-tab-c", "after_id": ai_draft}
    )
    assert next_priority["empty"] is False
    assert next_priority["item"]["id"] == pending_a
    assert next_priority["item"]["status"] == "pending"

    # Explicit status `all` shares the legacy claimable priority queue.
    all_status = await _claim_next(
        {
            "client_session_id": "prio-tab-d",
            "status": "all",
            "after_id": rejected_b,
        }
    )
    assert all_status["empty"] is False
    assert all_status["item"]["id"] == ai_draft
    assert all_status["item"]["status"] == "ai_draft"

    # Once higher priorities are leased, wrap within the same priority bucket
    # continues in id order and picks the remaining rejected item.
    wrapped_priority = await _claim_next(
        {"client_session_id": "prio-tab-e", "after_id": ai_draft}
    )
    assert wrapped_priority["empty"] is False
    assert wrapped_priority["item"]["id"] == rejected_b
    assert wrapped_priority["item"]["status"] == "rejected"

    # A lone item is never returned to itself when its cursor wraps.
    [only_id] = await seed_dataset_items(test_env, "cn_prio_single_ds", 1)
    only = await client.post(
        "/api/datasets/cn_prio_single_ds/claim-next",
        json={"client_session_id": "prio-only-tab", "after_id": only_id},
        cookies=maintainer,
    )
    assert only.status_code == 200
    assert only.json() == {"ok": True, "empty": True, "item": None}


@pytest.mark.asyncio
async def test_claim_next_and_locate_out_of_range_ids_do_not_overflow_postgres(
    test_env,
):
    client = test_env["client"]
    maintainer = cookies_for(test_env, "alice_maint", "maintainer")
    rejected_id, pending_id = await seed_dataset_items(
        test_env, "cn_int32_ds", statuses=["rejected", "pending"]
    )

    huge = 10**15
    omitted = await client.post(
        "/api/datasets/cn_int32_ds/claim-next",
        json={"client_session_id": "int32-tab-a", "after_id": huge},
        cookies=maintainer,
    )
    assert omitted.status_code == 200
    omitted_body = omitted.json()
    assert omitted_body["empty"] is False
    assert omitted_body["item"]["id"] == rejected_id

    negative = await client.post(
        "/api/datasets/cn_int32_ds/claim-next",
        json={
            "client_session_id": "int32-tab-b",
            "status": "pending",
            "after_id": -huge,
        },
        cookies=maintainer,
    )
    assert negative.status_code == 200
    negative_body = negative.json()
    assert negative_body["empty"] is False
    assert negative_body["item"]["id"] == pending_id

    [boundary_id] = await seed_dataset_items(test_env, "cn_int32_boundary_ds", 1)
    boundary = await client.post(
        "/api/datasets/cn_int32_boundary_ds/claim-next",
        json={
            "client_session_id": "int32-tab-c",
            "status": "pending",
            "after_id": 2_147_483_648,
        },
        cookies=maintainer,
    )
    assert boundary.status_code == 200
    assert boundary.json()["item"]["id"] == boundary_id

    first_id, _second_id = await seed_dataset_items(
        test_env, "cn_int32_exclude_ds", 2
    )
    excluded = await client.post(
        "/api/datasets/cn_int32_exclude_ds/claim-next",
        json={"client_session_id": "int32-tab-d", "exclude_item_id": huge},
        cookies=maintainer,
    )
    assert excluded.status_code == 200
    assert excluded.json()["item"]["id"] == first_id

    located = await client.get(
        f"/api/datasets/cn_int32_ds/items?locate_item_id={huge}",
        cookies=maintainer,
    )
    assert located.status_code == 200
    located_body = located.json()
    assert located_body["total_matched"] == 2
    assert located_body["locate"] == {
        "item_id": huge,
        "found": False,
        "index": None,
        "offset": None,
        "page": None,
        "limit": 24,
        "total_matched": 2,
    }

    negative_located = await client.get(
        f"/api/datasets/cn_int32_ds/items?locate_item_id={-huge}",
        cookies=maintainer,
    )
    assert negative_located.status_code == 200
    assert negative_located.json()["locate"]["item_id"] == -huge
    assert negative_located.json()["locate"]["found"] is False
