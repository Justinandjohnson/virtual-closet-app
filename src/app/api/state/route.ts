import { NextRequest, NextResponse } from 'next/server';
import { buildAppState, type UiState } from '@/lib/appState';
import { withOwner } from '@/lib/route';

// Returns the COMPLETE live app state as text (plus structured data) so the
// voice agent can re-read everything after it changes something. The client
// passes its current UI selection (fit boxes, stage, zoom, background) so the
// snapshot matches exactly what is on screen.
function readUi(body: Record<string, unknown>): UiState {
  const slots = body.slots && typeof body.slots === 'object' ? (body.slots as Record<string, number>) : undefined;
  return {
    slots,
    lookId: typeof body.lookId === 'number' ? body.lookId : null,
    videoId: typeof body.videoId === 'number' ? body.videoId : null,
    focusedItemId: typeof body.focusedItemId === 'number' ? body.focusedItemId : null,
    pickerSlot: typeof body.pickerSlot === 'string' ? body.pickerSlot : null,
    aesthetic: typeof body.aesthetic === 'string' ? body.aesthetic : undefined,
    background: typeof body.background === 'string' ? body.background : undefined,
    zoom: typeof body.zoom === 'number' ? body.zoom : undefined,
    stage: body.stage === 'reference' || body.stage === 'fit' || body.stage === 'video' ? body.stage : undefined,
  };
}

export const GET = withOwner(async function GET(req: NextRequest) {
  try {
    const compact = req.nextUrl.searchParams.get('compact') === '1';
    const { state, text } = buildAppState({}, { compact });
    return NextResponse.json({ text, state });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
});

export const POST = withOwner(async function POST(req: NextRequest) {
  try {
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const { state, text } = buildAppState(readUi(body));
    return NextResponse.json({ text, state });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
});
