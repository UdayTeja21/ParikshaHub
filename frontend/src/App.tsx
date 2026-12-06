import React, { useEffect, useState } from 'react';
import {
  Activity,
  ArrowLeft,
  Clock,
  FileCheck2,
  KeyRound,
  LogOut,
  QrCode,
  RefreshCw,
  ShieldCheck,
  UserCheck,
  X,
} from 'lucide-react';
import {
  apiFetch,
  DEMO_PASSWORDS,
  parseErrorMessage,
  type AuthState,
  type PopupState,
  type Role,
  type SystemTelemetry,
} from './types';
import { AuthGateway } from './components/AuthGateway';
import { CandidatePortal } from './components/CandidatePortal';
import { AdminConsole } from './components/AdminConsole';
import { ReviewerPanel } from './components/ReviewerPanel';
import { PublicQrVerifier } from './components/PublicQrVerifier';
import { SimulatorLab } from './components/SimulatorLab';

export interface SavedCandidateEntry {
  userId: string;
  name: string;
  password: string;
}

const DEMO_USERS: Array<{ label: string; userId: string; role: Role }> = [
  { label: 'Candidate CAND-001 (Aarav Sharma)', userId: 'CAND-001', role: 'candidate' },
  { label: 'Candidate CAND-002 (Diya Nair · PwD)', userId: 'CAND-002', role: 'candidate' },
  { label: 'Controller of Examinations (admin-1)', userId: 'admin-1', role: 'admin' },
  { label: 'Subject Expert / OMR Reviewer (reviewer-1)', userId: 'reviewer-1', role: 'reviewer' },
  { label: 'Recruiting Department (DEPT-01)', userId: 'DEPT-01', role: 'department' },
];

export function App() {
  const [auth, setAuth] = useState<AuthState | null>(null);
  const [publicQrMode, setPublicQrMode] = useState(false);
  const [savedCandidates, setSavedCandidates] = useState<SavedCandidateEntry[]>(() => {
    try {
      const raw = localStorage.getItem('pariksha_saved_candidates');
      return raw ? (JSON.parse(raw) as SavedCandidateEntry[]) : [];
    } catch {
      return [];
    }
  });
  const [tab, setTab] = useState<'candidate' | 'admin' | 'reviewer' | 'qr' | 'sim'>('candidate');
  const [clockInfo, setClockInfo] = useState<{ now: string; overridden: boolean } | null>(null);
  const [banner, setBanner] = useState<{ tone: 'info' | 'success' | 'error'; text: string } | null>(null);
  const [popup, setPopup] = useState<PopupState | null>(null);
  const [autoRefresh, setAutoRefresh] = useState(false);

  // Credential Sign-In Modal state (for switching users while logged in)
  const [loginModalOpen, setLoginModalOpen] = useState(false);
  const [loginUserId, setLoginUserId] = useState('');
  const [loginPassword, setLoginPassword] = useState('');

  // Candidate state
  const [candId, setCandId] = useState('CAND-001');
  const [candApp, setCandApp] = useState<Record<string, any> | null>(null);
  const [paymentsData, setPaymentsData] = useState<Record<string, any> | null>(null);
  const [admitStatus, setAdmitStatus] = useState<Record<string, any> | null>(null);
  const [resultData, setResultData] = useState<Record<string, any> | null>(null);
  const [notifs, setNotifs] = useState<Array<Record<string, any>>>([]);
  const [photoPreviewUrl, setPhotoPreviewUrl] = useState<string | null>(null);

  // Admin state (100% live API data)
  const [centres, setCentres] = useState<Array<Record<string, any>>>([]);
  const [applications, setApplications] = useState<Array<Record<string, any>>>([]);
  const [allocations, setAllocations] = useState<Array<Record<string, any>>>([]);
  const [publishedKeys, setPublishedKeys] = useState<Array<Record<string, any>>>([]);
  const [notifStats, setNotifStats] = useState<Record<string, any> | null>(null);
  const [scoringStatus, setScoringStatus] = useState<Record<string, any> | null>(null);
  const [meritEntries, setMeritEntries] = useState<Array<Record<string, any>>>([]);
  const [departments, setDepartments] = useState<Array<Record<string, any>>>([]);
  const [deptDeliveries, setDeptDeliveries] = useState<Array<Record<string, any>>>([]);
  const [telemetry, setTelemetry] = useState<SystemTelemetry | null>(null);
  const [smsLogs, setSmsLogs] = useState<Record<string, any> | null>(null);
  const [authAudit, setAuthAudit] = useState<Array<Record<string, any>>>([]);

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
    try {
      const res = (await fetch('/api/system/clock').then((r) => r.json())) as {
        now: string;
        overridden: boolean;
      };
      setClockInfo(res);
    } catch {
      // ignore transient startup poll
    }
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
      const [c, apps, al, ks, ns, ss, m, d, tel, sl, aud] = await Promise.all([
        apiFetch('/api/centres', {}, tok),
        isAdmin ? apiFetch('/api/applications', {}, tok).catch(() => ({ applications: [] })) : Promise.resolve({ applications: [] }),
        isAdmin ? apiFetch('/api/allocations', {}, tok).catch(() => ({ allocations: [] })) : Promise.resolve({ allocations: [] }),
        isAdmin ? apiFetch('/api/keys', {}, tok).catch(() => ({ keys: [] })) : Promise.resolve({ keys: [] }),
        isAdmin ? apiFetch('/api/notifications/stats', {}, tok).catch(() => null) : Promise.resolve(null),
        isAdmin ? apiFetch('/api/scoring/status', {}, tok).catch(() => null) : Promise.resolve(null),
        apiFetch('/api/merit', {}, tok).catch(() => ({ entries: [] })),
        apiFetch('/api/departments', {}, tok).catch(() => ({ departments: [], deliveries: [] })),
        isAdmin ? apiFetch<SystemTelemetry>('/api/system/telemetry', {}, tok).catch(() => null) : Promise.resolve(null),
        isAdmin ? apiFetch<Record<string, any>>('/api/notifications/logs/recent', {}, tok).catch(() => null) : Promise.resolve(null),
        isAdmin ? apiFetch<{ events: Array<Record<string, any>> }>('/api/auth/audit', {}, tok).catch(() => ({ events: [] })) : Promise.resolve({ events: [] }),
      ]);
      setCentres((c as { centres: Array<Record<string, any>> }).centres ?? []);
      setApplications((apps as { applications: Array<Record<string, any>> }).applications ?? []);
      setAllocations((al as { allocations: Array<Record<string, any>> }).allocations ?? []);
      setPublishedKeys((ks as { keys: Array<Record<string, any>> }).keys ?? []);
      setNotifStats(ns as Record<string, any> | null);
      setScoringStatus(ss as Record<string, any> | null);
      setMeritEntries((m as { entries: Array<Record<string, any>> }).entries ?? []);
      setDepartments((d as { departments?: Array<Record<string, any>> }).departments ?? []);
      setDeptDeliveries((d as { deliveries?: Array<Record<string, any>> }).deliveries ?? []);
      setTelemetry(tel);
      setSmsLogs(sl);
      setAuthAudit(aud.events ?? []);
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
    try {
      const [f, payS, smsS, waS, emS, deptS] = await Promise.all([
        fetch('/sim/faults').then((r) => r.json()),
        fetch('/sim/payment/stats').then((r) => r.json()),
        fetch('/sim/sms/stats').then((r) => r.json()),
        fetch('/sim/whatsapp/stats').then((r) => r.json()),
        fetch('/sim/email/stats').then((r) => r.json()),
        fetch('/sim/departments/DEPT-01/received').then((r) => r.json()),
      ]);
      setFaults(f as Record<string, any>);
      setSimStats({ payment: payS, sms: smsS, whatsapp: waS, email: emS, dept01: deptS });
    } catch (err) {
      showError('Simulator Unavailable', err);
    }
  }

  async function loginWithCredentials(
    userId: string,
    password: string,
    expectedRole?: Role,
    autoLoad = true,
    turnstileToken?: string,
  ): Promise<boolean> {
    try {
      const data = await apiFetch<{
        token: string;
        user: { sub: string; role: Role; name?: string };
      }>('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ userId, password, role: expectedRole, turnstileToken }),
      });

      const nextAuth: AuthState = {
        token: data.token,
        userId: data.user.sub,
        role: data.user.role,
        name: data.user.name,
      };
      setAuth(nextAuth);
      setPublicQrMode(false);
      sessionStorage.setItem('pariksha_auth', JSON.stringify(nextAuth));

      if (nextAuth.role === 'candidate') {
        setCandId(nextAuth.userId);
        setTab('candidate');
        if (autoLoad) await loadCandidateView(nextAuth.userId, nextAuth.token);
      } else if (nextAuth.role === 'admin') {
        setTab('admin');
        if (autoLoad) await loadAdminView(nextAuth.token, 'admin');
      } else if (nextAuth.role === 'department') {
        setTab('admin');
        if (autoLoad) await loadAdminView(nextAuth.token, 'department');
      } else if (nextAuth.role === 'reviewer') {
        setTab('reviewer');
        if (autoLoad) await loadReviewerView(nextAuth.token);
      }
      setBanner({ tone: 'info', text: `Authenticated as ${nextAuth.name ?? nextAuth.userId} (${nextAuth.role})` });
      return true;
    } catch (err) {
      showError('Authentication Failed', err);
      return false;
    }
  }

  async function quickSwitchDemo(userId: string, role: Role, autoLoad = true) {
    const savedCand = role === 'candidate' ? savedCandidates.find((c) => c.userId === userId) : undefined;
    return loginWithCredentials(userId, savedCand?.password || DEMO_PASSWORDS[role], role, autoLoad);
  }

  function signOut() {
    setAuth(null);
    setAutoRefresh(false);
    setPublicQrMode(false);
    sessionStorage.removeItem('pariksha_auth');
    setCandApp(null);
    setPaymentsData(null);
    setAdmitStatus(null);
    setResultData(null);
    setNotifs([]);
    setPhotoPreviewUrl(null);
    setBanner({ tone: 'info', text: 'Signed out cleanly. Sign in again to access role-protected portals.' });
  }

  useEffect(() => {
    void refreshClock();
    const saved = sessionStorage.getItem('pariksha_auth');
    if (saved) {
      try {
        const parsed = JSON.parse(saved) as AuthState;
        if (parsed?.token && parsed?.userId && parsed?.role) {
          setAuth(parsed);
          if (parsed.role === 'candidate') {
            setCandId(parsed.userId);
            void loadCandidateView(parsed.userId, parsed.token);
          } else if (parsed.role === 'admin' || parsed.role === 'department') {
            setTab('admin');
            void loadAdminView(parsed.token, parsed.role);
          } else if (parsed.role === 'reviewer') {
            setTab('reviewer');
            void loadReviewerView(parsed.token);
          }
        }
      } catch {
        sessionStorage.removeItem('pariksha_auth');
      }
    }
  }, []);

  // Optional 5-second live polling loop for Admin / Reviewer real-time monitoring
  useEffect(() => {
    if (!autoRefresh || !auth) return;
    const timer = setInterval(() => {
      if (tab === 'admin') void loadAdminView();
      else if (tab === 'reviewer') void loadReviewerView();
      else if (tab === 'candidate') void loadCandidateView();
      else if (tab === 'sim') void loadFaults();
    }, 5000);
    return () => clearInterval(timer);
  }, [autoRefresh, auth, tab, candId]);

  const totalPosts = departments.reduce((acc, d) => acc + Number(d.posts_count ?? 0), 0);

  useEffect(() => {
    if (!banner) return;
    const t = setTimeout(() => setBanner(null), 5000);
    return () => clearTimeout(t);
  }, [banner]);

  const navItems: Array<{ id: 'candidate' | 'admin' | 'reviewer' | 'qr' | 'sim'; label: string; icon: React.ReactNode }> = [
    { id: 'candidate', label: 'Candidate', icon: <UserCheck className="w-3.5 h-3.5 shrink-0" /> },
    { id: 'admin', label: 'Controller', icon: <ShieldCheck className="w-3.5 h-3.5 shrink-0" /> },
    { id: 'reviewer', label: 'OMR Review', icon: <FileCheck2 className="w-3.5 h-3.5 shrink-0" /> },
    { id: 'qr', label: 'QR Verify', icon: <QrCode className="w-3.5 h-3.5 shrink-0" /> },
    { id: 'sim', label: 'Fault Lab', icon: <Activity className="w-3.5 h-3.5 shrink-0" /> },
  ];

  function handleNavClick(id: 'candidate' | 'admin' | 'reviewer' | 'qr' | 'sim') {
    if (!auth) return;
    if (id === 'candidate') {
      if (auth.role !== 'candidate') {
        void quickSwitchDemo(candId || 'CAND-001', 'candidate', true);
      } else {
        setTab('candidate');
        void loadCandidateView();
      }
    } else if (id === 'admin') {
      if (auth.role !== 'admin' && auth.role !== 'department') {
        void quickSwitchDemo('admin-1', 'admin', true);
      } else {
        setTab('admin');
        void loadAdminView();
      }
    } else if (id === 'reviewer') {
      if (auth.role !== 'reviewer' && auth.role !== 'admin') {
        void quickSwitchDemo('reviewer-1', 'reviewer', true);
      } else {
        setTab('reviewer');
        void loadReviewerView();
      }
    } else if (id === 'qr') {
      setTab('qr');
    } else if (id === 'sim') {
      setTab('sim');
      void loadFaults();
    }
  }

  return (
    <>
      {!auth && !publicQrMode ? (
        <AuthGateway
          clockNow={clockInfo?.now}
          clockOverridden={clockInfo?.overridden}
          onLogin={(uid, pw, r, ts) => loginWithCredentials(uid, pw, r, true, ts)}
          onRegistered={async (id, tok, name, pw) => {
            const nextAuth: AuthState = { token: tok, userId: id, role: 'candidate', name };
            setAuth(nextAuth);
            setPublicQrMode(false);
            setCandId(id);
            setTab('candidate');
            sessionStorage.setItem('pariksha_auth', JSON.stringify(nextAuth));
            setSavedCandidates((prev) => {
              const updated = [...prev.filter((c) => c.userId !== id), { userId: id, name, password: pw }];
              localStorage.setItem('pariksha_saved_candidates', JSON.stringify(updated));
              return updated;
            });
            await loadCandidateView(id, tok);
            setTimeout(() => void loadCandidateView(id, tok), 700);
          }}
          onOpenPublicQr={() => setPublicQrMode(true)}
          showSuccess={showSuccess}
          showError={showError}
        />
      ) : !auth && publicQrMode ? (
        <div className="min-h-screen bg-slate-50">
          <header className="sticky top-0 z-40 bg-white/85 backdrop-blur-xl border-b border-slate-200/80">
            <div className="max-w-[1380px] mx-auto px-4 sm:px-6 h-16 flex items-center justify-between gap-3">
              <div className="flex items-center gap-3 min-w-0">
                <div className="brand-crest w-9 h-9 rounded-xl" aria-hidden="true">
                  <ShieldCheck className="w-5 h-5" />
                </div>
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="font-bold text-slate-900 tracking-tight">ParikshaHub</span>
                    <span className="badge badge-info">Public QR Portal</span>
                  </div>
                  <p className="text-xs text-slate-500 truncate hidden sm:block">
                    Saptagiri State Recruitment Board · Instant HMAC-SHA256 Verification
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-2.5">
                {clockInfo && (
                  <span
                    className={`hidden md:inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold border ${
                      clockInfo.overridden
                        ? 'bg-amber-50 text-amber-700 border-amber-200'
                        : 'bg-emerald-50 text-emerald-700 border-emerald-200'
                    }`}
                  >
                    <Clock className="w-3 h-3" />
                    {clockInfo.overridden ? 'Simulated Clock' : 'Live IST'}
                  </span>
                )}
                <button type="button" className="btn btn-primary" onClick={() => setPublicQrMode(false)}>
                  <ArrowLeft className="w-4 h-4" />
                  Back to Sign In
                </button>
              </div>
            </div>
          </header>
          <main className="app-shell">
            <PublicQrVerifier initialToken={qrPrefillToken} />
          </main>
        </div>
      ) : (
        auth && (
          <div className="min-h-screen bg-slate-50">
            <header className="sticky top-0 z-40 bg-white/85 backdrop-blur-xl border-b border-slate-200/80">
              <div className="max-w-[1440px] mx-auto px-4 sm:px-6 h-16 flex items-center justify-between gap-3">
                {/* Brand */}
                <div className="flex items-center gap-2.5 shrink-0">
                  <div className="brand-crest w-9 h-9 rounded-xl shrink-0" aria-hidden="true">
                    <ShieldCheck className="w-5 h-5" />
                  </div>
                  <div className="shrink-0">
                    <div className="flex items-center gap-2 whitespace-nowrap">
                      <span className="font-extrabold text-slate-900 tracking-tight text-base whitespace-nowrap">ParikshaHub</span>
                      <span className="badge badge-info hidden sm:inline-flex shrink-0 whitespace-nowrap">2026</span>
                    </div>
                    <p className="text-[11px] text-slate-500 whitespace-nowrap hidden 2xl:block">
                      Saptagiri Board{totalPosts > 0 ? ` · ${totalPosts.toLocaleString()} Posts` : ''}
                    </p>
                  </div>
                </div>

                {/* Inline Desktop Nav */}
                <nav className="hidden xl:flex items-center gap-1 p-1 rounded-xl bg-slate-100 border border-slate-200/70 shrink-0" aria-label="Portal Sections">
                  {navItems.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => handleNavClick(item.id)}
                      className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap shrink-0 transition-all cursor-pointer ${
                        tab === item.id
                          ? 'bg-white text-indigo-700 shadow-sm'
                          : 'text-slate-600 hover:text-slate-900 hover:bg-white/50'
                      }`}
                    >
                      {item.icon}
                      {item.label}
                    </button>
                  ))}
                </nav>

                {/* Right Controls */}
                <div className="flex items-center gap-2 shrink-0">
                  <span
                    className={`hidden 2xl:inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold border whitespace-nowrap shrink-0 ${
                      clockInfo?.overridden
                        ? 'bg-amber-50 text-amber-700 border-amber-200'
                        : 'bg-emerald-50 text-emerald-700 border-emerald-200'
                    }`}
                    title={clockInfo ? new Date(clockInfo.now).toLocaleString() : 'Server Clock'}
                  >
                    <Clock className="w-3 h-3 shrink-0" />
                    {clockInfo?.overridden ? 'Sim Clock' : 'Live IST'}
                  </span>

                  <select
                    id="demo-login"
                    aria-label="Switch Role"
                    value={`${auth.userId}:${auth.role}`}
                    onChange={(e) => {
                      if (!e.target.value) return;
                      const [uid, r] = e.target.value.split(':') as [string, Role];
                      void quickSwitchDemo(uid, r);
                    }}
                    className="w-[140px] sm:w-[175px] shrink-0 py-1.5 px-2.5 text-xs font-semibold rounded-lg bg-slate-50 border-slate-200"
                    style={{ minHeight: 36 }}
                  >
                    {!DEMO_USERS.some((u) => u.userId === auth.userId && u.role === auth.role) && (
                      <option value={`${auth.userId}:${auth.role}`}>
                        {auth.name ? `${auth.userId} (${auth.name})` : `${auth.userId} (${auth.role})`}
                      </option>
                    )}
                    {DEMO_USERS.map((u) => (
                      <option key={u.userId} value={`${u.userId}:${u.role}`}>
                        {u.label}
                      </option>
                    ))}
                    {savedCandidates.map((c) => (
                      <option key={c.userId} value={`${c.userId}:candidate`}>
                        Candidate {c.userId} ({c.name})
                      </option>
                    ))}
                  </select>

                  <button
                    type="button"
                    className={`btn whitespace-nowrap shrink-0 py-1.5 px-2.5 text-xs ${autoRefresh ? 'border-indigo-300 bg-indigo-50 text-indigo-700' : ''}`}
                    style={{ minHeight: 36 }}
                    onClick={() => setAutoRefresh((v) => !v)}
                    title="Toggle 5-second live polling"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 shrink-0 ${autoRefresh ? 'animate-spin text-indigo-600' : ''}`} />
                    <span className="hidden md:inline">{autoRefresh ? 'Live 5s' : 'Auto'}</span>
                  </button>

                  <button
                    type="button"
                    className="btn whitespace-nowrap shrink-0 py-1.5 px-2.5 text-xs"
                    style={{ minHeight: 36 }}
                    onClick={() => {
                      setLoginUserId('');
                      setLoginPassword('');
                      setLoginModalOpen(true);
                    }}
                    title="Switch Account"
                  >
                    <KeyRound className="w-3.5 h-3.5 shrink-0" />
                    <span className="hidden sm:inline">Switch</span>
                  </button>

                  <button
                    type="button"
                    className="btn whitespace-nowrap shrink-0 py-1.5 px-2.5 text-xs text-rose-600 hover:bg-rose-50 hover:border-rose-200"
                    style={{ minHeight: 36 }}
                    onClick={signOut}
                    title="Sign Out"
                  >
                    <LogOut className="w-3.5 h-3.5 shrink-0" />
                    <span className="hidden sm:inline">Sign Out</span>
                  </button>
                </div>
              </div>

              {/* Mobile / Tablet / Small Laptop Scrollable Tabs */}
              <div className="xl:hidden border-t border-slate-100 bg-white/95 px-4 py-2 overflow-x-auto">
                <div className="flex items-center gap-1.5 min-w-max">
                  {navItems.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => handleNavClick(item.id)}
                      className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap shrink-0 transition-all cursor-pointer ${
                        tab === item.id
                          ? 'bg-indigo-600 text-white shadow-sm'
                          : 'bg-slate-100 text-slate-600 hover:text-slate-900'
                      }`}
                    >
                      {item.icon}
                      {item.label}
                    </button>
                  ))}
                </div>
              </div>
            </header>

            <main className="app-shell">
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
                  savedCandidates={savedCandidates}
                  onSwitchCandidate={async (id) => {
                    await quickSwitchDemo(id, 'candidate', true);
                  }}
                  onRefresh={loadCandidateView}
                  onRegistered={async (id, tok, name, password) => {
                    const nextAuth: AuthState = { token: tok, userId: id, role: 'candidate', name };
                    setAuth(nextAuth);
                    sessionStorage.setItem('pariksha_auth', JSON.stringify(nextAuth));
                    setSavedCandidates((prev) => {
                      const updated = [...prev.filter((c) => c.userId !== id), { userId: id, name, password }];
                      localStorage.setItem('pariksha_saved_candidates', JSON.stringify(updated));
                      return updated;
                    });
                    await loadCandidateView(id, tok);
                    setTimeout(() => void loadCandidateView(id, tok), 700);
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
                  applications={applications}
                  allocations={allocations}
                  publishedKeys={publishedKeys}
                  notifStats={notifStats}
                  scoringStatus={scoringStatus}
                  meritEntries={meritEntries}
                  departments={departments}
                  deptDeliveries={deptDeliveries}
                  telemetry={telemetry}
                  smsLogs={smsLogs}
                  authAudit={authAudit}
                  onSwitchToAdmin={async () => {
                    await quickSwitchDemo('admin-1', 'admin', true);
                  }}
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
            </main>
          </div>
        )
      )}

      {banner && (
        <div className={`toast-floating ${banner.tone}`} role="status">
          <div className="min-w-0 flex-1 text-xs font-medium leading-relaxed">{banner.text}</div>
          <button
            type="button"
            className="text-slate-400 hover:text-white p-1 rounded-md cursor-pointer shrink-0"
            onClick={() => setBanner(null)}
            aria-label="Dismiss notification"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Credentialed Sign-In Switch Modal */}
      {loginModalOpen && (
        <div className="modal-backdrop" onClick={() => setLoginModalOpen(false)} role="dialog" aria-modal="true">
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <h3 className="modal-title">Switch Account</h3>
            <p className="modal-msg" style={{ marginBottom: 12 }}>
              Sign in with your User ID and password to switch role or candidate session.
            </p>
            <div className="stack" style={{ gap: 10 }}>
              <div className="field">
                <label>User ID / Candidate ID</label>
                <input value={loginUserId} onChange={(e) => setLoginUserId(e.target.value)} placeholder="e.g. CAND-001 or admin-1" />
              </div>
              <div className="field">
                <label>Password</label>
                <input
                  type="password"
                  value={loginPassword}
                  onChange={(e) => setLoginPassword(e.target.value)}
                  placeholder="Enter password"
                />
              </div>
            </div>
            <div className="btn-row" style={{ marginTop: 16, justifyContent: 'flex-end' }}>
              <button className="btn" onClick={() => setLoginModalOpen(false)}>
                Cancel
              </button>
              <button
                className="btn btn-primary"
                onClick={async () => {
                  const ok = await loginWithCredentials(loginUserId.trim(), loginPassword);
                  if (ok) setLoginModalOpen(false);
                }}
              >
                Authenticate
              </button>
            </div>
          </div>
        </div>
      )}

      {popup?.open && (
        <div className="modal-backdrop" onClick={() => setPopup(null)} role="dialog" aria-modal="true">
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div className={`modal-icon ${popup.tone}`}>
              {popup.tone === 'success' ? '✓' : popup.tone === 'error' ? '!' : 'i'}
            </div>
            <h3 className="modal-title">{popup.title}</h3>
            <p className="modal-msg">{popup.message}</p>
            {popup.detail && (
              <div className="text-xs bg-slate-50 p-2.5 rounded-lg border border-slate-200 mb-4">
                {popup.detail}
              </div>
            )}
            <div className="flex justify-end">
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
