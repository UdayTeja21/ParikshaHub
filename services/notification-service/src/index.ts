import express from 'express';
import cors from 'cors';
import { Pool } from 'pg';
import { Redis } from 'ioredis';
import {
  correlationMiddleware,
  Logger,
  requireAuth,
  assertCandidateAccess,
  SystemClock,
} from '@parikshahub/shared';
import { runMigrations } from './db/migrate.js';

const logger = new Logger('notification-service');
const PORT = Number(process.env.PORT ?? 3005);

const pool = new Pool({
  host: process.env.POSTGRES_HOST ?? 'localhost',
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  user: process.env.POSTGRES_USER ?? 'pariksha',
  password: process.env.POSTGRES_PASSWORD ?? 'pariksha_secret',
  database: process.env.POSTGRES_DB ?? 'pariksha_notifications',
});

const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379');
const clock = new SystemClock(redis);

const app = express();
app.use(cors());
app.use(express.json());
app.use(correlationMiddleware);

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
  res.json({ summary: jobs.rows[0], byChannel: dupCheck.rows });
});

app.get('/api/notifications/:candidateId', requireAuth('candidate', 'admin', 'reviewer'), async (req, res) => {
  const { candidateId } = req.params;
  if (!assertCandidateAccess(req, candidateId)) {
    res.status(403).json({ error: 'Access denied' });
    return;
  }
  const { rows } = await pool.query(
    `SELECT * FROM notification_ledger WHERE candidate_id = $1 ORDER BY sent_at DESC`,
    [candidateId],
  );
  res.json({ notifications: rows });
});

// Late WhatsApp delivery receipt callback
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

async function main(): Promise<void> {
  await runMigrations(pool);
  app.listen(PORT, () => {
    logger.info(`notification-service listening on port ${PORT}`);
  });
}

main().catch((err) => {
  logger.error('Fatal startup error', { error: (err as Error).message });
  process.exit(1);
});
