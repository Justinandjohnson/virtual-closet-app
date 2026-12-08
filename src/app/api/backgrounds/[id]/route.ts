import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { withOwner } from '@/lib/route';
import { currentOwner } from '@/lib/owner';

export const DELETE = withOwner(async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const db = getDb();
    const owner = currentOwner();
    const { id } = await params;
    db.prepare('UPDATE background_asset SET archived = 1 WHERE id = ? AND owner_id = ?').run(id, owner);
    return NextResponse.json({ ok: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
});