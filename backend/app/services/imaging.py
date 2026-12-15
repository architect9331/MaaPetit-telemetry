"""Pure-Pillow image inspection, dHash similarity, annotation validation, and mask rasterization."""

from __future__ import annotations

import hashlib
import os
import uuid
from pathlib import Path
from typing import Any

from PIL import Image, ImageDraw

# Decompression-bomb guard: refuse absurdly large decoded images (~40 MP) instead
# of relying on Pillow's ~178 MP default.
MAX_IMAGE_PIXELS = 40_000_000
Image.MAX_IMAGE_PIXELS = MAX_IMAGE_PIXELS


def inspect_image_and_phash(path: Path) -> tuple[int, int, str, str]:
    """Return (width, height, sha256_hex, dhash_16hex)."""
    raw = path.read_bytes()
    sha = hashlib.sha256(raw).hexdigest()
    width, height = 0, 0
    phash = ""
    try:
        with Image.open(path) as img:
            width, height = img.size
            gray = img.convert("L").resize((9, 8), Image.Resampling.BILINEAR)
            pixels = list(gray.tobytes())
            bits = 0
            idx = 0
            for y in range(8):
                row_off = y * 9
                for x in range(8):
                    left = pixels[row_off + x]
                    right = pixels[row_off + x + 1]
                    if left > right:
                        bits |= 1 << (63 - idx)
                    idx += 1
            phash = f"{bits:016x}"
    except Exception:
        pass
    return width, height, sha, phash


def hamming_distance_hex(h1: str, h2: str) -> int:
    if not h1 or not h2 or len(h1) != 16 or len(h2) != 16:
        return 64
    try:
        return (int(h1, 16) ^ int(h2, 16)).bit_count()
    except ValueError:
        return 64


def validate_yolo_boxes(boxes: list[dict[str, Any]], valid_class_ids: set[int]) -> list[dict[str, Any]]:
    cleaned: list[dict[str, Any]] = []
    for i, b in enumerate(boxes):
        if not isinstance(b, dict):
            raise ValueError(f"box[{i}] must be an object")
        try:
            cls_id = int(b["cls"])
            cx = float(b["cx"])
            cy = float(b["cy"])
            w = float(b["w"])
            h = float(b["h"])
        except (KeyError, TypeError, ValueError) as exc:
            raise ValueError(f"box[{i}] missing or invalid numeric fields") from exc
        if cls_id not in valid_class_ids:
            raise ValueError(f"box[{i}] unknown class id {cls_id}")
        if not (0.0 <= cx <= 1.0 and 0.0 <= cy <= 1.0):
            raise ValueError(f"box[{i}] center out of [0,1] bounds")
        if not (0.0 < w <= 1.0 and 0.0 < h <= 1.0):
            raise ValueError(f"box[{i}] width/height must be in (0,1]")
        item: dict[str, Any] = {
            "cls": cls_id,
            "cx": round(cx, 6),
            "cy": round(cy, 6),
            "w": round(w, 6),
            "h": round(h, 6),
        }
        if b.get("conf") is not None:
            item["conf"] = round(float(b["conf"]), 4)
        cleaned.append(item)
    return cleaned


def validate_polygons(polygons: list[dict[str, Any]], valid_class_ids: set[int]) -> list[dict[str, Any]]:
    cleaned: list[dict[str, Any]] = []
    for i, p in enumerate(polygons):
        if not isinstance(p, dict):
            raise ValueError(f"polygon[{i}] must be an object")
        try:
            cls_id = int(p["cls"])
        except (KeyError, TypeError, ValueError) as exc:
            raise ValueError(f"polygon[{i}] invalid class id") from exc
        if cls_id not in valid_class_ids:
            raise ValueError(f"polygon[{i}] unknown class id {cls_id}")
        pts = p.get("points")
        if not isinstance(pts, list) or len(pts) < 3:
            raise ValueError(f"polygon[{i}] needs at least 3 points")
        norm_pts: list[list[float]] = []
        for pt in pts:
            if not isinstance(pt, (list, tuple)) or len(pt) != 2:
                raise ValueError(f"polygon[{i}] point must be [x, y]")
            x, y = float(pt[0]), float(pt[1])
            if not (0.0 <= x <= 1.0 and 0.0 <= y <= 1.0):
                raise ValueError(f"polygon[{i}] point ({x}, {y}) out of [0,1] bounds")
            norm_pts.append([round(x, 6), round(y, 6)])
        item: dict[str, Any] = {"cls": cls_id, "points": norm_pts}
        if p.get("conf") is not None:
            item["conf"] = round(float(p["conf"]), 4)
        cleaned.append(item)
    return cleaned


def rasterize_polygons_to_mask(
    width: int,
    height: int,
    polygons: list[dict[str, Any]],
    out_path: Path,
) -> None:
    """Render semantic segmentation polygons into a single-channel ('L') PNG where pixel value == class_id."""
    w = max(1, int(width))
    h = max(1, int(height))
    mask = Image.new("L", (w, h), 0)
    draw = ImageDraw.Draw(mask)
    for poly in polygons:
        cls_id = max(0, min(255, int(poly["cls"])))
        pts = [(float(x) * w, float(y) * h) for x, y in poly["points"]]
        if len(pts) >= 3:
            draw.polygon(pts, fill=cls_id)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = out_path.parent / f".{out_path.name}.{os.getpid()}.{uuid.uuid4().hex[:8]}.tmp"
    try:
        mask.save(tmp_path, format="PNG")
        os.replace(tmp_path, out_path)
    except BaseException:
        # Never leave a half-written temp mask behind on failure.
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def format_yolo_txt(boxes: list[dict[str, Any]]) -> str:
    lines = [
        f"{int(b['cls'])} {float(b['cx']):.6f} {float(b['cy']):.6f} {float(b['w']):.6f} {float(b['h']):.6f}"
        for b in boxes
    ]
    return ("\n".join(lines) + "\n") if lines else ""


def parse_yolo_txt(text: str) -> list[dict[str, Any]]:
    boxes: list[dict[str, Any]] = []
    for line in str(text or "").splitlines():
        parts = line.strip().split()
        if len(parts) < 5:
            continue
        try:
            cls_id = int(float(parts[0]))
            cx, cy, w, h = float(parts[1]), float(parts[2]), float(parts[3]), float(parts[4])
            boxes.append({
                "cls": cls_id,
                "cx": round(cx, 6),
                "cy": round(cy, 6),
                "w": round(w, 6),
                "h": round(h, 6),
            })
        except ValueError:
            continue
    return boxes
