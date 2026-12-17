"""Audit coverage for ops/security behaviours: OAuth state validation and signed downloads."""

from __future__ import annotations

import io
from types import SimpleNamespace

from PIL import Image
import pytest

from app.core import security as security_module
from app.core.security import sign_token
from app.services import auth_identity as auth_identity_module
from app.services import github_service as github_service_module
from app.services.auth_service import SESSION_COOKIE, STATE_COOKIE, issue_download_sig
from app.services.github_service import GitHubService

FROZEN_NOW = 1_800_000_000.0


def _freeze_clock(monkeypatch) -> float:
    """Inject one deterministic wall clock into token sign/verify paths."""
    fake_time = SimpleNamespace(time=lambda: FROZEN_NOW)
    for module in (security_module, auth_identity_module, github_service_module):
        monkeypatch.setattr(module, "time", fake_time)
    return FROZEN_NOW


def _png_bytes(color: tuple[int, int, int] = (40, 140, 220)) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (48, 48), color).save(buf, format="PNG")
    return buf.getvalue()


def _valid_state(settings) -> str:
    _auth_url, state_tok = GitHubService(settings).build_oauth_start()
    return state_tok


@pytest.mark.asyncio
async def test_oauth_callback_rejects_missing_and_mismatched_state(test_env, monkeypatch):
    client = test_env["client"]
    settings = test_env["settings"]
    now = _freeze_clock(monkeypatch)

    # Sanity: the login endpoint issues a signed state token in a cookie.
    r_login = await client.get("/auth/github/login", follow_redirects=False)
    assert r_login.status_code == 302
    cookie_state = r_login.cookies.get(STATE_COOKIE)
    assert cookie_state

    # (1) state query parameter missing entirely.
    r_missing = await client.get(
        "/auth/github/callback?code=abc",
        cookies={STATE_COOKIE: cookie_state},
        follow_redirects=False,
    )
    assert r_missing.status_code == 400
    assert r_missing.json()["detail"] == "invalid_oauth_state"
    assert SESSION_COOKIE not in r_missing.cookies

    # (2) state cookie missing (attacker calls the callback with the victim's state).
    r_no_cookie = await client.get(
        f"/auth/github/callback?code=abc&state={cookie_state}",
        follow_redirects=False,
    )
    assert r_no_cookie.status_code == 400
    assert r_no_cookie.json()["detail"] == "invalid_oauth_state"
    assert SESSION_COOKIE not in r_no_cookie.cookies

    # (3) cookie/param mismatch (both individually valid states, but from
    # different login attempts -> login CSRF attempt).
    other_state = _valid_state(settings)
    assert other_state != cookie_state
    r_mismatch = await client.get(
        f"/auth/github/callback?code=abc&state={other_state}",
        cookies={STATE_COOKIE: cookie_state},
        follow_redirects=False,
    )
    assert r_mismatch.status_code == 400
    assert r_mismatch.json()["detail"] == "invalid_oauth_state"
    assert SESSION_COOKIE not in r_mismatch.cookies

    # (4) matching but tampered state (signature no longer verifies).
    raw = cookie_state.split(".", 1)[0]
    tampered = f"{raw}.{'A' * 43}"
    r_tampered = await client.get(
        f"/auth/github/callback?code=abc&state={tampered}",
        cookies={STATE_COOKIE: tampered},
        follow_redirects=False,
    )
    assert r_tampered.status_code == 400
    assert r_tampered.json()["detail"] == "invalid_oauth_state"

    # (5) matching but forged state signed with a foreign secret.
    forged = sign_token("not-the-session-secret", {"nonce": "x", "exp": int(now) + 60})
    r_forged = await client.get(
        f"/auth/github/callback?code=abc&state={forged}",
        cookies={STATE_COOKIE: forged},
        follow_redirects=False,
    )
    assert r_forged.status_code == 400
    assert r_forged.json()["detail"] == "invalid_oauth_state"

    # (6) matching state but expired.
    expired = sign_token(settings.session_secret, {"nonce": "x", "exp": int(now) - 5})
    r_expired = await client.get(
        f"/auth/github/callback?code=abc&state={expired}",
        cookies={STATE_COOKIE: expired},
        follow_redirects=False,
    )
    assert r_expired.status_code == 400
    assert r_expired.json()["detail"] == "invalid_oauth_state"

    # (7) valid state but missing `code` is rejected too.
    r_no_code = await client.get(
        f"/auth/github/callback?state={cookie_state}",
        cookies={STATE_COOKIE: cookie_state},
        follow_redirects=False,
    )
    assert r_no_code.status_code == 400
    assert r_no_code.json()["detail"] == "invalid_oauth_state"
    assert SESSION_COOKIE not in r_no_code.cookies


@pytest.mark.asyncio
async def test_signed_download_rejects_tampered_and_expired_signatures(test_env, monkeypatch):
    client = test_env["client"]
    settings = test_env["settings"]
    cookie_for = test_env["cookie_for"]
    now = _freeze_clock(monkeypatch)

    owner_cookies = cookie_for("architect9331", "owner")

    # Seed one sample so a well-formed signature can be checked for success too.
    sdir = settings.samples_dir / "startup_ocean" / "day_bright"
    sdir.mkdir(parents=True)
    (sdir / "20261214-100000_v0.2.6-beta.5_aabbccddeeff_0011223344ff.png").write_bytes(_png_bytes())
    assert (await client.post("/api/admin/sync", json={"target": "samples"}, cookies=owner_cookies)).status_code == 200
    sample_tok = (await client.get("/api/samples", cookies=owner_cookies)).json()["items"][0]["id"]

    good_sig = issue_download_sig(settings, kind="sample", target=sample_tok, login="architect9331")
    r_ok = await client.get(f"/api/mcp/download?sig={good_sig}")
    assert r_ok.status_code == 200
    assert r_ok.headers["content-type"].startswith("image/")

    # Tampered payload: same signature, different target -> signature mismatch.
    body, sig = good_sig.split(".", 1)
    tampered_body = sign_token(settings.session_secret, {"k": "sample", "t": "other", "u": "architect9331"}).split(".", 1)[0]
    r_tampered_body = await client.get(f"/api/mcp/download?sig={tampered_body}.{sig}")
    assert r_tampered_body.status_code == 403
    assert r_tampered_body.json()["detail"] == "invalid_or_expired_signature"

    # Tampered signature part.
    flipped = ("A" if sig[0] != "A" else "B") + sig[1:]
    r_tampered_sig = await client.get(f"/api/mcp/download?sig={body}.{flipped}")
    assert r_tampered_sig.status_code == 403
    assert r_tampered_sig.json()["detail"] == "invalid_or_expired_signature"

    # Garbage / truncated / empty signature.
    for bad in ("not-a-token", "abc.def", body, ""):
        r_bad = await client.get(f"/api/mcp/download?sig={bad}")
        assert r_bad.status_code in (403, 422), f"unexpected status for sig={bad!r}"

    # Signature minted with a foreign secret.
    forged = sign_token(
        "not-the-session-secret",
        {"k": "sample", "t": sample_tok, "u": "architect9331", "exp": int(now) + 600},
    )
    r_forged = await client.get(f"/api/mcp/download?sig={forged}")
    assert r_forged.status_code == 403
    assert r_forged.json()["detail"] == "invalid_or_expired_signature"

    # Expired but otherwise correctly signed signature.
    expired = sign_token(
        settings.session_secret,
        {"k": "sample", "t": sample_tok, "u": "architect9331", "exp": int(now) - 10},
    )
    r_expired = await client.get(f"/api/mcp/download?sig={expired}")
    assert r_expired.status_code == 403
    assert r_expired.json()["detail"] == "invalid_or_expired_signature"
