// Edge-safe half of the access gate. `src/middleware.ts` imports this file and
// Next compiles every module reachable from middleware for the edge runtime, so
// nothing here may touch node builtins, the filesystem or the database.
//
// The DB-backed spend budget lives in `./access.ts`, which re-exports this file
// as the single documented entry point (`@/app/api/_lib/access`). Middleware
// deliberately imports this module directly so better-sqlite3 stays out of its
// bundle.

export const ACCESS_COOKIE = 'vc_access';
export const ACCESS_HEADER = 'x-vc-access';
export const ACCESS_CODE_ENV = 'VC_ACCESS_CODE';
export const ACCESS_COOKIE_MAX_AGE = 30 * 24 * 60 * 60; // 30 days

export const NOT_CONFIGURED_MESSAGE =
  'Virtual Closet is loopback-only because VC_ACCESS_CODE is not set. ' +
  'Set VC_ACCESS_CODE to a long random value (and rebuild) to allow access from other devices, ' +
  'or open the app on the machine itself at http://127.0.0.1:3000.';

export const CODE_REQUIRED_MESSAGE =
  'access code required: open /?code=<your VC_ACCESS_CODE> once, or send the x-vc-access header.';

export const BAD_CODE_MESSAGE = 'access code is not correct';

// Read per request. Use the static `process.env.VC_ACCESS_CODE` form: a computed
// `process.env[NAME]` can be left untouched by bundler env replacement, while
// this form works both when Next inlines the value and when the edge sandbox
// exposes the server's live environment (the case for self-hosted `next start`,
// which loads .env.local at boot, so a restart picks up a new code).
export function accessCode(): string {
  return (process.env.VC_ACCESS_CODE ?? '').trim();
}

function hostname(host: string): string {
  const value = host.trim().toLowerCase();
  if (!value) return '';
  if (value.startsWith('[')) {
    // [::1]:3000 and [::1]
    const end = value.indexOf(']');
    return end === -1 ? value : value.slice(1, end);
  }
  // Host headers only carry a port after the last colon; a bare IPv6 literal
  // has several colons and no port.
  const first = value.indexOf(':');
  const last = value.lastIndexOf(':');
  if (first !== -1 && first === last) return value.slice(0, last);
  return value;
}

// Loopback means "the request arrived on this machine": localhost, the whole
// IPv4 127/8 block (127.0.0.1 is the documented default) and IPv6 ::1.
export function isLoopbackHost(host: string | null): boolean {
  const name = hostname(host ?? '');
  if (!name) return false;
  if (name === 'localhost' || name.endsWith('.localhost')) return true;
  if (name === '::1' || name === '0:0:0:0:0:0:0:1') return true;
  const v4 = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(name);
  if (v4) return [v4[1], v4[2], v4[3]].every((part) => Number(part) <= 255);
  return false;
}

async function sha256(value: string): Promise<Uint8Array> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return new Uint8Array(bytes);
}

// Web Crypto has no timingSafeEqual. Hashing both sides first makes the
// comparison fixed-length (32 bytes) and the loop compares every byte without
// an early exit, so the time taken does not depend on where a guess diverges.
export async function codeMatches(candidate: string, expected: string): Promise<boolean> {
  if (!candidate || !expected) return false;
  const [a, b] = await Promise.all([sha256(candidate), sha256(expected)]);
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a[i] ^ b[i];
  return diff === 0;
}

function tryDecode(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

export function readCookie(header: string | null, name = ACCESS_COOKIE): string | null {
  if (!header) return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    const value = part.slice(eq + 1).trim();
    return value ? value : null;
  }
  return null;
}

// Cookie values are percent-encoded when we set them, so a code containing
// `%`, `;` or spaces survives the round trip.
export function accessCookieHeader(code: string, secure: boolean): string {
  const parts = [
    `${ACCESS_COOKIE}=${encodeURIComponent(code)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${ACCESS_COOKIE_MAX_AGE}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

export interface AccessProbe {
  /** Raw `Host` header (may include a port). */
  host: string | null;
  /** Raw `Cookie` header. */
  cookieHeader: string | null;
  /** `x-vc-access`, for API clients that cannot carry cookies. */
  headerCode: string | null;
  /** `?code=` value, i.e. the login exchange. */
  queryCode: string | null;
}

export type AccessVerdict =
  | { action: 'allow' }
  | { action: 'login'; code: string }
  | { action: 'deny'; status: 401 | 403; message: string };

async function anyMatches(candidates: Array<string | null>, expected: string): Promise<boolean> {
  let hit = false;
  // No early return: every candidate costs the same two hashes, so a valid
  // cookie and a valid header are indistinguishable from their timing.
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (await codeMatches(candidate, expected)) hit = true;
  }
  return hit;
}

// One decision for every path. With no code configured the app stays a
// loopback-only desktop tool (the documented `npm start -- -H 127.0.0.1`
// flow); with a code configured any host may connect, but only after proving
// it knows the code.
export async function evaluateAccess(probe: AccessProbe): Promise<AccessVerdict> {
  const expected = accessCode();

  if (!expected) {
    return isLoopbackHost(probe.host)
      ? { action: 'allow' }
      : { action: 'deny', status: 403, message: NOT_CONFIGURED_MESSAGE };
  }

  // The login exchange runs before the cookie check so the first visit can set
  // the cookie. A wrong code is a hard 401, never a silent fallback.
  if (probe.queryCode !== null) {
    if (await codeMatches(probe.queryCode, expected)) {
      return { action: 'login', code: probe.queryCode };
    }
    return { action: 'deny', status: 401, message: BAD_CODE_MESSAGE };
  }

  const cookie = readCookie(probe.cookieHeader);
  const decoded = cookie ? tryDecode(cookie) : null;
  const allowed = await anyMatches([cookie, decoded, probe.headerCode], expected);
  if (allowed) return { action: 'allow' };

  return { action: 'deny', status: 401, message: CODE_REQUIRED_MESSAGE };
}
