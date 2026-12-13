-- Hospital Agent Workbench — Phase 2 Migration (RBAC Credentials + HITL SLA & Tool Evidence)
-- Safe to run on top of 001_init_schema.sql (all statements are idempotent)

-- 1. Enrich hitl_pending with SLA deadline, tool evidence, and update timestamp
ALTER TABLE hitl_pending
    ADD COLUMN IF NOT EXISTS sla_deadline TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '15 minutes');
ALTER TABLE hitl_pending
    ADD COLUMN IF NOT EXISTS tool_calls JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE hitl_pending
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_hitl_pending_sla ON hitl_pending (status, sla_deadline ASC);

-- 2. Staff credentials for doctor RBAC (scrypt password hashes; env DOCTOR_PASSCODE overrides when set)
CREATE TABLE IF NOT EXISTS staff_credentials (
    role          TEXT PRIMARY KEY,
    passcode_hash TEXT NOT NULL,
    claimed_by    TEXT NOT NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
