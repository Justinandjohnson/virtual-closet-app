import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { saveUpload, fileUrl } from '@/lib/storage';
import { CATEGORIES } from '@/lib/types';
import type { ClosetItemRow } from '@/lib/types';
import { readPhoto, readUploadForm } from '@/app/api/_lib/upload';
import { trackDecompose, trackTagging } from '@/app/api/_lib/work';
import { errText, redactSecrets } from '@/app/api/_lib/guards';
import { logCall } from '@/lib/logger';
import { withOwner } from '@/lib/route';
import { currentOwner } from '@/lib/owner';

function withImageUrl(row: ClosetItemRow) {
  return { ...row, imageUrl: fileUrl('uploads', row.image_path) };
}

export const GET = withOwner(async function GET(req: NextRequest) {
  try {
    const db = getDb();
    const owner = currentOwner();
    const category = req.nextUrl.searchParams.get('category');

    const rows = category
      ? db
          .prepare('SELECT * FROM closet_item WHERE archived = 0 AND category = ? AND owner_id = ? ORDER BY created_at DESC, id DESC')
          .all(category, owner) as ClosetItemRow[]
      : db.prepare('SELECT * FROM closet_item WHERE archived = 0 AND owner_id = ? ORDER BY created_at DESC, id DESC').all(owner) as ClosetItemRow[];

    return NextResponse.json(rows.map(withImageUrl));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
});

export const POST = withOwner(async function POST(req: NextRequest) {
  try {
    const db = getDb();
    const owner = currentOwner();
    const parsed = await readUploadForm(req);
    if (!parsed.ok) return parsed.response;
    const form = parsed.form;
    const photo = await readPhoto(form.get('file'));
    if (!photo.ok) return photo.response;

    // Content-hashed filename: identical images collide on the same name, so we
    // can cheaply avoid duplicates no matter how many times the user drops it.
    // The extension comes from the sniffed bytes, never from the client.
    const saved = saveUpload(photo.photo.buffer, `upload${photo.photo.ext}`);

    const existing = db
      .prepare('SELECT * FROM closet_item WHERE image_path = ? AND archived = 0 AND owner_id = ? ORDER BY id LIMIT 1')
      .get(saved.path, owner) as ClosetItemRow | undefined;
    if (existing) {
      return NextResponse.json({ ...withImageUrl(existing), duplicate: true });
    }

    let category = form.get('category');
    if (!category || typeof category !== 'string' || !(CATEGORIES as readonly string[]).includes(category)) {
      category = 'other';
    }
    const str = (v: FormDataEntryValue | null) => (typeof v === 'string' ? v : '');

    const info = db
      .prepare(
        `INSERT INTO closet_item (image_path, category, colors, material, notes, source_name, tag_status, tag_error, owner_id)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', NULL, ?)`
      )
      .run(
        saved.path,
        category,
        str(form.get('colors')),
        str(form.get('material')),
        str(form.get('notes')),
        str(form.get('source_name')),
        owner
      );

    const itemId = Number(info.lastInsertRowid);
    trackTagging(itemId, owner);
    // Break the photo into individual garments (summary + per-garment crops).
    // Best-effort and async; runs OUTSIDE the generation queue so it never
    // delays a try-on.
    db.prepare("UPDATE closet_item SET decompose_status = 'queued' WHERE id = ? AND owner_id = ?").run(itemId, owner);
    trackDecompose(itemId, owner);
    const row = db.prepare('SELECT * FROM closet_item WHERE id = ? AND owner_id = ?').get(itemId, owner) as ClosetItemRow;
    return NextResponse.json(withImageUrl(row));
  } catch (err) {
    logCall('vision', 'upload', { ok: false, error: redactSecrets(errText(err)).slice(0, 200) });
    return NextResponse.json({ error: 'upload failed', code: 'upload_failed' }, { status: 500 });
  }
});
