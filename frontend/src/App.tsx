import React, { useEffect, useState } from 'react';
import { apiFetch, parseErrorMessage, type AuthState, type PopupState, type Role } from './types';
import { CandidatePortal } from './components/CandidatePortal';
import { AdminConsole } from './components/AdminConsole';
import { ReviewerPanel } from './components/ReviewerPanel';
import { PublicQrVerifier } from './components/PublicQrVerifier';
import { SimulatorLab } from './components/SimulatorLab';

const DEMO_USERS: Array<{ label: string; userId: string; role: Role }> = [
  { label: 'Candidate CAND-001 (Aarav Sharma)', userId: 'CAND-001', role: 'candidate' },
  { label: 'Candidate CAND-002 (Diya Nair · PwD)', userId: 'CAND-002', role: 'candidate' },
  { label: 'Controller of Examinations (Admin)', userId: 'admin-1', role: 'admin' },
  { label: 'Subject Expert / OMR Reviewer', userId: 'reviewer-1', role: 'reviewer' },
  { label: 'Recruiting Department (DEPT-01)', userId: 'DEPT-01', role: 'department' },
];

export function App() {
  const [auth, setAuth] = useState<AuthState | null>(null);
  const [tab, setTab] = useState<'candidate' | 'admin' | 'reviewer' | 'qr' | 'sim'>('candidate');
  const [clockInfo, setClockInfo] = useState<{ now: string; overridden: boolean } | null>(null);
  const [banner, setBanner] = useState<{ tone: 'info' | 'success' | 'error'; text: string } | null>(null);
  const [popup, setPopup] = useState<PopupState | null>(null);

  // Candidate state
  const [candId, setCandId] = useState('CAND-001');
  const [candApp, setCandApp] = useState<Record<string, any> | null>(null);
  const [paymentsData, setPaymentsData] = useState<Record<string, any> | null>(null);
  const [admitStatus, setAdmitStatus] = useState<Record<string, any> | null>(null);
  const [resultData, setResultData] = useState<Record<string, any> | null>(null);
  const [notifs, setNotifs] = useState<Array<Record<string, any>>>([]);
  const [photoPreviewUrl, setPhotoPreviewUrl] = useState<string | null>(null);

  // Admin state
  const [centres, setCentres] = useState<Array<Record<string, any>>>([]);
  const [allocations, setAllocations] = useState<Array<Record<string, any>>>([]);
  const [publishedKeys, setPublishedKeys] = useState<Array<Record<string, any>>>([]);
  const [notifStats, setNotifStats] = useState<Record<string, any> | null>(null);
  const [scoringStatus, setScoringStatus] = useState<Record<string, any> | null>(null);
  const [meritEntries, setMeritEntries] = useState<Array<Record<string, any>>>([]);
  const [deptDeliveries, setDeptDeliveries] = useState<Array<Record<string, any>>>([]);

  // Reviewer state
  const [reviewQueue, setReviewQueue] = useState<Array<Record<string, any>>>([]);
  const [reviewAlerts, setReviewAlerts] = useState<Array<Record<string, any>>>([]);
  const [objections, setObjections] = useState<Array<Record<string, any>>>([]);

  // QR Verify jump
  const [qrPrefillToken, setQrPrefillToken] = useState('');

  // Simulator state
  const [faults, setFaults] = useState<Record<string, any> | null>(null);
  const [simStats, setSimStats] = useState<Record<string, any> | null>(null);

  function showSuccess(title: string, message: string, detail?: string) {
    setPopup({ open: true, tone: 'success', title, message, detail });
    setBanner({ tone: 'success', text: `${title}: ${message}` });
  }

  function showError(title: string, err: unknown) {
    const msg = parseErrorMessage(err instanceof Error ? err.message : String(err));
    setPopup({ open: true, tone: 'error', title, message: msg });
    setBanner({ tone: 'error', text: `${title} — ${msg}` });
  }

  async function refreshClock() {
    const res = (await fetch('/api/system/clock').then((r) => r.json())) as {
      now: string;
      overridden: boolean;
    };
    setClockInfo(res);
  }

  async function loadCandidateView(targetCandId = candId, overrideToken?: string) {
    const tok = overrideToken ?? auth?.token;
    try {
      const pubSummary = (await fetch(`/api/results/status/summary?candidateId=${encodeURIComponent(targetCandId)}`).then((r) => r.json())) as {
        published: boolean;
        candidateHasResult?: boolean;
        scheduledAt?: string | null;
      };
      const [app, pay, adm, res, nf] = await Promise.all([
        apiFetch(`/api/applications/${targetCandId}`, {}, tok).catch(() => null),
        apiFetch(`/api/payments/candidate/${targetCandId}`, {}, tok).catch(() => null),
        apiFetch(`/api/admit-cards/${targetCandId}/status`, {}, tok).catch(() => null),
        pubSummary.published && pubSummary.candidateHasResult
          ? apiFetch(`/api/results/${targetCandId}`, {}, tok).catch(() => ({ published: false, error: 'Result unavailable' }))
          : Promise.resolve({
              published: false,
              scheduledAt: pubSummary.scheduledAt ?? null,
              error: pubSummary.published ? 'No exam sheet scored for this candidate' : 'Results are not yet published',
            }),
        apiFetch(`/api/notifications/${targetCandId}`, {}, tok).catch(() => ({ notifications: [] })),
      ]);

      setCandApp(app as Record<string, any> | null);
      setPaymentsData(pay as Record<string, any> | null);
      setAdmitStatus(adm as Record<string, any> | null);
      setResultData(res as Record<string, any> | null);
      setNotifs(((nf as { notifications: Array<Record<string, any>> })?.notifications) ?? []);

      if (app && tok) {
        const pRes = await fetch(`/api/applications/${targetCandId}/photo?t=${Date.now()}`, {
          headers: { authorization: `Bearer ${tok}` },
        }).catch(() => null);
        if (pRes?.ok) {
          const blob = await pRes.blob();
          setPhotoPreviewUrl((prev) => {
            if (prev) URL.revokeObjectURL(prev);
            return URL.createObjectURL(blob);
          });
        } else {
          setPhotoPreviewUrl(null);
        }
      } else {
        setPhotoPreviewUrl(null);
      }
    } catch (err) {
      showError('Failed to Load Candidate Workspace', err);
    }
  }

  async function loadAdminView(overrideToken?: string, overrideRole: Role = auth?.role ?? 'admin') {
    const tok = overrideToken ?? auth?.token;
    const isAdmin = overrideRole === 'admin';
    try {
      const [c, al, ks, ns, ss, m, d] = await Promise.all([
        apiFetch('/api/centres', {}, tok),
        isAdmin ? apiFetch('/api/allocations', {}, tok).catch(() => ({ allocations: [] })) : Promise.resolve({ allocations: [] }),
        isAdmin ? apiFetch('/api/keys', {}, tok).catch(() => ({ keys: [] })) : Promise.resolve({ keys: [] }),
        isAdmin ? apiFetch('/api/notifications/stats', {}, tok).catch(() => null) : Promise.resolve(null),
        isAdmin ? apiFetch('/api/scoring/status', {}, tok).catch(() => null) : Promise.resolve(null),
        apiFetch('/api/merit', {}, tok).catch(() => ({ entries: [] })),
        apiFetch('/api/departments', {}, tok).catch(() => ({ deliveries: [] })),
      ]);
      setCentres((c as { centres: Array<Record<string, any>> }).centres ?? []);
      setAllocations((al as { allocations: Array<Record<string, any>> }).allocations ?? []);
      setPublishedKeys((ks as { keys: Array<Record<string, any>> }).keys ?? []);
      setNotifStats(ns as Record<string, any> | null);
      setScoringStatus(ss as Record<string, any> | null);
      setMeritEntries((m as { entries: Array<Record<string, any>> }).entries ?? []);
      setDeptDeliveries((d as { deliveries: Array<Record<string, any>> }).deliveries ?? []);
      await refreshClock();
    } catch (err) {
      showError('Admin Refresh Failed', err);
    }
  }

  async function loadReviewerView(overrideToken?: string) {
    const tok = overrideToken ?? auth?.token;
    try {
      const [q, o] = await Promise.all([
        apiFetch('/api/reviews/queue', {}, tok),
        apiFetch('/api/objections', {}, tok),
      ]);
      setReviewQueue((q as { queue: Array<Record<string, any>> }).queue ?? []);
      setReviewAlerts((q as { alerts: Array<Record<string, any>> }).alerts ?? []);
      setObjections((o as { objections: Array<Record<string, any>> }).objections ?? []);
    } catch (err) {
      showError('Reviewer Refresh Failed', err);
    }
  }

  async function loadFaults() {
    const [f, payS, smsS, waS, deptS] = await Promise.all([
      fetch('/sim/faults').then((r) => r.json()),
      fetch('/sim/payment/stats').then((r) => r.json()),
      fetch('/sim/sms/stats').then((r) => r.json()),
      fetch('/sim/whatsapp/stats').then((r) => r.json()),
      fetch('/sim/departments/DEPT-01/received').then((r) => r.json()),
    ]);
    setFaults(f as Record<string, any>);
    setSimStats({ payment: payS, sms: smsS, whatsapp: waS, dept01: deptS });
  }

  async function loginAs(userId: string, role: Role, autoLoad = true) {
    const res = (await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ userId, role }),
    }).then((r) => r.json())) as { token: string };
    setAuth({ token: res.token, userId, role });
    if (role === 'candidate') {
      setCandId(userId);
      setTab('candidate');
      if (autoLoad) await loadCandidateView(userId, res.token);
    } else if (role === 'admin') {
      setTab('admin');
      if (autoLoad) await loadAdminView(res.token, 'admin');
    } else if (role === 'department') {
      setTab('admin');
      if (autoLoad) await loadAdminView(res.token, 'department');
    } else if (role === 'reviewer') {
      setTab('reviewer');
      if (autoLoad) await loadReviewerView(res.token);
    }
    setBanner({ tone: 'info', text: `Signed in as ${userId} (${role})` });
  }

  useEffect(() => {
    void loginAs('CAND-001', 'candidate', true);
    void refreshClock();
  }, []);

  return (
    <>
      <div className="gov-strip">
        <div className="gov-strip-inner">
          <span>Government Examination Portal · Saptagiri State Recruitment Board (3,200 Posts)</span>
          <span>
            Clock: <strong>{clockInfo ? new Date(clockInfo.now).toLocaleString() : '...'}</strong>{' '}
            {clockInfo?.overridden ? '(Simulated Time)' : '(Live IST)'}
          </span>
        </div>
      </div>

      <div className="app-shell">
        <header className="topbar">
          <div className="brand-wrap">
            <div className="brand-crest" aria-hidden="true">
              <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
                <path d="M12 2L3 7v6c0 5.55 3.84 10.74 9 12 5.16-1.26 9-6.45 9-12V7l-9-5z" />
                <path d="M9 12l2 2 4-4" />
              </svg>
            </div>
            <div>
              <h1 className="brand-title">
                ParikshaHub
                <span className="badge badge-info">2026 Cycle</span>
              </h1>
              <div className="brand-sub">
                End-to-End Examination, Allocation, OMR Scoring & Result Publication Portal
              </div>
            </div>
          </div>

          <div className="role-switcher">
            <label htmlFor="demo-login" style={{ fontSize: '0.82rem', fontWeight: 700, color: 'var(--muted)' }}>
              Active Account:
            </label>
            <select
              id="demo-login"
              value={auth ? `${auth.userId}:${auth.role}` : ''}
              onChange={(e) => {
                const [uid, r] = e.target.value.split(':') as [string, Role];
                void loginAs(uid, r);
              }}
              style={{ width: 'auto', minWidth: 230 }}
            >
              {!DEMO_USERS.some((u) => auth && u.userId === auth.userId && u.role === auth.role) && auth && (
                <option value={`${auth.userId}:${auth.role}`}>
                  {auth.userId} ({auth.role})
                </option>
              )}
              {DEMO_USERS.map((u) => (
                <option key={u.userId} value={`${u.userId}:${u.role}`}>
                  {u.label}
                </option>
              ))}
            </select>
          </div>
        </header>

        <nav className="tabs" aria-label="Portal Sections">
          {(
            [
              ['candidate', 'Candidate Portal'],
              ['admin', 'Controller / Admin'],
              ['reviewer', 'OMR & Objection Review'],
              ['qr', 'Public QR & Selection Verify'],
              ['sim', 'Simulators & Fault Lab'],
            ] as const
          ).map(([k, label]) => (
            <button
              key={k}
              className={`tab-btn ${tab === k ? 'active' : ''}`}
              onClick={() => {
                if (k === 'candidate') {
                  if (auth?.role !== 'candidate') {
                    void loginAs(candId || 'CAND-001', 'candidate', true);
                  } else {
                    setTab('candidate');
                    void loadCandidateView();
                  }
                } else if (k === 'admin') {
                  if (auth?.role !== 'admin') {
                    void loginAs('admin-1', 'admin', true);
                  } else {
                    setTab('admin');
                    void loadAdminView();
                  }
                } else if (k === 'reviewer') {
                  if (auth?.role !== 'reviewer' && auth?.role !== 'admin') {
                    void loginAs('reviewer-1', 'reviewer', true);
                  } else {
                    setTab('reviewer');
                    void loadReviewerView();
                  }
                } else {
                  setTab(k);
                  if (k === 'sim') void loadFaults();
                }
              }}
            >
              {label}
            </button>
          ))}
        </nav>

        {banner && (
          <div className={`status-banner ${banner.tone}`} role="status">
            <div className="status-banner-text">{banner.text}</div>
            <button className="status-dismiss-btn" onClick={() => setBanner(null)}>
              Dismiss
            </button>
          </div>
        )}

        {tab === 'candidate' && (
          <CandidatePortal
            auth={auth}
            candId={candId}
            setCandId={setCandId}
            candApp={candApp}
            paymentsData={paymentsData}
            admitStatus={admitStatus}
            resultData={resultData}
            notifs={notifs}
            photoPreviewUrl={photoPreviewUrl}
            onSwitchCandidate={async (id) => {
              await loginAs(id, 'candidate', true);
            }}
            onRefresh={loadCandidateView}
            onRegistered={async (id, tok) => {
              setAuth({ token: tok, userId: id, role: 'candidate' });
              await loadCandidateView(id, tok);
            }}
            onVerifyQrJump={(tok) => {
              setQrPrefillToken(tok);
              setTab('qr');
            }}
            showSuccess={showSuccess}
            showError={showError}
          />
        )}

        {tab === 'admin' && (
          <AdminConsole
            auth={auth}
            centres={centres}
            allocations={allocations}
            publishedKeys={publishedKeys}
            notifStats={notifStats}
            scoringStatus={scoringStatus}
            meritEntries={meritEntries}
            deptDeliveries={deptDeliveries}
            onSwitchToAdmin={() => loginAs('admin-1', 'admin', true)}
            onRefresh={() => loadAdminView()}
            onClockRefresh={refreshClock}
            showSuccess={showSuccess}
            showError={showError}
          />
        )}

        {tab === 'reviewer' && (
          <ReviewerPanel
            auth={auth}
            reviewQueue={reviewQueue}
            reviewAlerts={reviewAlerts}
            objections={objections}
            onRefresh={() => loadReviewerView()}
            showSuccess={showSuccess}
            showError={showError}
          />
        )}

        {tab === 'qr' && <PublicQrVerifier initialToken={qrPrefillToken} />}

        {tab === 'sim' && (
          <SimulatorLab
            faults={faults}
            simStats={simStats}
            onRefresh={loadFaults}
            showSuccess={showSuccess}
            showError={showError}
          />
        )}
      </div>

      {popup?.open && (
        <div className="modal-backdrop" onClick={() => setPopup(null)} role="dialog" aria-modal="true">
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div className={`modal-icon ${popup.tone}`}>
              {popup.tone === 'success' ? '✓' : popup.tone === 'error' ? '!' : 'i'}
            </div>
            <h3 className="modal-title">{popup.title}</h3>
            <p className="modal-msg">{popup.message}</p>
            {popup.detail && (
              <div
                style={{
                  fontSize: '0.82rem',
                  background: 'var(--surface-alt)',
                  padding: '8px 10px',
                  borderRadius: 8,
                  border: '1px solid var(--border)',
                  marginBottom: 16,
                }}
              >
                {popup.detail}
              </div>
            )}
            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
              <button className="btn btn-primary" onClick={() => setPopup(null)}>
                OK, Got it
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
