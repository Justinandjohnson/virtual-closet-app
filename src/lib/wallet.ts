import { getDb } from './db';
import { seal, unseal } from './crypto';

/**
 * The free tier is an OpenRouter key with a hard limit, minted per account.
 * OpenRouter enforces the ceiling itself, so our own cost accounting can be
 * wrong without letting anyone overspend. This module is the only place that
 * knows how to create, read and replace such a key.
 */
const API = 'https://openrouter.ai/api/v1';

export type Wallet = {
  accountId: string;
  mode: 'granted' | 'own';
  limitUsd: number;
  keyHint: string | null;
  /** Live figures from OpenRouter; null until refreshed. */
  remaining: number | null;
  used: number | null;
};

function managementKey(): string {
  const key = process.env.OPENROUTER_MANAGEMENT_KEY;
  if (!key) {
    throw new Error('Free credit is not configured: set OPENROUTER_MANAGEMENT_KEY.');
  }
  return key;
}

function grantAmount(): number {
  const n = Number(process.env.FREE_CREDIT_USD ?? '2');
  return Number.isFinite(n) && n > 0 ? n : 2;
}

function row(accountId: string): {
  account_id: string;
  mode: 'granted' | 'own';
  key_hash: string | null;
  key_hint: string | null;
  key_cipher: string | null;
  limit_usd: number;
  remaining_usd: number | null;
} | undefined {
  return getDb().prepare('SELECT * FROM account_wallet WHERE account_id = ?').get(accountId) as any;
}

/** Create the account's limited key on first use. Idempotent. */
export async function ensureWallet(accountId: string, email: string): Promise<void> {
  if (row(accountId)) return;

  const limit = grantAmount();
  const res = await fetch(`${API}/keys`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${managementKey()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: `vc-${accountId.slice(0, 8)}`, limit }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || typeof body?.key !== 'string') {
    throw new Error(`Could not issue free credit (${res.status}). ${JSON.stringify(body).slice(0, 200)}`);
  }

  getDb()
    .prepare(
      'INSERT INTO account_wallet (account_id, mode, key_hash, key_hint, key_cipher, limit_usd) VALUES (?, ?, ?, ?, ?, ?)'
    )
    .run(accountId, 'granted', body.data?.hash ?? null, body.key.slice(-4), seal(body.key), limit);
}

/**
 * Sync read of the account's sealed key, for `cfg()` on the provider path.
 * Deliberately does no network I/O: the ceiling is enforced by OpenRouter on
 * the call itself, so a stale local reading can never overspend. Returns null
 * for an account with no wallet yet, which sends the caller to the fallback.
 */
export function storedKey(ownerId: string): string | null {
  const r = row(ownerId);
  if (!r || !r.key_cipher) return null;
  try {
    return unseal(r.key_cipher);
  } catch {
    return null;
  }
}

export const CREDIT_EXHAUSTED_MESSAGE =
  'Your free credit is used up. Add your own OpenRouter key to keep going.';

/**
 * Sync guard on the provider path: refuse a paid call once the cached balance
 * is spent, so people get that sentence instead of an opaque provider error.
 * Reads the cache written by `usage()`; OpenRouter remains the real ceiling, so
 * a cache that is stale in the other direction cannot let anyone overspend.
 */
export function assertCredit(ownerId: string): void {
  const r = row(ownerId);
  if (!r || r.mode !== 'granted') return;
  if (typeof r.remaining_usd === 'number' && r.remaining_usd <= 0) {
    throw Object.assign(new Error(CREDIT_EXHAUSTED_MESSAGE), { status: 402, code: 'credit_exhausted' });
  }
}

/**
 * The key every provider call for this account must use. Throws a 402 when the
 * free credit is gone, which is the moment the UI asks for their own key.
 */
export async function activeKey(accountId: string, email: string): Promise<string> {
  await ensureWallet(accountId, email);
  const r = row(accountId);
  if (!r || !r.key_cipher) throw new Error('No key is configured for this account.');
  if (r.mode === 'granted') {
    const live = await usage(accountId, email);
    if (live.remaining !== null && live.remaining <= 0) {
      throw Object.assign(new Error('Your free credit is used up. Add your own OpenRouter key to keep going.'), {
        status: 402,
        code: 'credit_exhausted',
      });
    }
  }
  return unseal(r.key_cipher);
}

export async function usage(accountId: string, email: string): Promise<Wallet> {
  await ensureWallet(accountId, email);
  const r = row(accountId)!;
  let remaining: number | null = null;
  let used: number | null = null;

  if (r.mode === 'granted' && r.key_hash) {
    const res = await fetch(`${API}/keys/${r.key_hash}`, {
      headers: { Authorization: `Bearer ${managementKey()}` },
    });
    if (res.ok) {
      const body = await res.json().catch(() => ({}));
      const d = body?.data ?? {};
      if (typeof d.limit_remaining === 'number') remaining = d.limit_remaining;
      if (typeof d.usage === 'number') used = d.usage;
    }
  } else if (r.mode === 'own' && r.key_cipher) {
    const res = await fetch(`${API}/key`, { headers: { Authorization: `Bearer ${unseal(r.key_cipher)}` } });
    if (res.ok) {
      const body = await res.json().catch(() => ({}));
      const d = body?.data ?? {};
      if (typeof d.limit_remaining === 'number') remaining = d.limit_remaining;
      if (typeof d.usage === 'number') used = d.usage;
    }
  }

  return {
    accountId,
    mode: r.mode,
    limitUsd: r.limit_usd,
    keyHint: r.key_hint,
    remaining,
    used,
  };
}

/** Validate a person's own key against OpenRouter, then store it sealed. */
export async function saveOwnKey(accountId: string, raw: string): Promise<void> {
  const key = raw.trim();
  if (!key.startsWith('sk-or-')) {
    throw Object.assign(new Error('That does not look like an OpenRouter key.'), { status: 400 });
  }
  const res = await fetch(`${API}/key`, { headers: { Authorization: `Bearer ${key}` } });
  if (!res.ok) {
    throw Object.assign(new Error('OpenRouter rejected that key.'), { status: 400 });
  }
  getDb()
    .prepare(
      "UPDATE account_wallet SET mode = 'own', key_cipher = ?, key_hint = ?, key_hash = NULL, updated_at = datetime('now') WHERE account_id = ?"
    )
    .run(seal(key), key.slice(-4), accountId);
}
