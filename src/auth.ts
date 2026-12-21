// Portal users, password login with lockout, and server-side sessions.
import { randomBytes } from 'node:crypto';
import { hashPassword, sha256, verifyPassword } from './crypto.ts';
import { type DB, now } from './db.ts';

export type Role = 'admin' | 'medical_director';
export const ROLES: Role[] = ['admin', 'medical_director'];

export interface User {
  id: number;
  email: string;
  name: string;
  role: Role;
}

export const LOCKOUT = { maxAttempts: 5, lockMs: 15 * 60_000 };
export const SESSION_TTL_MS = 12 * 60 * 60_000;
export const MIN_PASSWORD_LENGTH = 12;

// Verified against when the email is unknown, so response time doesn't reveal which accounts exist.
const DUMMY_HASH = hashPassword(randomBytes(16).toString('hex'));

export async function createUser(db: DB, u: { email: string; name: string; role: Role; password: string }): Promise<number> {
  const email = u.email.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error('Invalid email');
  if (!ROLES.includes(u.role)) throw new Error(`Role must be one of: ${ROLES.join(', ')}`);
  if (u.password.length < MIN_PASSWORD_LENGTH) throw new Error(`Password must be at least ${MIN_PASSWORD_LENGTH} characters`);
  const info = db
    .prepare('INSERT INTO users (email, name, role, password_hash, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(email, u.name.trim() || email, u.role, await hashPassword(u.password), now());
  return Number(info.lastInsertRowid);
}

export type LoginResult = { ok: true; user: User } | { ok: false; reason: 'invalid' | 'locked' };

export async function login(db: DB, emailInput: string, password: string): Promise<LoginResult> {
  const email = emailInput.trim().toLowerCase();
  const row = db
    .prepare('SELECT id, email, name, role, password_hash, failed_attempts, locked_until, disabled FROM users WHERE email = ?')
    .get(email) as
    | (User & { password_hash: string; failed_attempts: number; locked_until: string | null; disabled: number })
    | undefined;
  if (!row || row.disabled) {
    await verifyPassword(password, await DUMMY_HASH);
    return { ok: false, reason: 'invalid' };
  }
  if (row.locked_until && Date.parse(row.locked_until) > Date.now()) return { ok: false, reason: 'locked' };
  if (!(await verifyPassword(password, row.password_hash))) {
    const attempts = row.failed_attempts + 1;
    const lock = attempts >= LOCKOUT.maxAttempts;
    db.prepare('UPDATE users SET failed_attempts = ?, locked_until = ? WHERE id = ?').run(
      lock ? 0 : attempts,
      lock ? new Date(Date.now() + LOCKOUT.lockMs).toISOString() : null,
      row.id,
    );
    return { ok: false, reason: lock ? 'locked' : 'invalid' };
  }
  db.prepare('UPDATE users SET failed_attempts = 0, locked_until = NULL WHERE id = ?').run(row.id);
  return { ok: true, user: { id: row.id, email: row.email, name: row.name, role: row.role } };
}

/** Returns the cookie token; only its sha256 is stored. */
export function createSession(db: DB, userId: number): string {
  const token = randomBytes(32).toString('base64url');
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now());
  db.prepare('INSERT INTO sessions (id_hash, user_id, csrf, created_at, expires_at) VALUES (?, ?, ?, ?, ?)').run(
    sha256(token),
    userId,
    randomBytes(24).toString('base64url'),
    now(),
    new Date(Date.now() + SESSION_TTL_MS).toISOString(),
  );
  return token;
}

export function getSession(db: DB, token: string | undefined): { user: User; csrf: string } | null {
  if (!token) return null;
  const row = db
    .prepare(
      `SELECT u.id, u.email, u.name, u.role, s.csrf FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.id_hash = ? AND s.expires_at > ? AND u.disabled = 0`,
    )
    .get(sha256(token), now()) as (User & { csrf: string }) | undefined;
  return row ? { user: { id: row.id, email: row.email, name: row.name, role: row.role }, csrf: row.csrf } : null;
}

export function destroySession(db: DB, token: string | undefined): void {
  if (token) db.prepare('DELETE FROM sessions WHERE id_hash = ?').run(sha256(token));
}
