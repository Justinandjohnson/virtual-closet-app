import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { validateActionShape } from '@/lib/agentExecution';
import { isBackgroundSelection } from '@/lib/agentActions';
import { withOwner } from '@/lib/route';

const ID_TABLES: Record<string, { table: string; active?: string }> = {
  itemId: { table: 'closet_item', active: 'archived = 0' },
  lookId: { table: 'generated_look' },
  videoId: { table: 'video_job' },
  id: { table: 'background_asset', active: 'archived = 0' },
  noteId: { table: 'user_note' },
  jobId: { table: 'try_on_job' },
};

export const POST = withOwner(async function POST(req: NextRequest) {
  try {
    const raw = await req.json();
    const shaped = validateActionShape(raw, true);
    if (!shaped.ok || !shaped.action) return NextResponse.json(shaped, { status: 400 });
    const db = getDb();
    for (const [name, ref] of Object.entries(ID_TABLES)) {
      const value = shaped.action[name];
      if (typeof value !== 'number') continue;
      const row = db.prepare(`SELECT id FROM ${ref.table} WHERE id = ?${ref.active ? ` AND ${ref.active}` : ''}`).get(value);
      if (!row) return NextResponse.json({ ok: false, errorCode: 'invalid_reference', summary: `${name} does not exist.` }, { status: 400 });
    }
    if (shaped.action.type === 'assignGarment' && !/^g\d+$/.test(String(shaped.action.garmentId ?? ''))) {
      return NextResponse.json({ ok: false, errorCode: 'invalid_reference', summary: 'garmentId does not exist.' }, { status: 400 });
    }
    // setBackground is exact-match by design: "white", "original", or an image
    // URL. Rejecting a scene description here (before execution) stops a batch
    // from rendering with the previous background while the agent reports
    // success — the model is told to use generateBackground/searchBackground.
    if (shaped.action.type === 'setBackground' && !isBackgroundSelection(String(shaped.action.value ?? ''))) {
      return NextResponse.json(
        {
          ok: false,
          errorCode: 'invalid_background',
          summary:
            'setBackground only accepts "white", "original", or an image URL. A scene description is not resolved automatically: call generateBackground(scene), or searchBackground first and pass one of the returned URLs.',
        },
        { status: 400 }
      );
    }
    return NextResponse.json({ ok: true });
  } catch (error) {
    return NextResponse.json({ ok: false, errorCode: 'validation_failed', summary: error instanceof Error ? error.message : String(error) }, { status: 400 });
  }
});
