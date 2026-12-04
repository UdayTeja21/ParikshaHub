import type { Pool } from 'pg';
import { ensureOutboxTables } from '@parikshahub/shared';

const MIGRATION_001 = `
CREATE TABLE IF NOT EXISTS _migrations (
  name TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS candidate_profiles (
  candidate_id TEXT PRIMARY KEY,
  dob TEXT NOT NULL,
  shift_id TEXT,
  centre_id TEXT
);

CREATE TABLE IF NOT EXISTS upload_batches (
  batch_id TEXT PRIMARY KEY,
  hub_id TEXT NOT NULL,
  shift_id TEXT NOT NULL,
  total_chunks INT NOT NULL,
  received_chunks JSONB NOT NULL DEFAULT '[]'::jsonb,
  status TEXT NOT NULL DEFAULT 'IN_PROGRESS', -- IN_PROGRESS | COMPLETED
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS upload_chunks (
  batch_id TEXT NOT NULL,
  chunk_index INT NOT NULL,
  payload JSONB NOT NULL,
  checksum TEXT NOT NULL,
  PRIMARY KEY (batch_id, chunk_index)
);

CREATE TABLE IF NOT EXISTS attendance_records (
  candidate_id TEXT NOT NULL,
  shift_id TEXT NOT NULL,
  centre_id TEXT NOT NULL,
  status TEXT NOT NULL, -- PRESENT | ABSENT
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (candidate_id, shift_id)
);

CREATE TABLE IF NOT EXISTS answer_sheets (
  sheet_id TEXT PRIMARY KEY,
  candidate_id TEXT NOT NULL UNIQUE,
  shift_id TEXT NOT NULL,
  centre_id TEXT NOT NULL,
  sheet_checksum TEXT NOT NULL UNIQUE,
  sheet_object_key TEXT NOT NULL,
  responses JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'INGESTED', -- INGESTED | NEEDS_REVIEW | CORRUPT | FLAGGED_ABSENT | SCORED
  error_reason TEXT,
  raw_score DOUBLE PRECISION,
  correct_count INT,
  wrong_count INT,
  blank_count INT,
  scored_key_version INT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_sheets_status ON answer_sheets (status, shift_id);

CREATE TABLE IF NOT EXISTS answer_keys (
  shift_id TEXT NOT NULL,
  key_version INT NOT NULL,
  status TEXT NOT NULL, -- PROVISIONAL | FINAL
  reason TEXT NOT NULL DEFAULT 'Initial key',
  questions JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (shift_id, key_version)
);

CREATE TABLE IF NOT EXISTS scoring_runs (
  id TEXT PRIMARY KEY,
  key_version INT NOT NULL,
  status TEXT NOT NULL DEFAULT 'QUEUED',
  total_sheets INT NOT NULL DEFAULT 0,
  scored_sheets INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS normalisation_runs (
  normalisation_version INT PRIMARY KEY,
  key_version INT NOT NULL,
  revision_number INT NOT NULL,
  reason TEXT NOT NULL,
  overall_mean DOUBLE PRECISION NOT NULL,
  overall_std_dev DOUBLE PRECISION NOT NULL,
  shift_stats JSONB NOT NULL,
  computed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS operator_alerts (
  id TEXT PRIMARY KEY,
  alert_type TEXT NOT NULL,
  sheet_id TEXT,
  message TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
`;

export async function runMigrations(pool: Pool): Promise<void> {
  await pool.query(MIGRATION_001);
  await ensureOutboxTables(pool);
  await pool.query(
    `INSERT INTO _migrations (name) VALUES ('001_initial_scoring') ON CONFLICT (name) DO NOTHING`,
  );
}
