import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { db } from './db.ts';

const SESSION_DAYS = 30;
export const SESSION_COOKIE = 'vigil_session';

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64);
  return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [scheme, saltB64, hashB64] = stored.split('$');
  if (scheme !== 'scrypt' || !saltB64 || !hashB64) return false;
  const expected = Buffer.from(hashB64, 'base64');
  const actual = crypto.scryptSync(password, Buffer.from(saltB64, 'base64'), expected.length);
  return crypto.timingSafeEqual(expected, actual);
}

export function hasUsers(): boolean {
  return Boolean(db.prepare('SELECT 1 FROM users LIMIT 1').get());
}

export function createUser(username: string, password: string): number {
  const res = db
    .prepare('INSERT INTO users(username, password_hash, created_at) VALUES (?, ?, ?)')
    .run(username, hashPassword(password), Date.now());
  return Number(res.lastInsertRowid);
}

export function findUserByName(username: string) {
  return db.prepare('SELECT id, username, password_hash FROM users WHERE username = ?').get(username) as
    | { id: number; username: string; password_hash: string }
    | undefined;
}

export function setPassword(userId: number, password: string) {
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(password), userId);
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
}

export function createSession(userId: number): { token: string; maxAge: number } {
  const token = crypto.randomBytes(32).toString('base64url');
  const now = Date.now();
  const maxAge = SESSION_DAYS * 86400;
  db.prepare('INSERT INTO sessions(token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)').run(
    token,
    userId,
    now,
    now + maxAge * 1000,
  );
  return { token, maxAge };
}

export function deleteSession(token: string) {
  db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
}

export interface SessionUser {
  id: number;
  username: string;
  token: string;
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

export function sessionFromRequest(req: IncomingMessage): SessionUser | null {
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  if (!token) return null;
  const row = db
    .prepare(
      `SELECT u.id, u.username, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?`,
    )
    .get(token) as { id: number; username: string; expires_at: number } | undefined;
  if (!row) return null;
  if (row.expires_at < Date.now()) {
    deleteSession(token);
    return null;
  }
  return { id: row.id, username: row.username, token };
}

export function sessionCookie(token: string, maxAge: number, secure: boolean): string {
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}

/** Very small in-memory login throttle: 10 failures per IP per 10 minutes. */
const failures = new Map<string, { count: number; until: number }>();
export function loginAllowed(ip: string): boolean {
  const f = failures.get(ip);
  if (!f || f.until < Date.now()) return true;
  return f.count < 10;
}
export function recordLoginFailure(ip: string) {
  const f = failures.get(ip);
  if (!f || f.until < Date.now()) failures.set(ip, { count: 1, until: Date.now() + 10 * 60_000 });
  else f.count++;
}
export function clearLoginFailures(ip: string) {
  failures.delete(ip);
}

setInterval(() => db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now()), 3600_000).unref();
