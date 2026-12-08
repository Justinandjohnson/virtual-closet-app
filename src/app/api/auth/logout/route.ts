import { NextResponse } from 'next/server';
import { clearCookie } from '@/lib/accounts';

export const dynamic = 'force-dynamic';

/** POST — drop the session cookie. Always succeeds. */
export async function POST() {
  const res = NextResponse.json({ ok: true });
  res.headers.append('Set-Cookie', clearCookie());
  return res;
}
