import { Pool } from 'pg';
import { Redis } from 'ioredis';
import { randomUUID } from 'node:crypto';
import {
  Logger,
  connectBroker,
  consumeQueue,
  claimEventIdempotent,
  QUEUES,
  type NotificationRequestedPayload,
} from '@parikshahub/shared';

const logger = new Logger('notification-worker');
const SIMULATOR_URL = process.env.SIMULATOR_URL ?? 'http://simulators:3010';
const SMS_RATE_LIMIT_PER_SEC = Number(process.env.SMS_RATE_LIMIT_PER_SEC ?? 100);

const pool = new Pool({
  host: process.env.POSTGRES_HOST ?? 'localhost',
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  user: process.env.POSTGRES_USER ?? 'pariksha',
  password: process.env.POSTGRES_PASSWORD ?? 'pariksha_secret',
  database: process.env.POSTGRES_DB ?? 'pariksha_notifications',
});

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
    // Back-pressure wait until next second window
    await new Promise((r) => setTimeout(r, 40));
  }
}

async function processNotification(payload: NotificationRequestedPayload, eventId: string): Promise<void> {
  const client = await pool.connect();
  let shouldSendSms = false;
  const vendorMsgId = `SMS-${randomUUID().slice(0, 12)}`;

  try {
    await client.query('BEGIN');
    const claimed = await claimEventIdempotent(client, eventId, 'notification-worker');
    if (!claimed) {
      await client.query('COMMIT');
      return;
    }

    await client.query(
      `INSERT INTO notification_jobs (id, candidate_id, event_type, revision, title, message, sms_status)
       VALUES ($1,$2,$3,$4,$5,$6,'PENDING')
       ON CONFLICT (candidate_id, event_type, revision) DO NOTHING`,
      [randomUUID(), payload.candidateId, payload.eventType, payload.revision, payload.title, payload.message],
    );

    // Hard DB uniqueness check before sending SMS (Invariant 9: never send twice on same channel)
    const ledgerIns = await client.query(
      `INSERT INTO notification_ledger (candidate_id, event_type, revision, channel, vendor_msg_id, message, delivery_status)
       VALUES ($1,$2,$3,'SMS',$4,$5,'SENT')
       ON CONFLICT (candidate_id, event_type, revision, channel) DO NOTHING
       RETURNING vendor_msg_id`,
      [payload.candidateId, payload.eventType, payload.revision, vendorMsgId, payload.message],
    );

    if (ledgerIns.rowCount && ledgerIns.rowCount > 0) {
      shouldSendSms = true;
      await client.query(
        `UPDATE notification_jobs
         SET sms_status = 'SENT', vendor_sms_id = $1, sms_dispatched_at = NOW()
         WHERE candidate_id = $2 AND event_type = $3 AND revision = $4`,
        [vendorMsgId, payload.candidateId, payload.eventType, payload.revision],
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
    const resp = await fetch(`${SIMULATOR_URL}/sim/sms/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        vendorMsgId,
        candidateId: payload.candidateId,
        message: payload.message,
      }),
      signal: AbortSignal.timeout(3000),
    });
    if (resp.status === 429) {
      // Back-pressure retry if vendor throttled
      throw new Error('SMS vendor 429 rate limited');
    }
  }
}

/**
 * Reconciles SMS delivery receipts and falls back to WhatsApp for any silent drops (Scenario 13).
 */
async function reconcileSilentDrops(): Promise<void> {
  const { rows } = await pool.query(
    `SELECT id, candidate_id, event_type, revision, message, vendor_sms_id
     FROM notification_jobs
     WHERE sms_status = 'SENT' AND sms_dispatched_at <= NOW() - interval '400 milliseconds'
     LIMIT 100`,
  );
  if (rows.length === 0) return;

  const ids = rows.map((r) => r.vendor_sms_id as string).filter(Boolean);
  let statuses: Record<string, string> = {};
  try {
    const resp = await fetch(`${SIMULATOR_URL}/sim/sms/statuses`, {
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
    const st = statuses[job.vendor_sms_id as string];
    if (st === 'DELIVERED') {
      await pool.query(`UPDATE notification_jobs SET sms_status = 'DELIVERED' WHERE id = $1`, [job.id]);
      await pool.query(
        `UPDATE notification_ledger SET delivery_status = 'DELIVERED' WHERE vendor_msg_id = $1 AND channel = 'SMS'`,
        [job.vendor_sms_id],
      );
    } else if (st === 'DROPPED') {
      // Silent drop detected! Fall back to WhatsApp idempotently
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
          `INSERT INTO notification_ledger (candidate_id, event_type, revision, channel, vendor_msg_id, message, delivery_status)
           VALUES ($1,$2,$3,'WHATSAPP',$4,$5,'SENT')
           ON CONFLICT (candidate_id, event_type, revision, channel) DO NOTHING
           RETURNING vendor_msg_id`,
          [job.candidate_id, job.event_type, job.revision, waMsgId, job.message],
        );
        if (ins.rowCount && ins.rowCount > 0) {
          sendWa = true;
          await client.query(
            `UPDATE notification_jobs SET whatsapp_status = 'SENT', vendor_wa_id = $1 WHERE id = $2`,
            [waMsgId, job.id],
          );
        }
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        logger.error('Failed WhatsApp fallback DB step', { error: (err as Error).message });
      } finally {
        client.release();
      }

      if (sendWa) {
        await fetch(`${SIMULATOR_URL}/sim/whatsapp/send`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            vendorMsgId: waMsgId,
            candidateId: job.candidate_id,
            message: job.message,
            receiptCallbackUrl: process.env.WA_RECEIPT_URL ?? 'http://notification-service:3005/api/notifications/whatsapp-receipt',
          }),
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

  setInterval(() => void reconcileSilentDrops(), 350);
  logger.info('notification-worker started');
}

main().catch((err) => {
  logger.error('Fatal worker error', { error: (err as Error).message });
  process.exit(1);
});
