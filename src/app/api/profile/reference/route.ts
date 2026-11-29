import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { saveUpload, fileUrl } from '@/lib/storage';
import { readPhoto, readUploadForm } from '@/app/api/_lib/upload';
import { errText, redactSecrets } from '@/app/api/_lib/guards';
import { logCall } from '@/lib/logger';

export async function POST(req: NextRequest) {
  try {
    const parsed = await readUploadForm(req);
    if (!parsed.ok) return parsed.response;
    const form = parsed.form;
    const replace = form.get('replace') === '1';

    // Validate the bytes before touching the DB, so a rejected upload cannot
    // create an empty profile row.
    const photo = await readPhoto(form.get('file'));
    if (!photo.ok) return photo.response;

    const db = getDb();
    const existing = db.prepare('SELECT id FROM user_profile ORDER BY id LIMIT 1').get() as { id: number } | undefined;
    let profileId: number;
    if (existing) {
      profileId = existing.id;
    } else {
      const info = db
        .prepare('INSERT INTO user_profile (display_name) VALUES (?)')
        .run('');
      profileId = Number(info.lastInsertRowid);
    }

    // Guard: never overwrite the original reference photo unless explicitly
    // asked to replace it. This protects the user's base image from being lost
    // by an accidental drop or a stale client state.
    const active = db
      .prepare('SELECT id, path, created_at FROM reference_image WHERE profile_id = ? AND active = 1 ORDER BY id DESC LIMIT 1')
      .get(profileId) as { id: number; path: string; created_at: string } | undefined;
    if (active && !replace) {
      return NextResponse.json({
        ok: true,
        kept: true,
        message: 'A reference photo already exists; it was not overwritten.',
        imageUrl: fileUrl('uploads', active.path),
        id: active.id,
        createdAt: active.created_at,
      });
    }

    const saved = saveUpload(photo.photo.buffer, `reference${photo.photo.ext}`);

    db.prepare('UPDATE reference_image SET active = 0 WHERE profile_id = ?').run(profileId);
    const info = db
      .prepare('INSERT INTO reference_image (profile_id, path, active) VALUES (?, ?, 1)')
      .run(profileId, saved.path);
    db.prepare("UPDATE user_profile SET consent_at = datetime('now') WHERE id = ?").run(profileId);

    return NextResponse.json({
      ok: true,
      imageUrl: fileUrl('uploads', saved.path),
      id: Number(info.lastInsertRowid),
    });
  } catch (err) {
    logCall('vision', 'reference-upload', { ok: false, error: redactSecrets(errText(err)).slice(0, 200) });
    return NextResponse.json({ error: 'upload failed', code: 'upload_failed' }, { status: 500 });
  }
}
