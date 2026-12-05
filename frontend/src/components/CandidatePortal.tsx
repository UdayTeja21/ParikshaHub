import React, { useState } from 'react';
import { apiFetch, StatusBadge, type AuthState } from '../types';

interface CandidatePortalProps {
  auth: AuthState | null;
  candId: string;
  setCandId: (id: string) => void;
  candApp: Record<string, any> | null;
  paymentsData: Record<string, any> | null;
  admitStatus: Record<string, any> | null;
  resultData: Record<string, any> | null;
  notifs: Array<Record<string, any>>;
  photoPreviewUrl: string | null;
  onSwitchCandidate: (id: string) => Promise<void>;
  onRefresh: (id?: string, token?: string) => Promise<void>;
  onRegistered: (id: string, token: string) => Promise<void>;
  onVerifyQrJump: (qrToken: string) => void;
  showSuccess: (title: string, msg: string, detail?: string) => void;
  showError: (title: string, err: unknown) => void;
}

export function CandidatePortal({
  auth,
  candId,
  setCandId,
  candApp,
  paymentsData,
  admitStatus,
  resultData,
  notifs,
  photoPreviewUrl,
  onSwitchCandidate,
  onRefresh,
  onRegistered,
  onVerifyQrJump,
  showSuccess,
  showError,
}: CandidatePortalProps) {
  const [newCandId, setNewCandId] = useState('CAND-101');
  const [newCandName, setNewCandName] = useState('Rohan Verma');
  const [newCandPassword, setNewCandPassword] = useState('Cand@2026');
  const [newCandDob, setNewCandDob] = useState('1999-03-15');
  const [newCandPref1, setNewCandPref1] = useState('DIST-01');
  const [newCandPref2, setNewCandPref2] = useState('DIST-02');
  const [newCandPref3, setNewCandPref3] = useState('DIST-03');
  const [newCandGf, setNewCandGf] = useState(false);
  const [newCandScribe, setNewCandScribe] = useState(false);
  const [newCandWaived, setNewCandWaived] = useState(false);
  const [selectedPhotoBase64, setSelectedPhotoBase64] = useState<string | undefined>(undefined);
  const [selectedPhotoName, setSelectedPhotoName] = useState<string | null>(null);
  const [uploadingPhoto, setUploadingPhoto] = useState(false);

  const [objShift, setObjShift] = useState('SHIFT-1');
  const [objQ, setObjQ] = useState(1);
  const [objAns, setObjAns] = useState('B');
  const [objReason, setObjReason] = useState('Standard textbook answer');

  const latestCard = admitStatus?.latest;
  const cardHistory: Array<Record<string, any>> = admitStatus?.history ?? [];
  const latestResult = resultData?.latestRevision;
  const appSubmitted = Boolean(candApp);
  const feeSettled = candApp?.fee_status === 'PAID' || candApp?.fee_status === 'WAIVED';
  const cardReady = latestCard?.status === 'VALID';
  const resultPublished = Boolean(latestResult);

  async function readAndOptimizeImage(file: File): Promise<string> {
    const rawDataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result ?? ''));
      reader.onerror = () => reject(new Error('Failed to read image file'));
      reader.readAsDataURL(file);
    });

    // Resize oversized photos client-side while preserving small PNG/JPEG/SVG files verbatim
    if (file.size <= 1.5 * 1024 * 1024 || file.type === 'image/svg+xml') {
      return rawDataUrl.includes(',') ? rawDataUrl.split(',')[1] : rawDataUrl;
    }

    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Unsupported image format'));
      el.src = rawDataUrl;
    });

    const maxDim = 900;
    const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(img.width * scale));
    canvas.height = Math.max(1, Math.round(img.height * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return rawDataUrl.includes(',') ? rawDataUrl.split(',')[1] : rawDataUrl;
    }
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const compressedUrl = canvas.toDataURL('image/jpeg', 0.88);
    return compressedUrl.split(',')[1];
  }

  async function uploadPhotoToServer(photoBase64?: string, fileLabel?: string) {
    if (!auth?.token) {
      showError('Sign In Required', 'Sign in as the candidate (or Admin) before uploading a photo.');
      return;
    }
    setUploadingPhoto(true);
    try {
      const upd = await apiFetch<{ photo_version?: number; photo_object_key?: string }>(
        `/api/applications/${candId}/photo`,
        {
          method: 'PATCH',
          body: JSON.stringify(photoBase64 ? { photoBase64 } : {}),
        },
        auth.token,
      );
      await onRefresh(candId, auth.token);
      setTimeout(() => void onRefresh(candId, auth.token), 900);
      showSuccess(
        'Photo Uploaded Successfully',
        `${fileLabel ? `"${fileLabel}"` : 'New photo'} uploaded and saved for ${candId} (Photo v${upd.photo_version ?? 'next'}).`,
        cardReady
          ? 'Old admit card QR is now marked INVALID and priority-10 admit card PDF reissue has been queued.'
          : 'Your uploaded photo is now active in your candidate profile.',
      );
    } catch (e) {
      showError('Photo Upload Failed', e);
    } finally {
      setUploadingPhoto(false);
    }
  }

  async function handlePhotoFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const b64 = await readAndOptimizeImage(file);
      setSelectedPhotoBase64(b64);
      setSelectedPhotoName(file.name);

      if (appSubmitted && auth?.token) {
        await uploadPhotoToServer(b64, file.name);
      } else {
        showSuccess(
          'Photo Attached for Registration',
          `Selected "${file.name}". It will be uploaded automatically when you submit the registration form below.`,
        );
      }
    } catch (err) {
      showError('Invalid Image File', err);
    }
  }

  async function downloadAdmitPdf() {
    if (!auth?.token) return;
    if (latestCard?.status !== 'VALID') {
      showError(
        'Admit Card Not Ready',
        'No active VALID admit card exists yet for this candidate. Complete fee settlement, allocation, and admit card generation first.',
      );
      return;
    }
    const res = await fetch(`/api/admit-cards/${candId}/download?t=${Date.now()}`, {
      cache: 'no-store',
      headers: { authorization: `Bearer ${auth.token}` },
    });
    if (!res.ok) {
      showError('Admit Card Download Unavailable', await res.text());
      return;
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `admit-card-${candId}-v${latestCard.card_version ?? 1}.pdf`;
    a.click();
    URL.revokeObjectURL(url);
    showSuccess('Admit Card Downloaded', `PDF admit card v${latestCard.card_version ?? 1} for ${candId} saved.`);
  }

  return (
    <section className="stack">
      {/* Live 5-Step Progress Stepper */}
      <div className="stepper">
        <div className={`step-pill ${appSubmitted ? 'done' : 'current'}`}>
          <span className="step-num">{appSubmitted ? '✓' : '1'}</span>
          <span>Application</span>
        </div>
        <div className={`step-pill ${feeSettled ? 'done' : appSubmitted ? 'current' : ''}`}>
          <span className="step-num">{feeSettled ? '✓' : '2'}</span>
          <span>Exam Fee</span>
        </div>
        <div className={`step-pill ${cardReady ? 'done' : feeSettled ? 'current' : ''}`}>
          <span className="step-num">{cardReady ? '✓' : '3'}</span>
          <span>Admit Card</span>
        </div>
        <div className={`step-pill ${resultPublished ? 'done' : cardReady ? 'current' : ''}`}>
          <span className="step-num">{resultPublished ? '✓' : '4'}</span>
          <span>OMR & Scoring</span>
        </div>
        <div className={`step-pill ${resultPublished ? 'done' : ''}`}>
          <span className="step-num">{resultPublished ? '✓' : '5'}</span>
          <span>Final Result</span>
        </div>
      </div>

      {/* Guided Next-Step Guidance Banner */}
      <div
        style={{
          padding: '10px 14px',
          borderRadius: 10,
          background: 'var(--surface)',
          border: '1px solid var(--border)',
          fontSize: '0.86rem',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: 8,
        }}
      >
        <span>
          <strong>Next Recommended Step: </strong>
          {!appSubmitted
            ? 'Fill the "Register New Candidate Application" form below (with your password & photo) or load an existing Candidate ID.'
            : !feeSettled
              ? 'Click "Pay ₹500 Exam Fee" below to settle fees and unlock centre allocation.'
              : !cardReady
                ? 'Run Allocation & Admit Card Generation in Tab 2 (Controller / Admin), then refresh here to download your PDF.'
                : !resultPublished
                  ? 'Download your QR-signed E-Admit Card PDF! Next: Admin ingests OMR scans & publishes results.'
                  : 'Your scorecard is published! Check Marks Diff explanation or file an objection if needed.'}
        </span>
        <button className="btn" style={{ minHeight: 30, padding: '2px 10px', fontSize: '0.78rem' }} onClick={() => void onRefresh()}>
          Refresh Status
        </button>
      </div>

      {/* Candidate Workspace Card */}
      <div className="card">
        <div className="card-title">
          <span>Candidate Workspace — {candId}</span>
          {candApp ? <StatusBadge value={`FEE: ${candApp.fee_status}`} /> : <StatusBadge value="NOT REGISTERED" />}
        </div>

        <div className="form-grid" style={{ marginBottom: 12 }}>
          <div className="field">
            <label>Active Candidate ID</label>
            <input value={candId} onChange={(e) => setCandId(e.target.value)} placeholder="CAND-001" />
          </div>
          <div className="field">
            <label>Quick-Pick Demo Candidate</label>
            <select
              value={/^CAND-0(0[1-9]|10)$/.test(candId) ? candId : ''}
              onChange={(e) => {
                if (e.target.value) void onSwitchCandidate(e.target.value);
              }}
            >
              <option value="">-- Select seeded candidate --</option>
              {Array.from({ length: 10 }, (_, i) => `CAND-${String(i + 1).padStart(3, '0')}`).map((id) => (
                <option key={id} value={id}>
                  {id}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label>Upload New Photo (PNG/JPG)</label>
            <input type="file" accept="image/*" disabled={uploadingPhoto} onChange={(e) => void handlePhotoFileChange(e)} />
            {(uploadingPhoto || selectedPhotoName) && (
              <div style={{ fontSize: '0.75rem', marginTop: 4, color: uploadingPhoto ? 'var(--primary)' : 'var(--success, #15803d)' }}>
                {uploadingPhoto
                  ? 'Uploading photo to S3...'
                  : appSubmitted
                    ? `Uploaded: ${selectedPhotoName}`
                    : `Attached for registration: ${selectedPhotoName}`}
              </div>
            )}
          </div>
        </div>

        <div className="btn-row" style={{ marginBottom: 16 }}>
          <button className="btn" onClick={() => void onSwitchCandidate(candId)}>
            Load Candidate
          </button>
          <button
            className="btn btn-primary"
            onClick={async () => {
              try {
                const init = await apiFetch<{ order?: { id: string }; status?: string; feeStatus?: string; gatewayTimedOut?: boolean }>(
                  '/api/payments/fee/initiate',
                  {
                    method: 'POST',
                    headers: { 'idempotency-key': `ui-fee-${candId}` },
                    body: JSON.stringify({ candidateId: candId }),
                  },
                  auth?.token,
                );
                if (init.status === 'ALREADY_SETTLED') {
                  showSuccess('Fee Already Settled', `Exam fee for ${candId} is already settled (${init.feeStatus}).`);
                  return;
                }
                if (init.order?.id) {
                  await fetch(`/sim/payment/orders/${init.order.id}/trigger-callback`, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ status: 'SUCCESS' }),
                  });
                  // Also reconcile in case timeout occurred
                  await apiFetch(`/api/payments/${init.order.id}/reconcile`, { method: 'POST' }, auth?.token).catch(() => {});
                }
                await onRefresh();
                showSuccess(
                  'Successfully Paid ₹500',
                  `Exam fee payment confirmed for ${candId}.`,
                  init.order?.id ? `Order ID: ${init.order.id}${init.gatewayTimedOut ? ' (Reconciled after gateway timeout)' : ''}` : undefined,
                );
              } catch (e) {
                showError('Fee Payment Failed', e);
              }
            }}
          >
            {feeSettled ? `Fee Settled (${candApp?.fee_status})` : 'Pay ₹500 Exam Fee'}
          </button>
          <button
            className="btn"
            disabled={uploadingPhoto}
            onClick={() => void uploadPhotoToServer(selectedPhotoBase64, selectedPhotoName ?? undefined)}
          >
            {uploadingPhoto ? 'Uploading Photo...' : 'Update Photo (Urgent Reissue)'}
          </button>
          <button className="btn btn-success" onClick={() => void downloadAdmitPdf()}>
            Download Admit Card PDF
          </button>
        </div>

        <div className="grid-4">
          <div className="kpi-card" style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
            {photoPreviewUrl && (
              <img
                src={photoPreviewUrl}
                alt={`${candId} photo`}
                style={{
                  width: 54,
                  height: 64,
                  objectFit: 'cover',
                  borderRadius: 8,
                  border: '1px solid var(--border-strong)',
                  flexShrink: 0,
                }}
              />
            )}
            <div style={{ minWidth: 0 }}>
              <div className="kpi-label">Applicant Details</div>
              <div className="kpi-value">{candApp ? candApp.name : 'Not Registered'}</div>
              <div style={{ fontSize: '0.8rem', color: 'var(--muted)', marginTop: 4 }}>
                {candApp ? `DOB: ${candApp.dob} · Photo v${candApp.photo_version ?? 1}` : 'Register below'}
              </div>
            </div>
          </div>

          <div className="kpi-card">
            <div className="kpi-label">Admit Card Status</div>
            <div className="kpi-value">
              {latestCard ? <StatusBadge value={latestCard.status} /> : <StatusBadge value={admitStatus?.status ?? 'PENDING'} />}
            </div>
            <div style={{ fontSize: '0.8rem', color: 'var(--muted)', marginTop: 6 }}>
              {latestCard ? `${latestCard.roll_number} (v${latestCard.card_version}) · ${latestCard.centre_name}` : 'Awaiting allocation'}
            </div>
          </div>

          <div className="kpi-card">
            <div className="kpi-label">Exam Result</div>
            <div className="kpi-value">{latestResult ? `${latestResult.normalised_score} pts` : 'Not Published'}</div>
            <div style={{ fontSize: '0.8rem', color: 'var(--muted)', marginTop: 4 }}>
              {latestResult
                ? `Rank #${latestResult.rank} · Rev ${latestResult.revision_number} · ${latestResult.selection_status ?? 'WAITLISTED'}`
                : String(resultData?.error ?? 'Awaiting result publication')}
            </div>
          </div>

          <div className="kpi-card">
            <div className="kpi-label">Notifications & Refunds</div>
            <div className="kpi-value">{notifs.length} Alerts</div>
            <div style={{ fontSize: '0.8rem', color: 'var(--muted)', marginTop: 4 }}>
              Refunds: {paymentsData?.refunds?.length ?? 0} · {notifs[0] ? `Latest: ${notifs[0].channel}` : 'None yet'}
            </div>
          </div>
        </div>

        {/* Admit Card Versions History */}
        {cardHistory.length > 0 && (
          <div style={{ marginTop: 14 }}>
            <strong style={{ fontSize: '0.84rem' }}>Admit Card Version History (Older versions automatically marked INVALID):</strong>
            <div className="table-wrap" style={{ marginTop: 6 }}>
              <table>
                <thead>
                  <tr>
                    <th>Version</th>
                    <th>Roll #</th>
                    <th>Centre</th>
                    <th>Shift</th>
                    <th>Status</th>
                    <th>Verify</th>
                  </tr>
                </thead>
                <tbody>
                  {cardHistory.map((c) => (
                    <tr key={c.card_version}>
                      <td>v{c.card_version}</td>
                      <td>{c.roll_number}</td>
                      <td>{c.centre_id}</td>
                      <td>{c.shift_id}</td>
                      <td>
                        <StatusBadge value={c.status} />{' '}
                        {c.invalidation_reason && <span style={{ fontSize: '0.75rem', color: 'var(--muted)' }}>({c.invalidation_reason})</span>}
                      </td>
                      <td>
                        {c.qr_token && (
                          <button
                            className="btn"
                            style={{ minHeight: 28, padding: '2px 10px', fontSize: '0.76rem' }}
                            onClick={() => onVerifyQrJump(c.qr_token)}
                          >
                            Verify QR
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* SMS & WhatsApp Notifications Ledger */}
        <div style={{ marginTop: 14 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
            <strong style={{ fontSize: '0.84rem' }}>
              SMS &amp; WhatsApp Alert Inbox {candApp?.phone ? `(Phone: ${candApp.phone})` : ''}:
            </strong>
            {appSubmitted && (
              <button
                className="btn"
                style={{ minHeight: 28, padding: '2px 10px', fontSize: '0.78rem' }}
                onClick={async () => {
                  try {
                    await apiFetch(
                      `/api/notifications/${candId}/test-sms`,
                      {
                        method: 'POST',
                        body: JSON.stringify({
                          phone: candApp?.phone,
                          message: `ParikshaHub Reminder for ${candId}: Fee=${candApp?.fee_status}, Card=${latestCard?.status ?? 'PENDING'}.`,
                        }),
                      },
                      auth?.token,
                    );
                    showSuccess(
                      'SMS Dispatched',
                      `Queued live SMS notification to ${candApp?.phone ?? candId}. Checking delivery receipt...`,
                    );
                    setTimeout(() => void onRefresh(candId, auth?.token), 900);
                  } catch (e) {
                    showError('SMS Dispatch Failed', e);
                  }
                }}
              >
                Send Test SMS Alert
              </button>
            )}
          </div>
          {notifs.length > 0 ? (
            <div className="stack" style={{ marginTop: 6, gap: 6 }}>
              {notifs.map((n, idx) => (
                <div key={idx} className="list-item" style={{ padding: '8px 12px' }}>
                  <span style={{ fontSize: '0.84rem' }}>
                    <strong>{n.event_type}</strong> {n.phone ? `[${n.phone}]` : ''}: {n.message}
                  </span>
                  <div className="btn-row">
                    <StatusBadge value={n.channel} />
                    <StatusBadge value={n.delivery_status} />
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div style={{ fontSize: '0.8rem', color: 'var(--muted)', marginTop: 6 }}>
              No SMS/WhatsApp alerts sent yet. Click &ldquo;Send Test SMS Alert&rdquo; or generate an Admit Card.
            </div>
          )}
        </div>

        {Array.isArray(latestResult?.marks_diff) && latestResult.marks_diff.length > 0 && (
          <div style={{ marginTop: 14, padding: 12, borderRadius: 10, background: 'var(--primary-soft)', border: '1px solid #bfdbfe' }}>
            <strong style={{ fontSize: '0.88rem', color: 'var(--primary)' }}>
              Score Change Explanation (Provisional Key → Final Key):
            </strong>
            <ul style={{ margin: '6px 0 0', paddingLeft: 18, fontSize: '0.85rem' }}>
              {latestResult.marks_diff.map((d: string, i: number) => (
                <li key={i}>{d}</li>
              ))}
            </ul>
          </div>
        )}
      </div>

      {/* Registration & Objection Forms */}
      <div className="grid-2">
        <div className="card">
          <h3 className="card-title">Register New Candidate Application</h3>
          <p className="card-subtitle">Submit a new application with district preferences, accessibility accommodations, and photo.</p>
          <div className="form-grid">
            <div className="field">
              <label>New Candidate ID</label>
              <input value={newCandId} onChange={(e) => setNewCandId(e.target.value)} />
            </div>
            <div className="field">
              <label>Full Name</label>
              <input value={newCandName} onChange={(e) => setNewCandName(e.target.value)} />
            </div>
            <div className="field">
              <label>Account Password (min 6 chars)</label>
              <input type="password" value={newCandPassword} onChange={(e) => setNewCandPassword(e.target.value)} />
            </div>
            <div className="field">
              <label>Date of Birth</label>
              <input value={newCandDob} onChange={(e) => setNewCandDob(e.target.value)} />
            </div>
            <div className="field">
              <label>District Pref 1</label>
              <select value={newCandPref1} onChange={(e) => setNewCandPref1(e.target.value)}>
                {Array.from({ length: 30 }, (_, i) => `DIST-${String(i + 1).padStart(2, '0')}`).map((d) => (
                  <option key={d} value={d}>{d}</option>
                ))}
              </select>
            </div>
            <div className="field">
              <label>District Pref 2</label>
              <select value={newCandPref2} onChange={(e) => setNewCandPref2(e.target.value)}>
                {Array.from({ length: 30 }, (_, i) => `DIST-${String(i + 1).padStart(2, '0')}`).map((d) => (
                  <option key={d} value={d}>{d}</option>
                ))}
              </select>
            </div>
            <div className="field">
              <label>District Pref 3</label>
              <select value={newCandPref3} onChange={(e) => setNewCandPref3(e.target.value)}>
                {Array.from({ length: 30 }, (_, i) => `DIST-${String(i + 1).padStart(2, '0')}`).map((d) => (
                  <option key={d} value={d}>{d}</option>
                ))}
              </select>
            </div>
          </div>
          <div className="checkbox-row" style={{ marginTop: 10 }}>
            <label><input type="checkbox" checked={newCandGf} onChange={(e) => setNewCandGf(e.target.checked)} /> Ground Floor Seat</label>
            <label><input type="checkbox" checked={newCandScribe} onChange={(e) => setNewCandScribe(e.target.checked)} /> Scribe Required</label>
            <label><input type="checkbox" checked={newCandWaived} onChange={(e) => setNewCandWaived(e.target.checked)} /> Eligible for Fee Waiver</label>
          </div>
          <div className="btn-row" style={{ marginTop: 12 }}>
            <button
              className="btn btn-primary"
              onClick={async () => {
                try {
                  const targetId = newCandId.trim();
                  let token = '';
                  const regResp = await fetch('/api/auth/register', {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({
                      candidateId: targetId,
                      name: newCandName,
                      password: newCandPassword,
                    }),
                  });
                  if (regResp.ok) {
                    token = ((await regResp.json()) as { token: string }).token;
                  } else if (regResp.status === 409) {
                    const loginJson = await apiFetch<{ token: string }>('/api/auth/login', {
                      method: 'POST',
                      body: JSON.stringify({ userId: targetId, password: newCandPassword, role: 'candidate' }),
                    });
                    token = loginJson.token;
                  } else {
                    throw new Error(await regResp.text());
                  }

                  const created = await apiFetch<{ id: string }>(
                    '/api/applications',
                    {
                      method: 'POST',
                      body: JSON.stringify({
                        candidateId: targetId,
                        name: newCandName,
                        dob: newCandDob,
                        phone: '9999988888',
                        email: `${targetId.toLowerCase()}@example.com`,
                        districtPrefs: [newCandPref1, newCandPref2, newCandPref3],
                        needsGroundFloor: newCandGf,
                        needsScribe: newCandScribe,
                        feeWaived: newCandWaived,
                        photoBase64: selectedPhotoBase64,
                      }),
                    },
                    token,
                  );
                  setCandId(targetId);
                  await onRegistered(targetId, token);
                  showSuccess(
                    'Account & Application Registered',
                    `Account and application ${created.id} registered for ${newCandName}.`,
                    newCandWaived ? 'Fee Status: WAIVED (Ready for Allocation)' : 'Next Step: Click "Pay ₹500 Exam Fee" above.',
                  );
                } catch (e) {
                  showError('Application Submission Failed', e);
                }
              }}
            >
              Create Account & Submit Application
            </button>
          </div>
        </div>

        <div className="card">
          <h3 className="card-title">File Answer Key Objection (₹100)</h3>
          <p className="card-subtitle">Challenge a provisional key question. Fee is automatically refunded once if upheld.</p>
          <div className="form-grid">
            <div className="field">
              <label>Shift</label>
              <select value={objShift} onChange={(e) => setObjShift(e.target.value)}>
                <option value="SHIFT-1">SHIFT-1</option>
                <option value="SHIFT-2">SHIFT-2</option>
                <option value="SHIFT-3">SHIFT-3</option>
              </select>
            </div>
            <div className="field">
              <label>Question #</label>
              <input type="number" min={1} max={150} value={objQ} onChange={(e) => setObjQ(Number(e.target.value))} />
            </div>
            <div className="field">
              <label>Claimed Answer</label>
              <select value={objAns} onChange={(e) => setObjAns(e.target.value)}>
                <option value="A">Option A</option>
                <option value="B">Option B</option>
                <option value="C">Option C</option>
                <option value="D">Option D</option>
              </select>
            </div>
            <div className="field">
              <label>Justification</label>
              <input value={objReason} onChange={(e) => setObjReason(e.target.value)} />
            </div>
          </div>
          <div className="btn-row" style={{ marginTop: 14 }}>
            <button
              className="btn btn-primary"
              onClick={async () => {
                try {
                  const res = await apiFetch<{ objection?: { id: string }; duplicateIgnored?: boolean }>(
                    '/api/objections',
                    {
                      method: 'POST',
                      body: JSON.stringify({
                        candidateId: candId,
                        shiftId: objShift,
                        questionNumber: objQ,
                        claimedAnswer: objAns,
                        reason: objReason,
                      }),
                    },
                    auth?.token,
                  );
                  await onRefresh();
                  showSuccess(
                    res.duplicateIgnored ? 'Objection Already Filed' : 'Objection Paid & Filed (₹100)',
                    `Objection ${res.objection?.id ?? ''} for ${objShift} Q${objQ} is queued for Subject Expert review.`,
                  );
                } catch (e) {
                  showError('Objection Submission Failed', e);
                }
              }}
            >
              Submit & Pay ₹100
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}
