import { NextRequest, NextResponse } from 'next/server';
import { verifyLogin, sessionCookie } from '@/lib/accounts';

export const dynamic = 'force-dynamic';

/**
 * Errors thrown by the account layer carry their own HTTP status (429 for too
 * many attempts, 403 for a closed account, 400 for a wrong/expired code). Fall
 * back to 400 so the caller always sees the layer's message.
 */
function fail(err: unknown): NextResponse {
  const status =
    typeof err === 'object' && err !== null && typeof (err as { status?: unknown }).status === 'number'
      ? (err as { status: number }).status
      : 400;
  const message = err instanceof Error ? err.message : String(err);
  return NextResponse.json({ error: message }, { status });
}

/** POST { email, code } — exchange a valid code for a signed session cookie. */
export async function POST(req: NextRequest) {
  try {
    const body = (await req.json().catch(() => ({}))) as { email?: unknown; code?: unknown };
    const email = typeof body.email === 'string' ? body.email : '';
    const code = typeof body.code === 'string' ? body.code : '';
    const accountId = verifyLogin(email, code);

    const res = NextResponse.json({ ok: true });
    res.headers.append('Set-Cookie', sessionCookie(accountId));
    return res;
  } catch (err) {
    return fail(err);
  }
}
