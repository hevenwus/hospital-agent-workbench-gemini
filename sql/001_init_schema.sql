-- Hospital Agent Workbench — PostgreSQL 18 + pgvector Schema Initialization
-- Phase 1: Persistent HITL queue, Hybrid RAG medical_docs, chat_sessions, and audit_logs

CREATE EXTENSION IF NOT EXISTS vector;

-- 1. HITL (Human-in-the-Loop) pending & resolved approval tickets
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

-- 2. Medical Knowledge Base (Hybrid RAG: pgvector HNSW + PostgreSQL keyword GIN)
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

-- 3. Persistent Chat Session Index (paired with LangGraph PostgresSaver thread_id)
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

-- 4. Tamper-evident Execution & Guardrail Audit Logs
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
