"""Pure-Pillow image inspection, dHash similarity, annotation validation, and mask rasterization."""

from __future__ import annotations

import base64
import binascii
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

# Brush-mask limits. A brush mask is a client-supplied RLE payload stored inside
# an annotation; every limit is enforced before decoding/rasterizing so a hostile
# payload cannot allocate or spin unbounded CPU/memory.
MAX_BRUSH_MASKS = 200
MAX_BRUSH_DIMENSION = 65535
MAX_BRUSH_PIXELS_PER_MASK = MAX_IMAGE_PIXELS
MAX_TOTAL_BRUSH_PIXELS = 100_000_000
MAX_BRUSH_RUNS_PER_MASK = 100_000
MAX_TOTAL_BRUSH_RUNS = 500_000
MAX_BRUSH_ENCODED_BYTES_PER_MASK = 1_000_000
MAX_TOTAL_BRUSH_ENCODED_BYTES = 2_000_000

_INT_RE = re.compile(r"^[+-]?[0-9]+$")
_REGION_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


def _parse_class_id(value: Any, label: str) -> int:
    """Parse a JSON annotation class id.

    Boxes, polygons and brush masks share one contract: the class id must be a
    JSON integer in the platform's 0..255 range (booleans, floats and numeric
    strings are rejected). Legacy YOLO label *files* use the separate tolerant
    ``_parse_text_class_id`` parser.
    """
    if isinstance(value, bool) or not isinstance(value, int):
        raise ValueError(f"{label} invalid class id")
    if not (0 <= value <= 255):
        raise ValueError(f"{label} class id {value} out of range")
    return value


def _parse_optional_region_id(raw: dict[str, Any], label: str) -> str | None:
    """Return a validated stable region id, or None for legacy id-less records."""
    value = raw.get("id")
    if value is None:
        return None
    if not isinstance(value, str) or not _REGION_ID_RE.fullmatch(value):
        raise ValueError(f"{label} id must match [A-Za-z0-9_-]{{1,64}}")
    return value


def validate_region_ids(
    polygons: list[dict[str, Any]],
    brush_masks: list[dict[str, Any]],
) -> None:
    """Reject duplicate stable region ids across polygons and brush masks.

    Stable ids share one namespace per annotation: the frontend allocates them
    from a single used-id set for both shape kinds, and legacy records without
    an ``id`` remain valid (missing ids are not treated as duplicates).
    """
    seen: set[str] = set()
    for i, raw in enumerate(polygons):
        if not isinstance(raw, dict):
            continue
        region_id = _parse_optional_region_id(raw, f"polygon[{i}]")
        if region_id is None:
            continue
        if region_id in seen:
            raise ValueError(f"polygon[{i}] duplicate region id {region_id!r}")
        seen.add(region_id)
    for i, raw in enumerate(brush_masks):
        if not isinstance(raw, dict):
            continue
        region_id = _parse_optional_region_id(raw, f"brush_mask[{i}]")
        if region_id is None:
            continue
        if region_id in seen:
            raise ValueError(f"brush_mask[{i}] duplicate region id {region_id!r}")
        seen.add(region_id)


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
        poly_id = _parse_optional_region_id(p, label)
        if poly_id is not None:
            item["id"] = poly_id
        conf = _parse_conf(p.get("conf"), f"polygon[{i}]")
        if conf is not None:
            item["conf"] = conf
        cleaned.append(item)
    validate_region_ids(cleaned, [])
    return cleaned


def _parse_brush_dimension(value: Any, label: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        raise ValueError(f"{label} must be a positive integer")
    if value <= 0 or value > MAX_BRUSH_DIMENSION:
        raise ValueError(f"{label} out of range (1..{MAX_BRUSH_DIMENSION})")
    return value


def encode_rle_runs(runs: list[int]) -> str:
    """Encode alternating run lengths as base64 unsigned LEB128.

    Runs alternate starting with background (0). A zero-length run is valid and
    required for masks whose very first pixel is foreground (``[0, n, ...]``).
    """
    if not isinstance(runs, list) or not runs:
        raise ValueError("rle runs must be a non-empty list")
    encoded = bytearray()
    for run in runs:
        if isinstance(run, bool) or not isinstance(run, int) or run < 0:
            raise ValueError("rle run lengths must be non-negative integers")
        value = run
        while True:
            byte = value & 0x7F
            value >>= 7
            if value:
                encoded.append(byte | 0x80)
            else:
                encoded.append(byte)
                break
    return base64.b64encode(bytes(encoded)).decode("ascii")


def _decode_brush_base64(data: Any, *, max_bytes: int) -> bytes:
    if not isinstance(data, str) or not data:
        raise ValueError("rle data must be a non-empty base64 string")
    max_chars = ((max_bytes + 2) // 3) * 4
    if len(data) > max_chars:
        raise ValueError("rle data too large")
    if len(data) % 4:
        raise ValueError("rle data must be canonical base64")
    try:
        raw = base64.b64decode(data.encode("ascii"), validate=True)
    except (binascii.Error, UnicodeEncodeError, ValueError) as exc:
        raise ValueError("rle data must be canonical base64") from exc
    if not raw:
        raise ValueError("rle data must not be empty")
    if len(raw) > max_bytes:
        raise ValueError("rle data too large")
    # Reject non-canonical encodings (bad padding bits, stray whitespace, etc.).
    if base64.b64encode(raw).decode("ascii") != data:
        raise ValueError("rle data must be canonical base64")
    return raw


def _decode_rle_payload(
    data: Any,
    *,
    total_pixels: int,
    max_runs: int,
    max_encoded_bytes: int,
) -> tuple[list[int], int]:
    raw = _decode_brush_base64(data, max_bytes=max_encoded_bytes)
    runs: list[int] = []
    total = 0
    i = 0
    n = len(raw)
    while i < n:
        if len(runs) >= max_runs:
            raise ValueError(f"too many rle runs (max {max_runs})")
        start = i
        shift = 0
        value = 0
        while True:
            if shift > 28:
                raise ValueError("rle varint is too long")
            if i >= n:
                raise ValueError("truncated rle varint")
            byte = raw[i]
            i += 1
            value |= (byte & 0x7F) << shift
            if not (byte & 0x80):
                break
            shift += 7
        # An overlong LEB128 encoding is malformed even if it decodes to the
        # same number; the canonical encoding uses the fewest bytes.
        if i - start > 1 and raw[i - 1] == 0:
            raise ValueError("non-canonical rle varint")
        if value > total_pixels:
            raise ValueError("rle run exceeds total pixel count")
        total += value
        if total > total_pixels:
            raise ValueError("rle runs exceed width*height")
        runs.append(value)
    if total != total_pixels:
        raise ValueError("rle runs must sum to width*height")
    return runs, len(raw)


def decode_rle_runs(
    data: str,
    *,
    width: int,
    height: int,
    max_runs: int = MAX_BRUSH_RUNS_PER_MASK,
    max_encoded_bytes: int = MAX_BRUSH_ENCODED_BYTES_PER_MASK,
) -> list[int]:
    """Decode and strictly validate an RLE brush mask's base64 run list."""
    w = _parse_brush_dimension(width, "mask width")
    h = _parse_brush_dimension(height, "mask height")
    total_pixels = w * h
    if total_pixels > MAX_BRUSH_PIXELS_PER_MASK:
        raise ValueError(
            f"brush mask too large (max {MAX_BRUSH_PIXELS_PER_MASK} pixels)"
        )
    runs, _raw_size = _decode_rle_payload(
        data,
        total_pixels=total_pixels,
        max_runs=max_runs,
        max_encoded_bytes=max_encoded_bytes,
    )
    return runs


def validate_brush_masks(
    brush_masks: list[dict[str, Any]],
    valid_class_ids: set[int],
    *,
    item_width: int = 0,
    item_height: int = 0,
) -> list[dict[str, Any]]:
    """Validate semantic-segmentation brush masks and return canonical records."""
    if not isinstance(brush_masks, list):
        raise ValueError("brush_masks must be a list")
    if len(brush_masks) > MAX_BRUSH_MASKS:
        raise ValueError(f"too many brush masks (max {MAX_BRUSH_MASKS})")

    known_width = int(item_width) if item_width and int(item_width) > 0 else 0
    known_height = int(item_height) if item_height and int(item_height) > 0 else 0
    cleaned: list[dict[str, Any]] = []
    common_dims: tuple[int, int] | None = None
    total_pixels = 0
    total_runs = 0
    total_encoded = 0

    for i, raw in enumerate(brush_masks):
        if not isinstance(raw, dict):
            raise ValueError(f"brush_mask[{i}] must be an object")
        label = f"brush_mask[{i}]"
        if "cls" not in raw:
            raise ValueError(f"{label} missing class id")
        cls_id = _parse_class_id(raw["cls"], label)
        if cls_id not in valid_class_ids:
            raise ValueError(f"{label} unknown class id {cls_id}")

        item: dict[str, Any] = {}
        brush_id = _parse_optional_region_id(raw, label)
        if brush_id is not None:
            item["id"] = brush_id
        item["cls"] = cls_id
        conf = _parse_conf(raw.get("conf"), label)
        if conf is not None:
            item["conf"] = conf

        mask = raw.get("mask")
        if not isinstance(mask, dict):
            raise ValueError(f"{label} mask must be an object")
        if mask.get("format") != "rle":
            raise ValueError(f"{label} mask format must be 'rle'")
        width = _parse_brush_dimension(mask.get("width"), f"{label} mask width")
        height = _parse_brush_dimension(mask.get("height"), f"{label} mask height")
        if known_width and width != known_width:
            raise ValueError(
                f"{label} mask width {width} does not match item width {known_width}"
            )
        if known_height and height != known_height:
            raise ValueError(
                f"{label} mask height {height} does not match item height {known_height}"
            )
        dims = (width, height)
        if common_dims is None:
            common_dims = dims
        elif dims != common_dims:
            raise ValueError("all brush masks must share the same dimensions")

        pixels = width * height
        if pixels > MAX_BRUSH_PIXELS_PER_MASK:
            raise ValueError(
                f"{label} mask too large (max {MAX_BRUSH_PIXELS_PER_MASK} pixels)"
            )
        total_pixels += pixels
        if total_pixels > MAX_TOTAL_BRUSH_PIXELS:
            raise ValueError(
                f"brush masks cover too many pixels (max {MAX_TOTAL_BRUSH_PIXELS})"
            )

        runs, raw_size = _decode_rle_payload(
            mask.get("data"),
            total_pixels=pixels,
            max_runs=MAX_BRUSH_RUNS_PER_MASK,
            max_encoded_bytes=MAX_BRUSH_ENCODED_BYTES_PER_MASK,
        )
        total_runs += len(runs)
        if total_runs > MAX_TOTAL_BRUSH_RUNS:
            raise ValueError(
                f"too many total brush mask runs (max {MAX_TOTAL_BRUSH_RUNS})"
            )
        total_encoded += raw_size
        if total_encoded > MAX_TOTAL_BRUSH_ENCODED_BYTES:
            raise ValueError(
                f"brush mask data too large (max {MAX_TOTAL_BRUSH_ENCODED_BYTES} bytes)"
            )

        item["mask"] = {
            "format": "rle",
            "width": width,
            "height": height,
            "data": mask["data"],
        }
        cleaned.append(item)
    validate_region_ids([], cleaned)
    return cleaned


def rasterize_polygons_to_mask(
    width: int,
    height: int,
    polygons: list[dict[str, Any]],
    out_path: Path,
    brush_masks: list[dict[str, Any]] | None = None,
) -> None:
    """Render semantic segmentation polygons then brush masks into a single-channel ('L') PNG.

    Pixel value == class_id. Polygons are painted in order first, then brush masks
    in order. For a brush mask, pixel 1 paints its ``cls``; pixel 0 leaves the
    underlying polygon/earlier brush untouched (eraser zeros are transparent).
    """
    w = max(1, int(width))
    h = max(1, int(height))
    mask = Image.new("L", (w, h), 0)
    draw = ImageDraw.Draw(mask)
    for poly in polygons:
        cls_id = max(0, min(255, int(poly["cls"])))
        pts = [(float(x) * w, float(y) * h) for x, y in poly["points"]]
        if len(pts) >= 3:
            draw.polygon(pts, fill=cls_id)

    for brush in brush_masks or []:
        if not isinstance(brush, dict):
            raise ValueError("brush mask must be an object")
        info = brush.get("mask")
        if not isinstance(info, dict):
            raise ValueError("brush mask metadata missing")
        mw = _parse_brush_dimension(info.get("width"), "mask width")
        mh = _parse_brush_dimension(info.get("height"), "mask height")
        runs = decode_rle_runs(info.get("data"), width=mw, height=mh)
        cls_id = max(0, min(255, int(brush["cls"])))
        bits = bytearray(mw * mh)
        pos = 0
        for run_idx, run in enumerate(runs):
            if run_idx % 2 == 1 and run:
                bits[pos : pos + run] = b"\xff" * run
            pos += run
        overlay = Image.frombytes("L", (mw, mh), bytes(bits))
        if (mw, mh) != (w, h):
            overlay = overlay.resize((w, h), Image.Resampling.NEAREST)
        mask.paste(cls_id, mask=overlay)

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
