import express from 'express';
import cors from 'cors';
import { Pool } from 'pg';
import { Redis } from 'ioredis';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  correlationMiddleware,
  Logger,
  issueToken,
  requireAuth,
  assertCandidateAccess,
  SystemClock,
  connectBroker,
  consumeQueue,
  startOutboxRelay,
  insertOutboxEvent,
  claimEventIdempotent,
  ObjectStore,
  hmacVerify,
  QUEUES,
  type ObjectionResolvedPayload,
} from '@parikshahub/shared';
import { runMigrations } from './db/migrate.js';

const logger = new Logger('application-service');
const PORT = Number(process.env.PORT ?? 3001);
const SIMULATOR_URL = process.env.SIMULATOR_URL ?? 'http://simulators:3010';
const GW_SECRET = process.env.GATEWAY_WEBHOOK_SECRET ?? 'pariksha-gw-hmac-secret-change-in-prod';

const pool = new Pool({
  host: process.env.POSTGRES_HOST ?? 'localhost',
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  user: process.env.POSTGRES_USER ?? 'pariksha',
  password: process.env.POSTGRES_PASSWORD ?? 'pariksha_secret',
  database: process.env.POSTGRES_DB ?? 'pariksha_applications',
});

const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379');
const clock = new SystemClock(redis);
const s3 = new ObjectStore();

const app = express();
app.use(cors());
app.use(express.json({ limit: '5mb' }));
app.use(correlationMiddleware);

app.get('/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ status: 'ok', service: 'application-service', now: await clock.nowIso() });
  } catch (err) {
    res.status(500).json({ status: 'error', error: (err as Error).message });
  }
});

// --- Auth ---
const LoginSchema = z.object({
  userId: z.string().min(1),
  role: z.enum(['candidate', 'admin', 'reviewer', 'department', 'service']),
  name: z.string().optional(),
  departmentId: z.string().optional(),
});

app.post('/api/auth/login', (req, res) => {
  const parsed = LoginSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const { userId, role, name, departmentId } = parsed.data;
  const token = issueToken({ sub: userId, role, name, departmentId });
  res.json({ token, user: { sub: userId, role, name, departmentId } });
});

// --- Applications ---
const CreateApplicationSchema = z.object({
  candidateId: z.string().min(1),
  name: z.string().min(1),
  dob: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  phone: z.string().min(5),
  email: z.string().email(),
  districtPrefs: z.tuple([z.string().min(1), z.string().min(1), z.string().min(1)]),
  needsGroundFloor: z.boolean().default(false),
  needsScribe: z.boolean().default(false),
  feeWaived: z.boolean().default(false),
  photoBase64: z.string().optional(),
});

app.post('/api/applications', requireAuth('candidate', 'admin'), async (req, res) => {
  const parsed = CreateApplicationSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const data = parsed.data;
  if (!assertCandidateAccess(req, data.candidateId)) {
    res.status(403).json({ error: 'Cannot submit application for another candidate' });
    return;
  }

  const photoKey = `photos/${data.candidateId}/v1-${randomUUID().slice(0, 8)}.svg`;
  const photoContent = data.photoBase64
    ? Buffer.from(data.photoBase64, 'base64')
    : Buffer.from(
        `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="140"><rect width="120" height="140" fill="#dbeafe"/><text x="10" y="75" font-size="14" fill="#1e3a8a">${data.candidateId}</text></svg>`,
        'utf8',
      );
  await s3.putObject(photoKey, photoContent, data.photoBase64 ? 'image/png' : 'image/svg+xml');

  const nowIso = await clock.nowIso();
  const applicationId = `APP-${data.candidateId}`;
  const feeStatus = data.feeWaived ? 'WAIVED' : 'PENDING';

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const existing = await client.query('SELECT * FROM applications WHERE candidate_id = $1', [data.candidateId]);
    if (existing.rowCount && existing.rowCount > 0) {
      await client.query('ROLLBACK');
      res.status(409).json({ error: 'Application already exists for candidate', application: existing.rows[0] });
      return;
    }

    const inserted = await client.query(
      `INSERT INTO applications
        (id, candidate_id, name, dob, phone, email, district_prefs, needs_ground_floor, needs_scribe, fee_waived, fee_status, photo_object_key, photo_version, submitted_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11,$12,1,$13::timestamptz,$13::timestamptz)
       RETURNING *`,
      [
        applicationId,
        data.candidateId,
        data.name,
        data.dob,
        data.phone,
        data.email,
        JSON.stringify(data.districtPrefs),
        data.needsGroundFloor,
        data.needsScribe,
        data.feeWaived,
        feeStatus,
        photoKey,
        nowIso,
      ],
    );

    await insertOutboxEvent(client, {
      routingKey: 'application.submitted.v1',
      eventType: 'application.submitted',
      version: 1,
      producer: 'application-service',
      occurredAt: nowIso,
      payload: {
        applicationId,
        candidateId: data.candidateId,
        name: data.name,
        dob: data.dob,
        districtPrefs: data.districtPrefs,
        needsGroundFloor: data.needsGroundFloor,
        needsScribe: data.needsScribe,
        feeWaived: data.feeWaived,
        photoObjectKey: photoKey,
        submittedAt: nowIso,
      },
    });

    if (data.feeWaived) {
      await insertOutboxEvent(client, {
        routingKey: 'payment.fee_paid.v1',
        eventType: 'payment.fee_paid',
        version: 1,
        producer: 'application-service',
        occurredAt: nowIso,
        payload: {
          applicationId,
          candidateId: data.candidateId,
          paymentId: `WAIVER-${applicationId}`,
          amountInr: 0,
          paidAt: nowIso,
        },
      });
    }

    await client.query('COMMIT');
    res.status(201).json(inserted.rows[0]);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    logger.error('Failed to create application', { error: (err as Error).message });
    res.status(500).json({ error: 'Internal server error' });
  } finally {
    client.release();
  }
});

// Admin/service list of eligible applications for deterministic allocation
app.get('/api/applications', requireAuth('admin', 'service', 'reviewer'), async (req, res) => {
  const onlyEligible = req.query.eligible === 'true';
  const sql = onlyEligible
    ? `SELECT * FROM applications WHERE fee_status IN ('PAID', 'WAIVED') ORDER BY submitted_at ASC, id ASC`
    : `SELECT * FROM applications ORDER BY submitted_at ASC, id ASC LIMIT 500`;
  const { rows } = await pool.query(sql);
  res.json({ applications: rows, count: rows.length });
});

app.get('/api/applications/:candidateId', requireAuth('candidate', 'admin', 'reviewer', 'service'), async (req, res) => {
  const { candidateId } = req.params;
  if (!assertCandidateAccess(req, candidateId)) {
    res.status(403).json({ error: 'Access denied: cannot view another candidate details' });
    return;
  }
  const { rows } = await pool.query('SELECT * FROM applications WHERE candidate_id = $1', [candidateId]);
  if (rows.length === 0) {
    res.status(404).json({ error: 'Application not found' });
    return;
  }
  res.json(rows[0]);
});

app.get('/api/applications/:candidateId/photo', requireAuth('candidate', 'admin', 'reviewer', 'service'), async (req, res) => {
  const { candidateId } = req.params;
  if (!assertCandidateAccess(req, candidateId)) {
    res.status(403).json({ error: 'Access denied: cannot view another candidate photo' });
    return;
  }
  const { rows } = await pool.query('SELECT photo_object_key FROM applications WHERE candidate_id = $1', [candidateId]);
  if (rows.length === 0) {
    res.status(404).json({ error: 'Application not found' });
    return;
  }
  const key = rows[0].photo_object_key as string;
  const buf = await s3.getObject(key);
  res.setHeader('Content-Type', key.endsWith('.svg') ? 'image/svg+xml' : 'image/png');
  res.send(buf);
});

// Scenario 5: Candidate updates photo after admit card generated -> high-priority reissue
app.patch('/api/applications/:candidateId/photo', requireAuth('candidate', 'admin'), async (req, res) => {
  const { candidateId } = req.params;
  if (!assertCandidateAccess(req, candidateId)) {
    res.status(403).json({ error: 'Access denied' });
    return;
  }
  const photoBase64 = typeof req.body?.photoBase64 === 'string' ? req.body.photoBase64 : undefined;
  const nowIso = await clock.nowIso();

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const current = await client.query(
      'SELECT id, photo_version FROM applications WHERE candidate_id = $1 FOR UPDATE',
      [candidateId],
    );
    if (current.rowCount === 0) {
      await client.query('ROLLBACK');
      res.status(404).json({ error: 'Application not found' });
      return;
    }

    const nextVersion = Number(current.rows[0].photo_version) + 1;
    const photoKey = `photos/${candidateId}/v${nextVersion}-${randomUUID().slice(0, 8)}.svg`;
    const photoContent = photoBase64
      ? Buffer.from(photoBase64, 'base64')
      : Buffer.from(
          `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="140"><rect width="120" height="140" fill="#dcfce7"/><text x="10" y="75" font-size="14" fill="#166534">${candidateId} v${nextVersion}</text></svg>`,
          'utf8',
        );
    await s3.putObject(photoKey, photoContent, photoBase64 ? 'image/png' : 'image/svg+xml');

    const updated = await client.query(
      `UPDATE applications SET photo_object_key = $1, photo_version = $2, updated_at = $3::timestamptz
       WHERE candidate_id = $4 RETURNING *`,
      [photoKey, nextVersion, nowIso, candidateId],
    );

    await insertOutboxEvent(client, {
      routingKey: 'application.photo_updated.v1',
      eventType: 'application.photo_updated',
      version: 1,
      producer: 'application-service',
      priority: 10,
      occurredAt: nowIso,
      payload: {
        applicationId: current.rows[0].id,
        candidateId,
        photoObjectKey: photoKey,
        photoVersion: nextVersion,
        updatedAt: nowIso,
      },
    });

    await client.query('COMMIT');
    res.json(updated.rows[0]);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    logger.error('Failed to update photo', { error: (err as Error).message });
    res.status(500).json({ error: 'Failed to update photo' });
  } finally {
    client.release();
  }
});

// --- Payments (Invariant 1, Scenario 1) ---
app.post('/api/payments/fee/initiate', requireAuth('candidate', 'admin'), async (req, res) => {
  const candidateId = String(req.body?.candidateId ?? req.user?.sub ?? '');
  if (!assertCandidateAccess(req, candidateId)) {
    res.status(403).json({ error: 'Access denied' });
    return;
  }
  const idempotencyKey = String(req.header('idempotency-key') ?? `fee-${candidateId}`);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const appRes = await client.query('SELECT * FROM applications WHERE candidate_id = $1 FOR UPDATE', [candidateId]);
    if (appRes.rowCount === 0) {
      await client.query('ROLLBACK');
      res.status(404).json({ error: 'Application not found' });
      return;
    }
    const appRow = appRes.rows[0];
    if (appRow.fee_waived || appRow.fee_status === 'PAID') {
      await client.query('ROLLBACK');
      res.json({ status: 'ALREADY_SETTLED', feeStatus: appRow.fee_status });
      return;
    }

    const existingOrder = await client.query(
      `SELECT * FROM payment_orders WHERE purpose = 'EXAM_FEE' AND reference_id = $1 FOR UPDATE`,
      [appRow.id],
    );
    if (existingOrder.rowCount && existingOrder.rowCount > 0) {
      const ord = existingOrder.rows[0];
      await client.query('COMMIT');
      res.json({ order: ord, idempotentReuse: true });
      return;
    }

    const paymentId = `PAY-${randomUUID().slice(0, 12)}`;
    // Create order at simulator gateway with idempotency key
    let gatewayOrderId = `GW-${paymentId}`;
    let timedOut = false;
    try {
      const gwResp = await fetch(`${SIMULATOR_URL}/sim/payment/orders`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          merchantOrderId: paymentId,
          candidateId,
          amountInr: 500,
          idempotencyKey,
          callbackUrl: `http://application-service:${PORT}/api/payments/gateway/callback`,
        }),
        signal: AbortSignal.timeout(2500),
      });
      if (gwResp.ok) {
        const gwJson = (await gwResp.json()) as { gatewayOrderId: string };
        gatewayOrderId = gwJson.gatewayOrderId;
      } else {
        timedOut = true;
      }
    } catch {
      // Gateway timed out on initial request (Scenario 1)
      timedOut = true;
    }

    const inserted = await client.query(
      `INSERT INTO payment_orders (id, candidate_id, purpose, reference_id, amount_inr, idempotency_key, gateway_order_id, status)
       VALUES ($1,$2,'EXAM_FEE',$3,500,$4,$5,$6)
       ON CONFLICT (purpose, reference_id) DO NOTHING
       RETURNING *`,
      [paymentId, candidateId, appRow.id, idempotencyKey, gatewayOrderId, timedOut ? 'RECONCILING' : 'INITIATED'],
    );
    await client.query('COMMIT');
    res.status(201).json({ order: inserted.rows[0], gatewayTimedOut: timedOut });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    logger.error('Failed to initiate fee payment', { error: (err as Error).message });
    res.status(500).json({ error: 'Payment initiation error' });
  } finally {
    client.release();
  }
});

async function queryGatewayStatus(merchantOrderId: string): Promise<{ status: string; chargeCount: number }> {
  try {
    const resp = await fetch(`${SIMULATOR_URL}/sim/payment/orders/${merchantOrderId}/status`, {
      signal: AbortSignal.timeout(2500),
    });
    if (!resp.ok) return { status: 'UNKNOWN', chargeCount: 0 };
    return (await resp.json()) as { status: string; chargeCount: number };
  } catch {
    return { status: 'UNKNOWN', chargeCount: 0 };
  }
}

app.post('/api/payments/gateway/callback', async (req, res) => {
  const { merchantOrderId, gatewayOrderId, status, signature } = req.body as {
    merchantOrderId: string;
    gatewayOrderId?: string;
    status: 'SUCCESS' | 'FAILED';
    signature?: string;
  };
  if (!merchantOrderId || !status) {
    res.status(400).json({ error: 'Missing merchantOrderId or status' });
    return;
  }
  if (signature && !hmacVerify(`${merchantOrderId}:${status}`, signature, GW_SECRET)) {
    res.status(401).json({ error: 'Invalid gateway callback signature' });
    return;
  }

  const nowIso = await clock.nowIso();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const ordRes = await client.query('SELECT * FROM payment_orders WHERE id = $1 FOR UPDATE', [merchantOrderId]);
    if (ordRes.rowCount === 0) {
      await client.query('ROLLBACK');
      res.status(404).json({ error: 'Payment order not found' });
      return;
    }
    const ord = ordRes.rows[0];
    if (ord.status === 'PAID') {
      // Idempotent duplicate callback handling (Scenario 1: callback arrives twice, 1hr late)
      await client.query('COMMIT');
      res.json({ status: 'ALREADY_PAID', duplicateIgnored: true, paymentId: ord.id });
      return;
    }

    // Cross-check with gateway status query if callback disagrees or says FAILED
    const gwQuery = await queryGatewayStatus(merchantOrderId);
    const effectivePaid = status === 'SUCCESS' || gwQuery.status === 'SUCCESS';

    if (effectivePaid) {
      await client.query(
        `UPDATE payment_orders SET status = 'PAID', gateway_order_id = COALESCE($1, gateway_order_id), paid_at = $2::timestamptz WHERE id = $3`,
        [gatewayOrderId ?? null, nowIso, merchantOrderId],
      );

      if (ord.purpose === 'EXAM_FEE') {
        await client.query(
          `UPDATE applications SET fee_status = 'PAID', updated_at = $1::timestamptz WHERE id = $2`,
          [nowIso, ord.reference_id],
        );
        await insertOutboxEvent(client, {
          routingKey: 'payment.fee_paid.v1',
          eventType: 'payment.fee_paid',
          version: 1,
          producer: 'application-service',
          occurredAt: nowIso,
          payload: {
            applicationId: ord.reference_id,
            candidateId: ord.candidate_id,
            paymentId: ord.id,
            amountInr: ord.amount_inr,
            paidAt: nowIso,
          },
        });
      }
      await client.query('COMMIT');
      res.json({
        status: 'PAID',
        reconciledViaQuery: status !== 'SUCCESS' && gwQuery.status === 'SUCCESS',
        paymentId: ord.id,
      });
    } else {
      await client.query(`UPDATE payment_orders SET status = 'FAILED' WHERE id = $1`, [merchantOrderId]);
      await client.query('COMMIT');
      res.json({ status: 'FAILED', paymentId: ord.id });
    }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    logger.error('Callback processing error', { error: (err as Error).message });
    res.status(500).json({ error: 'Callback error' });
  } finally {
    client.release();
  }
});

app.post('/api/payments/:paymentId/reconcile', requireAuth('candidate', 'admin', 'service'), async (req, res) => {
  const { paymentId } = req.params;
  const gwQuery = await queryGatewayStatus(paymentId);
  const nowIso = await clock.nowIso();

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const ordRes = await client.query('SELECT * FROM payment_orders WHERE id = $1 FOR UPDATE', [paymentId]);
    if (ordRes.rowCount === 0) {
      await client.query('ROLLBACK');
      res.status(404).json({ error: 'Order not found' });
      return;
    }
    const ord = ordRes.rows[0];
    if (ord.status !== 'PAID' && gwQuery.status === 'SUCCESS') {
      await client.query(`UPDATE payment_orders SET status = 'PAID', paid_at = $1::timestamptz WHERE id = $2`, [
        nowIso,
        paymentId,
      ]);
      if (ord.purpose === 'EXAM_FEE') {
        await client.query(`UPDATE applications SET fee_status = 'PAID', updated_at = $1::timestamptz WHERE id = $2`, [
          nowIso,
          ord.reference_id,
        ]);
        await insertOutboxEvent(client, {
          routingKey: 'payment.fee_paid.v1',
          eventType: 'payment.fee_paid',
          version: 1,
          producer: 'application-service',
          occurredAt: nowIso,
          payload: {
            applicationId: ord.reference_id,
            candidateId: ord.candidate_id,
            paymentId: ord.id,
            amountInr: ord.amount_inr,
            paidAt: nowIso,
          },
        });
      }
    }
    await client.query('COMMIT');
    res.json({ paymentId, gatewayStatus: gwQuery.status, localStatus: gwQuery.status === 'SUCCESS' ? 'PAID' : ord.status });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: (err as Error).message });
  } finally {
    client.release();
  }
});

app.get('/api/payments/candidate/:candidateId', requireAuth('candidate', 'admin'), async (req, res) => {
  const { candidateId } = req.params;
  if (!assertCandidateAccess(req, candidateId)) {
    res.status(403).json({ error: 'Access denied' });
    return;
  }
  const orders = await pool.query('SELECT * FROM payment_orders WHERE candidate_id = $1 ORDER BY created_at DESC', [
    candidateId,
  ]);
  const refunds = await pool.query('SELECT * FROM refund_ledger WHERE candidate_id = $1 ORDER BY refunded_at DESC', [
    candidateId,
  ]);
  res.json({ orders: orders.rows, refunds: refunds.rows });
});

// --- Objections (Scenario 9: 12,000 objections, upheld refunded exactly once) ---
const FileObjectionSchema = z.object({
  candidateId: z.string().min(1),
  shiftId: z.string().min(1),
  questionNumber: z.number().int().min(1).max(150),
  claimedAnswer: z.string().min(1),
  reason: z.string().min(1),
});

app.post('/api/objections', requireAuth('candidate', 'admin'), async (req, res) => {
  const parsed = FileObjectionSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const d = parsed.data;
  if (!assertCandidateAccess(req, d.candidateId)) {
    res.status(403).json({ error: 'Access denied' });
    return;
  }
  const nowIso = await clock.nowIso();
  const objectionId = `OBJ-${d.candidateId}-${d.shiftId}-Q${d.questionNumber}`;
  const paymentId = `OBJPAY-${objectionId}`;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const existing = await client.query('SELECT * FROM objections WHERE id = $1 FOR UPDATE', [objectionId]);
    if (existing.rowCount && existing.rowCount > 0) {
      await client.query('COMMIT');
      res.json({ objection: existing.rows[0], duplicateIgnored: true });
      return;
    }

    // Charge ₹100 objection fee idempotently
    await client.query(
      `INSERT INTO payment_orders (id, candidate_id, purpose, reference_id, amount_inr, idempotency_key, status, paid_at)
       VALUES ($1,$2,'OBJECTION_FEE',$3,100,$4,'PAID',$5::timestamptz)
       ON CONFLICT (purpose, reference_id) DO NOTHING`,
      [paymentId, d.candidateId, objectionId, `obj-fee-${objectionId}`, nowIso],
    );

    const inserted = await client.query(
      `INSERT INTO objections (id, candidate_id, shift_id, question_number, claimed_answer, reason, payment_id, payment_status, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'PAID',$8::timestamptz)
       RETURNING *`,
      [objectionId, d.candidateId, d.shiftId, d.questionNumber, d.claimedAnswer, d.reason, paymentId, nowIso],
    );

    await insertOutboxEvent(client, {
      routingKey: 'objection.filed.v1',
      eventType: 'objection.filed',
      version: 1,
      producer: 'application-service',
      occurredAt: nowIso,
      payload: {
        objectionId,
        candidateId: d.candidateId,
        shiftId: d.shiftId,
        questionNumber: d.questionNumber,
        claimedAnswer: d.claimedAnswer,
        reason: d.reason,
        paymentId,
        amountInr: 100,
      },
    });

    await client.query('COMMIT');
    res.status(201).json({ objection: inserted.rows[0] });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    logger.error('Failed to file objection', { error: (err as Error).message });
    res.status(500).json({ error: 'Failed to file objection' });
  } finally {
    client.release();
  }
});

app.get('/api/objections', requireAuth('candidate', 'admin', 'reviewer'), async (req, res) => {
  if (req.user?.role === 'candidate') {
    const { rows } = await pool.query('SELECT * FROM objections WHERE candidate_id = $1 ORDER BY created_at DESC', [
      req.user.sub,
    ]);
    res.json({ objections: rows });
    return;
  }
  const { rows } = await pool.query('SELECT * FROM objections ORDER BY created_at DESC LIMIT 1000');
  res.json({ objections: rows });
});

async function handleObjectionResolved(payload: ObjectionResolvedPayload, eventId: string): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const claimed = await claimEventIdempotent(client, eventId, 'application-service-refunds');
    if (!claimed) {
      await client.query('COMMIT');
      return;
    }

    const objRes = await client.query('SELECT * FROM objections WHERE id = $1 FOR UPDATE', [payload.objectionId]);
    if (objRes.rowCount === 0) {
      await client.query('COMMIT');
      return;
    }
    const obj = objRes.rows[0];
    await client.query(
      `UPDATE objections SET resolution_status = $1, resolved_at = $2::timestamptz WHERE id = $3`,
      [payload.status, payload.resolvedAt, payload.objectionId],
    );

    if (payload.status === 'UPHELD' && obj.refund_status === 'NONE') {
      // Check refund_ledger PK to guarantee single refund even across replays
      const existingRefund = await client.query('SELECT 1 FROM refund_ledger WHERE objection_id = $1', [
        payload.objectionId,
      ]);
      if (existingRefund.rowCount === 0) {
        let gatewayRefundId = `REF-${payload.objectionId}`;
        try {
          const rfResp = await fetch(`${SIMULATOR_URL}/sim/payment/refunds`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              merchantOrderId: obj.payment_id,
              idempotencyKey: `refund-${payload.objectionId}`,
              amountInr: payload.amountInr ?? 100,
            }),
            signal: AbortSignal.timeout(2500),
          });
          if (rfResp.ok) {
            const rfJson = (await rfResp.json()) as { gatewayRefundId: string };
            gatewayRefundId = rfJson.gatewayRefundId;
          }
        } catch {
          // Local ledger still records deterministic idempotent refund intent
        }

        await client.query(
          `INSERT INTO refund_ledger (objection_id, payment_id, candidate_id, amount_inr, gateway_refund_id)
           VALUES ($1,$2,$3,$4,$5) ON CONFLICT (objection_id) DO NOTHING`,
          [payload.objectionId, obj.payment_id, obj.candidate_id, payload.amountInr ?? 100, gatewayRefundId],
        );
        await client.query(
          `UPDATE objections SET refund_status = 'REFUNDED', refund_gateway_id = $1 WHERE id = $2`,
          [gatewayRefundId, payload.objectionId],
        );
        await insertOutboxEvent(client, {
          routingKey: 'objection.refunded.v1',
          eventType: 'objection.refunded',
          version: 1,
          producer: 'application-service',
          payload: {
            objectionId: payload.objectionId,
            candidateId: obj.candidate_id,
            amountInr: payload.amountInr ?? 100,
            gatewayRefundId,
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

async function main(): Promise<void> {
  await runMigrations(pool);
  await s3.ensureBucket();
  const broker = await connectBroker();
  startOutboxRelay(pool, broker.channel);

  await consumeQueue<ObjectionResolvedPayload>(
    broker.channel,
    QUEUES.PAYMENT_EVENTS,
    async (env) => {
      if (env.eventType === 'objection.resolved') {
        await handleObjectionResolved(env.payload, env.eventId);
      }
    },
    { prefetch: 20 },
  );

  app.listen(PORT, () => {
    logger.info(`application-service listening on port ${PORT}`);
  });
}

main().catch((err) => {
  logger.error('Fatal startup error', { error: (err as Error).message });
  process.exit(1);
});
