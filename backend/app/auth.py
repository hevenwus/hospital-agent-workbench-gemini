"""FastAPI RBAC authentication & signed Bearer token management (scrypt + HMAC-SHA256)."""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import secrets
import threading
import time
from dataclasses import dataclass
from typing import Literal

from fastapi import Depends, HTTPException, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer

from app.config import get_settings
from app.db import claim_staff_credential, get_staff_credential

# Ephemeral in-memory fallback signing key when AUTH_JWT_SECRET is not set in env
_EPHEMERAL_SIGNING_SECRET = secrets.token_urlsafe(32)
_CREDENTIAL_LOCK = threading.Lock()
_MEMORY_CREDENTIALS: dict[str, dict[str, str]] = {}

_bearer_scheme = HTTPBearer(auto_error=False)
_TOKEN_TTL_SECONDS = 8 * 3600


@dataclass(frozen=True)
class AuthPrincipal:
    sub: str
    role: Literal["patient", "doctor", "admin"]
    exp: int


def _signing_secret() -> bytes:
    configured = (get_settings().auth_jwt_secret or "").strip()
    secret = configured or _EPHEMERAL_SIGNING_SECRET
    return secret.encode("utf-8")


def _b64u_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _b64u_decode(text: str) -> bytes:
    padding = "=" * (-len(text) % 4)
    return base64.urlsafe_b64decode((text + padding).encode("ascii"))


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
    header = _b64u_encode(json.dumps({"alg": "HS256", "typ": "JWT"}, separators=(",", ":")).encode())
    payload = _b64u_encode(
        json.dumps(
            {"sub": subject, "role": role, "iat": now, "exp": exp, "jti": secrets.token_hex(8)},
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
        role = payload.get("role")
        sub = str(payload.get("sub") or "").strip()
        if role not in ("patient", "doctor", "admin") or not sub:
            raise ValueError("invalid claims")
        return AuthPrincipal(sub=sub, role=role, exp=exp)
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
            detail="权限不足：需要执业医师角色（doctor role），患者无权访问医生审方接口。",
        )
    return principal


def get_auth_status() -> dict[str, bool]:
    settings = get_settings()
    env_configured = bool((settings.doctor_passcode or "").strip())
    db_cred = get_staff_credential("doctor")
    mem_cred = _MEMORY_CREDENTIALS.get("doctor")
    claimed = bool(db_cred or mem_cred)
    return {
        "doctor_passcode_configured": env_configured,
        "doctor_claimed": claimed,
        "requires_claim": not env_configured and not claimed,
    }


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
        if get_staff_credential("doctor") or "doctor" in _MEMORY_CREDENTIALS:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="医生审方口令已被认领设置，请使用既有口令登录。",
            )
        if settings.postgres_ready:
            ok = claim_staff_credential("doctor", hashed, clean_id)
            if not ok:
                # Re-check whether already claimed in DB
                if get_staff_credential("doctor"):
                    raise HTTPException(
                        status_code=status.HTTP_409_CONFLICT,
                        detail="医生审方口令已被认领设置，请使用既有口令登录。",
                    )
                _MEMORY_CREDENTIALS["doctor"] = {
                    "passcode_hash": hashed,
                    "claimed_by": clean_id,
                }
        else:
            _MEMORY_CREDENTIALS["doctor"] = {
                "passcode_hash": hashed,
                "claimed_by": clean_id,
            }

    return AuthPrincipal(sub=clean_id, role="doctor", exp=int(time.time()) + _TOKEN_TTL_SECONDS)


def authenticate_doctor(doctor_id: str, passcode: str) -> AuthPrincipal:
    clean_id = doctor_id.strip()
    if not clean_id or not passcode:
        raise HTTPException(status_code=400, detail="医生工号与口令不能为空")

    settings = get_settings()
    env_pass = (settings.doctor_passcode or "").strip()
    if env_pass:
        if not hmac.compare_digest(passcode, env_pass):
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="医生审方口令不正确。",
            )
        return AuthPrincipal(sub=clean_id, role="doctor", exp=int(time.time()) + _TOKEN_TTL_SECONDS)

    cred = get_staff_credential("doctor") or _MEMORY_CREDENTIALS.get("doctor")
    if not cred:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="尚未设置医生审方口令，请先完成首次口令认领。",
        )
    if not verify_passcode(passcode, cred["passcode_hash"]):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="医生审方口令不正确。",
        )
    return AuthPrincipal(sub=clean_id, role="doctor", exp=int(time.time()) + _TOKEN_TTL_SECONDS)
