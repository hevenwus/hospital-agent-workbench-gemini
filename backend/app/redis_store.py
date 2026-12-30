"""Optional Redis backend for distributed rate limiting, login lockout, and JWT revocation.

Falls back cleanly to process-local memory when REDIS_URL is unset, the `redis`
package is unavailable, or the Redis server cannot be reached.
"""
from __future__ import annotations

import logging
import time
import uuid
from typing import Any

from app.config import get_settings

logger = logging.getLogger("hospital-agent.redis")

_CLIENT: Any = None
_CLIENT_URL: str | None = None


def reset_redis_client() -> None:
    global _CLIENT, _CLIENT_URL
    _CLIENT = None
    _CLIENT_URL = None


def get_redis_client() -> Any | None:
    """Return a connected Redis client if REDIS_URL is configured and reachable."""
    global _CLIENT, _CLIENT_URL
    url = (get_settings().redis_url or "").strip()
    if not url:
        return None
    if _CLIENT is not None and _CLIENT_URL == url:
        return _CLIENT
    try:
        import redis  # type: ignore[import-not-found]

        client = redis.Redis.from_url(
            url,
            decode_responses=True,
            socket_connect_timeout=1.0,
            socket_timeout=1.0,
        )
        client.ping()
        _CLIENT = client
        _CLIENT_URL = url
        return client
    except Exception as exc:
        logger.debug("Redis unavailable (%s); falling back to in-memory state.", exc)
        return None


def redis_backend_status() -> dict[str, Any]:
    url = (get_settings().redis_url or "").strip()
    if not url:
        return {"configured": False, "backend": "memory"}
    client = get_redis_client()
    if client is None:
        return {"configured": True, "backend": "memory", "connected": False}
    return {"configured": True, "backend": "redis", "connected": True}


def check_rate_limit_redis(
    key: str,
    limit_per_minute: int,
    window_seconds: float = 60.0,
) -> tuple[bool, int, int] | None:
    """Sliding-window rate check in Redis using a sorted set.

    Returns None when Redis is unavailable so caller can fall back to memory.
    """
    client = get_redis_client()
    if client is None:
        return None
    redis_key = f"haw:rl:{key}"
    now = time.time()
    cutoff = now - window_seconds
    member = f"{now}:{uuid.uuid4().hex[:8]}"
    try:
        pipe = client.pipeline(transaction=True)
        pipe.zremrangebyscore(redis_key, 0, cutoff)
        pipe.zcard(redis_key)
        _, current_count = pipe.execute()
        if int(current_count) >= limit_per_minute:
            oldest = client.zrange(redis_key, 0, 0, withscores=True)
            oldest_ts = float(oldest[0][1]) if oldest else now
            retry_after = max(1, int(window_seconds - (now - oldest_ts)) + 1)
            return False, 0, retry_after
        pipe = client.pipeline(transaction=True)
        pipe.zadd(redis_key, {member: now})
        pipe.expire(redis_key, int(window_seconds) + 5)
        pipe.execute()
        remaining = max(0, limit_per_minute - int(current_count) - 1)
        return True, remaining, 0
    except Exception as exc:
        logger.debug("Redis rate limit failed (%s); falling back to memory.", exc)
        return None


def revoke_jti_redis(jti: str, ttl_seconds: int) -> bool:
    client = get_redis_client()
    if client is None or ttl_seconds <= 0:
        return False
    try:
        client.setex(f"haw:revoked:{jti}", ttl_seconds, "1")
        return True
    except Exception as exc:
        logger.debug("Redis revoke_jti failed (%s).", exc)
        return False


def is_jti_revoked_redis(jti: str) -> bool | None:
    client = get_redis_client()
    if client is None:
        return None
    try:
        return bool(client.exists(f"haw:revoked:{jti}"))
    except Exception as exc:
        logger.debug("Redis is_jti_revoked failed (%s).", exc)
        return None


def check_lockout_redis(key: str) -> int | None:
    """Return remaining lockout seconds if locked, 0 if not locked, or None if Redis unavailable."""
    client = get_redis_client()
    if client is None:
        return None
    try:
        ttl = int(client.ttl(f"haw:lock:{key}"))
        return ttl if ttl > 0 else 0
    except Exception as exc:
        logger.debug("Redis check_lockout failed (%s).", exc)
        return None


def record_login_failure_redis(key: str, max_attempts: int, lockout_seconds: int) -> bool | None:
    client = get_redis_client()
    if client is None:
        return None
    fail_key = f"haw:fail:{key}"
    lock_key = f"haw:lock:{key}"
    try:
        count = int(client.incr(fail_key))
        if count == 1:
            client.expire(fail_key, lockout_seconds)
        if count >= max_attempts:
            client.setex(lock_key, lockout_seconds, "1")
            client.delete(fail_key)
            return True
        return False
    except Exception as exc:
        logger.debug("Redis record_login_failure failed (%s).", exc)
        return None


def clear_login_failures_redis(key: str) -> bool:
    client = get_redis_client()
    if client is None:
        return False
    try:
        client.delete(f"haw:fail:{key}", f"haw:lock:{key}")
        return True
    except Exception as exc:
        logger.debug("Redis clear_login_failures failed (%s).", exc)
        return False
