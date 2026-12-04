import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';

export interface TraceContext {
  correlationId: string;
  actorId?: string;
  actorRole?: string;
}

export const traceStorage = new AsyncLocalStorage<TraceContext>();

export function getCorrelationId(): string {
  return traceStorage.getStore()?.correlationId ?? randomUUID();
}

export function withTrace<T>(ctx: TraceContext, fn: () => T): T {
  return traceStorage.run(ctx, fn);
}

export function correlationMiddleware(req: Request, res: Response, next: NextFunction): void {
  const incoming = req.header('x-correlation-id');
  const correlationId = incoming && incoming.trim().length > 0 ? incoming.trim() : randomUUID();
  res.setHeader('x-correlation-id', correlationId);
  traceStorage.run({ correlationId }, () => next());
}
