import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { ownerFromCookie, hostedMode, SESSION_COOKIE } from './accounts';
import { runAs } from './owner';
import { ensureWallet } from './wallet';
import { accountById } from './accounts';

/** JSON error in the shape every route already returns. */
export function fail(status: number, message: string, extra?: Record<string, unknown>) {
  return NextResponse.json({ error: message, ...extra }, { status });
}

/**
 * Wraps a route handler so that (a) it runs with the caller's owner in scope,
 * and (b) in hosted mode an unauthenticated caller is refused before touching
 * any data. The desktop build resolves to 'local' and is unchanged.
 */
export function withOwner<Args extends unknown[]>(
  handler: (...args: Args) => Promise<Response> | Response
): (...args: Args) => Promise<Response | void> {
  return async (...args: Args) => {
    const jar = await cookies();
    const owner = ownerFromCookie(jar.get(SESSION_COOKIE)?.value);
    if (!owner) {
      return fail(401, 'Sign in to continue.', { code: 'unauthenticated' });
    }
    if (owner !== 'local') {
      const account = accountById(owner);
      if (!account) return fail(401, 'Sign in to continue.', { code: 'unauthenticated' });
      // Give a new account its free credit before the first provider call.
      try {
        await ensureWallet(account.id, account.email);
      } catch (err) {
        return fail(503, err instanceof Error ? err.message : 'Free credit is unavailable.', {
          code: 'wallet_unavailable',
        });
      }
    }
    return runAs(owner, () => handler(...args));
  };
}

export { hostedMode };
