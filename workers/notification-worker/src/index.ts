import { Redis } from 'ioredis';
import { randomUUID } from 'node:crypto';
import {
  assertProductionConfig,
  createDbPool,
  dispatchEmail,
  dispatchSms,
  dispatchWhatsApp,
  getEmailProviderMode,
  getSmsProviderMode,
  getWhatsAppProviderMode,
  Logger,
  ObjectStore,
  connectBroker,
  consumeQueue,
  claimEventIdempotent,
  registerGracefulShutdown,
  resolveSmsProviderBase,
  resolveWhatsAppProviderBase,
  QUEUES,
  type EmailAttachment,
  type NotificationChannel,
  type NotificationRequestedPayload,
} from '@parikshahub/shared';

assertProductionConfig();

const logger = new Logger('notification-worker');
const SMS_BASE = resolveSmsProviderBase();
const WA_BASE = resolveWhatsAppProviderBase();
const SMS_RATE_LIMIT_PER_SEC = Number(process.env.SMS_RATE_LIMIT_PER_SEC ?? 100);

const pool = createDbPool('pariksha_notifications');
const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379');
const s3 = new ObjectStore();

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

function buildEmailHtml(payload: NotificationRequestedPayload, recipientName: string): string {
  const meta = payload.meta ?? {};
  const metaRows = Object.entries(meta)
    .filter(([, v]) => v !== undefined && v !== null && String(v).length > 0)
    .map(
      ([k, v]) =>
        `<tr><td style="padding:6px 12px;border:1px solid #e2e8f0;color:#475569;font-size:13px;"><strong>${k}</strong></td><td style="padding:6px 12px;border:1px solid #e2e8f0;color:#0f172a;font-size:13px;">${String(v)}</td></tr>`,
    )
    .join('');

  return `
    <div style="font-family:Inter,Arial,sans-serif;max-width:600px;margin:0 auto;border:1px solid #e2e8f0;border-radius:12px;overflow:hidden;">
      <div style="background:#1e3a8a;color:#ffffff;padding:18px 22px;">
        <div style="font-size:12px;letter-spacing:0.08em;text-transform:uppercase;opacity:0.85;">Saptagiri State Recruitment Board</div>
        <h2 style="margin:6px 0 0;font-size:18px;">${payload.title}</h2>
      </div>
      <div style="padding:20px 22px;background:#ffffff;color:#0f172a;">
        <p style="margin:0 0 12px;font-size:14px;">Dear <strong>${recipientName}</strong>,</p>
        <p style="margin:0 0 16px;font-size:14px;line-height:1.55;">${payload.message}</p>
        ${metaRows ? `<table style="width:100%;border-collapse:collapse;margin-bottom:16px;">${metaRows}</table>` : ''}
        ${
          payload.pdfObjectKey
            ? `<div style="padding:10px 14px;border-radius:8px;background:#ecfdf5;border:1px solid #a7f3d0;color:#065f46;font-size:13px;"><strong>Attachment Included:</strong> Official E-Admit Card PDF (${payload.pdfObjectKey.split('/').pop()})</div>`
            : ''
        }
      </div>
      <div style="padding:12px 22px;background:#f8fafc;border-top:1px solid #e2e8f0;font-size:12px;color:#64748b;">
        ParikshaHub Examination Portal · Verify QR authenticity anytime at the Public QR Verifier.
      </div>
    </div>
  `.trim();
}

async function processNotification(payload: NotificationRequestedPayload, eventId: string): Promise<void> {
  const client = await pool.connect();
  let shouldSendSms = false;
  let shouldSendWa = false;
  let shouldSendEmail = false;
  let recipientPhone = payload.phone ?? payload.whatsapp;
  let recipientEmail = payload.email;
  let recipientName = payload.candidateId;

  const targetChannels: NotificationChannel[] =
    payload.channels && payload.channels.length > 0 ? payload.channels : ['SMS'];
  const vendorMsgId = `SMS-${randomUUID().slice(0, 12)}`;
  const waMsgId = `WA-${randomUUID().slice(0, 12)}`;
  const emailMsgId = `MAIL-${randomUUID().slice(0, 12)}`;

  try {
    await client.query('BEGIN');
    const claimed = await claimEventIdempotent(client, eventId, 'notification-worker');
    if (!claimed) {
      await client.query('COMMIT');
      return;
    }

    const contact = await client.query<{ name: string; phone: string; email: string | null }>(
      `SELECT name, phone, email FROM candidate_contacts WHERE candidate_id = $1`,
      [payload.candidateId],
    );
    if (contact.rows[0]) {
      recipientName = contact.rows[0].name || recipientName;
      if (!recipientPhone && contact.rows[0].phone) recipientPhone = contact.rows[0].phone;
      if (!recipientEmail && contact.rows[0].email) recipientEmail = contact.rows[0].email;
    }

    await client.query(
      `INSERT INTO notification_jobs (id, candidate_id, phone, email, event_type, revision, title, message, sms_status, whatsapp_status, email_status, attachment_key)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'NONE','NONE',$10)
       ON CONFLICT (candidate_id, event_type, revision) DO NOTHING`,
      [
        randomUUID(),
        payload.candidateId,
        recipientPhone ?? null,
        recipientEmail ?? null,
        payload.eventType,
        payload.revision,
        payload.title,
        payload.message,
        targetChannels.includes('SMS') ? 'PENDING' : 'NONE',
        payload.pdfObjectKey ?? null,
      ],
    );

    if (targetChannels.includes('SMS')) {
      const ledgerIns = await client.query(
        `INSERT INTO notification_ledger (candidate_id, event_type, revision, channel, vendor_msg_id, phone, email, attachment_key, message, delivery_status)
         VALUES ($1,$2,$3,'SMS',$4,$5,$6,$7,$8,'SENT')
         ON CONFLICT (candidate_id, event_type, revision, channel) DO NOTHING
         RETURNING vendor_msg_id`,
        [
          payload.candidateId,
          payload.eventType,
          payload.revision,
          vendorMsgId,
          recipientPhone ?? null,
          recipientEmail ?? null,
          payload.pdfObjectKey ?? null,
          payload.message,
        ],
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
    }

    if (targetChannels.includes('WHATSAPP') && recipientPhone) {
      const waIns = await client.query(
        `INSERT INTO notification_ledger (candidate_id, event_type, revision, channel, vendor_msg_id, phone, email, attachment_key, message, delivery_status)
         VALUES ($1,$2,$3,'WHATSAPP',$4,$5,$6,$7,$8,'SENT')
         ON CONFLICT (candidate_id, event_type, revision, channel) DO NOTHING
         RETURNING vendor_msg_id`,
        [
          payload.candidateId,
          payload.eventType,
          payload.revision,
          waMsgId,
          recipientPhone,
          recipientEmail ?? null,
          payload.pdfObjectKey ?? null,
          payload.message,
        ],
      );
      if (waIns.rowCount && waIns.rowCount > 0) {
        shouldSendWa = true;
        await client.query(
          `UPDATE notification_jobs
           SET whatsapp_status = 'SENT', vendor_wa_id = $1, phone = COALESCE($2, phone)
           WHERE candidate_id = $3 AND event_type = $4 AND revision = $5`,
          [waMsgId, recipientPhone, payload.candidateId, payload.eventType, payload.revision],
        );
      }
    }

    if (targetChannels.includes('EMAIL') && recipientEmail && recipientEmail.includes('@')) {
      const emIns = await client.query(
        `INSERT INTO notification_ledger (candidate_id, event_type, revision, channel, vendor_msg_id, phone, email, attachment_key, message, delivery_status)
         VALUES ($1,$2,$3,'EMAIL',$4,$5,$6,$7,$8,'SENT')
         ON CONFLICT (candidate_id, event_type, revision, channel) DO NOTHING
         RETURNING vendor_msg_id`,
        [
          payload.candidateId,
          payload.eventType,
          payload.revision,
          emailMsgId,
          recipientPhone ?? null,
          recipientEmail,
          payload.pdfObjectKey ?? null,
          payload.message,
        ],
      );
      if (emIns.rowCount && emIns.rowCount > 0) {
        shouldSendEmail = true;
        await client.query(
          `UPDATE notification_jobs
           SET email_status = 'SENT', vendor_email_id = $1, email = COALESCE($2, email)
           WHERE candidate_id = $3 AND event_type = $4 AND revision = $5`,
          [emailMsgId, recipientEmail, payload.candidateId, payload.eventType, payload.revision],
        );
      }
    }

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  let pdfAttachment: EmailAttachment | undefined;
  if (payload.pdfObjectKey && (shouldSendEmail || shouldSendWa)) {
    try {
      const pdfBuf = await s3.getObject(payload.pdfObjectKey);
      pdfAttachment = {
        filename: `admit-card-${payload.candidateId}-v${payload.revision}.pdf`,
        contentType: 'application/pdf',
        contentBase64: pdfBuf.toString('base64'),
      };
    } catch (err) {
      logger.warn('Could not fetch Admit Card PDF from S3 for email/WhatsApp attachment', {
        candidateId: payload.candidateId,
        pdfObjectKey: payload.pdfObjectKey,
        error: (err as Error).message,
      });
    }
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

  if (shouldSendWa && recipientPhone) {
    try {
      const waRes = await dispatchWhatsApp({
        vendorMsgId: waMsgId,
        candidateId: payload.candidateId,
        phone: recipientPhone,
        message: payload.message,
        attachmentName: pdfAttachment?.filename,
        receiptCallbackUrl:
          process.env.WA_RECEIPT_URL ?? 'http://notification-service:3005/api/notifications/whatsapp-receipt',
      });
      if (waRes.providerMsgId !== waMsgId) {
        await pool.query(`UPDATE notification_jobs SET vendor_wa_id = $1 WHERE vendor_wa_id = $2`, [
          waRes.providerMsgId,
          waMsgId,
        ]);
        await pool.query(`UPDATE notification_ledger SET vendor_msg_id = $1 WHERE vendor_msg_id = $2`, [
          waRes.providerMsgId,
          waMsgId,
        ]);
      }
      if (getWhatsAppProviderMode() !== 'simulator') {
        await pool.query(`UPDATE notification_jobs SET whatsapp_status = 'DELIVERED' WHERE vendor_wa_id = $1`, [
          waRes.providerMsgId,
        ]);
        await pool.query(
          `UPDATE notification_ledger SET delivery_status = 'DELIVERED' WHERE vendor_msg_id = $1 AND channel = 'WHATSAPP'`,
          [waRes.providerMsgId],
        );
      }
    } catch (err) {
      logger.warn('WhatsApp dispatch failed (non-fatal)', {
        candidateId: payload.candidateId,
        error: (err as Error).message,
      });
    }
  }

  if (shouldSendEmail && recipientEmail) {
    try {
      const emRes = await dispatchEmail({
        vendorMsgId: emailMsgId,
        candidateId: payload.candidateId,
        toEmail: recipientEmail,
        subject: payload.title,
        text: payload.message,
        html: buildEmailHtml(payload, recipientName),
        attachment: pdfAttachment,
      });
      if (emRes.accepted) {
        await pool.query(
          `UPDATE notification_jobs SET email_status = 'DELIVERED', vendor_email_id = $1 WHERE vendor_email_id = $2`,
          [emRes.providerMsgId, emailMsgId],
        );
        await pool.query(
          `UPDATE notification_ledger SET delivery_status = 'DELIVERED', vendor_msg_id = $1 WHERE vendor_msg_id = $2 AND channel = 'EMAIL'`,
          [emRes.providerMsgId, emailMsgId],
        );
      }
    } catch (err) {
      logger.warn('Email dispatch failed', {
        candidateId: payload.candidateId,
        toEmail: recipientEmail,
        error: (err as Error).message,
      });
      await pool.query(`UPDATE notification_jobs SET email_status = 'FAILED' WHERE vendor_email_id = $1`, [emailMsgId]);
      await pool.query(
        `UPDATE notification_ledger SET delivery_status = 'FAILED' WHERE vendor_msg_id = $1 AND channel = 'EMAIL'`,
        [emailMsgId],
      );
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
  logger.info(
    `notification-worker started (sms=${getSmsProviderMode()}, wa=${getWhatsAppProviderMode()}, email=${getEmailProviderMode()})`,
  );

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
