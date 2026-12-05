import type { Pool } from 'pg';
import { ensureOutboxTables } from '@parikshahub/shared';

const MIGRATION_001 = `
CREATE TABLE IF NOT EXISTS _migrations (
  name TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS candidate_contacts (
  candidate_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  phone TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS notification_jobs (
  id TEXT PRIMARY KEY,
  candidate_id TEXT NOT NULL,
  phone TEXT,
  event_type TEXT NOT NULL,
  revision INT NOT NULL DEFAULT 1,
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  sms_status TEXT NOT NULL DEFAULT 'PENDING', -- PENDING | SENT | DELIVERED | DROPPED
  whatsapp_status TEXT NOT NULL DEFAULT 'NONE', -- NONE | PENDING | SENT | DELIVERED
  vendor_sms_id TEXT,
  vendor_wa_id TEXT,
  sms_dispatched_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (candidate_id, event_type, revision)
);
ALTER TABLE notification_jobs ADD COLUMN IF NOT EXISTS phone TEXT;

-- Invariant 9: Hard DB uniqueness on (candidate_id, event_type, revision, channel)
CREATE TABLE IF NOT EXISTS notification_ledger (
  candidate_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  revision INT NOT NULL,
  channel TEXT NOT NULL, -- SMS | WHATSAPP
  vendor_msg_id TEXT NOT NULL,
  phone TEXT,
  message TEXT NOT NULL,
  delivery_status TEXT NOT NULL DEFAULT 'SENT', -- SENT | DELIVERED | DROPPED
  sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (candidate_id, event_type, revision, channel)
);
ALTER TABLE notification_ledger ADD COLUMN IF NOT EXISTS phone TEXT;
`;

export async function runMigrations(pool: Pool): Promise<void> {
  await pool.query(MIGRATION_001);
  await ensureOutboxTables(pool);
  await pool.query(
    `INSERT INTO _migrations (name) VALUES ('001_initial_notifications') ON CONFLICT (name) DO NOTHING`,
  );
  await pool.query(
    `INSERT INTO _migrations (name) VALUES ('002_contacts_and_phone') ON CONFLICT (name) DO NOTHING`,
  );
}
