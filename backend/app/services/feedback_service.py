"""Async sanitized Feedback portal bridge service."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path, PurePosixPath
import re
import threading
import time
from typing import Any
from urllib.parse import quote, urlsplit

import httpx

from app.core.config import Settings
from app.core.security import sanitize_ticket_for_tier

TICKET_ID_RE = re.compile(r"^FB-\d{8}-[A-Z0-9]{4,8}$")
ATT_ID_RE = re.compile(r"^[a-f0-9]{24,32}$")
ATTEST_CODE_RE = re.compile(r"^MPA-[A-F0-9]{5}-[A-F0-9]{5}$")
_RECONCILE_CACHE: dict[str, tuple[float, dict[str, Any]]] = {}
_RECONCILE_TTL_SECONDS = 300.0
_RECONCILE_CACHE_MAX_ITEMS = 1000
_SAFE_RECONCILE_ID_RE = re.compile(r"^[A-Za-z0-9._:-]{6,128}$")

# Upper bound for a proxied attachment. Anything larger is rejected with 413 instead of
# being silently truncated into a corrupt file.
MAX_ATTACHMENT_BYTES = 28 * 1024 * 1024
ATTACHMENT_CHUNK_BYTES = 64 * 1024

# Only bitmap images may be rendered inline in the dashboard origin. Everything else
# (notably .html / .svg uploads from the public portal) is forced to a download.
INLINE_SAFE_MEDIA_TYPES = frozenset({"image/png", "image/jpeg", "image/webp"})

_EXT_BY_MEDIA_TYPE = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/webp": ".webp",
}
_FILENAME_UNSAFE_RE = re.compile(r"[^A-Za-z0-9._-]+")
_CDISP_FILENAME_RE = re.compile(r'filename\*?=(?:"([^"]*)"|([^;]+))', re.IGNORECASE)
# Keys upstream may use to expose an attachment id inside a ticket payload.
_ATTACHMENT_ID_KEYS = ("id", "att_id", "attachment_id", "file_id", "token", "sha256", "url", "path")

# Share caches across the short-lived FeedbackService instances created per request.
# Both are plain dicts guarded by a lock (operations happen in worker threads too).
_CACHE_LOCK = threading.Lock()
_MOCK_FILE_CACHE: dict[str, tuple[tuple[int, int], dict[str, Any]]] = {}
_UPSTREAM_CACHE: dict[tuple[str, str, str, int], tuple[str, str]] = {}


def base_media_type(raw: str) -> str:
    return str(raw or "").split(";", 1)[0].strip().lower()


def safe_attachment_filename(content_disposition: str, att_id: str, media_type: str) -> str:
    """Derive a header-safe filename from the upstream Content-Disposition."""
    candidate = ""
    m = _CDISP_FILENAME_RE.search(str(content_disposition or ""))
    if m:
        candidate = (m.group(1) or m.group(2) or "").strip()
    if candidate:
        candidate = PurePosixPath(candidate.replace("\\", "/")).name
    candidate = _FILENAME_UNSAFE_RE.sub("_", candidate).strip("._")[:80]
    base_type = base_media_type(media_type)
    if candidate:
        if "." not in candidate:
            candidate += _EXT_BY_MEDIA_TYPE.get(base_type, "")
        return candidate
    return f"attachment-{att_id[:8]}{_EXT_BY_MEDIA_TYPE.get(base_type, '')}"


def attachment_response_headers(content_disposition: str, att_id: str, media_type: str) -> dict[str, str]:
    """Lock down how an upstream attachment is served in the dashboard origin."""
    base_type = base_media_type(media_type)
    filename = safe_attachment_filename(content_disposition, att_id, base_type)
    headers: dict[str, str] = {"X-Content-Type-Options": "nosniff"}
    if base_type in INLINE_SAFE_MEDIA_TYPES:
        headers["Content-Type"] = base_type
        headers["Content-Disposition"] = f'inline; filename="{filename}"'
    else:
        headers["Content-Type"] = "application/octet-stream"
        headers["Content-Disposition"] = f'attachment; filename="{filename}"'
        headers["Content-Security-Policy"] = "default-src 'none'; sandbox"
    headers["Cache-Control"] = "private, no-store"
    return headers


class AttachmentStream:
    """Lazily-streamed upstream attachment with a hard byte ceiling."""

    def __init__(
        self,
        *,
        status_code: int,
        content_type: str,
        headers: dict[str, str],
        byte_iter: Any = None,
        closer: Any = None,
        max_bytes: int = MAX_ATTACHMENT_BYTES,
    ) -> None:
        self.status_code = status_code
        self.content_type = content_type
        self.headers = headers
        self._byte_iter = byte_iter
        self._closer = closer
        self._max_bytes = max_bytes
        self._sent = 0

    async def aiter_bytes(self):
        if self._byte_iter is None:
            return
        async for chunk in self._byte_iter:
            if not chunk:
                continue
            self._sent += len(chunk)
            if self._sent > self._max_bytes:
                # Abort instead of returning a silently truncated (corrupt) 200 payload.
                raise AttachmentTooLargeError(self._max_bytes)
            yield chunk

    async def aclose(self) -> None:
        closer, self._closer = self._closer, None
        if closer is not None:
            try:
                await closer()
            except Exception:
                pass


class AttachmentTooLargeError(RuntimeError):
    def __init__(self, limit: int) -> None:
        super().__init__(f"attachment exceeds {limit} bytes")
        self.limit = limit

ALLOWED_STATUSES = {
    "pending": "待处理",
    "triaging": "排查中",
    "need_info": "需要补充信息",
    "issue_created": "已转 GitHub Issue",
    "duplicate": "重复已合并",
    "resolved": "已解决",
    "ignored": "已忽略",
}
ALLOWED_PRIORITIES = {"low", "normal", "high", "critical"}


class FeedbackService:
    def __init__(self, settings: Settings, http_client: httpx.AsyncClient | None = None) -> None:
        self.cfg = settings.feedback
        self._http_client = http_client
        self._mock_data: dict[str, Any] | None = None
        self._mock_file_path = Path(self.cfg.mock_file) if self.cfg.mock_file else None
        self._mock_loaded = False

    async def _ensure_mock_loaded(self) -> None:
        """Load the mock JSON off the event loop once per file version (process-wide)."""
        if self._mock_loaded:
            return
        self._mock_loaded = True
        path = self._mock_file_path
        if path is None:
            return
        try:
            st = await asyncio.to_thread(path.stat)
        except OSError:
            self._mock_data = None
            return
        signature = (st.st_mtime_ns, st.st_size)
        key = str(path)
        with _CACHE_LOCK:
            cached = _MOCK_FILE_CACHE.get(key)
            if cached is not None and cached[0] == signature:
                self._mock_data = cached[1]
                return
        try:
            raw = await asyncio.to_thread(path.read_text, encoding="utf-8")
            parsed = json.loads(raw)
        except Exception:
            self._mock_data = None
            return
        if not isinstance(parsed, dict):
            self._mock_data = None
            return
        with _CACHE_LOCK:
            _MOCK_FILE_CACHE[key] = (signature, parsed)
        self._mock_data = parsed

    def _upstream_cache_key(self) -> tuple[str, str, str, int]:
        config_path = str(self.cfg.config_path or "")
        mtime_ns = 0
        if config_path:
            try:
                mtime_ns = Path(config_path).stat().st_mtime_ns
            except OSError:
                mtime_ns = 0
        return (str(self.cfg.base_url or "").strip(), str(self.cfg.admin_token or "").strip(), config_path, mtime_ns)

    def _resolve_upstream(self) -> tuple[str, str]:
        key = self._upstream_cache_key()
        with _CACHE_LOCK:
            cached = _UPSTREAM_CACHE.get(key)
            if cached is not None:
                return cached
        base_url, tok = self._resolve_upstream_uncached()
        if base_url and tok:
            with _CACHE_LOCK:
                _UPSTREAM_CACHE.setdefault(key, (base_url, tok))
        return base_url, tok

    def _resolve_upstream_uncached(self) -> tuple[str, str]:
        if self.cfg.base_url.strip() and self.cfg.admin_token.strip():
            return self.cfg.base_url.strip().rstrip("/"), self.cfg.admin_token.strip()
        if self.cfg.config_path:
            cp = Path(self.cfg.config_path)
            if cp.is_file():
                try:
                    raw = json.loads(cp.read_text(encoding="utf-8"))
                    host = str(raw.get("host") or "127.0.0.1").strip()
                    if host in ("0.0.0.0", "::", ""):
                        host = "127.0.0.1"
                    port = int(raw.get("port") or 19425)
                    tok = str(raw.get("admin_token") or "").strip()
                    base = self.cfg.base_url.strip() or f"http://{host}:{port}"
                    return base.rstrip("/"), self.cfg.admin_token.strip() or tok
                except Exception:
                    pass
        return "", ""

    async def _resolve_upstream_async(self) -> tuple[str, str]:
        return await asyncio.to_thread(self._resolve_upstream)

    @property
    def configured(self) -> bool:
        if self._mock_data is not None:
            return True
        base, tok = self._resolve_upstream()
        return bool(base and tok)

    async def _request_json(
        self,
        method: str,
        path: str,
        *,
        query: dict[str, Any] | None = None,
        body: dict[str, Any] | None = None,
        timeout: float = 8.0,
    ) -> tuple[int, dict[str, Any]]:
        base, tok = await self._resolve_upstream_async()
        if not base or not tok:
            return 503, {"ok": False, "available": False, "error": "feedback_not_configured"}
        params = {k: str(v) for k, v in (query or {}).items() if v is not None and str(v) != ""}
        headers = {
            "Authorization": f"Bearer {tok}",
            "Accept": "application/json",
            "User-Agent": "MaaPetit-Telemetry-Dashboard/3.0",
        }
        url = f"{base}{path}"
        try:
            if self._http_client is not None:
                resp = await self._http_client.request(method, url, params=params or None, json=body, headers=headers, timeout=timeout)
            else:
                async with httpx.AsyncClient(timeout=timeout) as client:
                    resp = await client.request(method, url, params=params or None, json=body, headers=headers)
            data = resp.json() if resp.content else {}
            if isinstance(data, dict) and 200 <= resp.status_code < 300:
                data.setdefault("available", True)
            return resp.status_code, data if isinstance(data, dict) else {"ok": True, "data": data}
        except Exception as exc:
            return 502, {"ok": False, "available": False, "error": f"upstream_error: {type(exc).__name__}"}

    async def health(self) -> dict[str, Any]:
        await self._ensure_mock_loaded()
        if self._mock_data is None:
            base, tok = await self._resolve_upstream_async()
            if not base or not tok:
                return {"configured": False, "ok": False, "reason": "not_configured"}
        code, _ = await self.get_stats()
        return {"configured": True, "ok": code == 200, "status_code": code}

    async def get_stats(self) -> tuple[int, dict[str, Any]]:
        await self._ensure_mock_loaded()
        if self._mock_data is not None:
            items: list[dict[str, Any]] = self._mock_data.get("items") or []
            by_status: dict[str, int] = {}
            by_cat: dict[str, int] = {}
            by_src: dict[str, int] = {}
            att_cnt = 0
            att_bytes = 0
            for it in items:
                st = str(it.get("status") or "pending")
                cat = str(it.get("category") or "bug")
                src = str(it.get("source") or "web")
                by_status[st] = by_status.get(st, 0) + 1
                by_cat[cat] = by_cat.get(cat, 0) + 1
                by_src[src] = by_src.get(src, 0) + 1
                for a in it.get("attachments") or []:
                    att_cnt += 1
                    att_bytes += int(a.get("size_bytes") or 0)
            return 200, {
                "ok": True,
                "available": True,
                "stats": {
                    "total": len(items),
                    "by_status": by_status,
                    "by_category": by_cat,
                    "by_source": by_src,
                    "attachments_count": att_cnt,
                    "attachments_bytes": att_bytes,
                },
            }
        return await self._request_json("GET", "/api/v1/admin/stats")

    async def list_feedbacks(
        self,
        *,
        status: str = "all",
        category: str = "",
        module: str = "",
        source: str = "",
        log_verification: str = "",
        q: str = "",
        limit: int = 50,
        offset: int = 0,
        tier_rank: int = 2,
    ) -> tuple[int, dict[str, Any]]:
        limit = max(1, min(int(limit), 100))
        offset = max(0, int(offset))
        await self._ensure_mock_loaded()
        if self._mock_data is not None:
            items: list[dict[str, Any]] = list(self._mock_data.get("items") or [])
            if status and status != "all":
                wanted = {s.strip() for s in status.split(",") if s.strip()}
                items = [x for x in items if x.get("status") in wanted]
            if category and category != "all":
                items = [x for x in items if x.get("category") == category]
            if module and module != "all":
                items = [x for x in items if x.get("module") == module]
            if source and source != "all":
                items = [x for x in items if x.get("source") == source]
            if log_verification and log_verification != "all":
                if log_verification == "none":
                    items = [x for x in items if not x.get("log_verification")]
                else:
                    items = [x for x in items if x.get("log_verification") == log_verification]
            if q:
                ql = q.lower()
                items = [
                    x
                    for x in items
                    if ql in str(x.get("ticket_id", "")).lower()
                    or ql in str(x.get("title", "")).lower()
                    or ql in str(x.get("description", x.get("description_preview", ""))).lower()
                ]
            total = len(items)
            page = [sanitize_ticket_for_tier(x, tier_rank) for x in items[offset : offset + limit]]
            return 200, {"ok": True, "available": True, "total": total, "limit": limit, "offset": offset, "items": page}

        code, data = await self._request_json(
            "GET",
            "/api/v1/admin/feedbacks",
            query={"status": status or "all", "category": category, "module": module, "source": source, "log_verification": log_verification, "q": q, "limit": limit, "offset": offset},
        )
        if code == 200 and isinstance(data.get("items"), list):
            data["items"] = [sanitize_ticket_for_tier(it, tier_rank) for it in data["items"]]
        return code, data

    async def get_feedback(self, ticket_id: str, *, tier_rank: int = 2) -> tuple[int, dict[str, Any]]:
        tid = ticket_id.strip()
        if not TICKET_ID_RE.match(tid):
            return 400, {"ok": False, "error": "invalid_ticket_id"}
        await self._ensure_mock_loaded()
        if self._mock_data is not None:
            for it in self._mock_data.get("items") or []:
                if it.get("ticket_id") == tid:
                    return 200, {"ok": True, "available": True, "ticket": sanitize_ticket_for_tier(it, tier_rank)}
            return 404, {"ok": False, "error": "not_found"}

        code, data = await self._request_json("GET", f"/api/v1/admin/feedbacks/{quote(tid)}")
        if code == 200 and isinstance(data.get("ticket"), dict):
            data["ticket"] = sanitize_ticket_for_tier(data["ticket"], tier_rank)
        return code, data

    async def update_feedback(
        self,
        ticket_id: str,
        patch: dict[str, Any],
        *,
        tier_rank: int = 3,
    ) -> tuple[int, dict[str, Any]]:
        tid = ticket_id.strip()
        if not TICKET_ID_RE.match(tid):
            return 400, {"ok": False, "error": "invalid_ticket_id"}
        clean: dict[str, Any] = {}
        if "status" in patch and patch["status"] is not None:
            st = str(patch["status"]).strip().lower()
            if st not in ALLOWED_STATUSES:
                return 400, {"ok": False, "error": "invalid_status"}
            clean["status"] = st
        if "priority" in patch and patch["priority"] is not None:
            pr = str(patch["priority"]).strip().lower()
            if pr not in ALLOWED_PRIORITIES:
                return 400, {"ok": False, "error": "invalid_priority"}
            clean["priority"] = pr
        if "github_issue_url" in patch and patch["github_issue_url"] is not None:
            raw_url = str(patch["github_issue_url"]).strip()
            if raw_url:
                parsed_url = urlsplit(raw_url)
                if (
                    parsed_url.scheme.lower() not in ("http", "https")
                    or not parsed_url.netloc
                    or any(ch.isspace() or ord(ch) < 0x20 for ch in raw_url)
                ):
                    return 400, {"ok": False, "error": "invalid_github_issue_url"}
            clean["github_issue_url"] = raw_url[:300]
        if "github_issue_number" in patch:
            clean["github_issue_number"] = patch["github_issue_number"]
        if "maintainer_note" in patch and patch["maintainer_note"] is not None:
            clean["maintainer_note"] = str(patch["maintainer_note"]).strip()[:10000]
        if "public_reply" in patch and patch["public_reply"] is not None:
            clean["public_reply"] = str(patch["public_reply"]).strip()[:5000]

        await self._ensure_mock_loaded()
        if self._mock_data is not None:
            for it in self._mock_data.get("items") or []:
                if it.get("ticket_id") == tid:
                    it.update(clean)
                    if "status" in clean:
                        it["status_label"] = ALLOWED_STATUSES.get(clean["status"], clean["status"])
                    it["updated_at"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
                    return 200, {"ok": True, "available": True, "ticket": sanitize_ticket_for_tier(it, tier_rank)}
            return 404, {"ok": False, "error": "not_found"}

        code, data = await self._request_json("PATCH", f"/api/v1/admin/feedbacks/{quote(tid)}", body=clean)
        if code == 200 and isinstance(data.get("ticket"), dict):
            data["ticket"] = sanitize_ticket_for_tier(data["ticket"], tier_rank)
        return code, data

    async def delete_feedback(self, ticket_id: str) -> tuple[int, dict[str, Any]]:
        tid = ticket_id.strip()
        if not TICKET_ID_RE.match(tid):
            return 400, {"ok": False, "error": "invalid_ticket_id"}
        await self._ensure_mock_loaded()
        if self._mock_data is not None:
            items = self._mock_data.get("items") or []
            before = len(items)
            self._mock_data["items"] = [x for x in items if x.get("ticket_id") != tid]
            if len(self._mock_data["items"]) == before:
                return 404, {"ok": False, "error": "not_found"}
            return 200, {"ok": True, "deleted": tid}
        return await self._request_json("DELETE", f"/api/v1/admin/feedbacks/{quote(tid)}")

    async def get_attestation(self, code: str) -> tuple[int, dict[str, Any]]:
        clean = code.strip().upper()
        if not ATTEST_CODE_RE.match(clean):
            return 400, {"ok": False, "error": "invalid_attestation_code"}
        await self._ensure_mock_loaded()
        if self._mock_data is not None:
            recs = self._mock_data.get("attestations") or {}
            rec = recs.get(clean)
            if not rec:
                return 404, {"ok": False, "error": "not_found"}
            return 200, {"ok": True, "available": True, "attestation": {k: v for k, v in rec.items() if k != "ip_hash"}}
        status, payload = await self._request_json("GET", f"/api/v1/admin/attest/{quote(clean)}")
        if isinstance(payload, dict) and isinstance(payload.get("attestation"), dict):
            payload = dict(payload)
            payload["attestation"] = {k: v for k, v in payload["attestation"].items() if k != "ip_hash"}
        return status, payload

    async def reconcile_ticket(
        self,
        ticket_id: str,
        *,
        bundles_service: Any = None,
        glitchtip_service: Any = None,
        tier_rank: int = 2,
    ) -> tuple[int, dict[str, Any]]:
        """On-demand same-source reconciliation against existing failure bundles & GlitchTip logs."""
        tid = ticket_id.strip()
        if not TICKET_ID_RE.match(tid):
            return 400, {"ok": False, "error": "invalid_ticket_id"}
        now = time.monotonic()
        with _CACHE_LOCK:
            cached = _RECONCILE_CACHE.get(tid)
            if cached is not None and cached[0] > now:
                return 200, {"ok": True, "cached": True, **cached[1]}

        code, data = await self.get_feedback(tid, tier_rank=tier_rank)
        if code != 200 or not isinstance(data.get("ticket"), dict):
            return code, data

        ticket = data["ticket"]
        meta = ticket.get("verification_meta") if isinstance(ticket.get("verification_meta"), dict) else {}
        run_id = str(meta.get("run_id") or "").strip()
        task_id = str(meta.get("task_id") or "").strip()
        valid_run_id = run_id if _SAFE_RECONCILE_ID_RE.match(run_id) else ""
        valid_task_id = task_id if _SAFE_RECONCILE_ID_RE.match(task_id) else ""
        app_version = str(ticket.get("app_version") or meta.get("client_version") or "").strip()

        def _put_cache(payload: dict[str, Any]) -> None:
            with _CACHE_LOCK:
                if len(_RECONCILE_CACHE) >= _RECONCILE_CACHE_MAX_ITEMS:
                    expired = [k for k, (exp, _) in _RECONCILE_CACHE.items() if exp <= now]
                    for k in expired:
                        _RECONCILE_CACHE.pop(k, None)
                    if len(_RECONCILE_CACHE) >= _RECONCILE_CACHE_MAX_ITEMS:
                        oldest = min(_RECONCILE_CACHE.items(), key=lambda it: it[1][0])[0]
                        _RECONCILE_CACHE.pop(oldest, None)
                _RECONCILE_CACHE[tid] = (now + _RECONCILE_TTL_SECONDS, payload)

        if not valid_run_id and not valid_task_id:
            result = {
                "ticket_id": tid,
                "status": "unavailable",
                "reason": "no_run_or_task_id",
                "matched_logs": 0,
                "matched_bundles": 0,
            }
            _put_cache(result)
            return 200, {"ok": True, "cached": False, **result}

        def _norm_ver(v: str) -> str:
            return v.strip().lower().lstrip("v").split("@")[-1]

        queries = [q for q in (valid_run_id, valid_task_id) if q]
        matched_logs = 0
        version_mismatch = False
        upstream_error = False
        active_query = queries[0]
        if glitchtip_service is not None:
            for candidate in queries:
                try:
                    gt_code, gt_payload = await glitchtip_service.search_logs(query=candidate, hours=168, limit=10)
                except Exception:
                    upstream_error = True
                    continue
                if gt_code == 200 and isinstance(gt_payload, dict):
                    if gt_payload.get("available") is False:
                        upstream_error = True
                        continue
                    logs = gt_payload.get("logs") or gt_payload.get("items") or []
                    if isinstance(logs, list) and logs:
                        active_query = candidate
                        matched_logs = len(logs)
                        if app_version:
                            norm_ticket_ver = _norm_ver(app_version)
                            versions = {
                                _norm_ver(str(entry.get("release") or entry.get("app_version") or ""))
                                for entry in logs
                                if isinstance(entry, dict)
                            }
                            versions.discard("")
                            if versions and norm_ticket_ver not in versions:
                                version_mismatch = True
                        break

        matched_bundles = 0
        if bundles_service is not None:
            try:
                recent = await bundles_service.alist_recent(limit=40)
                items = recent.get("bundles") if isinstance(recent, dict) else []
                needle = active_query.lower()
                for b in items or []:
                    if isinstance(b, dict) and needle in str(b.get("name") or "").lower():
                        matched_bundles += 1
            except Exception:
                upstream_error = True

        if version_mismatch:
            status = "mismatch"
            reason = "version_mismatch_with_telemetry"
        elif matched_logs > 0 or matched_bundles > 0:
            status = "matched"
            reason = "telemetry_corroborated"
        elif upstream_error:
            status = "unavailable"
            reason = "upstream_telemetry_error"
        else:
            status = "unavailable"
            reason = "no_matching_telemetry_found"

        result = {
            "ticket_id": tid,
            "status": status,
            "reason": reason,
            "run_id": valid_run_id,
            "task_id": valid_task_id,
            "matched_logs": matched_logs,
            "matched_bundles": matched_bundles,
        }
        if not upstream_error:
            _put_cache(result)
        return 200, {"ok": True, "cached": False, **result}

    async def attachment_belongs_to_ticket(self, ticket_id: str, att_id: str) -> tuple[bool, int]:
        """Confirm `att_id` is really listed on `ticket_id` (blocks cross-ticket IDOR)."""
        tid = ticket_id.strip()
        aid = att_id.strip()
        await self._ensure_mock_loaded()
        if self._mock_data is not None:
            for it in self._mock_data.get("items") or []:
                if it.get("ticket_id") != tid:
                    continue
                return aid in _attachment_ids(it), 200
            return False, 404
        code, data = await self._request_json("GET", f"/api/v1/admin/feedbacks/{quote(tid)}")
        if code != 200:
            return False, code if code in (404, 503) else 502
        ticket = data.get("ticket") if isinstance(data.get("ticket"), dict) else data
        # Only the identifiers actually listed in the ticket's `attachments` array count.
        # A substring match over the whole serialized ticket would also hit an id that a
        # submitter merely *typed* into the description, turning any ticket into a
        # cross-ticket attachment oracle.
        return aid in _attachment_ids(ticket), 200

    async def fetch_attachment(
        self, ticket_id: str, att_id: str
    ) -> tuple[int, AttachmentStream | None, dict[str, Any]]:
        """Open a streamed upstream attachment after validating ticket ownership."""
        tid = ticket_id.strip()
        aid = att_id.strip()
        if not TICKET_ID_RE.match(tid):
            return 400, None, {"ok": False, "error": "invalid_ticket_id"}
        if not ATT_ID_RE.match(aid):
            return 400, None, {"ok": False, "error": "invalid_attachment_id"}

        owned, own_code = await self.attachment_belongs_to_ticket(tid, aid)
        if not owned:
            # 200 here means the ticket exists but does not list this attachment.
            if own_code in (200, 404):
                return 404, None, {"ok": False, "error": "attachment_not_found"}
            return own_code, None, {"ok": False, "error": "attachment_lookup_failed"}

        base, tok = await self._resolve_upstream_async()
        if not base or not tok:
            return 503, None, {"ok": False, "error": "feedback_not_configured"}

        url = f"{base}/api/v1/admin/attachments/{quote(aid)}"
        headers = {"Authorization": f"Bearer {tok}", "User-Agent": "MaaPetit-Telemetry-Dashboard/3.0"}
        client = self._http_client
        owns_client = client is None
        if client is None:
            client = httpx.AsyncClient(timeout=20.0)
        try:
            request = client.build_request("GET", url, headers=headers)
            resp = await client.send(request, stream=True)
        except Exception as exc:
            if owns_client:
                await client.aclose()
            return 502, None, {"ok": False, "error": f"upstream_error: {type(exc).__name__}"}

        async def _close() -> None:
            try:
                await resp.aclose()
            finally:
                if owns_client:
                    await client.aclose()

        if resp.status_code != 200:
            await _close()
            code = resp.status_code if resp.status_code in (404, 413) else 502
            return code, None, {"ok": False, "error": "attachment_unavailable"}

        ctype = resp.headers.get("Content-Type") or "application/octet-stream"
        cdisp = resp.headers.get("Content-Disposition") or ""
        out_headers = attachment_response_headers(cdisp, aid, ctype)
        declared = _content_length(resp.headers.get("Content-Length"))
        if declared is not None and declared > MAX_ATTACHMENT_BYTES:
            await _close()
            return 413, None, {
                "ok": False,
                "error": "attachment_too_large",
                "limit_bytes": MAX_ATTACHMENT_BYTES,
            }

        if declared is None:
            # Unknown size (chunked upstream): buffer while streaming, but stop the
            # moment the ceiling is crossed so we can still answer with a real 413.
            buffered = bytearray()
            try:
                async for chunk in resp.aiter_bytes(ATTACHMENT_CHUNK_BYTES):
                    buffered.extend(chunk)
                    if len(buffered) > MAX_ATTACHMENT_BYTES:
                        await _close()
                        return 413, None, {
                            "ok": False,
                            "error": "attachment_too_large",
                            "limit_bytes": MAX_ATTACHMENT_BYTES,
                        }
            except Exception as exc:
                await _close()
                return 502, None, {"ok": False, "error": f"upstream_error: {type(exc).__name__}"}
            await _close()
            return 200, _buffered_stream(buffered, ctype, out_headers), {}

        stream = AttachmentStream(
            status_code=200,
            content_type=base_media_type(ctype) or "application/octet-stream",
            headers=out_headers,
            byte_iter=resp.aiter_bytes(ATTACHMENT_CHUNK_BYTES),
            closer=_close,
            # Resolve the ceiling at call time so it always matches the one the
            # pre-flight Content-Length check above used.
            max_bytes=MAX_ATTACHMENT_BYTES,
        )
        return 200, stream, {}


def _buffered_stream(
    payload: bytes | bytearray,
    ctype: str,
    headers: dict[str, str],
    *,
    max_bytes: int | None = None,
) -> AttachmentStream:
    async def _iter():
        # Stream fixed-size slices straight off the existing buffer. `bytes(buffered)`
        # would copy the whole payload and momentarily double the memory for a body
        # that may already be at the MAX_ATTACHMENT_BYTES ceiling.
        view = memoryview(payload)
        try:
            for start in range(0, len(view), ATTACHMENT_CHUNK_BYTES):
                yield bytes(view[start : start + ATTACHMENT_CHUNK_BYTES])
        finally:
            view.release()

    return AttachmentStream(
        status_code=200,
        content_type=base_media_type(ctype) or "application/octet-stream",
        headers=headers,
        byte_iter=_iter(),
        max_bytes=MAX_ATTACHMENT_BYTES if max_bytes is None else max_bytes,
    )


def _content_length(raw: Any) -> int | None:
    try:
        value = int(str(raw).strip())
    except (TypeError, ValueError):
        return None
    return value if value >= 0 else None


def _attachment_ref_candidates(raw: str) -> set[str]:
    """Return identifiers for a raw attachment reference, stripping query/fragment."""
    value = str(raw or "").strip()
    if not value:
        return set()
    clean = value.split("#", 1)[0].split("?", 1)[0].strip()
    if not clean:
        return set()
    found = {clean}
    path_part = urlsplit(clean).path if "://" in clean else clean
    name = PurePosixPath(path_part.replace("\\", "/")).name
    if name:
        found.add(name)
    return found


def _attachment_ids(ticket: Any) -> set[str]:
    """Collect every attachment identifier exposed by a ticket payload."""
    found: set[str] = set()
    if not isinstance(ticket, dict):
        return found
    attachments = ticket.get("attachments")
    if not isinstance(attachments, list):
        return found
    for entry in attachments:
        if isinstance(entry, str):
            found.update(_attachment_ref_candidates(entry))
            continue
        if not isinstance(entry, dict):
            continue
        for key in _ATTACHMENT_ID_KEYS:
            val = entry.get(key)
            if isinstance(val, str):
                found.update(_attachment_ref_candidates(val))
    return found
