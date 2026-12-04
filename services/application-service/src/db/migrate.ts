import type { Pool } from 'pg';
import { ensureOutboxTables } from '@parikshahub/shared';

const MIGRATION_001 = `
CREATE TABLE IF NOT EXISTS _migrations (
  name TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS applications (
  id TEXT PRIMARY KEY,
  candidate_id TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  dob TEXT NOT NULL,
  phone TEXT NOT NULL,
  email TEXT NOT NULL,
  district_prefs JSONB NOT NULL,
  needs_ground_floor BOOLEAN NOT NULL DEFAULT FALSE,
  needs_scribe BOOLEAN NOT NULL DEFAULT FALSE,
  fee_waived BOOLEAN NOT NULL DEFAULT FALSE,
  fee_status TEXT NOT NULL DEFAULT 'PENDING',
  photo_object_key TEXT NOT NULL,
  photo_version INT NOT NULL DEFAULT 1,
  submitted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS payment_orders (
  id TEXT PRIMARY KEY,
  candidate_id TEXT NOT NULL,
  purpose TEXT NOT NULL,
  reference_id TEXT NOT NULL,
  amount_inr INT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  gateway_order_id TEXT,
  status TEXT NOT NULL DEFAULT 'INITIATED',
  paid_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_unique_paid_purpose_ref ON payment_orders (purpose, reference_id);

CREATE TABLE IF NOT EXISTS objections (
  id TEXT PRIMARY KEY,
  candidate_id TEXT NOT NULL,
  shift_id TEXT NOT NULL,
  question_number INT NOT NULL,
  claimed_answer TEXT NOT NULL,
  reason TEXT NOT NULL,
  payment_id TEXT NOT NULL,
  payment_status TEXT NOT NULL DEFAULT 'PAID',
  resolution_status TEXT NOT NULL DEFAULT 'OPEN',
  refund_status TEXT NOT NULL DEFAULT 'NONE',
  refund_gateway_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_unique_candidate_shift_q ON objections (candidate_id, shift_id, question_number);

CREATE TABLE IF NOT EXISTS refund_ledger (
  objection_id TEXT PRIMARY KEY,
  payment_id TEXT NOT NULL,
  candidate_id TEXT NOT NULL,
  amount_inr INT NOT NULL,
  gateway_refund_id TEXT NOT NULL,
  refunded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
`;

export async function runMigrations(pool: Pool): Promise<void> {
  await pool.query(MIGRATION_001);
  await ensureOutboxTables(pool);
  await pool.query(
    `INSERT INTO _migrations (name) VALUES ('001_initial_applications') ON CONFLICT (name) DO NOTHING`,
  );
}
