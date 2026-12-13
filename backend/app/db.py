"""PostgreSQL connection pool and business tables (HITL / knowledge / sessions / audit)."""
from __future__ import annotations

import atexit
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
    token        TEXT PRIMARY KEY,
    session_id   TEXT NOT NULL,
    message      TEXT NOT NULL,
    draft_reply  TEXT NOT NULL,
    agent_path   TEXT[] NOT NULL DEFAULT '{}',
    risk_level   TEXT NOT NULL DEFAULT 'high',
    tool_calls   JSONB NOT NULL DEFAULT '[]'::jsonb,
    sla_deadline TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '15 minutes'),
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    resolved_at  TIMESTAMPTZ,
    status       TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'modified')),
    doctor_id    TEXT,
    note         TEXT
);

ALTER TABLE hitl_pending ADD COLUMN IF NOT EXISTS sla_deadline TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '15 minutes');
ALTER TABLE hitl_pending ADD COLUMN IF NOT EXISTS tool_calls JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE hitl_pending ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_hitl_pending_status ON hitl_pending (status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_hitl_pending_session ON hitl_pending (session_id);
CREATE INDEX IF NOT EXISTS idx_hitl_pending_sla ON hitl_pending (status, sla_deadline ASC);

CREATE TABLE IF NOT EXISTS staff_credentials (
    role          TEXT PRIMARY KEY,
    passcode_hash TEXT NOT NULL,
    claimed_by    TEXT NOT NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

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

ALTER TABLE medical_docs ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT '院内临床知识库';
ALTER TABLE medical_docs ADD COLUMN IF NOT EXISTS version TEXT NOT NULL DEFAULT '2026.1';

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
    trace_id                 TEXT PRIMARY KEY,
    session_id               TEXT NOT NULL,
    user_message             TEXT NOT NULL,
    agent_path               TEXT[] NOT NULL DEFAULT '{}',
    risk_level               TEXT NOT NULL DEFAULT 'low',
    requires_hitl            BOOLEAN NOT NULL DEFAULT FALSE,
    tool_calls               JSONB NOT NULL DEFAULT '[]'::jsonb,
    guardrails               JSONB NOT NULL DEFAULT '{}'::jsonb,
    steps                    JSONB NOT NULL DEFAULT '[]'::jsonb,
    latency_ms               INTEGER NOT NULL DEFAULT 0,
    mode                     TEXT NOT NULL DEFAULT 'rule_fallback',
    pii_redacted_count       INTEGER NOT NULL DEFAULT 0,
    routing_reason           TEXT,
    handoff_summary          JSONB NOT NULL DEFAULT '{}'::jsonb,
    prompt_injection_blocked BOOLEAN NOT NULL DEFAULT FALSE,
    guard_llm_checked        BOOLEAN NOT NULL DEFAULT FALSE,
    created_at               TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS pii_redacted_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS routing_reason TEXT;
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS handoff_summary JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS prompt_injection_blocked BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS guard_llm_checked BOOLEAN NOT NULL DEFAULT FALSE;

CREATE INDEX IF NOT EXISTS idx_audit_logs_session ON audit_logs (session_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_risk ON audit_logs (risk_level);

CREATE TABLE IF NOT EXISTS patient_records (
    patient_id       TEXT PRIMARY KEY,
    mrn              TEXT NOT NULL UNIQUE,
    name             TEXT NOT NULL,
    gender           TEXT NOT NULL DEFAULT '未知',
    age              INTEGER NOT NULL DEFAULT 0,
    medical_history  TEXT[] NOT NULL DEFAULT '{}',
    allergies        TEXT[] NOT NULL DEFAULT '{}',
    visits           JSONB NOT NULL DEFAULT '[]'::jsonb,
    notes            TEXT,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_patient_records_mrn ON patient_records (mrn);
CREATE INDEX IF NOT EXISTS idx_patient_records_updated ON patient_records (updated_at DESC);

CREATE TABLE IF NOT EXISTS mdt_invitations (
    invite_id            TEXT PRIMARY KEY,
    doctor_id            TEXT NOT NULL,
    doctor_name          TEXT NOT NULL,
    doctor_title         TEXT NOT NULL DEFAULT '',
    department           TEXT NOT NULL,
    consultation_room    TEXT NOT NULL DEFAULT '',
    patient_id           TEXT,
    patient_summary      TEXT NOT NULL,
    reason               TEXT NOT NULL,
    urgency              TEXT NOT NULL DEFAULT 'urgent' CHECK (urgency IN ('routine', 'urgent', 'emergency')),
    status               TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'completed', 'declined')),
    invited_by           TEXT NOT NULL DEFAULT '工作台分诊台',
    responded_at         TIMESTAMPTZ,
    completed_at         TIMESTAMPTZ,
    response_seconds     INTEGER,
    consultation_minutes TEXT NOT NULL DEFAULT '',
    minutes_author       TEXT,
    minutes_updated_at   TIMESTAMPTZ,
    timeline             JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE mdt_invitations ADD COLUMN IF NOT EXISTS responded_at TIMESTAMPTZ;
ALTER TABLE mdt_invitations ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ;
ALTER TABLE mdt_invitations ADD COLUMN IF NOT EXISTS response_seconds INTEGER;
ALTER TABLE mdt_invitations ADD COLUMN IF NOT EXISTS consultation_minutes TEXT NOT NULL DEFAULT '';
ALTER TABLE mdt_invitations ADD COLUMN IF NOT EXISTS minutes_author TEXT;
ALTER TABLE mdt_invitations ADD COLUMN IF NOT EXISTS minutes_updated_at TIMESTAMPTZ;
ALTER TABLE mdt_invitations ADD COLUMN IF NOT EXISTS timeline JSONB NOT NULL DEFAULT '[]'::jsonb;

CREATE INDEX IF NOT EXISTS idx_mdt_invitations_created ON mdt_invitations (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_mdt_invitations_doctor ON mdt_invitations (doctor_id, created_at DESC);
"""


def _split_sql_statements(sql_text: str) -> list[str]:
    """Split a .sql script into single statements.

    The PostgreSQL extended/prepared protocol accepts exactly one command per
    query, so schema scripts must be executed statement by statement. This
    splitter is aware of line/block comments, quoted strings and dollar-quoted
    bodies (used by PL/pgSQL functions), so ``;`` inside them is handled.
    """
    statements: list[str] = []
    buf: list[str] = []
    i, n = 0, len(sql_text)
    dollar_tag: str | None = None

    while i < n:
        ch = sql_text[i]

        if dollar_tag is not None:
            if sql_text.startswith(dollar_tag, i):
                buf.append(dollar_tag)
                i += len(dollar_tag)
                dollar_tag = None
            else:
                buf.append(ch)
                i += 1
            continue

        two = sql_text[i : i + 2]
        if two == "--":
            j = sql_text.find("\n", i)
            i = n if j == -1 else j + 1
            buf.append("\n")
            continue
        if two == "/*":
            j = sql_text.find("*/", i + 2)
            i = n if j == -1 else j + 2
            buf.append(" ")
            continue

        if ch in ("'", '"'):
            quote = ch
            j = i + 1
            while j < n:
                if sql_text[j] == quote:
                    if j + 1 < n and sql_text[j + 1] == quote:
                        j += 2
                        continue
                    j += 1
                    break
                j += 1
            buf.append(sql_text[i:j])
            i = j
            continue

        if ch == "$":
            j = i + 1
            while j < n and (sql_text[j].isalnum() or sql_text[j] == "_"):
                j += 1
            if j < n and sql_text[j] == "$":
                dollar_tag = sql_text[i : j + 1]
                buf.append(dollar_tag)
                i = j + 1
                continue

        if ch == ";":
            stmt = "".join(buf).strip()
            if stmt:
                statements.append(stmt)
            buf = []
            i += 1
            continue

        buf.append(ch)
        i += 1

    tail = "".join(buf).strip()
    if tail:
        statements.append(tail)
    return statements


def _run_sql_script(conn: Any, sql_text: str, label: str) -> bool:
    """Execute a multi-statement SQL script one statement at a time.

    ``prepare=False`` forces the simple/extended protocol without a prepared
    statement, which is what makes multi-statement scripts legal here.
    """
    statements = _split_sql_statements(sql_text)
    failures: list[str] = []
    for idx, stmt in enumerate(statements, 1):
        preview = " ".join(stmt.split())[:120]
        try:
            conn.execute(stmt, prepare=False)
        except Exception as e:
            logger.error("%s: statement #%d failed: %s | %s", label, idx, e, preview)
            failures.append(f"#{idx} {preview}")
    if failures:
        logger.error("%s: %d/%d statement(s) failed", label, len(failures), len(statements))
        return False
    logger.debug("%s: %d statement(s) executed", label, len(statements))
    return True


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
                # Cached plans are unusable against multi-statement scripts;
                # schema/seed scripts therefore run with prepare=False (see
                # _run_sql_script).
                "prepare_threshold": 0,
            },
            open=True,
        )
        logger.info("PostgreSQL connection pool ready")
        atexit.register(close_pool)
        return _pool
    except Exception as e:
        _pool_failed = True
        logger.exception("Failed to create pool: %s", e)
        return None


def close_pool() -> None:
    """Close the pool explicitly (avoids PythonFinalizationError at shutdown)."""
    global _pool
    pool, _pool = _pool, None
    if pool is not None:
        try:
            pool.close()
            logger.info("PostgreSQL connection pool closed")
        except Exception as e:  # pragma: no cover - best effort
            logger.debug("close_pool: %s", e)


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
    phase2_sql = _load_sql_file("003_phase2_auth_his.sql")
    phase3_sql = _load_sql_file("004_phase3_compliance.sql")
    phase4_sql = _load_sql_file("005_patient_records_mdt.sql")
    try:
        with pool.connection() as conn:
            ok = _run_sql_script(conn, sql_text, "init_schema(sql/001_init_schema.sql)")
            if ok and phase2_sql:
                ok = _run_sql_script(conn, phase2_sql, "init_schema(sql/003_phase2_auth_his.sql)")
            if ok and phase3_sql:
                ok = _run_sql_script(conn, phase3_sql, "init_schema(sql/004_phase3_compliance.sql)")
            if ok and phase4_sql:
                ok = _run_sql_script(conn, phase4_sql, "init_schema(sql/005_patient_records_mdt.sql)")
    except Exception as e:
        logger.exception("init_schema failed: %s", e)
        return False
    if ok:
        logger.info(
            "Schema ready (hitl_pending, staff_credentials, medical_docs, chat_sessions, audit_logs, patient_records, mdt_invitations)"
        )
    return ok


def get_staff_credential(role: str = "doctor") -> dict[str, Any] | None:
    pool = get_pool()
    if pool is None:
        return None
    try:
        with pool.connection() as conn:
            row = conn.execute(
                """
                SELECT role, passcode_hash, claimed_by, created_at, updated_at
                FROM staff_credentials
                WHERE role = %s
                """,
                (role,),
            ).fetchone()
        return dict(row) if row else None
    except Exception as e:
        logger.warning("get_staff_credential failed: %s", e)
        return None


def claim_staff_credential(role: str, passcode_hash: str, claimed_by: str) -> bool:
    pool = get_pool()
    if pool is None:
        return False
    try:
        with pool.connection() as conn:
            row = conn.execute(
                """
                INSERT INTO staff_credentials (role, passcode_hash, claimed_by)
                VALUES (%s, %s, %s)
                ON CONFLICT (role) DO NOTHING
                RETURNING role
                """,
                (role, passcode_hash, claimed_by),
            ).fetchone()
        return bool(row)
    except Exception as e:
        logger.warning("claim_staff_credential failed: %s", e)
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
            ok = _run_sql_script(conn, sql_text, "run_seed_sql(sql/002_seed_medical_docs.sql)")
    except Exception as e:
        logger.exception("run_seed_sql failed: %s", e)
        return False
    if ok:
        logger.info("Seeded medical_docs via sql/002_seed_medical_docs.sql")
    return ok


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
    guardrails_obj = record.get("guardrails") or {}
    try:
        with pool.connection() as conn:
            conn.execute(
                """
                INSERT INTO audit_logs (
                    trace_id, session_id, user_message, agent_path, risk_level,
                    requires_hitl, tool_calls, guardrails, steps, latency_ms, mode,
                    pii_redacted_count, routing_reason, handoff_summary,
                    prompt_injection_blocked, guard_llm_checked, created_at
                )
                VALUES (
                    %s, %s, %s, %s, %s, %s, %s::jsonb, %s::jsonb, %s::jsonb, %s, %s,
                    %s, %s, %s::jsonb, %s, %s, COALESCE(%s, NOW())
                )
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
                    json.dumps(guardrails_obj, ensure_ascii=False),
                    json.dumps(record.get("steps") or [], ensure_ascii=False),
                    int(record.get("latency_ms") or 0),
                    record.get("mode") or "rule_fallback",
                    int(guardrails_obj.get("pii_redacted_count") or 0),
                    record.get("routing_reason"),
                    json.dumps(record.get("handoff_summary") or {}, ensure_ascii=False),
                    bool(guardrails_obj.get("prompt_injection_blocked")),
                    bool(guardrails_obj.get("guard_llm_checked")),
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
                       requires_hitl, tool_calls, guardrails, steps, latency_ms, mode,
                       pii_redacted_count, routing_reason, handoff_summary,
                       prompt_injection_blocked, guard_llm_checked, created_at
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
                    "routing_reason": r.get("routing_reason"),
                    "handoff_summary": r.get("handoff_summary") or {},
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


def list_patient_records_db(limit: int = 100) -> list[dict[str, Any]]:
    pool = get_pool()
    if pool is None:
        return []
    try:
        with pool.connection() as conn:
            rows = conn.execute(
                """
                SELECT patient_id, mrn, name, gender, age, medical_history,
                       allergies, visits, notes, created_at, updated_at
                FROM patient_records
                ORDER BY updated_at DESC
                LIMIT %s
                """,
                (limit,),
            ).fetchall()
        results: list[dict[str, Any]] = []
        for r in rows or []:
            results.append(
                {
                    "patient_id": r["patient_id"],
                    "mrn": r["mrn"],
                    "name": r["name"],
                    "gender": r.get("gender") or "未知",
                    "age": int(r.get("age") or 0),
                    "medical_history": list(r.get("medical_history") or []),
                    "allergies": list(r.get("allergies") or []),
                    "visits": list(r.get("visits") or []),
                    "notes": r.get("notes"),
                    "created_at": (
                        r["created_at"].isoformat()
                        if hasattr(r.get("created_at"), "isoformat")
                        else str(r.get("created_at") or "")
                    ),
                    "updated_at": (
                        r["updated_at"].isoformat()
                        if hasattr(r.get("updated_at"), "isoformat")
                        else str(r.get("updated_at") or "")
                    ),
                }
            )
        return results
    except Exception as e:
        logger.warning("list_patient_records_db failed: %s", e)
        return []


def upsert_patient_record_db(record: dict[str, Any]) -> bool:
    pool = get_pool()
    if pool is None:
        return False
    try:
        with pool.connection() as conn:
            conn.execute(
                """
                INSERT INTO patient_records (
                    patient_id, mrn, name, gender, age,
                    medical_history, allergies, visits, notes
                )
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s::jsonb, %s)
                ON CONFLICT (patient_id) DO UPDATE SET
                    mrn = EXCLUDED.mrn,
                    name = EXCLUDED.name,
                    gender = EXCLUDED.gender,
                    age = EXCLUDED.age,
                    medical_history = EXCLUDED.medical_history,
                    allergies = EXCLUDED.allergies,
                    visits = EXCLUDED.visits,
                    notes = EXCLUDED.notes,
                    updated_at = NOW()
                """,
                (
                    record["patient_id"],
                    record["mrn"],
                    record["name"],
                    record.get("gender") or "未知",
                    int(record.get("age") or 0),
                    list(record.get("medical_history") or []),
                    list(record.get("allergies") or []),
                    json.dumps(record.get("visits") or [], ensure_ascii=False),
                    record.get("notes"),
                ),
            )
        return True
    except Exception as e:
        logger.warning("upsert_patient_record_db failed: %s", e)
        return False


def _iso_str(val: Any) -> str | None:
    if val is None:
        return None
    return val.isoformat() if hasattr(val, "isoformat") else str(val)


def list_mdt_invitations_db(limit: int = 50) -> list[dict[str, Any]]:
    pool = get_pool()
    if pool is None:
        return []
    try:
        with pool.connection() as conn:
            rows = conn.execute(
                """
                SELECT invite_id, doctor_id, doctor_name, doctor_title, department,
                       consultation_room, patient_id, patient_summary, reason,
                       urgency, status, invited_by, responded_at, completed_at,
                       response_seconds, consultation_minutes, minutes_author,
                       minutes_updated_at, timeline, created_at, updated_at
                FROM mdt_invitations
                ORDER BY created_at DESC
                LIMIT %s
                """,
                (limit,),
            ).fetchall()
        results: list[dict[str, Any]] = []
        for r in rows or []:
            results.append(
                {
                    "invite_id": r["invite_id"],
                    "doctor_id": r["doctor_id"],
                    "doctor_name": r["doctor_name"],
                    "doctor_title": r.get("doctor_title") or "",
                    "department": r["department"],
                    "consultation_room": r.get("consultation_room") or "",
                    "patient_id": r.get("patient_id"),
                    "patient_summary": r["patient_summary"],
                    "reason": r["reason"],
                    "urgency": r.get("urgency") or "urgent",
                    "status": r.get("status") or "pending",
                    "invited_by": r.get("invited_by") or "工作台分诊台",
                    "responded_at": _iso_str(r.get("responded_at")),
                    "completed_at": _iso_str(r.get("completed_at")),
                    "response_seconds": r.get("response_seconds"),
                    "consultation_minutes": r.get("consultation_minutes") or "",
                    "minutes_author": r.get("minutes_author"),
                    "minutes_updated_at": _iso_str(r.get("minutes_updated_at")),
                    "timeline": list(r.get("timeline") or []),
                    "created_at": _iso_str(r.get("created_at")) or "",
                    "updated_at": _iso_str(r.get("updated_at")) or "",
                }
            )
        return results
    except Exception as e:
        logger.warning("list_mdt_invitations_db failed: %s", e)
        return []


def upsert_mdt_invitation_db(record: dict[str, Any]) -> bool:
    pool = get_pool()
    if pool is None:
        return False
    try:
        with pool.connection() as conn:
            conn.execute(
                """
                INSERT INTO mdt_invitations (
                    invite_id, doctor_id, doctor_name, doctor_title, department,
                    consultation_room, patient_id, patient_summary, reason,
                    urgency, status, invited_by, responded_at, completed_at,
                    response_seconds, consultation_minutes, minutes_author,
                    minutes_updated_at, timeline
                )
                VALUES (
                    %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s,
                    %s::timestamptz, %s::timestamptz, %s, %s, %s, %s::timestamptz, %s::jsonb
                )
                ON CONFLICT (invite_id) DO UPDATE SET
                    status = EXCLUDED.status,
                    responded_at = EXCLUDED.responded_at,
                    completed_at = EXCLUDED.completed_at,
                    response_seconds = EXCLUDED.response_seconds,
                    consultation_minutes = EXCLUDED.consultation_minutes,
                    minutes_author = EXCLUDED.minutes_author,
                    minutes_updated_at = EXCLUDED.minutes_updated_at,
                    timeline = EXCLUDED.timeline,
                    updated_at = NOW()
                """,
                (
                    record["invite_id"],
                    record["doctor_id"],
                    record["doctor_name"],
                    record.get("doctor_title") or "",
                    record["department"],
                    record.get("consultation_room") or "",
                    record.get("patient_id"),
                    record["patient_summary"],
                    record["reason"],
                    record.get("urgency") or "urgent",
                    record.get("status") or "pending",
                    record.get("invited_by") or "工作台分诊台",
                    record.get("responded_at"),
                    record.get("completed_at"),
                    record.get("response_seconds"),
                    record.get("consultation_minutes") or "",
                    record.get("minutes_author"),
                    record.get("minutes_updated_at"),
                    json.dumps(record.get("timeline") or [], ensure_ascii=False),
                ),
            )
        return True
    except Exception as e:
        logger.warning("upsert_mdt_invitation_db failed: %s", e)
        return False

