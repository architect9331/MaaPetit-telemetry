"""GitHub OAuth 2.0 authentication and `/api/me` endpoints."""

from __future__ import annotations

import logging
from typing import Any
from urllib.parse import quote

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from fastapi.responses import JSONResponse, RedirectResponse
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import Settings, get_settings
from app.db.session import get_db
from app.services.auth_service import (
    GitHubIdentityConflictError,
    SESSION_COOKIE,
    SESSION_TTL_SECONDS,
    STATE_COOKIE,
    auto_grant_repo_developer_if_eligible,
    get_optional_user,
    issue_session_token,
    record_audit,
    resolve_user_access,
    upsert_github_user,
)
from app.services.github_service import STATE_TTL_SECONDS, GitHubService

router = APIRouter(tags=["auth"])
logger = logging.getLogger(__name__)


def _get_github_service(request: Request, settings: Settings = Depends(get_settings)) -> GitHubService:
    client = getattr(request.app.state, "http_client", None)
    return GitHubService(settings, http_client=client)


@router.get("/auth/github/login")
@router.get("/auth/login")
async def auth_github_login(
    gh: GitHubService = Depends(_get_github_service),
) -> RedirectResponse:
    if not gh.oauth_configured:
        raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail="github_oauth_not_configured")
    auth_url, state_tok = gh.build_oauth_start()
    resp = RedirectResponse(url=auth_url, status_code=302)
    secure = gh.settings.normalized_origin.startswith("https://")
    resp.set_cookie(
        key=STATE_COOKIE,
        value=state_tok,
        max_age=STATE_TTL_SECONDS,
        path="/",
        httponly=True,
        samesite="lax",
        secure=secure,
    )
    return resp


@router.get("/auth/github/callback")
async def auth_github_callback(
    request: Request,
    code: str = "",
    state: str = "",
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
    gh: GitHubService = Depends(_get_github_service),
) -> Response:
    if not gh.oauth_configured:
        raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail="github_oauth_not_configured")
    cookie_state = request.cookies.get(STATE_COOKIE, "")
    if not code or not gh.verify_oauth_state(cookie_state, state):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="invalid_oauth_state")

    try:
        profile, gh_access_token = await gh.exchange_code_for_user_with_token(code)
    except Exception as exc:
        logger.warning("github_oauth_exchange_failed: %s", type(exc).__name__)
        err_resp = JSONResponse(
            status_code=status.HTTP_502_BAD_GATEWAY,
            content={"detail": "github_oauth_failed"},
        )
        err_resp.delete_cookie(STATE_COOKIE, path="/")
        return err_resp

    login = str(profile["login"]).lower()
    profile_gh_id = profile.get("github_id")
    try:
        await upsert_github_user(db, profile)
    except GitHubIdentityConflictError as exc:
        logger.warning("github_identity_conflict: %s", exc.detail)
        accept = request.headers.get("accept", "")
        if "application/json" in accept and "text/html" not in accept:
            err_resp: Response = JSONResponse(
                status_code=status.HTTP_403_FORBIDDEN,
                content={"ok": False, "error": "github_identity_conflict", "login": login},
            )
        else:
            err_resp = RedirectResponse(
                url=f"/login?error=github_identity_conflict&login={quote(login)}",
                status_code=302,
            )
        err_resp.delete_cookie(STATE_COOKIE, path="/")
        return err_resp
    ok, reason_or_tier = await resolve_user_access(db, settings, login, github_id=profile_gh_id)
    if not ok and reason_or_tier == "not_in_allowlist":
        ok, reason_or_tier = await auto_grant_repo_developer_if_eligible(
            db,
            settings,
            gh,
            login,
            user_token=gh_access_token,
        )
    secure = settings.normalized_origin.startswith("https://")

    if not ok:
        await record_audit(
            db,
            actor=login,
            actor_tier="",
            category="rbac",
            action="login_denied",
            target=login,
            detail={"reason": reason_or_tier},
            commit=True,
        )
        accept = request.headers.get("accept", "")
        if "application/json" in accept and "text/html" not in accept:
            return JSONResponse(
                status_code=status.HTTP_403_FORBIDDEN,
                content={"ok": False, "error": reason_or_tier, "login": login},
            )
        err_resp = RedirectResponse(
            url=f"/login?error={quote(reason_or_tier)}&login={quote(login)}",
            status_code=302,
        )
        err_resp.delete_cookie(STATE_COOKIE, path="/")
        return err_resp

    session_tok = issue_session_token(settings, profile, reason_or_tier)
    await record_audit(
        db,
        actor=login,
        actor_tier=reason_or_tier,
        category="rbac",
        action="login_success",
        target=login,
        detail={"tier": reason_or_tier},
        commit=True,
    )
    resp = RedirectResponse(url="/", status_code=302)
    resp.delete_cookie(STATE_COOKIE, path="/")
    resp.set_cookie(
        key=SESSION_COOKIE,
        value=session_tok,
        max_age=SESSION_TTL_SECONDS,
        path="/",
        httponly=True,
        samesite="lax",
        secure=secure,
    )
    return resp


@router.post("/auth/logout")
async def auth_logout(settings: Settings = Depends(get_settings)) -> JSONResponse:
    """POST-only: a GET endpoint could be triggered cross-site to force-logout a user."""
    secure = settings.normalized_origin.startswith("https://")
    resp = JSONResponse({"ok": True})
    resp.delete_cookie(SESSION_COOKIE, path="/", secure=secure, samesite="lax")
    resp.delete_cookie(STATE_COOKIE, path="/", secure=secure, samesite="lax")
    return resp


@router.get("/api/me")
async def api_me(
    user: dict[str, Any] | None = Depends(get_optional_user),
    settings: Settings = Depends(get_settings),
) -> dict[str, Any]:
    if user is None:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="unauthorized")
    return {
        "authenticated": True,
        "public_origin": settings.normalized_origin,
        **user,
    }
