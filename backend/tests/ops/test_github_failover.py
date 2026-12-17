"""Tests for GitHub multi-IP failover behavior."""

from __future__ import annotations

import httpx
import pytest

from app.core.config import Settings
from app.services.github_service import GITHUB_API_FALLBACK_IPS, GitHubService


def _settings() -> Settings:
    return Settings(session_secret="test-secret-not-for-production-" + "x" * 32)


@pytest.mark.asyncio
async def test_github_api_failover_uses_host_header_and_sni():
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        if request.url.host == "api.github.com":
            raise httpx.ConnectError("primary unreachable", request=request)
        assert request.url.host in GITHUB_API_FALLBACK_IPS
        assert request.headers.get("host") == "api.github.com"
        assert request.extensions.get("sni_hostname") == "api.github.com"
        return httpx.Response(200, json={"login": "fallback_ok"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        svc = GitHubService(_settings(), http_client=client)
        data = await svc._gh_api_get("/user", token="t")
    assert data == {"login": "fallback_ok"}
    assert len(seen) == 2


@pytest.mark.asyncio
async def test_github_api_404_does_not_failover():
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(404, json={"message": "Not Found"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        svc = GitHubService(_settings(), http_client=client)
        with pytest.raises(httpx.HTTPStatusError):
            await svc._gh_api_get("/missing", token="t")
    assert len(seen) == 1
    assert seen[0].url.host == "api.github.com"
