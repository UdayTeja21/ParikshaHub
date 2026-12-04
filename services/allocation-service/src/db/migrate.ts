import type { Pool } from 'pg';
import { ensureOutboxTables } from '@parikshahub/shared';

const MIGRATION_001 = `
CREATE TABLE IF NOT EXISTS _migrations (
  name TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS centres (
  centre_id TEXT NOT NULL,
  shift_id TEXT NOT NULL,
  centre_name TEXT NOT NULL,
  district_id TEXT NOT NULL,
  total_capacity INT NOT NULL,
  ground_floor_capacity INT NOT NULL,
  scribe_capacity INT NOT NULL,
  is_cancelled BOOLEAN NOT NULL DEFAULT FALSE,
  PRIMARY KEY (centre_id, shift_id)
);

CREATE TABLE IF NOT EXISTS candidate_snapshots (
  candidate_id TEXT PRIMARY KEY,
  application_id TEXT NOT NULL,
  name TEXT NOT NULL,
  dob TEXT NOT NULL,
  district_prefs JSONB NOT NULL,
  needs_ground_floor BOOLEAN NOT NULL DEFAULT FALSE,
  needs_scribe BOOLEAN NOT NULL DEFAULT FALSE,
  photo_object_key TEXT NOT NULL,
  fee_settled BOOLEAN NOT NULL DEFAULT FALSE,
  submitted_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS allocations (
  candidate_id TEXT PRIMARY KEY,
  application_id TEXT NOT NULL,
  roll_number TEXT NOT NULL UNIQUE,
  centre_id TEXT NOT NULL,
  centre_name TEXT NOT NULL,
  district_id TEXT NOT NULL,
  shift_id TEXT NOT NULL,
  ground_floor BOOLEAN NOT NULL DEFAULT FALSE,
  scribe_assigned BOOLEAN NOT NULL DEFAULT FALSE,
  seat_number INT NOT NULL,
  allocation_version INT NOT NULL DEFAULT 1,
  allocated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (centre_id, shift_id, seat_number)
);
CREATE INDEX IF NOT EXISTS idx_alloc_centre ON allocations (centre_id, shift_id);

CREATE TABLE IF NOT EXISTS admit_cards (
  candidate_id TEXT NOT NULL,
  card_version INT NOT NULL,
  roll_number TEXT NOT NULL,
  centre_id TEXT NOT NULL,
  centre_name TEXT NOT NULL,
  shift_id TEXT NOT NULL,
  photo_object_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'QUEUED', -- QUEUED | VALID | INVALID
  invalidation_reason TEXT,
  pdf_object_key TEXT,
  qr_token TEXT,
  generated_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (candidate_id, card_version)
);
CREATE INDEX IF NOT EXISTS idx_admit_status ON admit_cards (candidate_id, status);

CREATE TABLE IF NOT EXISTS allocation_runs (
  id TEXT PRIMARY KEY,
  run_type TEXT NOT NULL, -- FULL | REALLOCATE
  status TEXT NOT NULL DEFAULT 'QUEUED', -- QUEUED | RUNNING | COMPLETED | FAILED
  total_candidates INT NOT NULL DEFAULT 0,
  processed_candidates INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);
`;

export async function runMigrations(pool: Pool): Promise<void> {
  await pool.query(MIGRATION_001);
  await ensureOutboxTables(pool);
  await pool.query(
    `INSERT INTO _migrations (name) VALUES ('001_initial_allocation') ON CONFLICT (name) DO NOTHING`,
  );
}
