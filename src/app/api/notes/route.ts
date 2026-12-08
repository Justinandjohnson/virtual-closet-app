import { NextRequest, NextResponse } from 'next/server';
import { loadNotes, saveNote, deleteNote } from '@/lib/notes';
import { withOwner } from '@/lib/route';

// Durable notes the agent keeps about the user. The agent writes here via the
// save_note / delete_note tools; both agents read them from the app state.
export const GET = withOwner(async function GET() {
  try {
    return NextResponse.json({ notes: loadNotes() });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
});

export const POST = withOwner(async function POST(req: NextRequest) {
  try {
    const body: Record<string, unknown> = await req.json();
    const content = typeof body.content === 'string' ? body.content : '';
    if (!content.trim()) {
      return NextResponse.json({ error: 'content is required' }, { status: 400 });
    }
    return NextResponse.json({ note: saveNote(content) });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
});

export const DELETE = withOwner(async function DELETE(req: NextRequest) {
  try {
    const url = new URL(req.url);
    const qid = url.searchParams.get('id');
    let id = qid ? Number(qid) : NaN;
    if (!Number.isFinite(id)) {
      const body = await req.json().catch(() => ({}));
      id = typeof body?.id === 'number' ? body.id : Number(body?.id);
    }
    if (!Number.isFinite(id)) {
      return NextResponse.json({ error: 'id is required' }, { status: 400 });
    }
    deleteNote(id);
    return NextResponse.json({ ok: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
});
