"""Sliding-window in-memory rate limiting middleware for FastAPI."""
from __future__ import annotations

import threading
import time
from collections import deque

from fastapi import Request
from fastapi.responses import JSONResponse
from starlette.middleware.base import BaseHTTPMiddleware

from app.config import get_settings
from app.redis_store import check_rate_limit_redis

_EXEMPT_PATHS = frozenset(
    {
        "/",
        "/api/v1/health",
        "/api/v1/health/detail",
        "/docs",
        "/redoc",
        "/openapi.json",
    }
)

_LOCK = threading.Lock()
_BUCKETS: dict[str, deque[float]] = {}
_WINDOW_SECONDS = 60.0


def reset_rate_limiter() -> None:
    """Clear all in-memory rate-limit buckets (useful for tests)."""
    with _LOCK:
        _BUCKETS.clear()


def _client_key(request: Request) -> str:
    auth_header = request.headers.get("authorization") or ""
    if auth_header.lower().startswith("bearer "):
        tok = auth_header[7:].strip()
        if tok:
            # Key by compact token suffix to separate users without storing full JWT
            return f"tok:{tok[-16:]}"
    forwarded = request.headers.get("x-forwarded-for") or ""
    if forwarded:
        ip = forwarded.split(",")[0].strip()
        if ip:
            return f"ip:{ip}"
    host = request.client.host if request.client else "unknown"
    return f"ip:{host}"


def check_rate_limit(key: str, limit_per_minute: int, now: float | None = None) -> tuple[bool, int, int]:
    """Return (allowed, remaining, retry_after_seconds)."""
    if limit_per_minute <= 0:
        return True, 0, 0
    if now is None:
        redis_res = check_rate_limit_redis(key, limit_per_minute, _WINDOW_SECONDS)
        if redis_res is not None:
            return redis_res
    ts = now if now is not None else time.monotonic()
    cutoff = ts - _WINDOW_SECONDS
    with _LOCK:
        bucket = _BUCKETS.get(key)
        if bucket is None:
            bucket = deque()
            _BUCKETS[key] = bucket
        while bucket and bucket[0] <= cutoff:
            bucket.popleft()
        if len(bucket) >= limit_per_minute:
            retry_after = max(1, int(_WINDOW_SECONDS - (ts - bucket[0])) + 1)
            return False, 0, retry_after
        bucket.append(ts)
        remaining = max(0, limit_per_minute - len(bucket))
        return True, remaining, 0


class RateLimitMiddleware(BaseHTTPMiddleware):
    """Enforce RATE_LIMIT_PER_MINUTE on non-health API requests."""

    async def dispatch(self, request: Request, call_next):
        if request.method == "OPTIONS" or request.url.path in _EXEMPT_PATHS:
            return await call_next(request)

        limit = int(get_settings().rate_limit_per_minute or 0)
        if limit <= 0:
            return await call_next(request)

        allowed, remaining, retry_after = check_rate_limit(_client_key(request), limit)
        if not allowed:
            return JSONResponse(
                status_code=429,
                content={
                    "detail": f"请求过于频繁，超过每分钟 {limit} 次限制，请在 {retry_after} 秒后重试。"
                },
                headers={
                    "Retry-After": str(retry_after),
                    "X-RateLimit-Limit": str(limit),
                    "X-RateLimit-Remaining": "0",
                },
            )

        response = await call_next(request)
        response.headers["X-RateLimit-Limit"] = str(limit)
        response.headers["X-RateLimit-Remaining"] = str(remaining)
        return response
