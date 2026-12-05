import express from 'express';
import cors from 'cors';
import type { PoolClient } from 'pg';
import { Redis } from 'ioredis';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  assertProductionConfig,
  correlationMiddleware,
  createDbPool,
  createSafeErrorHandler,
  getCorsOptions,
  isProduction,
  isSafeWebhookUrl,
  Logger,
  requireAuth,
  requireSecret,
  verifyToken,
  assertCandidateAccess,
  SystemClock,
  connectBroker,
  consumeQueue,
  startOutboxRelay,
  insertOutboxEventsBatch,
  claimEventIdempotent,
  verifyQrToken,
  signDepartmentWebhook,
  rankMeritList,
  registerGracefulShutdown,
  registerObservabilityRoutes,
  securityHeadersMiddleware,
  upcastScoringCompleted,
  QUEUES,
  type AdmitCardGeneratedPayload,
  type AdmitCardInvalidatedPayload,
  type NormalisationComputedPayload,
  type ResultPublishedPayload,
} from '@parikshahub/shared';
import { runMigrations } from './db/migrate.js';

assertProductionConfig();

const logger = new Logger('results-service');
const PORT = Number(process.env.PORT ?? 3004);
const QR_SECRET = requireSecret('QR_HMAC_SECRET', 'pariksha-qr-hmac-secret-change-in-prod');
const DEPT_SECRET = requireSecret('DEPT_WEBHOOK_SECRET', 'pariksha-dept-hmac-secret-change-in-prod');
const SIMULATOR_URL = process.env.SIMULATOR_URL ?? 'http://simulators:3010';

const pool = createDbPool('pariksha_results');
const readPool = createDbPool('pariksha_results', { readOnly: true });
const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379');
const clock = new SystemClock(redis);

let brokerHealthy = false;

const app = express();
app.use(securityHeadersMiddleware);
app.use(cors(getCorsOptions()));
app.use(express.json({ limit: '15mb' }));
app.use(correlationMiddleware);

registerObservabilityRoutes(app, {
  serviceName: 'results-service',
  pool,
  redis,
  brokerHealthy: () => brokerHealthy,
});

app.get('/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ status: 'ok', service: 'results-service', now: await clock.nowIso() });
  } catch (err) {
    res.status(500).json({ status: 'error', error: (err as Error).message });
  }
});

// --- Admin Live Microservice Telemetry Aggregation ---
app.get('/api/system/telemetry', requireAuth('admin', 'reviewer', 'service'), async (_req, res) => {
  const targets = [
    { name: 'application-service', url: process.env.APP_SERVICE_URL ?? 'http://application-service:3001/ready' },
    { name: 'allocation-service', url: process.env.ALLOC_SERVICE_URL ?? 'http://allocation-service:3002/ready' },
    { name: 'scoring-service', url: process.env.SCORE_SERVICE_URL ?? 'http://scoring-service:3003/ready' },
    { name: 'results-service', url: `http://127.0.0.1:${PORT}/ready` },
    { name: 'notification-service', url: process.env.NOTIF_SERVICE_URL ?? 'http://notification-service:3005/ready' },
  ];

  const services = await Promise.all(
    targets.map(async (t) => {
      const t0 = performance.now();
      try {
        const r = await fetch(t.url, { signal: AbortSignal.timeout(1500) });
        const data = await r.json();
        return {
          name: t.name,
          healthy: r.ok,
          latencyMs: Math.round(performance.now() - t0),
          ...(typeof data === 'object' && data ? data : {}),
        };
      } catch (err) {
        return {
          name: t.name,
          healthy: false,
          latencyMs: Math.round(performance.now() - t0),
          status: 'unreachable',
          error: (err as Error).message,
        };
      }
    }),
  );

  const outboxStats = await pool
    .query<{ pending: number; total: number }>(
      `SELECT COUNT(*) FILTER (WHERE published_at IS NULL)::int AS pending, COUNT(*)::int AS total FROM outbox_events`,
    )
    .catch(() => ({ rows: [{ pending: 0, total: 0 }] }));

  res.json({
    timestamp: new Date().toISOString(),
    services,
    resultsOutbox: outboxStats.rows[0],
  });
});

// --- System Clock API (gated in production unless ENABLE_CLOCK_OVERRIDE=true) ---
app.get('/api/system/clock', async (_req, res) => {
  const override = await redis.get('pariksha:system_clock_override_iso');
  res.json({ now: await clock.nowIso(), overridden: Boolean(override), overrideIso: override });
});

app.post('/api/system/clock', requireAuth('admin', 'service'), async (req, res) => {
  const clockAllowed = process.env.ENABLE_CLOCK_OVERRIDE
    ? process.env.ENABLE_CLOCK_OVERRIDE === 'true'
    : !isProduction();
  if (!clockAllowed) {
    res.status(403).json({ error: 'System clock override is disabled in production' });
    return;
  }

  const { iso, advanceSeconds } = req.body as { iso?: string | null; advanceSeconds?: number };
  await redis.del('results:latest_published_rev', 'results:latest_published_at').catch(() => {});
  if (typeof advanceSeconds === 'number') {
    const next = await clock.advanceSeconds(advanceSeconds);
    res.json({ now: next, overridden: true });
    return;
  }
  const set = await clock.setTime(iso ?? null);
  res.json({ now: await clock.nowIso(), overridden: Boolean(set), overrideIso: set });
});

// --- Public QR & Selection Verification (Cryptographic Token Enforced) ---
app.get('/api/qr/verify', async (req, res) => {
  const token = String(req.query.token ?? '').trim();
  const qCandId = typeof req.query.candidateId === 'string' ? req.query.candidateId.trim() : '';
  const qCardVer = req.query.cardVersion ? Number(req.query.cardVersion) : NaN;

  let candidateId = '';
  let cardVersion = 0;

  if (token) {
    const verified = verifyQrToken(token, QR_SECRET);
    if (!verified) {
      res.status(400).json({ valid: false, status: 'INVALID', reason: 'Tampered or malformed QR signature' });
      return;
    }
    candidateId = verified.candidateId;
    cardVersion = verified.cardVersion;
  } else if (qCandId && Number.isInteger(qCardVer) && qCardVer > 0) {
    // Unsigned lookup by raw candidateId + cardVersion is strictly restricted to authenticated staff
    const authHeader = req.header('authorization');
    const bearer = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const staff = bearer ? verifyToken(bearer) : null;
    if (!staff || !['admin', 'reviewer', 'service'].includes(staff.role)) {
      res.status(401).json({
        valid: false,
        status: 'INVALID',
        reason: 'Cryptographic QR token is required for public verification (unsigned lookup requires staff auth)',
      });
      return;
    }
    candidateId = qCandId;
    cardVersion = qCardVer;
  } else {
    res.status(400).json({ valid: false, status: 'INVALID', reason: 'Provide a signed QR token' });
    return;
  }

  const cacheKey = `qr:status:${candidateId}:${cardVersion}`;
  const cached = await redis.get(cacheKey).catch(() => null);
  if (cached) {
    res.json(JSON.parse(cached));
    return;
  }

  const { rows } = await readPool.query(
    `SELECT candidate_id, card_version, roll_number, centre_id, centre_name, shift_id, status, invalidation_reason
     FROM admit_card_read_model WHERE candidate_id = $1 AND card_version = $2`,
    [candidateId, cardVersion],
  );
  if (rows.length === 0) {
    res.status(404).json({ valid: false, status: 'INVALID', reason: 'Admit card not found in registry' });
    return;
  }

  const card = rows[0];
  const resp = {
    valid: card.status === 'VALID',
    status: card.status,
    reason: card.status === 'VALID' ? 'Authentic active admit card (HMAC-SHA256 Verified)' : card.invalidation_reason ?? 'Card invalidated/replaced',
    rollNumber: card.roll_number,
    cardVersion: card.card_version,
    centreId: card.centre_id,
    centreName: card.centre_name,
    shiftId: card.shift_id,
  };
  await redis.set(cacheKey, JSON.stringify(resp), 'EX', 60).catch(() => {});
  res.json(resp);
});

app.get('/api/read/admit-cards/:candidateId', requireAuth('candidate', 'admin', 'reviewer'), async (req, res) => {
  const { candidateId } = req.params;
  if (!assertCandidateAccess(req, candidateId)) {
    res.status(403).json({ error: 'Access denied' });
    return;
  }
  const { rows } = await readPool.query(
    `SELECT * FROM admit_card_read_model WHERE candidate_id = $1 ORDER BY card_version DESC`,
    [candidateId],
  );
  if (rows.length === 0) {
    res.status(404).json({ error: 'No admit card record in read model' });
    return;
  }
  res.json({ latest: rows[0], history: rows });
});

// --- Seed / list departments (SSRF Validated) ---
app.post('/api/departments/seed', requireAuth('admin', 'service'), async (req, res) => {
  const Schema = z.object({
    departments: z.array(
      z.object({
        departmentId: z.string().min(1),
        departmentName: z.string().min(1),
        postsCount: z.number().int().positive(),
        webhookUrl: z.string().url(),
      }),
    ),
  });
  const parsed = Schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  for (const d of parsed.data.departments) {
    const check = isSafeWebhookUrl(d.webhookUrl);
    if (!check.ok) {
      res.status(400).json({ error: `Department ${d.departmentId}: ${check.reason}` });
      return;
    }
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const d of parsed.data.departments) {
      await client.query(
        `INSERT INTO departments (department_id, department_name, posts_count, webhook_url)
         VALUES ($1,$2,$3,$4)
         ON CONFLICT (department_id) DO UPDATE SET
           department_name = EXCLUDED.department_name,
           posts_count = EXCLUDED.posts_count,
           webhook_url = EXCLUDED.webhook_url`,
        [d.departmentId, d.departmentName, d.postsCount, d.webhookUrl],
      );
    }
    await client.query('COMMIT');
    res.json({ seeded: parsed.data.departments.length });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: (err as Error).message });
  } finally {
    client.release();
  }
});

app.get('/api/departments', requireAuth('admin', 'department', 'service'), async (_req, res) => {
  const depts = await readPool.query('SELECT * FROM departments ORDER BY department_id ASC');
  const deliveries = await readPool.query(
    `SELECT id, department_id, revision_number, status, attempts, last_error, delivered_at
     FROM department_webhook_deliveries ORDER BY created_at DESC LIMIT 200`,
  );
  res.json({ departments: depts.rows, deliveries: deliveries.rows });
});

// --- Result Lookup (Peak lookups served from read model + read replica + Redis, gated by clock) ---
app.get('/api/results/status/summary', async (req, res) => {
  const now = await clock.now();
  const candidateId = typeof req.query.candidateId === 'string' ? req.query.candidateId : null;
  const revRes = await readPool.query(
    `SELECT revision_number, published_at, reason
     FROM result_revisions
     WHERE published_at IS NOT NULL AND published_at <= $1::timestamptz
     ORDER BY revision_number DESC LIMIT 1`,
    [now.toISOString()],
  );
  if (revRes.rowCount && revRes.rowCount > 0) {
    const latestRevision = Number(revRes.rows[0].revision_number);
    let candidateHasResult = true;
    if (candidateId) {
      const cRes = await readPool.query(
        `SELECT 1 FROM candidate_result_revisions WHERE candidate_id = $1 AND revision_number <= $2 LIMIT 1`,
        [candidateId, latestRevision],
      );
      candidateHasResult = (cRes.rowCount ?? 0) > 0;
    }
    res.json({
      published: true,
      candidateHasResult,
      latestRevision,
      publishedAt: revRes.rows[0].published_at,
      reason: revRes.rows[0].reason,
    });
    return;
  }
  const upcoming = await readPool.query(
    `SELECT revision_number, published_at FROM result_revisions WHERE published_at IS NOT NULL ORDER BY revision_number DESC LIMIT 1`,
  );
  res.json({
    published: false,
    candidateHasResult: false,
    scheduledAt: upcoming.rows[0]?.published_at ?? null,
    serverTime: now.toISOString(),
  });
});

app.get('/api/results/:candidateId', requireAuth('candidate', 'admin', 'reviewer'), async (req, res) => {
  const { candidateId } = req.params;
  if (!assertCandidateAccess(req, candidateId)) {
    res.status(403).json({ error: 'Access denied: cannot view another candidate result' });
    return;
  }

  const now = await clock.now();
  let latestPubRev = Number(await redis.get('results:latest_published_rev').catch(() => '0'));
  let latestPubAt = await redis.get('results:latest_published_at').catch(() => null);

  if (!latestPubRev || !latestPubAt || new Date(latestPubAt) > now) {
    const revRes = await readPool.query(
      `SELECT revision_number, published_at, reason, key_version, normalisation_version
       FROM result_revisions
       WHERE published_at IS NOT NULL AND published_at <= $1::timestamptz
       ORDER BY revision_number DESC LIMIT 1`,
      [now.toISOString()],
    );
    if (revRes.rowCount === 0) {
      const upcoming = await readPool.query(
        `SELECT revision_number, published_at FROM result_revisions WHERE published_at IS NOT NULL ORDER BY revision_number DESC LIMIT 1`,
      );
      res.status(403).json({
        published: false,
        message: 'Results are not yet published',
        scheduledAt: upcoming.rows[0]?.published_at ?? null,
        serverTime: now.toISOString(),
      });
      return;
    }
    latestPubRev = Number(revRes.rows[0].revision_number);
    latestPubAt = (revRes.rows[0].published_at as Date).toISOString();
    await redis.set('results:latest_published_rev', String(latestPubRev), 'EX', 5).catch(() => {});
    await redis.set('results:latest_published_at', latestPubAt, 'EX', 5).catch(() => {});
  }

  const candCacheKey = `result:cand:${candidateId}:rev:${latestPubRev}`;
  const cachedPayload = await redis.get(candCacheKey).catch(() => null);
  if (cachedPayload) {
    res.json(JSON.parse(cachedPayload));
    return;
  }

  const { rows: revisions } = await readPool.query(
    `SELECT c.*, r.reason, r.published_at, m.department_id, m.post_code, m.selection_status
     FROM candidate_result_revisions c
     JOIN result_revisions r ON c.revision_number = r.revision_number
     LEFT JOIN merit_list m ON m.revision_number = c.revision_number AND m.candidate_id = c.candidate_id
     WHERE c.candidate_id = $1 AND r.published_at IS NOT NULL AND r.published_at <= $2::timestamptz
     ORDER BY c.revision_number DESC`,
    [candidateId, now.toISOString()],
  );

  if (revisions.length === 0) {
    const upcomingCand = await readPool.query(
      `SELECT r.published_at
       FROM candidate_result_revisions c
       JOIN result_revisions r ON c.revision_number = r.revision_number
       WHERE c.candidate_id = $1 AND (r.published_at IS NULL OR r.published_at > $2::timestamptz)
       ORDER BY c.revision_number DESC LIMIT 1`,
      [candidateId, now.toISOString()],
    );
    if (upcomingCand.rowCount && upcomingCand.rowCount > 0) {
      res.status(403).json({
        published: false,
        message: 'Results are not yet published',
        scheduledAt: upcomingCand.rows[0].published_at ?? null,
        serverTime: now.toISOString(),
      });
      return;
    }
    res.status(404).json({ error: 'Result not found for candidate' });
    return;
  }

  const responsePayload = {
    published: true,
    latestRevision: revisions[0],
    revisions,
  };
  await redis.set(candCacheKey, JSON.stringify(responsePayload), 'EX', 300).catch(() => {});
  res.json(responsePayload);
});

// Merit list read & public verification of selection status (Invariant 8)
app.get('/api/merit', requireAuth('admin', 'department', 'reviewer'), async (req, res) => {
  const rev = req.query.revision ? Number(req.query.revision) : null;
  const now = await clock.now();
  let targetRev = rev;
  if (!targetRev) {
    const r = await readPool.query(
      `SELECT revision_number FROM result_revisions WHERE published_at IS NOT NULL AND published_at <= $1::timestamptz ORDER BY revision_number DESC LIMIT 1`,
      [now.toISOString()],
    );
    if (r.rowCount === 0) {
      res.json({ revisionNumber: null, entries: [] });
      return;
    }
    targetRev = Number(r.rows[0].revision_number);
  }
  const { rows } = await readPool.query(
    `SELECT * FROM merit_list WHERE revision_number = $1 ORDER BY rank ASC LIMIT 500`,
    [targetRev],
  );
  res.json({ revisionNumber: targetRev, entries: rows });
});

app.get('/api/selections/verify/:candidateId', async (req, res) => {
  const { candidateId } = req.params;
  const { rows } = await readPool.query(
    `SELECT revision_number, rank, department_id, post_code, selection_status
     FROM merit_list WHERE candidate_id = $1 ORDER BY revision_number DESC`,
    [candidateId],
  );
  if (rows.length === 0) {
    res.json({ selected: false, status: 'NOT_SELECTED' });
    return;
  }
  const latest = rows[0];
  res.json({
    selected: latest.selection_status === 'SELECTED',
    status: latest.selection_status === 'SELECTED' ? 'VALID' : 'INVALID',
    latest,
    history: rows,
  });
});

// Scenario 18: Delete merit list and rebuild deterministically from event history
app.post('/api/merit/rebuild', requireAuth('admin', 'service'), async (_req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const prevSnapshot = await client.query(
      `SELECT revision_number, rank, candidate_id, department_id, post_code, selection_status
       FROM merit_list ORDER BY revision_number ASC, rank ASC`,
    );

    await client.query('DELETE FROM merit_list');

    const history = await client.query(
      `SELECT payload FROM result_event_history WHERE event_type = 'normalisation.computed' ORDER BY revision_number ASC, occurred_at ASC`,
    );

    // Group chunks by revisionNumber so single or chunked histories rebuild identically
    const byRev = new Map<number, NormalisationComputedPayload>();
    for (const row of history.rows) {
      const p = row.payload as NormalisationComputedPayload;
      const existing = byRev.get(p.revisionNumber);
      if (!existing) {
        byRev.set(p.revisionNumber, { ...p, scores: [...p.scores], totalBatches: 1, batchIndex: 0 });
      } else {
        existing.scores.push(...p.scores);
      }
    }

    for (const revPayload of byRev.values()) {
      await buildMeritAndRevisionsFromNormalisation(client, revPayload, false);
    }

    const rebuiltSnapshot = await client.query(
      `SELECT revision_number, rank, candidate_id, department_id, post_code, selection_status
       FROM merit_list ORDER BY revision_number ASC, rank ASC`,
    );

    await client.query('COMMIT');
    const exactMatch = JSON.stringify(prevSnapshot.rows) === JSON.stringify(rebuiltSnapshot.rows);
    res.json({
      rebuiltRows: rebuiltSnapshot.rowCount,
      previousRows: prevSnapshot.rowCount,
      exactMatch,
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: (err as Error).message });
  } finally {
    client.release();
  }
});

async function ensureDefaultDepartments(client: PoolClient): Promise<void> {
  const { rows } = await client.query('SELECT COUNT(*)::int AS cnt FROM departments');
  if (Number(rows[0].cnt) === 0) {
    for (let i = 1; i <= 40; i++) {
      const deptId = `DEPT-${String(i).padStart(2, '0')}`;
      await client.query(
        `INSERT INTO departments (department_id, department_name, posts_count, webhook_url)
         VALUES ($1,$2,80,$3) ON CONFLICT (department_id) DO NOTHING`,
        [deptId, `Saptagiri Department ${i}`, `${SIMULATOR_URL}/sim/departments/${deptId}/webhook`],
      );
    }
  }
}

async function upsertCandidateRevisionsBatch(
  client: PoolClient,
  revisionNumber: number,
  normalisationVersion: number,
  rows: Array<{
    candidateId: string;
    shiftId: string;
    sheetId: string;
    sheetObjectKey: string;
    keyVersion: number;
    rawScore: number;
    normalisedScore: number;
    correctCount: number;
    wrongCount: number;
    blankCount: number;
    dob: string;
    rank: number;
    marksDiff?: string[];
  }>,
): Promise<void> {
  if (rows.length === 0) return;
  const CHUNK = 1000;
  for (let i = 0; i < rows.length; i += CHUNK) {
    const slice = rows.slice(i, i + CHUNK);
    await client.query(
      `INSERT INTO candidate_result_revisions
        (candidate_id, revision_number, shift_id, sheet_id, sheet_object_key, key_version, normalisation_version, raw_score, normalised_score, correct_count, wrong_count, blank_count, dob, rank, marks_diff)
       SELECT
         u.candidate_id, $1, u.shift_id, u.sheet_id, u.sheet_object_key, u.key_version, $2,
         u.raw_score, u.normalised_score, u.correct_count, u.wrong_count, u.blank_count, u.dob, u.rank, u.marks_diff::jsonb
       FROM UNNEST(
         $3::text[], $4::text[], $5::text[], $6::text[], $7::int[],
         $8::double precision[], $9::double precision[], $10::int[], $11::int[], $12::int[],
         $13::text[], $14::int[], $15::text[]
       ) AS u(candidate_id, shift_id, sheet_id, sheet_object_key, key_version, raw_score, normalised_score, correct_count, wrong_count, blank_count, dob, rank, marks_diff)
       ON CONFLICT (candidate_id, revision_number) DO UPDATE SET
         raw_score = EXCLUDED.raw_score,
         normalised_score = EXCLUDED.normalised_score,
         rank = EXCLUDED.rank,
         marks_diff = EXCLUDED.marks_diff`,
      [
        revisionNumber,
        normalisationVersion,
        slice.map((r) => r.candidateId),
        slice.map((r) => r.shiftId),
        slice.map((r) => r.sheetId),
        slice.map((r) => r.sheetObjectKey),
        slice.map((r) => r.keyVersion),
        slice.map((r) => r.rawScore),
        slice.map((r) => r.normalisedScore),
        slice.map((r) => r.correctCount),
        slice.map((r) => r.wrongCount),
        slice.map((r) => r.blankCount),
        slice.map((r) => r.dob),
        slice.map((r) => r.rank),
        slice.map((r) => JSON.stringify(r.marksDiff ?? [])),
      ],
    );
  }
}

async function finalizeMeritForRevision(
  client: PoolClient,
  revisionNumber: number,
  reason: string,
  enqueueDeptWebhooks: boolean,
): Promise<void> {
  await ensureDefaultDepartments(client);

  // Compute deterministic global rank directly inside PostgreSQL across all ingested batches
  await client.query(
    `WITH ranked AS (
       SELECT candidate_id,
              ROW_NUMBER() OVER (
                ORDER BY normalised_score DESC, wrong_count ASC, dob ASC, candidate_id ASC
              )::int AS new_rank
       FROM candidate_result_revisions
       WHERE revision_number = $1
     )
     UPDATE candidate_result_revisions c
     SET rank = ranked.new_rank
     FROM ranked
     WHERE c.candidate_id = ranked.candidate_id AND c.revision_number = $1`,
    [revisionNumber],
  );

  if (revisionNumber > 1) {
    await client.query(
      `UPDATE merit_list SET selection_status = 'WITHDRAWN' WHERE revision_number < $1 AND selection_status = 'SELECTED'`,
      [revisionNumber],
    );
  }

  const depts = (await client.query('SELECT * FROM departments ORDER BY department_id ASC')).rows;
  const selectionsByDept = new Map<string, Array<{ candidateId: string; rank: number; postCode: string; normalisedScore: number }>>();

  let deptIdx = 0;
  let deptRemaining = depts[0] ? Number(depts[0].posts_count) : 0;

  // Stream ranked candidates in pages to keep Node memory bounded even at 9L scale
  const PAGE = 5000;
  let lastRank = 0;
  while (true) {
    const { rows: pageRows } = await client.query<{
      candidate_id: string;
      shift_id: string;
      normalised_score: number;
      wrong_count: number;
      dob: string;
      rank: number;
    }>(
      `SELECT candidate_id, shift_id, normalised_score, wrong_count, dob, rank
       FROM candidate_result_revisions
       WHERE revision_number = $1 AND rank > $2
       ORDER BY rank ASC
       LIMIT $3`,
      [revisionNumber, lastRank, PAGE],
    );
    if (pageRows.length === 0) break;
    lastRank = pageRows[pageRows.length - 1].rank;

    const assignedDepts: Array<string | null> = [];
    const postCodes: Array<string | null> = [];
    const statuses: string[] = [];

    for (const r of pageRows) {
      let assignedDept: string | null = null;
      let postCode: string | null = null;
      while (deptIdx < depts.length && deptRemaining <= 0) {
        deptIdx += 1;
        deptRemaining = depts[deptIdx] ? Number(depts[deptIdx].posts_count) : 0;
      }
      if (deptIdx < depts.length && deptRemaining > 0) {
        assignedDept = depts[deptIdx].department_id as string;
        postCode = `${assignedDept}-POST-${String(Number(depts[deptIdx].posts_count) - deptRemaining + 1).padStart(3, '0')}`;
        deptRemaining -= 1;

        const list = selectionsByDept.get(assignedDept) ?? [];
        list.push({
          candidateId: r.candidate_id,
          rank: r.rank,
          postCode,
          normalisedScore: Number(r.normalised_score),
        });
        selectionsByDept.set(assignedDept, list);
      }
      assignedDepts.push(assignedDept);
      postCodes.push(postCode);
      statuses.push(assignedDept ? 'SELECTED' : 'WAITLISTED');
    }

    await client.query(
      `INSERT INTO merit_list (revision_number, rank, candidate_id, shift_id, normalised_score, wrong_count, dob, department_id, post_code, selection_status)
       SELECT $1, u.rank, u.candidate_id, u.shift_id, u.normalised_score, u.wrong_count, u.dob, u.department_id, u.post_code, u.selection_status
       FROM UNNEST(
         $2::int[], $3::text[], $4::text[], $5::double precision[], $6::int[], $7::text[], $8::text[], $9::text[], $10::text[]
       ) AS u(rank, candidate_id, shift_id, normalised_score, wrong_count, dob, department_id, post_code, selection_status)
       ON CONFLICT (revision_number, candidate_id) DO UPDATE SET
         rank = EXCLUDED.rank,
         normalised_score = EXCLUDED.normalised_score,
         department_id = EXCLUDED.department_id,
         post_code = EXCLUDED.post_code,
         selection_status = EXCLUDED.selection_status`,
      [
        revisionNumber,
        pageRows.map((r) => r.rank),
        pageRows.map((r) => r.candidate_id),
        pageRows.map((r) => r.shift_id),
        pageRows.map((r) => Number(r.normalised_score)),
        pageRows.map((r) => Number(r.wrong_count)),
        pageRows.map((r) => r.dob),
        assignedDepts,
        postCodes,
        statuses,
      ],
    );
  }

  if (enqueueDeptWebhooks) {
    for (const d of depts) {
      const selected = selectionsByDept.get(d.department_id as string) ?? [];
      if (selected.length === 0 && revisionNumber === 1) continue;
      const deliveryId = `DLV-${d.department_id}-REV${revisionNumber}-${randomUUID().slice(0, 6)}`;
      await client.query(
        `INSERT INTO department_webhook_deliveries (id, department_id, revision_number, webhook_url, payload, status)
         VALUES ($1,$2,$3,$4,$5::jsonb,'PENDING')`,
        [
          deliveryId,
          d.department_id,
          revisionNumber,
          d.webhook_url,
          JSON.stringify({
            deliveryId,
            departmentId: d.department_id,
            revisionNumber,
            reason,
            selectedCandidates: selected,
          }),
        ],
      );
    }
  }
}

async function buildMeritAndRevisionsFromNormalisation(
  client: PoolClient,
  payload: NormalisationComputedPayload,
  enqueueDeptWebhooks: boolean,
): Promise<void> {
  const totalBatches = Math.max(1, payload.totalBatches ?? 1);

  if (totalBatches === 1) {
    const ranked = rankMeritList(payload.scores);
    await upsertCandidateRevisionsBatch(client, payload.revisionNumber, payload.normalisationVersion, ranked);
    await client.query(
      `INSERT INTO result_revisions (revision_number, reason, key_version, normalisation_version, received_batches, total_batches)
       VALUES ($1,$2,$3,$4,1,1)
       ON CONFLICT (revision_number) DO UPDATE SET
         reason = EXCLUDED.reason,
         key_version = EXCLUDED.key_version,
         normalisation_version = EXCLUDED.normalisation_version,
         received_batches = 1,
         total_batches = 1`,
      [payload.revisionNumber, payload.reason, payload.keyVersion, payload.normalisationVersion],
    );
    await finalizeMeritForRevision(client, payload.revisionNumber, payload.reason, enqueueDeptWebhooks);
    return;
  }

  // Multi-chunk ingestion (9-lakh scale): upsert batch rows with temporary rank=0, finalize once all chunks arrive
  await upsertCandidateRevisionsBatch(
    client,
    payload.revisionNumber,
    payload.normalisationVersion,
    payload.scores.map((s) => ({ ...s, rank: 0 })),
  );

  const revUpd = await client.query<{ received_batches: number; total_batches: number }>(
    `INSERT INTO result_revisions (revision_number, reason, key_version, normalisation_version, received_batches, total_batches)
     VALUES ($1,$2,$3,$4,1,$5)
     ON CONFLICT (revision_number) DO UPDATE SET
       reason = EXCLUDED.reason,
       key_version = EXCLUDED.key_version,
       normalisation_version = EXCLUDED.normalisation_version,
       received_batches = result_revisions.received_batches + 1,
       total_batches = GREATEST(result_revisions.total_batches, EXCLUDED.total_batches)
     RETURNING received_batches, total_batches`,
    [payload.revisionNumber, payload.reason, payload.keyVersion, payload.normalisationVersion, totalBatches],
  );

  if (revUpd.rows[0].received_batches >= revUpd.rows[0].total_batches) {
    await finalizeMeritForRevision(client, payload.revisionNumber, payload.reason, enqueueDeptWebhooks);
  }
}

async function handleProjectionEvent(
  eventType: string,
  version: number,
  eventId: string,
  occurredAt: string,
  payload: unknown,
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const claimed = await claimEventIdempotent(client, eventId, 'results-service-projection');
    if (!claimed) {
      await client.query('COMMIT');
      return;
    }

    if (eventType === 'admit_card.generated') {
      const p = payload as AdmitCardGeneratedPayload;
      await client.query(
        `INSERT INTO admit_card_read_model (candidate_id, card_version, roll_number, centre_id, centre_name, shift_id, qr_token, status, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'VALID',NOW())
         ON CONFLICT (candidate_id, card_version) DO UPDATE SET
           qr_token = EXCLUDED.qr_token,
           status = 'VALID',
           updated_at = NOW()`,
        [p.candidateId, p.cardVersion, p.rollNumber, p.centreId, p.centreName, p.shiftId, p.qrToken],
      );
      await redis.del(`qr:status:${p.candidateId}:${p.cardVersion}`).catch(() => {});
    } else if (eventType === 'admit_card.invalidated') {
      const p = payload as AdmitCardInvalidatedPayload;
      await client.query(
        `INSERT INTO admit_card_read_model (candidate_id, card_version, roll_number, centre_id, centre_name, shift_id, qr_token, status, invalidation_reason, updated_at)
         VALUES ($1,$2,$3,'-','-','-','-','INVALID',$4,NOW())
         ON CONFLICT (candidate_id, card_version) DO UPDATE SET
           status = 'INVALID',
           invalidation_reason = EXCLUDED.invalidation_reason,
           updated_at = NOW()`,
        [p.candidateId, p.cardVersion, p.rollNumber, p.reason],
      );
      await redis.del(`qr:status:${p.candidateId}:${p.cardVersion}`).catch(() => {});
    } else if (eventType === 'scoring.completed') {
      const v2 = upcastScoringCompleted({
        eventId,
        eventType,
        version,
        occurredAt,
        correlationId: 'projection',
        producer: 'scoring-worker',
        payload,
      });
      await client.query(
        `INSERT INTO scoring_audit_v2 (sheet_id, candidate_id, key_version, scoring_run_id, raw_score, source_event_version)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (sheet_id) DO UPDATE SET
           key_version = EXCLUDED.key_version,
           raw_score = EXCLUDED.raw_score,
           source_event_version = EXCLUDED.source_event_version`,
        [v2.sheetId, v2.candidateId, v2.keyVersion, v2.scoringRunId, v2.rawScore, version],
      );
    } else if (eventType === 'normalisation.computed') {
      const p = payload as NormalisationComputedPayload;
      await client.query(
        `INSERT INTO result_event_history (event_id, event_type, revision_number, payload, occurred_at)
         VALUES ($1,$2,$3,$4::jsonb,$5::timestamptz) ON CONFLICT (event_id) DO NOTHING`,
        [eventId, eventType, p.revisionNumber, JSON.stringify(p), occurredAt],
      );
      await buildMeritAndRevisionsFromNormalisation(client, p, true);
    } else if (eventType === 'result.published') {
      const p = payload as ResultPublishedPayload;
      await client.query(
        `INSERT INTO result_revisions (revision_number, publication_id, reason, key_version, normalisation_version, published_at)
         VALUES ($1,$2,$3,$4,$5,$6::timestamptz)
         ON CONFLICT (revision_number) DO UPDATE SET
           publication_id = EXCLUDED.publication_id,
           published_at = EXCLUDED.published_at`,
        [p.revisionNumber, p.publicationId, p.reason, p.keyVersion, p.normalisationVersion, p.publishedAt],
      );
      await redis.del('results:latest_published_rev', 'results:latest_published_at').catch(() => {});
    }

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// Publication Notification Gate: keyset-paginated 1000-row batches with FOR UPDATE SKIP LOCKED
async function checkPublicationNotifications(): Promise<void> {
  const nowIso = await clock.nowIso();
  const BATCH = 1000;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const dueRevs = await client.query<{
      revision_number: number;
      reason: string;
      notifications_cursor: string;
    }>(
      `SELECT revision_number, reason, notifications_cursor
       FROM result_revisions
       WHERE published_at IS NOT NULL AND published_at <= $1::timestamptz AND notifications_enqueued = FALSE
       ORDER BY revision_number ASC
       LIMIT 1
       FOR UPDATE SKIP LOCKED`,
      [nowIso],
    );

    if (dueRevs.rows.length > 0) {
      const rev = dueRevs.rows[0];
      const cursor = rev.notifications_cursor ?? '';
      const cands = await client.query<{ candidate_id: string; normalised_score: number; rank: number }>(
        `SELECT candidate_id, normalised_score, rank
         FROM candidate_result_revisions
         WHERE revision_number = $1 AND candidate_id > $2
         ORDER BY candidate_id ASC
         LIMIT $3`,
        [rev.revision_number, cursor, BATCH],
      );

      if (cands.rows.length > 0) {
        await insertOutboxEventsBatch(
          client,
          cands.rows.map((c) => ({
            routingKey: 'notification.requested.result',
            eventType: 'notification.requested',
            version: 1,
            producer: 'results-service',
            occurredAt: nowIso,
            payload: {
              candidateId: c.candidate_id,
              eventType: Number(rev.revision_number) > 1 ? 'RESULT_REVISED' : 'RESULT_PUBLISHED',
              revision: Number(rev.revision_number),
              title: `Exam Result Revision ${rev.revision_number}`,
              message: `Your normalised score is ${c.normalised_score} (Rank #${c.rank}). Reason: ${rev.reason}`,
            },
          })),
        );
      }

      const lastId = cands.rows[cands.rows.length - 1]?.candidate_id ?? cursor;
      const done = cands.rows.length < BATCH;
      await client.query(
        `UPDATE result_revisions
         SET notifications_cursor = $1, notifications_enqueued = $2
         WHERE revision_number = $3`,
        [lastId, done, rev.revision_number],
      );
    }

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    logger.error('Publication notification check failed', { error: (err as Error).message });
  } finally {
    client.release();
  }
}

// Department Signed Webhook Dispatcher using FOR UPDATE SKIP LOCKED lease claiming (multi-replica safe)
async function dispatchDepartmentWebhooks(): Promise<void> {
  const nowIso = await clock.nowIso();
  const client = await pool.connect();
  let claimedRows: Array<{
    id: string;
    webhook_url: string;
    payload: unknown;
    attempts: number;
  }> = [];

  try {
    await client.query('BEGIN');
    const claimed = await client.query<{
      id: string;
      webhook_url: string;
      payload: unknown;
      attempts: number;
    }>(
      `SELECT id, webhook_url, payload, attempts
       FROM department_webhook_deliveries
       WHERE status = 'PENDING' AND next_retry_at <= NOW()
       ORDER BY created_at ASC
       LIMIT 20
       FOR UPDATE SKIP LOCKED`,
    );
    claimedRows = claimed.rows;
    if (claimedRows.length > 0) {
      await client.query(
        `UPDATE department_webhook_deliveries
         SET next_retry_at = NOW() + interval '30 seconds'
         WHERE id = ANY($1::text[])`,
        [claimedRows.map((r) => r.id)],
      );
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    logger.error('Webhook claim error', { error: (err as Error).message });
    return;
  } finally {
    client.release();
  }

  for (const row of claimedRows) {
    const bodyJson = JSON.stringify(row.payload);
    const sig = signDepartmentWebhook(bodyJson, nowIso, row.id, DEPT_SECRET);
    try {
      const resp = await fetch(row.webhook_url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-pariksha-signature': sig,
          'x-pariksha-timestamp': nowIso,
          'x-pariksha-delivery-id': row.id,
        },
        body: bodyJson,
        signal: AbortSignal.timeout(2500),
      });
      if (resp.ok) {
        await pool.query(
          `UPDATE department_webhook_deliveries SET status = 'DELIVERED', delivered_at = NOW(), attempts = attempts + 1 WHERE id = $1`,
          [row.id],
        );
      } else {
        throw new Error(`HTTP ${resp.status}`);
      }
    } catch (err) {
      const nextAttempts = Number(row.attempts) + 1;
      const backoffSec = Math.min(300, Math.pow(2, Math.min(nextAttempts, 8)));
      await pool.query(
        `UPDATE department_webhook_deliveries
         SET attempts = $1, last_error = $2, next_retry_at = NOW() + ($3 || ' seconds')::interval
         WHERE id = $4`,
        [nextAttempts, (err as Error).message, String(backoffSec), row.id],
      );
    }
  }
}

app.use(createSafeErrorHandler(logger));

async function main(): Promise<void> {
  await runMigrations(pool);
  const broker = await connectBroker();
  brokerHealthy = true;
  const relay = startOutboxRelay(pool, broker.channel);

  await consumeQueue(
    broker.channel,
    QUEUES.RESULTS_PROJECTION,
    async (env) => {
      await handleProjectionEvent(env.eventType, env.version, env.eventId, env.occurredAt, env.payload);
    },
    { prefetch: 30 },
  );

  const pubTimer = setInterval(() => void checkPublicationNotifications(), 500);
  const whTimer = setInterval(() => void dispatchDepartmentWebhooks(), 1000);

  const server = app.listen(PORT, () => {
    logger.info(`results-service listening on port ${PORT}`);
  });

  registerGracefulShutdown(logger, async () => {
    clearInterval(pubTimer);
    clearInterval(whTimer);
    relay.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await broker.connection.close().catch(() => {});
    await pool.end();
    if (readPool !== pool) await readPool.end().catch(() => {});
    redis.disconnect();
  });
}

main().catch((err) => {
  logger.error('Fatal startup error', { error: (err as Error).message });
  process.exit(1);
});
