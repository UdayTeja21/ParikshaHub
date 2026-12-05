import { createHmac, timingSafeEqual, createHash, scryptSync, randomBytes } from 'node:crypto';

export function hmacSign(payload: string, secret: string): string {
  return createHmac('sha256', secret).update(payload).digest('hex');
}

export function hmacVerify(payload: string, signatureHex: string, secret: string): boolean {
  const expected = hmacSign(payload, secret);
  const cleaned = signatureHex.replace(/^sha256=/, '');
  if (cleaned.length !== expected.length || !/^[0-9a-f]+$/i.test(cleaned)) {
    return false;
  }
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(cleaned, 'hex');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

/**
 * Generates a salted scrypt password hash suitable for production credential verification.
 */
export function hashPassword(password: string, saltHex?: string): string {
  const salt = saltHex ?? randomBytes(16).toString('hex');
  const derived = scryptSync(password, salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, expectedHex] = parts;
  if (!salt || !expectedHex || !/^[0-9a-f]+$/i.test(expectedHex)) return false;
  const derived = scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHex, 'hex');
  if (derived.length !== expected.length) return false;
  return timingSafeEqual(derived, expected);
}

export interface QrPayload {
  candidateId: string;
  rollNumber: string;
  cardVersion: number;
  centreId: string;
  shiftId: string;
  issuedAt: string;
}

export function signQrToken(payload: QrPayload, secret: string): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = hmacSign(encoded, secret);
  return `${encoded}.${sig}`;
}

export function verifyQrToken(token: string, secret: string): QrPayload | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  if (!encoded || !sig) return null;
  if (!hmacVerify(encoded, sig, secret)) return null;
  try {
    return JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as QrPayload;
  } catch {
    return null;
  }
}

export function signDepartmentWebhook(
  bodyJson: string,
  timestampIso: string,
  deliveryId: string,
  secret: string,
): string {
  const canonical = `${timestampIso}.${deliveryId}.${bodyJson}`;
  return `sha256=${hmacSign(canonical, secret)}`;
}

export function verifyDepartmentWebhook(
  bodyJson: string,
  timestampIso: string,
  deliveryId: string,
  signatureHeader: string,
  secret: string,
): boolean {
  const canonical = `${timestampIso}.${deliveryId}.${bodyJson}`;
  return hmacVerify(canonical, signatureHeader, secret);
}
