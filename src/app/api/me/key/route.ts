import { NextRequest, NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { SESSION_COOKIE, accountById } from '@/lib/accounts';
import { saveOwnKey } from '@/lib/wallet';
import { unsign } from '@/lib/crypto';

export const dynamic = 'force-dynamic';

/** POST { key } — validate and store the account's own OpenRouter key. */
export async function POST(req: NextRequest) {
  try {
    const jar = await cookies();
    const accountId = unsign(jar.get(SESSION_COOKIE)?.value);
    if (!accountId) {
      return NextResponse.json({ error: 'Sign in to continue.' }, { status: 401 });
    }

    const account = accountById(accountId);
    if (!account) {
      return NextResponse.json({ error: 'Sign in to continue.' }, { status: 401 });
    }

    const body = (await req.json().catch(() => ({}))) as { key?: unknown };
    const key = typeof body.key === 'string' ? body.key : '';
    await saveOwnKey(account.id, key);
    return NextResponse.json({ ok: true });
  } catch (err) {
    // saveOwnKey throws a 400 with a usable message for a malformed/rejected key.
    const status =
      typeof err === 'object' && err !== null && typeof (err as { status?: unknown }).status === 'number'
        ? (err as { status: number }).status
        : 400;
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: message }, { status });
  }
}
