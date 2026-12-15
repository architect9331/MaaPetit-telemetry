"""FastAPI application factory and entrypoint for MaaPetit Telemetry v3."""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager, suppress
import logging
import os
from pathlib import Path
import re
from typing import Any

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
import httpx
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from app.api import admin, auth, curation, datasets, diagnostics, mcp_routes, telemetry
from app.core.config import Settings, get_settings
from app.core.security import CSRF_HEADER, csrf_rejection_reason, safe_resolve_under
from app.db.base import Base
from app.db.session import create_engine_and_sessionmaker
from app.services.github_service import GitHubService

logger = logging.getLogger(__name__)

# Hardening headers applied to every response (endpoint-specific values win).
SECURITY_HEADERS: dict[str, str] = {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": "frame-ancestors 'none'",
    "Referrer-Policy": "same-origin",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
}

# Endpoints that build archives / run heavy aggregations and must not run unbounded.
_HEAVY_PATH_RE = re.compile(
    r"^/api/(?:"
    r"diff"
    r"|samples/export"
    r"|bundles/download"
    r"|datasets/[^/]+/export"
    r"|datasets/[^/]+/auto-split"
    r"|datasets/[^/]+/releases/[^/]+/download"
    r")/?$"
)

# JSON-RPC MCP transport: authenticated by a Bearer token (no ambient cookie authority),
# so it is not a CSRF surface and non-browser MCP clients are allowed to call it.
_CSRF_EXEMPT_PATHS = frozenset({"/mcp"})

DEFAULT_HTTP_TIMEOUT = httpx.Timeout(30.0, connect=10.0)


def _docs_enabled(cfg: Settings) -> bool:
    """Expose /docs + /openapi.json only outside production-like deployments.

    `Settings` is owned by another lane and has no docs switch yet, so the flag is
    read defensively: an explicit `enable_docs` attribute wins, then `MP_ENABLE_DOCS`,
    and the fallback hides the docs on an HTTPS (production) public origin.
    """
    explicit = getattr(cfg, "enable_docs", None)
    if isinstance(explicit, bool):
        return explicit
    raw = os.environ.get("MP_ENABLE_DOCS", "").strip().lower()
    if raw in ("1", "true", "yes", "on"):
        return True
    if raw in ("0", "false", "no", "off"):
        return False
    return not str(getattr(cfg, "normalized_origin", "")).startswith("https://")


def _heavy_concurrency_limit() -> int:
    raw = os.environ.get("MP_HEAVY_CONCURRENCY", "").strip()
    try:
        return max(1, min(16, int(raw))) if raw else 2
    except ValueError:
        return 2


class SecurityHeadersMiddleware:
    """Attach hardening headers to every response without buffering the body."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app
        self._extra = [(k.lower().encode("latin-1"), k, v) for k, v in SECURITY_HEADERS.items()]

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        async def _send(message: Message) -> None:
            if message["type"] == "http.response.start":
                headers = list(message.get("headers") or [])
                present = {k.lower() for k, _ in headers}
                for lower, name, value in self._extra:
                    if lower not in present:
                        headers.append((name.encode("latin-1"), value.encode("latin-1")))
                message = {**message, "headers": headers}
            await send(message)

        await self.app(scope, receive, _send)


class CsrfGuardMiddleware:
    """Reject cross-site state-changing requests (see `csrf_rejection_reason`)."""

    def __init__(
        self,
        app: ASGIApp,
        *,
        allowed_origins: tuple[str, ...] = (),
        exempt_paths: frozenset[str] = frozenset(),
    ) -> None:
        self.app = app
        self.allowed_origins = allowed_origins
        self.exempt_paths = exempt_paths

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        path = str(scope.get("path") or "")
        if path not in self.exempt_paths:
            headers = {k.decode("latin-1").lower(): v.decode("latin-1") for k, v in scope.get("headers") or []}
            reason = csrf_rejection_reason(
                method=str(scope.get("method") or ""),
                headers=headers,
                allowed_origins=self.allowed_origins,
                request_scheme=str(scope.get("scheme") or ""),
            )
            if reason is not None:
                logger.warning("csrf_rejected: %s %s reason=%s", scope.get("method"), path, reason)
                response = JSONResponse(status_code=403, content={"ok": False, "error": reason})
                await response(scope, receive, send)
                return
        await self.app(scope, receive, send)


class HeavyEndpointLimitMiddleware:
    """Bound how many archive/aggregation requests run at once in this process."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http" or not _HEAVY_PATH_RE.match(str(scope.get("path") or "")):
            await self.app(scope, receive, send)
            return
        state = getattr(scope.get("app"), "state", None)
        sem: asyncio.Semaphore | None = getattr(state, "heavy_sem", None)
        if sem is None:
            await self.app(scope, receive, send)
            return
        if sem.locked():
            response = JSONResponse(
                status_code=429,
                content={"ok": False, "error": "too_many_concurrent_requests"},
                headers={"Retry-After": "5"},
            )
            await response(scope, receive, send)
            return
        await sem.acquire()
        try:
            await self.app(scope, receive, send)
        finally:
            sem.release()


def create_app(
    settings: Settings | None = None,
    *,
    http_client: httpx.AsyncClient | None = None,
    auto_create_tables: bool = False,
) -> FastAPI:
    cfg = settings or get_settings()

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        engine, session_factory = create_engine_and_sessionmaker(cfg.database_url)
        app.state.engine = engine
        app.state.session_factory = session_factory
        app.state.settings = cfg
        app.state.heavy_sem = asyncio.Semaphore(_heavy_concurrency_limit())

        # One shared upstream client for GitHub / GlitchTip / Feedback instead of a new
        # connection pool per request (tests inject their own mock transport client).
        owns_http_client = http_client is None
        shared_client = http_client or httpx.AsyncClient(
            timeout=DEFAULT_HTTP_TIMEOUT,
            limits=httpx.Limits(max_connections=50, max_keepalive_connections=10),
            follow_redirects=False,
        )
        app.state.http_client = shared_client

        if auto_create_tables or cfg.database_url.startswith("sqlite+aiosqlite:///:memory:"):
            async with engine.begin() as conn:
                await conn.run_sync(Base.metadata.create_all)

        # Ensure official release seeds exist if tables are present
        try:
            async with session_factory() as db:
                await GitHubService(cfg, http_client=shared_client).seed_official_releases(db)
        except Exception as exc:
            logger.warning("seed_official_releases_failed: %s", exc)

        try:
            yield
        finally:
            if owns_http_client:
                with suppress(Exception):
                    await shared_client.aclose()
            await engine.dispose()

    docs_on = _docs_enabled(cfg)
    app = FastAPI(
        title="MaaPetit Telemetry & DataOps Backend",
        version="3.0.0",
        description="FastAPI + PostgreSQL telemetry, diagnostics, curation/annotation, and AI-enabled MCP server.",
        lifespan=lifespan,
        docs_url="/docs" if docs_on else None,
        redoc_url="/redoc" if docs_on else None,
        openapi_url="/openapi.json" if docs_on else None,
    )

    allowed_mutation_origins = tuple(
        {*[str(o) for o in cfg.cors_origins], str(cfg.normalized_origin)}
    )

    # Middlewares are registered innermost-first: the last one added runs first.
    # They are pure ASGI so streamed bodies (attachments, exports) pass through untouched.
    #
    # Order matters: CORSMiddleware is added LAST so it is outermost and decorates
    # *every* response — including the 403 from CsrfGuardMiddleware and the 429 from
    # HeavyEndpointLimitMiddleware. Otherwise an allowlisted cross-origin frontend
    # cannot even read the error body of a rejected request. SecurityHeadersMiddleware
    # stays directly inside CORS so hardening headers are still attached to those
    # short-circuit responses.
    app.add_middleware(HeavyEndpointLimitMiddleware)
    app.add_middleware(
        CsrfGuardMiddleware,
        allowed_origins=allowed_mutation_origins,
        exempt_paths=_CSRF_EXEMPT_PATHS,
    )
    app.add_middleware(SecurityHeadersMiddleware)
    if cfg.cors_origins:
        app.add_middleware(
            CORSMiddleware,
            allow_origins=cfg.cors_origins,
            allow_credentials=True,
            allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
            allow_headers=[
                "Accept",
                "Content-Type",
                "Authorization",
                # Dashboard sends this on every non-GET request for defense in depth.
                CSRF_HEADER.title(),
            ],
        )

    app.dependency_overrides[get_settings] = lambda: cfg

    @app.get("/health", tags=["system"])
    async def health() -> dict[str, Any]:
        return {"ok": True, "service": "maapetit-telemetry-backend", "version": "3.0.0"}

    app.include_router(auth.router)
    app.include_router(telemetry.router)
    app.include_router(diagnostics.router)
    app.include_router(curation.router)
    app.include_router(datasets.router)
    app.include_router(mcp_routes.router)
    app.include_router(admin.router)

    if cfg.static_dir is not None:
        static_root = Path(cfg.static_dir)
        index_html = static_root / "index.html"
        if index_html.is_file():
            assets_dir = static_root / "assets"
            if assets_dir.is_dir():
                app.mount("/assets", StaticFiles(directory=assets_dir), name="spa-assets")

            @app.get("/{full_path:path}", include_in_schema=False)
            async def spa_fallback(full_path: str) -> FileResponse:
                clean = full_path.lstrip("/")
                if clean == "api" or clean.startswith("api/"):
                    raise HTTPException(status_code=404, detail="not_found")
                if clean:
                    candidate = safe_resolve_under(static_root, clean)
                    if candidate is not None and candidate.is_file():
                        return FileResponse(path=candidate)
                return FileResponse(path=index_html)

    return app


app = create_app()
