"""PostgreSQL connection pool and business tables (HITL / knowledge / audit)."""
from __future__ import annotations

import logging
from contextlib import contextmanager
from typing import Any, Generator

from app.config import get_settings

logger = logging.getLogger("hospital-agent.db")

_pool = None
_pool_failed = False

SCHEMA_SQL = """
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS hitl_pending (
    token       TEXT PRIMARY KEY,
    session_id  TEXT NOT NULL,
    message     TEXT NOT NULL,
    draft_reply TEXT NOT NULL,
    agent_path  TEXT[] DEFAULT '{}',
    risk_level  TEXT DEFAULT 'high',
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    resolved_at TIMESTAMPTZ,
    status      TEXT NOT NULL DEFAULT 'pending',
    doctor_id   TEXT,
    note        TEXT
);

CREATE INDEX IF NOT EXISTS idx_hitl_pending_status ON hitl_pending (status);

CREATE TABLE IF NOT EXISTS medical_docs (
    id          TEXT PRIMARY KEY,
    content     TEXT NOT NULL,
    category    TEXT,
    keywords    TEXT[] DEFAULT '{}',
    embedding   vector(1536),
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_medical_docs_category ON medical_docs (category);
"""


def _conninfo() -> str | None:
    s = get_settings()
    if not s.postgres_ready:
        return None
    return s.database_url.strip()


def get_pool():
    global _pool, _pool_failed
    if _pool_failed:
        return None
    if _pool is not None:
        return _pool

    conninfo = _conninfo()
    if not conninfo:
        _pool_failed = True
        logger.warning("DATABASE_URL not set; DB features disabled")
        return None

    try:
        from psycopg.rows import dict_row
        from psycopg_pool import ConnectionPool

        _pool = ConnectionPool(
            conninfo=conninfo,
            min_size=1,
            max_size=10,
            kwargs={
                "autocommit": True,
                "row_factory": dict_row,
                "prepare_threshold": 0,
            },
            open=True,
        )
        logger.info("PostgreSQL connection pool ready")
        return _pool
    except Exception as e:
        _pool_failed = True
        logger.exception("Failed to create pool: %s", e)
        return None


@contextmanager
def db_conn() -> Generator[Any, None, None]:
    pool = get_pool()
    if pool is None:
        raise RuntimeError("PostgreSQL unavailable")
    with pool.connection() as conn:
        yield conn


def init_schema() -> bool:
    pool = get_pool()
    if pool is None:
        return False
    try:
        with pool.connection() as conn:
            conn.execute(SCHEMA_SQL)
        logger.info("Schema ready (hitl_pending, medical_docs)")
        return True
    except Exception as e:
        logger.exception("init_schema failed: %s", e)
        return False


def ping() -> dict[str, Any]:
    info: dict[str, Any] = {"configured": bool(_conninfo()), "ok": False}
    try:
        with db_conn() as conn:
            row = conn.execute("SELECT version() AS v").fetchone()
            info["ok"] = True
            info["version"] = (row or {}).get("v", "")[:80]
            try:
                conn.execute("SELECT 1 FROM pg_extension WHERE extname = 'vector'")
                info["pgvector"] = True
            except Exception:
                info["pgvector"] = False
    except Exception as e:
        info["error"] = str(e)
    return info
