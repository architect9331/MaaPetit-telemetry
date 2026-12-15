"""Pure-Pillow image inspection, dHash similarity, annotation validation, and mask rasterization."""

from __future__ import annotations

import hashlib
import math
import os
import re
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


# Hard upper bounds so a single annotation payload cannot exhaust CPU/memory or
# make a dataset unreadable/unexportable. Enforced before anything is persisted.
MAX_BOXES = 1000
MAX_POLYGONS = 500
MAX_POINTS_PER_POLYGON = 2000
MAX_TOTAL_POLYGON_POINTS = 10000
# A label file is parsed in one pass; cap it so a corrupt/hostile file cannot
# force unbounded CPU or produce an unusable annotation row.
MAX_YOLO_TXT_LINES = 10000
MAX_YOLO_TXT_CHARS = 2_000_000

_INT_RE = re.compile(r"^[+-]?[0-9]+$")


def _parse_class_id(value: Any, label: str) -> int:
    if isinstance(value, bool):
        raise ValueError(f"{label} invalid class id")
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        if not math.isfinite(value) or not value.is_integer():
            raise ValueError(f"{label} invalid class id")
        return int(value)
    if isinstance(value, str) and _INT_RE.match(value.strip()):
        return int(value.strip())
    raise ValueError(f"{label} invalid class id")


def _finite_float(value: Any, label: str) -> float:
    if isinstance(value, bool):
        raise ValueError(f"{label} must be numeric")
    try:
        v = float(value)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"{label} must be numeric") from exc
    if not math.isfinite(v):
        raise ValueError(f"{label} must be finite")
    return v


def _parse_conf(raw: Any, label: str) -> float | None:
    if raw is None:
        return None
    conf = _finite_float(raw, f"{label} conf")
    if not (0.0 <= conf <= 1.0):
        raise ValueError(f"{label} conf must be in [0,1]")
    return round(conf, 4)


def validate_yolo_boxes(boxes: list[dict[str, Any]], valid_class_ids: set[int]) -> list[dict[str, Any]]:
    if not isinstance(boxes, list):
        raise ValueError("boxes must be a list")
    if len(boxes) > MAX_BOXES:
        raise ValueError(f"too many boxes (max {MAX_BOXES})")
    cleaned: list[dict[str, Any]] = []
    for i, b in enumerate(boxes):
        if not isinstance(b, dict):
            raise ValueError(f"box[{i}] must be an object")
        label = f"box[{i}]"
        try:
            cls_id = _parse_class_id(b["cls"], label)
        except KeyError as exc:
            raise ValueError(f"{label} missing class id") from exc
        try:
            cx = _finite_float(b["cx"], f"{label} cx")
            cy = _finite_float(b["cy"], f"{label} cy")
            w = _finite_float(b["w"], f"{label} w")
            h = _finite_float(b["h"], f"{label} h")
        except KeyError as exc:
            raise ValueError(f"{label} missing or invalid numeric fields") from exc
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
        conf = _parse_conf(b.get("conf"), f"box[{i}]")
        if conf is not None:
            item["conf"] = conf
        cleaned.append(item)
    return cleaned


def validate_polygons(polygons: list[dict[str, Any]], valid_class_ids: set[int]) -> list[dict[str, Any]]:
    if not isinstance(polygons, list):
        raise ValueError("polygons must be a list")
    if len(polygons) > MAX_POLYGONS:
        raise ValueError(f"too many polygons (max {MAX_POLYGONS})")
    cleaned: list[dict[str, Any]] = []
    total_points = 0
    for i, p in enumerate(polygons):
        if not isinstance(p, dict):
            raise ValueError(f"polygon[{i}] must be an object")
        label = f"polygon[{i}]"
        try:
            cls_id = _parse_class_id(p["cls"], label)
        except KeyError as exc:
            raise ValueError(f"{label} invalid class id") from exc
        if cls_id not in valid_class_ids:
            raise ValueError(f"polygon[{i}] unknown class id {cls_id}")
        pts = p.get("points")
        if not isinstance(pts, list) or len(pts) < 3:
            raise ValueError(f"polygon[{i}] needs at least 3 points")
        if len(pts) > MAX_POINTS_PER_POLYGON:
            raise ValueError(f"polygon[{i}] too many points (max {MAX_POINTS_PER_POLYGON})")
        total_points += len(pts)
        if total_points > MAX_TOTAL_POLYGON_POINTS:
            raise ValueError(f"too many total polygon points (max {MAX_TOTAL_POLYGON_POINTS})")
        norm_pts: list[list[float]] = []
        for pt in pts:
            if not isinstance(pt, (list, tuple)) or len(pt) != 2:
                raise ValueError(f"polygon[{i}] point must be [x, y]")
            x = _finite_float(pt[0], f"polygon[{i}] point x")
            y = _finite_float(pt[1], f"polygon[{i}] point y")
            if not (0.0 <= x <= 1.0 and 0.0 <= y <= 1.0):
                raise ValueError(f"polygon[{i}] point ({x}, {y}) out of [0,1] bounds")
            norm_pts.append([round(x, 6), round(y, 6)])
        item: dict[str, Any] = {"cls": cls_id, "points": norm_pts}
        conf = _parse_conf(p.get("conf"), f"polygon[{i}]")
        if conf is not None:
            item["conf"] = conf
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


def _parse_text_class_id(token: str) -> int:
    """Parse a YOLO class-id token without ever raising OverflowError.

    Class ids in label files are integers, but legacy writers emit variants such
    as ``+1``, ``01`` or ``1.0``. Accept those, reject booleans/non-numbers,
    non-integral values, NaN/Inf and ids outside the platform's 0..255 range.
    """
    raw = token.strip()
    if _INT_RE.match(raw):
        cls_id = int(raw)
    else:
        try:
            value = float(raw)
        except (TypeError, ValueError) as exc:
            raise ValueError(f"invalid class id {raw!r}") from exc
        if not math.isfinite(value) or not value.is_integer():
            raise ValueError(f"invalid class id {raw!r}")
        cls_id = int(value)
    if not (0 <= cls_id <= 255):
        raise ValueError(f"class id {cls_id} out of range")
    return cls_id


def parse_yolo_txt(text: str) -> list[dict[str, Any]]:
    """Parse YOLO detection label text into validated, normalised boxes.

    Blank lines and ``#`` comments are ignored. Any non-empty line that is not a
    valid ``class cx cy w h [conf]`` row raises ``ValueError`` (the same failure
    contract as the ``validate_*`` helpers) instead of silently dropping data or
    leaking an uncaught ``OverflowError`` for ``inf`` input.
    """
    if text is None:
        return []
    if not isinstance(text, str):
        raise ValueError("yolo txt must be a string")
    if len(text) > MAX_YOLO_TXT_CHARS:
        raise ValueError("yolo txt too large")
    lines = text.splitlines()
    if len(lines) > MAX_YOLO_TXT_LINES:
        raise ValueError("yolo txt has too many lines")

    boxes: list[dict[str, Any]] = []
    for lineno, line in enumerate(lines, 1):
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        parts = stripped.split()
        if len(parts) < 5:
            raise ValueError(f"line {lineno}: expected at least 5 fields")
        try:
            cls_id = _parse_text_class_id(parts[0])
            cx = _finite_float(parts[1], "cx")
            cy = _finite_float(parts[2], "cy")
            w = _finite_float(parts[3], "w")
            h = _finite_float(parts[4], "h")
            if not (0.0 <= cx <= 1.0 and 0.0 <= cy <= 1.0):
                raise ValueError("center out of [0,1] bounds")
            if not (0.0 < w <= 1.0 and 0.0 < h <= 1.0):
                raise ValueError("width/height must be in (0,1]")
            item: dict[str, Any] = {
                "cls": cls_id,
                "cx": round(cx, 6),
                "cy": round(cy, 6),
                "w": round(w, 6),
                "h": round(h, 6),
            }
            if len(parts) >= 6:
                conf = _parse_conf(parts[5], "conf")
                if conf is not None:
                    item["conf"] = conf
            boxes.append(item)
        except ValueError as exc:
            raise ValueError(f"line {lineno}: {exc}") from exc
    return boxes
