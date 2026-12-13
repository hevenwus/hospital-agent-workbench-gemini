-- Hospital Agent Workbench — Phase 3 Compliance, Multi-Agent Handoffs & Immutable Audit
-- Safe to run repeatedly on existing PostgreSQL 18 databases.

ALTER TABLE audit_logs
    ADD COLUMN IF NOT EXISTS pii_redacted_count INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS routing_reason TEXT,
    ADD COLUMN IF NOT EXISTS handoff_summary JSONB NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS prompt_injection_blocked BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS guard_llm_checked BOOLEAN NOT NULL DEFAULT FALSE;

CREATE OR REPLACE FUNCTION prevent_audit_log_mutation()
RETURNS TRIGGER AS $$
BEGIN
    RAISE EXCEPTION 'audit_logs is append-only and immutable (% rejected)', TG_OP;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_audit_logs_immutable ON audit_logs;
CREATE TRIGGER trg_audit_logs_immutable
    BEFORE UPDATE OR DELETE ON audit_logs
    FOR EACH ROW
    EXECUTE FUNCTION prevent_audit_log_mutation();
