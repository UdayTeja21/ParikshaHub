import type { Request, Response, NextFunction } from 'express';
import { hmacSign, hmacVerify } from './crypto.js';

export type Role = 'candidate' | 'admin' | 'reviewer' | 'department' | 'service';

export interface AuthUser {
  sub: string;
  role: Role;
  name?: string;
  departmentId?: string;
  exp: number;
}

const getJwtSecret = (): string => process.env.JWT_SECRET ?? 'pariksha-dev-jwt-secret-change-in-prod';

export function issueToken(user: Omit<AuthUser, 'exp'>, ttlSeconds = 86400): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload: AuthUser = { ...user, exp: Math.floor(Date.now() / 1000) + ttlSeconds };
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = hmacSign(`${header}.${body}`, getJwtSecret());
  return `${header}.${body}.${sig}`;
}

export function verifyToken(token: string): AuthUser | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, body, sig] = parts;
  if (!hmacVerify(`${header}.${body}`, sig, getJwtSecret())) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as AuthUser;
    if (payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch {
    return null;
  }
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}

export function requireAuth(...allowedRoles: Role[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const authHeader = req.header('authorization');
    const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : undefined;
    if (!token) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    const user = verifyToken(token);
    if (!user) {
      res.status(401).json({ error: 'Invalid or expired token' });
      return;
    }
    if (allowedRoles.length > 0 && !allowedRoles.includes(user.role)) {
      res.status(403).json({ error: 'Forbidden for role ' + user.role });
      return;
    }
    req.user = user;
    next();
  };
}

/**
 * Enforces Invariant 10: No one sees another candidate's personal details, photo or answer sheet.
 */
export function assertCandidateAccess(req: Request, candidateId: string): boolean {
  if (!req.user) return false;
  if (req.user.role === 'admin' || req.user.role === 'reviewer' || req.user.role === 'service') {
    return true;
  }
  return req.user.role === 'candidate' && req.user.sub === candidateId;
}
