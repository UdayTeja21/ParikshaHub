import { Redis } from 'ioredis';
import { randomUUID } from 'node:crypto';
import {
  assertProductionConfig,
  createDbPool,
  Logger,
  SystemClock,
  connectBroker,
  consumeQueue,
  startOutboxRelay,
  insertOutboxEvent,
  claimEventIdempotent,
  ObjectStore,
  registerGracefulShutdown,
  sha256Hex,
  QUEUES,
} from '@parikshahub/shared';

assertProductionConfig();

const logger = new Logger('scan-ingestion-worker');
const pool = createDbPool('pariksha_scoring');

const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379');
const clock = new SystemClock(redis);
const s3 = new ObjectStore();

interface ScanIngestPayload {
  sheetId: string;
  candidateId: string;
  shiftId: string;
  centreId: string;
  responses: Record<string, string>;
  unreadable?: boolean;
  corrupt?: boolean;
  imageBase64?: string;
}

async function processScan(payload: ScanIngestPayload, eventId: string): Promise<void> {
  const nowIso = await clock.nowIso();
  const sheetChecksum = sha256Hex(`${payload.candidateId}:${payload.shiftId}:${payload.sheetId}`);
  const sheetObjectKey = `sheets/${payload.shiftId}/${payload.sheetId}.json`;

  // Store raw sheet image/payload in S3 (never in DB)
  const rawContent = payload.imageBase64
    ? Buffer.from(payload.imageBase64, 'base64')
    : Buffer.from(JSON.stringify({ sheetId: payload.sheetId, candidateId: payload.candidateId, responses: payload.responses }), 'utf8');
  await s3.putObject(sheetObjectKey, rawContent, payload.imageBase64 ? 'image/png' : 'application/json');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const claimed = await claimEventIdempotent(client, eventId, 'scan-ingestion-worker');
    if (!claimed) {
      await client.query('COMMIT');
      return;
    }

    // Check attendance first (Scenario 15: candidate marked absent)
    const attRes = await client.query(
      `SELECT status FROM attendance_records WHERE candidate_id = $1 AND shift_id = $2`,
      [payload.candidateId, payload.shiftId],
    );
    const isAbsent = attRes.rowCount && attRes.rows[0].status === 'ABSENT';

    let status = 'INGESTED';
    let errorReason: string | null = null;
    if (payload.corrupt) {
      // Scenario 16: Corrupt sheet image -> isolate without blocking anything behind it & alert operator!
      status = 'CORRUPT';
      errorReason = 'Corrupt image checksum/header detected during ingestion';
      await client.query(
        `INSERT INTO operator_alerts (id, alert_type, sheet_id, message, created_at)
         VALUES ($1, 'CORRUPT_SHEET', $2, $3, $4::timestamptz)`,
        [`ALT-${randomUUID().slice(0, 8)}`, payload.sheetId, `Corrupt sheet ${payload.sheetId} for ${payload.candidateId}`, nowIso],
      );
      await insertOutboxEvent(client, {
        routingKey: 'sheet.corrupt.v1',
        eventType: 'sheet.corrupt',
        version: 1,
        producer: 'scan-ingestion-worker',
        occurredAt: nowIso,
        payload: {
          sheetId: payload.sheetId,
          candidateId: payload.candidateId,
          shiftId: payload.shiftId,
          centreId: payload.centreId,
          reason: errorReason,
        },
      });
    } else if (isAbsent) {
      status = 'FLAGGED_ABSENT';
      errorReason = 'Candidate marked ABSENT in centre attendance';
      await insertOutboxEvent(client, {
        routingKey: 'sheet.flagged_absent.v1',
        eventType: 'sheet.flagged_absent',
        version: 1,
        producer: 'scan-ingestion-worker',
        occurredAt: nowIso,
        payload: {
          sheetId: payload.sheetId,
          candidateId: payload.candidateId,
          shiftId: payload.shiftId,
          centreId: payload.centreId,
        },
      });
    } else if (payload.unreadable) {
      // Scenario 8: Unreadable sheet routed to human review queue
      status = 'NEEDS_REVIEW';
      errorReason = 'OMR marks below machine confidence threshold';
      await insertOutboxEvent(client, {
        routingKey: 'sheet.needs_review.v1',
        eventType: 'sheet.needs_review',
        version: 1,
        producer: 'scan-ingestion-worker',
        occurredAt: nowIso,
        payload: {
          sheetId: payload.sheetId,
          candidateId: payload.candidateId,
          shiftId: payload.shiftId,
          sheetObjectKey,
        },
      });
    }

    // Deduplicate by candidate_id / sheet_checksum (Scenario 7 & Invariant 4)
    await client.query(
      `INSERT INTO answer_sheets
        (sheet_id, candidate_id, shift_id, centre_id, sheet_checksum, sheet_object_key, responses, status, error_reason, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10::timestamptz,$10::timestamptz)
       ON CONFLICT (candidate_id) DO NOTHING`,
      [
        payload.sheetId,
        payload.candidateId,
        payload.shiftId,
        payload.centreId,
        sheetChecksum,
        sheetObjectKey,
        JSON.stringify(payload.responses ?? {}),
        status,
        errorReason,
        nowIso,
      ],
    );

    if (status === 'INGESTED') {
      await insertOutboxEvent(client, {
        routingKey: 'sheet.ingested.v1',
        eventType: 'sheet.ingested',
        version: 1,
        producer: 'scan-ingestion-worker',
        occurredAt: nowIso,
        payload: {
          sheetId: payload.sheetId,
          candidateId: payload.candidateId,
          shiftId: payload.shiftId,
          sheetObjectKey,
        },
      });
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
  await s3.ensureBucket();
  const broker = await connectBroker();
  const relay = startOutboxRelay(pool, broker.channel);
  await consumeQueue<ScanIngestPayload>(
    broker.channel,
    QUEUES.SCAN_INGESTION,
    async (env) => {
      await processScan(env.payload, env.eventId);
    },
    { prefetch: 25 },
  );
  logger.info('scan-ingestion-worker started');

  registerGracefulShutdown(logger, async () => {
    relay.stop();
    await broker.connection.close().catch(() => {});
    await pool.end();
    redis.disconnect();
  });
}

main().catch((err) => {
  logger.error('Fatal worker error', { error: (err as Error).message });
  process.exit(1);
});
