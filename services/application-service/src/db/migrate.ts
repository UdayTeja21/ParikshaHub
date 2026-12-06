import type { Pool } from 'pg';
import { ensureOutboxTables, hashPassword, isProduction } from '@parikshahub/shared';

const MIGRATION_001 = `
CREATE TABLE IF NOT EXISTS _migrations (
  name TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS users (
  user_id TEXT PRIMARY KEY,
  role TEXT NOT NULL,
  name TEXT NOT NULL,
  department_id TEXT,
  password_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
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

CREATE TABLE IF NOT EXISTS auth_audit_logs (
  id BIGSERIAL PRIMARY KEY,
  user_id TEXT NOT NULL,
  role TEXT,
  action TEXT NOT NULL, -- LOGIN_SUCCESS | LOGIN_FAILED | REGISTER_SUCCESS
  ip_address TEXT,
  detail TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_auth_audit_created ON auth_audit_logs (created_at DESC);
`;

const REAL_CANDIDATE_NAMES = [
  'Aarav Sharma',
  'Diya Nair',
  'Vivaan Reddy',
  'Ananya Patel',
  'Ishaan Verma',
  'Meera Krishnan',
  'Kabir Kulkarni',
  'Sneha Deshmukh',
  'Arjun Rao',
  'Kavya Iyer',
];

async function seedBootstrapUsers(pool: Pool): Promise<void> {
  const adminPw = process.env.DEMO_ADMIN_PASSWORD ?? 'Admin@2026';
  const reviewerPw = process.env.DEMO_REVIEWER_PASSWORD ?? 'Review@2026';
  const deptPw = process.env.DEMO_DEPT_PASSWORD ?? 'Dept@2026';
  const candPw = process.env.DEMO_CANDIDATE_PASSWORD ?? 'Cand@2026';

  const adminHash = hashPassword(adminPw);
  const reviewerHash = hashPassword(reviewerPw);
  const deptHash = hashPassword(deptPw);
  const candHash = hashPassword(candPw);

  const bootstrapUsers: Array<[string, string, string, string | null, string]> = [
    ['admin-1', 'admin', 'Dr. R. Subramanian (Controller of Examinations)', null, adminHash],
    ['seed-admin', 'admin', 'System Seeder Admin', null, adminHash],
    ['runner-admin', 'admin', 'Automated Test Admin', null, adminHash],
    ['reviewer-1', 'reviewer', 'Prof. M. Jayalakshmi (Chief Reviewer)', null, reviewerHash],
    ['runner-reviewer', 'reviewer', 'Automated Test Reviewer', null, reviewerHash],
    ['DEPT-01', 'department', 'Revenue & Land Administration Dept.', 'DEPT-01', deptHash],
  ];

  for (let i = 1; i <= 10; i++) {
    const cid = `CAND-${String(i).padStart(3, '0')}`;
    const cname = REAL_CANDIDATE_NAMES[i - 1] ?? `Applicant ${i}`;
    bootstrapUsers.push([cid, 'candidate', cname, null, candHash]);
  }

  for (const [uid, role, name, deptId, hash] of bootstrapUsers) {
    await pool.query(
      `INSERT INTO users (user_id, role, name, department_id, password_hash)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (user_id) DO NOTHING`,
      [uid, role, name, deptId, hash],
    );
  }
}

export async function runMigrations(pool: Pool): Promise<void> {
  await pool.query(MIGRATION_001);
  await ensureOutboxTables(pool);
  await pool.query(
    `INSERT INTO _migrations (name) VALUES ('001_initial_applications') ON CONFLICT (name) DO NOTHING`,
  );
  await pool.query(
    `INSERT INTO _migrations (name) VALUES ('002_users_auth') ON CONFLICT (name) DO NOTHING`,
  );

  const shouldSeedDemo = process.env.SEED_DEMO_USERS
    ? process.env.SEED_DEMO_USERS === 'true'
    : !isProduction();

  if (shouldSeedDemo) {
    await seedBootstrapUsers(pool);
  } else if (process.env.ADMIN_BOOTSTRAP_PASSWORD) {
    await pool.query(
      `INSERT INTO users (user_id, role, name, department_id, password_hash)
       VALUES ('admin-1', 'admin', 'Controller of Examinations', NULL, $1)
       ON CONFLICT (user_id) DO NOTHING`,
      [hashPassword(process.env.ADMIN_BOOTSTRAP_PASSWORD)],
    );
  }
}
