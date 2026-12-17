"""Tests for telemetry JSONL ingestion, release filtering, dashboard, diff, GlitchTip, Feedback, and Bundles."""

from __future__ import annotations

import io
import json
import zipfile

import pytest


@pytest.mark.asyncio
async def test_telemetry_ingest_dashboard_and_diff(test_env):
    client = test_env["client"]
    settings = test_env["settings"]
    cookie_for = test_env["cookie_for"]
    owner_cookies = cookie_for("architect9331", "owner")
    l1_cookies = cookie_for("carol_contrib", "contributor")
    l2_cookies = cookie_for("bob_core", "core")

    lines = [
        {
            "ts": "2026-12-14T10:00:00Z",
            "kind": "task_summary",
            "version": "0.2.6-beta.5",
            "client": "raw-client-aaa",
            "data": {
                "action": "maapetit.tree_chopping",
                "outcome": "completed",
                "duration_s": 180,
                "metrics": {"route_style": "line", "line_detector": "ai", "seg_backend": "dml", "trees_chopped": 14, "stop_reason": "route_end"},
            },
        },
        {
            "ts": "2026-12-14T10:10:00Z",
            "kind": "task_summary",
            "version": "0.2.6-beta.5",
            "client": "raw-client-bbb",
            "data": {
                "action": "maapetit.tree_chopping",
                "outcome": "failed",
                "duration_s": 80,
                "metrics": {"route_style": "line", "line_detector": "cv", "seg_backend": "cv", "trees_chopped": 4, "stop_reason": "line_lost"},
            },
        },
        {
            "ts": "2026-12-14T10:20:00Z",
            "kind": "env_profile",
            "version": "0.2.6-beta.5",
            "client": "raw-client-aaa",
            "data": {"os": "windows", "os_major": "win11", "cpu_cores": 16, "ort_provider": "dml", "aspect": "16:9", "frame_wh": [1920, 1080], "capture_ms_p50": 12.1},
        },
        # Unreleased version filtered out
        {
            "ts": "2026-12-14T10:22:00Z",
            "kind": "task_summary",
            "version": "100.0.3",
            "client": "unrel1",
            "data": {"action": "maapetit.tree_chopping", "outcome": "failed", "duration_s": 10},
        },
        # Future unknown action auto-introspection
        {
            "ts": "2026-12-14T10:25:00Z",
            "kind": "task_summary",
            "version": "0.2.6-beta.5",
            "client": "future1",
            "data": {"action": "maapetit.future_mining", "outcome": "completed", "duration_s": 88, "metrics": {"ores": 14, "pickaxe_mode": "ai_v2"}},
        },
        # Older official version for diff
        *[
            {
                "ts": f"2026-12-13T10:0{i}:00Z",
                "kind": "task_summary",
                "version": "0.2.6-beta.4",
                "client": f"c{i}",
                "data": {"action": "maapetit.tree_chopping", "outcome": "completed", "duration_s": 120},
            }
            for i in range(6)
        ],
    ]
    (settings.telemetry_dir / "20261214.jsonl").write_text("\n".join(json.dumps(x) for x in lines), encoding="utf-8")

    # Trigger telemetry ingest via admin sync
    r_sync = await client.post("/api/admin/sync", json={"target": "telemetry"}, cookies=owner_cookies)
    assert r_sync.status_code == 200
    assert r_sync.json()["result"]["inserted"] == len(lines)

    # Idempotent re-sync inserts 0
    r_sync2 = await client.post("/api/admin/sync", json={"target": "telemetry"}, cookies=owner_cookies)
    assert r_sync2.status_code == 200
    assert r_sync2.json()["result"]["inserted"] == 0

    # L2 dashboard sees full details, unreleased filtered, raw client never exposed
    r_l2 = await client.get("/api/dashboard?days=7", cookies=l2_cookies)
    assert r_l2.status_code == 200
    d2 = r_l2.json()
    assert "raw-client-aaa" not in r_l2.text
    assert d2["overview"]["filtered_unreleased_events"] == 1
    assert "maapetit.future_mining" in d2["action_details"]
    assert d2["action_details"]["maapetit.future_mining"]["numeric"][0]["sum"] == 14.0
    assert d2["env"]["os_major"]["win11"] == 1

    # L1 dashboard strips L2 panels & action_details
    r_l1 = await client.get("/api/dashboard?days=7", cookies=l1_cookies)
    assert r_l1.status_code == 200
    d1 = r_l1.json()
    assert "tree_chopping" not in d1
    assert "action_details" not in d1
    assert all(p["min_rank"] <= 1 for p in d1["panels"])

    # L1 cannot call /api/diff; L2 can
    assert (await client.get("/api/diff", cookies=l1_cookies)).status_code == 403
    r_diff = await client.get("/api/diff?base=0.2.6-beta.4&target=0.2.6-beta.5", cookies=l2_cookies)
    assert r_diff.status_code == 200
    assert r_diff.json()["available"] is True


@pytest.mark.asyncio
async def test_diagnostics_glitchtip_feedback_and_bundles(test_env):
    client = test_env["client"]
    settings = test_env["settings"]
    cookie_for = test_env["cookie_for"]
    l2_cookies = cookie_for("bob_core", "core")
    l3_cookies = cookie_for("alice_maint", "maintainer")
    owner_cookies = cookie_for("architect9331", "owner")

    # GlitchTip sanitization
    r_err = await client.get("/api/errors", cookies=l2_cookies)
    assert r_err.status_code == 200
    issue = r_err.json()["issues"][0]
    assert "192.168.1.55" not in issue["title"]
    assert "Alice" not in issue["title"]

    # L2 detail hides bundle_name; L3 sees bundle_name
    d_l2 = (await client.get("/api/errors/detail?id=42", cookies=l2_cookies)).json()
    assert d_l2["latest_event"]["bundle_name"] == ""
    assert "secret-uid" not in json.dumps(d_l2)

    d_l3 = (await client.get("/api/errors/detail?id=42", cookies=l3_cookies)).json()
    assert d_l3["latest_event"]["bundle_name"] == ("a" * 64) + ".zip"

    # Logs search sanitized
    r_logs = await client.get("/api/logs", cookies=l2_cookies)
    assert r_logs.status_code == 200
    body_txt = r_logs.json()["logs"][0]["body"]
    assert "10.0.0.5" not in body_txt and "987654321" not in body_txt and "Bob" not in body_txt

    # Feedback tier redaction
    fb_l2 = (await client.get("/api/feedback/item/FB-20261214-ABCD", cookies=l2_cookies)).json()["ticket"]
    assert fb_l2["contact"] == "" and "status_url" not in fb_l2 and "ip_hash" not in fb_l2
    fb_l3 = (await client.get("/api/feedback/item/FB-20261214-ABCD", cookies=l3_cookies)).json()["ticket"]
    assert fb_l3["contact"] == "qq123456" and "status_url" not in fb_l3
    fb_own = (await client.get("/api/feedback/item/FB-20261214-ABCD", cookies=owner_cookies)).json()["ticket"]
    assert "status_url" in fb_own

    # Failure ZIP bundle inspector (L3+)
    bname = ("a" * 64) + ".zip"
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("logs/run.log", "User path C:\\Users\\SecretUser\\log.txt IP 192.168.0.1")
    (settings.bundles_dir / bname).write_bytes(buf.getvalue())

    assert (await client.get("/api/bundles", cookies=l2_cookies)).status_code == 403
    r_binsp = await client.get(f"/api/bundles/inspect?name={bname}", cookies=l3_cookies)
    assert r_binsp.status_code == 200
    prev = r_binsp.json()["bundle"]["entries"][0]["preview"]
    assert "SecretUser" not in prev and "192.168.0.1" not in prev
