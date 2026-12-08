import { NextRequest, NextResponse } from 'next/server';
import { listStylistHistory, suggestOutfits } from '@/lib/stylist';
import { spendGuard } from '@/app/api/_lib/access';
import { providerFailure } from '@/app/api/_lib/guards';
import { withOwner } from '@/lib/route';

export const GET = withOwner(async function GET() {
  try {
    return NextResponse.json(listStylistHistory(10));
  } catch {
    return NextResponse.json({ error: 'could not read stylist history', code: 'stylist_history_failed' }, { status: 500 });
  }
});

export const POST = withOwner(async function POST(req: NextRequest) {
  // Cost gate first: every POST here is one paid model call.
  const gate = spendGuard();
  if (gate) return NextResponse.json(gate.body, { status: gate.status });
  try {
    const body = await req.json();
    const aesthetic = String(body.aesthetic || '').trim();
    if (!aesthetic) {
      return NextResponse.json({ error: 'aesthetic is required' }, { status: 400 });
    }
    const provider = typeof body.provider === 'string' && body.provider ? body.provider : undefined;
    const suggestions = await suggestOutfits(aesthetic, provider);
    return NextResponse.json({ suggestions });
  } catch (err) {
    const failure = providerFailure(err);
    return NextResponse.json(failure.body, { status: failure.status });
  }
});