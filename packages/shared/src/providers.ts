import { Logger } from './logger.js';

const logger = new Logger('providers');

export interface ProviderHttpOptions {
  timeoutMs?: number;
  apiKey?: string;
}

export async function postJsonWithTimeout<TResp = unknown>(
  url: string,
  body: unknown,
  opts: ProviderHttpOptions = {},
): Promise<{ status: number; data: TResp }> {
  const timeoutMs = opts.timeoutMs ?? Number(process.env.PROVIDER_TIMEOUT_MS ?? 4000);
  const headers: Record<string, string> = {
    'content-type': 'application/json',
  };
  if (opts.apiKey) {
    headers.authorization = `Bearer ${opts.apiKey}`;
  }
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let data: unknown = text;
  try {
    data = JSON.parse(text);
  } catch {
    // non-json response
  }
  if (!res.ok) {
    logger.warn('External provider returned non-OK status', { url, status: res.status });
  }
  return { status: res.status, data: data as TResp };
}

export function resolvePaymentProviderBase(): string {
  return process.env.PAYMENT_PROVIDER_URL || process.env.SIMULATOR_URL || 'http://simulators:3010';
}

export function resolveSmsProviderBase(): string {
  return process.env.SMS_PROVIDER_URL || process.env.SIMULATOR_URL || 'http://simulators:3010';
}

export function resolveWhatsAppProviderBase(): string {
  return process.env.WHATSAPP_PROVIDER_URL || process.env.SIMULATOR_URL || 'http://simulators:3010';
}

export type SmsProviderMode = 'simulator' | 'twilio' | 'webhook';

export function getSmsProviderMode(): SmsProviderMode {
  const mode = (process.env.SMS_PROVIDER_MODE ?? 'simulator').toLowerCase();
  if (mode === 'twilio' || mode === 'webhook') return mode;
  return 'simulator';
}

export interface SmsDispatchRequest {
  vendorMsgId: string;
  candidateId: string;
  phone?: string;
  message: string;
}

export interface SmsDispatchResult {
  accepted: boolean;
  rateLimited?: boolean;
  providerMode: SmsProviderMode;
  providerMsgId: string;
}

/**
 * Dispatches an SMS through the configured provider (`twilio`, `webhook`, or `simulator`).
 */
export async function dispatchSms(req: SmsDispatchRequest): Promise<SmsDispatchResult> {
  const mode = getSmsProviderMode();

  if (mode === 'twilio') {
    const sid = process.env.TWILIO_ACCOUNT_SID ?? '';
    const token = process.env.TWILIO_AUTH_TOKEN ?? '';
    const from = process.env.TWILIO_FROM_NUMBER ?? '';
    if (!sid || !token || !from || !req.phone) {
      throw new Error('Twilio SMS mode requires TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM_NUMBER, and recipient phone');
    }
    const body = new URLSearchParams({
      To: req.phone,
      From: from,
      Body: req.message,
    });
    const auth = Buffer.from(`${sid}:${token}`).toString('base64');
    const resp = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
      method: 'POST',
      headers: {
        authorization: `Basic ${auth}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
      signal: AbortSignal.timeout(4000),
    });
    if (resp.status === 429) {
      return { accepted: false, rateLimited: true, providerMode: 'twilio', providerMsgId: req.vendorMsgId };
    }
    if (!resp.ok) {
      throw new Error(`Twilio API error HTTP ${resp.status}`);
    }
    const data = (await resp.json()) as { sid?: string };
    return { accepted: true, providerMode: 'twilio', providerMsgId: data.sid ?? req.vendorMsgId };
  }

  if (mode === 'webhook') {
    const url = process.env.SMS_PROVIDER_URL;
    if (!url) {
      throw new Error('SMS_PROVIDER_URL is required when SMS_PROVIDER_MODE=webhook');
    }
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (process.env.SMS_PROVIDER_API_KEY) {
      headers.authorization = `Bearer ${process.env.SMS_PROVIDER_API_KEY}`;
    }
    const resp = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        vendorMsgId: req.vendorMsgId,
        candidateId: req.candidateId,
        phone: req.phone,
        message: req.message,
      }),
      signal: AbortSignal.timeout(4000),
    });
    if (resp.status === 429) {
      return { accepted: false, rateLimited: true, providerMode: 'webhook', providerMsgId: req.vendorMsgId };
    }
    if (!resp.ok) {
      throw new Error(`Webhook SMS gateway HTTP ${resp.status}`);
    }
    return { accepted: true, providerMode: 'webhook', providerMsgId: req.vendorMsgId };
  }

  // Default: local simulator SMS vendor (rate-limited + silent-drop fault injection)
  const simBase = resolveSmsProviderBase();
  const resp = await fetch(`${simBase}/sim/sms/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      vendorMsgId: req.vendorMsgId,
      candidateId: req.candidateId,
      phone: req.phone,
      message: req.message,
    }),
    signal: AbortSignal.timeout(3000),
  });
  if (resp.status === 429) {
    return { accepted: false, rateLimited: true, providerMode: 'simulator', providerMsgId: req.vendorMsgId };
  }
  return { accepted: resp.ok, providerMode: 'simulator', providerMsgId: req.vendorMsgId };
}
