"""PostgreSQL connection pool and business tables (HITL / knowledge / sessions / audit)."""
from __future__ import annotations

import json
import logging
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Generator

from app.config import get_settings

logger = logging.getLogger("hospital-agent.db")

_pool = None
_pool_failed = False

_SQL_DIR = Path(__file__).resolve().parents[2] / "sql"

SCHEMA_SQL = """
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS hitl_pending (
    token       TEXT PRIMARY KEY,
    session_id  TEXT NOT NULL,
    message     TEXT NOT NULL,
    draft_reply TEXT NOT NULL,
    agent_path  TEXT[] NOT NULL DEFAULT '{}',
    risk_level  TEXT NOT NULL DEFAULT 'high',
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    resolved_at TIMESTAMPTZ,
    status      TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'modified')),
    doctor_id   TEXT,
    note        TEXT
);

CREATE INDEX IF NOT EXISTS idx_hitl_pending_status ON hitl_pending (status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_hitl_pending_session ON hitl_pending (session_id);

CREATE TABLE IF NOT EXISTS medical_docs (
    id          TEXT PRIMARY KEY,
    content     TEXT NOT NULL,
    category    TEXT NOT NULL DEFAULT 'general',
    keywords    TEXT[] NOT NULL DEFAULT '{}',
    source      TEXT NOT NULL DEFAULT '院内临床知识库',
    version     TEXT NOT NULL DEFAULT '2026.1',
    embedding   vector(1536),
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_medical_docs_category ON medical_docs (category);
CREATE INDEX IF NOT EXISTS idx_medical_docs_keywords_gin ON medical_docs USING gin (keywords);
CREATE INDEX IF NOT EXISTS idx_medical_docs_embedding_hnsw ON medical_docs USING hnsw (embedding vector_cosine_ops);

CREATE TABLE IF NOT EXISTS chat_sessions (
    session_id  TEXT PRIMARY KEY,
    title       TEXT NOT NULL,
    patient_id  TEXT,
    last_risk   TEXT NOT NULL DEFAULT 'low',
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_chat_sessions_updated ON chat_sessions (updated_at DESC);

CREATE TABLE IF NOT EXISTS audit_logs (
    trace_id      TEXT PRIMARY KEY,
    session_id    TEXT NOT NULL,
    user_message  TEXT NOT NULL,
    agent_path    TEXT[] NOT NULL DEFAULT '{}',
    risk_level    TEXT NOT NULL DEFAULT 'low',
    requires_hitl BOOLEAN NOT NULL DEFAULT FALSE,
    tool_calls    JSONB NOT NULL DEFAULT '[]'::jsonb,
    guardrails    JSONB NOT NULL DEFAULT '{}'::jsonb,
    steps         JSONB NOT NULL DEFAULT '[]'::jsonb,
    latency_ms    INTEGER NOT NULL DEFAULT 0,
    mode          TEXT NOT NULL DEFAULT 'rule_fallback',
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_session ON audit_logs (session_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_risk ON audit_logs (risk_level);
"""


def _load_sql_file(filename: str) -> str | None:
    for candidate in (
        _SQL_DIR / filename,
        Path.cwd() / "sql" / filename,
        Path.cwd().parent / "sql" / filename,
    ):
        if candidate.exists():
            return candidate.read_text(encoding="utf-8")
    return None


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
    sql_text = _load_sql_file("001_init_schema.sql") or SCHEMA_SQL
    try:
        with pool.connection() as conn:
            conn.execute(sql_text)
        logger.info("Schema ready (hitl_pending, medical_docs, chat_sessions, audit_logs)")
        return True
    except Exception as e:
        logger.exception("init_schema failed: %s", e)
        return False


def run_seed_sql() -> bool:
    pool = get_pool()
    if pool is None:
        return False
    sql_text = _load_sql_file("002_seed_medical_docs.sql")
    if not sql_text:
        return False
    try:
        with pool.connection() as conn:
            conn.execute(sql_text)
        logger.info("Seeded medical_docs via sql/002_seed_medical_docs.sql")
        return True
    except Exception as e:
        logger.exception("run_seed_sql failed: %s", e)
        return False


def upsert_chat_session(
    session_id: str,
    title: str,
    patient_id: str | None = None,
    last_risk: str = "low",
) -> bool:
    pool = get_pool()
    if pool is None:
        return False
    clean_title = (title or "新会话").strip()[:80] or "新会话"
    try:
        with pool.connection() as conn:
            conn.execute(
                """
                INSERT INTO chat_sessions (session_id, title, patient_id, last_risk)
                VALUES (%s, %s, %s, %s)
                ON CONFLICT (session_id) DO UPDATE SET
                    title = CASE
                        WHEN chat_sessions.title = '新会话' OR chat_sessions.title = ''
                        THEN EXCLUDED.title
                        ELSE chat_sessions.title
                    END,
                    patient_id = COALESCE(EXCLUDED.patient_id, chat_sessions.patient_id),
                    last_risk = EXCLUDED.last_risk,
                    updated_at = NOW()
                """,
                (session_id, clean_title, patient_id, last_risk),
            )
        return True
    except Exception as e:
        logger.warning("upsert_chat_session failed: %s", e)
        return False


def list_chat_sessions(limit: int = 50) -> list[dict[str, Any]]:
    pool = get_pool()
    if pool is None:
        return []
    try:
        with pool.connection() as conn:
            rows = conn.execute(
                """
                SELECT session_id, title, patient_id, last_risk, created_at, updated_at
                FROM chat_sessions
                ORDER BY updated_at DESC
                LIMIT %s
                """,
                (limit,),
            ).fetchall()
        return [
            {
                "session_id": r["session_id"],
                "title": r["title"],
                "patient_id": r.get("patient_id"),
                "last_risk": r.get("last_risk") or "low",
                "created_at": str(r.get("created_at") or ""),
                "updated_at": str(r.get("updated_at") or ""),
            }
            for r in (rows or [])
        ]
    except Exception as e:
        logger.warning("list_chat_sessions failed: %s", e)
        return []


def save_audit_log(record: dict[str, Any]) -> bool:
    pool = get_pool()
    if pool is None:
        return False
    try:
        with pool.connection() as conn:
            conn.execute(
                """
                INSERT INTO audit_logs (
                    trace_id, session_id, user_message, agent_path, risk_level,
                    requires_hitl, tool_calls, guardrails, steps, latency_ms, mode, created_at
                )
                VALUES (%s, %s, %s, %s, %s, %s, %s::jsonb, %s::jsonb, %s::jsonb, %s, %s, %s)
                ON CONFLICT (trace_id) DO NOTHING
                """,
                (
                    record["trace_id"],
                    record["session_id"],
                    record["user_message"],
                    record.get("agent_path") or [],
                    str(record.get("risk_level") or "low"),
                    bool(record.get("requires_hitl")),
                    json.dumps(record.get("tool_calls") or [], ensure_ascii=False),
                    json.dumps(record.get("guardrails") or {}, ensure_ascii=False),
                    json.dumps(record.get("steps") or [], ensure_ascii=False),
                    int(record.get("latency_ms") or 0),
                    record.get("mode") or "rule_fallback",
                    record.get("created_at"),
                ),
            )
        return True
    except Exception as e:
        logger.warning("save_audit_log failed: %s", e)
        return False


def list_audit_logs(limit: int = 20) -> list[dict[str, Any]]:
    pool = get_pool()
    if pool is None:
        return []
    try:
        with pool.connection() as conn:
            rows = conn.execute(
                """
                SELECT trace_id, session_id, user_message, agent_path, risk_level,
                       requires_hitl, tool_calls, guardrails, steps, latency_ms, mode, created_at
                FROM audit_logs
                ORDER BY created_at DESC
                LIMIT %s
                """,
                (limit,),
            ).fetchall()
        results: list[dict[str, Any]] = []
        for r in rows or []:
            results.append(
                {
                    "trace_id": r["trace_id"],
                    "session_id": r["session_id"],
                    "user_message": r["user_message"],
                    "agent_path": r.get("agent_path") or [],
                    "risk_level": r.get("risk_level") or "low",
                    "requires_hitl": bool(r.get("requires_hitl")),
                    "tool_calls": r.get("tool_calls") or [],
                    "guardrails": r.get("guardrails") or {},
                    "steps": r.get("steps") or [],
                    "latency_ms": int(r.get("latency_ms") or 0),
                    "mode": r.get("mode") or "rule_fallback",
                    "created_at": (
                        r["created_at"].isoformat()
                        if hasattr(r.get("created_at"), "isoformat")
                        else str(r.get("created_at") or "")
                    ),
                }
            )
        return results
    except Exception as e:
        logger.warning("list_audit_logs failed: %s", e)
        return []


def ping() -> dict[str, Any]:
    info: dict[str, Any] = {"configured": bool(_conninfo()), "ok": False}
    try:
        with db_conn() as conn:
            row = conn.execute("SELECT version() AS v").fetchone()
            info["ok"] = True
            info["version"] = (row or {}).get("v", "")[:80]
            try:
                ext = conn.execute(
                    "SELECT 1 FROM pg_extension WHERE extname = 'vector'"
                ).fetchone()
                info["pgvector"] = bool(ext)
            except Exception:
                info["pgvector"] = False
    except Exception as e:
        info["error"] = str(e)
    return info
