"""Tests for sample curation, pHash dedup, lease locks, YOLO & Seg labeling, review, and ZIP releases."""

from __future__ import annotations

import io
import json
from pathlib import Path
import zipfile

from PIL import Image
import pytest


def _make_png_bytes(color: tuple[int, int, int], size: tuple[int, int] = (64, 64), stripe: bool = False) -> bytes:
    img = Image.new("RGB", size, color)
    if stripe:
        for x in range(size[0] // 2, size[0]):
            for y in range(size[1]):
                img.putpixel((x, y), (255 - color[0], 255 - color[1], 255 - color[2]))
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


@pytest.mark.asyncio
async def test_curation_and_annotation_lifecycle(test_env):
    client = test_env["client"]
    settings = test_env["settings"]
    cookie_for = test_env["cookie_for"]

    l2_cookies = cookie_for("bob_core", "core")
    l3_cookies = cookie_for("alice_maint", "maintainer")
    owner_cookies = cookie_for("architect9331", "owner")

    # Create sample images (two identical, one different)
    sdir = settings.samples_dir / "startup_ocean" / "day_bright"
    sdir.mkdir(parents=True)
    img_a = _make_png_bytes((20, 120, 200), stripe=True)
    img_b = _make_png_bytes((200, 40, 40), stripe=False)
    (sdir / "20261214-070730_v0.2.6-beta.5_fb307f27c3dd_111111111111.png").write_bytes(img_a)
    (sdir / "20261214-070731_v0.2.6-beta.5_fb307f27c3dd_222222222222.png").write_bytes(img_a)
    (sdir / "20261214-070735_v0.2.6-beta.5_fb307f27c3dd_333333333333.png").write_bytes(img_b)

    # Sync samples
    r_sync = await client.post("/api/admin/sync", json={"target": "samples"}, cookies=owner_cookies)
    assert r_sync.status_code == 200
    assert r_sync.json()["result"]["inserted"] == 3

    # L2 blocked from curation
    assert (await client.get("/api/samples", cookies=l2_cookies)).status_code == 403

    r_samples = await client.get("/api/samples", cookies=l3_cookies)
    assert r_samples.status_code == 200
    items = r_samples.json()["items"]
    assert len(items) == 3
    assert "fb307f27c3dd" not in r_samples.text

    # SQL-side filtering/pagination/facets on samples
    r_samples_filtered = await client.get(
        "/api/samples?scene=coastal&lighting=day_bright&triage_status=pending",
        cookies=l3_cookies,
    )
    sb = r_samples_filtered.json()
    assert sb["total_all"] == 3 and sb["total_matched"] == 3 and len(sb["items"]) == 3
    assert {f["id"] for f in sb["facets"]["scenes"]} == {"coastal"}
    assert sb["facets"]["triage_statuses"] == [{"id": "pending", "count": 3}]
    r_samples_miss = await client.get("/api/samples?scene=other", cookies=l3_cookies)
    assert r_samples_miss.json()["total_matched"] == 0
    r_samples_page = await client.get("/api/samples?limit=1&offset=1", cookies=l3_cookies)
    assert r_samples_page.json()["total_matched"] == 3 and len(r_samples_page.json()["items"]) == 1

    # Duplicates check detects exact sha256 cluster
    r_dup = await client.get("/api/samples/duplicates", cookies=l3_cookies)
    assert r_dup.status_code == 200
    assert len(r_dup.json()["exact_duplicate_groups"]) == 1

    tok0, tok1, tok2 = items[0]["id"], items[1]["id"], items[2]["id"]

    # Quarantine sample 2 -> Owner purges it
    assert (await client.post(f"/api/samples/{tok2}/triage", json={"status": "quarantine", "note": "uid visible"}, cookies=l3_cookies)).status_code == 200
    assert (await client.get("/api/admin/curation/quarantine", cookies=owner_cookies)).json()["total"] == 1
    assert (await client.post("/api/admin/curation/quarantine", json={"action": "purge", "token": tok2}, cookies=owner_cookies)).status_code == 200
    assert (await client.get("/api/samples", cookies=l3_cookies)).json()["total_all"] == 2

    # Keep sample 0 & create both YOLO and Seg datasets
    assert (await client.post(f"/api/samples/{tok0}/triage", json={"status": "keep"}, cookies=l3_cookies)).status_code == 200

    assert (
        await client.post(
            "/api/datasets",
            json={
                "id": "fish_det_v1",
                "name": "Fish Detection",
                "task_type": "yolo",
                "classes": [{"id": 0, "name": "fish", "label": "鱼影", "color": [0, 255, 0, 200]}],
            },
            cookies=l3_cookies,
        )
    ).status_code == 201

    assert (
        await client.post(
            "/api/datasets",
            json={
                "id": "coastal_seg_v1",
                "name": "Coastal Seg",
                "task_type": "seg",
                "classes": [{"id": 1, "name": "water", "label": "海面", "color": [0, 128, 255, 160]}],
            },
            cookies=l3_cookies,
        )
    ).status_code == 201

    # Promote sample 0 to both datasets
    r_prom_y = await client.post(
        "/api/samples/promote",
        json={"dataset_id": "fish_det_v1", "sample_tokens": [tok0], "split": "train"},
        cookies=l3_cookies,
    )
    assert r_prom_y.status_code == 200 and r_prom_y.json()["promoted"] == 1

    r_prom_s = await client.post(
        "/api/samples/promote",
        json={"dataset_id": "coastal_seg_v1", "sample_tokens": [tok0], "split": "train"},
        cookies=l3_cookies,
    )
    assert r_prom_s.status_code == 200 and r_prom_s.json()["promoted"] == 1

    yolo_item = (await client.get("/api/datasets/fish_det_v1/items", cookies=l3_cookies)).json()["items"][0]
    seg_item = (await client.get("/api/datasets/coastal_seg_v1/items", cookies=l3_cookies)).json()["items"][0]

    # SQL-side dataset item filter/search/pagination
    r_items_filtered = await client.get(
        "/api/datasets/fish_det_v1/items?status=pending&split=train&limit=1&offset=0",
        cookies=l3_cookies,
    )
    ib = r_items_filtered.json()
    assert ib["total_all"] == 1 and ib["total_matched"] == 1 and len(ib["items"]) == 1
    r_items_miss = await client.get("/api/datasets/fish_det_v1/items?q=nomatch_xyz", cookies=l3_cookies)
    assert r_items_miss.json()["total_matched"] == 0

    # Lease lock contention: alice claims -> owner cannot submit without force_unlock
    assert (await client.post(f"/api/datasets/items/{yolo_item['id']}/claim", cookies=l3_cookies)).status_code == 200
    r_clash = await client.post(
        f"/api/datasets/items/{yolo_item['id']}/claim",
        cookies=owner_cookies,
    )
    assert r_clash.status_code == 409

    # Owner force unlocks via admin
    assert (await client.post("/api/admin/annotations/locks", json={"item_id": yolo_item["id"]}, cookies=owner_cookies)).status_code == 200

    # Invalid YOLO box fails validation
    r_bad = await client.post(
        f"/api/datasets/items/{yolo_item['id']}/annotations",
        json={"boxes": [{"cls": 99, "cx": 0.5, "cy": 0.5, "w": 0.2, "h": 0.2}]},
        cookies=l3_cookies,
    )
    assert r_bad.status_code == 400

    # Valid YOLO draft annotation v1 & v2 + rollback to v1 + human review approved.
    # Drafts keep the item editable; submitted / approved items are protected from writes.
    assert (
        await client.post(
            f"/api/datasets/items/{yolo_item['id']}/annotations",
            json={"boxes": [{"cls": 0, "cx": 0.5, "cy": 0.5, "w": 0.2, "h": 0.3}], "note": "v1", "as_draft": True},
            cookies=l3_cookies,
        )
    ).status_code == 200
    assert (
        await client.post(
            f"/api/datasets/items/{yolo_item['id']}/annotations",
            json={"boxes": [{"cls": 0, "cx": 0.4, "cy": 0.4, "w": 0.1, "h": 0.1}], "note": "v2", "as_draft": True},
            cookies=l3_cookies,
        )
    ).status_code == 200
    hist = (await client.get(f"/api/datasets/items/{yolo_item['id']}/annotations", cookies=l3_cookies)).json()["history"]
    assert len(hist) == 2

    assert (await client.post(f"/api/datasets/items/{yolo_item['id']}/rollback", json={"version": 1}, cookies=l3_cookies)).status_code == 200
    assert (await client.post(f"/api/datasets/items/{yolo_item['id']}/review", json={"decision": "approved"}, cookies=owner_cookies)).status_code == 200

    # Release YOLO dataset ZIP and verify contents
    r_rel_y = await client.post("/api/datasets/fish_det_v1/releases", json={"version_tag": "v1.0"}, cookies=l3_cookies)
    assert r_rel_y.status_code == 201
    # The user-facing filename stays stable, while the on-disk path carries the
    # release id so a concurrent rebuild can never overwrite/delete this ZIP.
    archives = Path(settings.datasets_dir) / "archives"
    zpaths_y = sorted(archives.glob("fish_det_v1-v1.0-*.zip"))
    assert len(zpaths_y) == 1
    zpath_y = zpaths_y[0]
    assert zpath_y.is_file()
    with zipfile.ZipFile(zpath_y, "r") as zf:
        names = set(zf.namelist())
        assert "data.yaml" in names and "manifest.json" in names
        lbl_files = [n for n in names if n.startswith("labels/train/")]
        assert len(lbl_files) == 1
        assert "0.500000 0.500000 0.200000 0.300000" in zf.read(lbl_files[0]).decode()

    # Seg polygon annotation -> rasterizes single-channel PNG mask with pixel value == class_id (1)
    r_seg_ann = await client.post(
        f"/api/datasets/items/{seg_item['id']}/annotations",
        json={"polygons": [{"cls": 1, "points": [[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9]]}], "as_draft": True},
        cookies=l3_cookies,
    )
    assert r_seg_ann.status_code == 200
    mask_tok = r_seg_ann.json()["item"]["mask_token"]
    assert mask_tok

    r_mask = await client.get(f"/api/datasets/file/{mask_tok}", cookies=l3_cookies)
    assert r_mask.status_code == 200
    with Image.open(io.BytesIO(r_mask.content)) as mimg:
        assert mimg.mode == "L"
        assert mimg.getpixel((32, 32)) == 1
        assert mimg.getpixel((0, 0)) == 0

    # Manage dataset classes: add new class, rename existing, submit with new class, guard in-use delete (409)
    r_cls_add = await client.patch(
        "/api/datasets/coastal_seg_v1/classes",
        json={
            "classes": [
                {"id": 1, "name": "water", "label": "浅海面", "color": [0, 128, 255, 160]},
                {"id": 2, "name": "reef", "label": "礁石", "color": [0, 113, 227, 160]},
            ]
        },
        cookies=l3_cookies,
    )
    assert r_cls_add.status_code == 200
    assert len(r_cls_add.json()["dataset"]["classes"]) == 2
    assert r_cls_add.json()["dataset"]["classes"][0]["label"] == "浅海面"

    r_seg_new_cls = await client.post(
        f"/api/datasets/items/{seg_item['id']}/annotations",
        json={"polygons": [{"cls": 2, "points": [[0.2, 0.2], [0.6, 0.2], [0.6, 0.6], [0.2, 0.6]]}], "as_draft": True},
        cookies=l3_cookies,
    )
    assert r_seg_new_cls.status_code == 200

    # Deleting class 2 (now referenced by current annotation) must return 409 class_in_use
    r_cls_in_use = await client.patch(
        "/api/datasets/coastal_seg_v1/classes",
        json={"classes": [{"id": 1, "name": "water", "label": "浅海面", "color": [0, 128, 255, 160]}]},
        cookies=l3_cookies,
    )
    assert r_cls_in_use.status_code == 409 and r_cls_in_use.json()["error"] == "class_in_use"

    # Stale base_classes_version returns 409 classes_version_conflict
    r_cls_stale = await client.patch(
        "/api/datasets/coastal_seg_v1/classes",
        json={
            "base_classes_version": 1,
            "classes": [
                {"id": 1, "name": "water", "label": "浅海面", "color": [0, 128, 255, 160]},
                {"id": 2, "name": "reef", "label": "礁石", "color": [0, 113, 227, 160]},
                {"id": 3, "name": "buoy", "label": "浮标", "color": [0, 113, 227, 160]},
            ],
        },
        cookies=l3_cookies,
    )
    assert r_cls_stale.status_code == 409 and r_cls_stale.json()["error"] == "classes_version_conflict"

    # Monotonic rollback on Seg creates a new version (v3 copying v1) & versioned PNG mask
    r_seg_rb = await client.post(
        f"/api/datasets/items/{seg_item['id']}/rollback",
        json={"version": 1},
        cookies=l3_cookies,
    )
    assert r_seg_rb.status_code == 200 and r_seg_rb.json()["version"] == 3
    seg_hist = (await client.get(f"/api/datasets/items/{seg_item['id']}/annotations", cookies=l3_cookies)).json()["history"]
    assert len(seg_hist) == 3 and seg_hist[0]["source"] == "rollback"
    rb_mask_tok = r_seg_rb.json()["item"]["mask_token"]
    r_rb_mask = await client.get(f"/api/datasets/file/{rb_mask_tok}", cookies=l3_cookies)
    assert r_rb_mask.status_code == 200
    with Image.open(io.BytesIO(r_rb_mask.content)) as mimg2:
        assert mimg2.getpixel((32, 32)) == 1

    # Promote sample 1 & test per-tab session isolation, keep_lock, CAS version_conflict, and claim-next
    assert (await client.post(f"/api/samples/{tok1}/triage", json={"status": "keep"}, cookies=l3_cookies)).status_code == 200
    r_prom_y2 = await client.post(
        "/api/samples/promote",
        json={"dataset_id": "fish_det_v1", "sample_tokens": [tok1], "split": "train"},
        cookies=l3_cookies,
    )
    assert r_prom_y2.status_code == 200 and r_prom_y2.json()["promoted"] == 1

    # Two distinct sessions claiming sequentially via claim-next get distinct items (or empty)
    r_cn1 = await client.post("/api/datasets/fish_det_v1/claim-next", json={"client_session_id": "tab-a"}, cookies=l3_cookies)
    assert r_cn1.status_code == 200 and r_cn1.json()["empty"] is False
    item2_id = r_cn1.json()["item"]["id"]

    r_cn2 = await client.post("/api/datasets/fish_det_v1/claim-next", json={"client_session_id": "tab-b"}, cookies=owner_cookies)
    assert r_cn2.status_code == 200 and r_cn2.json()["empty"] is True  # item 1 is approved, item 2 is locked by tab-a

    # Same user, different tab -> 409 same_user_other_tab=True, takeover_own=True succeeds
    r_tab_b = await client.post(
        f"/api/datasets/items/{item2_id}/claim",
        json={"client_session_id": "tab-b"},
        cookies=l3_cookies,
    )
    assert r_tab_b.status_code == 409 and r_tab_b.json()["same_user_other_tab"] is True

    # Original tab-a saves draft with keep_lock=True -> retains lock
    r_draft_keep = await client.post(
        f"/api/datasets/items/{item2_id}/annotations",
        json={
            "boxes": [{"cls": 0, "cx": 0.5, "cy": 0.5, "w": 0.3, "h": 0.3}],
            "as_draft": True,
            "keep_lock": True,
            "base_version": 0,
            "client_session_id": "tab-a",
        },
        cookies=l3_cookies,
    )
    assert r_draft_keep.status_code == 200 and r_draft_keep.json()["item"]["lock_owner"] == "alice_maint"

    # Tab-b still blocked until takeover_own=True or release
    assert (await client.post(f"/api/datasets/items/{item2_id}/claim", json={"client_session_id": "tab-b"}, cookies=l3_cookies)).status_code == 409
    assert (
        await client.post(
            f"/api/datasets/items/{item2_id}/claim",
            json={"client_session_id": "tab-b", "takeover_own": True},
            cookies=l3_cookies,
        )
    ).status_code == 200

    # Tab-a now submits with stale base_version=0 -> 409 version_conflict (after tab-b submits v2)
    r_sub_b = await client.post(
        f"/api/datasets/items/{item2_id}/annotations",
        json={
            "boxes": [{"cls": 0, "cx": 0.6, "cy": 0.6, "w": 0.2, "h": 0.2}],
            "as_draft": True,
            "keep_lock": False,
            "base_version": 1,
            "client_session_id": "tab-b",
        },
        cookies=l3_cookies,
    )
    assert r_sub_b.status_code == 200 and r_sub_b.json()["version"] == 2
    assert r_sub_b.json()["item"]["lock_owner"] == ""  # keep_lock=False released lock

    r_stale = await client.post(
        f"/api/datasets/items/{item2_id}/annotations",
        json={
            "boxes": [{"cls": 0, "cx": 0.4, "cy": 0.4, "w": 0.2, "h": 0.2}],
            "base_version": 1,
            "client_session_id": "tab-a",
        },
        cookies=l3_cookies,
    )
    assert r_stale.status_code == 409 and r_stale.json()["error"] == "version_conflict" and r_stale.json()["server_version"] == 2

    # Force overwrite succeeds and preserves v2 in history
    r_force = await client.post(
        f"/api/datasets/items/{item2_id}/annotations",
        json={
            "boxes": [{"cls": 0, "cx": 0.4, "cy": 0.4, "w": 0.2, "h": 0.2}],
            "force_overwrite": True,
            "client_session_id": "tab-a",
        },
        cookies=l3_cookies,
    )
    assert r_force.status_code == 200 and r_force.json()["version"] == 3

    # AI MCP cannot overwrite human-protected (in_review/approved) item
    r_tok = await client.post("/api/mcp/tokens", json={"label": "ai-guard", "allow_annotate": True}, cookies=l3_cookies)
    ai_tok = r_tok.json()["token"]["token"]
    r_mcp_guard = await client.post(
        "/mcp",
        headers={"Authorization": f"Bearer {ai_tok}"},
        json={
            "jsonrpc": "2.0",
            "id": 99,
            "method": "tools/call",
            "params": {
                "name": "labeling_submit",
                "arguments": {
                    "submissions": [
                        {"item_id": yolo_item["id"], "boxes": [{"cls": 0, "cx": 0.1, "cy": 0.1, "w": 0.1, "h": 0.1}]}
                    ]
                },
            },
        },
    )
    assert r_mcp_guard.status_code == 200 and r_mcp_guard.json()["result"]["isError"] is True
    assert "human_annotation_protected" in r_mcp_guard.json()["result"]["content"][0]["text"]


@pytest.mark.asyncio
async def test_unified_organization_and_multi_format_export(test_env):
    client = test_env["client"]
    settings = test_env["settings"]
    cookie_for = test_env["cookie_for"]

    l3_cookies = cookie_for("alice_maint", "maintainer")
    owner_cookies = cookie_for("architect9331", "owner")

    # Seed 5 distinct raw samples
    sdir = settings.samples_dir / "startup_ocean" / "day_bright"
    sdir.mkdir(parents=True)
    for idx in range(5):
        img_bytes = _make_png_bytes((10 + idx * 35, 100, 180))
        (sdir / f"20261214-08000{idx}_v0.2.6-beta.5_aabbccddeeff_00112233445{idx}.png").write_bytes(img_bytes)
    await client.post("/api/admin/sync", json={"target": "samples"}, cookies=owner_cookies)
    samples = (await client.get("/api/samples", cookies=l3_cookies)).json()["items"]
    assert len(samples) == 5

    # Export raw samples (CSV + ZIP)
    r_csv = await client.get("/api/samples/export?format=csv", cookies=l3_cookies)
    assert r_csv.status_code == 200
    assert "token,scene,event" in r_csv.text

    r_szip = await client.get("/api/samples/export?format=zip", cookies=l3_cookies)
    assert r_szip.status_code == 200
    with zipfile.ZipFile(io.BytesIO(r_szip.content)) as zf:
        snames = set(zf.namelist())
        assert "samples_manifest.csv" in snames
        assert "manifest.json" in snames
        assert sum(1 for n in snames if n.startswith("images/")) == 5

    # Create both YOLO and Seg datasets and promote all 5 samples into each
    await client.post(
        "/api/datasets",
        json={"id": "org_yolo", "name": "Org YOLO", "task_type": "yolo", "classes": [{"id": 0, "name": "fish", "label": "鱼影"}]},
        cookies=l3_cookies,
    )
    await client.post(
        "/api/datasets",
        json={"id": "org_seg", "name": "Org Seg", "task_type": "seg", "classes": [{"id": 1, "name": "ocean", "label": "海面"}]},
        cookies=l3_cookies,
    )
    toks = [s["id"] for s in samples]
    assert (await client.post("/api/samples/promote", json={"dataset_id": "org_yolo", "sample_tokens": toks, "split": "train"}, cookies=l3_cookies)).status_code == 200
    assert (await client.post("/api/samples/promote", json={"dataset_id": "org_seg", "sample_tokens": toks, "split": "train"}, cookies=l3_cookies)).status_code == 200

    yolo_items = (await client.get("/api/datasets/org_yolo/items", cookies=l3_cookies)).json()["items"]
    seg_items = (await client.get("/api/datasets/org_seg/items", cookies=l3_cookies)).json()["items"]

    # Annotate first 4 items in both datasets cleanly
    for it in yolo_items[:4]:
        await client.post(
            f"/api/datasets/items/{it['id']}/annotations",
            json={"boxes": [{"cls": 0, "cx": 0.5, "cy": 0.5, "w": 0.3, "h": 0.3}], "auto_approve": True},
            cookies=l3_cookies,
        )
    for it in seg_items[:4]:
        await client.post(
            f"/api/datasets/items/{it['id']}/annotations",
            json={"polygons": [{"cls": 1, "points": [[0.2, 0.2], [0.8, 0.2], [0.8, 0.8], [0.2, 0.8]]}], "auto_approve": True},
            cookies=l3_cookies,
        )

    # Batch set_split, reject, approve, delete on YOLO & Seg
    r_bsp = await client.post(
        "/api/datasets/org_yolo/items/batch",
        json={"item_ids": [yolo_items[3]["id"]], "action": "set_split", "split": "val"},
        cookies=l3_cookies,
    )
    assert r_bsp.status_code == 200 and r_bsp.json()["split_counts"]["val"] == 1

    # Auto-split 60/20/20 on Seg
    r_as = await client.post(
        "/api/datasets/org_seg/auto-split",
        json={"train_ratio": 60, "val_ratio": 20, "test_ratio": 20, "seed": 7},
        cookies=l3_cookies,
    )
    assert r_as.status_code == 200 and r_as.json()["updated"] == 5
    sc = r_as.json()["split_counts"]
    assert sc.get("train", 0) == 3 and sc.get("val", 0) == 1 and sc.get("test", 0) == 1

    # Batch delete unannotated 5th item from YOLO
    r_del = await client.post(
        "/api/datasets/org_yolo/items/batch",
        json={"item_ids": [yolo_items[4]["id"]], "action": "delete"},
        cookies=l3_cookies,
    )
    assert r_del.status_code == 200 and r_del.json()["updated"] == 1

    # Ad-hoc exports across formats: coco_json (YOLO), yolo_txt (Seg polygons!), labels_only (Seg)
    r_coco = await client.get("/api/datasets/org_yolo/export?format=coco_json&statuses=approved", cookies=l3_cookies)
    assert r_coco.status_code == 200
    with zipfile.ZipFile(io.BytesIO(r_coco.content)) as zf:
        cnames = set(zf.namelist())
        assert "annotations/instances_train.json" in cnames
        assert "annotations/instances_val.json" in cnames
        assert "summary.csv" in cnames
        coco_data = json.loads(zf.read("annotations/instances_train.json"))
        assert len(coco_data["annotations"]) == 3

    r_yseg = await client.get("/api/datasets/org_seg/export?format=yolo_txt&statuses=approved", cookies=l3_cookies)
    assert r_yseg.status_code == 200
    with zipfile.ZipFile(io.BytesIO(r_yseg.content)) as zf:
        seg_txts = [n for n in zf.namelist() if n.startswith("labels/") and n.endswith(".txt")]
        assert len(seg_txts) == 4
        assert zf.read(seg_txts[0]).decode("utf-8").startswith("1 ")

    r_lbl = await client.get("/api/datasets/org_seg/export?format=labels_only&statuses=approved", cookies=l3_cookies)
    assert r_lbl.status_code == 200
    with zipfile.ZipFile(io.BytesIO(r_lbl.content)) as zf:
        assert not any(n.startswith("images/") for n in zf.namelist())
        assert any(n.startswith("masks/") for n in zf.namelist())

    # Releases: create with format, list via /api/datasets/releases, then delete
    r_rel = await client.post(
        "/api/datasets/org_seg/releases",
        json={"version_tag": "v2.0-coco", "export_format": "coco_json", "include_statuses": ["approved"]},
        cookies=l3_cookies,
    )
    assert r_rel.status_code == 201
    rel_id = r_rel.json()["release"]["id"]

    all_rels = (await client.get("/api/datasets/releases", cookies=l3_cookies)).json()["releases"]
    assert any(r["id"] == rel_id and r["dataset_id"] == "org_seg" for r in all_rels)

    r_del_rel = await client.delete(f"/api/datasets/org_seg/releases/{rel_id}", cookies=l3_cookies)
    assert r_del_rel.status_code == 200
    all_rels_after = (await client.get("/api/datasets/releases", cookies=l3_cookies)).json()["releases"]
    assert all(r["id"] != rel_id for r in all_rels_after)


@pytest.mark.asyncio
async def test_streaming_export_cleanup_and_spa_fallback(tmp_path, monkeypatch):
    import glob
    import tempfile

    from fastapi.testclient import TestClient

    from app.api import curation as curation_api
    from app.api import datasets as datasets_api
    from app.core.config import Settings
    from app.main import create_app

    export_tmp = tmp_path / "export_tmp"
    export_tmp.mkdir()
    monkeypatch.setenv("TMPDIR", str(export_tmp))
    # `tempfile.gettempdir()` caches its result in `tempfile.tempdir`, which may
    # already be populated by earlier tests in this session.
    monkeypatch.setattr(tempfile, "tempdir", str(export_tmp))

    # record every temp archive the streaming exports hand to their BackgroundTask
    cleaned: list[Path] = []

    def _recording_cleanup(path: Path) -> None:
        cleaned.append(Path(path))
        path.unlink(missing_ok=True)

    monkeypatch.setattr(datasets_api, "_cleanup_temp_file", _recording_cleanup)
    monkeypatch.setattr(curation_api, "_cleanup_temp_file", _recording_cleanup)

    static_dir = tmp_path / "dist"
    (static_dir / "assets").mkdir(parents=True)
    (static_dir / "index.html").write_text("<html><body>SPA_INDEX</body></html>", encoding="utf-8")
    (static_dir / "assets" / "app.js").write_text("console.log('ok');", encoding="utf-8")

    samples_dir = tmp_path / "samples"
    datasets_dir = tmp_path / "datasets"
    data_dir = tmp_path / "state"
    for d in (samples_dir, datasets_dir, data_dir):
        d.mkdir(parents=True)

    sdir = samples_dir / "startup_ocean" / "day_bright"
    sdir.mkdir(parents=True)
    (sdir / "20261214-090000_v0.2.6-beta.5_aabbccddeeff_00112233440a.png").write_bytes(
        _make_png_bytes((30, 130, 210), stripe=True)
    )

    cfg = Settings(
        database_url="sqlite+aiosqlite:///:memory:",
        static_dir=static_dir,
        samples_dir=samples_dir,
        datasets_dir=datasets_dir,
        data_dir=data_dir,
        enable_network_sync=False,
        dev_bypass_login="architect9331",
        dev_bypass_tier="owner",
    )
    app = create_app(cfg, auto_create_tables=True)
    with TestClient(app) as tc:
        assert tc.get("/health").status_code == 200
        r_idx = tc.get("/datasets/fish_det_v1/label")
        assert r_idx.status_code == 200 and "SPA_INDEX" in r_idx.text
        r_mcp_page = tc.get("/mcp")
        assert r_mcp_page.status_code == 200 and "SPA_INDEX" in r_mcp_page.text
        assert tc.post("/mcp", json={"jsonrpc": "2.0", "id": 1, "method": "ping"}).status_code == 401
        r_asset = tc.get("/assets/app.js")
        assert r_asset.status_code == 200 and "console.log" in r_asset.text
        assert tc.get("/api/notfound").status_code == 404

        # Seed one sample -> dataset item -> approved annotation so the ad-hoc
        # dataset export actually streams a ZIP out of the temp dir.
        assert tc.post("/api/admin/sync", json={"target": "samples"}).status_code == 200
        samples = tc.get("/api/samples").json()["items"]
        assert len(samples) == 1

        r_ds = tc.post(
            "/api/datasets",
            json={
                "id": "stream_det_v1",
                "name": "Stream Det",
                "task_type": "yolo",
                "classes": [{"id": 0, "name": "fish", "label": "鱼影"}],
            },
        )
        assert r_ds.status_code == 201
        r_prom = tc.post(
            "/api/samples/promote",
            json={"dataset_id": "stream_det_v1", "sample_tokens": [samples[0]["id"]], "split": "train"},
        )
        assert r_prom.status_code == 200 and r_prom.json()["promoted"] == 1
        items = tc.get("/api/datasets/stream_det_v1/items").json()["items"]
        assert len(items) == 1
        r_ann = tc.post(
            f"/api/datasets/items/{items[0]['id']}/annotations",
            json={"boxes": [{"cls": 0, "cx": 0.5, "cy": 0.5, "w": 0.4, "h": 0.4}], "auto_approve": True},
        )
        assert r_ann.status_code == 200

        # Streaming dataset export: consume the whole response, then the
        # background cleanup task must have removed the temp archive.
        r_export = tc.get("/api/datasets/stream_det_v1/export?format=standard&statuses=approved")
        assert r_export.status_code == 200
        assert r_export.headers["content-type"] == "application/zip"
        with zipfile.ZipFile(io.BytesIO(r_export.content)) as zf:
            export_names = set(zf.namelist())
        assert "manifest.json" in export_names
        assert any(n.startswith("images/") for n in export_names)
        assert len(cleaned) == 1, "dataset export never produced a temp archive"
        ds_tmp = cleaned[0]
        assert ds_tmp.parent == export_tmp, f"temp archive escaped TMPDIR: {ds_tmp}"
        assert ds_tmp.name.startswith("mp_ds_export_") and ds_tmp.name.endswith(".zip")
        assert not ds_tmp.exists()

        # Streaming samples archive export cleans up the same way.
        r_szip = tc.get("/api/samples/export?format=zip")
        assert r_szip.status_code == 200
        with zipfile.ZipFile(io.BytesIO(r_szip.content)) as zf:
            assert "samples_manifest.csv" in set(zf.namelist())
        assert len(cleaned) == 2, "samples export never produced a temp archive"
        samples_tmp = cleaned[1]
        assert samples_tmp.parent == export_tmp
        assert samples_tmp.name.startswith("mp_samples_export_")
        assert not samples_tmp.exists()

        # Nothing leaked into TMPDIR after both streams were consumed.
        assert glob.glob(str(export_tmp / "mp_*_export_*.zip")) == []
        assert list(export_tmp.iterdir()) == []


