import type { Pool } from 'pg';
import { ensureOutboxTables } from '@parikshahub/shared';

const MIGRATION_001 = `
CREATE TABLE IF NOT EXISTS _migrations (
  name TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS admit_card_read_model (
  candidate_id TEXT NOT NULL,
  card_version INT NOT NULL,
  roll_number TEXT NOT NULL,
  centre_id TEXT NOT NULL,
  centre_name TEXT NOT NULL,
  shift_id TEXT NOT NULL,
  qr_token TEXT NOT NULL,
  status TEXT NOT NULL, -- VALID | INVALID
  invalidation_reason TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (candidate_id, card_version)
);
CREATE INDEX IF NOT EXISTS idx_qr_token ON admit_card_read_model (qr_token);

CREATE TABLE IF NOT EXISTS result_event_history (
  event_id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  revision_number INT NOT NULL,
  payload JSONB NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS result_revisions (
  revision_number INT PRIMARY KEY,
  publication_id TEXT,
  reason TEXT NOT NULL,
  key_version INT NOT NULL,
  normalisation_version INT NOT NULL,
  published_at TIMESTAMPTZ,
  notifications_enqueued BOOLEAN NOT NULL DEFAULT FALSE,
  notifications_cursor TEXT NOT NULL DEFAULT '',
  received_batches INT NOT NULL DEFAULT 0,
  total_batches INT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE result_revisions ADD COLUMN IF NOT EXISTS notifications_cursor TEXT NOT NULL DEFAULT '';
ALTER TABLE result_revisions ADD COLUMN IF NOT EXISTS received_batches INT NOT NULL DEFAULT 0;
ALTER TABLE result_revisions ADD COLUMN IF NOT EXISTS total_batches INT NOT NULL DEFAULT 1;

CREATE TABLE IF NOT EXISTS candidate_result_revisions (
  candidate_id TEXT NOT NULL,
  revision_number INT NOT NULL,
  shift_id TEXT NOT NULL,
  sheet_id TEXT NOT NULL,
  sheet_object_key TEXT NOT NULL,
  key_version INT NOT NULL,
  normalisation_version INT NOT NULL,
  raw_score DOUBLE PRECISION NOT NULL,
  normalised_score DOUBLE PRECISION NOT NULL,
  correct_count INT NOT NULL,
  wrong_count INT NOT NULL,
  blank_count INT NOT NULL,
  dob TEXT NOT NULL,
  rank INT NOT NULL,
  marks_diff JSONB NOT NULL DEFAULT '[]'::jsonb,
  PRIMARY KEY (candidate_id, revision_number)
);
CREATE INDEX IF NOT EXISTS idx_crr_rev_rank ON candidate_result_revisions (revision_number, rank);

CREATE TABLE IF NOT EXISTS merit_list (
  revision_number INT NOT NULL,
  rank INT NOT NULL,
  candidate_id TEXT NOT NULL,
  shift_id TEXT NOT NULL,
  normalised_score DOUBLE PRECISION NOT NULL,
  wrong_count INT NOT NULL,
  dob TEXT NOT NULL,
  department_id TEXT,
  post_code TEXT,
  selection_status TEXT NOT NULL DEFAULT 'SELECTED', -- SELECTED | WITHDRAWN
  PRIMARY KEY (revision_number, candidate_id)
);

CREATE TABLE IF NOT EXISTS departments (
  department_id TEXT PRIMARY KEY,
  department_name TEXT NOT NULL,
  posts_count INT NOT NULL,
  webhook_url TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS department_webhook_deliveries (
  id TEXT PRIMARY KEY,
  department_id TEXT NOT NULL,
  revision_number INT NOT NULL,
  webhook_url TEXT NOT NULL,
  payload JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING', -- PENDING | DELIVERED
  attempts INT NOT NULL DEFAULT 0,
  last_error TEXT,
  next_retry_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  delivered_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_dept_wh_pending ON department_webhook_deliveries (next_retry_at) WHERE status = 'PENDING';

CREATE TABLE IF NOT EXISTS scoring_audit_v2 (
  sheet_id TEXT PRIMARY KEY,
  candidate_id TEXT NOT NULL,
  key_version INT NOT NULL,
  scoring_run_id TEXT NOT NULL,
  raw_score DOUBLE PRECISION NOT NULL,
  source_event_version INT NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
`;

export async function runMigrations(pool: Pool): Promise<void> {
  await pool.query(MIGRATION_001);
  await ensureOutboxTables(pool);
  await pool.query(
    `INSERT INTO _migrations (name) VALUES ('001_initial_results') ON CONFLICT (name) DO NOTHING`,
  );
}
