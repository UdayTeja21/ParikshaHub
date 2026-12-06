import express from 'express';
import cors from 'cors';
import { randomUUID } from 'node:crypto';
import {
  correlationMiddleware,
  getCorsOptions,
  Logger,
  hmacSign,
  registerGracefulShutdown,
  requireSecret,
  securityHeadersMiddleware,
  verifyDepartmentWebhook,
} from '@parikshahub/shared';

const logger = new Logger('simulators');
const PORT = Number(process.env.PORT ?? 3010);
const GW_SECRET = requireSecret('GATEWAY_WEBHOOK_SECRET', 'pariksha-gw-hmac-secret-change-in-prod');
const DEPT_SECRET = requireSecret('DEPT_WEBHOOK_SECRET', 'pariksha-dept-hmac-secret-change-in-prod');

const app = express();
app.use(securityHeadersMiddleware);
app.use(cors(getCorsOptions()));
app.use(express.json({ limit: '10mb' }));
app.use(correlationMiddleware);

// Fault-injection switches controllable via API or Frontend
interface FaultConfig {
  payment: {
    timeoutCreateOrder: boolean;
    sendDuplicateCallback: boolean;
    statusQueryDisagreement: boolean;
  };
  sms: {
    rateLimitPerSec: number;
    silentDropRate: number; // e.g., 0.02 = 2%
    deterministicDropEveryN: number; // 0 = disabled, e.g., 50 = drop every 50th
  };
  whatsapp: {
    lateReceiptDelayMs: number;
  };
  departments: {
    downDepartments: string[];
  };
}

let faults: FaultConfig = {
  payment: {
    timeoutCreateOrder: false,
    sendDuplicateCallback: false,
    statusQueryDisagreement: false,
  },
  sms: {
    rateLimitPerSec: 100,
    silentDropRate: 0.02,
    deterministicDropEveryN: 0,
  },
  whatsapp: {
    lateReceiptDelayMs: 600,
  },
  departments: {
    downDepartments: [],
  },
};

// In-memory state for simulator inspection & verification
interface SimOrder {
  merchantOrderId: string;
  gatewayOrderId: string;
  candidateId: string;
  amountInr: number;
  status: 'CREATED' | 'SUCCESS' | 'FAILED';
  chargeCount: number;
  callbackUrl: string;
}

const orders = new Map<string, SimOrder>();
const refunds = new Map<string, { gatewayRefundId: string; amountInr: number; count: number }>();

const smsMessages = new Map<
  string,
  { vendorMsgId: string; candidateId: string; phone?: string; message: string; status: 'DELIVERED' | 'DROPPED'; sentAt: number }
>();
let smsSeq = 0;
let smsWindowSec = Math.floor(Date.now() / 1000);
let smsWindowCount = 0;

const waMessages = new Map<
  string,
  {
    vendorMsgId: string;
    candidateId: string;
    phone?: string;
    message: string;
    attachmentName?: string;
    status: 'SENT' | 'DELIVERED';
    sentAt: number;
  }
>();
const emailMessages = new Map<
  string,
  {
    vendorMsgId: string;
    candidateId: string;
    toEmail: string;
    subject: string;
    text: string;
    attachmentName?: string;
    attachmentBytes: number;
    status: 'DELIVERED';
    sentAt: number;
  }
>();
const deptWebhooks = new Map<string, Array<{ deliveryId: string; verified: boolean; payload: unknown; receivedAt: string }>>();

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', service: 'simulators' });
});

// --- Fault Control API ---
app.get('/sim/faults', (_req, res) => res.json(faults));

app.post('/sim/faults', (req, res) => {
  const body = req.body as Partial<FaultConfig>;
  if (body.payment) faults.payment = { ...faults.payment, ...body.payment };
  if (body.sms) faults.sms = { ...faults.sms, ...body.sms };
  if (body.whatsapp) faults.whatsapp = { ...faults.whatsapp, ...body.whatsapp };
  if (body.departments) faults.departments = { ...faults.departments, ...body.departments };
  res.json(faults);
});

app.post('/sim/reset', (_req, res) => {
  orders.clear();
  refunds.clear();
  smsMessages.clear();
  waMessages.clear();
  emailMessages.clear();
  deptWebhooks.clear();
  smsSeq = 0;
  faults = {
    payment: { timeoutCreateOrder: false, sendDuplicateCallback: false, statusQueryDisagreement: false },
    sms: { rateLimitPerSec: 100, silentDropRate: 0.02, deterministicDropEveryN: 0 },
    whatsapp: { lateReceiptDelayMs: 600 },
    departments: { downDepartments: [] },
  };
  res.json({ reset: true });
});

// --- 1. Payment Gateway Simulator ---
app.post('/sim/payment/orders', async (req, res) => {
  const { merchantOrderId, candidateId, amountInr, callbackUrl } = req.body as {
    merchantOrderId: string;
    candidateId: string;
    amountInr: number;
    callbackUrl: string;
  };
  const gatewayOrderId = `GW-${randomUUID().slice(0, 8)}`;
  orders.set(merchantOrderId, {
    merchantOrderId,
    gatewayOrderId,
    candidateId,
    amountInr,
    status: 'SUCCESS',
    chargeCount: 1,
    callbackUrl,
  });

  if (faults.payment.timeoutCreateOrder) {
    // Simulate gateway hanging beyond client 2.5s timeout
    await new Promise((r) => setTimeout(r, 3200));
  }
  res.json({ gatewayOrderId, merchantOrderId, status: 'CREATED' });
});

app.post('/sim/payment/orders/:merchantOrderId/trigger-callback', async (req, res) => {
  const ord = orders.get(req.params.merchantOrderId);
  if (!ord) {
    res.status(404).json({ error: 'Order not found in simulator' });
    return;
  }
  const cbStatus = (req.body?.status as 'SUCCESS' | 'FAILED') ?? 'SUCCESS';
  const sig = hmacSign(`${ord.merchantOrderId}:${cbStatus}`, GW_SECRET);

  const deliver = async () => {
    await fetch(ord.callbackUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        merchantOrderId: ord.merchantOrderId,
        gatewayOrderId: ord.gatewayOrderId,
        status: cbStatus,
        signature: sig,
      }),
    });
  };

  await deliver();
  if (faults.payment.sendDuplicateCallback) {
    await deliver();
  }
  res.json({ triggered: true, duplicateSent: faults.payment.sendDuplicateCallback });
});

app.get('/sim/payment/orders/:merchantOrderId/status', (req, res) => {
  const ord = orders.get(req.params.merchantOrderId);
  if (!ord) {
    res.status(404).json({ status: 'UNKNOWN', chargeCount: 0 });
    return;
  }
  const reportedStatus = faults.payment.statusQueryDisagreement ? 'FAILED' : ord.status;
  res.json({
    merchantOrderId: ord.merchantOrderId,
    gatewayOrderId: ord.gatewayOrderId,
    status: reportedStatus,
    chargeCount: ord.chargeCount,
  });
});

app.post('/sim/payment/refunds', (req, res) => {
  const { idempotencyKey, amountInr } = req.body as { idempotencyKey: string; amountInr: number };
  const existing = refunds.get(idempotencyKey);
  if (existing) {
    res.json({ gatewayRefundId: existing.gatewayRefundId, idempotentReuse: true, count: existing.count });
    return;
  }
  const gatewayRefundId = `GWREF-${randomUUID().slice(0, 8)}`;
  refunds.set(idempotencyKey, { gatewayRefundId, amountInr, count: 1 });
  res.json({ gatewayRefundId, idempotentReuse: false, count: 1 });
});

app.get('/sim/payment/stats', (_req, res) => {
  res.json({
    orders: [...orders.values()],
    refunds: [...refunds.entries()].map(([k, v]) => ({ idempotencyKey: k, ...v })),
  });
});

// --- 2. SMS Vendor Simulator ---
app.post('/sim/sms/send', (req, res) => {
  const nowSec = Math.floor(Date.now() / 1000);
  if (nowSec !== smsWindowSec) {
    smsWindowSec = nowSec;
    smsWindowCount = 0;
  }
  smsWindowCount += 1;
  if (smsWindowCount > faults.sms.rateLimitPerSec) {
    res.status(429).json({ error: 'Rate limit exceeded' });
    return;
  }

  const { vendorMsgId, candidateId, phone, message } = req.body as {
    vendorMsgId: string;
    candidateId: string;
    phone?: string;
    message: string;
  };
  smsSeq += 1;
  const shouldDrop =
    faults.sms.deterministicDropEveryN > 0
      ? smsSeq % faults.sms.deterministicDropEveryN === 0
      : Math.random() < faults.sms.silentDropRate;

  // Returns 202 Accepted even when silently dropped (matches brief!)
  smsMessages.set(vendorMsgId, {
    vendorMsgId,
    candidateId,
    phone,
    message,
    status: shouldDrop ? 'DROPPED' : 'DELIVERED',
    sentAt: Date.now(),
  });
  res.status(202).json({ accepted: true, vendorMsgId });
});

app.post('/sim/sms/statuses', (req, res) => {
  const ids = (req.body?.vendorMsgIds as string[]) ?? [];
  const statuses: Record<string, string> = {};
  for (const id of ids) {
    statuses[id] = smsMessages.get(id)?.status ?? 'UNKNOWN';
  }
  res.json({ statuses });
});

app.get('/sim/sms/stats', (_req, res) => {
  const all = [...smsMessages.values()];
  res.json({
    totalAccepted: all.length,
    delivered: all.filter((m) => m.status === 'DELIVERED').length,
    silentlyDropped: all.filter((m) => m.status === 'DROPPED').length,
    messages: all.slice(-50).reverse(),
  });
});

// --- 3. WhatsApp Vendor Simulator ---
app.post('/sim/whatsapp/send', (req, res) => {
  const { vendorMsgId, candidateId, phone, message, attachmentName, receiptCallbackUrl } = req.body as {
    vendorMsgId: string;
    candidateId: string;
    phone?: string;
    message: string;
    attachmentName?: string;
    receiptCallbackUrl?: string;
  };
  waMessages.set(vendorMsgId, {
    vendorMsgId,
    candidateId,
    phone,
    message,
    attachmentName,
    status: 'SENT',
    sentAt: Date.now(),
  });

  if (receiptCallbackUrl) {
    setTimeout(() => {
      const m = waMessages.get(vendorMsgId);
      if (m) m.status = 'DELIVERED';
      fetch(receiptCallbackUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ vendorMsgId, status: 'DELIVERED' }),
      }).catch(() => {});
    }, faults.whatsapp.lateReceiptDelayMs);
  }
  res.status(202).json({ accepted: true, vendorMsgId });
});

app.get('/sim/whatsapp/stats', (_req, res) => {
  const all = [...waMessages.values()];
  res.json({
    totalSent: all.length,
    delivered: all.filter((m) => m.status === 'DELIVERED').length,
    messages: all.slice(-50).reverse(),
  });
});

// --- 3b. Email Gateway Simulator ---
app.post('/sim/email/send', (req, res) => {
  const { vendorMsgId, candidateId, toEmail, subject, text, attachmentName, attachmentBytes } = req.body as {
    vendorMsgId: string;
    candidateId: string;
    toEmail: string;
    subject: string;
    text: string;
    attachmentName?: string;
    attachmentBytes?: number;
  };
  emailMessages.set(vendorMsgId, {
    vendorMsgId,
    candidateId,
    toEmail,
    subject,
    text,
    attachmentName,
    attachmentBytes: Number(attachmentBytes ?? 0),
    status: 'DELIVERED',
    sentAt: Date.now(),
  });
  res.status(202).json({ accepted: true, vendorMsgId });
});

app.get('/sim/email/stats', (_req, res) => {
  const all = [...emailMessages.values()];
  res.json({
    totalSent: all.length,
    delivered: all.length,
    messages: all.slice(-50).reverse(),
  });
});

// --- 4. Department Signed Webhook Receiver Simulator ---
app.post('/sim/departments/:deptId/webhook', (req, res) => {
  const { deptId } = req.params;
  if (faults.departments.downDepartments.includes(deptId)) {
    res.status(503).json({ error: `Department ${deptId} endpoint is simulated down` });
    return;
  }
  const sig = req.header('x-pariksha-signature') ?? '';
  const ts = req.header('x-pariksha-timestamp') ?? '';
  const deliveryId = req.header('x-pariksha-delivery-id') ?? '';
  const verified = verifyDepartmentWebhook(JSON.stringify(req.body), ts, deliveryId, sig, DEPT_SECRET);

  if (!verified) {
    res.status(401).json({ error: 'Invalid HMAC signature' });
    return;
  }

  const list = deptWebhooks.get(deptId) ?? [];
  list.push({ deliveryId, verified, payload: req.body, receivedAt: new Date().toISOString() });
  deptWebhooks.set(deptId, list);
  res.json({ received: true, deliveryId, verified });
});

app.get('/sim/departments/:deptId/received', (req, res) => {
  res.json({
    deptId: req.params.deptId,
    isDown: faults.departments.downDepartments.includes(req.params.deptId),
    deliveries: deptWebhooks.get(req.params.deptId) ?? [],
  });
});

const server = app.listen(PORT, () => {
  logger.info(`simulators listening on port ${PORT}`);
});

registerGracefulShutdown(logger, async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});
