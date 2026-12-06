import React, { useState } from 'react';
import { StatusBadge } from '../types';

interface SimulatorLabProps {
  faults: Record<string, any> | null;
  simStats: Record<string, any> | null;
  onRefresh: () => Promise<void>;
  showSuccess: (title: string, msg: string, detail?: string) => void;
  showError: (title: string, err: unknown) => void;
}

export function SimulatorLab({
  faults,
  simStats,
  onRefresh,
  showSuccess,
  showError,
}: SimulatorLabProps) {
  const [selectedDept, setSelectedDept] = useState('DEPT-01');
  const [deptLogs, setDeptLogs] = useState<Record<string, any> | null>(null);

  const [smsRate, setSmsRate] = useState<number>(faults?.sms?.rateLimitPerSec ?? 100);
  const [smsDropPct, setSmsDropPct] = useState<number>(Math.round((faults?.sms?.silentDropRate ?? 0.02) * 100));
  const [smsDropEveryN, setSmsDropEveryN] = useState<number>(faults?.sms?.deterministicDropEveryN ?? 0);
  const [waDelayMs, setWaDelayMs] = useState<number>(faults?.whatsapp?.lateReceiptDelayMs ?? 600);

  async function updateFaults(patch: Record<string, unknown>, title: string, msg: string) {
    try {
      await fetch('/sim/faults', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(patch),
      });
      await onRefresh();
      showSuccess(title, msg);
    } catch (e) {
      showError('Failed to Update Simulator Faults', e);
    }
  }

  async function inspectDepartment(deptId: string) {
    setSelectedDept(deptId);
    const data = await fetch(`/sim/departments/${deptId}/received`).then((r) => r.json());
    setDeptLogs(data as Record<string, any>);
  }

  const downDepts: string[] = faults?.departments?.downDepartments ?? [];
  const orders: Array<Record<string, any>> = simStats?.payment?.orders ?? [];
  const refunds: Array<Record<string, any>> = simStats?.payment?.refunds ?? [];
  const smsStats = simStats?.sms ?? {};
  const waStats = simStats?.whatsapp ?? {};
  const emailStats = simStats?.email ?? {};

  return (
    <section className="stack">
      {/* Live Simulator Telemetry */}
      <div className="grid-4">
        <div className="kpi-card">
          <div className="kpi-label">Payment Gateway</div>
          <div className="kpi-value">{orders.length} Orders · {refunds.length} Refunds</div>
          <div style={{ fontSize: '0.78rem', color: 'var(--muted)' }}>
            Timeout: {String(Boolean(faults?.payment?.timeoutCreateOrder))} · Dup CB: {String(Boolean(faults?.payment?.sendDuplicateCallback))}
          </div>
        </div>
        <div className="kpi-card">
          <div className="kpi-label">SMS Vendor ({faults?.sms?.rateLimitPerSec ?? 100}/s)</div>
          <div className="kpi-value">{smsStats.delivered ?? 0} Delivered / {smsStats.silentlyDropped ?? 0} Dropped</div>
          <div style={{ fontSize: '0.78rem', color: 'var(--muted)' }}>Total accepted: {smsStats.totalAccepted ?? 0}</div>
        </div>
        <div className="kpi-card">
          <div className="kpi-label">WhatsApp &amp; Email Gateways</div>
          <div className="kpi-value">{waStats.delivered ?? 0} WA · {emailStats.delivered ?? 0} Email</div>
          <div style={{ fontSize: '0.78rem', color: 'var(--muted)' }}>WA delay: {faults?.whatsapp?.lateReceiptDelayMs ?? 600}ms</div>
        </div>
        <div className="kpi-card">
          <div className="kpi-label">Down Departments</div>
          <div className="kpi-value">{downDepts.length} Offline</div>
          <div style={{ fontSize: '0.78rem', color: 'var(--muted)' }}>{downDepts.join(', ') || 'All 40 online'}</div>
        </div>
      </div>

      <div className="grid-2">
        {/* Payment Gateway Fault Controls */}
        <div className="card">
          <h3 className="card-title">Payment Gateway Simulator Controls</h3>
          <div className="checkbox-row" style={{ marginBottom: 12 }}>
            <label>
              <input
                type="checkbox"
                checked={Boolean(faults?.payment?.timeoutCreateOrder)}
                onChange={(e) =>
                  void updateFaults(
                    { payment: { timeoutCreateOrder: e.target.checked } },
                    'Payment Timeout Updated',
                    `Initial order creation timeout is now ${e.target.checked ? 'ENABLED' : 'DISABLED'}.`,
                  )
                }
              />
              Timeout Order Creation (&gt;2.5s)
            </label>
            <label>
              <input
                type="checkbox"
                checked={Boolean(faults?.payment?.sendDuplicateCallback)}
                onChange={(e) =>
                  void updateFaults(
                    { payment: { sendDuplicateCallback: e.target.checked } },
                    'Duplicate Callback Updated',
                    `Duplicate gateway callback sending is now ${e.target.checked ? 'ENABLED' : 'DISABLED'}.`,
                  )
                }
              />
              Send Duplicate Callbacks
            </label>
            <label>
              <input
                type="checkbox"
                checked={Boolean(faults?.payment?.statusQueryDisagreement)}
                onChange={(e) =>
                  void updateFaults(
                    { payment: { statusQueryDisagreement: e.target.checked } },
                    'Status Disagreement Updated',
                    `Callback vs status query disagreement is now ${e.target.checked ? 'ENABLED' : 'DISABLED'}.`,
                  )
                }
              />
              Callback vs Status Query Disagreement
            </label>
          </div>
          <div className="btn-row">
            <button className="btn" onClick={() => void onRefresh()}>Refresh Telemetry</button>
            <button
              className="btn btn-primary"
              onClick={async () => {
                await fetch('/sim/reset', { method: 'POST' });
                await onRefresh();
                showSuccess('All Simulators Reset', 'Fault switches cleared and simulator logs reset.');
              }}
            >
              Reset All Simulators
            </button>
          </div>
        </div>

        {/* SMS & WhatsApp Vendor Tuning */}
        <div className="card">
          <h3 className="card-title">SMS & WhatsApp Vendor Configuration</h3>
          <div className="form-grid" style={{ marginBottom: 12 }}>
            <div className="field">
              <label>SMS Rate Limit (msg/sec)</label>
              <input type="number" min={1} value={smsRate} onChange={(e) => setSmsRate(Number(e.target.value))} />
            </div>
            <div className="field">
              <label>Silent Drop Rate (%)</label>
              <input type="number" min={0} max={100} value={smsDropPct} onChange={(e) => setSmsDropPct(Number(e.target.value))} />
            </div>
            <div className="field">
              <label>Deterministic Drop Every N (0=off)</label>
              <input type="number" min={0} value={smsDropEveryN} onChange={(e) => setSmsDropEveryN(Number(e.target.value))} />
            </div>
            <div className="field">
              <label>WA Late Receipt Delay (ms)</label>
              <input type="number" min={0} value={waDelayMs} onChange={(e) => setWaDelayMs(Number(e.target.value))} />
            </div>
          </div>
          <button
            className="btn btn-primary"
            onClick={() =>
              void updateFaults(
                {
                  sms: { rateLimitPerSec: smsRate, silentDropRate: smsDropPct / 100, deterministicDropEveryN: smsDropEveryN },
                  whatsapp: { lateReceiptDelayMs: waDelayMs },
                },
                'Messaging Vendors Updated',
                `SMS limit=${smsRate}/s, drop=${smsDropPct}% (every ${smsDropEveryN}), WA delay=${waDelayMs}ms.`,
              )
            }
          >
            Apply Vendor Settings
          </button>
        </div>
      </div>

      {/* Department Endpoint Simulator */}
      <div className="card">
        <div className="card-title">
          <span>Department Signed Webhook Receiver ({selectedDept})</span>
          <StatusBadge value={downDepts.includes(selectedDept) ? 'OFFLINE (503)' : 'ONLINE'} />
        </div>
        <div className="form-grid" style={{ marginBottom: 12 }}>
          <div className="field">
            <label>Select Recruiting Department (DEPT-01..DEPT-40)</label>
            <select value={selectedDept} onChange={(e) => void inspectDepartment(e.target.value)}>
              {Array.from({ length: 40 }, (_, i) => `DEPT-${String(i + 1).padStart(2, '0')}`).map((d) => (
                <option key={d} value={d}>
                  {d} {downDepts.includes(d) ? '(DOWN)' : ''}
                </option>
              ))}
            </select>
          </div>
          <button className="btn" onClick={() => void inspectDepartment(selectedDept)}>
            Inspect Received Webhooks
          </button>
          <button
            className={`btn ${downDepts.includes(selectedDept) ? 'btn-success' : 'btn-danger'}`}
            onClick={() => {
              const isCurrentlyDown = downDepts.includes(selectedDept);
              const next = isCurrentlyDown ? downDepts.filter((d) => d !== selectedDept) : [...downDepts, selectedDept];
              void updateFaults(
                { departments: { downDepartments: next } },
                isCurrentlyDown ? `${selectedDept} Restored Online` : `${selectedDept} Taken Offline`,
                isCurrentlyDown
                  ? `${selectedDept} will now accept queued retry webhooks.`
                  : `${selectedDept} will reject webhooks with HTTP 503.`,
              );
            }}
          >
            {downDepts.includes(selectedDept) ? `Bring ${selectedDept} Online` : `Take ${selectedDept} Down (503)`}
          </button>
        </div>

        {deptLogs && (
          <div className="table-wrap" style={{ maxHeight: 240, overflowY: 'auto' }}>
            <table>
              <thead>
                <tr>
                  <th>Delivery ID</th>
                  <th>HMAC Verified</th>
                  <th>Revision</th>
                  <th>Selected Count</th>
                  <th>Received At</th>
                </tr>
              </thead>
              <tbody>
                {(deptLogs.deliveries ?? []).map((dlv: any) => (
                  <tr key={dlv.deliveryId}>
                    <td><code>{dlv.deliveryId}</code></td>
                    <td><StatusBadge value={dlv.verified ? 'VALID' : 'INVALID'} /></td>
                    <td>v{dlv.payload?.revisionNumber ?? '-'}</td>
                    <td>{dlv.payload?.selectedCandidates?.length ?? 0}</td>
                    <td>{dlv.receivedAt}</td>
                  </tr>
                ))}
                {(deptLogs.deliveries ?? []).length === 0 && (
                  <tr><td colSpan={5} style={{ color: 'var(--muted)' }}>No webhooks received for {selectedDept} yet.</td></tr>
                )}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Live Email & WhatsApp Gateway Logs */}
      {(Array.isArray(emailStats.messages) && emailStats.messages.length > 0) || (Array.isArray(waStats.messages) && waStats.messages.length > 0) ? (
        <div className="grid-2">
          <div className="card">
            <h3 className="card-title">Live Email Outbox ({emailStats.messages?.length ?? 0} latest)</h3>
            <div className="table-wrap" style={{ maxHeight: 260, overflowY: 'auto' }}>
              <table>
                <thead>
                  <tr>
                    <th>Candidate</th>
                    <th>To Email</th>
                    <th>Subject</th>
                    <th>Attachment</th>
                  </tr>
                </thead>
                <tbody>
                  {(emailStats.messages ?? []).slice(0, 15).map((m: Record<string, any>) => (
                    <tr key={m.vendorMsgId}>
                      <td><strong>{m.candidateId}</strong></td>
                      <td className="text-xs">{m.toEmail}</td>
                      <td style={{ fontSize: '0.8rem' }}>{m.subject}</td>
                      <td className="text-xs">
                        {m.attachmentName ? `${m.attachmentName} (${Math.round(Number(m.attachmentBytes ?? 0) / 1024)} KB)` : '-'}
                      </td>
                    </tr>
                  ))}
                  {(!emailStats.messages || emailStats.messages.length === 0) && (
                    <tr><td colSpan={4} style={{ color: 'var(--muted)' }}>No emails dispatched yet.</td></tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>

          <div className="card">
            <h3 className="card-title">Live WhatsApp Log ({waStats.messages?.length ?? 0} latest)</h3>
            <div className="table-wrap" style={{ maxHeight: 260, overflowY: 'auto' }}>
              <table>
                <thead>
                  <tr>
                    <th>Candidate</th>
                    <th>Mobile</th>
                    <th>Status</th>
                    <th>Message / PDF</th>
                  </tr>
                </thead>
                <tbody>
                  {(waStats.messages ?? []).slice(0, 15).map((m: Record<string, any>) => (
                    <tr key={m.vendorMsgId}>
                      <td><strong>{m.candidateId}</strong></td>
                      <td className="text-xs">{m.phone ?? '-'}</td>
                      <td><StatusBadge value={m.status} /></td>
                      <td style={{ fontSize: '0.8rem' }}>
                        {m.message}
                        {m.attachmentName ? <div className="text-xs font-semibold text-emerald-700 mt-0.5">PDF: {m.attachmentName}</div> : null}
                      </td>
                    </tr>
                  ))}
                  {(!waStats.messages || waStats.messages.length === 0) && (
                    <tr><td colSpan={4} style={{ color: 'var(--muted)' }}>No WhatsApp messages dispatched yet.</td></tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      ) : null}

      {/* Live SMS Vendor Messages Table */}
      {Array.isArray(smsStats.messages) && smsStats.messages.length > 0 && (
        <div className="card">
          <h3 className="card-title">Live SMS Vendor Log ({smsStats.messages.length} latest)</h3>
          <div className="table-wrap" style={{ maxHeight: 260, overflowY: 'auto' }}>
            <table>
              <thead>
                <tr>
                  <th>Vendor ID</th>
                  <th>Candidate</th>
                  <th>Phone</th>
                  <th>Vendor Status</th>
                  <th>Message</th>
                </tr>
              </thead>
              <tbody>
                {smsStats.messages.slice(0, 20).map((m: Record<string, any>) => (
                  <tr key={m.vendorMsgId}>
                    <td><code>{m.vendorMsgId}</code></td>
                    <td>{m.candidateId}</td>
                    <td>{m.phone ?? '-'}</td>
                    <td><StatusBadge value={m.status} /></td>
                    <td style={{ fontSize: '0.8rem' }}>{m.message}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Live Simulated Payment Orders Table */}
      {orders.length > 0 && (
        <div className="card">
          <h3 className="card-title">Live Gateway Orders ({orders.length})</h3>
          <div className="table-wrap" style={{ maxHeight: 260, overflowY: 'auto' }}>
            <table>
              <thead>
                <tr>
                  <th>Merchant Order ID</th>
                  <th>Candidate</th>
                  <th>Amount</th>
                  <th>Charges</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {orders.slice(-15).reverse().map((o) => (
                  <tr key={o.merchantOrderId}>
                    <td><code>{o.merchantOrderId}</code></td>
                    <td>{o.candidateId}</td>
                    <td>₹{o.amountInr}</td>
                    <td>{o.chargeCount}</td>
                    <td>
                      <button
                        className="btn"
                        style={{ minHeight: 28, padding: '2px 10px', fontSize: '0.76rem' }}
                        onClick={async () => {
                          await fetch(`/sim/payment/orders/${o.merchantOrderId}/trigger-callback`, {
                            method: 'POST',
                            headers: { 'content-type': 'application/json' },
                            body: JSON.stringify({ status: 'SUCCESS' }),
                          });
                          await onRefresh();
                          showSuccess('Callback Delivered', `Triggered gateway callback for ${o.merchantOrderId}.`);
                        }}
                      >
                        Send Callback
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </section>
  );
}
