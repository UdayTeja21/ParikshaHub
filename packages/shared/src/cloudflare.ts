import type { Request } from 'express';
import type { Redis } from 'ioredis';

export function getClientIp(req: Request): string {
  const trustCf = process.env.TRUST_CLOUDFLARE_HEADERS !== 'false';
  if (trustCf) {
    const cfIp = req.header('cf-connecting-ip');
    if (cfIp && cfIp.trim()) return cfIp.trim();
  }
  const fwd = req.header('x-forwarded-for');
  if (fwd) {
    const first = fwd.split(',')[0]?.trim();
    if (first) return first;
  }
  return req.ip || req.socket.remoteAddress || 'unknown';
}

export function getTurnstileSiteKey(): string {
  return (process.env.CLOUDFLARE_TURNSTILE_SITE_KEY ?? '').trim();
}

export function isTurnstileEnabled(): boolean {
  const secret = (process.env.CLOUDFLARE_TURNSTILE_SECRET_KEY ?? '').trim();
  const siteKey = getTurnstileSiteKey();
  return Boolean(secret && siteKey);
}

/**
 * Verifies a Cloudflare Turnstile challenge response token server-side via siteverify.
 * Only enforced when CLOUDFLARE_TURNSTILE_SECRET_KEY & CLOUDFLARE_TURNSTILE_SITE_KEY are configured
 * (or REQUIRE_TURNSTILE=true).
 */
export async function verifyTurnstileToken(
  token: string | undefined,
  remoteIp: string,
): Promise<{ ok: boolean; errorCodes?: string[] }> {
  const secret = (process.env.CLOUDFLARE_TURNSTILE_SECRET_KEY ?? '').trim();
  const required = isTurnstileEnabled() || process.env.REQUIRE_TURNSTILE === 'true';
  if (!required) {
    return { ok: true };
  }
  if (!secret) {
    return { ok: false, errorCodes: ['missing-input-secret'] };
  }
  if (!token || !token.trim()) {
    return { ok: false, errorCodes: ['missing-input-response'] };
  }

  try {
    const form = new URLSearchParams({
      secret,
      response: token.trim(),
      remoteip: remoteIp,
    });
    const resp = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
      signal: AbortSignal.timeout(4000),
    });
    if (!resp.ok) {
      return { ok: false, errorCodes: [`http-${resp.status}`] };
    }
    const json = (await resp.json()) as { success?: boolean; 'error-codes'?: string[] };
    return { ok: Boolean(json.success), errorCodes: json['error-codes'] };
  } catch {
    return { ok: false, errorCodes: ['network-error'] };
  }
}

/**
 * Redis-backed credential-stuffing / brute-force guard (5 failed logins in 5 min triggers lockout).
 */
export async function checkAuthRateLimit(
  redis: Redis,
  ip: string,
  userId: string,
): Promise<{ blocked: boolean; retryAfterSec: number }> {
  const key = `auth:fail:${ip}:${userId}`;
  const count = Number((await redis.get(key).catch(() => '0')) ?? '0');
  const maxAttempts = Number(process.env.AUTH_MAX_FAILED_ATTEMPTS ?? 8);
  if (count >= maxAttempts) {
    const ttl = await redis.ttl(key).catch(() => 300);
    return { blocked: true, retryAfterSec: Math.max(1, ttl) };
  }
  return { blocked: false, retryAfterSec: 0 };
}

export async function recordFailedAuthAttempt(redis: Redis, ip: string, userId: string): Promise<number> {
  const key = `auth:fail:${ip}:${userId}`;
  const windowSec = Number(process.env.AUTH_LOCKOUT_WINDOW_SEC ?? 300);
  const count = await redis.incr(key).catch(() => 1);
  if (count === 1) {
    await redis.expire(key, windowSec).catch(() => {});
  }
  return count;
}

export async function clearFailedAuthAttempts(redis: Redis, ip: string, userId: string): Promise<void> {
  await redis.del(`auth:fail:${ip}:${userId}`).catch(() => {});
}
