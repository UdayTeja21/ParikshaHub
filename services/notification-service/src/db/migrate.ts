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
  email TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE candidate_contacts ADD COLUMN IF NOT EXISTS email TEXT;

CREATE TABLE IF NOT EXISTS notification_jobs (
  id TEXT PRIMARY KEY,
  candidate_id TEXT NOT NULL,
  phone TEXT,
  email TEXT,
  event_type TEXT NOT NULL,
  revision INT NOT NULL DEFAULT 1,
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  sms_status TEXT NOT NULL DEFAULT 'PENDING', -- PENDING | SENT | DELIVERED | DROPPED
  whatsapp_status TEXT NOT NULL DEFAULT 'NONE', -- NONE | PENDING | SENT | DELIVERED
  email_status TEXT NOT NULL DEFAULT 'NONE', -- NONE | SENT | DELIVERED | FAILED
  vendor_sms_id TEXT,
  vendor_wa_id TEXT,
  vendor_email_id TEXT,
  attachment_key TEXT,
  sms_dispatched_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (candidate_id, event_type, revision)
);
ALTER TABLE notification_jobs ADD COLUMN IF NOT EXISTS phone TEXT;
ALTER TABLE notification_jobs ADD COLUMN IF NOT EXISTS email TEXT;
ALTER TABLE notification_jobs ADD COLUMN IF NOT EXISTS email_status TEXT NOT NULL DEFAULT 'NONE';
ALTER TABLE notification_jobs ADD COLUMN IF NOT EXISTS vendor_email_id TEXT;
ALTER TABLE notification_jobs ADD COLUMN IF NOT EXISTS attachment_key TEXT;

-- Invariant 9: Hard DB uniqueness on (candidate_id, event_type, revision, channel)
CREATE TABLE IF NOT EXISTS notification_ledger (
  candidate_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  revision INT NOT NULL,
  channel TEXT NOT NULL, -- SMS | WHATSAPP | EMAIL
  vendor_msg_id TEXT NOT NULL,
  phone TEXT,
  email TEXT,
  attachment_key TEXT,
  message TEXT NOT NULL,
  delivery_status TEXT NOT NULL DEFAULT 'SENT', -- SENT | DELIVERED | DROPPED | FAILED
  sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (candidate_id, event_type, revision, channel)
);
ALTER TABLE notification_ledger ADD COLUMN IF NOT EXISTS phone TEXT;
ALTER TABLE notification_ledger ADD COLUMN IF NOT EXISTS email TEXT;
ALTER TABLE notification_ledger ADD COLUMN IF NOT EXISTS attachment_key TEXT;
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
