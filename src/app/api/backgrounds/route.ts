import fs from 'node:fs';
import path from 'node:path';
import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { saveUpload, uploadNameFor, fileUrl, resolveFilePath } from '@/lib/storage';
import {
  MAX_REMOTE_BYTES,
  readCapped,
  readPhoto,
  readUploadForm,
  sniffPhoto,
} from '@/app/api/_lib/upload';
import { assertPublicUrl, BlockedUrlError, fetchPublic } from '@/app/api/_lib/urls';
import { blockedUrlResponse, errText, redactSecrets } from '@/app/api/_lib/guards';
import { logCall } from '@/lib/logger';
import type { BackgroundAssetRow } from '@/lib/types';
import { withOwner } from '@/lib/route';
import { currentOwner } from '@/lib/owner';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';

const PHOTO_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp']);

function toBg(row: BackgroundAssetRow) {
  return { id: row.id, imageUrl: fileUrl('uploads', row.image_path), source: row.source, label: row.label, createdAt: row.created_at };
}

async function saveFromBuffer(db: ReturnType<typeof getDb>, owner: string, buf: Buffer, filename: string, source: string, label: string) {
  const name = uploadNameFor(buf, filename);
  const existing = db.prepare('SELECT * FROM background_asset WHERE image_path = ? AND archived = 0 AND owner_id = ? ORDER BY id LIMIT 1').get(name, owner) as BackgroundAssetRow | undefined;
  if (existing) return existing;
  const saved = saveUpload(buf, filename);
  const info = db.prepare('INSERT INTO background_asset (image_path, source, label, owner_id) VALUES (?, ?, ?, ?)').run(saved.path, source, label, owner);
  return db.prepare('SELECT * FROM background_asset WHERE id = ? AND owner_id = ?').get(info.lastInsertRowid, owner) as BackgroundAssetRow;
}

export const GET = withOwner(async function GET(_req: NextRequest) {
  try {
    const db = getDb();
    const owner = currentOwner();
    const rows = db.prepare('SELECT * FROM background_asset WHERE archived = 0 AND owner_id = ? ORDER BY id DESC').all(owner) as BackgroundAssetRow[];
    return NextResponse.json(rows.map(toBg));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
});

// Create a background asset from: a multipart file upload, a remote URL, or a
// locally-saved upload path (e.g. a generated scene). Body:
//   multipart: { file, label?, source? }
//   json:      { url? | imagePath?, label?, source? }
export const POST = withOwner(async function POST(req: NextRequest) {
  try {
    const db = getDb();
    const owner = currentOwner();
    const ct = req.headers.get('content-type') || '';

    if (ct.includes('multipart/form-data')) {
      const parsed = await readUploadForm(req);
      if (!parsed.ok) return parsed.response;
      const form = parsed.form;
      const photo = await readPhoto(form.get('file'));
      if (!photo.ok) return photo.response;
      if (photo.photo.buffer.length < 2000) return NextResponse.json({ error: 'file too small' }, { status: 400 });
      const lbl = typeof form.get('label') === 'string' ? String(form.get('label')) : '';
      const src = form.get('source') === 'pinterest' || form.get('source') === 'generated' ? String(form.get('source')) : 'upload';
      const row = await saveFromBuffer(db, owner, photo.photo.buffer, `background${photo.photo.ext}`, src, lbl);
      return NextResponse.json(toBg(row));
    }

    const body: Record<string, unknown> = await req.json();
    const lbl = typeof body.label === 'string' ? body.label : '';
    const src =
      body.source === 'pinterest' || body.source === 'generated' || body.source === 'upload'
        ? body.source
        : 'upload';

    // A locally-stored upload path (already saved, e.g. generated scene).
    if (typeof body.imagePath === 'string' && body.imagePath.startsWith('/api/files/uploads/')) {
      const name = path.basename(body.imagePath.split('/').pop() ?? '');
      if (!PHOTO_EXT.has(path.extname(name).toLowerCase())) {
        return NextResponse.json({ error: 'not a supported image' }, { status: 400 });
      }
      let exists = false;
      try {
        exists = fs.existsSync(resolveFilePath('uploads', name));
      } catch {
        exists = false;
      }
      if (!exists) {
        return NextResponse.json({ error: 'that image does not exist' }, { status: 400 });
      }
      const existing = db.prepare('SELECT * FROM background_asset WHERE image_path = ? AND archived = 0 AND owner_id = ? LIMIT 1').get(name, owner) as BackgroundAssetRow | undefined;
      const row = existing
        ? existing
        : (db.prepare('INSERT INTO background_asset (image_path, source, label, owner_id) VALUES (?, ?, ?, ?)').run(name, src, lbl, owner),
          db.prepare('SELECT * FROM background_asset WHERE image_path = ? AND owner_id = ? LIMIT 1').get(name, owner) as BackgroundAssetRow);
      return NextResponse.json(toBg(row));
    }

    // Remote URL: download then store. The URL and every redirect hop is vetted
    // before the request leaves the host.
    if (typeof body.url === 'string' && body.url.trim()) {
      let target: URL;
      try {
        target = await assertPublicUrl(body.url.trim());
      } catch (err) {
        if (err instanceof BlockedUrlError) return blockedUrlResponse();
        throw err;
      }

      const c = new AbortController();
      const t = setTimeout(() => c.abort(), 25000);
      try {
        const res = await fetchPublic(target.toString(), {
          headers: { 'User-Agent': UA },
          signal: c.signal,
        });
        if (!res.ok) {
          return NextResponse.json({ error: 'could not download image', code: 'fetch_failed' }, { status: 502 });
        }
        let buf: Buffer;
        try {
          buf = await readCapped(res, MAX_REMOTE_BYTES);
        } catch (err) {
          if (errText(err) === 'response too large') {
            return NextResponse.json({ error: 'image is too large', code: 'payload_too_large' }, { status: 413 });
          }
          return NextResponse.json({ error: 'could not download image', code: 'fetch_failed' }, { status: 502 });
        }
        const photo = sniffPhoto(buf);
        if (buf.length < 2000 || !photo) {
          return NextResponse.json({ error: 'not a valid image' }, { status: 400 });
        }
        const row = await saveFromBuffer(db, owner, buf, `background${photo.ext}`, src === 'upload' ? 'pinterest' : src, lbl || 'Pinterest background');
        return NextResponse.json(toBg(row));
      } finally {
        clearTimeout(t);
      }
    }

    return NextResponse.json({ error: 'provide a file, url, or imagePath' }, { status: 400 });
  } catch (err) {
    if (err instanceof BlockedUrlError) return blockedUrlResponse();
    logCall('image', 'background-save', { ok: false, error: redactSecrets(errText(err)).slice(0, 200) });
    return NextResponse.json({ error: 'could not save the background', code: 'background_failed' }, { status: 500 });
  }
});
