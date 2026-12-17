"""Human annotation protection for in_review / approved items.

Contract:
- Human, MCP and preannotation annotation writes on protected items return
  409 human_annotation_protected (with item payload), including as_draft and
  force_overwrite attempts.
- Rollback on protected items returns 409 human_annotation_protected.
- Leases / claims coordinate access but never bypass the write protection.
- The review queue can still claim-next in_review items and review them.
"""

from __future__ import annotations

import pytest
from sqlalchemy import func, select

from app.db.models import Annotation, DatasetItem
from app.services.dataset.mutations import rollback_annotation, submit_annotation
from tests.helpers import (
    MAINTAINER_LOGIN,
    OWNER_LOGIN,
    cookies_for,
    seed_dataset_items,
)


PROTECTED_STATUSES = ("in_review", "approved")


async def _seed_protected_item(
    test_env, dataset_id: str, status: str, *, versions: int = 2
) -> int:
    [item_id] = await seed_dataset_items(test_env, dataset_id, 1)
    async with test_env["app"].state.session_factory() as db:
        item = await db.get(DatasetItem, item_id)
        assert item is not None
        item.status = status
        item.annotation_version = versions
        current: Annotation | None = None
        for version in range(1, versions + 1):
            ann = Annotation(
                item_id=item.id,
                version=version,
                source="human",
                author=MAINTAINER_LOGIN,
                boxes=[
                    {
                        "cls": 0,
                        "cx": 0.5,
                        "cy": 0.5,
                        "w": 0.2,
                        "h": 0.2,
                    }
                ],
                polygons=[],
            )
            db.add(ann)
            await db.flush()
            current = ann
        item.current_annotation_id = current.id if current else None
        await db.commit()
    return item_id


async def _snapshot_item(test_env, item_id: int) -> dict:
    async with test_env["app"].state.session_factory() as db:
        item = await db.get(DatasetItem, item_id)
        assert item is not None
        count = (
            await db.execute(
                select(func.count())
                .select_from(Annotation)
                .where(Annotation.item_id == item_id)
            )
        ).scalar_one()
        return {
            "status": item.status,
            "annotation_version": item.annotation_version,
            "current_annotation_id": item.current_annotation_id,
            "annotation_count": int(count),
        }


@pytest.mark.asyncio
async def test_human_submit_on_protected_items_is_rejected_without_mutation(
    test_env,
):
    client = test_env["client"]
    maintainer = cookies_for(test_env, MAINTAINER_LOGIN, "maintainer")
    owner = cookies_for(test_env, OWNER_LOGIN, "owner")

    for status in PROTECTED_STATUSES:
        item_id = await _seed_protected_item(
            test_env, f"protect_submit_{status}", status
        )
        before = await _snapshot_item(test_env, item_id)

        payloads = [
            {"boxes": [{"cls": 0, "cx": 0.1, "cy": 0.1, "w": 0.1, "h": 0.1}], "base_version": 2},
            {
                "boxes": [{"cls": 0, "cx": 0.2, "cy": 0.2, "w": 0.1, "h": 0.1}],
                "as_draft": True,
                "base_version": 2,
            },
            {
                "boxes": [{"cls": 0, "cx": 0.3, "cy": 0.3, "w": 0.1, "h": 0.1}],
                "force_overwrite": True,
                "base_version": 0,
            },
            {
                "boxes": [{"cls": 0, "cx": 0.4, "cy": 0.4, "w": 0.1, "h": 0.1}],
                "as_draft": True,
                "auto_approve": True,
                "force_overwrite": True,
                "base_version": 2,
            },
        ]
        for cookies in (maintainer, owner):
            for payload in payloads:
                res = await client.post(
                    f"/api/datasets/items/{item_id}/annotations",
                    json=payload,
                    cookies=cookies,
                )
                assert res.status_code == 409, (status, payload, res.text)
                body = res.json()
                assert body["ok"] is False
                assert body["error"] == "human_annotation_protected"
                assert body["item"]["id"] == item_id
                assert body["item"]["status"] == status
                assert body["item"]["annotation_version"] == 2

        after = await _snapshot_item(test_env, item_id)
        assert after == before


@pytest.mark.asyncio
async def test_rollback_on_protected_items_is_rejected_for_all_callers(test_env):
    client = test_env["client"]
    maintainer = cookies_for(test_env, MAINTAINER_LOGIN, "maintainer")
    owner = cookies_for(test_env, OWNER_LOGIN, "owner")

    for status in PROTECTED_STATUSES:
        item_id = await _seed_protected_item(
            test_env, f"protect_rollback_{status}", status
        )
        before = await _snapshot_item(test_env, item_id)

        for cookies in (maintainer, owner):
            res = await client.post(
                f"/api/datasets/items/{item_id}/rollback",
                json={"version": 1},
                cookies=cookies,
            )
            assert res.status_code == 409, (status, res.text)
            body = res.json()
            assert body["ok"] is False
            assert body["error"] == "human_annotation_protected"
            assert body["item"]["id"] == item_id
            assert body["item"]["status"] == status
            assert body["item"]["annotation_version"] == 2

        after = await _snapshot_item(test_env, item_id)
        assert after == before


@pytest.mark.asyncio
async def test_all_annotation_sources_are_guarded_on_protected_statuses(test_env):
    settings = test_env["settings"]
    protected_ids = {
        status: await _seed_protected_item(
            test_env, f"protect_sources_{status}", status
        )
        for status in PROTECTED_STATUSES
    }
    [pending_id] = await seed_dataset_items(test_env, "protect_machine_pending", 1)
    async with test_env["app"].state.session_factory() as db:
        for status in PROTECTED_STATUSES:
            item_id = protected_ids[status]
            for source in ("human", "ai_mcp", "preannotation"):
                for as_draft in (False, True):
                    code, payload = await submit_annotation(
                        db,
                        settings,
                        item_id=item_id,
                        actor=MAINTAINER_LOGIN,
                        actor_tier="maintainer",
                        source=source,
                        boxes=[
                            {"cls": 0, "cx": 0.5, "cy": 0.5, "w": 0.1, "h": 0.1}
                        ],
                        as_draft=as_draft,
                        auto_approve=True,
                        base_version=2,
                        force_overwrite=True,
                    )
                    assert code == 409, (status, source, as_draft, payload)
                    assert payload["error"] == "human_annotation_protected"
                    assert payload["item"]["id"] == item_id
                    assert payload["item"]["status"] == status
                    await db.rollback()

            code, payload = await rollback_annotation(
                db,
                settings,
                item_id=item_id,
                target_version=1,
                actor=OWNER_LOGIN,
                actor_tier="owner",
            )
            assert code == 409, (status, payload)
            assert payload["error"] == "human_annotation_protected"
            assert payload["item"]["status"] == status
            await db.rollback()

        # Machine guardrails still hold on editable items: preannotation never
        # auto-approves and ai_mcp still requires an active lock.
        code, payload = await submit_annotation(
            db,
            settings,
            item_id=pending_id,
            actor=MAINTAINER_LOGIN,
            actor_tier="maintainer",
            source="preannotation",
            boxes=[{"cls": 0, "cx": 0.5, "cy": 0.5, "w": 0.1, "h": 0.1}],
            as_draft=True,
            auto_approve=True,
        )
        assert code == 200, payload
        assert payload["item"]["status"] == "ai_draft"
        await db.rollback()

        code, payload = await submit_annotation(
            db,
            settings,
            item_id=pending_id,
            actor=MAINTAINER_LOGIN,
            actor_tier="maintainer",
            source="ai_mcp",
            boxes=[{"cls": 0, "cx": 0.5, "cy": 0.5, "w": 0.1, "h": 0.1}],
            auto_approve=True,
        )
        assert code == 409, payload
        assert payload["error"] == "lock_required"
        await db.rollback()


@pytest.mark.asyncio
async def test_claim_cannot_bypass_human_annotation_protection(test_env):
    client = test_env["client"]
    maintainer = cookies_for(test_env, MAINTAINER_LOGIN, "maintainer")

    for status in PROTECTED_STATUSES:
        item_id = await _seed_protected_item(
            test_env, f"protect_claim_{status}", status
        )
        before = await _snapshot_item(test_env, item_id)

        claimed = await client.post(
            f"/api/datasets/items/{item_id}/claim",
            json={"client_session_id": "tab-a"},
            cookies=maintainer,
        )
        assert claimed.status_code == 200, claimed.text
        assert claimed.json()["item"]["lock_owner"] == MAINTAINER_LOGIN

        submit = await client.post(
            f"/api/datasets/items/{item_id}/annotations",
            json={
                "boxes": [{"cls": 0, "cx": 0.1, "cy": 0.1, "w": 0.1, "h": 0.1}],
                "as_draft": True,
                "base_version": 2,
                "client_session_id": "tab-a",
            },
            cookies=maintainer,
        )
        assert submit.status_code == 409, submit.text
        assert submit.json()["error"] == "human_annotation_protected"

        rollback = await client.post(
            f"/api/datasets/items/{item_id}/rollback",
            json={"version": 1, "client_session_id": "tab-a"},
            cookies=maintainer,
        )
        assert rollback.status_code == 409, rollback.text
        assert rollback.json()["error"] == "human_annotation_protected"

        after = await _snapshot_item(test_env, item_id)
        assert after == before


@pytest.mark.asyncio
async def test_review_queue_claim_next_and_review_still_work(test_env):
    client = test_env["client"]
    maintainer = cookies_for(test_env, MAINTAINER_LOGIN, "maintainer")
    item_id = await _seed_protected_item(
        test_env, "protect_review_queue", "in_review", versions=1
    )

    queued = await client.post(
        "/api/datasets/protect_review_queue/claim-next",
        json={"client_session_id": "review-tab", "status": "in_review"},
        cookies=maintainer,
    )
    assert queued.status_code == 200, queued.text
    body = queued.json()
    assert body["empty"] is False
    assert body["item"]["id"] == item_id
    assert body["item"]["status"] == "in_review"
    assert body["item"]["lock_owner"] == MAINTAINER_LOGIN

    reviewed = await client.post(
        f"/api/datasets/items/{item_id}/review",
        json={
            "decision": "approved",
            "expected_status": "in_review",
            "base_version": 1,
            "client_session_id": "review-tab",
        },
        cookies=maintainer,
    )
    assert reviewed.status_code == 200, reviewed.text
    assert reviewed.json()["item"]["status"] == "approved"


@pytest.mark.asyncio
async def test_rollback_requires_annotate_permission(test_env):
    client = test_env["client"]
    contributor = cookies_for(test_env, "bob_core", "core")
    item_id = await _seed_protected_item(
        test_env, "protect_rollback_perm", "annotating", versions=1
    )
    res = await client.post(
        f"/api/datasets/items/{item_id}/rollback",
        json={"version": 1},
        cookies=contributor,
    )
    assert res.status_code == 403
