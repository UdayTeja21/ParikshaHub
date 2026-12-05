import { Redis } from 'ioredis';
import { randomUUID } from 'node:crypto';
import {
  assertProductionConfig,
  createDbPool,
  dispatchSms,
  getSmsProviderMode,
  Logger,
  connectBroker,
  consumeQueue,
  claimEventIdempotent,
  registerGracefulShutdown,
  resolveSmsProviderBase,
  resolveWhatsAppProviderBase,
  QUEUES,
  type NotificationRequestedPayload,
} from '@parikshahub/shared';

assertProductionConfig();

const logger = new Logger('notification-worker');
const SMS_BASE = resolveSmsProviderBase();
const WA_BASE = resolveWhatsAppProviderBase();
const SMS_RATE_LIMIT_PER_SEC = Number(process.env.SMS_RATE_LIMIT_PER_SEC ?? 100);

const pool = createDbPool('pariksha_notifications');
const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379');

/**
 * Distributed token-bucket / fixed-window rate limiter across worker replicas (100/sec max).
 */
async function acquireSmsSlot(): Promise<void> {
  while (true) {
    const sec = Math.floor(Date.now() / 1000);
    const key = `sms:rl:${sec}`;
    const count = await redis.incr(key);
    if (count === 1) {
      await redis.pexpire(key, 1500);
    }
    if (count <= SMS_RATE_LIMIT_PER_SEC) {
      return;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
}

async function processNotification(payload: NotificationRequestedPayload, eventId: string): Promise<void> {
  const client = await pool.connect();
  let shouldSendSms = false;
  let recipientPhone = payload.phone;
  const vendorMsgId = `SMS-${randomUUID().slice(0, 12)}`;

  try {
    await client.query('BEGIN');
    const claimed = await claimEventIdempotent(client, eventId, 'notification-worker');
    if (!claimed) {
      await client.query('COMMIT');
      return;
    }

    if (!recipientPhone) {
      const contact = await client.query<{ phone: string }>(
        `SELECT phone FROM candidate_contacts WHERE candidate_id = $1`,
        [payload.candidateId],
      );
      recipientPhone = contact.rows[0]?.phone;
    }

    await client.query(
      `INSERT INTO notification_jobs (id, candidate_id, phone, event_type, revision, title, message, sms_status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'PENDING')
       ON CONFLICT (candidate_id, event_type, revision) DO NOTHING`,
      [
        randomUUID(),
        payload.candidateId,
        recipientPhone ?? null,
        payload.eventType,
        payload.revision,
        payload.title,
        payload.message,
      ],
    );

    const ledgerIns = await client.query(
      `INSERT INTO notification_ledger (candidate_id, event_type, revision, channel, vendor_msg_id, phone, message, delivery_status)
       VALUES ($1,$2,$3,'SMS',$4,$5,$6,'SENT')
       ON CONFLICT (candidate_id, event_type, revision, channel) DO NOTHING
       RETURNING vendor_msg_id`,
      [payload.candidateId, payload.eventType, payload.revision, vendorMsgId, recipientPhone ?? null, payload.message],
    );

    if (ledgerIns.rowCount && ledgerIns.rowCount > 0) {
      shouldSendSms = true;
      await client.query(
        `UPDATE notification_jobs
         SET sms_status = 'SENT', vendor_sms_id = $1, phone = COALESCE($2, phone), sms_dispatched_at = NOW()
         WHERE candidate_id = $3 AND event_type = $4 AND revision = $5`,
        [vendorMsgId, recipientPhone ?? null, payload.candidateId, payload.eventType, payload.revision],
      );
    }

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  if (shouldSendSms) {
    await acquireSmsSlot();
    const res = await dispatchSms({
      vendorMsgId,
      candidateId: payload.candidateId,
      phone: recipientPhone,
      message: payload.message,
    });
    if (res.rateLimited) {
      throw new Error('SMS vendor 429 rate limited');
    }
    if (res.providerMsgId !== vendorMsgId) {
      await pool.query(`UPDATE notification_jobs SET vendor_sms_id = $1 WHERE vendor_sms_id = $2`, [
        res.providerMsgId,
        vendorMsgId,
      ]);
      await pool.query(`UPDATE notification_ledger SET vendor_msg_id = $1 WHERE vendor_msg_id = $2`, [
        res.providerMsgId,
        vendorMsgId,
      ]);
    }
  }
}

/**
 * Reconciles SMS delivery receipts across multiple worker replicas safely using FOR UPDATE SKIP LOCKED
 * + short lease bump before querying the vendor, falling back to WhatsApp once for silent drops.
 */
async function reconcileSilentDrops(): Promise<void> {
  if (getSmsProviderMode() !== 'simulator') return;

  const claimClient = await pool.connect();
  let rows: Array<{
    id: string;
    candidate_id: string;
    phone: string | null;
    event_type: string;
    revision: number;
    message: string;
    vendor_sms_id: string;
  }> = [];

  try {
    await claimClient.query('BEGIN');
    const claimed = await claimClient.query<{
      id: string;
      candidate_id: string;
      phone: string | null;
      event_type: string;
      revision: number;
      message: string;
      vendor_sms_id: string;
    }>(
      `SELECT id, candidate_id, phone, event_type, revision, message, vendor_sms_id
       FROM notification_jobs
       WHERE sms_status = 'SENT'
         AND whatsapp_status = 'NONE'
         AND sms_dispatched_at <= NOW() - interval '400 milliseconds'
       ORDER BY sms_dispatched_at ASC
       LIMIT 100
       FOR UPDATE SKIP LOCKED`,
    );
    rows = claimed.rows;
    if (rows.length > 0) {
      await claimClient.query(
        `UPDATE notification_jobs SET sms_dispatched_at = NOW() + interval '5 seconds' WHERE id = ANY($1::text[])`,
        [rows.map((r) => r.id)],
      );
    }
    await claimClient.query('COMMIT');
  } catch (err) {
    await claimClient.query('ROLLBACK').catch(() => {});
    logger.error('Failed to claim silent-drop check batch', { error: (err as Error).message });
    return;
  } finally {
    claimClient.release();
  }

  if (rows.length === 0) return;

  const ids = rows.map((r) => r.vendor_sms_id).filter(Boolean);
  let statuses: Record<string, string> = {};
  try {
    const resp = await fetch(`${SMS_BASE}/sim/sms/statuses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ vendorMsgIds: ids }),
      signal: AbortSignal.timeout(3000),
    });
    if (resp.ok) {
      const json = (await resp.json()) as { statuses: Record<string, string> };
      statuses = json.statuses;
    }
  } catch {
    return;
  }

  for (const job of rows) {
    const st = statuses[job.vendor_sms_id];
    if (st === 'DELIVERED') {
      await pool.query(`UPDATE notification_jobs SET sms_status = 'DELIVERED' WHERE id = $1`, [job.id]);
      await pool.query(
        `UPDATE notification_ledger SET delivery_status = 'DELIVERED' WHERE vendor_msg_id = $1 AND channel = 'SMS'`,
        [job.vendor_sms_id],
      );
    } else if (st === 'DROPPED') {
      const waMsgId = `WA-${randomUUID().slice(0, 12)}`;
      const client = await pool.connect();
      let sendWa = false;
      try {
        await client.query('BEGIN');
        await client.query(`UPDATE notification_jobs SET sms_status = 'DROPPED' WHERE id = $1`, [job.id]);
        await client.query(
          `UPDATE notification_ledger SET delivery_status = 'DROPPED' WHERE vendor_msg_id = $1 AND channel = 'SMS'`,
          [job.vendor_sms_id],
        );
        const ins = await client.query(
          `INSERT INTO notification_ledger (candidate_id, event_type, revision, channel, vendor_msg_id, phone, message, delivery_status)
           VALUES ($1,$2,$3,'WHATSAPP',$4,$5,$6,'SENT')
           ON CONFLICT (candidate_id, event_type, revision, channel) DO NOTHING
           RETURNING vendor_msg_id`,
          [job.candidate_id, job.event_type, job.revision, waMsgId, job.phone, job.message],
        );
        if (ins.rowCount && ins.rowCount > 0) {
          sendWa = true;
          await client.query(`UPDATE notification_jobs SET whatsapp_status = 'SENT', vendor_wa_id = $1 WHERE id = $2`, [
            waMsgId,
            job.id,
          ]);
        }
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        logger.error('Failed WhatsApp fallback DB step', { error: (err as Error).message });
      } finally {
        client.release();
      }

      if (sendWa) {
        await fetch(`${WA_BASE}/sim/whatsapp/send`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            vendorMsgId: waMsgId,
            candidateId: job.candidate_id,
            phone: job.phone,
            message: job.message,
            receiptCallbackUrl:
              process.env.WA_RECEIPT_URL ?? 'http://notification-service:3005/api/notifications/whatsapp-receipt',
          }),
          signal: AbortSignal.timeout(3000),
        }).catch(() => {});
      }
    }
  }
}

async function main(): Promise<void> {
  const broker = await connectBroker();
  await consumeQueue<NotificationRequestedPayload>(
    broker.channel,
    QUEUES.NOTIFICATION_DISPATCH,
    async (env) => {
      await processNotification(env.payload, env.eventId);
    },
    { prefetch: 30 },
  );

  const recTimer = setInterval(() => void reconcileSilentDrops(), 350);
  logger.info(`notification-worker started (smsMode=${getSmsProviderMode()})`);

  registerGracefulShutdown(logger, async () => {
    clearInterval(recTimer);
    await broker.connection.close().catch(() => {});
    await pool.end();
    redis.disconnect();
  });
}

main().catch((err) => {
  logger.error('Fatal worker error', { error: (err as Error).message });
  process.exit(1);
});
