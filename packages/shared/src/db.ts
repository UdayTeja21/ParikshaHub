import { Pool, type PoolConfig } from 'pg';
import { Logger } from './logger.js';

const logger = new Logger('pg-pool');

export function createDbPool(defaultDb: string, opts: { readOnly?: boolean } = {}): Pool {
  const host =
    opts.readOnly && process.env.POSTGRES_READ_HOST
      ? process.env.POSTGRES_READ_HOST
      : (process.env.POSTGRES_HOST ?? 'localhost');

  const config: PoolConfig = {
    host,
    port: Number(
      opts.readOnly && process.env.POSTGRES_READ_PORT
        ? process.env.POSTGRES_READ_PORT
        : (process.env.POSTGRES_PORT ?? 5432),
    ),
    user: process.env.POSTGRES_USER ?? 'pariksha',
    password: process.env.POSTGRES_PASSWORD ?? 'pariksha_secret',
    database: process.env.POSTGRES_DB ?? defaultDb,
    max: Number(process.env.PG_POOL_MAX ?? 20),
    idleTimeoutMillis: Number(process.env.PG_IDLE_TIMEOUT_MS ?? 30_000),
    connectionTimeoutMillis: Number(process.env.PG_CONN_TIMEOUT_MS ?? 5_000),
    statement_timeout: Number(process.env.PG_STATEMENT_TIMEOUT_MS ?? 30_000),
  };

  const pool = new Pool(config);
  pool.on('error', (err) => {
    logger.error(`Unexpected PostgreSQL pool error on ${config.database}`, { error: err.message });
  });
  return pool;
}
