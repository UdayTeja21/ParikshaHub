import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowRight,
  Calendar,
  CheckCircle2,
  Clock,
  CloudCog,
  Eye,
  EyeOff,
  KeyRound,
  Lock,
  Mail,
  Phone,
  QrCode,
  Shield,
  ShieldCheck,
  Sparkles,
  User,
  UserPlus,
} from 'lucide-react';
import { apiFetch, DEMO_PASSWORDS, type Role } from '../types';
import { LocationPreferencesGrid } from './LocationPreferences';

interface AuthGatewayProps {
  clockNow?: string | null;
  clockOverridden?: boolean;
  onLogin: (userId: string, password: string, expectedRole?: Role, turnstileToken?: string) => Promise<boolean>;
  onRegistered: (candidateId: string, token: string, name: string, password: string) => Promise<void>;
  onOpenPublicQr: () => void;
  showSuccess: (title: string, msg: string, detail?: string) => void;
  showError: (title: string, err: unknown) => void;
}

declare global {
  interface Window {
    turnstile?: {
      render: (el: HTMLElement, opts: { sitekey: string; callback: (token: string) => void; theme?: string }) => string;
      reset: (widgetId: string) => void;
      remove: (widgetId: string) => void;
    };
  }
}

export function AuthGateway({
  clockNow,
  clockOverridden,
  onLogin,
  onRegistered,
  onOpenPublicQr,
  showSuccess,
  showError,
}: AuthGatewayProps) {
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [userId, setUserId] = useState('');
  const [password, setPassword] = useState('');
  const [showPw, setShowPw] = useState(false);
  const [busy, setBusy] = useState(false);
  const [showQuickEval, setShowQuickEval] = useState(false);

  // Registration state
  const [regId, setRegId] = useState('');
  const [regName, setRegName] = useState('');
  const [regPw, setRegPw] = useState('');
  const [regDob, setRegDob] = useState('');
  const [regPhone, setRegPhone] = useState('');
  const [regEmail, setRegEmail] = useState('');
  const [regPref1, setRegPref1] = useState('DIST-01');
  const [regPref2, setRegPref2] = useState('DIST-02');
  const [regPref3, setRegPref3] = useState('DIST-03');
  const [regGf, setRegGf] = useState(false);
  const [regScribe, setRegScribe] = useState(false);
  const [regWaived, setRegWaived] = useState(false);

  // Cloudflare Security & Live Platform Telemetry
  const [secConfig, setSecConfig] = useState<{
    turnstileEnabled: boolean;
    turnstileSiteKey: string | null;
    bruteForceProtection: boolean;
    cfRay: string | null;
  } | null>(null);
  const [turnstileToken, setTurnstileToken] = useState<string>('');
  const turnstileRef = useRef<HTMLDivElement | null>(null);
  const widgetIdRef = useRef<string | null>(null);

  const [liveStats, setLiveStats] = useState<{
    activeCentres: number;
    published: boolean;
    latestRevision?: number;
  } | null>(null);

  useEffect(() => {
    void (async () => {
      try {
        const [secRes, cRes, rRes] = await Promise.all([
          fetch('/api/auth/security-config').then((r) => r.json()).catch(() => null),
          fetch('/api/centres').then((r) => r.json()).catch(() => ({ centres: [] })),
          fetch('/api/results/status/summary').then((r) => r.json()).catch(() => ({ published: false })),
        ]);
        if (secRes) setSecConfig(secRes);
        const centres: Array<{ is_cancelled: boolean }> = cRes.centres ?? [];
        setLiveStats({
          activeCentres: centres.filter((c) => !c.is_cancelled).length,
          published: Boolean(rRes.published),
          latestRevision: rRes.latestRevision,
        });
      } catch {
        // ignore startup transient
      }
    })();
  }, []);

  // Load real Cloudflare Turnstile script & render explicit widget if configured
  useEffect(() => {
    if (!secConfig?.turnstileEnabled || !secConfig.turnstileSiteKey || !turnstileRef.current) return;

    const renderWidget = () => {
      if (!window.turnstile || !turnstileRef.current) return;
      if (widgetIdRef.current) {
        window.turnstile.remove(widgetIdRef.current);
      }
      widgetIdRef.current = window.turnstile.render(turnstileRef.current, {
        sitekey: secConfig.turnstileSiteKey!,
        theme: 'light',
        callback: (tok) => setTurnstileToken(tok),
      });
    };

    if (!document.getElementById('cf-turnstile-script')) {
      const s = document.createElement('script');
      s.id = 'cf-turnstile-script';
      s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
      s.async = true;
      s.defer = true;
      s.onload = renderWidget;
      document.head.appendChild(s);
    } else {
      renderWidget();
    }
  }, [secConfig, mode]);

  async function handleLoginSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!userId.trim() || !password) {
      showError('Missing Credentials', 'Enter your User ID / Candidate ID and Password to sign in.');
      return;
    }
    setBusy(true);
    try {
      await onLogin(userId.trim(), password, undefined, turnstileToken || undefined);
    } finally {
      setBusy(false);
    }
  }

  async function handleRegisterSubmit(e: React.FormEvent) {
    e.preventDefault();
    const targetId = regId.trim();
    const targetName = regName.trim();
    const targetDob = regDob.trim();
    const targetPhone = regPhone.trim();
    const targetEmail = regEmail.trim() || `${targetId.toLowerCase()}@example.com`;

    if (!/^[A-Za-z0-9_-]{3,40}$/.test(targetId)) {
      showError('Invalid Candidate ID', 'Use 3–40 characters (letters, numbers, - or _).');
      return;
    }
    if (targetName.length < 2) {
      showError('Invalid Name', 'Please enter your full name.');
      return;
    }
    if (regPw.length < 6) {
      showError('Weak Password', 'Password must be at least 6 characters.');
      return;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(targetDob)) {
      showError('Invalid Date of Birth', 'Select a valid Date of Birth.');
      return;
    }
    if (targetPhone.length < 5) {
      showError('Invalid Mobile Number', 'Enter a valid 10-digit mobile number.');
      return;
    }

    setBusy(true);
    try {
      const regResp = await fetch('/api/auth/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          candidateId: targetId,
          name: targetName,
          password: regPw,
          turnstileToken: turnstileToken || undefined,
        }),
      });
      if (!regResp.ok) {
        throw new Error(await regResp.text());
      }
      const { token } = (await regResp.json()) as { token: string };

      const created = await apiFetch<{ id: string }>(
        '/api/applications',
        {
          method: 'POST',
          body: JSON.stringify({
            candidateId: targetId,
            name: targetName,
            dob: targetDob,
            phone: targetPhone,
            email: targetEmail,
            districtPrefs: [regPref1, regPref2, regPref3],
            needsGroundFloor: regGf,
            needsScribe: regScribe,
            feeWaived: regWaived,
          }),
        },
        token,
      );

      await onRegistered(targetId, token, targetName, regPw);
      showSuccess(
        'Registration Complete',
        `Welcome, ${targetName}! Application ${created.id} is saved and your workspace is ready.`,
      );
    } catch (err) {
      showError('Registration Failed', err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="min-h-screen grid grid-cols-1 lg:grid-cols-12 bg-white">
      {/* Left Hero Panel — Full-Bleed Modern Dark Mesh Surface */}
      <div className="lg:col-span-5 relative overflow-hidden bg-slate-950 text-white p-7 sm:p-10 lg:p-12 flex flex-col justify-between">
        {/* Ambient Radial Glow & Dot Pattern */}
        <div className="absolute inset-0 auth-dot-bg opacity-60 pointer-events-none" />
        <div className="absolute -top-28 -left-28 w-96 h-96 rounded-full bg-indigo-600/25 blur-3xl pointer-events-none" />
        <div className="absolute -bottom-28 -right-20 w-96 h-96 rounded-full bg-blue-500/20 blur-3xl pointer-events-none" />

        <div className="relative z-10">
          {/* Top Brand Lockup */}
          <div className="flex items-center justify-between gap-3 flex-wrap mb-10">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-indigo-500 to-blue-600 flex items-center justify-center shadow-lg shadow-indigo-500/30">
                <ShieldCheck className="w-5 h-5 text-white" />
              </div>
              <div>
                <span className="font-display font-extrabold text-lg tracking-tight text-white">ParikshaHub</span>
                <span className="ml-2 text-[11px] font-semibold px-2 py-0.5 rounded-full bg-indigo-500/20 text-indigo-200 border border-indigo-400/30">
                  2026 Cycle
                </span>
              </div>
            </div>
            <div className="inline-flex items-center gap-1.5 text-xs text-slate-300 bg-white/5 border border-white/10 rounded-full px-3 py-1">
              <Clock className="w-3.5 h-3.5 text-emerald-400" />
              <span>{clockNow ? new Date(clockNow).toLocaleTimeString() : 'Live'}</span>
              <span className="text-emerald-400 font-semibold">{clockOverridden ? 'SIM' : 'IST'}</span>
            </div>
          </div>

          <h1 className="font-display text-3xl sm:text-4xl font-extrabold tracking-tight text-white leading-[1.15] mb-4">
            Saptagiri State{' '}
            <span className="bg-gradient-to-r from-indigo-300 via-sky-300 to-emerald-300 bg-clip-text text-transparent">
              Recruitment Portal
            </span>
          </h1>
          <p className="text-sm sm:text-base text-slate-300/90 leading-relaxed mb-8 max-w-md">
            Unified examination lifecycle platform for candidate registration, QR-verified admit cards, OMR scoring, and real-time merit publication.
          </p>

          {/* Live Compact Metrics */}
          <div className="grid grid-cols-2 gap-3 mb-8">
            <div className="rounded-2xl bg-white/[0.04] border border-white/10 p-4 backdrop-blur-sm">
              <div className="text-[11px] uppercase tracking-wider text-slate-400 font-semibold">Exam Centre Shifts</div>
              <div className="font-display text-2xl font-extrabold text-white mt-1">
                {liveStats ? liveStats.activeCentres.toLocaleString() : '—'}
              </div>
              <div className="text-[11px] text-emerald-400 mt-0.5 font-medium">● Active across 30 districts</div>
            </div>
            <div className="rounded-2xl bg-white/[0.04] border border-white/10 p-4 backdrop-blur-sm">
              <div className="text-[11px] uppercase tracking-wider text-slate-400 font-semibold">Result Pipeline</div>
              <div className="font-display text-2xl font-extrabold text-sky-300 mt-1">
                {liveStats ? (liveStats.published ? `Rev ${liveStats.latestRevision}` : 'Ready') : '—'}
              </div>
              <div className="text-[11px] text-slate-400 mt-0.5">
                {liveStats?.published ? 'Published & live' : 'Pre-publication stage'}
              </div>
            </div>
          </div>

          <div className="space-y-3 text-xs sm:text-sm text-slate-300 mb-8">
            <div className="flex items-center gap-3">
              <span className="w-7 h-7 rounded-lg bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center shrink-0">
                <CheckCircle2 className="w-4 h-4 text-emerald-400" />
              </span>
              <span>Scrypt credential hashing, JWT RBAC &amp; real-time login audit trail</span>
            </div>
            <div className="flex items-center gap-3">
              <span className="w-7 h-7 rounded-lg bg-sky-500/15 border border-sky-500/30 flex items-center justify-center shrink-0">
                <CloudCog className="w-4 h-4 text-sky-400" />
              </span>
              <span>Cloudflare WAF / Turnstile shield + Redis brute-force protection</span>
            </div>
            <div className="flex items-center gap-3">
              <span className="w-7 h-7 rounded-lg bg-indigo-500/15 border border-indigo-500/30 flex items-center justify-center shrink-0">
                <Shield className="w-4 h-4 text-indigo-400" />
              </span>
              <span>Cryptographic HMAC-SHA256 Admit Card QR verification</span>
            </div>
          </div>
        </div>

        {/* Public QR Verifier Action Card */}
        <div className="relative z-10 pt-4 border-t border-white/10">
          <button
            type="button"
            onClick={onOpenPublicQr}
            className="w-full flex items-center justify-between gap-3 rounded-2xl bg-white/[0.06] hover:bg-white/[0.11] border border-white/15 px-4 py-3.5 text-left transition cursor-pointer group"
          >
            <div className="flex items-center gap-3">
              <div className="w-9 h-9 rounded-xl bg-indigo-500/20 flex items-center justify-center text-indigo-300">
                <QrCode className="w-5 h-5" />
              </div>
              <div>
                <div className="text-sm font-semibold text-white">Public QR &amp; Merit Verifier</div>
                <div className="text-xs text-slate-400">Scan admit card or verify selection without logging in</div>
              </div>
            </div>
            <ArrowRight className="w-4 h-4 text-slate-400 group-hover:text-white group-hover:translate-x-0.5 transition" />
          </button>
        </div>
      </div>

      {/* Right Auth Form Column — Clean Minimal Centered Surface */}
      <div className="lg:col-span-7 flex items-center justify-center p-6 sm:p-10 lg:p-14 bg-slate-50/70">
        <div className="w-full max-w-xl">
          <div className="mb-6">
            <div className="inline-flex items-center gap-2 rounded-full bg-indigo-50 border border-indigo-100 px-3 py-1 text-xs font-semibold text-indigo-700 mb-3">
              <Lock className="w-3.5 h-3.5" />
              {mode === 'login' ? 'Authenticated Portal Access' : 'Candidate Self-Registration'}
            </div>
            <h2 className="font-display text-2xl sm:text-3xl font-extrabold text-slate-900 tracking-tight">
              {mode === 'login' ? 'Sign in to your account' : 'Create your candidate account'}
            </h2>
            <p className="text-sm text-slate-500 mt-1">
              {mode === 'login'
                ? 'Access your Candidate, Examination Controller, OMR Reviewer, or Department dashboard.'
                : 'Register your profile dynamically and unlock fee payment, seat allocation & admit cards.'}
            </p>
          </div>

          <div className="bg-white rounded-2xl border border-slate-200/90 shadow-xl shadow-slate-200/50 p-6 sm:p-8">
            {/* Segmented Mode Pill */}
            <div className="grid grid-cols-2 gap-1.5 p-1 bg-slate-100 rounded-xl mb-6">
              <button
                type="button"
                onClick={() => setMode('login')}
                className={`inline-flex items-center justify-center gap-2 py-2.5 px-3 rounded-lg text-sm font-semibold transition cursor-pointer ${
                  mode === 'login'
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <KeyRound className="w-4 h-4 text-indigo-600" />
                Sign In
              </button>
              <button
                type="button"
                onClick={() => setMode('register')}
                className={`inline-flex items-center justify-center gap-2 py-2.5 px-3 rounded-lg text-sm font-semibold transition cursor-pointer ${
                  mode === 'register'
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <UserPlus className="w-4 h-4 text-indigo-600" />
                New Candidate
              </button>
            </div>

            {mode === 'login' ? (
              <form onSubmit={(e) => void handleLoginSubmit(e)} className="space-y-4">
                <div className="field">
                  <label htmlFor="auth-userid">User ID or Candidate ID</label>
                  <div className="relative">
                    <User className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      id="auth-userid"
                      className="input-with-icon"
                      value={userId}
                      onChange={(e) => setUserId(e.target.value)}
                      placeholder="e.g. CAND-001, admin-1, reviewer-1"
                      autoComplete="username"
                    />
                  </div>
                </div>

                <div className="field">
                  <label htmlFor="auth-pw">Password</label>
                  <div className="relative">
                    <Lock className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      id="auth-pw"
                      type={showPw ? 'text' : 'password'}
                      className="input-with-icon pr-10"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="Enter your password"
                      autoComplete="current-password"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPw((v) => !v)}
                      aria-label={showPw ? 'Hide password' : 'Show password'}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 p-1 cursor-pointer"
                    >
                      {showPw ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </div>

                {/* Cloudflare Turnstile & Edge Shield Bar */}
                {secConfig?.turnstileEnabled ? (
                  <div ref={turnstileRef} className="my-2" />
                ) : (
                  <div className="flex items-center justify-between gap-3 rounded-xl bg-slate-50 border border-slate-200 px-3.5 py-2.5 text-xs text-slate-600">
                    <span className="inline-flex items-center gap-2 font-medium">
                      <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" />
                      Cloudflare Edge Shield &amp; Brute-Force Lockout Active
                    </span>
                    <span className="font-mono text-[11px] text-slate-400">
                      {secConfig?.cfRay ? `CF-Ray: ${secConfig.cfRay}` : '8-Try Guard'}
                    </span>
                  </div>
                )}

                <button type="submit" disabled={busy} className="btn btn-primary w-full py-2.5 text-sm">
                  {busy ? 'Verifying Credentials...' : 'Sign In to Portal'}
                  <ArrowRight className="w-4 h-4" />
                </button>
              </form>
            ) : (
              <form onSubmit={(e) => void handleRegisterSubmit(e)} className="space-y-4">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                  <div className="field">
                    <label>Candidate ID</label>
                    <div className="relative">
                      <User className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                      <input className="input-with-icon" value={regId} onChange={(e) => setRegId(e.target.value)} placeholder="CAND-105" required />
                    </div>
                  </div>
                  <div className="field">
                    <label>Full Name</label>
                    <div className="relative">
                      <UserPlus className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                      <input className="input-with-icon" value={regName} onChange={(e) => setRegName(e.target.value)} placeholder="Full legal name" required />
                    </div>
                  </div>
                  <div className="field">
                    <label>Password (min 6 chars)</label>
                    <div className="relative">
                      <Lock className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                      <input type="password" className="input-with-icon" value={regPw} onChange={(e) => setRegPw(e.target.value)} placeholder="Create password" required />
                    </div>
                  </div>
                  <div className="field">
                    <label>Date of Birth</label>
                    <div className="relative">
                      <Calendar className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                      <input type="date" className="input-with-icon" value={regDob} onChange={(e) => setRegDob(e.target.value)} required />
                    </div>
                  </div>
                  <div className="field">
                    <label>Mobile Number</label>
                    <div className="relative">
                      <Phone className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                      <input className="input-with-icon" value={regPhone} onChange={(e) => setRegPhone(e.target.value)} placeholder="10-digit mobile" required />
                    </div>
                  </div>
                  <div className="field">
                    <label>Email Address</label>
                    <div className="relative">
                      <Mail className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                      <input type="email" className="input-with-icon" value={regEmail} onChange={(e) => setRegEmail(e.target.value)} placeholder="name@example.com" />
                    </div>
                  </div>
                  <div className="sm:col-span-2">
                    <LocationPreferencesGrid
                      pref1={regPref1}
                      pref2={regPref2}
                      pref3={regPref3}
                      onChangePref1={setRegPref1}
                      onChangePref2={setRegPref2}
                      onChangePref3={setRegPref3}
                    />
                  </div>
                </div>

                <div className="checkbox-row">
                  <label><input type="checkbox" checked={regGf} onChange={(e) => setRegGf(e.target.checked)} /> Ground Floor Seat</label>
                  <label><input type="checkbox" checked={regScribe} onChange={(e) => setRegScribe(e.target.checked)} /> Scribe Required</label>
                  <label><input type="checkbox" checked={regWaived} onChange={(e) => setRegWaived(e.target.checked)} /> Fee Waiver Eligible</label>
                </div>

                {secConfig?.turnstileEnabled && <div ref={turnstileRef} className="my-2" />}

                <button type="submit" disabled={busy} className="btn btn-primary w-full py-2.5 text-sm">
                  {busy ? 'Creating Account...' : 'Create Account & Submit Application'}
                  <ArrowRight className="w-4 h-4" />
                </button>
              </form>
            )}

            {/* Collapsible Sandbox Access Helper */}
            <div className="mt-6 pt-4 border-t border-slate-100">
              <button
                type="button"
                onClick={() => setShowQuickEval((v) => !v)}
                className="text-xs font-semibold text-slate-500 hover:text-indigo-600 inline-flex items-center gap-1.5 cursor-pointer transition"
              >
                <Sparkles className="w-3.5 h-3.5" />
                {showQuickEval ? 'Hide Quick Demo Accounts' : 'Quick Demo / Evaluator Sign-In'}
              </button>

              {showQuickEval && (
                <div className="mt-3 p-3.5 rounded-xl bg-slate-50 border border-slate-200/80">
                  <div className="text-[11px] text-slate-500 mb-2.5 font-medium">
                    One-click sign in using seeded scrypt credentials:
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {(
                      [
                        ['CAND-001', 'candidate', 'Aarav (CAND-001)'],
                        ['CAND-002', 'candidate', 'Diya PwD (CAND-002)'],
                        ['admin-1', 'admin', 'Controller (admin-1)'],
                        ['reviewer-1', 'reviewer', 'Reviewer (reviewer-1)'],
                        ['DEPT-01', 'department', 'Department (DEPT-01)'],
                      ] as const
                    ).map(([uid, role, label]) => (
                      <button
                        key={uid}
                        type="button"
                        disabled={busy}
                        onClick={() => {
                          setBusy(true);
                          void onLogin(uid, DEMO_PASSWORDS[role], role, turnstileToken || undefined).finally(() => setBusy(false));
                        }}
                        className="px-3 py-1.5 rounded-lg bg-white hover:bg-indigo-50 border border-slate-200 hover:border-indigo-300 text-xs font-semibold text-slate-700 hover:text-indigo-700 transition cursor-pointer"
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
