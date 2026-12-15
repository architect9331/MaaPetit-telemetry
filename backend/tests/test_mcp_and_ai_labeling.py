"""Tests for native v3 Streamable HTTP MCP toolset across tiers & AI curation/labeling workflow."""

from __future__ import annotations

import io
import json

from PIL import Image
import pytest


def _png_bytes() -> bytes:
    img = Image.new("RGB", (64, 64), (10, 80, 160))
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


async def _mcp_call(client, token: str, method: str, params: dict | None = None, req_id: int = 1):
    return await client.post(
        "/mcp",
        headers={"Authorization": f"Bearer {token}"},
        json={"jsonrpc": "2.0", "id": req_id, "method": method, "params": params or {}},
    )


@pytest.mark.asyncio
async def test_native_v3_mcp_surface_and_ai_labeling_workflow(test_env):
    client = test_env["client"]
    settings = test_env["settings"]
    cookie_for = test_env["cookie_for"]

    l1_cookies = cookie_for("carol_contrib", "contributor")
    l2_cookies = cookie_for("bob_core", "core")
    l3_cookies = cookie_for("alice_maint", "maintainer")
    owner_cookies = cookie_for("architect9331", "owner")

    # Seed telemetry + sample + datasets (YOLO & Seg)
    (settings.telemetry_dir / "20261214.jsonl").write_text(
        json.dumps({
            "ts": "20261214T10:00:00Z".replace("20261214", "2026-12-14"),
            "kind": "task_summary",
            "version": "0.2.6-beta.5",
            "client": "raw-client-1",
            "data": {"action": "maapetit.fishing", "outcome": "completed", "duration_s": 50},
        }),
        encoding="utf-8",
    )
    await client.post("/api/admin/sync", json={"target": "telemetry"}, cookies=owner_cookies)

    sdir = settings.samples_dir / "startup_ocean" / "day_bright"
    sdir.mkdir(parents=True)
    (sdir / "20261214-080000_v0.2.6-beta.5_aabbccddeeff_998877665544.png").write_bytes(_png_bytes())
    (sdir / "20261214-080001_v0.2.6-beta.5_aabbccddeeff_998877665545.png").write_bytes(_png_bytes())
    await client.post("/api/admin/sync", json={"target": "samples"}, cookies=owner_cookies)

    samples = (await client.get("/api/samples", cookies=l3_cookies)).json()["items"]
    stok_yolo, stok_seg = samples[0]["id"], samples[1]["id"]

    await client.post(
        "/api/datasets",
        json={
            "id": "ai_det_v1",
            "name": "AI Det",
            "task_type": "yolo",
            "classes": [{"id": 0, "name": "bobber", "label": "浮漂", "color": [255, 0, 0, 200]}],
        },
        cookies=l3_cookies,
    )
    await client.post(
        "/api/datasets",
        json={
            "id": "ai_seg_v1",
            "name": "AI Seg",
            "task_type": "seg",
            "classes": [{"id": 1, "name": "water", "label": "海面", "color": [0, 128, 255, 160]}],
        },
        cookies=l3_cookies,
    )

    # Issue tokens across tiers & scopes
    tok_l1 = (await client.post("/api/mcp/tokens", json={"label": "L1", "allow_annotate": True}, cookies=l1_cookies)).json()["token"]["token"]
    tok_l2 = (await client.post("/api/mcp/tokens", json={"label": "L2", "allow_annotate": False}, cookies=l2_cookies)).json()["token"]["token"]
    tok_l3_ro = (await client.post("/api/mcp/tokens", json={"label": "L3 RO", "allow_annotate": False}, cookies=l3_cookies)).json()["token"]["token"]
    tok_l3_rw_obj = (await client.post("/api/mcp/tokens", json={"label": "L3 AI", "allow_annotate": True}, cookies=l3_cookies)).json()["token"]
    tok_l3_rw = tok_l3_rw_obj["token"]

    # Legacy tools must NOT exist
    l3_rw_tool_defs = {t["name"]: t for t in (await _mcp_call(client, tok_l3_rw, "tools/list")).json()["result"]["tools"]}
    l3_rw_tools = set(l3_rw_tool_defs)
    submit_props = l3_rw_tool_defs["labeling_submit"]["inputSchema"]["properties"]["submissions"]["items"]["properties"]
    assert "base_version" in submit_props and "keep_lock" in submit_props
    assert "telemetry_overview" not in l3_rw_tools
    assert "samples_list" not in l3_rw_tools
    assert "annotations_submit" not in l3_rw_tools
    assert l3_rw_tools == {
        "platform_whoami",
        "telemetry_query",
        "diagnostics_inspect",
        "dataset_overview",
        "dataset_export_url",
        "curation_next_batch",
        "curation_triage",
        "dataset_promote_samples",
        "labeling_next_batch",
        "labeling_lock",
        "labeling_submit",
    }

    r_legacy = (await _mcp_call(client, tok_l3_rw, "tools/call", {"name": "telemetry_overview", "arguments": {}})).json()
    assert r_legacy["result"]["isError"] is True
    assert "unknown_tool" in r_legacy["result"]["content"][0]["text"]

    # L1 tools & tier gating inside telemetry_query
    l1_tools = {t["name"] for t in (await _mcp_call(client, tok_l1, "tools/list")).json()["result"]["tools"]}
    assert l1_tools == {"platform_whoami", "platform_request_access", "telemetry_query"}
    r_l1_ov = (await _mcp_call(client, tok_l1, "tools/call", {"name": "telemetry_query", "arguments": {"view": "overview"}})).json()
    assert r_l1_ov["result"]["isError"] is False
    r_l1_diff = (await _mcp_call(client, tok_l1, "tools/call", {"name": "telemetry_query", "arguments": {"view": "release_diff"}})).json()
    assert r_l1_diff["result"]["isError"] is True
    assert "insufficient_tier" in r_l1_diff["result"]["content"][0]["text"]

    # L2 diagnostics_inspect works for errors, blocked from L3 bundles
    r_l2_err = (await _mcp_call(client, tok_l2, "tools/call", {"name": "diagnostics_inspect", "arguments": {"source": "errors"}})).json()
    assert r_l2_err["result"]["isError"] is False
    r_l2_bnd = (await _mcp_call(client, tok_l2, "tools/call", {"name": "diagnostics_inspect", "arguments": {"source": "bundles"}})).json()
    assert r_l2_bnd["result"]["isError"] is True
    assert "insufficient_tier" in r_l2_bnd["result"]["content"][0]["text"]

    # L3 read-only token cannot call annotate-scoped tools
    l3_ro_tools = {t["name"] for t in (await _mcp_call(client, tok_l3_ro, "tools/list")).json()["result"]["tools"]}
    assert "labeling_next_batch" in l3_ro_tools
    assert "labeling_submit" not in l3_ro_tools
    r_ro_tri = (
        await _mcp_call(
            client,
            tok_l3_ro,
            "tools/call",
            {"name": "curation_triage", "arguments": {"items": [{"sample_token": stok_yolo, "status": "keep"}]}},
        )
    ).json()
    assert r_ro_tri["result"]["isError"] is True
    assert "insufficient_token_scope" in r_ro_tri["result"]["content"][0]["text"]

    # Full L3 AI curation -> promote -> claim -> YOLO & Seg labeling workflow
    r_cq = (await _mcp_call(client, tok_l3_rw, "tools/call", {"name": "curation_next_batch", "arguments": {"include_duplicates": True}})).json()
    cq_data = json.loads(r_cq["result"]["content"][0]["text"])
    assert len(cq_data["items"]) == 2
    assert len(cq_data["duplicates"]["exact_duplicate_groups"]) == 1
    sig_url = cq_data["items"][0]["signed_url"].replace("https://telemetry.maapetit.com", "")
    assert (await client.get(sig_url)).status_code == 200

    # Batch triage both samples as keep
    r_tri = (
        await _mcp_call(
            client,
            tok_l3_rw,
            "tools/call",
            {
                "name": "curation_triage",
                "arguments": {
                    "items": [
                        {"sample_token": stok_yolo, "status": "keep", "note": "clear", "confidence": 0.95},
                        {"sample_token": stok_seg, "status": "keep", "note": "clear", "confidence": 0.94},
                    ]
                },
            },
        )
    ).json()
    assert r_tri["result"]["isError"] is False
    assert json.loads(r_tri["result"]["content"][0]["text"])["updated"] == 2

    # Promote samples into YOLO & Seg datasets via MCP
    assert (
        await _mcp_call(
            client,
            tok_l3_rw,
            "tools/call",
            {"name": "dataset_promote_samples", "arguments": {"dataset_id": "ai_det_v1", "sample_tokens": [stok_yolo], "split": "train"}},
        )
    ).json()["result"]["isError"] is False
    assert (
        await _mcp_call(
            client,
            tok_l3_rw,
            "tools/call",
            {"name": "dataset_promote_samples", "arguments": {"dataset_id": "ai_seg_v1", "sample_tokens": [stok_seg], "split": "train"}},
        )
    ).json()["result"]["isError"] is False

    # Fetch labeling batches
    aq_yolo = json.loads(
        (await _mcp_call(client, tok_l3_rw, "tools/call", {"name": "labeling_next_batch", "arguments": {"dataset_id": "ai_det_v1"}})).json()[
            "result"
        ]["content"][0]["text"]
    )
    aq_seg = json.loads(
        (await _mcp_call(client, tok_l3_rw, "tools/call", {"name": "labeling_next_batch", "arguments": {"dataset_id": "ai_seg_v1"}})).json()[
            "result"
        ]["content"][0]["text"]
    )
    yolo_id = aq_yolo["items"][0]["id"]
    seg_id = aq_seg["items"][0]["id"]
    assert "/api/mcp/download?sig=" in aq_yolo["items"][0]["signed_image_url"]

    # AI submit without holding a lock must be rejected
    r_unlocked = (
        await _mcp_call(
            client,
            tok_l3_rw,
            "tools/call",
            {
                "name": "labeling_submit",
                "arguments": {
                    "submissions": [
                        {"item_id": yolo_id, "boxes": [{"cls": 0, "cx": 0.5, "cy": 0.5, "w": 0.2, "h": 0.2}]}
                    ]
                },
            },
        )
    ).json()
    assert r_unlocked["result"]["isError"] is True
    assert "lock_required" in r_unlocked["result"]["content"][0]["text"]

    # Claim locks
    r_lock = (
        await _mcp_call(
            client,
            tok_l3_rw,
            "tools/call",
            {"name": "labeling_lock", "arguments": {"action": "claim", "item_ids": [yolo_id, seg_id]}},
        )
    ).json()
    assert r_lock["result"]["isError"] is False
    assert json.loads(r_lock["result"]["content"][0]["text"])["succeeded"] == 2

    # Submit YOLO box & Seg polygon (verifying in_review guardrail & PNG mask generation)
    r_sub_y = (
        await _mcp_call(
            client,
            tok_l3_rw,
            "tools/call",
            {
                "name": "labeling_submit",
                "arguments": {
                    "submissions": [
                        {
                            "item_id": yolo_id,
                            "boxes": [{"cls": 0, "cx": 0.5, "cy": 0.5, "w": 0.25, "h": 0.25, "conf": 0.91}],
                            "model_hint": "gemini-vision",
                            "confidence": 0.91,
                        }
                    ]
                },
            },
        )
    ).json()
    assert r_sub_y["result"]["isError"] is False
    y_res = json.loads(r_sub_y["result"]["content"][0]["text"])
    assert y_res["results"][0]["item"]["status"] == "in_review"
    assert y_res["results"][0]["item"]["annotation_source"] == "ai_mcp"

    r_sub_s = (
        await _mcp_call(
            client,
            tok_l3_rw,
            "tools/call",
            {
                "name": "labeling_submit",
                "arguments": {
                    "submissions": [
                        {
                            "item_id": seg_id,
                            "polygons": [{"cls": 1, "points": [[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9]], "conf": 0.88}],
                            "model_hint": "sam-agent",
                            "as_draft": True,
                            "base_version": 0,
                            "keep_lock": True,
                        }
                    ]
                },
            },
        )
    ).json()
    assert r_sub_s["result"]["isError"] is False
    s_res = json.loads(r_sub_s["result"]["content"][0]["text"])
    assert s_res["results"][0]["item"]["status"] == "ai_draft"
    assert s_res["results"][0]["item"]["mask_token"]
    assert s_res["results"][0]["item"]["lock_owner"] == "alice_maint"

    # Stale base_version is rejected with version_conflict
    r_conflict = (
        await _mcp_call(
            client,
            tok_l3_rw,
            "tools/call",
            {
                "name": "labeling_submit",
                "arguments": {
                    "submissions": [
                        {
                            "item_id": seg_id,
                            "polygons": [{"cls": 1, "points": [[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9]], "conf": 0.88}],
                            "model_hint": "sam-agent",
                            "as_draft": True,
                            "base_version": 0,
                            "keep_lock": True,
                        }
                    ]
                },
            },
        )
    ).json()
    assert r_conflict["result"]["isError"] is True
    assert "version_conflict" in r_conflict["result"]["content"][0]["text"]

    # dataset_overview reflects updated counts
    ov_res = json.loads(
        (await _mcp_call(client, tok_l3_rw, "tools/call", {"name": "dataset_overview", "arguments": {"dataset_id": "ai_det_v1"}})).json()[
            "result"
        ]["content"][0]["text"]
    )
    assert ov_res["datasets"][0]["status_counts"]["in_review"] == 1

    # Disabling the MCP token immediately invalidates its previously issued signed URLs
    assert (await client.patch(f"/api/mcp/tokens/{tok_l3_rw_obj['id']}", json={"is_disabled": True}, cookies=l3_cookies)).status_code == 200
    revoked_dl = await client.get(sig_url)
    assert revoked_dl.status_code == 403
    assert "mcp_token_invalid" in revoked_dl.text


@pytest.mark.asyncio
async def test_granular_mcp_scopes_datasets_lifecycle_and_policy(test_env):
    from datetime import timedelta
    from sqlalchemy import select
    from app.db.base import utcnow
    from app.db.models import McpToken

    client = test_env["client"]
    cookie_for = test_env["cookie_for"]
    session_factory = test_env["app"].state.session_factory

    l3_cookies = cookie_for("alice_maint", "maintainer")
    owner_cookies = cookie_for("architect9331", "owner")

    await client.post(
        "/api/datasets",
        json={"id": "ai_det_v1", "name": "Det", "task_type": "yolo", "classes": [{"id": 0, "name": "bobber", "label": "浮漂"}]},
        cookies=l3_cookies,
    )
    await client.post(
        "/api/datasets",
        json={"id": "ai_seg_v1", "name": "Seg", "task_type": "seg", "classes": [{"id": 1, "name": "water", "label": "海面"}]},
        cookies=l3_cookies,
    )

    # /api/mcp/meta returns scopes, tools, datasets, policy
    meta = (await client.get("/api/mcp/meta", cookies=l3_cookies)).json()
    assert meta["ok"] is True
    assert len(meta["scopes"]) == 5
    assert all(s["allowed"] is True for s in meta["scopes"])
    assert len(meta["datasets"]) == 2

    # Issue scoped token limited to dataset:read + labeling:write on ai_det_v1 only, 30d TTL
    cr = (
        await client.post(
            "/api/mcp/tokens",
            json={
                "label": "Scoped Labeler",
                "scopes": ["dataset:read", "labeling:write"],
                "expires_in_days": 30,
                "allowed_datasets": ["ai_det_v1"],
            },
            cookies=l3_cookies,
        )
    )
    assert cr.status_code == 201
    tok_obj = cr.json()["token"]
    tok_id = tok_obj["id"]
    raw_tok = tok_obj["token"]
    assert tok_obj["expires_at"] > 0
    assert tok_obj["allowed_datasets"] == ["ai_det_v1"]

    # Tool list excludes telemetry_query, diagnostics_inspect, curation_triage
    tools = {t["name"] for t in (await _mcp_call(client, raw_tok, "tools/list")).json()["result"]["tools"]}
    assert tools == {"dataset_overview", "dataset_export_url", "curation_next_batch", "labeling_next_batch", "labeling_lock", "labeling_submit"}

    # Allowed dataset works; disallowed dataset is blocked
    ov = json.loads((await _mcp_call(client, raw_tok, "tools/call", {"name": "dataset_overview", "arguments": {}})).json()["result"]["content"][0]["text"])
    assert [d["id"] for d in ov["datasets"]] == ["ai_det_v1"]

    bad_ds = (await _mcp_call(client, raw_tok, "tools/call", {"name": "labeling_next_batch", "arguments": {"dataset_id": "ai_seg_v1"}})).json()
    assert bad_ds["result"]["isError"] is True
    assert "dataset_not_allowed" in bad_ds["result"]["content"][0]["text"]

    # Signed downloads issued to this token are scoped to its allowed_datasets and token state
    from app.services.auth_service import issue_download_sig

    settings = test_env["settings"]
    bad_ds_sig = issue_download_sig(settings, kind="dataset_release", target="ai_seg_v1", login="alice_maint", token_id=tok_id)
    bad_ds_dl = await client.get(f"/api/mcp/download?sig={bad_ds_sig}")
    assert bad_ds_dl.status_code == 403 and "dataset_not_allowed" in bad_ds_dl.text
    ok_ds_sig = issue_download_sig(settings, kind="dataset_release", target="ai_det_v1", login="alice_maint", token_id=tok_id)
    assert (await client.get(f"/api/mcp/download?sig={ok_ds_sig}")).status_code == 404

    # Disable token -> 401; re-enable + expand scope -> 200
    assert (await client.patch(f"/api/mcp/tokens/{tok_id}", json={"is_disabled": True}, cookies=l3_cookies)).status_code == 200
    assert (await _mcp_call(client, raw_tok, "tools/list")).status_code == 401
    disabled_dl = await client.get(f"/api/mcp/download?sig={ok_ds_sig}")
    assert disabled_dl.status_code == 403 and "mcp_token_invalid" in disabled_dl.text

    up = await client.patch(
        f"/api/mcp/tokens/{tok_id}",
        json={"is_disabled": False, "scopes": ["telemetry:read", "dataset:read", "labeling:write"]},
        cookies=l3_cookies,
    )
    assert up.status_code == 200
    whoami = json.loads((await _mcp_call(client, raw_tok, "tools/call", {"name": "platform_whoami", "arguments": {}})).json()["result"]["content"][0]["text"])
    assert whoami["token_id"] == tok_id
    assert whoami["allowed_datasets"] == ["ai_det_v1"]

    # Personal call log & token call_count updated
    my_calls = (await client.get(f"/api/mcp/calls?token_id={tok_id}", cookies=l3_cookies)).json()["calls"]
    assert len(my_calls) >= 2
    assert my_calls[0]["token_id"] == tok_id

    # Global write kill-switch hides write tools and blocks labeling_submit
    pol = await client.post("/api/admin/mcp", json={"action": "update_policy", "global_write_enabled": False}, cookies=owner_cookies)
    assert pol.status_code == 200
    tools_ro = {t["name"] for t in (await _mcp_call(client, raw_tok, "tools/list")).json()["result"]["tools"]}
    assert "labeling_submit" not in tools_ro
    blk = (await _mcp_call(client, raw_tok, "tools/call", {"name": "labeling_submit", "arguments": {"submissions": [{"item_id": 1}]}})).json()
    assert blk["result"]["isError"] is True
    assert "global_mcp_write_disabled" in blk["result"]["content"][0]["text"]
    await client.post("/api/admin/mcp", json={"action": "update_policy", "global_write_enabled": True}, cookies=owner_cookies)

    # Rotate token -> old invalidated, new works
    rot = await client.post(f"/api/mcp/tokens/{tok_id}/rotate", cookies=l3_cookies)
    assert rot.status_code == 201
    new_tok_id = rot.json()["token"]["id"]
    new_raw_tok = rot.json()["token"]["token"]
    assert (await _mcp_call(client, raw_tok, "tools/list")).status_code == 401
    assert (await _mcp_call(client, new_raw_tok, "tools/list")).status_code == 200

    # Expired token rejected
    async with session_factory() as db:
        row = (await db.execute(select(McpToken).where(McpToken.id == new_tok_id))).scalar_one()
        row.expires_at = utcnow() - timedelta(minutes=5)
        await db.commit()
    assert (await _mcp_call(client, new_raw_tok, "tools/list")).status_code == 401

    # Owner admin summary & bulk revoke
    adm = (await client.get("/api/admin/mcp", cookies=owner_cookies)).json()
    assert adm["stats"]["expired_tokens"] >= 1
    assert (await client.post("/api/admin/mcp", json={"action": "revoke_user_tokens", "login": "alice_maint"}, cookies=owner_cookies)).status_code == 200

