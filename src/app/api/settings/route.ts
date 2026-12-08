import { NextRequest, NextResponse } from 'next/server';
import { readSettings, writeSettings } from '@/lib/settings';
import { withOwner } from '@/lib/route';

export const dynamic = 'force-dynamic';

export const GET = withOwner(async function GET() {
  try {
    return NextResponse.json(readSettings());
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
});

export const PUT = withOwner(async function PUT(req: NextRequest) {
  try {
    const body: Record<string, unknown> = await req.json();
    const values = body.values;
    if (!values || typeof values !== 'object' || Array.isArray(values)) {
      return NextResponse.json({ error: 'values must be an object' }, { status: 400 });
    }
    return NextResponse.json(writeSettings(values as Record<string, unknown>));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: msg }, { status: 400 });
  }
});
