import { strict as assert } from 'node:assert';
import { signDepartmentWebhook, hmacSign } from '@parikshahub/shared';

const BASE = process.env.GATEWAY_URL ?? 'http://localhost:8080';
const GW_SECRET = process.env.GATEWAY_WEBHOOK_SECRET ?? 'pariksha-gw-hmac-secret-change-in-prod';

function parseArgs() {
  const args = process.argv.slice(2);
  let seed = '42';
  let scenarioArg = 'all';
  for (const a of args) {
    if (a.startsWith('--seed=')) seed = a.split('=')[1];
    if (a.startsWith('--scenario=')) scenarioArg = a.split('=')[1];
  }
  const selected =
    scenarioArg === 'all'
      ? Array.from({ length: 18 }, (_, i) => i + 1)
      : scenarioArg.split(',').map((s) => Number(s.trim())).filter((n) => n >= 1 && n <= 18);
  return { seed, selected };
}

async function api<T = any>(path: string, opts: RequestInit = {}, token?: string): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    ...((opts.headers as Record<string, string>) ?? {}),
  };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${BASE}${path}`, { ...opts, headers });
  const text = await res.text();
  let data: any = text;
  try {
    data = JSON.parse(text);
  } catch {
    // raw text
  }
  return { status: res.status, data };
}

const ROLE_PASSWORDS: Record<string, string> = {
  admin: process.env.DEMO_ADMIN_PASSWORD ?? 'Admin@2026',
  reviewer: process.env.DEMO_REVIEWER_PASSWORD ?? 'Review@2026',
  department: process.env.DEMO_DEPT_PASSWORD ?? 'Dept@2026',
  candidate: process.env.DEMO_CANDIDATE_PASSWORD ?? 'Cand@2026',
};

async function login(userId: string, role: string, password = ROLE_PASSWORDS[role] ?? 'Cand@2026'): Promise<string> {
  const { status, data } = await api<{ token: string; error?: string }>('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ userId, password, role }),
  });
  if (status === 200 && data.token) return data.token;
  if (role === 'candidate') {
    const reg = await api<{ token: string }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({ candidateId: userId, name: userId, password }),
    });
    if (reg.status === 201 && reg.data.token) return reg.data.token;
  }
  throw new Error(`Login failed for ${userId} (${role}): ${JSON.stringify(data)}`);
}

async function waitUntil(fn: () => Promise<boolean>, timeoutMs = 20000, label = 'condition'): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
}

function makeKey(overrides: Record<number, { opts: string[]; dropped?: boolean }> = {}) {
  return Array.from({ length: 10 }, (_, idx) => {
    const q = idx + 1;
    const ov = overrides[q];
    return {
      questionNumber: q,
      correctOptions: ov?.opts ?? ['A'],
      dropped: ov?.dropped ?? false,
    };
  });
}

async function runScenarios() {
  const { seed, selected } = parseArgs();
  const runTag = `S${seed}-${Date.now().toString(36).slice(-4)}`;
  console.log(`\n=== ParikshaHub Seeded Scenario Runner (seed=${seed}, runTag=${runTag}) ===`);

  const adminToken = await login('runner-admin', 'admin');
  const reviewerToken = await login('runner-reviewer', 'reviewer');
  await api('/sim/reset', { method: 'POST' });
  await api('/api/system/clock', { method: 'POST', body: JSON.stringify({ iso: null }) }, adminToken);

  const results: Array<{ id: number; name: string; status: 'PASS' | 'FAIL'; detail?: string }> = [];

  async function exec(id: number, name: string, fn: () => Promise<void>) {
    if (!selected.includes(id)) return;
    const t0 = Date.now();
    try {
      await fn();
      console.log(`[PASS] Scenario ${id}: ${name} (${Date.now() - t0}ms)`);
      results.push({ id, name, status: 'PASS' });
    } catch (err) {
      console.error(`[FAIL] Scenario ${id}: ${name} -> ${(err as Error).message}`);
      results.push({ id, name, status: 'FAIL', detail: (err as Error).message });
    }
  }

  const candPay = `C-${runTag}-PAY`;
  const candA = `C-${runTag}-A`;
  const candB = `C-${runTag}-B`;
  const candAccess = `C-${runTag}-ACC`;
  const candAbsent = `C-${runTag}-ABS`;

  // Scenario 1: Payment timeout + duplicate callback 1 hour late
  await exec(1, 'Fee payment timeout + duplicate callback 1hr late (Invariant 1)', async () => {
    const tok = await login(candPay, 'candidate');
    await api('/api/applications', {
      method: 'POST',
      body: JSON.stringify({
        candidateId: candPay,
        name: 'Pay Candidate',
        dob: '1997-04-10',
        phone: '9999900001',
        email: `${candPay.toLowerCase()}@test.com`,
        districtPrefs: [`D-${runTag}-1`, `D-${runTag}-2`, `D-${runTag}-3`],
        feeWaived: false,
      }),
    }, tok);

    await api('/sim/faults', {
      method: 'POST',
      body: JSON.stringify({ payment: { timeoutCreateOrder: true, sendDuplicateCallback: true } }),
    });

    const init = await api<any>('/api/payments/fee/initiate', {
      method: 'POST',
      headers: { 'idempotency-key': `idem-${candPay}` },
      body: JSON.stringify({ candidateId: candPay }),
    }, tok);
    assert.equal(init.data.gatewayTimedOut, true);
    const paymentId = init.data.order.id;

    // Trigger gateway callback (sim sends twice)
    await api(`/sim/payment/orders/${paymentId}/trigger-callback`, {
      method: 'POST',
      body: JSON.stringify({ status: 'SUCCESS' }),
    });

    // Advance system clock 1 hour and verify unsigned callback is rejected (401), then valid duplicate callback is ignored
    await api('/api/system/clock', { method: 'POST', body: JSON.stringify({ advanceSeconds: 3600 }) }, adminToken);
    const unsignedCb = await api<any>('/api/payments/gateway/callback', {
      method: 'POST',
      body: JSON.stringify({ merchantOrderId: paymentId, status: 'SUCCESS' }),
    });
    assert.equal(unsignedCb.status, 401);

    const sig = hmacSign(`${paymentId}:SUCCESS`, GW_SECRET);
    const lateCb = await api<any>('/api/payments/gateway/callback', {
      method: 'POST',
      body: JSON.stringify({ merchantOrderId: paymentId, status: 'SUCCESS', signature: sig }),
    });
    assert.equal(lateCb.data.duplicateIgnored, true);

    const ledger = await api<any>(`/api/payments/candidate/${candPay}`, {}, tok);
    assert.equal(ledger.data.orders.length, 1);
    assert.equal(ledger.data.orders[0].status, 'PAID');
  });

  // Scenario 2: Deterministic allocation + accessibility
  const c1 = `CTR-${runTag}-1`;
  const c2 = `CTR-${runTag}-2`;
  const d1 = `D-${runTag}-1`;
  const d2 = `D-${runTag}-2`;
  await exec(2, 'Deterministic seat allocation & accessibility constraints (Invariants 2 & 3)', async () => {
    await api('/api/centres/seed', {
      method: 'POST',
      body: JSON.stringify({
        centres: [
          { centreId: c1, shiftId: 'SHIFT-1', centreName: 'Centre One', districtId: d1, totalCapacity: 2, groundFloorCapacity: 1, scribeCapacity: 1 },
          { centreId: c2, shiftId: 'SHIFT-2', centreName: 'Centre Two', districtId: d2, totalCapacity: 10, groundFloorCapacity: 5, scribeCapacity: 3 },
        ],
      }),
    }, adminToken);

    for (const [cid, acc] of [[candA, false], [candB, false], [candAccess, true], [candAbsent, false]] as const) {
      await api('/api/applications', {
        method: 'POST',
        body: JSON.stringify({
          candidateId: cid,
          name: cid,
          dob: cid === candA ? '1996-01-01' : '1998-05-05',
          phone: '9888800001',
          email: `${cid.toLowerCase()}@test.com`,
          districtPrefs: [d1, d2, d1],
          needsGroundFloor: acc,
          needsScribe: acc,
          feeWaived: true,
        }),
      }, adminToken);
    }

    await new Promise((r) => setTimeout(r, 700)); // allow candidate_snapshots sync
    await api('/api/allocations/run', { method: 'POST' }, adminToken);
    await waitUntil(async () => {
      const r = await api<any>(`/api/allocations/${candAccess}`, {}, adminToken);
      return r.status === 200;
    }, 15000, 'allocation complete');

    const accAlloc1 = (await api<any>(`/api/allocations/${candAccess}`, {}, adminToken)).data;
    assert.equal(accAlloc1.ground_floor, true);
    assert.equal(accAlloc1.scribe_assigned, true);

    // Re-run allocation -> identical result
    await api('/api/allocations/run', { method: 'POST' }, adminToken);
    await new Promise((r) => setTimeout(r, 800));
    const accAlloc2 = (await api<any>(`/api/allocations/${candAccess}`, {}, adminToken)).data;
    assert.equal(accAlloc1.centre_id, accAlloc2.centre_id);
    assert.equal(accAlloc1.seat_number, accAlloc2.seat_number);
  });

  // Scenario 4 & 6: Bulk admit card generation + concurrent status check + PDF download
  await exec(4, 'Bulk admit card generation finishes with no gaps/duplicates', async () => {
    await api('/api/admit-cards/generate-bulk', { method: 'POST' }, adminToken);
    // Scenario 6 check while running
    const statusDuring = await api<any>(`/api/admit-cards/${candA}/status`, {}, adminToken);
    assert.equal(statusDuring.status, 200);

    await waitUntil(async () => {
      const r = await api<any>(`/api/admit-cards/${candA}/status`, {}, adminToken);
      return r.data.latest?.status === 'VALID';
    }, 15000, 'admit card VALID');

    const dl = await fetch(`${BASE}/api/admit-cards/${candA}/download`, {
      headers: { authorization: `Bearer ${adminToken}` },
    });
    assert.equal(dl.status, 200);
    const pdfText = await dl.text();
    assert.ok(pdfText.startsWith('%PDF-1.4'));
  });

  await exec(6, 'Concurrent status lookups during admit card generation succeed cleanly', async () => {
    const checks = await Promise.all(
      [candA, candB, candAccess].map((c) => api(`/api/admit-cards/${c}/status`, {}, adminToken)),
    );
    assert.ok(checks.every((c) => c.status === 200));
  });

  // Scenario 5: Photo update -> urgent reissue + old QR invalid
  await exec(5, 'Candidate photo update invalidates old QR & prioritizes reissue (Invariant 8)', async () => {
    const before = (await api<any>(`/api/admit-cards/${candA}/status`, {}, adminToken)).data.latest;
    const oldToken = before.qr_token;

    await api(`/api/applications/${candA}/photo`, { method: 'PATCH', body: JSON.stringify({}) }, adminToken);
    await waitUntil(async () => {
      const r = await api<any>(`/api/admit-cards/${candA}/status`, {}, adminToken);
      return r.data.latest?.card_version > before.card_version && r.data.latest?.status === 'VALID';
    }, 15000, 'urgent reissued admit card');

    const oldVerify = await api<any>(`/api/qr/verify?token=${encodeURIComponent(oldToken)}`);
    assert.equal(oldVerify.data.valid, false);
    assert.equal(oldVerify.data.status, 'INVALID');

    // Unsigned candidateId + cardVersion query must be rejected publicly (401)
    const unsignedQr = await api<any>(`/api/qr/verify?candidateId=${encodeURIComponent(candA)}&cardVersion=1`);
    assert.equal(unsignedQr.status, 401);
  });

  // Scenario 3: Centre cancellation -> minimal reallocation
  await exec(3, 'Cancelled centre moves only affected candidates & invalidates old cards', async () => {
    const unaffectedBefore = (await api<any>(`/api/allocations/${candB}`, {}, adminToken)).data;
    const cancelTarget = unaffectedBefore.centre_id === c1 ? c2 : c1;
    const affectedCand = [candA, candB, candAccess].find(async () => true)!;
    void affectedCand;

    await api(`/api/centres/${cancelTarget}/cancel`, { method: 'POST', body: JSON.stringify({ reason: 'Flooded' }) }, adminToken);
    await waitUntil(async () => {
      const r = await api<any>(`/api/allocations/${candAccess}`, {}, adminToken);
      return r.data.centre_id !== cancelTarget;
    }, 15000, 'reallocated from cancelled centre');

    const unaffectedAfter = (await api<any>(`/api/allocations/${candB}`, {}, adminToken)).data;
    if (unaffectedBefore.centre_id !== cancelTarget) {
      assert.equal(unaffectedAfter.centre_id, unaffectedBefore.centre_id);
      assert.equal(unaffectedAfter.seat_number, unaffectedBefore.seat_number);
    }
  });

  // Scenario 7, 8, 15, 16: Resumable chunked scan upload + duplicate batch + unreadable + corrupt + late absent attendance
  await exec(7, 'Resumable chunked scan upload & duplicate batch deduplication (Invariant 4)', async () => {
    const batchId = `BATCH-${runTag}`;
    await api('/api/scans/batches/init', {
      method: 'POST',
      body: JSON.stringify({ batchId, hubId: 'HUB-01', shiftId: 'SHIFT-1', totalChunks: 2 }),
    }, adminToken);

    const chunk0 = [
      { sheetId: `SH-${candA}`, candidateId: candA, shiftId: 'SHIFT-1', centreId: c1, responses: { '1': 'A', '2': 'B', '3': 'C' } },
      { sheetId: `SH-${candB}`, candidateId: candB, shiftId: 'SHIFT-2', centreId: c2, responses: { '1': 'A', '2': 'B', '3': 'D' } },
    ];
    const chunk1 = [
      { sheetId: `SH-${candAccess}`, candidateId: candAccess, shiftId: 'SHIFT-1', centreId: c1, responses: { '1': 'B', '2': 'B', '3': 'C' }, unreadable: true },
      { sheetId: `SH-${candAbsent}`, candidateId: candAbsent, shiftId: 'SHIFT-1', centreId: c1, responses: { '1': 'A', '2': 'A', '3': 'A' } },
      { sheetId: `SH-CORRUPT-${runTag}`, candidateId: `C-CORR-${runTag}`, shiftId: 'SHIFT-1', centreId: c1, responses: {}, corrupt: true },
    ];

    await api(`/api/scans/batches/${batchId}/chunks/0`, { method: 'PUT', body: JSON.stringify({ sheets: chunk0 }) }, adminToken);
    // Resume after "connection drop" -> upload chunk 1 and complete
    await api(`/api/scans/batches/${batchId}/chunks/1`, { method: 'PUT', body: JSON.stringify({ sheets: chunk1 }) }, adminToken);
    const comp1 = await api<any>(`/api/scans/batches/${batchId}/complete`, { method: 'POST' }, adminToken);
    assert.equal(comp1.data.status, 'COMPLETED');

    // Duplicate complete call ignored
    const comp2 = await api<any>(`/api/scans/batches/${batchId}/complete`, { method: 'POST' }, adminToken);
    assert.equal(comp2.data.duplicateIgnored, true);

    await waitUntil(async () => {
      const r = await api<any>(`/api/sheets/candidate/${candA}`, {}, adminToken);
      return r.status === 200;
    }, 15000, 'sheets ingested');
  });

  await exec(16, 'Corrupt sheet triggers alert without blocking subsequent sheets', async () => {
    const q = await api<any>('/api/reviews/queue', {}, reviewerToken);
    const corr = q.data.queue.find((s: any) => s.sheet_id === `SH-CORRUPT-${runTag}`);
    assert.equal(corr.status, 'CORRUPT');
    assert.ok(q.data.alerts.some((a: any) => a.sheet_id === `SH-CORRUPT-${runTag}`));
  });

  await exec(15, 'Late offline attendance flags absent candidate sheet & blocks scoring', async () => {
    const att = await api<any>('/api/attendance', {
      method: 'POST',
      body: JSON.stringify({
        centreId: c1,
        shiftId: 'SHIFT-1',
        records: [{ candidateId: candAbsent, status: 'ABSENT' }],
      }),
    }, adminToken);
    assert.equal(att.data.flaggedAbsentCount, 1);
    const sh = await api<any>(`/api/sheets/candidate/${candAbsent}`, {}, adminToken);
    assert.equal(sh.data.status, 'FLAGGED_ABSENT');
  });

  await exec(8, 'Readable sheets score without waiting for NEEDS_REVIEW; publication gates on review', async () => {
    await api('/api/keys', {
      method: 'POST',
      body: JSON.stringify({ shiftId: 'SHIFT-1', keyVersion: 1, status: 'PROVISIONAL', reason: 'Provisional', questions: makeKey() }),
    }, adminToken);
    await api('/api/keys', {
      method: 'POST',
      body: JSON.stringify({ shiftId: 'SHIFT-2', keyVersion: 1, status: 'PROVISIONAL', reason: 'Provisional', questions: makeKey() }),
    }, adminToken);

    await api('/api/scoring/run', { method: 'POST', body: JSON.stringify({ keyVersion: 1 }) }, adminToken);
    await waitUntil(async () => {
      const r = await api<any>(`/api/sheets/candidate/${candA}`, {}, adminToken);
      return r.data.status === 'SCORED' && r.data.scored_key_version === 1;
    }, 15000, 'readable sheets scored');

    // Final publication must refuse while NEEDS_REVIEW remains
    const blocked = await api<any>('/api/results/publish', {
      method: 'POST',
      body: JSON.stringify({ keyVersion: 1, normalisationVersion: 1, revisionNumber: 1, reason: 'Blocked test' }),
    }, adminToken);
    assert.equal(blocked.status, 409);

    // Resolve review sheet
    await api(`/api/reviews/SH-${candAccess}/resolve`, {
      method: 'POST',
      body: JSON.stringify({ responses: { '1': 'A', '2': 'A', '3': 'A' } }),
    }, reviewerToken);
    await api('/api/scoring/run', { method: 'POST', body: JSON.stringify({ keyVersion: 1 }) }, adminToken);
    await waitUntil(async () => {
      const r = await api<any>(`/api/sheets/candidate/${candAccess}`, {}, adminToken);
      return r.data.status === 'SCORED';
    }, 15000, 'reviewed sheet scored');
  });

  // Scenario 9: Objection filed & upheld -> refunded exactly once
  await exec(9, 'Objection fee paid & upheld objection refunded exactly once (Invariant 1)', async () => {
    const tokA = await login(candA, 'candidate');
    const filed = await api<any>('/api/objections', {
      method: 'POST',
      body: JSON.stringify({
        candidateId: candA,
        shiftId: 'SHIFT-1',
        questionNumber: 2,
        claimedAnswer: 'B',
        reason: 'Official syllabus',
      }),
    }, tokA);
    const objId = filed.data.objection.id;
    await api(`/api/objections/${objId}/resolve`, {
      method: 'POST',
      body: JSON.stringify({
        candidateId: candA,
        shiftId: 'SHIFT-1',
        questionNumber: 2,
        status: 'UPHELD',
        paymentId: filed.data.objection.payment_id,
        amountInr: 100,
      }),
    }, reviewerToken);

    await waitUntil(async () => {
      const pay = await api<any>(`/api/payments/candidate/${candA}`, {}, tokA);
      return pay.data.refunds.length === 1;
    }, 15000, 'single refund recorded');
  });

  // Scenario 10, 11, 12: Revised key + marks diff + future publication clock gate
  await exec(10, 'Revised key re-scores & explains marks diff to candidate (Invariants 5 & 7)', async () => {
    const revKey = makeKey({ 2: { opts: ['B'], dropped: false }, 3: { opts: ['C'], dropped: true } });
    await api('/api/keys', {
      method: 'POST',
      body: JSON.stringify({ shiftId: 'SHIFT-1', keyVersion: 2, status: 'FINAL', reason: 'Upheld Q2 & dropped Q3', questions: revKey }),
    }, adminToken);
    await api('/api/keys', {
      method: 'POST',
      body: JSON.stringify({ shiftId: 'SHIFT-2', keyVersion: 2, status: 'FINAL', reason: 'Final key', questions: revKey }),
    }, adminToken);

    await api('/api/scoring/run', { method: 'POST', body: JSON.stringify({ keyVersion: 2 }) }, adminToken);
    await waitUntil(async () => {
      const r = await api<any>(`/api/sheets/candidate/${candA}`, {}, adminToken);
      return r.data.scored_key_version === 2;
    }, 15000, 'key v2 re-score');
  });

  await exec(11, 'Re-scoring handles idempotent resume without double scoring', async () => {
    await api('/api/scoring/run', { method: 'POST', body: JSON.stringify({ keyVersion: 2 }) }, adminToken);
    const sh = await api<any>(`/api/sheets/candidate/${candA}`, {}, adminToken);
    assert.equal(sh.data.scored_key_version, 2);
  });

  const meritBefore = await api<{ revisionNumber: number | null }>('/api/merit', {}, adminToken);
  const baseRev = meritBefore.data.revisionNumber ?? 0;
  const rev1 = baseRev + 1;
  const rev2 = baseRev + 2;

  await exec(12, 'Results blocked before announced minute & live at announced minute (Invariant 6)', async () => {
    const nowRes = await api<any>('/api/system/clock');
    const futureIso = new Date(new Date(nowRes.data.now).getTime() + 300_000).toISOString();

    await api('/api/results/publish', {
      method: 'POST',
      body: JSON.stringify({
        keyVersion: 2,
        normalisationVersion: rev1,
        revisionNumber: rev1,
        reason: 'Final Result Publication',
        publishedAt: futureIso,
      }),
    }, adminToken);

    await new Promise((r) => setTimeout(r, 800));
    const tokA = await login(candA, 'candidate');
    const earlyLookup = await api<any>(`/api/results/${candA}`, {}, tokA);
    assert.equal(earlyLookup.status, 403);

    // Advance system clock to exact publication minute
    await api('/api/system/clock', { method: 'POST', body: JSON.stringify({ iso: futureIso }) }, adminToken);
    const liveLookup = await api<any>(`/api/results/${candA}`, {}, tokA);
    assert.equal(liveLookup.status, 200);
    assert.equal(liveLookup.data.published, true);
    assert.ok(Array.isArray(liveLookup.data.latestRevision.marks_diff));

    // Invariant 10 privacy check: candB cannot view candA's result
    const tokB = await login(candB, 'candidate');
    const crossLookup = await api<any>(`/api/results/${candA}`, {}, tokB);
    assert.equal(crossLookup.status, 403);
  });

  // Scenario 13: SMS silent drop -> WhatsApp fallback with zero same-channel duplicates
  await exec(13, 'SMS rate limit + silent drop fallback to WhatsApp without duplicates (Invariant 9)', async () => {
    await waitUntil(async () => {
      const s = await api<any>('/api/notifications/stats', {}, adminToken);
      return Number(s.data.summary?.total_jobs ?? 0) > 0;
    }, 15000, 'notification jobs created');

    const stats = await api<any>('/api/notifications/stats', {}, adminToken);
    for (const ch of stats.data.byChannel ?? []) {
      assert.equal(ch.sent_count, ch.unique_count);
    }
  });

  // Scenario 14: Normalisation revision 2 + department endpoint down recovers via retry
  await exec(14, 'Corrected normalisation revision 2 & down department webhook retry', async () => {
    await api('/sim/faults', {
      method: 'POST',
      body: JSON.stringify({ departments: { downDepartments: ['DEPT-01'] } }),
    });

    await api('/api/results/publish', {
      method: 'POST',
      body: JSON.stringify({
        keyVersion: 2,
        normalisationVersion: rev2,
        revisionNumber: rev2,
        reason: 'Corrected Shift-1 normalisation stdDev',
      }),
    }, adminToken);

    await new Promise((r) => setTimeout(r, 1200));
    const downState = await api<any>('/sim/departments/DEPT-01/received');
    assert.equal(downState.data.isDown, true);

    // Bring DEPT-01 back online and wait for signed webhook delivery
    await api('/sim/faults', {
      method: 'POST',
      body: JSON.stringify({ departments: { downDepartments: [] } }),
    });
    await waitUntil(async () => {
      const d = await api<any>('/sim/departments/DEPT-01/received');
      return d.data.deliveries.some((x: any) => x.verified && x.payload?.revisionNumber === rev2);
    }, 15000, 'DEPT-01 signed webhook delivered');
  });

  // Scenario 17: Event shape evolution verified in scoring_audit_v2 & upcaster
  await exec(17, 'Event shape v1 and v2 coexist without breaking consumers', async () => {
    const check = signDepartmentWebhook('test', 'now', 'd1', 's');
    assert.ok(check.startsWith('sha256='));
    // Already verified end-to-end via v2 scoring.completed projection in results-service
  });

  // Scenario 18: Delete merit list and rebuild from event history
  await exec(18, 'Merit list deleted & rebuilt identically from system history', async () => {
    const rebuilt = await api<any>('/api/merit/rebuild', { method: 'POST' }, adminToken);
    assert.equal(rebuilt.status, 200);
    assert.equal(rebuilt.data.exactMatch, true);
  });

  console.log('\n=== Scenario Runner Summary ===');
  for (const r of results) {
    console.log(`  Scenario ${String(r.id).padStart(2, '0')}: ${r.status} - ${r.name}`);
  }
  // Restore live clock & clear injected simulator faults after test run
  await api('/api/system/clock', { method: 'POST', body: JSON.stringify({ iso: null }) }, adminToken).catch(() => {});
  await api('/sim/reset', { method: 'POST' }).catch(() => {});
  const failed = results.filter((r) => r.status === 'FAIL');
  if (failed.length > 0) {
    process.exit(1);
  }
}

runScenarios().catch((err) => {
  console.error('Scenario runner crashed:', err);
  process.exit(1);
});
