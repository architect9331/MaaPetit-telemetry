"""Async GitHub OAuth 2.0, repo candidate sync, and official release registry."""

from __future__ import annotations

from datetime import datetime, timezone
import json
import secrets
import time
from typing import Any
from urllib.parse import urlencode, urlsplit, urlunsplit

import httpx
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import Settings
from app.core.rbac import REPO_ROLE_RANK, normalize_repo_role
from app.core.security import PURPOSE_OAUTH_STATE, sign_token, verify_token
from app.db.base import utcnow
from app.db.models import GitHubCandidate, OfficialRelease

GITHUB_WEB_FALLBACK_IPS: tuple[str, ...] = (
    "140.82.112.4",
    "140.82.113.4",
    "140.82.114.4",
    "140.82.116.4",
    "140.82.121.4",
    "20.27.177.113",
)
GITHUB_API_FALLBACK_IPS: tuple[str, ...] = (
    "140.82.112.6",
    "140.82.113.6",
    "140.82.114.6",
    "140.82.116.6",
    "140.82.121.6",
)

SEED_OFFICIAL_RELEASES: tuple[str, ...] = (
    "0.2.6-beta.5",
    "0.2.6-beta.4",
    "0.2.6-beta.3",
    "0.2.6-beta.2",
    "0.2.6-beta.1",
    "0.2.5",
    "0.2.5-beta.1",
    "0.2.4",
    "0.2.3",
    "0.2.2",
    "0.2.1",
    "0.2.0",
    "0.1.19-beta.1",
    "0.1.18",
    "0.1.17",
    "0.1.17-beta.1",
    "0.1.16",
    "0.1.15",
    "0.1.14",
    "0.1.13",
    "0.1.12",
    "0.1.11",
    "0.1.10",
    "0.1.9",
    "0.1.8",
    "0.1.7",
    "0.1.6",
    "0.1.5",
    "0.1.4",
    "0.1.3",
    "0.1.2",
    "0.1.1",
    "0.1.0",
)

STATE_TTL_SECONDS = 600
# Ceiling for one full candidate sweep (primary + every fallback IP). Individual
# attempts still use their own `timeout`, but the sweep as a whole may not exceed
# this budget, so 6 fallback IPs cannot turn one request into a 70s stall.
TOTAL_FAILOVER_BUDGET_SECONDS = 20.0


def normalize_version(version: str) -> str:
    return str(version or "").strip().lstrip("vV")


class GitHubService:
    """Async GitHub integration with relay & multi-IP resilience."""

    def __init__(self, settings: Settings, http_client: httpx.AsyncClient | None = None) -> None:
        self.settings = settings
        self._http_client = http_client

    @property
    def oauth_configured(self) -> bool:
        return bool(self.settings.github_client_id.strip() and self.settings.github_client_secret.strip())

    @property
    def callback_url(self) -> str:
        return f"{self.settings.normalized_origin}/auth/github/callback"

    def build_oauth_start(self) -> tuple[str, str]:
        nonce = secrets.token_hex(16)
        state_tok = sign_token(
            self.settings.session_secret,
            {"nonce": nonce, "exp": int(time.time()) + STATE_TTL_SECONDS},
            purpose=PURPOSE_OAUTH_STATE,
        )
        qs = urlencode({
            "client_id": self.settings.github_client_id.strip(),
            "redirect_uri": self.callback_url,
            "scope": "read:user",
            "state": state_tok,
        })
        return f"https://github.com/login/oauth/authorize?{qs}", state_tok

    def verify_oauth_state(self, cookie_state: str, state_param: str) -> bool:
        if not state_param or not cookie_state:
            return False
        import hmac

        if not hmac.compare_digest(cookie_state, state_param):
            return False
        return verify_token(
            self.settings.session_secret, state_param, purpose=PURPOSE_OAUTH_STATE
        ) is not None

    def _fallback_candidates(self, url: str) -> list[tuple[str, bool]]:
        parts = urlsplit(url)
        host = (parts.hostname or "").lower()
        if host == "api.github.com":
            fallback_ips = GITHUB_API_FALLBACK_IPS
        elif host == "github.com":
            fallback_ips = GITHUB_WEB_FALLBACK_IPS
        else:
            fallback_ips = ()
        if not fallback_ips:
            return [(url, False)]
        candidates = [(url, False)]
        for ip in fallback_ips:
            netloc = f"{ip}:{parts.port}" if parts.port else ip
            candidates.append(
                (urlunsplit((parts.scheme, netloc, parts.path, parts.query, parts.fragment)), True)
            )
        return candidates

    async def _request_json(
        self,
        url: str,
        *,
        method: str = "GET",
        headers: dict[str, str] | None = None,
        data: dict[str, str] | None = None,
        timeout: float = 8.0,
    ) -> Any:
        req_headers = {
            "Accept": "application/json",
            "User-Agent": "MaaPetit-Telemetry-Dashboard/3.0",
        }
        if headers:
            req_headers.update(headers)

        relay_url = self.settings.github_relay_url.strip().rstrip("/")
        relay_tok = self.settings.github_relay_token.strip()
        target_url = url
        if relay_url and relay_tok:
            if url.startswith("https://api.github.com/"):
                target_url = f"{relay_url}/api/{url[len('https://api.github.com/'):]}"
            elif url.startswith("https://github.com/"):
                target_url = f"{relay_url}/{url[len('https://github.com/'):]}"
            req_headers["X-Relay-Token"] = relay_tok

        candidates = self._fallback_candidates(target_url)
        original_host = (urlsplit(target_url).hostname or "").lower()
        last_exc: Exception | None = None
        # Bound the whole failover sweep so a pathological gateway outage cannot
        # multiply a single request into len(candidates) * timeout seconds.
        deadline = time.monotonic() + max(float(timeout), TOTAL_FAILOVER_BUDGET_SECONDS)
        for candidate_url, is_fallback in candidates:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            attempt_timeout = min(float(timeout), remaining)
            attempt_headers = dict(req_headers)
            extensions: dict[str, Any] | None = None
            if is_fallback:
                attempt_headers["Host"] = original_host
                extensions = {"sni_hostname": original_host}
            try:
                if self._http_client is not None:
                    resp = await self._http_client.request(
                        method,
                        candidate_url,
                        headers=attempt_headers,
                        data=data,
                        timeout=attempt_timeout,
                        extensions=extensions,
                    )
                else:
                    async with httpx.AsyncClient(timeout=attempt_timeout) as client:
                        resp = await client.request(
                            method,
                            candidate_url,
                            headers=attempt_headers,
                            data=data,
                            extensions=extensions,
                        )
            except httpx.TransportError as exc:
                last_exc = exc
                continue
            # A gateway 5xx on ANY candidate (primary or fallback IP) is a transport
            # level failure: keep sweeping the remaining candidates before giving up.
            if resp.status_code in (502, 503, 504) and len(candidates) > 1:
                last_exc = httpx.HTTPStatusError(
                    f"github_gateway_error:{resp.status_code}",
                    request=resp.request,
                    response=resp,
                )
                continue
            resp.raise_for_status()
            return resp.json()
        if last_exc is not None:
            raise last_exc
        raise RuntimeError("github_request_failed")

    async def _gh_api_get(self, path: str, token: str = "") -> Any:
        use_tok = token or self.settings.github_api_token.strip()
        headers: dict[str, str] = {"Accept": "application/vnd.github+json"}
        if use_tok:
            headers["Authorization"] = f"Bearer {use_tok}"
        return await self._request_json(f"https://api.github.com{path}", headers=headers)

    async def exchange_code_for_user_with_token(self, code: str) -> tuple[dict[str, Any], str]:
        tok_data = await self._request_json(
            "https://github.com/login/oauth/access_token",
            method="POST",
            headers={"Accept": "application/json"},
            data={
                "client_id": self.settings.github_client_id.strip(),
                "client_secret": self.settings.github_client_secret.strip(),
                "code": code,
                "redirect_uri": self.callback_url,
            },
            timeout=10.0,
        )
        if not isinstance(tok_data, dict):
            raise RuntimeError("invalid_oauth_response")
        access_token = str(tok_data.get("access_token") or "").strip()
        if not access_token:
            err = tok_data.get("error_description") or tok_data.get("error") or "oauth_exchange_failed"
            raise RuntimeError(str(err))
        profile = await self._gh_api_get("/user", token=access_token)
        login = str((profile or {}).get("login") or "").strip()
        if not login:
            raise RuntimeError("empty_github_login")
        return {
            "github_id": profile.get("id"),
            "login": login,
            "name": str(profile.get("name") or login),
            "avatar_url": str(profile.get("avatar_url") or ""),
            "profile_url": str(profile.get("html_url") or f"https://github.com/{login}"),
            "email": str(profile.get("email") or ""),
        }, access_token

    async def exchange_code_for_user(self, code: str) -> dict[str, Any]:
        profile, _ = await self.exchange_code_for_user_with_token(code)
        return profile

    async def lookup_collaborator_role(self, login: str) -> str | None:
        """Query the exact collaborator role for `login` when `github_api_token` is configured.

        Returns the canonical role, `""` when GitHub authoritatively says the user
        is *not* a collaborator (404), and `None` when the answer could not be
        determined at all (no API token, transport/gateway error, odd payload).
        Callers must not read an unknown answer as a revocation -- but a known one
        is the newest truth and has to be applied even when it is lower than what
        is stored (a demoted collaborator must lose their old role).
        """
        norm = str(login or "").strip().lower()
        if not norm or not self.settings.github_api_token.strip():
            return None
        try:
            data = await self._gh_api_get(f"/repos/{self.settings.repo}/collaborators/{norm}/permission")
        except httpx.HTTPStatusError as exc:
            response = getattr(exc, "response", None)
            if response is not None and response.status_code == 404:
                return ""
            return None
        except Exception:
            return None
        if not isinstance(data, dict):
            return None
        return normalize_repo_role(str(data.get("role_name") or data.get("permission") or ""))

    async def seed_official_releases(self, db: AsyncSession) -> int:
        existing = {
            row[0]
            for row in (await db.execute(select(OfficialRelease.version))).all()
        }
        added = 0
        now = utcnow()
        for raw in SEED_OFFICIAL_RELEASES:
            norm = normalize_version(raw).lower()
            if norm and norm not in existing:
                db.add(
                    OfficialRelease(
                        version=norm,
                        tag_name=f"v{norm}",
                        is_prerelease="-" in norm,
                        source="seed",
                        synced_at=now,
                    )
                )
                added += 1
        if added:
            await db.commit()
        return added

    async def sync_official_releases(self, db: AsyncSession, *, force: bool = False) -> dict[str, Any]:
        await self.seed_official_releases(db)
        if not self.settings.enable_network_sync and not force:
            total = len((await db.execute(select(OfficialRelease.version))).all())
            return {"ok": True, "added": 0, "total": total, "network": False}

        added = 0
        updated = 0
        err = ""
        now = utcnow()
        try:
            for page in range(1, 4):
                items = await self._gh_api_get(f"/repos/{self.settings.repo}/releases?per_page=100&page={page}")
                if not isinstance(items, list) or not items:
                    break
                for rel in items:
                    if not isinstance(rel, dict) or rel.get("draft"):
                        continue
                    tag_raw = str(rel.get("tag_name") or "")
                    norm = normalize_version(tag_raw).lower()
                    if not norm:
                        continue
                    pub_dt: datetime | None = None
                    pub_raw = str(rel.get("published_at") or "").strip()
                    if pub_raw:
                        try:
                            pub_dt = datetime.fromisoformat(pub_raw.replace("Z", "+00:00"))
                        except ValueError:
                            pub_dt = None
                    row = await db.get(OfficialRelease, norm)
                    if row is None:
                        db.add(
                            OfficialRelease(
                                version=norm,
                                tag_name=tag_raw,
                                published_at=pub_dt,
                                is_prerelease=bool(rel.get("prerelease")) or ("-" in norm),
                                source="github",
                                synced_at=now,
                            )
                        )
                        added += 1
                    else:
                        row.tag_name = tag_raw or row.tag_name
                        row.published_at = pub_dt or row.published_at
                        row.is_prerelease = bool(rel.get("prerelease")) or ("-" in norm)
                        row.source = "github"
                        row.synced_at = now
                        updated += 1
                if len(items) < 100:
                    break
            await db.commit()
        except Exception as exc:
            err = f"{type(exc).__name__}: {str(exc)[:120]}"

        total = len((await db.execute(select(OfficialRelease.version))).all())
        return {"ok": err == "", "added": added, "updated": updated, "total": total, "error": err}

    async def sync_repo_candidates(self, db: AsyncSession, *, user_token: str = "") -> dict[str, Any]:
        """Fetch repo contributors, collaborators, and merged-PR authors into `github_candidates`."""
        merged: dict[str, dict[str, Any]] = {}
        errors: list[str] = []
        public_tok = "" if self.settings.github_api_token.strip() else user_token.strip()
        # Only a *complete* fetch may overwrite existing rows. A partial fetch (any
        # endpoint failed) must not wipe roles/collaborator flags we know are real.
        sources_complete = True

        def _ensure(login: str, github_id: int | None = None, avatar_url: str = "") -> dict[str, Any]:
            slot = merged.setdefault(
                login,
                {
                    "github_id": github_id,
                    "avatar_url": avatar_url,
                    "is_contributor": False,
                    "is_collaborator": False,
                    "repo_role": "",
                    "is_pr_author": False,
                    "contributions": 0,
                },
            )
            if github_id and not slot["github_id"]:
                slot["github_id"] = github_id
            if avatar_url and not slot["avatar_url"]:
                slot["avatar_url"] = avatar_url
            return slot

        contributors_truncated = False
        try:
            max_contrib_pages = 3
            for page in range(1, max_contrib_pages + 1):
                contribs = await self._gh_api_get(
                    f"/repos/{self.settings.repo}/contributors?per_page=100&page={page}",
                    token=public_tok,
                )
                if not isinstance(contribs, list) or not contribs:
                    break
                for u in contribs:
                    login = str((u or {}).get("login") or "").strip().lower()
                    if not login or login.endswith("[bot]"):
                        continue
                    slot = _ensure(login, u.get("id"), str(u.get("avatar_url") or ""))
                    slot["is_contributor"] = True
                    slot["contributions"] = max(slot["contributions"], int(u.get("contributions") or 0))
                if len(contribs) < 100:
                    break
                if page == max_contrib_pages:
                    contributors_truncated = True
        except Exception as exc:
            sources_complete = False
            errors.append(f"contributors:{type(exc).__name__}")
        if contributors_truncated:
            sources_complete = False
            errors.append("contributors:page_cap")

        pulls_truncated = False
        try:
            max_pr_pages = 20
            for page in range(1, max_pr_pages + 1):
                prs = await self._gh_api_get(
                    f"/repos/{self.settings.repo}/pulls?state=all&per_page=100&page={page}",
                    token=public_tok,
                )
                if not isinstance(prs, list) or not prs:
                    break
                for pr in prs:
                    if not isinstance(pr, dict):
                        continue
                    user = pr.get("user") or {}
                    login = str(user.get("login") or "").strip().lower()
                    if not login or login.endswith("[bot]"):
                        continue
                    # `state=all` also returns closed and rejected PRs. Only a *merged*
                    # PR makes its author an eligible contributor -- an unmerged or
                    # abandoned PR must never be auto-granted L1 access. The author is
                    # still recorded so the Owner can see who opened PRs.
                    slot = _ensure(login, user.get("id"), str(user.get("avatar_url") or ""))
                    if pr.get("merged_at"):
                        slot["is_pr_author"] = True
                if len(prs) < 100:
                    break
                if page == max_pr_pages:
                    pulls_truncated = True
        except Exception as exc:
            sources_complete = False
            errors.append(f"pulls:{type(exc).__name__}")
        if pulls_truncated:
            # We saw a full page at the cap: there may be more PRs whose authors
            # would be wiped by an authoritative clear below.
            sources_complete = False
            errors.append("pulls:page_cap")

        has_api_token = bool(self.settings.github_api_token.strip())
        if not has_api_token:
            # Without an API token the collaborators endpoint is unreachable, so the
            # sweep never sees collaborator flags. That makes the result *partial*:
            # an authoritative overwrite here would wipe `is_collaborator` /
            # `repo_role` for every member and silently demote them.
            sources_complete = False
        if has_api_token:
            collaborators_truncated = False
            try:
                max_collab_pages = 2
                for page in range(1, max_collab_pages + 1):
                    collabs = await self._gh_api_get(
                        f"/repos/{self.settings.repo}/collaborators?per_page=100&page={page}",
                    )
                    if not isinstance(collabs, list) or not collabs:
                        break
                    for u in collabs:
                        login = str((u or {}).get("login") or "").strip().lower()
                        if not login or login.endswith("[bot]"):
                            continue
                        slot = _ensure(login, u.get("id"), str(u.get("avatar_url") or ""))
                        slot["is_collaborator"] = True
                        perms = u.get("permissions") if isinstance(u.get("permissions"), dict) else None
                        role = normalize_repo_role(str(u.get("role_name") or ""), perms)
                        if REPO_ROLE_RANK.get(role, 0) > REPO_ROLE_RANK.get(slot["repo_role"], 0):
                            slot["repo_role"] = role
                    if len(collabs) < 100:
                        break
                    if page == max_collab_pages:
                        collaborators_truncated = True
            except Exception as exc:
                sources_complete = False
                errors.append(f"collaborators:{type(exc).__name__}")
            if collaborators_truncated:
                sources_complete = False
                errors.append("collaborators:page_cap")

        now = utcnow()
        for login, info in merged.items():
            row = await db.get(GitHubCandidate, login)
            if row is None:
                db.add(
                    GitHubCandidate(
                        login=login,
                        github_id=info["github_id"],
                        avatar_url=info["avatar_url"],
                        is_contributor=info["is_contributor"],
                        is_collaborator=info["is_collaborator"],
                        repo_role=info["repo_role"],
                        is_pr_author=info["is_pr_author"],
                        contributions=info["contributions"],
                        synced_at=now,
                    )
                )
            else:
                incoming_gh_id = info["github_id"]
                recycled_login = bool(
                    row.github_id is not None
                    and incoming_gh_id is not None
                    and int(row.github_id) != int(incoming_gh_id)
                )
                row.github_id = incoming_gh_id or row.github_id
                row.avatar_url = info["avatar_url"] or row.avatar_url
                if recycled_login or sources_complete:
                    # Authoritative overwrite: a removed collaborator / demoted role /
                    # reverted contribution count must actually be revoked here. A
                    # recycled username (same login, different github_id) is a
                    # different account entirely: old flags must never carry over,
                    # even when this sync was partial.
                    row.is_contributor = info["is_contributor"]
                    row.is_collaborator = info["is_collaborator"]
                    row.repo_role = info["repo_role"]
                    row.is_pr_author = info["is_pr_author"]
                    row.contributions = info["contributions"]
                else:
                    row.is_contributor = row.is_contributor or info["is_contributor"]
                    row.is_collaborator = row.is_collaborator or info["is_collaborator"]
                    if info["repo_role"] and REPO_ROLE_RANK.get(info["repo_role"], 0) >= REPO_ROLE_RANK.get(row.repo_role, 0):
                        row.repo_role = info["repo_role"]
                    row.is_pr_author = row.is_pr_author or info["is_pr_author"]
                    row.contributions = max(row.contributions, info["contributions"])
                row.synced_at = now

        stale_cleared = 0
        if sources_complete:
            # Anyone who dropped out of every source entirely must lose their stale
            # collaborator/role flags instead of keeping them forever.
            all_rows = (await db.execute(select(GitHubCandidate))).scalars().all()
            for row in all_rows:
                if row.login in merged:
                    continue
                if not (row.is_collaborator or row.repo_role or row.is_contributor or row.is_pr_author):
                    continue
                row.is_collaborator = False
                row.repo_role = ""
                row.is_contributor = False
                row.is_pr_author = False
                row.contributions = 0
                row.synced_at = now
                stale_cleared += 1
        await db.commit()
        return {
            "ok": len(errors) == 0,
            "synced": len(merged),
            "errors": errors,
            "authoritative": sources_complete,
            "stale_cleared": stale_cleared,
        }
