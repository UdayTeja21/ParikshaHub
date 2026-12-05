import type { Pool, PoolClient } from 'pg';
import type amqp from 'amqplib';
import { randomUUID } from 'node:crypto';
import { publishEvent } from './broker.js';
import type { EventEnvelope } from './events.js';
import { getCorrelationId } from './correlation.js';
import { Logger } from './logger.js';

const logger = new Logger('outbox');

export const OUTBOX_DDL = `
CREATE TABLE IF NOT EXISTS outbox_events (
  id UUID PRIMARY KEY,
  routing_key TEXT NOT NULL,
  event_type TEXT NOT NULL,
  version INT NOT NULL DEFAULT 1,
  correlation_id TEXT NOT NULL,
  producer TEXT NOT NULL,
  payload JSONB NOT NULL,
  priority INT NOT NULL DEFAULT 1,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  published_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_outbox_unpublished ON outbox_events (occurred_at) WHERE published_at IS NULL;

CREATE TABLE IF NOT EXISTS processed_events (
  event_id TEXT NOT NULL,
  consumer_name TEXT NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (event_id, consumer_name)
);
`;

export async function ensureOutboxTables(pool: Pool): Promise<void> {
  await pool.query(OUTBOX_DDL);
}

export interface OutboxInsert {
  eventId?: string;
  routingKey: string;
  eventType: string;
  version?: number;
  producer: string;
  payload: unknown;
  priority?: number;
  correlationId?: string;
  occurredAt?: string;
}

/**
 * Inserts an event into the service's transactional outbox within the active DB transaction.
 * Guarantees state and emitted events never disagree (even on crash between DB commit & broker).
 */
export async function insertOutboxEvent(client: PoolClient | Pool, ev: OutboxInsert): Promise<string> {
  const id = ev.eventId ?? randomUUID();
  const correlationId = ev.correlationId ?? getCorrelationId();
  await client.query(
    `INSERT INTO outbox_events (id, routing_key, event_type, version, correlation_id, producer, payload, priority, occurred_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, COALESCE($9::timestamptz, NOW()))`,
    [
      id,
      ev.routingKey,
      ev.eventType,
      ev.version ?? 1,
      correlationId,
      ev.producer,
      JSON.stringify(ev.payload),
      ev.priority ?? 1,
      ev.occurredAt ?? null,
    ],
  );
  return id;
}

/**
 * High-throughput multi-row outbox batch insert via PostgreSQL UNNEST for 9-lakh scale pipelines.
 */
export async function insertOutboxEventsBatch(client: PoolClient | Pool, events: OutboxInsert[]): Promise<string[]> {
  if (events.length === 0) return [];
  const defaultCorr = getCorrelationId();
  const ids: string[] = [];
  const routingKeys: string[] = [];
  const eventTypes: string[] = [];
  const versions: number[] = [];
  const correlationIds: string[] = [];
  const producers: string[] = [];
  const payloads: string[] = [];
  const priorities: number[] = [];
  const occurredAts: Array<string | null> = [];

  for (const ev of events) {
    const id = ev.eventId ?? randomUUID();
    ids.push(id);
    routingKeys.push(ev.routingKey);
    eventTypes.push(ev.eventType);
    versions.push(ev.version ?? 1);
    correlationIds.push(ev.correlationId ?? defaultCorr);
    producers.push(ev.producer);
    payloads.push(JSON.stringify(ev.payload));
    priorities.push(ev.priority ?? 1);
    occurredAts.push(ev.occurredAt ?? null);
  }

  await client.query(
    `INSERT INTO outbox_events (
       id, routing_key, event_type, version, correlation_id, producer, payload, priority, occurred_at
     )
     SELECT
       u.id::uuid,
       u.routing_key,
       u.event_type,
       u.version,
       u.correlation_id,
       u.producer,
       u.payload::jsonb,
       u.priority,
       COALESCE(u.occurred_at::timestamptz, NOW())
     FROM UNNEST(
       $1::text[],
       $2::text[],
       $3::text[],
       $4::int[],
       $5::text[],
       $6::text[],
       $7::text[],
       $8::int[],
       $9::text[]
     ) AS u(id, routing_key, event_type, version, correlation_id, producer, payload, priority, occurred_at)`,
    [ids, routingKeys, eventTypes, versions, correlationIds, producers, payloads, priorities, occurredAts],
  );

  return ids;
}

/**
 * Marks an incoming event as processed inside the consumer's DB transaction.
 * Returns true if this consumer has NOT seen this eventId yet; false if duplicate.
 */
export async function claimEventIdempotent(
  client: PoolClient | Pool,
  eventId: string,
  consumerName: string,
): Promise<boolean> {
  const res = await client.query(
    `INSERT INTO processed_events (event_id, consumer_name)
     VALUES ($1, $2)
     ON CONFLICT (event_id, consumer_name) DO NOTHING
     RETURNING event_id`,
    [eventId, consumerName],
  );
  return (res.rowCount ?? 0) > 0;
}

/**
 * Polls unpublished outbox rows and dispatches them to RabbitMQ safely using
 * FOR UPDATE SKIP LOCKED + RabbitMQ publisher confirms before marking published.
 */
export function startOutboxRelay(
  pool: Pool,
  channel: amqp.ConfirmChannel,
  intervalMs = 200,
): { stop: () => void; flushOnce: () => Promise<number> } {
  let stopped = false;
  let running = false;

  const flushOnce = async (): Promise<number> => {
    if (running) return 0;
    running = true;
    let count = 0;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query<{
        id: string;
        routing_key: string;
        event_type: string;
        version: number;
        correlation_id: string;
        producer: string;
        payload: unknown;
        priority: number;
        occurred_at: Date;
      }>(
        `SELECT id, routing_key, event_type, version, correlation_id, producer, payload, priority, occurred_at
         FROM outbox_events
         WHERE published_at IS NULL
         ORDER BY priority DESC, occurred_at ASC
         LIMIT 100
         FOR UPDATE SKIP LOCKED`,
      );

      const publishedIds: string[] = [];
      for (const row of rows) {
        const envelope: EventEnvelope = {
          eventId: row.id,
          eventType: row.event_type,
          version: row.version,
          occurredAt: row.occurred_at.toISOString(),
          correlationId: row.correlation_id,
          producer: row.producer,
          payload: row.payload,
        };
        await publishEvent(chOrThrow(channel), row.routing_key, envelope, row.priority);
        publishedIds.push(row.id);
      }
      if (publishedIds.length > 0) {
        await client.query(
          `UPDATE outbox_events SET published_at = NOW() WHERE id = ANY($1::uuid[])`,
          [publishedIds],
        );
        count = publishedIds.length;
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      logger.error('Outbox flush failed', { error: (err as Error).message });
    } finally {
      client.release();
      running = false;
    }
    return count;
  };

  const timer = setInterval(() => {
    if (!stopped) {
      void flushOnce();
    }
  }, intervalMs);

  return {
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
    flushOnce,
  };
}

function chOrThrow(ch: amqp.ConfirmChannel): amqp.ConfirmChannel {
  if (!ch) throw new Error('RabbitMQ channel unavailable');
  return ch;
}
