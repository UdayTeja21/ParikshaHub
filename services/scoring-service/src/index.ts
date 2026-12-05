import express from 'express';
import cors from 'cors';
import { Redis } from 'ioredis';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  assertProductionConfig,
  correlationMiddleware,
  createDbPool,
  createSafeErrorHandler,
  getCorsOptions,
  Logger,
  requireAuth,
  assertCandidateAccess,
  SystemClock,
  connectBroker,
  consumeQueue,
  startOutboxRelay,
  insertOutboxEvent,
  insertOutboxEventsBatch,
  claimEventIdempotent,
  ObjectStore,
  registerGracefulShutdown,
  registerObservabilityRoutes,
  securityHeadersMiddleware,
  sha256Hex,
  normaliseScores,
  explainScoreDiff,
  EXCHANGE_EVENTS,
  EXCHANGE_DLX,
  type ApplicationSubmittedPayload,
  type SeatAssignedPayload,
  type QuestionKey,
} from '@parikshahub/shared';
import { runMigrations } from './db/migrate.js';

assertProductionConfig();

const logger = new Logger('scoring-service');
const PORT = Number(process.env.PORT ?? 3003);

const pool = createDbPool('pariksha_scoring');
const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379');
const clock = new SystemClock(redis);
const s3 = new ObjectStore();

let brokerHealthy = false;

const app = express();
app.use(securityHeadersMiddleware);
app.use(cors(getCorsOptions()));
app.use(express.json({ limit: '15mb' }));
app.use(correlationMiddleware);

registerObservabilityRoutes(app, {
  serviceName: 'scoring-service',
  pool,
  redis,
  brokerHealthy: () => brokerHealthy,
});

app.get('/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ status: 'ok', service: 'scoring-service', now: await clock.nowIso() });
  } catch (err) {
    res.status(500).json({ status: 'error', error: (err as Error).message });
  }
});

const SheetInputSchema = z.object({
  sheetId: z.string().min(1),
  candidateId: z.string().min(1),
  shiftId: z.string().min(1),
  centreId: z.string().min(1),
  responses: z.record(z.string(), z.string()).default({}),
  unreadable: z.boolean().default(false),
  corrupt: z.boolean().default(false),
  imageBase64: z.string().optional(),
});

// Scenario 7: Resumable chunked hub upload
app.post('/api/scans/batches/init', requireAuth('admin', 'service', 'reviewer'), async (req, res) => {
  const { batchId, hubId, shiftId, totalChunks } = req.body as {
    batchId: string;
    hubId: string;
    shiftId: string;
    totalChunks: number;
  };
  if (!batchId || !hubId || !shiftId || !totalChunks) {
    res.status(400).json({ error: 'Missing batch fields' });
    return;
  }
  const existing = await pool.query('SELECT * FROM upload_batches WHERE batch_id = $1', [batchId]);
  if (existing.rowCount && existing.rowCount > 0) {
    res.json({ batch: existing.rows[0], resumed: true });
    return;
  }
  const inserted = await pool.query(
    `INSERT INTO upload_batches (batch_id, hub_id, shift_id, total_chunks, received_chunks, status)
     VALUES ($1,$2,$3,$4,'[]'::jsonb,'IN_PROGRESS') RETURNING *`,
    [batchId, hubId, shiftId, totalChunks],
  );
  res.status(201).json({ batch: inserted.rows[0], resumed: false });
});

app.put('/api/scans/batches/:batchId/chunks/:chunkIndex', requireAuth('admin', 'service', 'reviewer'), async (req, res) => {
  const { batchId } = req.params;
  const chunkIndex = Number(req.params.chunkIndex);
  const sheets = z.array(SheetInputSchema).parse(req.body.sheets ?? []);
  const checksum = sha256Hex(JSON.stringify(sheets));

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const batchRes = await client.query('SELECT * FROM upload_batches WHERE batch_id = $1 FOR UPDATE', [batchId]);
    if (batchRes.rowCount === 0) {
      await client.query('ROLLBACK');
      res.status(404).json({ error: 'Batch not found' });
      return;
    }
    const batch = batchRes.rows[0];
    if (batch.status === 'COMPLETED') {
      await client.query('COMMIT');
      res.json({ batchId, status: 'COMPLETED', duplicateIgnored: true });
      return;
    }

    await client.query(
      `INSERT INTO upload_chunks (batch_id, chunk_index, payload, checksum)
       VALUES ($1,$2,$3::jsonb,$4)
       ON CONFLICT (batch_id, chunk_index) DO NOTHING`,
      [batchId, chunkIndex, JSON.stringify(sheets), checksum],
    );

    const received = new Set<number>(batch.received_chunks as number[]);
    received.add(chunkIndex);
    const updatedArr = [...received].sort((a, b) => a - b);
    await client.query(`UPDATE upload_batches SET received_chunks = $1::jsonb WHERE batch_id = $2`, [
      JSON.stringify(updatedArr),
      batchId,
    ]);
    await client.query('COMMIT');
    res.json({ batchId, chunkIndex, receivedChunks: updatedArr });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: (err as Error).message });
  } finally {
    client.release();
  }
});

app.post('/api/scans/batches/:batchId/complete', requireAuth('admin', 'service', 'reviewer'), async (req, res) => {
  const { batchId } = req.params;
  const nowIso = await clock.nowIso();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const batchRes = await client.query('SELECT * FROM upload_batches WHERE batch_id = $1 FOR UPDATE', [batchId]);
    if (batchRes.rowCount === 0) {
      await client.query('ROLLBACK');
      res.status(404).json({ error: 'Batch not found' });
      return;
    }
    const batch = batchRes.rows[0];
    if (batch.status === 'COMPLETED') {
      await client.query('COMMIT');
      res.json({ batchId, status: 'COMPLETED', duplicateIgnored: true, enqueued: 0 });
      return;
    }
    const received = batch.received_chunks as number[];
    if (received.length < Number(batch.total_chunks)) {
      await client.query('ROLLBACK');
      res.status(409).json({
        error: 'Incomplete batch, missing chunks',
        receivedChunks: received,
        totalChunks: batch.total_chunks,
      });
      return;
    }

    const chunks = await client.query(
      `SELECT payload FROM upload_chunks WHERE batch_id = $1 ORDER BY chunk_index ASC`,
      [batchId],
    );
    let enqueued = 0;
    for (const row of chunks.rows) {
      const sheets = row.payload as Array<z.infer<typeof SheetInputSchema>>;
      for (const s of sheets) {
        await insertOutboxEvent(client, {
          routingKey: 'scan.ingest.v1',
          eventType: 'scan.ingest.requested',
          version: 1,
          producer: 'scoring-service',
          occurredAt: nowIso,
          payload: s,
        });
        enqueued += 1;
      }
    }

    await client.query(
      `UPDATE upload_batches SET status = 'COMPLETED', completed_at = $1::timestamptz WHERE batch_id = $2`,
      [nowIso, batchId],
    );
    await client.query('COMMIT');
    res.json({ batchId, status: 'COMPLETED', enqueued });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: (err as Error).message });
  } finally {
    client.release();
  }
});

// Direct batch ingest (convenience endpoint used by simulators/tests)
app.post('/api/scans/ingest-direct', requireAuth('admin', 'service', 'reviewer'), async (req, res) => {
  const sheets = z.array(SheetInputSchema).parse(req.body.sheets ?? []);
  const nowIso = await clock.nowIso();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const s of sheets) {
      await insertOutboxEvent(client, {
        routingKey: 'scan.ingest.v1',
        eventType: 'scan.ingest.requested',
        version: 1,
        producer: 'scoring-service',
        occurredAt: nowIso,
        payload: s,
      });
    }
    await client.query('COMMIT');
    res.status(202).json({ enqueued: sheets.length });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: (err as Error).message });
  } finally {
    client.release();
  }
});

// Scenario 15: Late / out-of-order offline centre attendance
app.post('/api/attendance', requireAuth('admin', 'service', 'reviewer'), async (req, res) => {
  const BodySchema = z.object({
    centreId: z.string().min(1),
    shiftId: z.string().min(1),
    records: z.array(
      z.object({
        candidateId: z.string().min(1),
        status: z.enum(['PRESENT', 'ABSENT']),
      }),
    ),
  });
  const parsed = BodySchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const { centreId, shiftId, records } = parsed.data;
  const nowIso = await clock.nowIso();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    let flaggedAbsentCount = 0;
    for (const r of records) {
      await client.query(
        `INSERT INTO attendance_records (candidate_id, shift_id, centre_id, status, recorded_at)
         VALUES ($1,$2,$3,$4,$5::timestamptz)
         ON CONFLICT (candidate_id, shift_id) DO UPDATE SET status = EXCLUDED.status, recorded_at = EXCLUDED.recorded_at`,
        [r.candidateId, shiftId, centreId, r.status, nowIso],
      );

      if (r.status === 'ABSENT') {
        // Retroactively flag any already-ingested or scored sheet!
        const flagged = await client.query(
          `UPDATE answer_sheets
           SET status = 'FLAGGED_ABSENT', error_reason = 'Candidate marked ABSENT in centre attendance', raw_score = NULL, updated_at = $1::timestamptz
           WHERE candidate_id = $2 AND shift_id = $3
           RETURNING sheet_id`,
          [nowIso, r.candidateId, shiftId],
        );
        if (flagged.rowCount && flagged.rowCount > 0) {
          flaggedAbsentCount += 1;
          await insertOutboxEvent(client, {
            routingKey: 'sheet.flagged_absent.v1',
            eventType: 'sheet.flagged_absent',
            version: 1,
            producer: 'scoring-service',
            occurredAt: nowIso,
            payload: {
              sheetId: flagged.rows[0].sheet_id,
              candidateId: r.candidateId,
              shiftId,
              centreId,
            },
          });
        }
      }
    }
    await client.query('COMMIT');
    res.json({ recorded: records.length, flaggedAbsentCount });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: (err as Error).message });
  } finally {
    client.release();
  }
});

// Scenario 8 & 16: Human review queue & corrupt sheet alerts
app.get('/api/reviews/queue', requireAuth('reviewer', 'admin'), async (_req, res) => {
  const sheets = await pool.query(
    `SELECT sheet_id, candidate_id, shift_id, centre_id, status, error_reason, sheet_object_key, created_at
     FROM answer_sheets WHERE status IN ('NEEDS_REVIEW', 'CORRUPT', 'FLAGGED_ABSENT') ORDER BY created_at ASC LIMIT 500`,
  );
  const alerts = await pool.query(`SELECT * FROM operator_alerts ORDER BY created_at DESC LIMIT 100`);
  res.json({ queue: sheets.rows, alerts: alerts.rows });
});

app.post('/api/reviews/:sheetId/resolve', requireAuth('reviewer', 'admin'), async (req, res) => {
  const { sheetId } = req.params;
  const responses = z.record(z.string(), z.string()).parse(req.body.responses ?? {});
  const nowIso = await clock.nowIso();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const updated = await client.query(
      `UPDATE answer_sheets
       SET responses = $1::jsonb, status = 'INGESTED', error_reason = NULL, updated_at = $2::timestamptz
       WHERE sheet_id = $3 AND status = 'NEEDS_REVIEW'
       RETURNING *`,
      [JSON.stringify(responses), nowIso, sheetId],
    );
    if (updated.rowCount === 0) {
      await client.query('ROLLBACK');
      res.status(404).json({ error: 'Sheet not found in NEEDS_REVIEW state' });
      return;
    }

    // If an answer key already exists for this shift, automatically enqueue scoring for the resolved sheet
    const sheetRow = updated.rows[0];
    const latestKey = await client.query(
      `SELECT MAX(key_version)::int AS max_v FROM answer_keys WHERE shift_id = $1`,
      [sheetRow.shift_id],
    );
    const keyVersion = latestKey.rows[0]?.max_v;
    if (keyVersion) {
      const autoRunId = `SCORE-REV-${randomUUID().slice(0, 8)}`;
      await client.query(
        `INSERT INTO scoring_runs (id, key_version, status, total_sheets, scored_sheets, created_at)
         VALUES ($1,$2,'QUEUED',1,0,$3::timestamptz)`,
        [autoRunId, keyVersion, nowIso],
      );
      await insertOutboxEvent(client, {
        routingKey: 'scoring.job.v1',
        eventType: 'scoring.job.requested',
        version: 1,
        producer: 'scoring-service',
        occurredAt: nowIso,
        payload: {
          scoringRunId: autoRunId,
          sheetId: sheetRow.sheet_id,
          candidateId: sheetRow.candidate_id,
          shiftId: sheetRow.shift_id,
          keyVersion,
        },
      });
    }

    await client.query('COMMIT');
    res.json({ sheet: sheetRow, autoEnqueuedKeyVersion: keyVersion ?? null });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: (err as Error).message });
  } finally {
    client.release();
  }
});

// Candidate's own answer sheet access (Invariant 10)
app.get('/api/sheets/candidate/:candidateId', requireAuth('candidate', 'admin', 'reviewer'), async (req, res) => {
  const { candidateId } = req.params;
  if (!assertCandidateAccess(req, candidateId)) {
    res.status(403).json({ error: 'Access denied: cannot view another candidate answer sheet' });
    return;
  }
  const { rows } = await pool.query('SELECT * FROM answer_sheets WHERE candidate_id = $1', [candidateId]);
  if (rows.length === 0) {
    res.status(404).json({ error: 'Answer sheet not found' });
    return;
  }
  res.json(rows[0]);
});

// Versioned Answer Keys
const PublishKeySchema = z.object({
  shiftId: z.string().min(1),
  keyVersion: z.number().int().positive(),
  status: z.enum(['PROVISIONAL', 'FINAL']),
  reason: z.string().default('Initial key'),
  questions: z.array(
    z.object({
      questionNumber: z.number().int().positive(),
      correctOptions: z.array(z.string().min(1)).min(1),
      dropped: z.boolean().default(false),
    }),
  ),
});

app.post('/api/keys', requireAuth('admin', 'reviewer'), async (req, res) => {
  const parsed = PublishKeySchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const d = parsed.data;
  const nowIso = await clock.nowIso();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO answer_keys (shift_id, key_version, status, reason, questions, created_at)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6::timestamptz)
       ON CONFLICT (shift_id, key_version) DO UPDATE SET
         status = EXCLUDED.status,
         reason = EXCLUDED.reason,
         questions = EXCLUDED.questions`,
      [d.shiftId, d.keyVersion, d.status, d.reason, JSON.stringify(d.questions), nowIso],
    );
    await insertOutboxEvent(client, {
      routingKey: 'scoring.key_revised.v1',
      eventType: 'scoring.key_revised',
      version: 1,
      producer: 'scoring-service',
      occurredAt: nowIso,
      payload: {
        shiftId: d.shiftId,
        keyVersion: d.keyVersion,
        status: d.status,
        reason: d.reason,
      },
    });
    await client.query('COMMIT');
    res.status(201).json({ shiftId: d.shiftId, keyVersion: d.keyVersion, status: d.status });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: (err as Error).message });
  } finally {
    client.release();
  }
});

app.get('/api/keys', requireAuth('admin', 'reviewer', 'candidate'), async (_req, res) => {
  const { rows } = await pool.query('SELECT * FROM answer_keys ORDER BY shift_id, key_version ASC');
  res.json({ keys: rows });
});

// Scenario 9: Resolve objection -> emits objection.resolved.v1
app.post('/api/objections/:objectionId/resolve', requireAuth('admin', 'reviewer'), async (req, res) => {
  const { objectionId } = req.params;
  const BodySchema = z.object({
    candidateId: z.string(),
    shiftId: z.string(),
    questionNumber: z.number().int(),
    status: z.enum(['UPHELD', 'REJECTED']),
    paymentId: z.string().default(''),
    amountInr: z.number().int().default(100),
  });
  const parsed = BodySchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const nowIso = await clock.nowIso();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await insertOutboxEvent(client, {
      routingKey: 'objection.resolved.v1',
      eventType: 'objection.resolved',
      version: 1,
      producer: 'scoring-service',
      occurredAt: nowIso,
      payload: {
        objectionId,
        ...parsed.data,
        resolvedAt: nowIso,
      },
    });
    await client.query('COMMIT');
    res.json({ objectionId, status: parsed.data.status });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: (err as Error).message });
  } finally {
    client.release();
  }
});

// Trigger scoring / re-scoring across sheets in keyset-paginated 1,000-row batches
app.post('/api/scoring/run', requireAuth('admin', 'service'), async (req, res) => {
  const keyVersion = Number(req.body?.keyVersion ?? 1);
  const shiftId = req.body?.shiftId ? String(req.body.shiftId) : null;
  const runId = `SCORE-${randomUUID().slice(0, 10)}`;
  const nowIso = await clock.nowIso();

  const client = await pool.connect();
  try {
    const countRes = await client.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt
       FROM answer_sheets
       WHERE status IN ('INGESTED', 'SCORED')
         AND (scored_key_version IS NULL OR scored_key_version < $1)
         AND ($2::text IS NULL OR shift_id = $2)`,
      [keyVersion, shiftId],
    );
    const totalSheets = Number(countRes.rows[0]?.cnt ?? 0);

    await client.query(
      `INSERT INTO scoring_runs (id, key_version, status, total_sheets, scored_sheets, created_at)
       VALUES ($1,$2,'QUEUED',$3,0,$4::timestamptz)`,
      [runId, keyVersion, totalSheets, nowIso],
    );

    const CHUNK = 1000;
    let lastSheetId = '';
    while (true) {
      await client.query('BEGIN');
      const sheetsRes = await client.query<{
        sheet_id: string;
        candidate_id: string;
        shift_id: string;
      }>(
        `SELECT sheet_id, candidate_id, shift_id
         FROM answer_sheets
         WHERE status IN ('INGESTED', 'SCORED')
           AND (scored_key_version IS NULL OR scored_key_version < $1)
           AND ($2::text IS NULL OR shift_id = $2)
           AND sheet_id > $3
         ORDER BY sheet_id ASC
         LIMIT $4`,
        [keyVersion, shiftId, lastSheetId, CHUNK],
      );
      if (sheetsRes.rows.length === 0) {
        await client.query('COMMIT');
        break;
      }
      lastSheetId = sheetsRes.rows[sheetsRes.rows.length - 1].sheet_id;

      await insertOutboxEventsBatch(
        client,
        sheetsRes.rows.map((s) => ({
          routingKey: 'scoring.job.v1',
          eventType: 'scoring.job.requested',
          version: 1,
          producer: 'scoring-service',
          occurredAt: nowIso,
          payload: {
            scoringRunId: runId,
            sheetId: s.sheet_id,
            candidateId: s.candidate_id,
            shiftId: s.shift_id,
            keyVersion,
          },
        })),
      );
      await client.query('COMMIT');
      if (sheetsRes.rows.length < CHUNK) break;
    }

    res.status(202).json({ scoringRunId: runId, keyVersion, totalSheets });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: (err as Error).message });
  } finally {
    client.release();
  }
});

app.get('/api/scoring/status', requireAuth('admin', 'reviewer', 'service'), async (_req, res) => {
  const { rows } = await pool.query(`
    SELECT status, COUNT(*)::int AS count
    FROM answer_sheets
    GROUP BY status
  `);
  const runs = await pool.query(`SELECT * FROM scoring_runs ORDER BY created_at DESC LIMIT 10`);
  res.json({ sheetCounts: rows, recentRuns: runs.rows });
});

// Normalise + Publish Results (Scenario 10, 12, 14)
app.post('/api/results/publish', requireAuth('admin', 'service'), async (req, res) => {
  const BodySchema = z.object({
    keyVersion: z.number().int().positive(),
    normalisationVersion: z.number().int().positive(),
    revisionNumber: z.number().int().positive(),
    reason: z.string().min(1),
    publishedAt: z.string().optional(), // ISO timestamp for announced minute (Scenario 12)
    allowProvisional: z.boolean().default(false),
    injectBuggyShiftOffset: z.record(z.string(), z.number()).optional(), // For testing Scenario 14!
  });
  const parsed = BodySchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const d = parsed.data;
  const nowIso = await clock.nowIso();
  const publishedAt = d.publishedAt ?? nowIso;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Invariant 6 check: block publication if any sheet is still NEEDS_REVIEW or unscored against keyVersion!
    if (!d.allowProvisional) {
      const pendingReview = await client.query(
        `SELECT COUNT(*)::int AS cnt FROM answer_sheets WHERE status = 'NEEDS_REVIEW'`,
      );
      if (Number(pendingReview.rows[0].cnt) > 0) {
        await client.query('ROLLBACK');
        res.status(409).json({
          error: 'Cannot publish final results while sheets remain in NEEDS_REVIEW',
          pendingReviewCount: Number(pendingReview.rows[0].cnt),
        });
        return;
      }
      const unscored = await client.query(
        `SELECT COUNT(*)::int AS cnt FROM answer_sheets
         WHERE status IN ('INGESTED', 'SCORED') AND (scored_key_version IS NULL OR scored_key_version < $1)`,
        [d.keyVersion],
      );
      if (Number(unscored.rows[0].cnt) > 0) {
        await client.query('ROLLBACK');
        res.status(409).json({
          error: 'Cannot publish: not all sheets have been scored against target keyVersion',
          unscoredCount: Number(unscored.rows[0].cnt),
        });
        return;
      }
      const keyStatusRes = await client.query(
        `SELECT COUNT(*)::int AS non_final FROM answer_keys WHERE key_version = $1 AND status != 'FINAL'`,
        [d.keyVersion],
      );
      if (Number(keyStatusRes.rows[0].non_final) > 0) {
        await client.query('ROLLBACK');
        res.status(409).json({ error: 'Cannot publish final results using a non-FINAL answer key' });
        return;
      }
    }

    const { rows: scoredSheets } = await client.query(
      `SELECT s.*, COALESCE(p.dob, '1998-01-01') AS dob
       FROM answer_sheets s
       LEFT JOIN candidate_profiles p ON s.candidate_id = p.candidate_id
       WHERE s.status = 'SCORED' AND s.scored_key_version = $1
       ORDER BY s.candidate_id ASC`,
      [d.keyVersion],
    );

    // Load keys for marks-diff explanation if keyVersion > 1
    const keysRes = await client.query(`SELECT shift_id, key_version, questions FROM answer_keys WHERE key_version <= $1`, [
      d.keyVersion,
    ]);
    const keysByShift = new Map<string, Map<number, QuestionKey[]>>();
    for (const k of keysRes.rows) {
      const m = keysByShift.get(k.shift_id) ?? new Map<number, QuestionKey[]>();
      m.set(Number(k.key_version), k.questions as QuestionKey[]);
      keysByShift.set(k.shift_id, m);
    }

    const normInput = scoredSheets.map((s) => {
      const offset = d.injectBuggyShiftOffset?.[s.shift_id] ?? 0;
      return {
        candidateId: s.candidate_id as string,
        shiftId: s.shift_id as string,
        rawScore: Number(s.raw_score) + offset,
        wrongCount: Number(s.wrong_count),
        dob: s.dob as string,
      };
    });

    const normOut = normaliseScores(normInput);
    const normMap = new Map(normOut.results.map((r) => [r.candidateId, r.normalisedScore]));

    await client.query(
      `INSERT INTO normalisation_runs (normalisation_version, key_version, revision_number, reason, overall_mean, overall_std_dev, shift_stats, computed_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::timestamptz)
       ON CONFLICT (normalisation_version) DO UPDATE SET
         overall_mean = EXCLUDED.overall_mean,
         overall_std_dev = EXCLUDED.overall_std_dev,
         shift_stats = EXCLUDED.shift_stats,
         reason = EXCLUDED.reason`,
      [
        d.normalisationVersion,
        d.keyVersion,
        d.revisionNumber,
        d.reason,
        normOut.overallMean,
        normOut.overallStdDev,
        JSON.stringify(normOut.shiftStats),
        nowIso,
      ],
    );

    const scoresPayload = scoredSheets.map((s) => {
      const shiftKeys = keysByShift.get(s.shift_id);
      const prevKey = shiftKeys?.get(d.keyVersion - 1);
      const currKey = shiftKeys?.get(d.keyVersion);
      const marksDiff =
        prevKey && currKey
          ? explainScoreDiff(s.responses as Record<string, string>, prevKey, currKey)
          : [];
      return {
        candidateId: s.candidate_id,
        shiftId: s.shift_id,
        sheetId: s.sheet_id,
        sheetObjectKey: s.sheet_object_key,
        keyVersion: d.keyVersion,
        rawScore: Number(s.raw_score),
        normalisedScore: normMap.get(s.candidate_id) ?? Number(s.raw_score),
        correctCount: Number(s.correct_count),
        wrongCount: Number(s.wrong_count),
        blankCount: Number(s.blank_count),
        dob: s.dob,
        marksDiff,
      };
    });

    // Chunk normalised score events (<=1,000 candidates per RabbitMQ message) for 9-lakh scale
    const NORM_CHUNK = 1000;
    const totalBatches = Math.max(1, Math.ceil(scoresPayload.length / NORM_CHUNK));
    const normEvents = [];
    for (let b = 0; b < totalBatches; b++) {
      const slice = scoresPayload.slice(b * NORM_CHUNK, (b + 1) * NORM_CHUNK);
      normEvents.push({
        routingKey: 'normalisation.computed.v1',
        eventType: 'normalisation.computed',
        version: 1,
        producer: 'scoring-service',
        occurredAt: nowIso,
        payload: {
          normalisationVersion: d.normalisationVersion,
          keyVersion: d.keyVersion,
          revisionNumber: d.revisionNumber,
          reason: d.reason,
          overallMean: normOut.overallMean,
          overallStdDev: normOut.overallStdDev,
          shiftStats: normOut.shiftStats,
          batchIndex: b,
          totalBatches,
          totalCandidates: scoresPayload.length,
          scores: slice,
        },
      });
    }

    const EVENT_BATCH = 50;
    for (let i = 0; i < normEvents.length; i += EVENT_BATCH) {
      await insertOutboxEventsBatch(client, normEvents.slice(i, i + EVENT_BATCH));
    }

    const publicationId = `PUB-REV${d.revisionNumber}-${randomUUID().slice(0, 6)}`;
    await insertOutboxEvent(client, {
      routingKey: 'result.published.v1',
      eventType: 'result.published',
      version: 1,
      producer: 'scoring-service',
      occurredAt: nowIso,
      payload: {
        publicationId,
        revisionNumber: d.revisionNumber,
        reason: d.reason,
        keyVersion: d.keyVersion,
        normalisationVersion: d.normalisationVersion,
        publishedAt,
      },
    });

    await client.query('COMMIT');
    res.status(202).json({
      publicationId,
      revisionNumber: d.revisionNumber,
      normalisationVersion: d.normalisationVersion,
      keyVersion: d.keyVersion,
      publishedAt,
      scoredCount: scoresPayload.length,
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    logger.error('Failed to publish results', { error: (err as Error).message });
    res.status(500).json({ error: (err as Error).message });
  } finally {
    client.release();
  }
});

async function handleProfileSync(eventType: string, eventId: string, payload: unknown): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const claimed = await claimEventIdempotent(client, eventId, 'scoring-service-profile-sync');
    if (!claimed) {
      await client.query('COMMIT');
      return;
    }
    if (eventType === 'application.submitted') {
      const p = payload as ApplicationSubmittedPayload;
      await client.query(
        `INSERT INTO candidate_profiles (candidate_id, dob)
         VALUES ($1,$2) ON CONFLICT (candidate_id) DO UPDATE SET dob = EXCLUDED.dob`,
        [p.candidateId, p.dob],
      );
    } else if (eventType === 'allocation.seat_assigned') {
      const p = payload as SeatAssignedPayload;
      await client.query(
        `INSERT INTO candidate_profiles (candidate_id, dob, shift_id, centre_id)
         VALUES ($1, '1998-01-01', $2, $3)
         ON CONFLICT (candidate_id) DO UPDATE SET shift_id = EXCLUDED.shift_id, centre_id = EXCLUDED.centre_id`,
        [p.candidateId, p.shiftId, p.centreId],
      );
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

app.use(createSafeErrorHandler(logger));

async function main(): Promise<void> {
  await runMigrations(pool);
  await s3.ensureBucket();
  const broker = await connectBroker();
  brokerHealthy = true;
  const relay = startOutboxRelay(pool, broker.channel);

  const syncQueue = 'q.scoring.profile_sync';
  await broker.channel.assertQueue(syncQueue, { durable: true, deadLetterExchange: EXCHANGE_DLX });
  await broker.channel.bindQueue(syncQueue, EXCHANGE_EVENTS, 'application.submitted.*');
  await broker.channel.bindQueue(syncQueue, EXCHANGE_EVENTS, 'allocation.seat_assigned.*');

  await consumeQueue(
    broker.channel,
    syncQueue,
    async (env) => {
      await handleProfileSync(env.eventType, env.eventId, env.payload);
    },
    { prefetch: 25 },
  );

  const server = app.listen(PORT, () => {
    logger.info(`scoring-service listening on port ${PORT}`);
  });

  registerGracefulShutdown(logger, async () => {
    relay.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await broker.connection.close().catch(() => {});
    await pool.end();
    redis.disconnect();
  });
}

main().catch((err) => {
  logger.error('Fatal startup error', { error: (err as Error).message });
  process.exit(1);
});
