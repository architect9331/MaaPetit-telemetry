"""Async sanitized GlitchTip issue, detail, log search, and triage client."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
import re
from typing import Any
from urllib.parse import quote, urlencode

import httpx

from app.core.config import Settings
from app.core.security import sanitize_error_text, sanitize_multiline_text
from app.services.telemetry_service import action_meta

_BUNDLE_URL_RE = re.compile(r"/files/([a-f0-9]{64}\.zip)\b", re.IGNORECASE)
# ASCII-only digits: str.isdigit() accepts Unicode digits like "²" that int() rejects.
_ISSUE_ID_RE = re.compile(r"^[0-9]+$")


def _valid_issue_id(raw: Any) -> bool:
    s = str(raw or "").strip()
    return bool(_ISSUE_ID_RE.match(s))

_TASK_TO_ACTION: dict[str, str] = {
    "fishing_coastal": "maapetit.coastal_fishing",
    "MaaPetit_CoastalFishing": "maapetit.coastal_fishing",
    "fishing_inland_lake": "maapetit.inland_lake_fishing",
    "MaaPetit_InlandLakeFishing": "maapetit.inland_lake_fishing",
    "fishing_bazaar_bridge": "maapetit.bazaar_bridge_fishing",
    "MaaPetit_BazaarBridgeFishing": "maapetit.bazaar_bridge_fishing",
    "tree_chopping": "maapetit.tree_chopping",
    "MaaPetit_TreeChopping": "maapetit.tree_chopping",
    "recipe_explore": "maapetit.recipe_explore",
    "MaaPetit_RecipeExplore": "maapetit.recipe_explore",
    "auto_recovery": "maapetit.auto_recovery",
    "MaaPetit_AutoRecovery": "maapetit.auto_recovery",
    "fishing_spot": "maapetit.fishing",
    "MaaPetit_Fishing": "maapetit.fishing",
    "fishing_planet_pond": "maapetit.planet_pond_fishing",
    "MaaPetit_PlanetPondFishing": "maapetit.planet_pond_fishing",
    "auto_cook": "maapetit.auto_cook",
    "MaaPetit_AutoCook": "maapetit.auto_cook",
    "claim_mail": "maapetit.claim_mail",
    "MaaPetit_ClaimMail": "maapetit.claim_mail",
    "claim_events": "maapetit.claim_events",
    "MaaPetit_ClaimEvents": "maapetit.claim_events",
    "claim_footprints": "maapetit.claim_footprints",
    "MaaPetit_ClaimFootprints": "maapetit.claim_footprints",
    "claim_encyclopedia": "maapetit.claim_encyclopedia",
    "MaaPetit_ClaimEncyclopedia": "maapetit.claim_encyclopedia",
    "claim_bazaar_daily": "maapetit.claim_bazaar_daily",
    "MaaPetit_ClaimBazaarDaily": "maapetit.claim_bazaar_daily",
    "exploration": "maapetit.exploration",
    "MaaPetit_Exploration": "maapetit.exploration",
    "auto_navigate": "maapetit.auto_navigate",
    "MaaPetit_AutoNavigate": "maapetit.auto_navigate",
    "redeem_codes": "maapetit.redeem_codes",
    "MaaPetit_RedeemCodes": "maapetit.redeem_codes",
    "start_game": "maapetit.start_game",
    "close_game": "maapetit.close_game",
    "shop_bulk_buy": "maapetit.shop_bulk_buy",
    "MaaPetit_ShopBulkBuy": "maapetit.shop_bulk_buy",
    "clear_linked_backpack": "maapetit.clear_linked_backpack",
    "MaaPetit_ClearLinkedBackpack": "maapetit.clear_linked_backpack",
}


def _format_trace_uuid(raw: str) -> str:
    s = re.sub(r"[^0-9a-fA-F]", "", str(raw or "")).lower()
    if len(s) == 32:
        return f"{s[0:8]}-{s[8:12]}-{s[12:16]}-{s[16:20]}-{s[20:32]}"
    return str(raw or "").strip()


def _extract_bundle_name(url: str) -> str:
    m = _BUNDLE_URL_RE.search(str(url or ""))
    return m.group(1) if m else ""


def infer_related_action(title: str) -> tuple[str, str]:
    raw = str(title or "")
    for token, act in _TASK_TO_ACTION.items():
        if token in raw:
            label, _ = action_meta(act)
            return act, label
    if "MaaFramework" in raw or "panic:" in raw.lower():
        return "runtime.core", "客户端 / 框架底层"
    return "", "通用 / 其他"


def _extract_exception_frames(event: dict[str, Any]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for entry in event.get("entries") or []:
        if not isinstance(entry, dict) or entry.get("type") != "exception":
            continue
        vals = (entry.get("data") or {}).get("values") or []
        for ex in vals[:4]:
            if not isinstance(ex, dict):
                continue
            frames = []
            st = ex.get("stacktrace") if isinstance(ex.get("stacktrace"), dict) else {}
            for fr in (st.get("frames") or [])[-16:]:
                if not isinstance(fr, dict):
                    continue
                frames.append({
                    "filename": sanitize_error_text(str(fr.get("filename") or fr.get("absPath") or ""), 120),
                    "function": sanitize_error_text(str(fr.get("function") or ""), 80),
                    "lineno": fr.get("lineNo") or fr.get("lineno"),
                    "context_line": sanitize_error_text(str(fr.get("contextLine") or ""), 160),
                })
            out.append({
                "type": sanitize_error_text(str(ex.get("type") or "Exception"), 80),
                "value": sanitize_error_text(str(ex.get("value") or ""), 300),
                "frames": frames,
            })
    return out


class GlitchTipService:
    def __init__(self, settings: Settings, http_client: httpx.AsyncClient | None = None) -> None:
        self.cfg = settings.glitchtip
        self._http_client = http_client

    @property
    def configured(self) -> bool:
        return bool(self.cfg.token.strip() and self.cfg.org.strip())

    async def _request_json(
        self,
        method: str,
        path: str,
        *,
        json_body: dict[str, Any] | None = None,
        timeout: float = 12.0,
    ) -> Any:
        url = f"http://{self.cfg.host}:{self.cfg.port}{path}"
        headers = {
            "Authorization": f"Bearer {self.cfg.token.strip()}",
            "Accept": "application/json",
            "User-Agent": "MaaPetit-Telemetry-Dashboard/3.0",
        }
        if self.cfg.host_header:
            headers["Host"] = self.cfg.host_header
        if self._http_client is not None:
            resp = await self._http_client.request(method, url, headers=headers, json=json_body, timeout=timeout)
            resp.raise_for_status()
            return resp.json() if resp.content else {}
        async with httpx.AsyncClient(timeout=timeout) as client:
            resp = await client.request(method, url, headers=headers, json=json_body)
            resp.raise_for_status()
            return resp.json() if resp.content else {}

    async def health(self) -> dict[str, Any]:
        if not self.configured:
            return {"configured": False, "ok": False, "reason": "not_configured"}
        try:
            await self._request_json("GET", f"/api/0/organizations/{quote(self.cfg.org)}/issues/?project={self.cfg.project_id}&limit=1", timeout=4.0)
            return {"configured": True, "ok": True}
        except Exception as exc:
            return {"configured": True, "ok": False, "reason": sanitize_error_text(str(exc), 80)}

    async def get_issues(self, status: str = "unresolved", limit: int = 40) -> dict[str, Any]:
        status = status if status in ("unresolved", "resolved", "ignored", "all") else "unresolved"
        limit = max(5, min(60, int(limit)))
        if not self.configured:
            return {
                "available": False,
                "reason": "glitchtip_not_configured",
                "updated_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
                "total_count": 0,
                "issues": [],
                "by_action": {},
            }

        query_parts = [("project", str(self.cfg.project_id)), ("limit", str(limit))]
        if status in ("unresolved", "resolved", "ignored"):
            query_parts.append(("query", f"is:{status}"))
        qs = urlencode(query_parts)
        path = f"/api/0/organizations/{quote(self.cfg.org)}/issues/?{qs}"
        try:
            raw_list = await self._request_json("GET", path)
            if not isinstance(raw_list, list):
                raw_list = []
        except Exception as exc:
            return {
                "available": False,
                "reason": sanitize_error_text(str(exc), 80),
                "updated_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
                "total_count": 0,
                "issues": [],
                "by_action": {},
            }

        issues: list[dict[str, Any]] = []
        by_action: dict[str, dict[str, Any]] = {}
        for item in raw_list:
            if not isinstance(item, dict):
                continue
            title_raw = str(item.get("title") or "")
            title = sanitize_error_text(title_raw)
            try:
                count_val = int(item.get("count") or 0)
            except (TypeError, ValueError):
                count_val = 0
            act, act_label = infer_related_action(title_raw)
            entry = {
                "id": str(item.get("id") or ""),
                "short_id": str(item.get("shortId") or ""),
                "title": title,
                "level": str(item.get("level") or "error"),
                "status": str(item.get("status") or status),
                "count": count_val,
                "first_seen": str(item.get("firstSeen") or ""),
                "last_seen": str(item.get("lastSeen") or ""),
                "action": act,
                "action_label": act_label,
            }
            issues.append(entry)
            if act:
                slot = by_action.setdefault(
                    act, {"issue_count": 0, "event_count": 0, "top_short_id": entry["short_id"]}
                )
                slot["issue_count"] += 1
                slot["event_count"] += count_val

        issues.sort(key=lambda x: (-x["count"], x["last_seen"]))
        return {
            "available": True,
            "status": status,
            "updated_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "total_count": len(issues),
            "total_issues": len(issues),
            "total_events": sum(i["count"] for i in issues),
            "issues": issues,
            "by_action": by_action,
        }

    def _issue_in_project(self, issue: dict[str, Any] | None) -> bool:
        """Reject issues that belong to another GlitchTip project (cross-project IDOR)."""
        if not isinstance(issue, dict):
            return False
        raw = issue.get("project")
        if isinstance(raw, dict):
            pid: Any = raw.get("id")
        else:
            pid = raw if raw is not None else issue.get("projectId")
        if pid in (None, ""):
            # Fail closed: an issue payload without any project field cannot be
            # proven to belong to the configured project, so refuse it.
            return False
        try:
            return int(pid) == int(self.cfg.project_id)
        except (TypeError, ValueError):
            return False

    async def get_issue_detail(self, issue_id: str, *, tier_rank: int = 2) -> tuple[int, dict[str, Any]]:
        if not self.configured:
            return 503, {"available": False, "error": "glitchtip_not_configured"}
        if not _valid_issue_id(issue_id):
            return 400, {"ok": False, "error": "invalid_issue_id"}
        iid = int(str(issue_id).strip())

        try:
            issue = await self._request_json("GET", f"/api/0/issues/{iid}/")
        except Exception as exc:
            return 502, {"ok": False, "error": sanitize_error_text(str(exc), 100)}
        if not self._issue_in_project(issue):
            return 404, {"ok": False, "error": "issue_not_found"}

        try:
            latest = await self._request_json("GET", f"/api/0/issues/{iid}/events/latest/")
        except Exception as exc:
            return 502, {"ok": False, "error": sanitize_error_text(str(exc), 100)}
        if not isinstance(latest, dict):
            latest = {}

        recent_events: list[dict[str, Any]] = []
        try:
            raw_evs = await self._request_json("GET", f"/api/0/issues/{iid}/events/?limit=10")
            if isinstance(raw_evs, list):
                for ev in raw_evs:
                    if not isinstance(ev, dict):
                        continue
                    tmap = {
                        str(t.get("key")): sanitize_error_text(str(t.get("value") or ""), 120)
                        for t in (ev.get("tags") or [])
                        if isinstance(t, dict)
                        and str(t.get("key") or "") not in ("user.id", "server_name")
                    }
                    recent_events.append({
                        "event_id": str(ev.get("eventID") or ev.get("id") or "")[:16],
                        "date_created": str(ev.get("dateCreated") or ""),
                        "app_version": tmap.get("app.version") or tmap.get("release") or "",
                        "task_name": tmap.get("task.name") or "",
                        "failure_node": tmap.get("failure.node") or "",
                        "failure_stage": tmap.get("failure.stage") or "",
                        "os": tmap.get("os.name") or "",
                    })
        except Exception:
            pass

        comments: list[dict[str, Any]] = []
        try:
            raw_c = await self._request_json("GET", f"/api/0/issues/{iid}/comments/")
            if isinstance(raw_c, list):
                for cm in raw_c[:15]:
                    if not isinstance(cm, dict):
                        continue
                    txt = str((cm.get("data") or {}).get("text") or "")
                    comments.append({
                        "id": str(cm.get("id") or ""),
                        "date_created": str(cm.get("dateCreated") or ""),
                        "text": sanitize_multiline_text(txt, 1000),
                    })
        except Exception:
            pass

        tags_clean: dict[str, str] = {}
        for t in latest.get("tags") or []:
            if not isinstance(t, dict):
                continue
            k = str(t.get("key") or "")
            if not k or k in ("user.id", "server_name"):
                continue
            tags_clean[k] = sanitize_error_text(str(t.get("value") or ""), 120)

        contexts = latest.get("contexts") if isinstance(latest.get("contexts"), dict) else {}
        hw_raw = contexts.get("hardware") if isinstance(contexts.get("hardware"), dict) else {}
        hardware = {
            k: sanitize_error_text(str(v), 80)
            for k, v in hw_raw.items()
            if k in ("os", "cpu", "gpu", "cpu_cores", "memory_total_mb")
        }
        trace_raw = (contexts.get("trace") or {}).get("trace_id") if isinstance(contexts.get("trace"), dict) else ""
        trace_uuid = _format_trace_uuid(str(trace_raw or ""))

        ctx_extra = latest.get("context") if isinstance(latest.get("context"), dict) else {}
        options: dict[str, str] = {}
        diag_meta: dict[str, Any] = {}
        for k, v in ctx_extra.items():
            if k.startswith("option."):
                options[k[len("option."):]] = sanitize_error_text(str(v), 80)
            elif k in (
                "failure.node",
                "failure.stage",
                "failure.duration_ms",
                "task.duration_ms",
                "logs.count",
                "logs.status",
                "attachment.image_count",
                "attachment.bundle_bytes",
            ):
                if isinstance(v, str):
                    diag_meta[k] = sanitize_error_text(v, 120)
                elif isinstance(v, bool) or isinstance(v, int):
                    diag_meta[k] = v
                elif isinstance(v, float) and v == v and abs(v) != float("inf"):
                    diag_meta[k] = v
                else:
                    diag_meta[k] = sanitize_error_text(str(v), 120)

        bundle_name = _extract_bundle_name(str(ctx_extra.get("attachment.url") or "")) if tier_rank >= 3 else ""
        act, act_label = infer_related_action(str(issue.get("title") or ""))

        return 200, {
            "ok": True,
            "issue": {
                "id": str(issue.get("id") or iid),
                "short_id": str(issue.get("shortId") or ""),
                "title": sanitize_error_text(str(issue.get("title") or ""), 240),
                "level": str(issue.get("level") or "error"),
                "status": str(issue.get("status") or ""),
                "count": int(issue.get("count") or 0),
                "first_seen": str(issue.get("firstSeen") or ""),
                "last_seen": str(issue.get("lastSeen") or ""),
                "action": act,
                "action_label": act_label,
                "first_release": str((issue.get("firstRelease") or {}).get("shortVersion") or ""),
                "last_release": str((issue.get("lastRelease") or {}).get("shortVersion") or ""),
            },
            "latest_event": {
                "date_created": str(latest.get("dateCreated") or ""),
                "message": sanitize_error_text(str(latest.get("message") or ""), 300),
                "trace_id": trace_uuid,
                "tags": tags_clean,
                "hardware": hardware,
                "diag_meta": diag_meta,
                "options": options,
                "exceptions": _extract_exception_frames(latest),
                "bundle_name": bundle_name,
            },
            "recent_events": recent_events,
            "comments": comments,
        }

    async def search_logs(
        self,
        *,
        query: str = "",
        level: str = "",
        trace_id: str = "",
        hours: int = 24,
        limit: int = 35,
    ) -> tuple[int, dict[str, Any]]:
        if not self.configured:
            return 200, {"available": False, "reason": "glitchtip_not_configured", "logs": []}
        limit = max(1, min(80, int(limit)))
        hours = max(1, min(168, int(hours)))
        start_iso = (datetime.now(timezone.utc) - timedelta(hours=hours)).strftime("%Y-%m-%dT%H:%M:%SZ")

        params: list[tuple[str, str]] = [
            ("project", str(self.cfg.project_id)),
            ("limit", str(limit)),
            ("start", start_iso),
        ]
        if query.strip():
            params.append(("query", query.strip()[:120]))
        if trace_id.strip():
            params.append(("traceId", _format_trace_uuid(trace_id.strip())))
        if level.strip().lower() in ("fatal", "error", "warn", "warning", "info", "debug"):
            params.append(("level", level.strip().lower()))

        qs = urlencode(params)
        try:
            raw_list = await self._request_json(
                "GET",
                f"/api/0/organizations/{quote(self.cfg.org)}/logs/?{qs}",
                timeout=14.0,
            )
            if not isinstance(raw_list, list):
                raw_list = []
        except Exception as exc:
            return 200, {"available": False, "reason": sanitize_error_text(str(exc), 90), "logs": []}

        logs_out: list[dict[str, Any]] = []
        for row in raw_list:
            if not isinstance(row, dict):
                continue
            d = row.get("data") if isinstance(row.get("data"), dict) else {}
            logs_out.append({
                "id": str(row.get("id") or ""),
                "timestamp": str(row.get("timestamp") or ""),
                "level": str(row.get("level") or "info"),
                "trace_id": str(row.get("traceID") or ""),
                "task_name": sanitize_error_text(str(d.get("task.name") or ""), 120),
                "failure_node": sanitize_error_text(str(d.get("failure.node") or ""), 120),
                "source": sanitize_error_text(str(d.get("diagnostic.source") or ""), 120),
                "reason": sanitize_error_text(str(d.get("diagnostic.reason") or ""), 120),
                "release": sanitize_error_text(str(d.get("sentry.release") or ""), 120),
                "chunk_index": d.get("log.chunk_index"),
                "chunk_count": d.get("log.chunk_count"),
                "body": sanitize_multiline_text(str(row.get("body") or ""), max_len=14000),
            })
        return 200, {"available": True, "count": len(logs_out), "hours": hours, "logs": logs_out}

    async def _load_project_issue(self, issue_id: str) -> tuple[int, dict[str, Any] | None]:
        """Fetch an issue and confirm it belongs to the configured project."""
        try:
            issue = await self._request_json("GET", f"/api/0/issues/{int(issue_id)}/")
        except Exception:
            return 502, None
        if not self._issue_in_project(issue):
            return 404, None
        return 200, issue if isinstance(issue, dict) else {}

    async def update_issue_status(self, issue_id: str, status: str) -> tuple[int, dict[str, Any]]:
        if not self.configured:
            return 503, {"ok": False, "error": "glitchtip_not_configured"}
        if not _valid_issue_id(issue_id):
            return 400, {"ok": False, "error": "invalid_issue_id"}
        issue_id = str(issue_id).strip()
        st = str(status or "").strip().lower()
        if st not in ("resolved", "unresolved", "ignored"):
            return 400, {"ok": False, "error": "invalid_status"}
        code, issue = await self._load_project_issue(issue_id)
        if issue is None:
            return code, {"ok": False, "error": "issue_not_found" if code == 404 else "issue_lookup_failed"}
        try:
            res = await self._request_json("PUT", f"/api/0/issues/{int(issue_id)}/", json_body={"status": st})
        except Exception as exc:
            return 502, {"ok": False, "error": sanitize_error_text(str(exc), 90)}
        if not isinstance(res, dict):
            res = {}
        return 200, {"ok": True, "id": str(res.get("id") or issue_id), "status": str(res.get("status") or st)}

    async def add_issue_note(self, issue_id: str, text: str, *, actor: str = "") -> tuple[int, dict[str, Any]]:
        if not self.configured:
            return 503, {"ok": False, "error": "glitchtip_not_configured"}
        if not _valid_issue_id(issue_id):
            return 400, {"ok": False, "error": "invalid_issue_id"}
        issue_id = str(issue_id).strip()
        clean = str(text or "").strip()[:1000]
        if not clean:
            return 400, {"ok": False, "error": "empty_note"}
        actor_login = str(actor or "").strip().lstrip("@").lower()
        if actor_login:
            clean = f"[@{actor_login}] {clean}"[:1100]
        code, issue = await self._load_project_issue(issue_id)
        if issue is None:
            return code, {"ok": False, "error": "issue_not_found" if code == 404 else "issue_lookup_failed"}
        try:
            res = await self._request_json(
                "POST",
                f"/api/0/issues/{int(issue_id)}/comments/",
                json_body={"data": {"text": clean}},
            )
        except Exception as exc:
            return 502, {"ok": False, "error": sanitize_error_text(str(exc), 90)}
        # Normalize instead of echoing the raw upstream comment object.
        raw_comment = res if isinstance(res, dict) else {}
        raw_data = raw_comment.get("data") if isinstance(raw_comment.get("data"), dict) else {}
        comment_text = sanitize_multiline_text(
            str(raw_data.get("text") or raw_comment.get("text") or clean), 1000
        )
        return 200, {
            "ok": True,
            "comment": {
                "id": str(raw_comment.get("id") or "")[:64],
                "date_created": str(raw_comment.get("dateCreated") or ""),
                "text": comment_text,
            },
        }
