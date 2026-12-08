import { NextRequest, NextResponse } from 'next/server';
import { startLogin } from '@/lib/accounts';

export const dynamic = 'force-dynamic';

/**
 * Errors thrown by the account layer carry their own HTTP status (429 for a
 * throttle, 400 for a bad address). Fall back to 400 so the caller always sees
 * the layer's message rather than a generic 500.
 */
function fail(err: unknown): NextResponse {
  const status =
    typeof err === 'object' && err !== null && typeof (err as { status?: unknown }).status === 'number'
      ? (err as { status: number }).status
      : 400;
  const message = err instanceof Error ? err.message : String(err);
  return NextResponse.json({ error: message }, { status });
}

/** POST { email } — mint a login code and mail it. */
export async function POST(req: NextRequest) {
  try {
    const body = (await req.json().catch(() => ({}))) as { email?: unknown };
    const email = typeof body.email === 'string' ? body.email : '';
    await startLogin(email);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return fail(err);
  }
}
