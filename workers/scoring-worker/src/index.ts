import { Redis } from 'ioredis';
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
  registerGracefulShutdown,
  scoreSheet,
  sha256Hex,
  QUEUES,
  type QuestionKey,
} from '@parikshahub/shared';

assertProductionConfig();

const logger = new Logger('scoring-worker');
const pool = createDbPool('pariksha_scoring');

const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379');
const clock = new SystemClock(redis);

interface ScoringJobPayload {
  scoringRunId: string;
  sheetId: string;
  candidateId: string;
  shiftId: string;
  keyVersion: number;
}

async function processScoringJob(payload: ScoringJobPayload, eventId: string): Promise<void> {
  const nowIso = await clock.nowIso();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const claimed = await claimEventIdempotent(client, eventId, 'scoring-worker');
    if (!claimed) {
      await client.query('COMMIT');
      return;
    }

    const sheetRes = await client.query(`SELECT * FROM answer_sheets WHERE sheet_id = $1 FOR UPDATE`, [payload.sheetId]);
    if (sheetRes.rowCount === 0) {
      await client.query('COMMIT');
      return;
    }
    const sheet = sheetRes.rows[0];
    // Never score absent, corrupt, or already-scored-at-same/newer keyVersion (Invariant 4 & Scenario 11/15)
    if (
      sheet.status === 'FLAGGED_ABSENT' ||
      sheet.status === 'CORRUPT' ||
      sheet.status === 'NEEDS_REVIEW' ||
      (sheet.scored_key_version !== null && Number(sheet.scored_key_version) >= payload.keyVersion)
    ) {
      await client.query('COMMIT');
      return;
    }

    const keyRes = await client.query(
      `SELECT questions FROM answer_keys WHERE shift_id = $1 AND key_version = $2`,
      [sheet.shift_id, payload.keyVersion],
    );
    if (keyRes.rowCount === 0) {
      throw new Error(`Answer key not found for shift=${sheet.shift_id} keyVersion=${payload.keyVersion}`);
    }

    const key = keyRes.rows[0].questions as QuestionKey[];
    const responses = sheet.responses as Record<string, string>;
    const scored = scoreSheet(responses, key);

    await client.query(
      `UPDATE answer_sheets
       SET status = 'SCORED', raw_score = $1, correct_count = $2, wrong_count = $3, blank_count = $4, scored_key_version = $5, updated_at = $6::timestamptz
       WHERE sheet_id = $7`,
      [
        scored.rawScore,
        scored.correctCount,
        scored.wrongCount,
        scored.blankCount,
        payload.keyVersion,
        nowIso,
        payload.sheetId,
      ],
    );

    await client.query(
      `UPDATE scoring_runs
       SET scored_sheets = scored_sheets + 1,
           status = CASE WHEN scored_sheets + 1 >= total_sheets THEN 'COMPLETED' ELSE 'RUNNING' END,
           completed_at = CASE WHEN scored_sheets + 1 >= total_sheets THEN $1::timestamptz ELSE completed_at END
       WHERE id = $2`,
      [nowIso, payload.scoringRunId],
    );

    // Scenario 17: Support emitting v1 or v2 event shape via config (side-by-side compatibility)
    const emitVersion = Number(process.env.EMIT_SCORING_EVENT_VERSION ?? 2);
    const basePayload = {
      sheetId: payload.sheetId,
      candidateId: payload.candidateId,
      shiftId: sheet.shift_id,
      sheetObjectKey: sheet.sheet_object_key,
      keyVersion: payload.keyVersion,
      rawScore: scored.rawScore,
      correctCount: scored.correctCount,
      wrongCount: scored.wrongCount,
      blankCount: scored.blankCount,
    };

    const eventPayload =
      emitVersion >= 2
        ? {
            ...basePayload,
            scoringRunId: payload.scoringRunId,
            answerBreakdownHash: sha256Hex(JSON.stringify(responses)),
            schemaTag: 'v2' as const,
          }
        : basePayload;

    await insertOutboxEvent(client, {
      routingKey: `scoring.completed.v${emitVersion}`,
      eventType: 'scoring.completed',
      version: emitVersion,
      producer: 'scoring-worker',
      occurredAt: nowIso,
      payload: eventPayload,
    });

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function main(): Promise<void> {
  const broker = await connectBroker();
  const relay = startOutboxRelay(pool, broker.channel);
  const prefetch = Number(process.env.WORKER_PREFETCH ?? 20);
  await consumeQueue<ScoringJobPayload>(
    broker.channel,
    QUEUES.SCORING_JOBS,
    async (env) => {
      await processScoringJob(env.payload, env.eventId);
    },
    { prefetch },
  );
  logger.info(`scoring-worker started (prefetch=${prefetch})`);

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
