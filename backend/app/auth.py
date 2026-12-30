"""FastAPI RBAC authentication & signed Bearer token management.

Includes:
- scrypt password hashing + HMAC-SHA256 JWT signing
- Production enforcement of AUTH_JWT_SECRET length (>= 32 chars)
- Per-doctor account registration/authentication (keyed as `doctor:<doctor_id>`)
  with backward-compatible fallback to DOCTOR_PASSCODE / legacy shared `doctor` row
- Brute-force login lockout (5 failures -> 300s HTTP 429 lockout)
- In-memory TTL-pruned JWT `jti` revocation blacklist for logout
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import logging
import secrets
import threading
import time
from dataclasses import dataclass
from typing import Literal

from fastapi import Depends, HTTPException, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer

from app.config import get_settings
from app.db import claim_staff_credential, get_staff_credential
from app.redis_store import (
    check_lockout_redis,
    clear_login_failures_redis,
    is_jti_revoked_redis,
    record_login_failure_redis,
    revoke_jti_redis,
)

logger = logging.getLogger("hospital-agent.auth")

# Ephemeral in-memory fallback signing key when AUTH_JWT_SECRET is not set in non-prod env
_EPHEMERAL_SIGNING_SECRET = secrets.token_urlsafe(32)
_CREDENTIAL_LOCK = threading.Lock()
_SECURITY_LOCK = threading.Lock()

_bearer_scheme = HTTPBearer(auto_error=False)
_TOKEN_TTL_SECONDS = 8 * 3600
_MIN_JWT_SECRET_LEN = 32
_MAX_FAILED_ATTEMPTS = 5
_LOCKOUT_SECONDS = 300

# In-memory security state (process-local; swap to Redis for multi-replica deployments)
_REVOKED_JTIS: dict[str, int] = {}  # jti -> exp timestamp
_FAILED_LOGINS: dict[str, list[float]] = {}  # key -> list of failure timestamps
_LOCKED_UNTIL: dict[str, float] = {}  # key -> monotonic-like epoch unlock timestamp


@dataclass(frozen=True)
class AuthPrincipal:
    sub: str
    role: Literal["patient", "doctor", "admin"]
    exp: int
    jti: str = ""


def reset_auth_security_state() -> None:
    """Clear lockout counters and revoked token blacklist (useful for tests)."""
    with _SECURITY_LOCK:
        _REVOKED_JTIS.clear()
        _FAILED_LOGINS.clear()
        _LOCKED_UNTIL.clear()


def validate_jwt_secret() -> None:
    """Enforce strong AUTH_JWT_SECRET in production; warn otherwise."""
    settings = get_settings()
    configured = (settings.auth_jwt_secret or "").strip()
    if settings.is_production:
        if len(configured) < _MIN_JWT_SECRET_LEN:
            raise RuntimeError(
                f"生产环境必须配置至少 {_MIN_JWT_SECRET_LEN} 位的 AUTH_JWT_SECRET 环境变量。"
            )
    elif not configured:
        logger.warning(
            "AUTH_JWT_SECRET 未配置，当前使用临时内存密钥（重启后已签发 Token 将失效）。"
        )
    elif len(configured) < _MIN_JWT_SECRET_LEN:
        logger.warning(
            "AUTH_JWT_SECRET 长度不足 %d 位，建议更换为更强的随机密钥。", _MIN_JWT_SECRET_LEN
        )


def _signing_secret() -> bytes:
    configured = (get_settings().auth_jwt_secret or "").strip()
    secret = configured or _EPHEMERAL_SIGNING_SECRET
    return secret.encode("utf-8")


def _b64u_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _b64u_decode(text: str) -> bytes:
    padding = "=" * (-len(text) % 4)
    return base64.urlsafe_b64decode((text + padding).encode("ascii"))


def _prune_revoked(now: int) -> None:
    expired = [jti for jti, exp in _REVOKED_JTIS.items() if exp < now]
    for jti in expired:
        _REVOKED_JTIS.pop(jti, None)


def revoke_token(jti: str, exp: int) -> None:
    """Add a token's jti to the revocation blacklist until it expires."""
    clean = (jti or "").strip()
    if not clean:
        return
    now = int(time.time())
    ttl = exp - now
    if ttl >= 0:
        revoke_jti_redis(clean, max(1, ttl))
    with _SECURITY_LOCK:
        _prune_revoked(now)
        if exp >= now:
            _REVOKED_JTIS[clean] = exp


def is_token_revoked(jti: str) -> bool:
    clean = (jti or "").strip()
    if not clean:
        return False
    redis_res = is_jti_revoked_redis(clean)
    if redis_res is True:
        return True
    now = int(time.time())
    with _SECURITY_LOCK:
        _prune_revoked(now)
        return clean in _REVOKED_JTIS


def _lockout_key(doctor_id: str, client_ip: str | None) -> str:
    ip = (client_ip or "unknown").strip() or "unknown"
    return f"{doctor_id.strip().lower()}|{ip}"


def _check_login_lockout(doctor_id: str, client_ip: str | None) -> None:
    key = _lockout_key(doctor_id, client_ip)
    redis_ttl = check_lockout_redis(key)
    if redis_ttl is not None and redis_ttl > 0:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail=f"登录失败次数过多，账号已临时锁定，请在 {redis_ttl} 秒后重试。",
            headers={"Retry-After": str(redis_ttl)},
        )
    now = time.time()
    with _SECURITY_LOCK:
        until = _LOCKED_UNTIL.get(key)
        if until and until > now:
            retry_after = max(1, int(until - now) + 1)
            raise HTTPException(
                status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                detail=f"登录失败次数过多，账号已临时锁定，请在 {retry_after} 秒后重试。",
                headers={"Retry-After": str(retry_after)},
            )
        if until and until <= now:
            _LOCKED_UNTIL.pop(key, None)
            _FAILED_LOGINS.pop(key, None)


def _record_login_failure(doctor_id: str, client_ip: str | None) -> None:
    key = _lockout_key(doctor_id, client_ip)
    if record_login_failure_redis(key, _MAX_FAILED_ATTEMPTS, _LOCKOUT_SECONDS) is not None:
        return
    now = time.time()
    cutoff = now - _LOCKOUT_SECONDS
    with _SECURITY_LOCK:
        attempts = [t for t in _FAILED_LOGINS.get(key, []) if t > cutoff]
        attempts.append(now)
        if len(attempts) >= _MAX_FAILED_ATTEMPTS:
            _LOCKED_UNTIL[key] = now + _LOCKOUT_SECONDS
            _FAILED_LOGINS.pop(key, None)
        else:
            _FAILED_LOGINS[key] = attempts


def _clear_login_failures(doctor_id: str, client_ip: str | None) -> None:
    key = _lockout_key(doctor_id, client_ip)
    clear_login_failures_redis(key)
    with _SECURITY_LOCK:
        _FAILED_LOGINS.pop(key, None)
        _LOCKED_UNTIL.pop(key, None)


def hash_passcode(passcode: str) -> str:
    salt = secrets.token_bytes(16)
    n, r, p = 16384, 8, 1
    digest = hashlib.scrypt(
        passcode.encode("utf-8"),
        salt=salt,
        n=n,
        r=r,
        p=p,
        dklen=32,
    )
    return f"scrypt${n}${r}${p}${salt.hex()}${digest.hex()}"


def verify_passcode(passcode: str, stored_hash: str) -> bool:
    try:
        algo, n_s, r_s, p_s, salt_hex, hash_hex = stored_hash.split("$")
        if algo != "scrypt":
            return False
        derived = hashlib.scrypt(
            passcode.encode("utf-8"),
            salt=bytes.fromhex(salt_hex),
            n=int(n_s),
            r=int(r_s),
            p=int(p_s),
            dklen=32,
        )
        return hmac.compare_digest(derived, bytes.fromhex(hash_hex))
    except Exception:
        return False


def create_access_token(
    *,
    subject: str,
    role: Literal["patient", "doctor", "admin"],
    ttl_seconds: int = _TOKEN_TTL_SECONDS,
) -> tuple[str, int]:
    now = int(time.time())
    exp = now + ttl_seconds
    jti = secrets.token_hex(12)
    header = _b64u_encode(json.dumps({"alg": "HS256", "typ": "JWT"}, separators=(",", ":")).encode())
    payload = _b64u_encode(
        json.dumps(
            {"sub": subject, "role": role, "iat": now, "exp": exp, "jti": jti},
            separators=(",", ":"),
        ).encode()
    )
    signing_input = f"{header}.{payload}".encode("ascii")
    sig = _b64u_encode(hmac.new(_signing_secret(), signing_input, hashlib.sha256).digest())
    return f"{header}.{payload}.{sig}", ttl_seconds


def decode_access_token(token: str) -> AuthPrincipal:
    try:
        parts = token.split(".")
        if len(parts) != 3:
            raise ValueError("malformed token")
        header_b64, payload_b64, sig_b64 = parts
        signing_input = f"{header_b64}.{payload_b64}".encode("ascii")
        expected_sig = _b64u_encode(
            hmac.new(_signing_secret(), signing_input, hashlib.sha256).digest()
        )
        if not hmac.compare_digest(sig_b64, expected_sig):
            raise ValueError("invalid signature")

        payload = json.loads(_b64u_decode(payload_b64))
        exp = int(payload.get("exp") or 0)
        if exp < int(time.time()):
            raise ValueError("token expired")
        jti = str(payload.get("jti") or "")
        if jti and is_token_revoked(jti):
            raise ValueError("token revoked")
        role = payload.get("role")
        sub = str(payload.get("sub") or "").strip()
        if role not in ("patient", "doctor", "admin") or not sub:
            raise ValueError("invalid claims")
        return AuthPrincipal(sub=sub, role=role, exp=exp, jti=jti)
    except Exception as exc:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail=f"无效或已过期的身份凭证: {exc}",
            headers={"WWW-Authenticate": "Bearer"},
        ) from exc


def get_current_principal(
    credentials: HTTPAuthorizationCredentials | None = Depends(_bearer_scheme),
) -> AuthPrincipal:
    if credentials is None or not credentials.credentials:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="缺少 Bearer 身份凭证，请先登录。",
            headers={"WWW-Authenticate": "Bearer"},
        )
    return decode_access_token(credentials.credentials)


def get_optional_principal(
    credentials: HTTPAuthorizationCredentials | None = Depends(_bearer_scheme),
) -> AuthPrincipal | None:
    if credentials is None or not credentials.credentials:
        return None
    try:
        return decode_access_token(credentials.credentials)
    except HTTPException:
        return None


def require_doctor_role(
    principal: AuthPrincipal = Depends(get_current_principal),
) -> AuthPrincipal:
    if principal.role not in ("doctor", "admin"):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="权限不足：需要执业医师角色（doctor role），患者无权访问该接口。",
        )
    return principal


def get_auth_status() -> dict[str, bool]:
    settings = get_settings()
    env_configured = bool((settings.doctor_passcode or "").strip())
    db_cred = get_staff_credential("doctor")
    claimed = bool(db_cred)
    return {
        "doctor_passcode_configured": env_configured,
        "doctor_claimed": claimed,
        "requires_claim": not env_configured and not claimed,
    }


def _doctor_account_key(doctor_id: str) -> str:
    return f"doctor:{doctor_id.strip().upper()}"


def register_doctor_account(doctor_id: str, passcode: str, created_by: str) -> dict[str, str]:
    """Create an individual doctor account keyed as `doctor:<DOCTOR_ID>` in staff_credentials."""
    clean_id = doctor_id.strip()
    if not clean_id:
        raise HTTPException(status_code=400, detail="医生工号不能为空")
    if len(passcode) < 8:
        raise HTTPException(status_code=400, detail="独立医生账号口令长度不能少于 8 位")

    acct_key = _doctor_account_key(clean_id)
    hashed = hash_passcode(passcode)
    with _CREDENTIAL_LOCK:
        if get_staff_credential(acct_key):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"医生账号 {clean_id} 已存在。",
            )
        ok = claim_staff_credential(acct_key, hashed, created_by)
        if not ok:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"医生账号 {clean_id} 已存在。",
            )
    return {"doctor_id": clean_id, "created_by": created_by}


def claim_doctor_passcode(doctor_id: str, passcode: str) -> AuthPrincipal:
    settings = get_settings()
    if (settings.doctor_passcode or "").strip():
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="环境变量已配置 DOCTOR_PASSCODE，请直接登录。",
        )

    clean_id = doctor_id.strip()
    if not clean_id:
        raise HTTPException(status_code=400, detail="医生工号不能为空")
    if len(passcode) < 6:
        raise HTTPException(status_code=400, detail="审方口令长度不能少于 6 位")

    hashed = hash_passcode(passcode)
    with _CREDENTIAL_LOCK:
        if get_staff_credential("doctor"):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="医生审方口令已被认领设置，请使用既有口令登录。",
            )
        ok = claim_staff_credential("doctor", hashed, clean_id)
        if not ok:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="医生审方口令已被认领设置，请使用既有口令登录。",
            )

    return AuthPrincipal(sub=clean_id, role="doctor", exp=int(time.time()) + _TOKEN_TTL_SECONDS)


def authenticate_doctor(
    doctor_id: str,
    passcode: str,
    *,
    client_ip: str | None = None,
) -> AuthPrincipal:
    clean_id = doctor_id.strip()
    if not clean_id or not passcode:
        raise HTTPException(status_code=400, detail="医生工号与口令不能为空")

    _check_login_lockout(clean_id, client_ip)

    # 1. Prefer individual doctor account (`doctor:<ID>`) if registered
    per_doc_cred = get_staff_credential(_doctor_account_key(clean_id))
    if per_doc_cred:
        if not verify_passcode(passcode, per_doc_cred["passcode_hash"]):
            _record_login_failure(clean_id, client_ip)
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="医生审方口令不正确。",
            )
        _clear_login_failures(clean_id, client_ip)
        return AuthPrincipal(sub=clean_id, role="doctor", exp=int(time.time()) + _TOKEN_TTL_SECONDS)

    # 2. Backward-compatible fallback: env DOCTOR_PASSCODE
    settings = get_settings()
    env_pass = (settings.doctor_passcode or "").strip()
    if env_pass:
        if not hmac.compare_digest(passcode, env_pass):
            _record_login_failure(clean_id, client_ip)
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="医生审方口令不正确。",
            )
        _clear_login_failures(clean_id, client_ip)
        return AuthPrincipal(sub=clean_id, role="doctor", exp=int(time.time()) + _TOKEN_TTL_SECONDS)

    # 3. Backward-compatible fallback: legacy shared `doctor` credential
    cred = get_staff_credential("doctor")
    if not cred:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="尚未设置医生审方口令，请先完成首次口令认领。",
        )
    if not verify_passcode(passcode, cred["passcode_hash"]):
        _record_login_failure(clean_id, client_ip)
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="医生审方口令不正确。",
        )
    _clear_login_failures(clean_id, client_ip)
    return AuthPrincipal(sub=clean_id, role="doctor", exp=int(time.time()) + _TOKEN_TTL_SECONDS)
