import express from 'express';
import cors from 'cors';
import { Redis } from 'ioredis';
import { z } from 'zod';
import {
  assertProductionConfig,
  claimEventIdempotent,
  connectBroker,
  consumeQueue,
  correlationMiddleware,
  createDbPool,
  createSafeErrorHandler,
  EXCHANGE_DLX,
  EXCHANGE_EVENTS,
  getCorsOptions,
  getSmsProviderMode,
  insertOutboxEvent,
  insertOutboxEventsBatch,
  Logger,
  registerGracefulShutdown,
  registerObservabilityRoutes,
  requireAuth,
  assertCandidateAccess,
  securityHeadersMiddleware,
  startOutboxRelay,
  SystemClock,
  type ApplicationSubmittedPayload,
} from '@parikshahub/shared';
import { runMigrations } from './db/migrate.js';

assertProductionConfig();

const logger = new Logger('notification-service');
const PORT = Number(process.env.PORT ?? 3005);

const pool = createDbPool('pariksha_notifications');
const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379');
const clock = new SystemClock(redis);
let brokerHealthy = false;

const app = express();
app.use(securityHeadersMiddleware);
app.use(cors(getCorsOptions()));
app.use(express.json());
app.use(correlationMiddleware);

registerObservabilityRoutes(app, {
  serviceName: 'notification-service',
  pool,
  redis,
  brokerHealthy: () => brokerHealthy,
});

app.get('/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ status: 'ok', service: 'notification-service', now: await clock.nowIso() });
  } catch (err) {
    res.status(500).json({ status: 'error', error: (err as Error).message });
  }
});

app.get('/api/notifications/stats', requireAuth('admin', 'service'), async (_req, res) => {
  const jobs = await pool.query(`
    SELECT
      COUNT(*)::int AS total_jobs,
      COUNT(*) FILTER (WHERE sms_status = 'DELIVERED')::int AS sms_delivered,
      COUNT(*) FILTER (WHERE sms_status = 'DROPPED')::int AS sms_dropped,
      COUNT(*) FILTER (WHERE sms_status = 'SENT')::int AS sms_pending_receipt,
      COUNT(*) FILTER (WHERE whatsapp_status IN ('SENT', 'DELIVERED'))::int AS whatsapp_fallback_sent,
      COUNT(*) FILTER (WHERE sms_status = 'DELIVERED' OR whatsapp_status IN ('SENT', 'DELIVERED'))::int AS reached_at_least_once
    FROM notification_jobs
  `);
  const dupCheck = await pool.query(`
    SELECT channel, COUNT(*)::int AS sent_count, COUNT(DISTINCT (candidate_id || ':' || event_type || ':' || revision))::int AS unique_count
    FROM notification_ledger
    GROUP BY channel
  `);
  res.json({
    providerMode: getSmsProviderMode(),
    rateLimitPerSec: Number(process.env.SMS_RATE_LIMIT_PER_SEC ?? 100),
    summary: jobs.rows[0],
    byChannel: dupCheck.rows,
  });
});

app.get('/api/notifications/logs/recent', requireAuth('admin', 'service'), async (_req, res) => {
  const [jobsRes, contactsRes] = await Promise.all([
    pool.query(
      `SELECT id, candidate_id, phone, event_type, revision, title, message, sms_status, whatsapp_status, vendor_sms_id, vendor_wa_id, sms_dispatched_at, created_at
       FROM notification_jobs
       ORDER BY created_at DESC
       LIMIT 100`,
    ),
    pool.query(`SELECT COUNT(*)::int AS cnt FROM candidate_contacts`),
  ]);

  res.json({
    providerMode: getSmsProviderMode(),
    rateLimitPerSec: Number(process.env.SMS_RATE_LIMIT_PER_SEC ?? 100),
    contactsCount: Number(contactsRes.rows[0]?.cnt ?? 0),
    jobs: jobsRes.rows,
  });
});

function normalizePhone(raw?: string): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw.trim().replace(/[\s()-]/g, '');
  if (!cleaned) return undefined;
  if (/^\d{10}$/.test(cleaned)) return `+91${cleaned}`;
  return cleaned;
}

// Send targeted SMS alert (by candidateId OR direct phone number) or broadcast to all registered candidates
const SendSmsSchema = z.object({
  candidateId: z.string().min(1).optional(),
  phone: z.string().min(5).max(20).optional(),
  broadcastAll: z.boolean().default(false),
  title: z.string().min(1).max(120).default('Custom SMS Alert'),
  message: z.string().min(1).max(500),
});

app.post('/api/notifications/send', requireAuth('admin', 'service'), async (req, res) => {
  const parsed = SendSmsSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const d = parsed.data;
  const normalizedInputPhone = normalizePhone(d.phone);
  if (!d.broadcastAll && !d.candidateId && !normalizedInputPhone) {
    res.status(400).json({ error: 'Provide candidateId, phone number, or set broadcastAll=true' });
    return;
  }

  const nowIso = await clock.nowIso();
  const revision = Math.floor(Date.now() % 2_000_000_000);
  const client = await pool.connect();

  try {
    await client.query('BEGIN');
    if (d.broadcastAll) {
      const contacts = await client.query<{ candidate_id: string; phone: string }>(
        `SELECT candidate_id, phone FROM candidate_contacts ORDER BY candidate_id ASC`,
      );
      if (contacts.rows.length === 0) {
        await client.query('ROLLBACK');
        res.status(404).json({ error: 'No registered candidate contacts available to broadcast' });
        return;
      }
      await insertOutboxEventsBatch(
        client,
        contacts.rows.map((c) => ({
          routingKey: 'notification.requested.manual',
          eventType: 'notification.requested',
          version: 1,
          producer: 'notification-service',
          priority: 5,
          occurredAt: nowIso,
          payload: {
            candidateId: c.candidate_id,
            phone: normalizePhone(c.phone) ?? c.phone,
            eventType: 'CUSTOM_SMS',
            revision,
            title: d.title,
            message: d.message,
          },
        })),
      );
      await client.query('COMMIT');
      res.status(202).json({ queued: contacts.rows.length, revision, broadcastAll: true });
      return;
    }

    let targetPhone = normalizedInputPhone;
    const effectiveCandidateId =
      d.candidateId?.trim() || `DIRECT-${(targetPhone ?? '').replace(/\D/g, '')}`;

    if (!targetPhone && d.candidateId) {
      const cRes = await client.query<{ phone: string }>(
        `SELECT phone FROM candidate_contacts WHERE candidate_id = $1`,
        [d.candidateId],
      );
      targetPhone = normalizePhone(cRes.rows[0]?.phone) ?? cRes.rows[0]?.phone;
    }

    await insertOutboxEvent(client, {
      routingKey: 'notification.requested.manual',
      eventType: 'notification.requested',
      version: 1,
      producer: 'notification-service',
      priority: 8,
      occurredAt: nowIso,
      payload: {
        candidateId: effectiveCandidateId,
        phone: targetPhone,
        eventType: 'CUSTOM_SMS',
        revision,
        title: d.title,
        message: d.message,
      },
    });
    await client.query('COMMIT');
    res.status(202).json({
      queued: 1,
      candidateId: effectiveCandidateId,
      phone: targetPhone ?? null,
      providerMode: getSmsProviderMode(),
      revision,
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    logger.error('Failed to enqueue SMS notification', { error: (err as Error).message });
    res.status(500).json({ error: 'Failed to enqueue SMS notification' });
  } finally {
    client.release();
  }
});

// Candidate self-service Test / Verification SMS button
app.post('/api/notifications/:candidateId/test-sms', requireAuth('candidate', 'admin'), async (req, res) => {
  const { candidateId } = req.params;
  if (!assertCandidateAccess(req, candidateId)) {
    res.status(403).json({ error: 'Access denied' });
    return;
  }

  const nowIso = await clock.nowIso();
  const revision = Math.floor(Date.now() % 2_000_000_000);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const contact = await client.query<{ phone: string; name: string }>(
      `SELECT phone, name FROM candidate_contacts WHERE candidate_id = $1`,
      [candidateId],
    );
    const phone =
      typeof req.body?.phone === 'string' && req.body.phone.trim().length >= 5
        ? req.body.phone.trim()
        : (contact.rows[0]?.phone ?? undefined);
    const message =
      typeof req.body?.message === 'string' && req.body.message.trim().length > 0
        ? req.body.message.trim().slice(0, 300)
        : `ParikshaHub Alert for ${candidateId}: Your exam portal SMS notifications & WhatsApp silent-drop fallback are active.`;

    await insertOutboxEvent(client, {
      routingKey: 'notification.requested.test',
      eventType: 'notification.requested',
      version: 1,
      producer: 'notification-service',
      priority: 8,
      occurredAt: nowIso,
      payload: {
        candidateId,
        phone,
        eventType: 'CUSTOM_SMS',
        revision,
        title: 'Candidate SMS Alert Test',
        message,
      },
    });
    await client.query('COMMIT');
    res.status(202).json({ queued: true, candidateId, phone: phone ?? null, revision });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: (err as Error).message });
  } finally {
    client.release();
  }
});

app.get('/api/notifications/:candidateId', requireAuth('candidate', 'admin', 'reviewer'), async (req, res) => {
  const { candidateId } = req.params;
  if (!assertCandidateAccess(req, candidateId)) {
    res.status(403).json({ error: 'Access denied' });
    return;
  }
  const [ledgerRes, contactRes] = await Promise.all([
    pool.query(`SELECT * FROM notification_ledger WHERE candidate_id = $1 ORDER BY sent_at DESC`, [candidateId]),
    pool.query(`SELECT phone, name FROM candidate_contacts WHERE candidate_id = $1`, [candidateId]),
  ]);
  res.json({
    phone: contactRes.rows[0]?.phone ?? null,
    notifications: ledgerRes.rows,
  });
});

app.post('/api/notifications/whatsapp-receipt', async (req, res) => {
  const { vendorMsgId, status } = req.body as { vendorMsgId: string; status: string };
  if (!vendorMsgId) {
    res.status(400).json({ error: 'Missing vendorMsgId' });
    return;
  }
  await pool.query(
    `UPDATE notification_ledger SET delivery_status = $1 WHERE vendor_msg_id = $2 AND channel = 'WHATSAPP'`,
    [status === 'DELIVERED' ? 'DELIVERED' : 'SENT', vendorMsgId],
  );
  await pool.query(
    `UPDATE notification_jobs SET whatsapp_status = $1 WHERE vendor_wa_id = $2`,
    [status === 'DELIVERED' ? 'DELIVERED' : 'SENT', vendorMsgId],
  );
  res.json({ ok: true });
});

async function handleContactSync(payload: ApplicationSubmittedPayload, eventId: string): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const claimed = await claimEventIdempotent(client, eventId, 'notification-service-contacts');
    if (!claimed) {
      await client.query('COMMIT');
      return;
    }
    if (payload.phone) {
      await client.query(
        `INSERT INTO candidate_contacts (candidate_id, name, phone, updated_at)
         VALUES ($1, $2, $3, NOW())
         ON CONFLICT (candidate_id) DO UPDATE SET name = EXCLUDED.name, phone = EXCLUDED.phone, updated_at = NOW()`,
        [payload.candidateId, payload.name, payload.phone],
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
  const broker = await connectBroker();
  brokerHealthy = true;
  const relay = startOutboxRelay(pool, broker.channel);

  const syncQueue = 'q.notifications.contact_sync';
  await broker.channel.assertQueue(syncQueue, { durable: true, deadLetterExchange: EXCHANGE_DLX });
  await broker.channel.bindQueue(syncQueue, EXCHANGE_EVENTS, 'application.submitted.*');

  await consumeQueue<ApplicationSubmittedPayload>(
    broker.channel,
    syncQueue,
    async (env) => {
      if (env.eventType === 'application.submitted') {
        await handleContactSync(env.payload, env.eventId);
      }
    },
    { prefetch: 25 },
  );

  const server = app.listen(PORT, () => {
    logger.info(`notification-service listening on port ${PORT} (smsMode=${getSmsProviderMode()})`);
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
