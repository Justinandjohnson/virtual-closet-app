import { NextRequest, NextResponse } from 'next/server';
import {
  ACCESS_HEADER,
  accessCookieHeader,
  evaluateAccess,
} from '@/app/api/_lib/access-edge';

// Edge runtime only. Everything imported from here must be edge-safe:
// no node builtins, no fs, no better-sqlite3. The gate logic lives in
// `_lib/access-edge.ts`; the DB-backed spend cap lives in `_lib/access.ts`,
// which this file must NOT import.
//
// Behaviour:
// - VC_ACCESS_CODE unset/empty -> loopback Host only (keeps the documented
//   `npm start -- -H 127.0.0.1` desktop flow working untouched).
// - VC_ACCESS_CODE set -> any Host, but only with the `vc_access` cookie (or
//   the `x-vc-access` header for API clients). `?code=<code>` is the login
//   exchange: it sets the cookie and redirects to the same path without it.

// Next internals a page cannot render without. Nothing else is exempt by path.
const INTERNAL_PREFIXES = ['/_next/static', '/_next/image'];
const INTERNAL_FILES = new Set(['/favicon.ico']);

function isInternalPath(pathname: string): boolean {
  if (INTERNAL_FILES.has(pathname)) return true;
  return INTERNAL_PREFIXES.some(
    (base) => pathname === base || pathname.startsWith(`${base}/`)
  );
}

function isApiPath(pathname: string): boolean {
  return pathname === '/api' || pathname.startsWith('/api/');
}

// Hosted mode signs people in per account (the `vc_sess` cookie, verified by
// the route wrapper). The legacy shared-code gate must stay off there, or
// /login and the auth endpoints would themselves be locked out.
function isHosted(): boolean {
  const v = process.env.PUBLIC_URL;
  return v === '1' || v === 'true';
}

function sessionPresent(req: NextRequest): boolean {
  const cookie = req.headers.get('cookie') ?? '';
  return /(?:^|;\s*)vc_sess=/.test(cookie);
}

// Reachable without a session: the login page and the endpoints that create
// one. Everything else needs a session cookie before it renders.
function isPublicPath(pathname: string): boolean {
  return pathname === '/login' || pathname.startsWith('/api/auth/');
}

function isHttps(req: NextRequest): boolean {
  // Only used to decide the cookie's Secure flag. A proxy that terminates TLS
  // reports it here; a direct TLS request is visible on the URL itself.
  const forwarded = req.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
  if (forwarded) return forwarded === 'https';
  return req.nextUrl.protocol === 'https:';
}

function deny(req: NextRequest, status: 401 | 403, message: string): NextResponse {
  const headers = { 'cache-control': 'no-store' };
  if (isApiPath(req.nextUrl.pathname)) {
    return NextResponse.json(
      { error: message, code: 'access_denied' },
      { status, headers }
    );
  }
  return new NextResponse(`${message}\n`, {
    status,
    headers: { ...headers, 'content-type': 'text/plain; charset=utf-8' },
  });
}

export async function middleware(req: NextRequest): Promise<NextResponse> {
  const { pathname, searchParams } = req.nextUrl;
  if (isInternalPath(pathname)) return NextResponse.next();

  if (isHosted()) {
    if (isPublicPath(pathname) || sessionPresent(req)) return NextResponse.next();
    if (isApiPath(pathname)) {
      return NextResponse.json(
        { error: 'Sign in to continue.', code: 'unauthenticated' },
        { status: 401, headers: { 'cache-control': 'no-store' } }
      );
    }
    const target = req.nextUrl.clone();
    target.pathname = '/login';
    target.search = '';
    return NextResponse.redirect(target, 303);
  }

  const verdict = await evaluateAccess({
    host: req.headers.get('host'),
    cookieHeader: req.headers.get('cookie'),
    headerCode: req.headers.get(ACCESS_HEADER),
    queryCode: searchParams.get('code'),
  });

  if (verdict.action === 'allow') return NextResponse.next();

  if (verdict.action === 'login') {
    const target = req.nextUrl.clone();
    target.searchParams.delete('code');
    // 303 so the browser follows with a GET and never replays a body that
    // carried the code in its query string.
    const res = NextResponse.redirect(target, 303);
    res.headers.append('set-cookie', accessCookieHeader(verdict.code, isHttps(req)));
    res.headers.set('cache-control', 'no-store');
    return res;
  }

  return deny(req, verdict.status, verdict.message);
}

export const config = {
  // See every path except the Next internals a page needs before any gate can
  // run. Malformed matchers are silently ignored by Next, so keep this in the
  // `/((?!...).*)` form.
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
};
