-- Hospital Agent Workbench — Patient Electronic Medical Records & MDT Invitations
-- Safe to run repeatedly on existing PostgreSQL 18 databases.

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
