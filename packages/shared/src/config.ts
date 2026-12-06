import type { CorsOptions } from 'cors';

export const isProduction = (): boolean => process.env.NODE_ENV === 'production';

const INSECURE_PLACEHOLDERS = new Set([
  'pariksha_secret',
  'pariksha-dev-jwt-secret-change-in-prod',
  'pariksha-qr-hmac-secret-change-in-prod',
  'pariksha-dept-hmac-secret-change-in-prod',
  'pariksha-gw-hmac-secret-change-in-prod',
  'minioadmin',
]);

export function requireSecret(envName: string, devFallback: string): string {
  const val = process.env[envName];
  if (isProduction()) {
    if (!val || val.trim().length < 16 || INSECURE_PLACEHOLDERS.has(val.trim())) {
      throw new Error(
        `[SECURITY] ${envName} must be set to a strong non-default secret (>=16 chars) when NODE_ENV=production`,
      );
    }
    return val.trim();
  }
  return val && val.trim().length > 0 ? val.trim() : devFallback;
}

export function assertProductionConfig(): void {
  if (!isProduction()) return;
  requireSecret('JWT_SECRET', '');
  requireSecret('QR_HMAC_SECRET', '');
  requireSecret('DEPT_WEBHOOK_SECRET', '');
  requireSecret('GATEWAY_WEBHOOK_SECRET', '');
  const pgPass = process.env.POSTGRES_PASSWORD ?? '';
  if (!pgPass || INSECURE_PLACEHOLDERS.has(pgPass)) {
    throw new Error('[SECURITY] POSTGRES_PASSWORD must be overridden in production');
  }
}

export function getCorsOptions(): CorsOptions {
  const raw = process.env.CORS_ORIGINS;
  const allowList = raw
    ? raw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : ['http://localhost:8080', 'http://127.0.0.1:8080', 'http://localhost:5173', 'http://127.0.0.1:5173'];

  return {
    origin(origin, callback) {
      // Allow same-origin / server-to-server requests with no Origin header
      if (!origin) {
        callback(null, true);
        return;
      }
      if (allowList.includes('*') && !isProduction()) {
        callback(null, true);
        return;
      }
      if (allowList.includes(origin)) {
        callback(null, true);
        return;
      }
      // Allow ephemeral Cloudflare / ngrok tunnel origins in non-production unless strictly disabled
      if (
        !isProduction() &&
        /^https:\/\/[a-z0-9-]+\.(trycloudflare\.com|ngrok-free\.app|ngrok-free\.dev|ngrok\.io)$/i.test(origin)
      ) {
        callback(null, true);
        return;
      }
      callback(new Error(`Origin ${origin} blocked by CORS policy`));
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key', 'X-Correlation-Id'],
  };
}

/**
 * Validates outbound department webhook URLs against SSRF vectors (metadata IPs, non-HTTP schemes,
 * and private/loopback networks when ALLOW_INTERNAL_WEBHOOKS=false).
 */
export function isSafeWebhookUrl(rawUrl: string): { ok: boolean; reason?: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: 'Invalid webhook URL format' };
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { ok: false, reason: 'Only HTTP/HTTPS webhook protocols are permitted' };
  }
  if (isProduction() && parsed.protocol !== 'https:' && process.env.ALLOW_HTTP_WEBHOOKS !== 'true') {
    return { ok: false, reason: 'HTTPS is required for department webhooks in production' };
  }

  const host = parsed.hostname.toLowerCase();
  // Always block cloud metadata and link-local addresses
  if (host === '169.254.169.254' || host.startsWith('169.254.') || host === 'metadata.google.internal') {
    return { ok: false, reason: 'Link-local/metadata hostnames are blocked' };
  }

  const allowInternal = process.env.ALLOW_INTERNAL_WEBHOOKS
    ? process.env.ALLOW_INTERNAL_WEBHOOKS === 'true'
    : !isProduction();

  if (!allowInternal) {
    const isLocalOrPrivate =
      host === 'localhost' ||
      host === '0.0.0.0' ||
      host === '::1' ||
      host.startsWith('127.') ||
      host.startsWith('10.') ||
      host.startsWith('192.168.') ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
      !host.includes('.');
    if (isLocalOrPrivate) {
      return { ok: false, reason: 'Internal/private webhook targets are disallowed in production' };
    }
  }

  return { ok: true };
}
