import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { toVideo } from '@/lib/videos';
import { withOwner } from '@/lib/route';
import { currentOwner } from '@/lib/owner';

export const GET = withOwner(async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const db = getDb();
    const owner = currentOwner();
    const { id } = await params;
    const row = db
      .prepare(
        `SELECT v.*, l.image_path AS look_image_path, r.name AS recipe_name
         FROM video_job v
         JOIN generated_look l ON l.id = v.look_id AND l.owner_id = ?
         JOIN try_on_job j ON j.id = l.job_id AND j.owner_id = ?
         JOIN outfit_recipe r ON r.id = j.recipe_id AND r.owner_id = ?
         WHERE v.id = ? AND v.owner_id = ?`
      )
      .get(owner, owner, owner, id, owner);
    if (!row) {
      return NextResponse.json({ error: 'video job not found' }, { status: 404 });
    }
    return NextResponse.json(toVideo(row as Parameters<typeof toVideo>[0]));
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
    const existing = db.prepare('SELECT id FROM video_job WHERE id = ? AND owner_id = ?').get(id, owner);
    if (!existing) {
      return NextResponse.json({ error: 'video job not found' }, { status: 404 });
    }
    db.prepare('DELETE FROM video_job WHERE id = ? AND owner_id = ?').run(id, owner);
    return NextResponse.json({ ok: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
});