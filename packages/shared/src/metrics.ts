import type { Express, NextFunction, Request, Response } from 'express';
import type { Pool } from 'pg';
import type { Redis } from 'ioredis';
import { isProduction } from './config.js';
import { Logger } from './logger.js';

const BUCKETS_MS = [10, 50, 100, 250, 500, 1000, 5000];

export function securityHeadersMiddleware(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-XSS-Protection', '0');
  next();
}

export function createSafeErrorHandler(logger: Logger) {
  return (err: unknown, _req: Request, res: Response, _next: NextFunction): void => {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('Unhandled request error', { error: message });
    if (res.headersSent) return;
    res.status(500).json({
      error: isProduction() ? 'Internal server error' : message,
    });
  };
}

export interface ObservabilityOptions {
  serviceName: string;
  pool: Pool;
  redis: Redis;
  brokerHealthy?: () => boolean;
  hasOutbox?: boolean;
}

export function registerObservabilityRoutes(app: Express, opts: ObservabilityOptions): void {
  const { serviceName, pool, redis, brokerHealthy, hasOutbox = true } = opts;
  const reqCounts = new Map<string, number>();
  const bucketCounts = new Map<string, number>();
  let totalRequests = 0;

  app.use((req, res, next) => {
    if (req.path === '/metrics' || req.path === '/health' || req.path === '/ready') {
      next();
      return;
    }
    const start = performance.now();
    res.on('finish', () => {
      const dur = performance.now() - start;
      totalRequests += 1;
      const route = req.route?.path ? String(req.route.path) : req.path.replace(/\/[A-Za-z0-9_-]{8,}/g, '/:id');
      const key = `${req.method}|${route}|${res.statusCode}`;
      reqCounts.set(key, (reqCounts.get(key) ?? 0) + 1);
      for (const b of BUCKETS_MS) {
        if (dur <= b) {
          const bk = `${route}|${b}`;
          bucketCounts.set(bk, (bucketCounts.get(bk) ?? 0) + 1);
        }
      }
      const infKey = `${route}|+Inf`;
      bucketCounts.set(infKey, (bucketCounts.get(infKey) ?? 0) + 1);
    });
    next();
  });

  app.get('/ready', async (_req, res) => {
    const checks: Record<string, string> = {};
    let ok = true;
    try {
      await pool.query('SELECT 1');
      checks.postgres = 'ok';
    } catch (err) {
      ok = false;
      checks.postgres = (err as Error).message;
    }
    try {
      await redis.ping();
      checks.redis = 'ok';
    } catch (err) {
      ok = false;
      checks.redis = (err as Error).message;
    }
    if (brokerHealthy) {
      const b = brokerHealthy();
      checks.rabbitmq = b ? 'ok' : 'disconnected';
      if (!b) ok = false;
    }
    res.status(ok ? 200 : 503).json({
      status: ok ? 'ready' : 'degraded',
      service: serviceName,
      checks,
      pool: {
        total: pool.totalCount,
        idle: pool.idleCount,
        waiting: pool.waitingCount,
      },
    });
  });

  app.get('/metrics', async (_req, res) => {
    let outboxPending = 0;
    if (hasOutbox) {
      try {
        const r = await pool.query<{ cnt: number }>('SELECT COUNT(*)::int AS cnt FROM outbox_events WHERE published_at IS NULL');
        outboxPending = r.rows[0]?.cnt ?? 0;
      } catch {
        outboxPending = -1;
      }
    }

    const mem = process.memoryUsage();
    const lines: string[] = [
      `# HELP pariksha_http_requests_total Total HTTP requests handled`,
      `# TYPE pariksha_http_requests_total counter`,
    ];
    for (const [k, count] of reqCounts.entries()) {
      const [method, route, status] = k.split('|');
      lines.push(`pariksha_http_requests_total{service="${serviceName}",method="${method}",route="${route}",status="${status}"} ${count}`);
    }
    lines.push(`# HELP pariksha_http_requests_all_total Total tracked API requests`);
    lines.push(`# TYPE pariksha_http_requests_all_total counter`);
    lines.push(`pariksha_http_requests_all_total{service="${serviceName}"} ${totalRequests}`);
    lines.push(`# HELP pariksha_db_pool_connections PostgreSQL connection pool gauges`);
    lines.push(`# TYPE pariksha_db_pool_connections gauge`);
    lines.push(`pariksha_db_pool_connections{service="${serviceName}",state="total"} ${pool.totalCount}`);
    lines.push(`pariksha_db_pool_connections{service="${serviceName}",state="idle"} ${pool.idleCount}`);
    lines.push(`pariksha_db_pool_connections{service="${serviceName}",state="waiting"} ${pool.waitingCount}`);
    lines.push(`# HELP pariksha_outbox_pending Unpublished transactional outbox events`);
    lines.push(`# TYPE pariksha_outbox_pending gauge`);
    lines.push(`pariksha_outbox_pending{service="${serviceName}"} ${outboxPending}`);
    lines.push(`# HELP pariksha_process_rss_bytes Resident memory in bytes`);
    lines.push(`# TYPE pariksha_process_rss_bytes gauge`);
    lines.push(`pariksha_process_rss_bytes{service="${serviceName}"} ${mem.rss}`);
    lines.push(`# HELP pariksha_process_uptime_seconds Process uptime in seconds`);
    lines.push(`# TYPE pariksha_process_uptime_seconds gauge`);
    lines.push(`pariksha_process_uptime_seconds{service="${serviceName}"} ${process.uptime().toFixed(2)}`);

    res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
    res.send(lines.join('\n') + '\n');
  });
}

export function registerGracefulShutdown(
  logger: Logger,
  cleanup: () => Promise<void>,
): void {
  let shuttingDown = false;
  const handle = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`Received ${signal}, shutting down gracefully...`);
    try {
      await cleanup();
    } catch (err) {
      logger.error('Error during graceful shutdown', { error: (err as Error).message });
    } finally {
      process.exit(0);
    }
  };
  process.on('SIGTERM', () => void handle('SIGTERM'));
  process.on('SIGINT', () => void handle('SIGINT'));
}
