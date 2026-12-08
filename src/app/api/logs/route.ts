import { NextRequest, NextResponse } from 'next/server';
import { readLogs } from '@/lib/logger';
import { withOwner } from '@/lib/route';

export const GET = withOwner(async function GET(req: NextRequest) {
  try {
    const rawLimit = Number(req.nextUrl.searchParams.get('limit'));
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 500) : 100;
    const component = req.nextUrl.searchParams.get('component') || undefined;
    const logs = readLogs(limit, component);
    return NextResponse.json({ logs });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
});