import type { Redis } from 'ioredis';

const CLOCK_KEY = 'pariksha:system_clock_override_iso';

export class SystemClock {
  constructor(private readonly redis?: Redis) {}

  async now(): Promise<Date> {
    if (this.redis) {
      try {
        const override = await this.redis.get(CLOCK_KEY);
        if (override) {
          const parsed = new Date(override);
          if (!Number.isNaN(parsed.getTime())) return parsed;
        }
      } catch {
        // Fallback to wall clock if Redis is temporarily unavailable
      }
    }
    return new Date();
  }

  async nowIso(): Promise<string> {
    return (await this.now()).toISOString();
  }

  async setTime(isoTimestamp: string | null): Promise<string | null> {
    if (!this.redis) throw new Error('Redis client required to set system clock');
    if (isoTimestamp === null) {
      await this.redis.del(CLOCK_KEY);
      return null;
    }
    const parsed = new Date(isoTimestamp);
    if (Number.isNaN(parsed.getTime())) {
      throw new Error(`Invalid ISO timestamp: ${isoTimestamp}`);
    }
    const normalized = parsed.toISOString();
    await this.redis.set(CLOCK_KEY, normalized);
    return normalized;
  }

  async advanceSeconds(seconds: number): Promise<string> {
    const current = await this.now();
    const next = new Date(current.getTime() + seconds * 1000).toISOString();
    await this.setTime(next);
    return next;
  }
}
