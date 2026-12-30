"""Security hardening tests: CORS PATCH, rate limiting, JWT secret enforcement,
per-doctor accounts, brute-force lockout, token revocation, and RBAC coverage.
"""
from __future__ import annotations

import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.auth import (  # noqa: E402
    create_access_token,
    reset_auth_security_state,
    validate_jwt_secret,
)
from app.config import get_settings  # noqa: E402
from app.main import app  # noqa: E402
from app.rate_limit import reset_rate_limiter  # noqa: E402


def _reset():
    from conftest import ensure_test_db_ready, reset_test_db_state

    ensure_test_db_ready()
    reset_test_db_state()
    reset_auth_security_state()
    reset_rate_limiter()


def test_cors_allows_patch_method():
    _reset()
    client = TestClient(app)
    res = client.options(
        "/api/v1/patients/PAT-202601",
        headers={
            "Origin": "http://localhost:3000",
            "Access-Control-Request-Method": "PATCH",
            "Access-Control-Request-Headers": "Authorization,Content-Type",
        },
    )
    assert res.status_code == 200
    allow_methods = res.headers.get("access-control-allow-methods", "")
    assert "PATCH" in allow_methods


def test_rate_limit_middleware_enforces_limit_and_exempts_health(monkeypatch):
    _reset()
    monkeypatch.setenv("RATE_LIMIT_PER_MINUTE", "3")
    get_settings.cache_clear()
    try:
        client = TestClient(app)
        # Health endpoints are always exempt
        for _ in range(5):
            assert client.get("/api/v1/health").status_code == 200

        # Non-health endpoints are rate limited
        for i in range(3):
            r = client.get("/api/v1/auth/status")
            assert r.status_code == 200
            assert r.headers.get("x-ratelimit-limit") == "3"
            assert int(r.headers.get("x-ratelimit-remaining", "-1")) == 2 - i

        blocked = client.get("/api/v1/auth/status")
        assert blocked.status_code == 429
        assert "Retry-After" in blocked.headers
    finally:
        get_settings.cache_clear()
        reset_rate_limiter()


def test_validate_jwt_secret_enforced_in_production(monkeypatch):
    monkeypatch.setenv("APP_ENV", "production")
    monkeypatch.delenv("AUTH_JWT_SECRET", raising=False)
    get_settings.cache_clear()
    try:
        with pytest.raises(RuntimeError):
            validate_jwt_secret()

        monkeypatch.setenv("AUTH_JWT_SECRET", "too-short")
        get_settings.cache_clear()
        with pytest.raises(RuntimeError):
            validate_jwt_secret()

        monkeypatch.setenv("AUTH_JWT_SECRET", "a" * 32)
        get_settings.cache_clear()
        validate_jwt_secret()  # should succeed without raising
    finally:
        get_settings.cache_clear()


def test_per_doctor_account_lockout_and_logout_revocation(monkeypatch):
    _reset()
    monkeypatch.setenv("AUTH_JWT_SECRET", "x" * 40)
    monkeypatch.setenv("DOCTOR_PASSCODE", "shared-fallback-123")
    get_settings.cache_clear()
    try:
        client = TestClient(app)
        # Login with shared passcode as admin/doctor DR-001
        r_login = client.post(
            "/api/v1/auth/doctor/login",
            json={"doctor_id": "DR-001", "passcode": "shared-fallback-123"},
        )
        assert r_login.status_code == 200
        tok1 = r_login.json()["access_token"]
        h1 = {"Authorization": f"Bearer {tok1}"}

        # Register an individual doctor account DR-009
        r_reg = client.post(
            "/api/v1/auth/doctor/register",
            headers=h1,
            json={"doctor_id": "DR-009", "passcode": "Dr009-StrongPass!"},
        )
        assert r_reg.status_code == 200

        # Shared passcode must NOT work for DR-009 now that it has its own account
        r_wrong_shared = client.post(
            "/api/v1/auth/doctor/login",
            json={"doctor_id": "DR-009", "passcode": "shared-fallback-123"},
        )
        assert r_wrong_shared.status_code == 401

        # Brute-force lockout after 5 total failures
        for _ in range(4):
            r_fail = client.post(
                "/api/v1/auth/doctor/login",
                json={"doctor_id": "DR-009", "passcode": "bad-pass"},
            )
            assert r_fail.status_code == 401
        r_locked = client.post(
            "/api/v1/auth/doctor/login",
            json={"doctor_id": "DR-009", "passcode": "Dr009-StrongPass!"},
        )
        assert r_locked.status_code == 429
        assert "Retry-After" in r_locked.headers

        # Reset lockout state and verify DR-009 can log in with own password
        reset_auth_security_state()
        r_ok = client.post(
            "/api/v1/auth/doctor/login",
            json={"doctor_id": "DR-009", "passcode": "Dr009-StrongPass!"},
        )
        assert r_ok.status_code == 200
        tok9 = r_ok.json()["access_token"]
        h9 = {"Authorization": f"Bearer {tok9}"}

        # Logout revokes token immediately
        assert client.get("/api/v1/auth/me", headers=h9).status_code == 200
        assert client.post("/api/v1/auth/logout", headers=h9).status_code == 200
        assert client.get("/api/v1/auth/me", headers=h9).status_code == 401
    finally:
        get_settings.cache_clear()
        reset_auth_security_state()


def test_rbac_protected_emr_mdt_and_observability_endpoints():
    _reset()
    client = TestClient(app)
    pat_tok, _ = create_access_token(subject="PAT-TEST", role="patient")
    doc_tok, _ = create_access_token(subject="DR-001", role="doctor")
    pat_h = {"Authorization": f"Bearer {pat_tok}"}
    doc_h = {"Authorization": f"Bearer {doc_tok}"}

    doctor_only_gets = [
        "/api/v1/patients",
        "/api/v1/mdt/invitations",
        "/api/v1/traces",
        "/api/v1/traces/export",
        "/api/v1/metrics",
    ]
    for path in doctor_only_gets:
        assert client.get(path).status_code == 401, path
        assert client.get(path, headers=pat_h).status_code == 403, path
        assert client.get(path, headers=doc_h).status_code == 200, path

    # Sessions require any authenticated principal (patient or doctor)
    assert client.get("/api/v1/sessions").status_code == 401
    assert client.get("/api/v1/sessions", headers=pat_h).status_code == 200
    assert client.get("/api/v1/sessions", headers=doc_h).status_code == 200
