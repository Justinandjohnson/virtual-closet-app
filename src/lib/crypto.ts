import crypto from 'node:crypto';

/**
 * Small crypto surface for hosted mode: signed cookies, keys sealed at rest,
 * and one-way hashes for login codes. Everything derives from SESSION_SECRET,
 * which must be a random string; there is no default, because a fallback
 * secret would silently make every deployment forgeable.
 */
function kdf(purpose: string): Buffer {
  const raw = process.env.SESSION_SECRET;
  if (!raw || raw.length < 32) {
    throw new Error('SESSION_SECRET must be a random string of at least 32 characters.');
  }
  return crypto.createHash('sha256').update(`${purpose}:${raw}`).digest();
}

/** `v1.<payload-b64url>.<hmac-b64url>` — tamper-evident, not encrypted. */
export function sign(payload: string): string {
  const body = Buffer.from(payload, 'utf8').toString('base64url');
  const mac = crypto.createHmac('sha256', kdf('cookie')).update(body).digest('base64url');
  return `v1.${body}.${mac}`;
}

export function unsign(token: string | undefined | null): string | null {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') return null;
  const [, body, mac] = parts;
  const want = crypto.createHmac('sha256', kdf('cookie')).update(body).digest('base64url');
  const a = Buffer.from(mac);
  const b = Buffer.from(want);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return Buffer.from(body, 'base64url').toString('utf8');
}

/** AES-256-GCM. Output: `iv.tag.ciphertext`, all base64url. */
export function seal(plain: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', kdf('seal'), iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), enc].map((b) => b.toString('base64url')).join('.');
}

export function unseal(blob: string): string {
  const [iv, tag, enc] = blob.split('.').map((p) => Buffer.from(p, 'base64url'));
  if (!iv || !tag || !enc) throw new Error('sealed value is malformed');
  const decipher = crypto.createDecipheriv('aes-256-gcm', kdf('seal'), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
}

export function hashCode(email: string, code: string): string {
  return crypto.createHmac('sha256', kdf('login')).update(`${email}\n${code}`).digest('hex');
}

export function randomCode(): string {
  return String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
}

export function constantTimeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
