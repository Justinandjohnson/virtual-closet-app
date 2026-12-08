import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { fileUrl } from '@/lib/storage';
import { CATEGORIES } from '@/lib/types';
import type { ClosetItemRow } from '@/lib/types';
import { withOwner } from '@/lib/route';
import { currentOwner } from '@/lib/owner';

function withImageUrl(row: ClosetItemRow) {
  return { ...row, imageUrl: fileUrl('uploads', row.image_path) };
}

export const PATCH = withOwner(async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const db = getDb();
    const owner = currentOwner();
    const { id } = await params;
    const body: Record<string, unknown> = await req.json();

    const existing = db.prepare('SELECT * FROM closet_item WHERE id = ? AND owner_id = ?').get(id, owner) as ClosetItemRow | undefined;
    if (!existing) {
      return NextResponse.json({ error: 'item not found' }, { status: 404 });
    }

    if (body.category !== undefined) {
      if (typeof body.category !== 'string' || !(CATEGORIES as readonly string[]).includes(body.category)) {
        return NextResponse.json({ error: `category must be one of: ${CATEGORIES.join(', ')}` }, { status: 400 });
      }
    }

    const sets: string[] = [];
    const vals: (string | number | null)[] = [];

    const fields: [string, unknown][] = [
      ['category', body.category],
      ['colors', body.colors],
      ['material', body.material],
      ['notes', body.notes],
      ['source_name', body.sourceName],
      ['description', body.description],
    ];
    for (const [col, v] of fields) {
      if (v !== undefined) {
        sets.push(`${col} = ?`);
        vals.push(String(v));
      }
    }
    if (body.archived !== undefined) {
      sets.push('archived = ?');
      vals.push(body.archived ? 1 : 0);
    }
    if (fields.some(([, value]) => value !== undefined)) {
      sets.push("tag_status = 'manual'", 'tag_error = NULL');
    }
    if (!sets.length) {
      return NextResponse.json(withImageUrl(existing));
    }

    vals.push(id, owner);
    db.prepare(`UPDATE closet_item SET ${sets.join(', ')} WHERE id = ? AND owner_id = ?`).run(...vals);

    const row = db.prepare('SELECT * FROM closet_item WHERE id = ? AND owner_id = ?').get(id, owner) as ClosetItemRow;
    return NextResponse.json(withImageUrl(row));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
});

export const DELETE = withOwner(async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const db = getDb();
    const owner = currentOwner();
    const { id } = await params;
    db.prepare('UPDATE closet_item SET archived = 1 WHERE id = ? AND owner_id = ?').run(id, owner);
    return NextResponse.json({ ok: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
});
