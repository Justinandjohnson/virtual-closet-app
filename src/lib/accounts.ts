import crypto from 'node:crypto';
import { getDb, LOCAL_OWNER } from './db';
import { hashCode, randomCode, sign, unsign, constantTimeEqual } from './crypto';
import { sendLoginCode } from './email';

export const SESSION_COOKIE = 'vc_sess';
export const SESSION_DAYS = 30;

const CODE_TTL_MINUTES = 10;
const MAX_ATTEMPTS = 5;
const MAX_CODES_PER_HOUR = 5;

export function normalizeEmail(raw: string): string {
  const email = raw.trim().toLowerCase();
  if (email.length < 4 || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw Object.assign(new Error('That does not look like an email address.'), { status: 400 });
  }
  return email;
}

/**
 * Hosted mode is on whenever PUBLIC_URL is set. In that mode an unauthenticated
 * request has no owner at all — it must never fall through to 'local', which is
 * where the machine owner's own data lives.
 */
export function hostedMode(): boolean {
  return process.env.PUBLIC_URL === '1' || process.env.PUBLIC_URL === 'true';
}

/** Owner key for the current request, or null when it must be refused. */
export function ownerFromCookie(cookie: string | undefined): string | null {
  const id = unsign(cookie);
  if (id) return id;
  return hostedMode() ? null : LOCAL_OWNER;
}

export function sessionCookie(accountId: string): string {
  return `${SESSION_COOKIE}=${encodeURIComponent(sign(accountId))}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}`;
}

export function clearCookie(): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
}

/** Mint a code and mail it. Repeat requests are capped per hour. */
export async function startLogin(rawEmail: string): Promise<void> {
  const email = normalizeEmail(rawEmail);
  const db = getDb();

  const recent = db
    .prepare("SELECT COUNT(*) AS n FROM login_code WHERE email = ? AND created_at > datetime('now','-1 hour')")
    .get(email) as { n: number };
  if (recent.n >= MAX_CODES_PER_HOUR) {
    throw Object.assign(new Error('Too many codes requested. Wait a few minutes and try again.'), { status: 429 });
  }

  const code = randomCode();
  db.prepare("INSERT INTO login_code (email, code_hash, expires_at) VALUES (?, ?, datetime('now', ?))").run(
    email,
    hashCode(email, code),
    `+${CODE_TTL_MINUTES} minutes`
  );
  await sendLoginCode(email, code);
}

/** Returns the account id on success. Throws a 400 with a usable message. */
export function verifyLogin(rawEmail: string, code: string): string {
  const email = normalizeEmail(rawEmail);
  const db = getDb();
  const row = db
    .prepare(
      "SELECT rowid, code_hash, attempts FROM login_code WHERE email = ? AND consumed_at IS NULL AND expires_at > datetime('now') ORDER BY created_at DESC LIMIT 1"
    )
    .get(email) as { rowid: number; code_hash: string; attempts: number } | undefined;

  if (!row) {
    throw Object.assign(new Error('That code has expired. Request a new one.'), { status: 400 });
  }
  if (row.attempts >= MAX_ATTEMPTS) {
    throw Object.assign(new Error('Too many attempts on that code. Request a new one.'), { status: 429 });
  }

  const ok = constantTimeEqual(row.code_hash, hashCode(email, code.trim()));
  db.prepare('UPDATE login_code SET attempts = attempts + 1 WHERE rowid = ?').run(row.rowid);
  if (!ok) {
    throw Object.assign(new Error('That code is not right.'), { status: 400 });
  }

  db.prepare("UPDATE login_code SET consumed_at = datetime('now') WHERE rowid = ?").run(row.rowid);

  const existing = db.prepare('SELECT id, disabled FROM account WHERE email = ?').get(email) as
    | { id: string; disabled: number }
    | undefined;
  if (existing) {
    if (existing.disabled) {
      throw Object.assign(new Error('This account is closed.'), { status: 403 });
    }
    return existing.id;
  }

  const id = crypto.randomUUID();
  db.prepare('INSERT INTO account (id, email) VALUES (?, ?)').run(id, email);
  return id;
}

export function accountById(id: string): { id: string; email: string } | null {
  const row = getDb().prepare('SELECT id, email FROM account WHERE id = ? AND disabled = 0').get(id) as
    | { id: string; email: string }
    | undefined;
  return row ?? null;
}
