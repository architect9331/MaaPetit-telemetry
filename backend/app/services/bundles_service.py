"""Path-jailed in-memory Failure Diagnostic ZIP bundle inspector (L3+ / Owner)."""

from __future__ import annotations

from pathlib import Path
import asyncio
import itertools
import re
from typing import Any
import zipfile

from app.core.security import safe_resolve_under, sanitize_multiline_text

BUNDLE_NAME_RE = re.compile(r"^[a-f0-9]{64}\.zip$", re.IGNORECASE)
IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"}
IMAGE_MEDIA_TYPES = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".bmp": "image/bmp",
}
TEXT_EXTS = {".log", ".txt", ".json", ".md", ".yaml", ".yml", ".csv"}

# Zip-bomb guards: the ZIP header `file_size` is attacker-controlled, so every
# read is streamed and hard-capped instead of trusting the header.
MAX_ENTRY_IMAGE_BYTES = 14 * 1024 * 1024
MAX_ENTRY_PREVIEW_BYTES = 512 * 1024
MAX_TOTAL_PREVIEW_BYTES = 2 * 1024 * 1024
MAX_INSPECT_ENTRIES = 60


def _entry_kind(name: str) -> str:
    ext = Path(name).suffix.lower()
    if ext in IMAGE_EXTS:
        return "image"
    if ext in TEXT_EXTS:
        return "text"
    return "other"


def _normalize_entry_name(name: str) -> str:
    return str(name or "").replace("\\", "/").lstrip("/")


def _stream_read(zf: zipfile.ZipFile, inf: zipfile.ZipInfo, limit: int) -> tuple[bool, bytes]:
    """Read at most `limit` decompressed bytes; return (within_limit, payload).

    Never calls `zf.read(inf)`: that materialises the whole entry in memory and
    a ZIP header's `file_size` is attacker-controlled. An entry that cannot be
    streamed within `limit` (including one whose forged header makes the
    decompressor bail out) is reported as over-limit.
    """
    try:
        with zf.open(inf, "r") as fp:
            raw = fp.read(limit + 1)
    except zipfile.BadZipFile:
        return False, b""
    if len(raw) > limit:
        return False, b""
    return True, raw


def _find_entry(zf: zipfile.ZipFile, wanted: str) -> zipfile.ZipInfo | None:
    """Resolve a normalized entry path to a ZipInfo, tolerating `\\` separators."""
    target = _normalize_entry_name(wanted)
    if not target:
        return None
    for inf in zf.infolist():
        if inf.is_dir():
            continue
        if _normalize_entry_name(inf.filename) == target:
            return inf
    return None


class BundlesService:
    def __init__(self, bundles_dir: Path) -> None:
        self.bundles_dir = Path(bundles_dir)

    def resolve_bundle_path(self, bundle_name: str) -> Path | None:
        name = str(bundle_name or "").strip()
        if not BUNDLE_NAME_RE.match(name) or not self.bundles_dir.is_dir():
            return None
        cand = safe_resolve_under(self.bundles_dir, name)
        if cand is None or not cand.is_file():
            return None
        return cand

    def list_recent(self, *, limit: int = 40) -> dict[str, Any]:
        limit = max(1, min(100, int(limit)))
        if not self.bundles_dir.is_dir():
            return {"ok": True, "available": False, "total": 0, "bundles": []}

        files: list[tuple[float, int, Path]] = []
        for p in self.bundles_dir.iterdir():
            if not BUNDLE_NAME_RE.match(p.name):
                continue
            # Resolve through the path jail so a symlink named like a bundle
            # cannot point outside bundles_dir.
            resolved = safe_resolve_under(self.bundles_dir, p.name)
            if resolved is None or not resolved.is_file():
                continue
            try:
                st = resolved.stat()
                files.append((st.st_mtime, st.st_size, resolved))
            except OSError:
                continue

        files.sort(key=lambda x: x[0], reverse=True)
        out_items: list[dict[str, Any]] = []
        for mtime, size, p in files[:limit]:
            entry_count = 0
            image_count = 0
            text_count = 0
            hint = ""
            try:
                with zipfile.ZipFile(p, "r") as zf:
                    infos = [
                        i for i in itertools.islice(zf.infolist(), MAX_INSPECT_ENTRIES)
                        if not i.is_dir()
                    ]
                    entry_count = len(infos)
                    for inf in infos:
                        k = _entry_kind(inf.filename)
                        if k == "image":
                            image_count += 1
                        elif k == "text":
                            text_count += 1
                        if not hint:
                            hint = Path(_normalize_entry_name(inf.filename)).name
            except Exception:
                hint = "invalid_zip"
            out_items.append({
                "name": p.name,
                "short_id": p.name[:12],
                "size_bytes": size,
                "mtime": int(mtime),
                "entry_count": entry_count,
                "image_count": image_count,
                "text_count": text_count,
                "hint": sanitize_multiline_text(hint, 120),
            })

        return {"ok": True, "available": True, "total": len(files), "bundles": out_items}

    def inspect_bundle(self, bundle_name: str) -> tuple[int, dict[str, Any]]:
        zpath = self.resolve_bundle_path(bundle_name)
        if zpath is None:
            return 404, {"ok": False, "error": "bundle_not_found"}

        entries: list[dict[str, Any]] = []
        preview_budget = MAX_TOTAL_PREVIEW_BYTES
        try:
            with zipfile.ZipFile(zpath, "r") as zf:
                for inf in zf.infolist()[:MAX_INSPECT_ENTRIES]:
                    if inf.is_dir():
                        continue
                    fname = _normalize_entry_name(inf.filename)
                    if ".." in Path(fname).parts:
                        continue
                    kind = _entry_kind(fname)
                    item: dict[str, Any] = {
                        "path": fname,
                        "name": Path(fname).name,
                        "size_bytes": inf.file_size,
                        "kind": kind,
                    }
                    # Only stream a preview when both the declared size and the
                    # remaining cumulative budget allow it; a lying header can
                    # never blow up memory because reads are capped.
                    if kind == "text":
                        if inf.file_size > MAX_ENTRY_PREVIEW_BYTES or preview_budget <= 0:
                            # Skipped without reading a single byte of payload.
                            item["preview"] = ""
                            item["preview_truncated"] = True
                        else:
                            cap = min(MAX_ENTRY_PREVIEW_BYTES, preview_budget)
                            try:
                                fits, raw = _stream_read(zf, inf, cap)
                            except Exception:
                                fits, raw = False, b""
                            # The bytes were already allocated while streaming, so the
                            # cumulative budget is charged even when the entry turns out
                            # to be over-limit: otherwise a bundle full of forged small
                            # headers would get a fresh `cap` for every single entry.
                            preview_budget -= len(raw) if fits else cap
                            if fits:
                                item["preview"] = sanitize_multiline_text(
                                    raw.decode("utf-8", errors="replace"), max_len=12000
                                )
                            else:
                                item["preview"] = ""
                                item["preview_truncated"] = True
                    entries.append(item)
        except FileNotFoundError:
            return 404, {"ok": False, "error": "bundle_not_found"}
        except Exception as exc:
            return 500, {"ok": False, "error": f"zip_read_failed: {type(exc).__name__}"}

        try:
            st = zpath.stat()
        except OSError:
            # The bundle can be pruned between resolve/zip-open and stat; report
            # it as missing instead of surfacing a 500.
            return 404, {"ok": False, "error": "bundle_not_found"}
        return 200, {
            "ok": True,
            "bundle": {
                "name": zpath.name,
                "size_bytes": st.st_size,
                "mtime": int(st.st_mtime),
                "entries": entries,
            },
        }

    def read_entry_image(self, bundle_name: str, entry_path: str) -> tuple[int, bytes, str]:
        zpath = self.resolve_bundle_path(bundle_name)
        if zpath is None:
            return 404, b"", "application/octet-stream"
        ep = _normalize_entry_name(entry_path)
        if not ep or ".." in Path(ep).parts or _entry_kind(ep) != "image":
            return 400, b"", "application/octet-stream"
        try:
            with zipfile.ZipFile(zpath, "r") as zf:
                inf = _find_entry(zf, ep)
                if inf is None:
                    return 404, b"", "application/octet-stream"
                if inf.file_size > MAX_ENTRY_IMAGE_BYTES:
                    return 413, b"", "application/octet-stream"
                fits, raw = _stream_read(zf, inf, MAX_ENTRY_IMAGE_BYTES)
                if not fits:
                    # Header lied (or is missing): the streamed read exceeded the cap.
                    return 413, b"", "application/octet-stream"
        except KeyError:
            return 404, b"", "application/octet-stream"
        except Exception:
            return 500, b"", "application/octet-stream"

        ext = Path(ep).suffix.lower()
        # Map MIME strictly from the validated extension; never trust the ZIP entry's
        # own metadata. Unknown extensions fall back to a generic binary type.
        ctype = IMAGE_MEDIA_TYPES.get(ext, "application/octet-stream")
        return 200, raw, ctype

    # Async wrappers: ZIP inspection decompresses attacker-supplied data and scans
    # the bundles directory, so async callers must run it off the event loop.
    async def alist_recent(self, *, limit: int = 40) -> dict[str, Any]:
        return await asyncio.to_thread(self.list_recent, limit=limit)

    async def ainspect_bundle(self, bundle_name: str) -> tuple[int, dict[str, Any]]:
        return await asyncio.to_thread(self.inspect_bundle, bundle_name)

    async def aread_entry_image(self, bundle_name: str, entry_path: str) -> tuple[int, bytes, str]:
        return await asyncio.to_thread(self.read_entry_image, bundle_name, entry_path)
