import React from 'react';

export type Role = 'candidate' | 'admin' | 'reviewer' | 'department';

export interface AuthState {
  token: string;
  userId: string;
  role: Role;
  name?: string;
}

export interface PopupState {
  open: boolean;
  tone: 'success' | 'error' | 'info';
  title: string;
  message: string;
  detail?: string;
}

export interface QuestionKeyDraft {
  questionNumber: number;
  correctOptions: string[];
  dropped: boolean;
}

export interface TelemetryService {
  name: string;
  healthy: boolean;
  latencyMs: number;
  status?: string;
  checks?: Record<string, string>;
  pool?: { total: number; idle: number; waiting: number };
  error?: string;
}

export interface SystemTelemetry {
  timestamp: string;
  services: TelemetryService[];
  resultsOutbox?: { pending: number; total: number };
}

export const DEMO_PASSWORDS: Record<Role, string> = {
  candidate: 'Cand@2026',
  admin: 'Admin@2026',
  reviewer: 'Review@2026',
  department: 'Dept@2026',
};

export function StatusBadge({ value }: { value: unknown }) {
  const str = String(value ?? 'N/A');
  const upper = str.toUpperCase();
  const cls =
    upper === 'VALID' ||
    upper === 'PAID' ||
    upper === 'WAIVED' ||
    upper === 'UPHELD' ||
    upper === 'SCORED' ||
    upper === 'DELIVERED' ||
    upper === 'SELECTED' ||
    upper === 'REFUNDED' ||
    upper === 'ACTIVE' ||
    upper === 'COMPLETED' ||
    upper === 'FINAL' ||
    upper === 'PRESENT' ||
    upper === 'READY' ||
    upper === 'OK'
      ? 'badge badge-ok'
      : upper === 'INVALID' ||
          upper === 'CORRUPT' ||
          upper === 'FAILED' ||
          upper === 'REJECTED' ||
          upper === 'WITHDRAWN' ||
          upper === 'CANCELLED' ||
          upper === 'FLAGGED_ABSENT' ||
          upper === 'ABSENT' ||
          upper === 'DROPPED' ||
          upper === 'UNREACHABLE' ||
          upper === 'DEGRADED'
        ? 'badge badge-err'
        : upper === 'QUEUED' ||
            upper === 'PENDING' ||
            upper === 'NEEDS_REVIEW' ||
            upper === 'INITIATED' ||
            upper === 'RECONCILING' ||
            upper === 'PROVISIONAL' ||
            upper === 'RUNNING'
          ? 'badge badge-warn'
          : 'badge badge-info';
  return <span className={cls}>{str}</span>;
}

export function parseErrorMessage(raw: string): string {
  try {
    const obj = JSON.parse(raw) as Record<string, unknown>;
    if (typeof obj.error === 'string') return obj.error;
    if (typeof obj.message === 'string') return obj.message;
  } catch {
    // not JSON
  }
  return raw;
}

export async function apiFetch<T = any>(
  path: string,
  opts: RequestInit = {},
  token?: string,
): Promise<T> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    ...((opts.headers as Record<string, string>) ?? {}),
  };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(path, { ...opts, headers });
  const text = await res.text();
  let json: unknown = text;
  try {
    json = JSON.parse(text);
  } catch {
    // keep raw
  }
  if (!res.ok) {
    throw new Error(typeof json === 'object' ? JSON.stringify(json) : text);
  }
  return json as T;
}
