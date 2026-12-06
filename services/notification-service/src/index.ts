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
  getEmailProviderMode,
  getSmsProviderMode,
  getWhatsAppProviderMode,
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
  type FeePaidPayload,
  type NotificationChannel,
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
      COUNT(*) FILTER (WHERE email_status IN ('SENT', 'DELIVERED'))::int AS email_delivered,
      COUNT(*) FILTER (WHERE sms_status = 'DELIVERED' OR whatsapp_status IN ('SENT', 'DELIVERED') OR email_status IN ('SENT', 'DELIVERED'))::int AS reached_at_least_once
    FROM notification_jobs
  `);
  const dupCheck = await pool.query(`
    SELECT channel, COUNT(*)::int AS sent_count, COUNT(DISTINCT (candidate_id || ':' || event_type || ':' || revision))::int AS unique_count
    FROM notification_ledger
    GROUP BY channel
  `);
  res.json({
    providerMode: getSmsProviderMode(),
    whatsappProviderMode: getWhatsAppProviderMode(),
    emailProviderMode: getEmailProviderMode(),
    rateLimitPerSec: Number(process.env.SMS_RATE_LIMIT_PER_SEC ?? 100),
    summary: jobs.rows[0],
    byChannel: dupCheck.rows,
  });
});

app.get('/api/notifications/logs/recent', requireAuth('admin', 'service'), async (_req, res) => {
  const [jobsRes, contactsRes] = await Promise.all([
    pool.query(
      `SELECT id, candidate_id, phone, email, event_type, revision, title, message,
              sms_status, whatsapp_status, email_status,
              vendor_sms_id, vendor_wa_id, vendor_email_id, attachment_key,
              sms_dispatched_at, created_at
       FROM notification_jobs
       ORDER BY created_at DESC
       LIMIT 100`,
    ),
    pool.query(`SELECT COUNT(*)::int AS cnt FROM candidate_contacts`),
  ]);

  res.json({
    providerMode: getSmsProviderMode(),
    whatsappProviderMode: getWhatsAppProviderMode(),
    emailProviderMode: getEmailProviderMode(),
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

// Send targeted alert (by candidateId, phone number, or email) or broadcast to all registered candidates
const SendSmsSchema = z.object({
  candidateId: z.string().min(1).optional(),
  phone: z.string().min(5).max(20).optional(),
  email: z.string().email().optional(),
  channels: z.array(z.enum(['SMS', 'WHATSAPP', 'EMAIL'])).min(1).optional(),
  broadcastAll: z.boolean().default(false),
  title: z.string().min(1).max(120).default('ParikshaHub Official Alert'),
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
  const inputEmail = d.email?.trim();
  if (!d.broadcastAll && !d.candidateId && !normalizedInputPhone && !inputEmail) {
    res.status(400).json({ error: 'Provide candidateId, phone number, email, or set broadcastAll=true' });
    return;
  }

  const nowIso = await clock.nowIso();
  const revision = Math.floor(Date.now() % 2_000_000_000);
  const client = await pool.connect();

  try {
    await client.query('BEGIN');
    if (d.broadcastAll) {
      const contacts = await client.query<{ candidate_id: string; phone: string; email: string | null }>(
        `SELECT candidate_id, phone, email FROM candidate_contacts ORDER BY candidate_id ASC`,
      );
      if (contacts.rows.length === 0) {
        await client.query('ROLLBACK');
        res.status(404).json({ error: 'No registered candidate contacts available to broadcast' });
        return;
      }
      const channels: NotificationChannel[] = d.channels ?? ['SMS'];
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
            whatsapp: normalizePhone(c.phone) ?? c.phone,
            email: c.email ?? undefined,
            channels,
            eventType: 'CUSTOM_SMS',
            revision,
            title: d.title,
            message: d.message,
          },
        })),
      );
      await client.query('COMMIT');
      res.status(202).json({ queued: contacts.rows.length, revision, broadcastAll: true, channels });
      return;
    }

    let targetPhone = normalizedInputPhone;
    let targetEmail = inputEmail;
    const effectiveCandidateId =
      d.candidateId?.trim() ||
      (targetPhone ? `DIRECT-${targetPhone.replace(/\D/g, '')}` : `DIRECT-${(targetEmail ?? '').slice(0, 20)}`);

    if ((!targetPhone || !targetEmail) && d.candidateId) {
      const cRes = await client.query<{ phone: string; email: string | null }>(
        `SELECT phone, email FROM candidate_contacts WHERE candidate_id = $1`,
        [d.candidateId],
      );
      if (!targetPhone) targetPhone = normalizePhone(cRes.rows[0]?.phone) ?? cRes.rows[0]?.phone;
      if (!targetEmail) targetEmail = cRes.rows[0]?.email ?? undefined;
    }

    const defaultChannels: NotificationChannel[] = [];
    if (targetPhone) defaultChannels.push('SMS', 'WHATSAPP');
    if (targetEmail) defaultChannels.push('EMAIL');
    const channels: NotificationChannel[] = d.channels ?? (defaultChannels.length > 0 ? defaultChannels : ['SMS']);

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
        whatsapp: targetPhone,
        email: targetEmail,
        channels,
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
      email: targetEmail ?? null,
      channels,
      providerMode: getSmsProviderMode(),
      whatsappProviderMode: getWhatsAppProviderMode(),
      emailProviderMode: getEmailProviderMode(),
      revision,
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    logger.error('Failed to enqueue notification', { error: (err as Error).message });
    res.status(500).json({ error: 'Failed to enqueue notification' });
  } finally {
    client.release();
  }
});

// Candidate self-service Test Alert (Email + WhatsApp + SMS)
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
    const contact = await client.query<{ phone: string; email: string | null; name: string }>(
      `SELECT phone, email, name FROM candidate_contacts WHERE candidate_id = $1`,
      [candidateId],
    );
    const phone =
      typeof req.body?.phone === 'string' && req.body.phone.trim().length >= 5
        ? normalizePhone(req.body.phone) ?? req.body.phone.trim()
        : (normalizePhone(contact.rows[0]?.phone) ?? contact.rows[0]?.phone ?? undefined);
    const email =
      typeof req.body?.email === 'string' && req.body.email.includes('@')
        ? req.body.email.trim()
        : (contact.rows[0]?.email ?? undefined);
    const message =
      typeof req.body?.message === 'string' && req.body.message.trim().length > 0
        ? req.body.message.trim().slice(0, 300)
        : `ParikshaHub Alert for ${candidateId}: Your Email, WhatsApp & SMS alerts are active.`;

    const channels: NotificationChannel[] = [];
    if (email) channels.push('EMAIL');
    if (phone) channels.push('WHATSAPP', 'SMS');
    if (channels.length === 0) channels.push('SMS');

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
        whatsapp: phone,
        email,
        channels,
        eventType: 'CUSTOM_SMS',
        revision,
        title: `ParikshaHub Multi-Channel Alert (${candidateId})`,
        message,
      },
    });
    await client.query('COMMIT');
    res.status(202).json({ queued: true, candidateId, phone: phone ?? null, email: email ?? null, channels, revision });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: (err as Error).message });
  } finally {
    client.release();
  }
});

// Send Admit Card PDF + real-time confirmation to candidate Email, WhatsApp & SMS on Download
app.post('/api/notifications/:candidateId/send-admit-card', requireAuth('candidate', 'admin'), async (req, res) => {
  const { candidateId } = req.params;
  if (!assertCandidateAccess(req, candidateId)) {
    res.status(403).json({ error: 'Access denied' });
    return;
  }

  const cardVersion = Math.max(1, Number(req.body?.cardVersion ?? 1));
  const rollNumber = String(req.body?.rollNumber ?? candidateId);
  const centreName = String(req.body?.centreName ?? 'Assigned Exam Centre');
  const shiftId = String(req.body?.shiftId ?? 'SHIFT-1');
  const pdfObjectKey = String(req.body?.pdfObjectKey ?? `admit-cards/${candidateId}/v${cardVersion}.pdf`);

  const nowIso = await clock.nowIso();
  const revision = Math.floor(Date.now() % 2_000_000_000);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const contact = await client.query<{ phone: string; email: string | null; name: string }>(
      `SELECT phone, email, name FROM candidate_contacts WHERE candidate_id = $1`,
      [candidateId],
    );
    const phone =
      typeof req.body?.phone === 'string' && req.body.phone.trim().length >= 5
        ? normalizePhone(req.body.phone) ?? req.body.phone.trim()
        : (normalizePhone(contact.rows[0]?.phone) ?? contact.rows[0]?.phone ?? undefined);
    const email =
      typeof req.body?.email === 'string' && req.body.email.includes('@')
        ? req.body.email.trim()
        : (contact.rows[0]?.email ?? undefined);
    const name = contact.rows[0]?.name ?? candidateId;

    const channels: NotificationChannel[] = [];
    if (email) channels.push('EMAIL');
    if (phone) channels.push('WHATSAPP', 'SMS');
    if (channels.length === 0) channels.push('SMS');

    await insertOutboxEvent(client, {
      routingKey: 'notification.requested.admit',
      eventType: 'notification.requested',
      version: 1,
      producer: 'notification-service',
      priority: 10,
      occurredAt: nowIso,
      payload: {
        candidateId,
        eventType: 'ADMIT_CARD_READY',
        revision,
        title: `Your E-Admit Card v${cardVersion} (Roll #${rollNumber}) — PDF Attached`,
        message: `Dear ${name} (${candidateId}), your E-Admit Card v${cardVersion} for Roll #${rollNumber} at ${centreName} (${shiftId}) is attached and ready for download.`,
        phone,
        whatsapp: phone,
        email,
        channels,
        pdfObjectKey,
        meta: {
          candidateName: name,
          rollNumber,
          cardVersion,
          centreName,
          shiftId,
        },
      },
    });
    await client.query('COMMIT');
    res.status(202).json({
      queued: true,
      candidateId,
      phone: phone ?? null,
      email: email ?? null,
      channels,
      pdfObjectKey,
      revision,
    });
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
    pool.query(`SELECT phone, email, name FROM candidate_contacts WHERE candidate_id = $1`, [candidateId]),
  ]);
  res.json({
    phone: contactRes.rows[0]?.phone ?? null,
    email: contactRes.rows[0]?.email ?? null,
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
    if (payload.phone || payload.email) {
      await client.query(
        `INSERT INTO candidate_contacts (candidate_id, name, phone, email, updated_at)
         VALUES ($1, $2, $3, $4, NOW())
         ON CONFLICT (candidate_id) DO UPDATE SET
           name = EXCLUDED.name,
           phone = COALESCE(NULLIF(EXCLUDED.phone, ''), candidate_contacts.phone),
           email = COALESCE(NULLIF(EXCLUDED.email, ''), candidate_contacts.email),
           updated_at = NOW()`,
        [payload.candidateId, payload.name, payload.phone ?? '', payload.email ?? null],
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

async function handleFeePaidNotification(payload: FeePaidPayload, eventId: string): Promise<void> {
  const nowIso = await clock.nowIso();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const claimed = await claimEventIdempotent(client, eventId, 'notification-service-feepaid');
    if (!claimed) {
      await client.query('COMMIT');
      return;
    }

    const cRes = await client.query<{ name: string; phone: string; email: string | null }>(
      `SELECT name, phone, email FROM candidate_contacts WHERE candidate_id = $1`,
      [payload.candidateId],
    );
    const contact = cRes.rows[0];
    const amtText = payload.amountInr > 0 ? `INR ${payload.amountInr}` : 'Fee Waived';
    const recipientName = contact?.name ?? payload.candidateId;

    await insertOutboxEvent(client, {
      routingKey: 'notification.requested.fee',
      eventType: 'notification.requested',
      version: 1,
      producer: 'notification-service',
      priority: 8,
      occurredAt: nowIso,
      payload: {
        candidateId: payload.candidateId,
        eventType: 'FEE_PAID',
        revision: 1,
        title: `Exam Fee Confirmed (${amtText}) — ParikshaHub`,
        message: `Dear ${recipientName} (${payload.candidateId}), your examination fee (${amtText}, Ref: ${payload.paymentId}) is settled. You can now issue and download your E-Admit Card.`,
        phone: normalizePhone(contact?.phone) ?? contact?.phone,
        whatsapp: normalizePhone(contact?.phone) ?? contact?.phone,
        email: contact?.email ?? undefined,
        channels: ['EMAIL', 'WHATSAPP', 'SMS'],
        meta: {
          applicationId: payload.applicationId,
          paymentId: payload.paymentId,
          amountInr: payload.amountInr,
          paidAt: payload.paidAt,
        },
      },
    });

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
  await broker.channel.bindQueue(syncQueue, EXCHANGE_EVENTS, 'payment.fee_paid.*');

  await consumeQueue<unknown>(
    broker.channel,
    syncQueue,
    async (env) => {
      if (env.eventType === 'application.submitted') {
        await handleContactSync(env.payload as ApplicationSubmittedPayload, env.eventId);
      } else if (env.eventType === 'payment.fee_paid') {
        await handleFeePaidNotification(env.payload as FeePaidPayload, env.eventId);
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
