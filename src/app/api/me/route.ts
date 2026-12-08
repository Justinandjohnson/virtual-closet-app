import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { SESSION_COOKIE, accountById } from '@/lib/accounts';
import { usage } from '@/lib/wallet';
import { unsign } from '@/lib/crypto';

export const dynamic = 'force-dynamic';

/** GET — the signed-in account and its wallet figures, or 401 when there is no session. */
export async function GET() {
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

    const wallet = await usage(account.id, account.email);
    return NextResponse.json({
      email: account.email,
      wallet: {
        mode: wallet.mode,
        limitUsd: wallet.limitUsd,
        remaining: wallet.remaining,
        used: wallet.used,
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
