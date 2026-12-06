import net from 'node:net';
import tls from 'node:tls';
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

export function resolveEmailProviderBase(): string {
  return process.env.EMAIL_PROVIDER_URL || process.env.SIMULATOR_URL || 'http://simulators:3010';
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

export type WhatsAppProviderMode = 'simulator' | 'twilio' | 'meta' | 'webhook';

export function getWhatsAppProviderMode(): WhatsAppProviderMode {
  const mode = (process.env.WHATSAPP_PROVIDER_MODE ?? 'simulator').toLowerCase();
  if (mode === 'twilio' || mode === 'meta' || mode === 'webhook') return mode;
  return 'simulator';
}

export interface WhatsAppDispatchRequest {
  vendorMsgId: string;
  candidateId: string;
  phone?: string;
  message: string;
  attachmentName?: string;
  receiptCallbackUrl?: string;
}

export interface WhatsAppDispatchResult {
  accepted: boolean;
  providerMode: WhatsAppProviderMode;
  providerMsgId: string;
}

function toWhatsAppE164(raw: string): string {
  const cleaned = raw.trim().replace(/[\s()-]/g, '');
  if (/^\d{10}$/.test(cleaned)) return `+91${cleaned}`;
  return cleaned.startsWith('+') ? cleaned : `+${cleaned}`;
}

/**
 * Dispatches a WhatsApp notification via Twilio WhatsApp, Meta Cloud API, custom webhook, or local simulator.
 */
export async function dispatchWhatsApp(req: WhatsAppDispatchRequest): Promise<WhatsAppDispatchResult> {
  const mode = getWhatsAppProviderMode();

  if (mode === 'twilio') {
    const sid = process.env.TWILIO_ACCOUNT_SID ?? '';
    const token = process.env.TWILIO_AUTH_TOKEN ?? '';
    const from = process.env.TWILIO_WHATSAPP_FROM ?? '';
    if (!sid || !token || !from || !req.phone) {
      throw new Error('Twilio WhatsApp requires TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_WHATSAPP_FROM, and recipient phone');
    }
    const toWa = `whatsapp:${toWhatsAppE164(req.phone)}`;
    const fromWa = from.startsWith('whatsapp:') ? from : `whatsapp:${from}`;
    const body = new URLSearchParams({
      To: toWa,
      From: fromWa,
      Body: req.attachmentName ? `${req.message}\nAttachment: ${req.attachmentName}` : req.message,
    });
    const auth = Buffer.from(`${sid}:${token}`).toString('base64');
    const resp = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
      method: 'POST',
      headers: {
        authorization: `Basic ${auth}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
      signal: AbortSignal.timeout(5000),
    });
    if (!resp.ok) {
      throw new Error(`Twilio WhatsApp API HTTP ${resp.status}`);
    }
    const data = (await resp.json()) as { sid?: string };
    return { accepted: true, providerMode: 'twilio', providerMsgId: data.sid ?? req.vendorMsgId };
  }

  if (mode === 'meta') {
    const phoneId = process.env.WHATSAPP_PHONE_NUMBER_ID ?? '';
    const token = process.env.WHATSAPP_ACCESS_TOKEN ?? '';
    if (!phoneId || !token || !req.phone) {
      throw new Error('Meta WhatsApp Cloud API requires WHATSAPP_PHONE_NUMBER_ID, WHATSAPP_ACCESS_TOKEN, and recipient phone');
    }
    const resp = await fetch(`https://graph.facebook.com/v20.0/${phoneId}/messages`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to: toWhatsAppE164(req.phone).replace(/^\+/, ''),
        type: 'text',
        text: { body: req.message },
      }),
      signal: AbortSignal.timeout(5000),
    });
    if (!resp.ok) {
      throw new Error(`Meta WhatsApp API HTTP ${resp.status}`);
    }
    const data = (await resp.json()) as { messages?: Array<{ id?: string }> };
    return {
      accepted: true,
      providerMode: 'meta',
      providerMsgId: data.messages?.[0]?.id ?? req.vendorMsgId,
    };
  }

  if (mode === 'webhook') {
    const url = process.env.WHATSAPP_PROVIDER_URL;
    if (!url) {
      throw new Error('WHATSAPP_PROVIDER_URL is required when WHATSAPP_PROVIDER_MODE=webhook');
    }
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (process.env.WHATSAPP_PROVIDER_API_KEY) {
      headers.authorization = `Bearer ${process.env.WHATSAPP_PROVIDER_API_KEY}`;
    }
    const resp = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(req),
      signal: AbortSignal.timeout(5000),
    });
    if (!resp.ok) {
      throw new Error(`Webhook WhatsApp gateway HTTP ${resp.status}`);
    }
    return { accepted: true, providerMode: 'webhook', providerMsgId: req.vendorMsgId };
  }

  const simBase = resolveWhatsAppProviderBase();
  const resp = await fetch(`${simBase}/sim/whatsapp/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(req),
    signal: AbortSignal.timeout(3000),
  });
  return { accepted: resp.ok, providerMode: 'simulator', providerMsgId: req.vendorMsgId };
}

export type EmailProviderMode = 'simulator' | 'smtp' | 'resend' | 'webhook';

export function getEmailProviderMode(): EmailProviderMode {
  const mode = (process.env.EMAIL_PROVIDER_MODE ?? 'simulator').toLowerCase();
  if (mode === 'smtp' || mode === 'resend' || mode === 'webhook') return mode;
  return 'simulator';
}

export interface EmailAttachment {
  filename: string;
  contentType: string;
  contentBase64: string;
}

export interface EmailDispatchRequest {
  vendorMsgId: string;
  candidateId: string;
  toEmail: string;
  subject: string;
  text: string;
  html?: string;
  attachment?: EmailAttachment;
}

export interface EmailDispatchResult {
  accepted: boolean;
  providerMode: EmailProviderMode;
  providerMsgId: string;
}

function buildMimeMessage(fromEmail: string, req: EmailDispatchRequest): string {
  const boundary = `----=_ParikshaHub_${Date.now().toString(16)}`;
  const htmlBody = req.html ?? `<p>${req.text.replace(/\n/g, '<br/>')}</p>`;
  const lines = [
    `From: ParikshaHub Portal <${fromEmail}>`,
    `To: <${req.toEmail}>`,
    `Subject: ${req.subject}`,
    'MIME-Version: 1.0',
  ];

  if (req.attachment) {
    lines.push(`Content-Type: multipart/mixed; boundary="${boundary}"`, '');
    lines.push(`--${boundary}`, 'Content-Type: text/html; charset="UTF-8"', 'Content-Transfer-Encoding: 7bit', '', htmlBody, '');
    lines.push(
      `--${boundary}`,
      `Content-Type: ${req.attachment.contentType}; name="${req.attachment.filename}"`,
      `Content-Disposition: attachment; filename="${req.attachment.filename}"`,
      'Content-Transfer-Encoding: base64',
      '',
    );
    const wrapped = req.attachment.contentBase64.match(/.{1,76}/g) ?? [];
    lines.push(...wrapped, `--${boundary}--`, '');
  } else {
    lines.push('Content-Type: text/html; charset="UTF-8"', '', htmlBody, '');
  }
  return lines.join('\r\n');
}

async function sendViaSmtp(req: EmailDispatchRequest): Promise<void> {
  const host = process.env.SMTP_HOST ?? '';
  const port = Number(process.env.SMTP_PORT ?? 587);
  const user = process.env.SMTP_USER ?? '';
  const pass = process.env.SMTP_PASS ?? '';
  const from = process.env.EMAIL_FROM || user || 'noreply@parikshahub.gov.in';
  if (!host) throw new Error('SMTP_HOST is required when EMAIL_PROVIDER_MODE=smtp');

  const rawMime = buildMimeMessage(from, req).replace(/\r\n\./g, '\r\n..');
  const secureDirect = port === 465 || process.env.SMTP_SECURE === 'true';

  await new Promise<void>((resolve, reject) => {
    let sock: net.Socket | tls.TLSSocket = secureDirect
      ? tls.connect({ host, port, servername: host })
      : net.connect({ host, port });
    sock.setTimeout(8000);

    let buffer = '';
    const waiters: Array<(resp: string) => void> = [];

    const attachDataHandler = (s: net.Socket | tls.TLSSocket) => {
      s.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        while (true) {
          const lines = buffer.split('\r\n');
          const lastCompleteIdx = lines.findIndex((l) => /^\d{3} /.test(l));
          if (lastCompleteIdx === -1) break;
          const resp = lines.slice(0, lastCompleteIdx + 1).join('\r\n');
          buffer = lines.slice(lastCompleteIdx + 1).join('\r\n');
          const w = waiters.shift();
          if (w) w(resp);
        }
      });
      s.on('error', reject);
      s.on('timeout', () => reject(new Error('SMTP connection timeout')));
    };

    const readReply = (): Promise<string> =>
      new Promise((res) => {
        waiters.push(res);
      });

    const sendCmd = async (cmd: string, expectedPrefix: string): Promise<string> => {
      sock.write(`${cmd}\r\n`);
      const reply = await readReply();
      if (!reply.startsWith(expectedPrefix)) {
        throw new Error(`SMTP error on "${cmd.split(' ')[0]}": ${reply}`);
      }
      return reply;
    };

    attachDataHandler(sock);
    (async () => {
      const greeting = await readReply();
      if (!greeting.startsWith('220')) throw new Error(`SMTP greeting failed: ${greeting}`);
      const ehlo = await sendCmd('EHLO parikshahub.local', '250');

      if (!secureDirect && ehlo.includes('STARTTLS')) {
        await sendCmd('STARTTLS', '220');
        sock = tls.connect({ socket: sock, servername: host });
        attachDataHandler(sock);
        await sendCmd('EHLO parikshahub.local', '250');
      }

      if (user && pass) {
        await sendCmd('AUTH LOGIN', '334');
        await sendCmd(Buffer.from(user).toString('base64'), '334');
        await sendCmd(Buffer.from(pass).toString('base64'), '235');
      }

      await sendCmd(`MAIL FROM:<${from}>`, '250');
      await sendCmd(`RCPT TO:<${req.toEmail}>`, '250');
      await sendCmd('DATA', '354');
      sock.write(`${rawMime}\r\n.\r\n`);
      const dataResp = await readReply();
      if (!dataResp.startsWith('250')) throw new Error(`SMTP DATA rejected: ${dataResp}`);
      await sendCmd('QUIT', '221').catch(() => {});
      sock.end();
      resolve();
    })().catch((err) => {
      sock.destroy();
      reject(err);
    });
  });
}

/**
 * Dispatches an email (with optional PDF attachment) via SMTP, Resend, webhook, or local simulator.
 */
export async function dispatchEmail(req: EmailDispatchRequest): Promise<EmailDispatchResult> {
  const mode = getEmailProviderMode();

  if (mode === 'smtp') {
    await sendViaSmtp(req);
    return { accepted: true, providerMode: 'smtp', providerMsgId: req.vendorMsgId };
  }

  if (mode === 'resend') {
    const apiKey = process.env.RESEND_API_KEY ?? '';
    const from = process.env.EMAIL_FROM ?? 'ParikshaHub <onboarding@resend.dev>';
    if (!apiKey) throw new Error('RESEND_API_KEY is required when EMAIL_PROVIDER_MODE=resend');
    const resp = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        from,
        to: [req.toEmail],
        subject: req.subject,
        text: req.text,
        html: req.html ?? `<p>${req.text.replace(/\n/g, '<br/>')}</p>`,
        attachments: req.attachment
          ? [{ filename: req.attachment.filename, content: req.attachment.contentBase64 }]
          : undefined,
      }),
      signal: AbortSignal.timeout(6000),
    });
    if (!resp.ok) throw new Error(`Resend API HTTP ${resp.status}: ${await resp.text()}`);
    const data = (await resp.json()) as { id?: string };
    return { accepted: true, providerMode: 'resend', providerMsgId: data.id ?? req.vendorMsgId };
  }

  if (mode === 'webhook') {
    const url = process.env.EMAIL_PROVIDER_URL;
    if (!url) throw new Error('EMAIL_PROVIDER_URL is required when EMAIL_PROVIDER_MODE=webhook');
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (process.env.EMAIL_PROVIDER_API_KEY) {
      headers.authorization = `Bearer ${process.env.EMAIL_PROVIDER_API_KEY}`;
    }
    const resp = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(req),
      signal: AbortSignal.timeout(5000),
    });
    if (!resp.ok) throw new Error(`Webhook Email gateway HTTP ${resp.status}`);
    return { accepted: true, providerMode: 'webhook', providerMsgId: req.vendorMsgId };
  }

  // Default: stateful simulator email outbox (captures full subject, body, and PDF attachment metadata)
  const simBase = resolveEmailProviderBase();
  const resp = await fetch(`${simBase}/sim/email/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      vendorMsgId: req.vendorMsgId,
      candidateId: req.candidateId,
      toEmail: req.toEmail,
      subject: req.subject,
      text: req.text,
      html: req.html,
      attachmentName: req.attachment?.filename,
      attachmentBytes: req.attachment ? Buffer.from(req.attachment.contentBase64, 'base64').length : 0,
    }),
    signal: AbortSignal.timeout(4000),
  });
  return { accepted: resp.ok, providerMode: 'simulator', providerMsgId: req.vendorMsgId };
}
