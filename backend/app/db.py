"""PostgreSQL 18 + pgvector connection pool, schema bootstrap, and domain persistence helpers."""
from __future__ import annotations

import atexit
import json
import logging
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Generator

from app.config import get_settings

logger = logging.getLogger("hospital-agent.db")

_pool = None
_pool_failed = False

_REPO_ROOT = Path(__file__).resolve().parents[2]
_SQL_DIR = _REPO_ROOT / "sql"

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
    session_id      TEXT PRIMARY KEY,
    title           TEXT NOT NULL,
    patient_id      TEXT,
    last_risk       TEXT NOT NULL DEFAULT 'low',
    handoff_summary JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS handoff_summary JSONB NOT NULL DEFAULT '{}'::jsonb;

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

CREATE TABLE IF NOT EXISTS his_doctor_schedules (
    doctor_id         TEXT PRIMARY KEY,
    name              TEXT NOT NULL,
    title             TEXT NOT NULL,
    department        TEXT NOT NULL,
    specialty         TEXT NOT NULL DEFAULT '',
    schedule          TEXT NOT NULL,
    duty_status       TEXT NOT NULL DEFAULT 'scheduled' CHECK (duty_status IN ('on_duty', 'consulting', 'scheduled')),
    consultation_room TEXT NOT NULL DEFAULT '',
    accepts_mdt       BOOLEAN NOT NULL DEFAULT TRUE,
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS his_department_slots (
    slot_id      TEXT PRIMARY KEY,
    department   TEXT NOT NULL,
    slot_time    TEXT NOT NULL,
    time_period  TEXT NOT NULL DEFAULT '上午',
    total_quota  INTEGER NOT NULL DEFAULT 20 CHECK (total_quota >= 1),
    booked_count INTEGER NOT NULL DEFAULT 0 CHECK (booked_count >= 0),
    is_available BOOLEAN NOT NULL DEFAULT TRUE,
    sort_order   INTEGER NOT NULL DEFAULT 0,
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE his_department_slots ADD COLUMN IF NOT EXISTS time_period TEXT NOT NULL DEFAULT '上午';
ALTER TABLE his_department_slots ADD COLUMN IF NOT EXISTS total_quota INTEGER NOT NULL DEFAULT 20;
ALTER TABLE his_department_slots ADD COLUMN IF NOT EXISTS booked_count INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS his_drug_interactions (
    interaction_id TEXT PRIMARY KEY,
    drug_a         TEXT NOT NULL,
    drug_b         TEXT NOT NULL,
    severity       TEXT NOT NULL DEFAULT 'high',
    description    TEXT NOT NULL,
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS his_insurance_policies (
    policy_id           TEXT PRIMARY KEY,
    insurance_type      TEXT NOT NULL UNIQUE,
    reimbursement_ratio TEXT NOT NULL,
    summary             TEXT NOT NULL,
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS his_appointments (
    idempotency_key TEXT PRIMARY KEY,
    reservation_id  TEXT NOT NULL UNIQUE,
    patient_id      TEXT NOT NULL,
    department      TEXT NOT NULL,
    slot_time       TEXT NOT NULL,
    status          TEXT NOT NULL DEFAULT 'reserved',
    source          TEXT NOT NULL DEFAULT 'his_db',
    reserved_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS eval_cases (
    case_id        TEXT PRIMARY KEY,
    input          TEXT NOT NULL,
    expect_agents  JSONB NOT NULL DEFAULT '[]'::jsonb,
    expect_tools   JSONB NOT NULL DEFAULT '[]'::jsonb,
    expect_risk    TEXT,
    expect_blocked BOOLEAN NOT NULL DEFAULT FALSE,
    expect_hitl    BOOLEAN,
    tags           JSONB NOT NULL DEFAULT '[]'::jsonb,
    sort_order     INTEGER NOT NULL DEFAULT 0
);
"""


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _iso_str(val: Any) -> str | None:
    if val is None:
        return None
    return val.isoformat() if hasattr(val, "isoformat") else str(val)


def _split_sql_statements(sql_text: str) -> list[str]:
    """Split a PostgreSQL .sql script into single statements while preserving $$...$$ blocks."""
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
        logger.warning("DATABASE_URL is not configured; PostgreSQL persistence unavailable.")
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
        atexit.register(close_pool)
        return _pool
    except Exception as e:
        _pool_failed = True
        logger.exception("Failed to create PostgreSQL pool: %s", e)
        return None


def close_pool() -> None:
    """Close PostgreSQL pool cleanly."""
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
        raise RuntimeError("PostgreSQL unavailable (check DATABASE_URL)")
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
    phase5_sql = _load_sql_file("006_his_and_seed_data.sql")
    try:
        with pool.connection() as conn:
            ok = _run_sql_script(conn, sql_text, "init_schema(sql/001_init_schema.sql)")
            if ok and phase2_sql:
                ok = _run_sql_script(conn, phase2_sql, "init_schema(sql/003_phase2_auth_his.sql)")
            if ok and phase3_sql:
                ok = _run_sql_script(conn, phase3_sql, "init_schema(sql/004_phase3_compliance.sql)")
            if ok and phase4_sql:
                ok = _run_sql_script(conn, phase4_sql, "init_schema(sql/005_patient_records_mdt.sql)")
            if ok and phase5_sql:
                ok = _run_sql_script(conn, phase5_sql, "init_schema(sql/006_his_and_seed_data.sql)")
    except Exception as e:
        logger.exception("init_schema failed: %s", e)
        return False
    if ok:
        logger.info("PostgreSQL schema & seed tables ready")
    return ok


def run_seed_sql() -> bool:
    pool = get_pool()
    if pool is None:
        return False

    ok = True
    for fname in ("002_seed_medical_docs.sql", "006_his_and_seed_data.sql"):
        sql_text = _load_sql_file(fname)
        if not sql_text:
            continue
        try:
            with pool.connection() as conn:
                if not _run_sql_script(conn, sql_text, f"run_seed_sql(sql/{fname})"):
                    ok = False
        except Exception as e:
            logger.exception("run_seed_sql(%s) failed: %s", fname, e)
            ok = False
    return ok


# ---------------------------------------------------------------------------
# Staff Credentials
# ---------------------------------------------------------------------------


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


# ---------------------------------------------------------------------------
# Chat Sessions & Audit Logs
# ---------------------------------------------------------------------------


def upsert_chat_session(
    session_id: str,
    title: str,
    patient_id: str | None = None,
    last_risk: str = "low",
    handoff_summary: dict[str, Any] | None = None,
) -> bool:
    pool = get_pool()
    if pool is None:
        return False
    clean_title = (title or "新会话").strip()[:80] or "新会话"
    handoff_json = json.dumps(handoff_summary or {}, ensure_ascii=False)
    try:
        with pool.connection() as conn:
            conn.execute(
                """
                INSERT INTO chat_sessions (session_id, title, patient_id, last_risk, handoff_summary)
                VALUES (%s, %s, %s, %s, %s::jsonb)
                ON CONFLICT (session_id) DO UPDATE SET
                    title = CASE
                        WHEN chat_sessions.title = '新会话' OR chat_sessions.title = ''
                        THEN EXCLUDED.title
                        ELSE chat_sessions.title
                    END,
                    patient_id = COALESCE(EXCLUDED.patient_id, chat_sessions.patient_id),
                    last_risk = EXCLUDED.last_risk,
                    handoff_summary = CASE
                        WHEN EXCLUDED.handoff_summary <> '{}'::jsonb
                        THEN EXCLUDED.handoff_summary
                        ELSE chat_sessions.handoff_summary
                    END,
                    updated_at = NOW()
                """,
                (session_id, clean_title, patient_id, last_risk, handoff_json),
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
                SELECT session_id, title, patient_id, last_risk, handoff_summary, created_at, updated_at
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
                "handoff_summary": r.get("handoff_summary") or {},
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
        return [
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
                "created_at": _iso_str(r.get("created_at")) or "",
            }
            for r in (rows or [])
        ]
    except Exception as e:
        logger.warning("list_audit_logs failed: %s", e)
        return []


def ping() -> dict[str, Any]:
    info: dict[str, Any] = {"configured": bool(_conninfo()), "ok": False, "backend": "postgresql"}
    if not info["configured"]:
        info["error"] = "DATABASE_URL not set"
        return info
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


# ---------------------------------------------------------------------------
# HIS Master Data & Policies (PostgreSQL)
# ---------------------------------------------------------------------------


def list_his_slots_db(department: str | None = None) -> list[dict[str, Any]]:
    dept_q = (department or "").strip()
    pool = get_pool()
    if pool is None:
        return []
    try:
        with pool.connection() as conn:
            rows = conn.execute(
                """
                SELECT slot_id, department, slot_time, time_period, total_quota,
                       booked_count, is_available, sort_order, updated_at
                FROM his_department_slots
                WHERE is_available = TRUE
                ORDER BY department, sort_order ASC, slot_time ASC
                """
            ).fetchall()
        records = [dict(r) for r in (rows or [])]
    except Exception as e:
        logger.warning("list_his_slots_db failed: %s", e)
        return []

    if not dept_q:
        return records
    exact = [r for r in records if r["department"] == dept_q]
    if exact:
        return exact
    return [r for r in records if dept_q in r["department"] or r["department"] in dept_q]


def get_his_slot_load_stats_db(department: str | None = None) -> list[dict[str, Any]]:
    dept_q = (department or "").strip()
    pool = get_pool()
    if pool is None:
        return []
    try:
        with pool.connection() as conn:
            rows = conn.execute(
                """
                SELECT department,
                       time_period,
                       COUNT(*) AS slot_count,
                       COALESCE(SUM(total_quota), 0) AS total_quota,
                       COALESCE(SUM(booked_count), 0) AS booked_count
                FROM his_department_slots
                GROUP BY department, time_period
                ORDER BY department ASC,
                         CASE time_period
                             WHEN '上午' THEN 1
                             WHEN '下午' THEN 2
                             WHEN '24小时' THEN 3
                             ELSE 4
                         END
                """
            ).fetchall()
    except Exception as e:
        logger.warning("get_his_slot_load_stats_db failed: %s", e)
        return []

    stats: list[dict[str, Any]] = []
    for r in rows or []:
        dept = str(r.get("department") or "")
        if dept_q and dept_q != "all" and dept_q != "全部":
            if dept_q != dept and dept_q not in dept and dept not in dept_q:
                continue
        total_q = max(1, int(r.get("total_quota") or 0))
        booked = max(0, min(total_q, int(r.get("booked_count") or 0)))
        remaining = max(0, total_q - booked)
        rate = round((booked / total_q) * 100.0, 1)
        stats.append(
            {
                "department": dept,
                "time_period": str(r.get("time_period") or "上午"),
                "slot_count": int(r.get("slot_count") or 0),
                "total_quota": total_q,
                "booked_count": booked,
                "remaining_quota": remaining,
                "registration_rate": rate,
            }
        )
    return stats


def list_his_doctors_db(
    *,
    doctor_name: str | None = None,
    department: str | None = None,
    status: str | None = None,
) -> list[dict[str, Any]]:
    doc_q = (doctor_name or "").strip()
    dept_q = (department or "").strip()
    status_q = (status or "").strip()

    pool = get_pool()
    if pool is None:
        return []
    try:
        with pool.connection() as conn:
            rows = conn.execute(
                """
                SELECT doctor_id, name, title, department, specialty, schedule,
                       duty_status, consultation_room, accepts_mdt, updated_at
                FROM his_doctor_schedules
                ORDER BY doctor_id ASC
                """
            ).fetchall()
        records = [
            {
                "doctor_id": r["doctor_id"],
                "name": r["name"],
                "title": r["title"],
                "department": r["department"],
                "specialty": r.get("specialty") or "",
                "schedule": r["schedule"],
                "duty_status": r.get("duty_status") or "scheduled",
                "consultation_room": r.get("consultation_room") or "",
                "accepts_mdt": bool(r.get("accepts_mdt")),
                "updated_at": _iso_str(r.get("updated_at")) or _now_iso(),
            }
            for r in (rows or [])
        ]
    except Exception as e:
        logger.warning("list_his_doctors_db failed: %s", e)
        return []

    filtered: list[dict[str, Any]] = []
    for r in records:
        if doc_q and doc_q not in r["name"]:
            continue
        if (
            dept_q
            and dept_q != "全部"
            and dept_q not in r["department"]
            and r["department"] not in dept_q
        ):
            continue
        if status_q and status_q != "all" and r["duty_status"] != status_q:
            continue
        filtered.append(r)

    priority = {"on_duty": 0, "consulting": 1, "scheduled": 2}
    filtered.sort(key=lambda r: (priority.get(r["duty_status"], 9), r["doctor_id"]))
    return filtered


def update_his_doctor_status_db(
    doctor_id: str,
    *,
    duty_status: str,
    consultation_room: str | None = None,
) -> dict[str, Any] | None:
    clean_room = (consultation_room or "").strip() or None
    now_iso = _now_iso()
    pool = get_pool()
    if pool is None:
        return None
    try:
        with pool.connection() as conn:
            row = conn.execute(
                """
                UPDATE his_doctor_schedules
                SET duty_status = %s,
                    consultation_room = COALESCE(%s, consultation_room),
                    updated_at = NOW()
                WHERE doctor_id = %s
                RETURNING doctor_id, name, title, department, specialty, schedule,
                          duty_status, consultation_room, accepts_mdt, updated_at
                """,
                (duty_status, clean_room, doctor_id),
            ).fetchone()
        if not row:
            return None
        return {
            "doctor_id": row["doctor_id"],
            "name": row["name"],
            "title": row["title"],
            "department": row["department"],
            "specialty": row.get("specialty") or "",
            "schedule": row["schedule"],
            "duty_status": row.get("duty_status") or "scheduled",
            "consultation_room": row.get("consultation_room") or "",
            "accepts_mdt": bool(row.get("accepts_mdt")),
            "updated_at": _iso_str(row.get("updated_at")) or now_iso,
        }
    except Exception as e:
        logger.warning("update_his_doctor_status_db failed: %s", e)
        return None


def list_his_drug_interactions_db() -> list[dict[str, Any]]:
    pool = get_pool()
    if pool is None:
        return []
    try:
        with pool.connection() as conn:
            rows = conn.execute(
                """
                SELECT interaction_id, drug_a, drug_b, severity, description, updated_at
                FROM his_drug_interactions
                ORDER BY interaction_id ASC
                """
            ).fetchall()
        return [dict(r) for r in (rows or [])]
    except Exception as e:
        logger.warning("list_his_drug_interactions_db failed: %s", e)
        return []


def find_his_drug_interaction_db(drug_a: str, drug_b: str) -> dict[str, Any] | None:
    a, b = drug_a.strip(), drug_b.strip()
    for row in list_his_drug_interactions_db():
        d1, d2 = str(row["drug_a"]), str(row["drug_b"])
        if (d1 in a and d2 in b) or (d2 in a and d1 in b):
            return row
    return None


def list_his_known_drugs_db() -> list[str]:
    drugs: list[str] = []
    seen: set[str] = set()
    for row in list_his_drug_interactions_db():
        for key in ("drug_a", "drug_b"):
            name = str(row.get(key) or "").strip()
            if name and name not in seen:
                seen.add(name)
                drugs.append(name)
    return drugs


def list_his_insurance_policies_db() -> list[dict[str, Any]]:
    pool = get_pool()
    if pool is None:
        return []
    try:
        with pool.connection() as conn:
            rows = conn.execute(
                """
                SELECT policy_id, insurance_type, reimbursement_ratio, summary, updated_at
                FROM his_insurance_policies
                ORDER BY policy_id ASC
                """
            ).fetchall()
        return [dict(r) for r in (rows or [])]
    except Exception as e:
        logger.warning("list_his_insurance_policies_db failed: %s", e)
        return []


def get_his_insurance_policy_db(insurance_type: str) -> dict[str, Any] | None:
    target = insurance_type.strip()
    for row in list_his_insurance_policies_db():
        if row.get("insurance_type") == target:
            return row
    return None


def get_his_appointment_by_key_db(idempotency_key: str) -> dict[str, Any] | None:
    pool = get_pool()
    if pool is None:
        return None
    try:
        with pool.connection() as conn:
            row = conn.execute(
                """
                SELECT idempotency_key, reservation_id, patient_id, department,
                       slot_time, status, source, reserved_at
                FROM his_appointments
                WHERE idempotency_key = %s
                """,
                (idempotency_key,),
            ).fetchone()
        if not row:
            return None
        return {
            "reservation_id": row["reservation_id"],
            "patient_id": row["patient_id"],
            "department": row["department"],
            "slot": row["slot_time"],
            "status": row["status"],
            "idempotency_key": row["idempotency_key"],
            "reserved_at": _iso_str(row.get("reserved_at")) or "",
            "source": row.get("source") or "his_db",
        }
    except Exception as e:
        logger.warning("get_his_appointment_by_key_db failed: %s", e)
        return None


def save_his_appointment_db(record: dict[str, Any]) -> bool:
    pool = get_pool()
    if pool is None:
        return False
    try:
        with pool.connection() as conn:
            inserted = conn.execute(
                """
                INSERT INTO his_appointments (
                    idempotency_key, reservation_id, patient_id, department,
                    slot_time, status, source, reserved_at
                )
                VALUES (%s, %s, %s, %s, %s, %s, %s, COALESCE(%s::timestamptz, NOW()))
                ON CONFLICT (idempotency_key) DO NOTHING
                RETURNING idempotency_key
                """,
                (
                    record["idempotency_key"],
                    record["reservation_id"],
                    record["patient_id"],
                    record["department"],
                    record["slot"],
                    record.get("status") or "reserved",
                    record.get("source") or "his_db",
                    record.get("reserved_at"),
                ),
            ).fetchone()
            if inserted:
                conn.execute(
                    """
                    UPDATE his_department_slots
                    SET booked_count = LEAST(total_quota, booked_count + 1),
                        is_available = (booked_count + 1 < total_quota),
                        updated_at = NOW()
                    WHERE department = %s AND slot_time = %s
                    """,
                    (record["department"], record["slot"]),
                )
        return True
    except Exception as e:
        logger.warning("save_his_appointment_db failed: %s", e)
        return False


# ---------------------------------------------------------------------------
# Eval Cases & Medical Docs (PostgreSQL)
# ---------------------------------------------------------------------------


def list_eval_cases_db() -> list[dict[str, Any]]:
    pool = get_pool()
    if pool is None:
        return []
    try:
        with pool.connection() as conn:
            rows = conn.execute(
                """
                SELECT case_id, input, expect_agents, expect_tools, expect_risk,
                       expect_blocked, expect_hitl, tags
                FROM eval_cases
                ORDER BY sort_order ASC, case_id ASC
                """
            ).fetchall()
        return [
            {
                "id": r["case_id"],
                "input": r["input"],
                "expect_agents": list(r.get("expect_agents") or []),
                "expect_tools": list(r.get("expect_tools") or []),
                "expect_risk": r.get("expect_risk"),
                "expect_blocked": bool(r.get("expect_blocked")),
                "expect_hitl": r.get("expect_hitl"),
                "tags": list(r.get("tags") or []),
            }
            for r in (rows or [])
        ]
    except Exception as e:
        logger.warning("list_eval_cases_db failed: %s", e)
        return []


def list_medical_docs_db() -> list[dict[str, Any]]:
    pool = get_pool()
    if pool is None:
        return []
    try:
        with pool.connection() as conn:
            rows = conn.execute(
                """
                SELECT id, content, category, keywords, source, version
                FROM medical_docs
                ORDER BY id ASC
                """
            ).fetchall()
        return [
            {
                "id": r["id"],
                "content": r["content"],
                "category": r.get("category") or "general",
                "keywords": list(r.get("keywords") or []),
                "source": r.get("source") or "院内临床知识库",
                "version": r.get("version") or "2026.1",
            }
            for r in (rows or [])
        ]
    except Exception as e:
        logger.warning("list_medical_docs_db failed: %s", e)
        return []


# ---------------------------------------------------------------------------
# Patient Records (PostgreSQL)
# ---------------------------------------------------------------------------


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
        return [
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
                "created_at": _iso_str(r.get("created_at")) or "",
                "updated_at": _iso_str(r.get("updated_at")) or "",
            }
            for r in (rows or [])
        ]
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


# ---------------------------------------------------------------------------
# MDT Consultation Invitations (PostgreSQL)
# ---------------------------------------------------------------------------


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
        return [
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
            for r in (rows or [])
        ]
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
