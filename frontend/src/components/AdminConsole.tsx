import React, { useEffect, useState } from 'react';
import { Search } from 'lucide-react';
import { apiFetch, StatusBadge, type AuthState, type QuestionKeyDraft, type SystemTelemetry } from '../types';

interface AdminConsoleProps {
  auth: AuthState | null;
  centres: Array<Record<string, any>>;
  applications?: Array<Record<string, any>>;
  allocations: Array<Record<string, any>>;
  publishedKeys: Array<Record<string, any>>;
  notifStats: Record<string, any> | null;
  scoringStatus: Record<string, any> | null;
  meritEntries: Array<Record<string, any>>;
  departments?: Array<Record<string, any>>;
  deptDeliveries: Array<Record<string, any>>;
  telemetry?: SystemTelemetry | null;
  smsLogs?: Record<string, any> | null;
  authAudit?: Array<Record<string, any>>;
  onSwitchToAdmin: () => Promise<void>;
  onRefresh: () => Promise<void>;
  onClockRefresh: () => Promise<void>;
  showSuccess: (title: string, msg: string, detail?: string) => void;
  showError: (title: string, err: unknown) => void;
}

const DEFAULT_OMR: Record<string, string> = {
  '1': 'A',
  '2': 'A',
  '3': 'A',
  '4': 'A',
  '5': 'A',
  '6': 'B',
  '7': 'C',
  '8': 'D',
  '9': 'A',
  '10': 'B',
};

export function AdminConsole({
  auth,
  centres,
  applications = [],
  allocations,
  publishedKeys,
  notifStats,
  scoringStatus,
  meritEntries,
  departments = [],
  deptDeliveries,
  telemetry,
  smsLogs,
  authAudit = [],
  onSwitchToAdmin,
  onRefresh,
  onClockRefresh,
  showSuccess,
  showError,
}: AdminConsoleProps) {
  const [districtFilter, setDistrictFilter] = useState('ALL');
  const [centreSearch, setCentreSearch] = useState('');
  const [candSearch, setCandSearch] = useState('');
  const [meritSearch, setMeritSearch] = useState('');
  const [clockInput, setClockInput] = useState('');
  const [allocRunInfo, setAllocRunInfo] = useState<Record<string, any> | null>(null);
  const [adminSection, setAdminSection] = useState<'all' | 'ops' | 'omr' | 'data' | 'comms' | 'audit'>('all');

  // Dynamic Answer Key Builder state
  const [keyShift, setKeyShift] = useState('SHIFT-1');
  const [keyVer, setKeyVer] = useState(1);
  const [keyStatus, setKeyStatus] = useState<'PROVISIONAL' | 'FINAL'>('FINAL');
  const [keyReason, setKeyReason] = useState('Initial Official Key');
  const [draftKey, setDraftKey] = useState<QuestionKeyDraft[]>(() =>
    Array.from({ length: 10 }, (_, i) => ({
      questionNumber: i + 1,
      correctOptions: ['A'],
      dropped: false,
    })),
  );

  // Dynamic Publication state
  const [pubRev, setPubRev] = useState(1);
  const [pubReason, setPubReason] = useState('Final Result Publication');
  const [pubAt, setPubAt] = useState('');

  // Dynamic Multi-Channel Notification Dispatch state
  const [smsTargetCand, setSmsTargetCand] = useState('');
  const [smsPhoneOverride, setSmsPhoneOverride] = useState('');
  const [smsEmailOverride, setSmsEmailOverride] = useState('');
  const [sendChSms, setSendChSms] = useState(true);
  const [sendChWa, setSendChWa] = useState(true);
  const [sendChEmail, setSendChEmail] = useState(true);
  const [smsTitle, setSmsTitle] = useState('Exam Centre & Reporting Reminder');
  const [smsMessage, setSmsMessage] = useState('Please carry your QR-verified E-Admit Card and original Photo ID 30 mins before shift start.');
  const [smsBroadcastAll, setSmsBroadcastAll] = useState(false);

  // Dynamic OMR Hub & Offline Attendance state
  const [scanCandId, setScanCandId] = useState('');
  const [scanShiftId, setScanShiftId] = useState('SHIFT-1');
  const [scanCentreId, setScanCentreId] = useState('');
  const [omrBubbles, setOmrBubbles] = useState<Record<string, string>>(DEFAULT_OMR);
  const [scanUnreadable, setScanUnreadable] = useState(false);
  const [scanCorrupt, setScanCorrupt] = useState(false);
  const [attStatus, setAttStatus] = useState<'PRESENT' | 'ABSENT'>('PRESENT');

  useEffect(() => {
    if (!scanCandId && allocations.length > 0) {
      setScanCandId(String(allocations[0].candidate_id));
      setScanShiftId(String(allocations[0].shift_id));
      setScanCentreId(String(allocations[0].centre_id));
    } else if (!scanCentreId && centres.length > 0) {
      setScanCentreId(String(centres[0].centre_id));
    }
    if (!smsTargetCand && applications.length > 0) {
      setSmsTargetCand(String(applications[0].candidate_id));
    }
  }, [allocations, centres, applications]);

  const isAdmin = auth?.role === 'admin';
  const filteredCentres = centres.filter((c) => {
    if (districtFilter !== 'ALL' && c.district_id !== districtFilter) return false;
    if (centreSearch.trim()) {
      const q = centreSearch.trim().toLowerCase();
      return (
        String(c.centre_id).toLowerCase().includes(q) ||
        String(c.centre_name).toLowerCase().includes(q) ||
        String(c.district_id).toLowerCase().includes(q)
      );
    }
    return true;
  });

  const filteredApplications = applications.filter((a) => {
    if (!candSearch.trim()) return true;
    const q = candSearch.trim().toLowerCase();
    return (
      String(a.candidate_id).toLowerCase().includes(q) ||
      String(a.name).toLowerCase().includes(q) ||
      String(a.phone).toLowerCase().includes(q) ||
      String(a.email).toLowerCase().includes(q)
    );
  });

  const filteredMerit = meritEntries.filter((m) => {
    if (!meritSearch.trim()) return true;
    const q = meritSearch.trim().toLowerCase();
    return (
      String(m.candidate_id).toLowerCase().includes(q) ||
      String(m.post_code ?? '').toLowerCase().includes(q) ||
      String(m.department_id ?? '').toLowerCase().includes(q)
    );
  });

  const sheetCounts: Array<{ status: string; count: number }> = scoringStatus?.sheetCounts ?? [];

  function handleSelectCandidateForScan(candId: string) {
    setScanCandId(candId);
    const alloc = allocations.find((a) => a.candidate_id === candId);
    if (alloc) {
      setScanShiftId(alloc.shift_id);
      setScanCentreId(alloc.centre_id);
    }
  }

  function toggleKeyOption(qNum: number, opt: string) {
    setDraftKey((prev) =>
      prev.map((q) => {
        if (q.questionNumber !== qNum) return q;
        const exists = q.correctOptions.includes(opt);
        const next = exists ? q.correctOptions.filter((o) => o !== opt) : [...q.correctOptions, opt];
        return { ...q, correctOptions: next.length > 0 ? next : [opt] };
      }),
    );
  }

  function toggleKeyDropped(qNum: number) {
    setDraftKey((prev) =>
      prev.map((q) => (q.questionNumber === qNum ? { ...q, dropped: !q.dropped } : q)),
    );
  }

  async function pollAllocationRun(runId: string) {
    for (let i = 0; i < 15; i++) {
      const r = await apiFetch<Record<string, any>>(`/api/allocations/runs/${runId}`, {}, auth?.token);
      setAllocRunInfo(r);
      if (r.status === 'COMPLETED' || r.status === 'FAILED') {
        await onRefresh();
        return;
      }
      await new Promise((res) => setTimeout(res, 400));
    }
  }

  return (
    <section className="stack">
      {/* Live KPIs */}
      <div className="grid-4">
        <div className="kpi-card">
          <div className="kpi-label">Active Centres (×3 Shifts)</div>
          <div className="kpi-value">{centres.filter((c) => !c.is_cancelled).length} / {centres.length}</div>
          <div style={{ fontSize: '0.78rem', color: 'var(--muted)' }}>Allocated seats: {allocations.length}</div>
        </div>
        <div className="kpi-card">
          <div className="kpi-label">OMR Sheet Pipeline</div>
          <div className="kpi-value">
            {sheetCounts.reduce((acc, s) => acc + Number(s.count), 0)} Sheets
          </div>
          <div style={{ fontSize: '0.78rem', color: 'var(--muted)' }}>
            {sheetCounts.map((s) => `${s.status}: ${s.count}`).join(' · ') || 'No sheets ingested yet'}
          </div>
        </div>
        <div className="kpi-card">
          <div className="kpi-label">Merit & Notifications</div>
          <div className="kpi-value">{meritEntries.length} Ranked</div>
          <div style={{ fontSize: '0.78rem', color: 'var(--muted)' }}>
            Reached: {notifStats?.summary?.reached_at_least_once ?? 0} / {notifStats?.summary?.total_jobs ?? 0}
          </div>
        </div>
        <div className="kpi-card">
          <div className="kpi-label">Dept Webhooks</div>
          <div className="kpi-value">
            {deptDeliveries.filter((d) => d.status === 'DELIVERED').length} / {deptDeliveries.length}
          </div>
          <div style={{ fontSize: '0.78rem', color: 'var(--muted)' }}>HMAC-SHA256 Signed</div>
        </div>
      </div>

      {/* Section Switcher Bar */}
      <div className="flex flex-wrap items-center gap-1.5 bg-white p-1.5 rounded-xl border border-slate-200/90 shadow-xs">
        {(
          [
            ['all', 'All Modules'],
            ['ops', 'Operations'],
            ['omr', 'OMR & Keys'],
            ['data', 'Candidates & Centres'],
            ['comms', 'SMS & Webhooks'],
            ['audit', 'Telemetry & Audit'],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            onClick={() => setAdminSection(id)}
            className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-all cursor-pointer ${
              adminSection === id
                ? 'bg-indigo-600 text-white shadow-xs'
                : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {/* Live Microservice Telemetry & Readiness */}
      {isAdmin && telemetry && (adminSection === 'all' || adminSection === 'audit') && (
        <div className="card">
          <div className="card-title">
            <span>Live Microservice Health & Pool Telemetry</span>
            <span style={{ fontSize: '0.78rem', color: 'var(--muted)' }}>
              Outbox Pending: <strong>{telemetry.resultsOutbox?.pending ?? 0}</strong> · Updated{' '}
              {new Date(telemetry.timestamp).toLocaleTimeString()}
            </span>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Service</th>
                  <th>Readiness</th>
                  <th>Postgres</th>
                  <th>Redis</th>
                  <th>RabbitMQ</th>
                  <th>DB Pool (Tot/Idle/Wait)</th>
                  <th>Latency</th>
                </tr>
              </thead>
              <tbody>
                {telemetry.services.map((s) => (
                  <tr key={s.name}>
                    <td><strong>{s.name}</strong></td>
                    <td><StatusBadge value={s.healthy ? 'READY' : 'DEGRADED'} /></td>
                    <td>{s.checks?.postgres ?? '-'}</td>
                    <td>{s.checks?.redis ?? '-'}</td>
                    <td>{s.checks?.rabbitmq ?? 'N/A'}</td>
                    <td>
                      {s.pool ? `${s.pool.total} / ${s.pool.idle} / ${s.pool.waiting}` : '-'}
                    </td>
                    <td>{s.latencyMs} ms</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Controller Operations */}
      {(adminSection === 'all' || adminSection === 'ops') && (
        <div className="card">
          <div className="card-title">
            <span>Controller of Examinations — Operations & System Clock</span>
            {!isAdmin && (
              <button className="btn btn-primary" onClick={() => void onSwitchToAdmin()}>
                Switch to Admin Role to Execute Actions
              </button>
            )}
          </div>

        {isAdmin ? (
          <>
            <div className="btn-row" style={{ marginBottom: 14 }}>
              <button
                className="btn btn-primary"
                onClick={async () => {
                  try {
                    const res = await apiFetch<{ allocationRunId: string; totalCandidates: number }>(
                      '/api/allocations/run',
                      { method: 'POST' },
                      auth?.token,
                    );
                    void pollAllocationRun(res.allocationRunId);
                    showSuccess('Seat Allocation Started', `Run ${res.allocationRunId} processing ${res.totalCandidates} eligible candidates.`);
                  } catch (e) {
                    showError('Allocation Failed', e);
                  }
                }}
              >
                Run Deterministic Allocation
              </button>
              <button
                className="btn"
                onClick={async () => {
                  try {
                    const res = await apiFetch<{ queued: number }>('/api/admit-cards/generate-bulk', { method: 'POST' }, auth?.token);
                    await onRefresh();
                    showSuccess('Admit Card Generation Queued', `Queued ${res.queued} admit card PDF jobs to S3 workers.`);
                  } catch (e) {
                    showError('Admit Card Generation Failed', e);
                  }
                }}
              >
                Generate Bulk Admit Cards
              </button>
              <button
                className="btn"
                onClick={async () => {
                  try {
                    const res = await apiFetch<{ rebuiltRows: number; exactMatch: boolean }>(
                      '/api/merit/rebuild',
                      { method: 'POST' },
                      auth?.token,
                    );
                    await onRefresh();
                    showSuccess('Merit List Rebuilt from History', `Rebuilt ${res.rebuiltRows} rows. Exact match: ${res.exactMatch ? 'YES' : 'NO'}.`);
                  } catch (e) {
                    showError('Merit Rebuild Failed', e);
                  }
                }}
              >
                Delete & Rebuild Merit List
              </button>
              <button className="btn" onClick={() => void onRefresh()}>
                Refresh Dashboard
              </button>
            </div>

            {allocRunInfo && (
              <div style={{ marginBottom: 14, padding: '8px 12px', borderRadius: 8, background: 'var(--surface-alt)', border: '1px solid var(--border)', fontSize: '0.84rem' }}>
                Latest Allocation Run: <strong>{allocRunInfo.id}</strong> · <StatusBadge value={allocRunInfo.status} /> · Processed {allocRunInfo.processed_candidates}/{allocRunInfo.total_candidates}
              </div>
            )}

            <div className="form-grid">
              <div className="field">
                <label>System Clock Override (ISO or blank to reset)</label>
                <input value={clockInput} onChange={(e) => setClockInput(e.target.value)} placeholder="2026-12-06T10:00:00Z" />
              </div>
              <button
                className="btn"
                onClick={async () => {
                  try {
                    const res = await apiFetch<{ now: string; overridden: boolean }>(
                      '/api/system/clock',
                      { method: 'POST', body: JSON.stringify({ iso: clockInput || null }) },
                      auth?.token,
                    );
                    await onClockRefresh();
                    showSuccess('System Clock Updated', `Effective time: ${res.now} (${res.overridden ? 'Simulated' : 'Live'}).`);
                  } catch (e) {
                    showError('Clock Update Failed', e);
                  }
                }}
              >
                Apply System Clock
              </button>
              <button
                className="btn"
                onClick={async () => {
                  try {
                    const res = await apiFetch<{ now: string }>(
                      '/api/system/clock',
                      { method: 'POST', body: JSON.stringify({ advanceSeconds: 3600 }) },
                      auth?.token,
                    );
                    await onClockRefresh();
                    showSuccess('Clock Advanced +1 Hour', `Effective time is now ${res.now}.`);
                  } catch (e) {
                    showError('Clock Advance Failed', e);
                  }
                }}
              >
                Advance Clock +1 Hour
              </button>
            </div>
          </>
        ) : (
          <p className="card-subtitle" style={{ marginBottom: 0 }}>
            Signed in as <strong>{auth?.userId} ({auth?.role})</strong> — read-only Merit List & Centres view.
          </p>
        )}
        </div>
      )}

      {/* Dynamic OMR Scanning Hub & Offline Attendance */}
      {isAdmin && (adminSection === 'all' || adminSection === 'omr') && (
        <div className="card">
          <h3 className="card-title">OMR Scanning Hub & Offline Centre Attendance</h3>
          <p className="card-subtitle">
            Pick any allocated candidate (auto-populates centre & shift), mark OMR bubbles dynamically, and ingest via resumable chunks.
          </p>
          <div className="form-grid" style={{ marginBottom: 12 }}>
            <div className="field">
              <label>Allocated Candidate</label>
              <select value={scanCandId} onChange={(e) => handleSelectCandidateForScan(e.target.value)}>
                <option value="">-- Select or type below --</option>
                {allocations.map((a) => (
                  <option key={a.candidate_id} value={a.candidate_id}>
                    {a.candidate_id} ({a.name ?? a.roll_number}) · {a.centre_id} · {a.shift_id}
                  </option>
                ))}
              </select>
            </div>
            <div className="field">
              <label>Candidate ID</label>
              <input value={scanCandId} onChange={(e) => setScanCandId(e.target.value)} placeholder="CAND-001" />
            </div>
            <div className="field">
              <label>Shift ID</label>
              <select value={scanShiftId} onChange={(e) => setScanShiftId(e.target.value)}>
                <option value="SHIFT-1">SHIFT-1</option>
                <option value="SHIFT-2">SHIFT-2</option>
                <option value="SHIFT-3">SHIFT-3</option>
              </select>
            </div>
            <div className="field">
              <label>Centre ID</label>
              <input value={scanCentreId} onChange={(e) => setScanCentreId(e.target.value)} />
            </div>
            <div className="field">
              <label>Offline Attendance</label>
              <select value={attStatus} onChange={(e) => setAttStatus(e.target.value as 'PRESENT' | 'ABSENT')}>
                <option value="PRESENT">PRESENT</option>
                <option value="ABSENT">ABSENT</option>
              </select>
            </div>
          </div>

          <div style={{ marginBottom: 12 }}>
            <div style={{ fontSize: '0.8rem', fontWeight: 700, color: 'var(--muted)', marginBottom: 6 }}>
              Interactive OMR Sheet Bubbles (Q1–Q10):
            </div>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    {Array.from({ length: 10 }, (_, i) => (
                      <th key={i + 1}>Q{i + 1}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    {Array.from({ length: 10 }, (_, i) => {
                      const q = String(i + 1);
                      return (
                        <td key={q}>
                          <select
                            value={omrBubbles[q] ?? ''}
                            onChange={(e) => setOmrBubbles((prev) => ({ ...prev, [q]: e.target.value }))}
                            style={{ minHeight: 32, padding: '2px 6px', minWidth: 58 }}
                          >
                            <option value="">Blank</option>
                            <option value="A">A</option>
                            <option value="B">B</option>
                            <option value="C">C</option>
                            <option value="D">D</option>
                          </select>
                        </td>
                      );
                    })}
                  </tr>
                </tbody>
              </table>
            </div>
          </div>

          <div className="checkbox-row" style={{ marginBottom: 12 }}>
            <label>
              <input type="checkbox" checked={scanUnreadable} onChange={(e) => setScanUnreadable(e.target.checked)} />
              Simulate Unreadable OMR (Route to Human Review Queue)
            </label>
            <label>
              <input type="checkbox" checked={scanCorrupt} onChange={(e) => setScanCorrupt(e.target.checked)} />
              Simulate Corrupt Image (Quarantine & Alert)
            </label>
          </div>

          <div className="btn-row">
            <button
              className="btn btn-primary"
              onClick={async () => {
                try {
                  if (!scanCandId.trim()) {
                    showError('Missing Candidate ID', 'Select or enter a Candidate ID before uploading an OMR sheet.');
                    return;
                  }
                  const batchId = `UIBATCH-${Date.now()}`;
                  await apiFetch('/api/scans/batches/init', {
                    method: 'POST',
                    body: JSON.stringify({ batchId, hubId: 'UI-HUB-01', shiftId: scanShiftId, totalChunks: 1 }),
                  }, auth?.token);
                  await apiFetch(`/api/scans/batches/${batchId}/chunks/0`, {
                    method: 'PUT',
                    body: JSON.stringify({
                      sheets: [
                        {
                          sheetId: `SH-${scanCandId}-${Date.now().toString(36).slice(-4)}`,
                          candidateId: scanCandId.trim(),
                          shiftId: scanShiftId,
                          centreId: scanCentreId,
                          responses: omrBubbles,
                          unreadable: scanUnreadable,
                          corrupt: scanCorrupt,
                        },
                      ],
                    }),
                  }, auth?.token);
                  const res = await apiFetch<{ enqueued: number }>(
                    `/api/scans/batches/${batchId}/complete`,
                    { method: 'POST' },
                    auth?.token,
                  );
                  await onRefresh();
                  showSuccess(
                    'OMR Sheet Ingested',
                    `Batch ${batchId} completed (${res.enqueued} sheet enqueued for ${scanCandId}).`,
                  );
                } catch (e) {
                  showError('OMR Scan Upload Failed', e);
                }
              }}
            >
              Upload OMR Sheet Batch
            </button>
            <button
              className="btn"
              onClick={async () => {
                try {
                  if (!scanCandId.trim()) {
                    showError('Missing Candidate ID', 'Select or enter a Candidate ID.');
                    return;
                  }
                  const res = await apiFetch<{ flaggedAbsentCount: number }>(
                    '/api/attendance',
                    {
                      method: 'POST',
                      body: JSON.stringify({
                        centreId: scanCentreId,
                        shiftId: scanShiftId,
                        records: [{ candidateId: scanCandId.trim(), status: attStatus }],
                      }),
                    },
                    auth?.token,
                  );
                  await onRefresh();
                  showSuccess(
                    'Offline Attendance Recorded',
                    `Marked ${scanCandId} as ${attStatus} at ${scanCentreId}.`,
                    res.flaggedAbsentCount > 0 ? `Retroactively flagged ${res.flaggedAbsentCount} sheet as FLAGGED_ABSENT.` : undefined,
                  );
                } catch (e) {
                  showError('Attendance Failed', e);
                }
              }}
            >
              Submit Centre Attendance
            </button>
          </div>
        </div>
      )}

      {/* Dynamic Answer Key Builder + Scoring & Publication */}
      {isAdmin && (adminSection === 'all' || adminSection === 'omr') && (
        <div className="card">
          <h3 className="card-title">Dynamic Answer Key Builder, Scoring & Publication</h3>
          <p className="card-subtitle">
            Configure per-shift answer keys (supporting multiple valid answers and dropped +1 questions), run scoring, and publish revisions.
          </p>
          <div className="form-grid" style={{ marginBottom: 12 }}>
            <div className="field">
              <label>Target Shift</label>
              <select value={keyShift} onChange={(e) => setKeyShift(e.target.value)}>
                <option value="SHIFT-1">SHIFT-1</option>
                <option value="SHIFT-2">SHIFT-2</option>
                <option value="SHIFT-3">SHIFT-3</option>
              </select>
            </div>
            <div className="field">
              <label>Key Version</label>
              <input type="number" min={1} value={keyVer} onChange={(e) => setKeyVer(Number(e.target.value))} />
            </div>
            <div className="field">
              <label>Key Status</label>
              <select value={keyStatus} onChange={(e) => setKeyStatus(e.target.value as 'PROVISIONAL' | 'FINAL')}>
                <option value="PROVISIONAL">PROVISIONAL</option>
                <option value="FINAL">FINAL</option>
              </select>
            </div>
            <div className="field">
              <label>Key Revision Reason</label>
              <input value={keyReason} onChange={(e) => setKeyReason(e.target.value)} />
            </div>
          </div>

          <div className="table-wrap" style={{ marginBottom: 12 }}>
            <table>
              <thead>
                <tr>
                  <th>Question</th>
                  <th>Correct Option(s) (Multi-Correct Supported)</th>
                  <th>Dropped (+1 to All)</th>
                </tr>
              </thead>
              <tbody>
                {draftKey.map((q) => (
                  <tr key={q.questionNumber}>
                    <td><strong>Q{q.questionNumber}</strong></td>
                    <td>
                      <div className="checkbox-row" style={{ padding: 0 }}>
                        {['A', 'B', 'C', 'D'].map((opt) => (
                          <label key={opt}>
                            <input
                              type="checkbox"
                              checked={q.correctOptions.includes(opt)}
                              disabled={q.dropped}
                              onChange={() => toggleKeyOption(q.questionNumber, opt)}
                            />
                            {opt}
                          </label>
                        ))}
                      </div>
                    </td>
                    <td>
                      <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
                        <input type="checkbox" checked={q.dropped} onChange={() => toggleKeyDropped(q.questionNumber)} />
                        {q.dropped ? <StatusBadge value="DROPPED (+1)" /> : 'Active'}
                      </label>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="form-grid" style={{ marginBottom: 12 }}>
            <div className="field">
              <label>Result Revision #</label>
              <input type="number" min={1} value={pubRev} onChange={(e) => setPubRev(Number(e.target.value))} />
            </div>
            <div className="field">
              <label>Publication Reason</label>
              <input value={pubReason} onChange={(e) => setPubReason(e.target.value)} />
            </div>
            <div className="field">
              <label>Schedule Publish At (ISO optional)</label>
              <input value={pubAt} onChange={(e) => setPubAt(e.target.value)} placeholder="Immediate if blank" />
            </div>
          </div>

          <div className="btn-row">
            <button
              className="btn"
              onClick={async () => {
                try {
                  await apiFetch('/api/keys', {
                    method: 'POST',
                    body: JSON.stringify({
                      shiftId: keyShift,
                      keyVersion: keyVer,
                      status: keyStatus,
                      reason: keyReason,
                      questions: draftKey,
                    }),
                  }, auth?.token);
                  await onRefresh();
                  showSuccess('Answer Key Published', `Published ${keyStatus} v${keyVer} for ${keyShift}.`);
                } catch (e) {
                  showError('Publish Key Failed', e);
                }
              }}
            >
              Publish Key for {keyShift}
            </button>
            <button
              className="btn"
              onClick={async () => {
                try {
                  for (const s of ['SHIFT-1', 'SHIFT-2', 'SHIFT-3']) {
                    await apiFetch('/api/keys', {
                      method: 'POST',
                      body: JSON.stringify({
                        shiftId: s,
                        keyVersion: keyVer,
                        status: keyStatus,
                        reason: keyReason,
                        questions: draftKey,
                      }),
                    }, auth?.token);
                  }
                  await onRefresh();
                  showSuccess('All 3 Shift Keys Published', `Published ${keyStatus} v${keyVer} for SHIFT-1, SHIFT-2, and SHIFT-3.`);
                } catch (e) {
                  showError('Publish All Keys Failed', e);
                }
              }}
            >
              Apply Key to All 3 Shifts
            </button>
            <button
              className="btn"
              onClick={async () => {
                try {
                  const res = await apiFetch<{ scoringRunId: string; totalSheets: number }>(
                    '/api/scoring/run',
                    { method: 'POST', body: JSON.stringify({ keyVersion: keyVer }) },
                    auth?.token,
                  );
                  await onRefresh();
                  showSuccess('Scoring Run Queued', `Run ${res.scoringRunId} queued ${res.totalSheets} sheets against key v${keyVer}.`);
                } catch (e) {
                  showError('Scoring Trigger Failed', e);
                }
              }}
            >
              Run Scoring (Key v{keyVer})
            </button>
            <button
              className="btn btn-primary"
              onClick={async () => {
                try {
                  const res = await apiFetch<{ publicationId: string; scoredCount: number }>(
                    '/api/results/publish',
                    {
                      method: 'POST',
                      body: JSON.stringify({
                        keyVersion: keyVer,
                        normalisationVersion: pubRev,
                        revisionNumber: pubRev,
                        reason: pubReason,
                        publishedAt: pubAt || undefined,
                      }),
                    },
                    auth?.token,
                  );
                  await onRefresh();
                  showSuccess('Results Published', `Publication ${res.publicationId} live for ${res.scoredCount} candidates (Rev ${pubRev}).`);
                } catch (e) {
                  showError('Publication Blocked / Failed', e);
                }
              }}
            >
              Normalise & Publish Results
            </button>
          </div>

          {publishedKeys.length > 0 && (
            <div style={{ marginTop: 14 }}>
              <strong style={{ fontSize: '0.84rem' }}>Saved Answer Key Versions ({publishedKeys.length}):</strong>
              <div className="table-wrap" style={{ marginTop: 6 }}>
                <table>
                  <thead>
                    <tr>
                      <th>Shift</th>
                      <th>Version</th>
                      <th>Status</th>
                      <th>Reason</th>
                    </tr>
                  </thead>
                  <tbody>
                    {publishedKeys.map((k, idx) => (
                      <tr key={idx}>
                        <td>{k.shift_id}</td>
                        <td>v{k.key_version}</td>
                        <td><StatusBadge value={k.status} /></td>
                        <td>{k.reason}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Centres & Merit Tables (with real-time search filters) */}
      {(adminSection === 'all' || adminSection === 'data') && (
        <div className="grid-2">
          <div className="card">
          <div className="card-title">
            <span>Exam Centres ({filteredCentres.length})</span>
            <div className="flex items-center gap-2 flex-wrap">
              <div className="relative">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                <input
                  value={centreSearch}
                  onChange={(e) => setCentreSearch(e.target.value)}
                  placeholder="Search centre or district..."
                  style={{ minHeight: 34, paddingLeft: 28, width: 170 }}
                />
              </div>
              <select
                value={districtFilter}
                onChange={(e) => setDistrictFilter(e.target.value)}
                style={{ width: 'auto', minWidth: 120, minHeight: 34 }}
              >
                <option value="ALL">All Districts</option>
                {Array.from({ length: 30 }, (_, i) => `DIST-${String(i + 1).padStart(2, '0')}`).map((d) => (
                  <option key={d} value={d}>{d}</option>
                ))}
              </select>
            </div>
          </div>
          <div className="table-wrap" style={{ maxHeight: 340, overflowY: 'auto' }}>
            <table>
              <thead>
                <tr>
                  <th>Centre</th>
                  <th>Institution</th>
                  <th>Shift</th>
                  <th>Occupied</th>
                  <th>Status</th>
                  {isAdmin && <th>Action</th>}
                </tr>
              </thead>
              <tbody>
                {filteredCentres.slice(0, 40).map((c) => (
                  <tr key={`${c.centre_id}-${c.shift_id}`}>
                    <td><code>{c.centre_id}</code> ({c.district_id})</td>
                    <td style={{ maxWidth: 180, overflow: 'hidden', textOverflow: 'ellipsis' }}>{c.centre_name}</td>
                    <td>{c.shift_id}</td>
                    <td>{c.occupied}/{c.total_capacity} (GF {c.ground_floor_occupied}/{c.ground_floor_capacity})</td>
                    <td><StatusBadge value={c.is_cancelled ? 'CANCELLED' : 'ACTIVE'} /></td>
                    {isAdmin && (
                      <td>
                        {!c.is_cancelled && (
                          <button
                            className="btn btn-danger"
                            style={{ minHeight: 28, padding: '2px 8px', fontSize: '0.75rem' }}
                            onClick={async () => {
                              try {
                                const res = await apiFetch<{ affectedCandidates: number }>(
                                  `/api/centres/${c.centre_id}/cancel`,
                                  { method: 'POST', body: JSON.stringify({ reason: 'Admin console cancellation' }) },
                                  auth?.token,
                                );
                                await onRefresh();
                                showSuccess('Centre Cancelled', `${c.centre_id} cancelled; ${res.affectedCandidates} candidates queued for priority reallocation.`);
                              } catch (e) {
                                showError('Cancel Failed', e);
                              }
                            }}
                          >
                            Cancel
                          </button>
                        )}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        <div className="card">
          <div className="card-title">
            <span>Merit List ({filteredMerit.length})</span>
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                value={meritSearch}
                onChange={(e) => setMeritSearch(e.target.value)}
                placeholder="Search candidate or dept..."
                style={{ minHeight: 34, paddingLeft: 28, width: 180 }}
              />
            </div>
          </div>
          <div className="table-wrap" style={{ maxHeight: 340, overflowY: 'auto' }}>
            <table>
              <thead>
                <tr>
                  <th>Rank</th>
                  <th>Candidate</th>
                  <th>Score</th>
                  <th>Dept / Post</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {filteredMerit.slice(0, 40).map((m) => (
                  <tr key={`${m.revision_number}-${m.candidate_id}`}>
                    <td>#{m.rank}</td>
                    <td><strong>{m.candidate_id}</strong></td>
                    <td>{m.normalised_score}</td>
                    <td>{m.post_code ?? '-'}</td>
                    <td><StatusBadge value={m.selection_status} /></td>
                  </tr>
                ))}
                {filteredMerit.length === 0 && (
                  <tr><td colSpan={5} style={{ color: 'var(--muted)' }}>No merit entries match or published yet.</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
        </div>
      )}

      {/* Live Registered Candidates & Recruiting Departments */}
      {isAdmin && (adminSection === 'all' || adminSection === 'data') && (
        <div className="grid-2">
          <div className="card">
            <div className="card-title">
              <span>Live Registered Candidates ({filteredApplications.length})</span>
              <div className="relative">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                <input
                  value={candSearch}
                  onChange={(e) => setCandSearch(e.target.value)}
                  placeholder="Search ID, name, phone..."
                  style={{ minHeight: 34, paddingLeft: 28, width: 185 }}
                />
              </div>
            </div>
            <div className="table-wrap" style={{ maxHeight: 300, overflowY: 'auto' }}>
              <table>
                <thead>
                  <tr>
                    <th>Candidate</th>
                    <th>Name</th>
                    <th>Mobile &amp; Email</th>
                    <th>Fee</th>
                    <th>Photo</th>
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredApplications.slice(0, 50).map((a) => (
                    <tr key={a.candidate_id}>
                      <td><code>{a.candidate_id}</code></td>
                      <td>{a.name}</td>
                      <td>
                        <div>{a.phone}</div>
                        <div className="text-xs text-slate-500">{a.email}</div>
                      </td>
                      <td><StatusBadge value={a.fee_status} /></td>
                      <td>v{a.photo_version ?? 1}</td>
                      <td>
                        <button
                          className="btn"
                          style={{ minHeight: 26, padding: '2px 8px', fontSize: '0.74rem' }}
                          onClick={() => handleSelectCandidateForScan(a.candidate_id)}
                        >
                          Use in OMR
                        </button>
                      </td>
                    </tr>
                  ))}
                  {filteredApplications.length === 0 && (
                    <tr><td colSpan={6} style={{ color: 'var(--muted)' }}>No matching candidate applications found.</td></tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>

          <div className="card">
            <h3 className="card-title">Recruiting Departments &amp; Posts ({departments.length})</h3>
            <div className="table-wrap" style={{ maxHeight: 300, overflowY: 'auto' }}>
              <table>
                <thead>
                  <tr>
                    <th>Dept ID</th>
                    <th>Department Name</th>
                    <th>Sanctioned Posts</th>
                  </tr>
                </thead>
                <tbody>
                  {departments.map((d) => (
                    <tr key={d.department_id}>
                      <td><code>{d.department_id}</code></td>
                      <td>{d.department_name}</td>
                      <td><strong>{d.posts_count}</strong></td>
                    </tr>
                  ))}
                  {departments.length === 0 && (
                    <tr><td colSpan={3} style={{ color: 'var(--muted)' }}>No departments seeded yet.</td></tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* Department Webhook Deliveries */}
      {deptDeliveries.length > 0 && (adminSection === 'all' || adminSection === 'comms') && (
        <div className="card">
          <h3 className="card-title">Department Signed Webhook Deliveries ({deptDeliveries.length})</h3>
          <div className="table-wrap" style={{ maxHeight: 260, overflowY: 'auto' }}>
            <table>
              <thead>
                <tr>
                  <th>Delivery ID</th>
                  <th>Department</th>
                  <th>Rev</th>
                  <th>Status</th>
                  <th>Attempts</th>
                  <th>Last Error</th>
                </tr>
              </thead>
              <tbody>
                {deptDeliveries.slice(0, 30).map((d) => (
                  <tr key={d.id}>
                    <td><code>{d.id}</code></td>
                    <td>{d.department_id}</td>
                    <td>v{d.revision_number}</td>
                    <td><StatusBadge value={d.status} /></td>
                    <td>{d.attempts}</td>
                    <td style={{ color: 'var(--danger)' }}>{d.last_error ?? '-'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Email, WhatsApp & SMS Dispatch Center */}
      {isAdmin && (adminSection === 'all' || adminSection === 'comms') && (
        <div className="card">
          <div className="card-title">
            <span>Email, WhatsApp &amp; SMS Notification Dispatch Center</span>
            <span style={{ fontSize: '0.78rem', color: 'var(--muted)' }}>
              SMS: <strong>{String(smsLogs?.providerMode ?? notifStats?.providerMode ?? 'simulator').toUpperCase()}</strong> ·
              WA: <strong>{String(smsLogs?.whatsappProviderMode ?? notifStats?.whatsappProviderMode ?? 'simulator').toUpperCase()}</strong> ·
              Email: <strong>{String(smsLogs?.emailProviderMode ?? notifStats?.emailProviderMode ?? 'simulator').toUpperCase()}</strong> ·
              Contacts: <strong>{smsLogs?.contactsCount ?? 0}</strong>
            </span>
          </div>
          <p className="card-subtitle">
            Automatically dispatches Fee Paid confirmations &amp; Admit Card PDFs to candidate Email, WhatsApp, and SMS via transactional outbox + RabbitMQ.
          </p>

          <div className="form-grid" style={{ marginBottom: 12 }}>
            <div className="field">
              <label>Target Candidate ID (Auto-fills Phone &amp; Email)</label>
              <input
                value={smsTargetCand}
                disabled={smsBroadcastAll}
                onChange={(e) => setSmsTargetCand(e.target.value)}
                placeholder="CAND-001 or leave blank for direct phone/email"
              />
            </div>
            <div className="field">
              <label>Mobile / WhatsApp Number (Override)</label>
              <input
                value={smsPhoneOverride}
                disabled={smsBroadcastAll}
                onChange={(e) => setSmsPhoneOverride(e.target.value)}
                placeholder="e.g. 9347973224 or +919347973224"
              />
            </div>
            <div className="field">
              <label>Email Address (Override)</label>
              <input
                type="email"
                value={smsEmailOverride}
                disabled={smsBroadcastAll}
                onChange={(e) => setSmsEmailOverride(e.target.value)}
                placeholder="e.g. candidate@example.com"
              />
            </div>
            <div className="field">
              <label>Alert Title / Email Subject</label>
              <input value={smsTitle} onChange={(e) => setSmsTitle(e.target.value)} />
            </div>
            <div className="field">
              <label>Message Body</label>
              <input value={smsMessage} onChange={(e) => setSmsMessage(e.target.value)} />
            </div>
          </div>

          <div className="btn-row" style={{ marginBottom: 14, alignItems: 'center', gap: 14 }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: '0.84rem' }}>
              <input type="checkbox" checked={sendChEmail} onChange={(e) => setSendChEmail(e.target.checked)} />
              Email
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: '0.84rem' }}>
              <input type="checkbox" checked={sendChWa} onChange={(e) => setSendChWa(e.target.checked)} />
              WhatsApp
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: '0.84rem' }}>
              <input type="checkbox" checked={sendChSms} onChange={(e) => setSendChSms(e.target.checked)} />
              SMS
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: '0.84rem', marginRight: 8 }}>
              <input
                type="checkbox"
                checked={smsBroadcastAll}
                onChange={(e) => setSmsBroadcastAll(e.target.checked)}
              />
              Broadcast All ({smsLogs?.contactsCount ?? 0})
            </label>
            <button
              className="btn btn-primary"
              onClick={async () => {
                try {
                  const channels = [
                    ...(sendChEmail ? (['EMAIL'] as const) : []),
                    ...(sendChWa ? (['WHATSAPP'] as const) : []),
                    ...(sendChSms ? (['SMS'] as const) : []),
                  ];
                  if (channels.length === 0) {
                    showError('Select Channel', 'Select at least one channel (Email, WhatsApp, or SMS).');
                    return;
                  }
                  const cleanPhone = smsPhoneOverride.trim();
                  const cleanEmail = smsEmailOverride.trim();
                  const cleanCand = smsTargetCand.trim();
                  const res = await apiFetch<{
                    queued: number;
                    candidateId?: string;
                    phone?: string;
                    email?: string;
                    channels?: string[];
                  }>(
                    '/api/notifications/send',
                    {
                      method: 'POST',
                      body: JSON.stringify({
                        candidateId: smsBroadcastAll || (!cleanCand && (cleanPhone || cleanEmail)) ? undefined : (cleanCand || undefined),
                        phone: !smsBroadcastAll && cleanPhone ? cleanPhone : undefined,
                        email: !smsBroadcastAll && cleanEmail ? cleanEmail : undefined,
                        channels,
                        broadcastAll: smsBroadcastAll,
                        title: smsTitle,
                        message: smsMessage,
                      }),
                    },
                    auth?.token,
                  );
                  showSuccess(
                    'Notification Dispatched',
                    smsBroadcastAll
                      ? `Broadcast queued for ${res.queued} candidates via ${(res.channels ?? channels).join(', ')}.`
                      : `Queued via ${(res.channels ?? channels).join(' + ')} to ${[res.email, res.phone].filter(Boolean).join(' / ') || res.candidateId}.`,
                  );
                  setTimeout(() => void onRefresh(), 900);
                } catch (e) {
                  showError('Dispatch Failed', e);
                }
              }}
            >
              Send Multi-Channel Alert
            </button>
            <button className="btn" onClick={() => void onRefresh()}>
              Refresh Logs
            </button>
          </div>

          {Array.isArray(smsLogs?.jobs) && smsLogs.jobs.length > 0 && (
            <div className="table-wrap" style={{ maxHeight: 280, overflowY: 'auto' }}>
              <table>
                <thead>
                  <tr>
                    <th>Candidate</th>
                    <th>Phone &amp; Email</th>
                    <th>Type</th>
                    <th>SMS</th>
                    <th>WhatsApp</th>
                    <th>Email</th>
                    <th>Message</th>
                  </tr>
                </thead>
                <tbody>
                  {smsLogs.jobs.slice(0, 25).map((j: Record<string, any>) => (
                    <tr key={j.id}>
                      <td><strong>{j.candidate_id}</strong></td>
                      <td>
                        <div>{j.phone ?? '-'}</div>
                        <div className="text-xs text-slate-500">{j.email ?? '-'}</div>
                      </td>
                      <td>{j.event_type}</td>
                      <td><StatusBadge value={j.sms_status} /></td>
                      <td>{j.whatsapp_status && j.whatsapp_status !== 'NONE' ? <StatusBadge value={j.whatsapp_status} /> : '-'}</td>
                      <td>{j.email_status && j.email_status !== 'NONE' ? <StatusBadge value={j.email_status} /> : '-'}</td>
                      <td style={{ maxWidth: 300, fontSize: '0.8rem' }}>{j.message}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Security & Authentication Audit Log */}
      {isAdmin && (adminSection === 'all' || adminSection === 'audit') && (
        <div className="card">
          <div className="card-title">
            <span>Security &amp; Authentication Audit Log ({authAudit.length})</span>
            <button className="btn" style={{ minHeight: 28, padding: '2px 10px', fontSize: '0.76rem' }} onClick={() => void onRefresh()}>
              Refresh Audit
            </button>
          </div>
          <div className="table-wrap" style={{ maxHeight: 250, overflowY: 'auto' }}>
            <table>
              <thead>
                <tr>
                  <th>Time</th>
                  <th>User ID</th>
                  <th>Role</th>
                  <th>Event</th>
                  <th>IP</th>
                  <th>Detail</th>
                </tr>
              </thead>
              <tbody>
                {authAudit.map((ev) => (
                  <tr key={ev.id}>
                    <td className="text-xs text-slate-500">{new Date(ev.created_at).toLocaleString()}</td>
                    <td><code>{ev.user_id}</code></td>
                    <td>{ev.role ?? '-'}</td>
                    <td>
                      <StatusBadge value={ev.action === 'LOGIN_FAILED' ? 'FAILED' : 'VALID'} />{' '}
                      <span className="text-xs font-medium">{ev.action}</span>
                    </td>
                    <td className="text-xs">{ev.ip_address ?? '-'}</td>
                    <td className="text-xs text-slate-600">{ev.detail}</td>
                  </tr>
                ))}
                {authAudit.length === 0 && (
                  <tr><td colSpan={6} style={{ color: 'var(--muted)' }}>No authentication audit events recorded yet.</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </section>
  );
}
