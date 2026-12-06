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
  EXCHANGE_EVENTS,
  EXCHANGE_DLX,
  allocateSingleApplicant,
  type ApplicantForAllocation,
  type CentreShiftSlot,
  type SeatAssignment,
  type ApplicationSubmittedPayload,
  type FeePaidPayload,
  type PhotoUpdatedPayload,
} from '@parikshahub/shared';
import { runMigrations } from './db/migrate.js';

assertProductionConfig();

const logger = new Logger('allocation-service');
const PORT = Number(process.env.PORT ?? 3002);

const pool = createDbPool('pariksha_allocation');
const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379');
const clock = new SystemClock(redis);
const s3 = new ObjectStore();

let brokerHealthy = false;

const app = express();
app.use(securityHeadersMiddleware);
app.use(cors(getCorsOptions()));
app.use(express.json({ limit: '5mb' }));
app.use(correlationMiddleware);

registerObservabilityRoutes(app, {
  serviceName: 'allocation-service',
  pool,
  redis,
  brokerHealthy: () => brokerHealthy,
});

app.get('/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ status: 'ok', service: 'allocation-service', now: await clock.nowIso() });
  } catch (err) {
    res.status(500).json({ status: 'error', error: (err as Error).message });
  }
});

// Seed centres
const SeedCentresSchema = z.object({
  centres: z.array(
    z.object({
      centreId: z.string(),
      shiftId: z.string(),
      centreName: z.string(),
      districtId: z.string(),
      totalCapacity: z.number().int().positive(),
      groundFloorCapacity: z.number().int().nonnegative(),
      scribeCapacity: z.number().int().nonnegative(),
    }),
  ),
});

app.post('/api/centres/seed', requireAuth('admin', 'service'), async (req, res) => {
  const parsed = SeedCentresSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const c of parsed.data.centres) {
      await client.query(
        `INSERT INTO centres (centre_id, shift_id, centre_name, district_id, total_capacity, ground_floor_capacity, scribe_capacity, is_cancelled)
         VALUES ($1,$2,$3,$4,$5,$6,$7,FALSE)
         ON CONFLICT (centre_id, shift_id) DO UPDATE SET
           centre_name = EXCLUDED.centre_name,
           district_id = EXCLUDED.district_id,
           total_capacity = EXCLUDED.total_capacity,
           ground_floor_capacity = EXCLUDED.ground_floor_capacity,
           scribe_capacity = EXCLUDED.scribe_capacity`,
        [c.centreId, c.shiftId, c.centreName, c.districtId, c.totalCapacity, c.groundFloorCapacity, c.scribeCapacity],
      );
    }
    await client.query('COMMIT');
    res.status(201).json({ seeded: parsed.data.centres.length });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: (err as Error).message });
  } finally {
    client.release();
  }
});

app.get('/api/centres', async (_req, res) => {
  const { rows } = await pool.query(`
    SELECT c.*,
      COALESCE(a.occupied, 0)::int AS occupied,
      COALESCE(a.gf_occupied, 0)::int AS ground_floor_occupied,
      COALESCE(a.scribe_occupied, 0)::int AS scribe_occupied
    FROM centres c
    LEFT JOIN (
      SELECT centre_id, shift_id,
        COUNT(*) AS occupied,
        COUNT(*) FILTER (WHERE ground_floor) AS gf_occupied,
        COUNT(*) FILTER (WHERE scribe_assigned) AS scribe_occupied
      FROM allocations
      GROUP BY centre_id, shift_id
    ) a ON c.centre_id = a.centre_id AND c.shift_id = a.shift_id
    ORDER BY c.centre_id, c.shift_id
  `);
  res.json({ centres: rows });
});

// Trigger deterministic allocation run
app.post('/api/allocations/run', requireAuth('admin', 'service'), async (_req, res) => {
  const runId = `ALLOC-${randomUUID().slice(0, 10)}`;
  const nowIso = await clock.nowIso();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const countRes = await client.query(
      `SELECT COUNT(*)::int AS cnt FROM candidate_snapshots WHERE fee_settled = TRUE`,
    );
    const total = Number(countRes.rows[0].cnt);
    await client.query(
      `INSERT INTO allocation_runs (id, run_type, status, total_candidates, created_at)
       VALUES ($1, 'FULL', 'QUEUED', $2, $3::timestamptz)`,
      [runId, total, nowIso],
    );
    await insertOutboxEvent(client, {
      routingKey: 'allocation.run.full',
      eventType: 'allocation.run.requested',
      version: 1,
      producer: 'allocation-service',
      occurredAt: nowIso,
      payload: { allocationRunId: runId, runType: 'FULL' },
    });
    await client.query('COMMIT');
    res.status(202).json({ allocationRunId: runId, status: 'QUEUED', totalCandidates: total });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: (err as Error).message });
  } finally {
    client.release();
  }
});

app.get('/api/allocations/runs/:runId', requireAuth('admin', 'service'), async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM allocation_runs WHERE id = $1', [req.params.runId]);
  if (rows.length === 0) {
    res.status(404).json({ error: 'Allocation run not found' });
    return;
  }
  res.json(rows[0]);
});

// Scenario 3: Cancel centre 3 days before exam -> targeted minimal reallocation
app.post('/api/centres/:centreId/cancel', requireAuth('admin', 'service'), async (req, res) => {
  const { centreId } = req.params;
  const reason = String(req.body?.reason ?? 'Centre cancelled due to operational unavailability');
  const runId = `REALLOC-${randomUUID().slice(0, 10)}`;
  const nowIso = await clock.nowIso();

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const updated = await client.query(
      `UPDATE centres SET is_cancelled = TRUE WHERE centre_id = $1 RETURNING centre_id`,
      [centreId],
    );
    if (updated.rowCount === 0) {
      await client.query('ROLLBACK');
      res.status(404).json({ error: 'Centre not found' });
      return;
    }

    const affected = await client.query(
      `SELECT COUNT(*)::int AS cnt FROM allocations WHERE centre_id = $1`,
      [centreId],
    );

    await client.query(
      `INSERT INTO allocation_runs (id, run_type, status, total_candidates, created_at)
       VALUES ($1, 'REALLOCATE', 'QUEUED', $2, $3::timestamptz)`,
      [runId, Number(affected.rows[0].cnt), nowIso],
    );

    await insertOutboxEvent(client, {
      routingKey: 'allocation.run.reallocate',
      eventType: 'allocation.reallocation.requested',
      version: 1,
      producer: 'allocation-service',
      priority: 10,
      occurredAt: nowIso,
      payload: { allocationRunId: runId, runType: 'REALLOCATE', cancelledCentreId: centreId, reason },
    });

    await client.query('COMMIT');
    res.status(202).json({
      allocationRunId: runId,
      cancelledCentreId: centreId,
      affectedCandidates: Number(affected.rows[0].cnt),
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: (err as Error).message });
  } finally {
    client.release();
  }
});

app.get('/api/allocations', requireAuth('admin', 'reviewer', 'service'), async (_req, res) => {
  const { rows } = await pool.query(
    `SELECT a.*, c.name, c.dob
     FROM allocations a
     LEFT JOIN candidate_snapshots c ON a.candidate_id = c.candidate_id
     ORDER BY a.roll_number ASC LIMIT 500`,
  );
  res.json({ allocations: rows });
});

app.get('/api/allocations/:candidateId', requireAuth('candidate', 'admin', 'reviewer', 'service'), async (req, res) => {
  const { candidateId } = req.params;
  if (!assertCandidateAccess(req, candidateId)) {
    res.status(403).json({ error: 'Access denied' });
    return;
  }
  const { rows } = await pool.query('SELECT * FROM allocations WHERE candidate_id = $1', [candidateId]);
  if (rows.length === 0) {
    res.status(404).json({ error: 'Allocation not found' });
    return;
  }
  res.json(rows[0]);
});

// Scenario 4: Trigger bulk admit card generation in keyset-paginated 1,000-row batches
app.post('/api/admit-cards/generate-bulk', requireAuth('admin', 'service'), async (_req, res) => {
  const nowIso = await clock.nowIso();
  const client = await pool.connect();
  const CHUNK = 1000;
  let queued = 0;
  let totalAllocations = 0;
  let lastRoll = '';

  try {
    const cntRes = await client.query<{ cnt: number }>('SELECT COUNT(*)::int AS cnt FROM allocations');
    totalAllocations = Number(cntRes.rows[0]?.cnt ?? 0);

    while (true) {
      await client.query('BEGIN');
      const { rows: allocs } = await client.query<{
        candidate_id: string;
        roll_number: string;
        centre_id: string;
        centre_name: string;
        district_id: string;
        shift_id: string;
        seat_number: number;
        ground_floor: boolean;
        scribe_assigned: boolean;
        name: string;
        dob: string;
        photo_object_key: string;
        latest_version: number | null;
        latest_status: string | null;
      }>(
        `SELECT a.candidate_id, a.roll_number, a.centre_id, a.centre_name, a.district_id, a.shift_id,
                a.seat_number, a.ground_floor, a.scribe_assigned, c.name, c.dob, c.photo_object_key,
                ac.card_version AS latest_version, ac.status AS latest_status
         FROM allocations a
         JOIN candidate_snapshots c ON a.candidate_id = c.candidate_id
         LEFT JOIN LATERAL (
           SELECT card_version, status
           FROM admit_cards
           WHERE candidate_id = a.candidate_id
           ORDER BY card_version DESC
           LIMIT 1
         ) ac ON TRUE
         WHERE a.roll_number > $1
         ORDER BY a.roll_number ASC
         LIMIT $2`,
        [lastRoll, CHUNK],
      );

      if (allocs.length === 0) {
        await client.query('COMMIT');
        break;
      }
      lastRoll = allocs[allocs.length - 1].roll_number;

      const toQueue = allocs
        .filter((a) => a.latest_status !== 'VALID')
        .map((a) => ({
          ...a,
          nextVersion: a.latest_version !== null ? Number(a.latest_version) + 1 : 1,
        }));

      if (toQueue.length > 0) {
        await client.query(
          `INSERT INTO admit_cards (candidate_id, card_version, roll_number, centre_id, centre_name, shift_id, photo_object_key, status)
           SELECT u.candidate_id, u.card_version, u.roll_number, u.centre_id, u.centre_name, u.shift_id, u.photo_object_key, 'QUEUED'
           FROM UNNEST(
             $1::text[], $2::int[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[]
           ) AS u(candidate_id, card_version, roll_number, centre_id, centre_name, shift_id, photo_object_key)
           ON CONFLICT (candidate_id, card_version) DO NOTHING`,
          [
            toQueue.map((x) => x.candidate_id),
            toQueue.map((x) => x.nextVersion),
            toQueue.map((x) => x.roll_number),
            toQueue.map((x) => x.centre_id),
            toQueue.map((x) => x.centre_name),
            toQueue.map((x) => x.shift_id),
            toQueue.map((x) => x.photo_object_key),
          ],
        );

        await insertOutboxEventsBatch(
          client,
          toQueue.map((a) => ({
            routingKey: 'admit_card.generate.bulk',
            eventType: 'admit_card.generate.requested',
            version: 1,
            producer: 'allocation-service',
            priority: 1,
            occurredAt: nowIso,
            payload: {
              candidateId: a.candidate_id,
              candidateName: a.name,
              dob: a.dob,
              rollNumber: a.roll_number,
              cardVersion: a.nextVersion,
              centreId: a.centre_id,
              centreName: a.centre_name,
              districtId: a.district_id,
              shiftId: a.shift_id,
              seatNumber: a.seat_number,
              groundFloor: a.ground_floor,
              scribeAssigned: a.scribe_assigned,
              photoObjectKey: a.photo_object_key,
              urgent: false,
            },
          })),
        );
        queued += toQueue.length;
      }

      await client.query('COMMIT');
      if (allocs.length < CHUNK) break;
    }

    res.status(202).json({ queued, totalAllocations });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: (err as Error).message });
  } finally {
    client.release();
  }
});

// Self-service / on-demand seat allocation + admit card issuance for a fee-settled candidate
app.post('/api/allocations/:candidateId/issue-admit-card', requireAuth('candidate', 'admin', 'service'), async (req, res) => {
  const { candidateId } = req.params;
  if (!assertCandidateAccess(req, candidateId)) {
    res.status(403).json({ error: 'Access denied' });
    return;
  }

  const nowIso = await clock.nowIso();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(772026)');

    const snapRes = await client.query('SELECT * FROM candidate_snapshots WHERE candidate_id = $1', [candidateId]);
    if (snapRes.rowCount === 0) {
      await client.query('ROLLBACK');
      res.status(404).json({ error: 'Candidate application is not synced yet. Please retry in a moment.' });
      return;
    }
    const snap = snapRes.rows[0];
    if (!snap.fee_settled) {
      await client.query('ROLLBACK');
      res.status(400).json({ error: 'Exam fee settlement or waiver is required before seat allocation and admit card issuance.' });
      return;
    }

    let allocRow = (await client.query('SELECT * FROM allocations WHERE candidate_id = $1', [candidateId])).rows[0];
    if (!allocRow) {
      const { rows: centreRows } = await client.query('SELECT * FROM centres ORDER BY centre_id, shift_id');
      const slots: CentreShiftSlot[] = centreRows.map((c) => ({
        centreId: c.centre_id,
        centreName: c.centre_name,
        districtId: c.district_id,
        shiftId: c.shift_id,
        totalCapacity: Number(c.total_capacity),
        groundFloorCapacity: Number(c.ground_floor_capacity),
        scribeCapacity: Number(c.scribe_capacity),
        isCancelled: Boolean(c.is_cancelled),
      }));

      const { rows: existingRows } = await client.query(
        'SELECT candidate_id, application_id, centre_id, centre_name, district_id, shift_id, ground_floor, scribe_assigned, seat_number FROM allocations',
      );
      const existingAssignments: SeatAssignment[] = existingRows.map((r) => ({
        candidateId: r.candidate_id,
        applicationId: r.application_id,
        centreId: r.centre_id,
        centreName: r.centre_name,
        districtId: r.district_id,
        shiftId: r.shift_id,
        groundFloor: Boolean(r.ground_floor),
        scribeAssigned: Boolean(r.scribe_assigned),
        seatNumber: Number(r.seat_number),
      }));

      const applicant: ApplicantForAllocation = {
        applicationId: snap.application_id,
        candidateId: snap.candidate_id,
        districtPrefs: snap.district_prefs as [string, string, string],
        needsGroundFloor: Boolean(snap.needs_ground_floor),
        needsScribe: Boolean(snap.needs_scribe),
        submittedAt: new Date(snap.submitted_at).toISOString(),
      };

      const placed = allocateSingleApplicant(applicant, existingAssignments, slots);
      if (!placed) {
        await client.query('ROLLBACK');
        res.status(409).json({ error: 'No available seat capacity matching constraints across active centres.' });
        return;
      }

      const seqRes = await client.query<{ max_seq: number }>(
        `SELECT COALESCE(MAX(split_part(roll_number, '-', 2)::int), 0) AS max_seq
         FROM allocations
         WHERE roll_number ~ '^SRB26-[0-9]+$'`,
      );
      const nextRoll = `SRB26-${String(Number(seqRes.rows[0]?.max_seq ?? 0) + 1).padStart(6, '0')}`;

      allocRow = (
        await client.query(
          `INSERT INTO allocations
            (candidate_id, application_id, roll_number, centre_id, centre_name, district_id, shift_id, ground_floor, scribe_assigned, seat_number, allocation_version, allocated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,1,$11::timestamptz)
           RETURNING *`,
          [
            placed.candidateId,
            placed.applicationId,
            nextRoll,
            placed.centreId,
            placed.centreName,
            placed.districtId,
            placed.shiftId,
            placed.groundFloor,
            placed.scribeAssigned,
            placed.seatNumber,
            nowIso,
          ],
        )
      ).rows[0];

      await insertOutboxEvent(client, {
        routingKey: 'allocation.seat_assigned.v1',
        eventType: 'allocation.seat_assigned',
        version: 1,
        producer: 'allocation-service',
        occurredAt: nowIso,
        payload: {
          allocationRunId: `SELF-${candidateId}`,
          candidateId: allocRow.candidate_id,
          applicationId: allocRow.application_id,
          rollNumber: allocRow.roll_number,
          centreId: allocRow.centre_id,
          centreName: allocRow.centre_name,
          districtId: allocRow.district_id,
          shiftId: allocRow.shift_id,
          groundFloor: allocRow.ground_floor,
          scribeAssigned: allocRow.scribe_assigned,
          seatNumber: allocRow.seat_number,
          allocationVersion: 1,
          isReallocation: false,
        },
      });
    }

    const latestCard = (
      await client.query(
        'SELECT * FROM admit_cards WHERE candidate_id = $1 ORDER BY card_version DESC LIMIT 1',
        [candidateId],
      )
    ).rows[0];

    if (latestCard?.status === 'VALID' && latestCard.photo_object_key === snap.photo_object_key) {
      await client.query('COMMIT');
      res.json({ status: 'VALID', cardVersion: latestCard.card_version, allocation: allocRow, card: latestCard });
      return;
    }

    if (latestCard?.status === 'QUEUED' && latestCard.photo_object_key === snap.photo_object_key) {
      await client.query('COMMIT');
      res.status(202).json({ status: 'QUEUED', cardVersion: latestCard.card_version, allocation: allocRow, card: latestCard });
      return;
    }

    if (latestCard && (latestCard.status === 'VALID' || latestCard.status === 'QUEUED')) {
      await client.query(
        `UPDATE admit_cards SET status = 'INVALID', invalidation_reason = 'Superseded by updated candidate photo'
         WHERE candidate_id = $1 AND card_version = $2`,
        [candidateId, latestCard.card_version],
      );
    }

    const nextV = latestCard ? Number(latestCard.card_version) + 1 : 1;
    await client.query(
      `INSERT INTO admit_cards (candidate_id, card_version, roll_number, centre_id, centre_name, shift_id, photo_object_key, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'QUEUED')
       ON CONFLICT (candidate_id, card_version) DO NOTHING`,
      [
        allocRow.candidate_id,
        nextV,
        allocRow.roll_number,
        allocRow.centre_id,
        allocRow.centre_name,
        allocRow.shift_id,
        snap.photo_object_key,
      ],
    );

    await insertOutboxEvent(client, {
      routingKey: 'admit_card.generate.urgent',
      eventType: 'admit_card.generate.requested',
      version: 1,
      producer: 'allocation-service',
      priority: 10,
      occurredAt: nowIso,
      payload: {
        candidateId: allocRow.candidate_id,
        candidateName: snap.name ?? allocRow.candidate_id,
        dob: snap.dob ?? '',
        rollNumber: allocRow.roll_number,
        cardVersion: nextV,
        centreId: allocRow.centre_id,
        centreName: allocRow.centre_name,
        districtId: allocRow.district_id,
        shiftId: allocRow.shift_id,
        seatNumber: allocRow.seat_number,
        groundFloor: allocRow.ground_floor,
        scribeAssigned: allocRow.scribe_assigned,
        photoObjectKey: snap.photo_object_key,
        urgent: true,
      },
    });

    await client.query('COMMIT');
    res.status(202).json({ status: 'QUEUED', cardVersion: nextV, allocation: allocRow });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: (err as Error).message });
  } finally {
    client.release();
  }
});

// Scenario 6: Candidate checks admit card status while bulk generation is running
app.get('/api/admit-cards/:candidateId/status', requireAuth('candidate', 'admin', 'reviewer'), async (req, res) => {
  const { candidateId } = req.params;
  if (!assertCandidateAccess(req, candidateId)) {
    res.status(403).json({ error: 'Access denied' });
    return;
  }
  const { rows } = await pool.query(
    `SELECT candidate_id, card_version, roll_number, centre_id, centre_name, shift_id, status, invalidation_reason, qr_token, generated_at
     FROM admit_cards
     WHERE candidate_id = $1
     ORDER BY card_version DESC`,
    [candidateId],
  );
  const progress = await pool.query(
    `SELECT COUNT(*) FILTER (WHERE status = 'VALID')::int AS generated,
            COUNT(*) FILTER (WHERE status = 'QUEUED')::int AS queued
     FROM admit_cards`,
  );
  if (rows.length === 0) {
    res.json({
      candidateId,
      status: 'NOT_SCHEDULED',
      bulkProgress: progress.rows[0],
    });
    return;
  }
  res.json({
    latest: rows[0],
    history: rows,
    bulkProgress: progress.rows[0],
  });
});

app.get('/api/admit-cards/:candidateId/download', requireAuth('candidate', 'admin'), async (req, res) => {
  const { candidateId } = req.params;
  if (!assertCandidateAccess(req, candidateId)) {
    res.status(403).json({ error: 'Access denied' });
    return;
  }
  const { rows } = await pool.query(
    `SELECT * FROM admit_cards WHERE candidate_id = $1 AND status = 'VALID' ORDER BY card_version DESC LIMIT 1`,
    [candidateId],
  );
  if (rows.length === 0 || !rows[0].pdf_object_key) {
    res.status(404).json({ error: 'No valid admit card ready for download' });
    return;
  }
  const buf = await s3.getObject(rows[0].pdf_object_key as string);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="admit-card-${rows[0].roll_number}-v${rows[0].card_version}.pdf"`);
  res.send(buf);
});

// Event handlers to keep candidate_snapshots & urgent photo reissue in sync without cross-DB reads
async function handleCandidateSync(eventType: string, eventId: string, payload: unknown): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const claimed = await claimEventIdempotent(client, eventId, 'allocation-service-sync');
    if (!claimed) {
      await client.query('COMMIT');
      return;
    }

    if (eventType === 'application.submitted') {
      const p = payload as ApplicationSubmittedPayload;
      await client.query(
        `INSERT INTO candidate_snapshots
          (candidate_id, application_id, name, dob, district_prefs, needs_ground_floor, needs_scribe, photo_object_key, fee_settled, submitted_at)
         VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9,$10::timestamptz)
         ON CONFLICT (candidate_id) DO UPDATE SET
           district_prefs = EXCLUDED.district_prefs,
           needs_ground_floor = EXCLUDED.needs_ground_floor,
           needs_scribe = EXCLUDED.needs_scribe,
           photo_object_key = EXCLUDED.photo_object_key`,
        [
          p.candidateId,
          p.applicationId,
          p.name,
          p.dob,
          JSON.stringify(p.districtPrefs),
          p.needsGroundFloor,
          p.needsScribe,
          p.photoObjectKey,
          p.feeWaived,
          p.submittedAt,
        ],
      );
    } else if (eventType === 'payment.fee_paid') {
      const p = payload as FeePaidPayload;
      await client.query(`UPDATE candidate_snapshots SET fee_settled = TRUE WHERE candidate_id = $1`, [p.candidateId]);
    } else if (eventType === 'application.photo_updated') {
      const p = payload as PhotoUpdatedPayload;
      await client.query(`UPDATE candidate_snapshots SET photo_object_key = $1 WHERE candidate_id = $2`, [
        p.photoObjectKey,
        p.candidateId,
      ]);

      // Scenario 5: If candidate already has an admit card, invalidate old and enqueue URGENT (priority 10) regeneration
      const allocRes = await client.query('SELECT * FROM allocations WHERE candidate_id = $1', [p.candidateId]);
      if (allocRes.rowCount && allocRes.rowCount > 0) {
        const a = allocRes.rows[0];
        const prevCards = await client.query(
          `UPDATE admit_cards SET status = 'INVALID', invalidation_reason = 'Candidate updated photo'
           WHERE candidate_id = $1 AND status IN ('VALID', 'QUEUED')
           RETURNING card_version`,
          [p.candidateId],
        );
        const maxRes = await client.query(
          `SELECT COALESCE(MAX(card_version), 0)::int AS max_v FROM admit_cards WHERE candidate_id = $1`,
          [p.candidateId],
        );
        const nextV = Number(maxRes.rows[0].max_v) + 1;
        const nowIso = await clock.nowIso();

        for (const pc of prevCards.rows) {
          await insertOutboxEvent(client, {
            routingKey: 'admit_card.invalidated.v1',
            eventType: 'admit_card.invalidated',
            version: 1,
            producer: 'allocation-service',
            priority: 10,
            occurredAt: nowIso,
            payload: {
              candidateId: p.candidateId,
              rollNumber: a.roll_number,
              cardVersion: pc.card_version,
              reason: 'Candidate updated photo',
              invalidatedAt: nowIso,
            },
          });
        }

        await client.query(
          `INSERT INTO admit_cards (candidate_id, card_version, roll_number, centre_id, centre_name, shift_id, photo_object_key, status)
           VALUES ($1,$2,$3,$4,$5,$6,$7,'QUEUED')
           ON CONFLICT (candidate_id, card_version) DO NOTHING`,
          [p.candidateId, nextV, a.roll_number, a.centre_id, a.centre_name, a.shift_id, p.photoObjectKey],
        );

        const snapRow = (await client.query('SELECT name, dob FROM candidate_snapshots WHERE candidate_id = $1', [p.candidateId])).rows[0];
        await insertOutboxEvent(client, {
          routingKey: 'admit_card.generate.urgent',
          eventType: 'admit_card.generate.requested',
          version: 1,
          producer: 'allocation-service',
          priority: 10, // Jumps ahead of bulk run!
          occurredAt: nowIso,
          payload: {
            candidateId: p.candidateId,
            candidateName: snapRow?.name ?? p.candidateId,
            dob: snapRow?.dob ?? '',
            rollNumber: a.roll_number,
            cardVersion: nextV,
            centreId: a.centre_id,
            centreName: a.centre_name,
            districtId: a.district_id,
            shiftId: a.shift_id,
            seatNumber: a.seat_number,
            groundFloor: a.ground_floor,
            scribeAssigned: a.scribe_assigned,
            photoObjectKey: p.photoObjectKey,
            urgent: true,
          },
        });
      }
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

  const syncQueue = 'q.allocation.candidate_sync';
  await broker.channel.assertQueue(syncQueue, { durable: true, deadLetterExchange: EXCHANGE_DLX });
  await broker.channel.bindQueue(syncQueue, EXCHANGE_EVENTS, 'application.submitted.*');
  await broker.channel.bindQueue(syncQueue, EXCHANGE_EVENTS, 'payment.fee_paid.*');
  await broker.channel.bindQueue(syncQueue, EXCHANGE_EVENTS, 'application.photo_updated.*');

  await consumeQueue(
    broker.channel,
    syncQueue,
    async (env) => {
      await handleCandidateSync(env.eventType, env.eventId, env.payload);
    },
    { prefetch: 25 },
  );

  const server = app.listen(PORT, () => {
    logger.info(`allocation-service listening on port ${PORT}`);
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
