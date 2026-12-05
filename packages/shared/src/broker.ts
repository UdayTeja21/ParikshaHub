import amqp from 'amqplib';
import { EXCHANGE_DLX, EXCHANGE_EVENTS, EXCHANGE_RETRY, QUEUES, type EventEnvelope } from './events.js';
import { Logger } from './logger.js';
import { withTrace } from './correlation.js';

const logger = new Logger('broker');

export interface BrokerConnection {
  connection: amqp.ChannelModel;
  channel: amqp.ConfirmChannel;
  isHealthy: () => boolean;
}

export async function connectBroker(
  url = process.env.RABBITMQ_URL ?? 'amqp://pariksha:pariksha_secret@localhost:5672',
): Promise<BrokerConnection> {
  let attempt = 0;
  while (true) {
    try {
      const connection = await amqp.connect(url);
      let connected = true;
      const channel = await connection.createConfirmChannel();
      await setupTopology(channel);
      connection.on('error', (err) => {
        connected = false;
        logger.error('RabbitMQ connection error', { error: err.message });
      });
      connection.on('close', () => {
        connected = false;
      });
      channel.on('return', (msg) => {
        logger.error('Unroutable message returned by RabbitMQ broker', {
          routingKey: msg.fields.routingKey,
          messageId: msg.properties.messageId,
        });
      });
      return { connection, channel, isHealthy: () => connected };
    } catch (err) {
      attempt += 1;
      const delay = Math.min(5000, attempt * 500);
      logger.warn(`Waiting for RabbitMQ (attempt ${attempt})`, { error: (err as Error).message });
      await new Promise((r) => setTimeout(r, delay));
    }
  }
}

export async function setupTopology(ch: amqp.Channel): Promise<void> {
  await ch.assertExchange(EXCHANGE_EVENTS, 'topic', { durable: true });
  await ch.assertExchange(EXCHANGE_DLX, 'fanout', { durable: true });
  await ch.assertExchange(EXCHANGE_RETRY, 'direct', { durable: true });

  await ch.assertQueue(QUEUES.DLQ_PARKING, { durable: true });
  await ch.bindQueue(QUEUES.DLQ_PARKING, EXCHANGE_DLX, '');

  const stdQueueOpts: amqp.Options.AssertQueue = {
    durable: true,
    deadLetterExchange: EXCHANGE_DLX,
  };

  // Priority queue for admit card generation (urgent photo/cancellation jumps bulk run)
  await ch.assertQueue(QUEUES.ADMIT_CARD_GEN, {
    durable: true,
    deadLetterExchange: EXCHANGE_DLX,
    maxPriority: 10,
  });
  await ch.bindQueue(QUEUES.ADMIT_CARD_GEN, EXCHANGE_EVENTS, 'admit_card.generate.*');

  await ch.assertQueue(QUEUES.ALLOCATION_JOBS, stdQueueOpts);
  await ch.bindQueue(QUEUES.ALLOCATION_JOBS, EXCHANGE_EVENTS, 'allocation.run.*');

  await ch.assertQueue(QUEUES.ADMIT_REISSUE_TRIGGER, stdQueueOpts);
  await ch.bindQueue(QUEUES.ADMIT_REISSUE_TRIGGER, EXCHANGE_EVENTS, 'application.photo_updated.*');
  await ch.bindQueue(QUEUES.ADMIT_REISSUE_TRIGGER, EXCHANGE_EVENTS, 'allocation.seat_assigned.*');

  await ch.assertQueue(QUEUES.PAYMENT_EVENTS, stdQueueOpts);
  await ch.bindQueue(QUEUES.PAYMENT_EVENTS, EXCHANGE_EVENTS, 'objection.resolved.*');

  await ch.assertQueue(QUEUES.SCAN_INGESTION, stdQueueOpts);
  await ch.bindQueue(QUEUES.SCAN_INGESTION, EXCHANGE_EVENTS, 'scan.ingest.*');

  await ch.assertQueue(QUEUES.SCORING_JOBS, {
    durable: true,
    deadLetterExchange: EXCHANGE_DLX,
    maxPriority: 10,
  });
  await ch.bindQueue(QUEUES.SCORING_JOBS, EXCHANGE_EVENTS, 'scoring.job.*');

  await ch.assertQueue(QUEUES.RESULTS_PROJECTION, stdQueueOpts);
  await ch.bindQueue(QUEUES.RESULTS_PROJECTION, EXCHANGE_EVENTS, 'allocation.seat_assigned.*');
  await ch.bindQueue(QUEUES.RESULTS_PROJECTION, EXCHANGE_EVENTS, 'admit_card.generated.*');
  await ch.bindQueue(QUEUES.RESULTS_PROJECTION, EXCHANGE_EVENTS, 'admit_card.invalidated.*');
  await ch.bindQueue(QUEUES.RESULTS_PROJECTION, EXCHANGE_EVENTS, 'normalisation.computed.*');
  await ch.bindQueue(QUEUES.RESULTS_PROJECTION, EXCHANGE_EVENTS, 'result.published.*');
  await ch.bindQueue(QUEUES.RESULTS_PROJECTION, EXCHANGE_EVENTS, 'scoring.completed.*');

  await ch.assertQueue(QUEUES.NOTIFICATION_DISPATCH, {
    durable: true,
    deadLetterExchange: EXCHANGE_DLX,
    maxPriority: 10,
  });
  await ch.bindQueue(QUEUES.NOTIFICATION_DISPATCH, EXCHANGE_EVENTS, 'notification.requested.*');
}

function publishConfirmed(
  ch: amqp.ConfirmChannel,
  exchange: string,
  routingKey: string,
  content: Buffer,
  options: amqp.Options.Publish,
): Promise<void> {
  return new Promise((resolve, reject) => {
    ch.publish(exchange, routingKey, content, options, (err) => {
      if (err) {
        reject(err);
      } else {
        resolve();
      }
    });
  });
}

export async function publishEvent<T>(
  ch: amqp.ConfirmChannel,
  routingKey: string,
  envelope: EventEnvelope<T>,
  priority = 1,
): Promise<void> {
  const payload = Buffer.from(JSON.stringify(envelope), 'utf8');
  await publishConfirmed(ch, EXCHANGE_EVENTS, routingKey, payload, {
    persistent: true,
    mandatory: false,
    messageId: envelope.eventId,
    correlationId: envelope.correlationId,
    contentType: 'application/json',
    priority,
    headers: {
      eventType: envelope.eventType,
      version: envelope.version,
      producer: envelope.producer,
    },
  });
}

export interface ConsumeOptions {
  prefetch?: number;
  maxRetries?: number;
  baseBackoffMs?: number;
}

export async function consumeQueue<T = unknown>(
  ch: amqp.ConfirmChannel,
  queue: string,
  handler: (envelope: EventEnvelope<T>, rawMsg: amqp.ConsumeMessage) => Promise<void>,
  opts: ConsumeOptions = {},
): Promise<void> {
  const prefetch = opts.prefetch ?? 10;
  const maxRetries = opts.maxRetries ?? 3;
  const baseBackoffMs = opts.baseBackoffMs ?? 250;

  // Bind target queue to EXCHANGE_RETRY so durable TTL retry queues redeliver safely
  await ch.bindQueue(queue, EXCHANGE_RETRY, queue);
  const assertedRetryQueues = new Set<string>();

  async function ensureRetryQueue(tier: number, delayMs: number): Promise<string> {
    const retryQueue = `${queue}.retry.t${tier}`;
    if (!assertedRetryQueues.has(retryQueue)) {
      await ch.assertQueue(retryQueue, {
        durable: true,
        deadLetterExchange: EXCHANGE_RETRY,
        deadLetterRoutingKey: queue,
        messageTtl: delayMs,
      });
      assertedRetryQueues.add(retryQueue);
    }
    return retryQueue;
  }

  await ch.prefetch(prefetch);
  await ch.consume(queue, async (msg) => {
    if (!msg) return;
    let envelope: EventEnvelope<T>;
    try {
      envelope = JSON.parse(msg.content.toString('utf8')) as EventEnvelope<T>;
    } catch (parseErr) {
      logger.error('Malformed JSON message, routing to DLQ', { queue, error: (parseErr as Error).message });
      ch.nack(msg, false, false);
      return;
    }

    const retries = Number(msg.properties.headers?.['x-retry-count'] ?? 0);

    await withTrace({ correlationId: envelope.correlationId || msg.properties.correlationId || 'unknown' }, async () => {
      try {
        await handler(envelope, msg);
        ch.ack(msg);
      } catch (err) {
        const message = (err as Error).message;
        if (retries < maxRetries) {
          const nextAttempt = retries + 1;
          const delay = baseBackoffMs * Math.pow(2, retries);
          logger.warn(`Scheduling durable retry ${nextAttempt}/${maxRetries} for ${envelope.eventId} (${delay}ms TTL)`, {
            queue,
            eventType: envelope.eventType,
            error: message,
          });
          try {
            const retryQueue = await ensureRetryQueue(nextAttempt, delay);
            await publishConfirmed(ch, '', retryQueue, msg.content, {
              ...msg.properties,
              persistent: true,
              headers: {
                ...(msg.properties.headers ?? {}),
                'x-retry-count': nextAttempt,
                'x-last-error': message,
              },
            });
            ch.ack(msg);
          } catch (repubErr) {
            logger.error('Failed to publish to durable retry queue, requeuing', {
              error: (repubErr as Error).message,
            });
            ch.nack(msg, false, true);
          }
        } else {
          logger.error(`Exhausted retries for ${envelope.eventId}, sending to DLQ`, {
            queue,
            eventType: envelope.eventType,
            error: message,
          });
          ch.nack(msg, false, false);
        }
      }
    });
  });
}
