import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { toVideo } from '@/lib/videos';

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const db = getDb();
    const { id } = await params;
    const row = db
      .prepare(
        `SELECT v.*, l.image_path AS look_image_path, r.name AS recipe_name
         FROM video_job v
         JOIN generated_look l ON l.id = v.look_id
         JOIN try_on_job j ON j.id = l.job_id
         JOIN outfit_recipe r ON r.id = j.recipe_id
         WHERE v.id = ?`
      )
      .get(id);
    if (!row) {
      return NextResponse.json({ error: 'video job not found' }, { status: 404 });
    }
    return NextResponse.json(toVideo(row as Parameters<typeof toVideo>[0]));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const db = getDb();
    const { id } = await params;
    const existing = db.prepare('SELECT id FROM video_job WHERE id = ?').get(id);
    if (!existing) {
      return NextResponse.json({ error: 'video job not found' }, { status: 404 });
    }
    db.prepare('DELETE FROM video_job WHERE id = ?').run(id);
    return NextResponse.json({ ok: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}