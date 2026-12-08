import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { saveUpload, fileUrl } from '@/lib/storage';
import { MAX_REMOTE_BYTES, readCapped, sniffPhoto } from '@/app/api/_lib/upload';
import { assertPublicUrl, BlockedUrlError, fetchPublic } from '@/app/api/_lib/urls';
import { blockedUrlResponse, errText, redactSecrets } from '@/app/api/_lib/guards';
import { trackDecompose, trackTagging } from '@/app/api/_lib/work';
import { logCall } from '@/lib/logger';
import { withOwner } from '@/lib/route';
import { currentOwner } from '@/lib/owner';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';

class UpstreamError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UpstreamError';
  }
}

// Fetch an image for import. Returns the raw bytes; the caller sniffs the real
// container. Upstream status/content-type are logged, never echoed: that echo
// turned this route into a port scanner for the host's network.
async function fetchImage(rawUrl: string): Promise<Buffer> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const url = await assertPublicUrl(rawUrl);
    const res = await fetchPublic(url.toString(), {
      signal: controller.signal,
      headers: { 'User-Agent': UA, Accept: 'image/*,text/html;q=0.5,*/*;q=0.1' },
    });
    if (!res.ok) throw new UpstreamError(`HTTP ${res.status}`);

    const buffer = await readCapped(res, MAX_REMOTE_BYTES);
    if (sniffPhoto(buffer)) return buffer;

    // Some URLs (e.g. Pinterest pins, social shares) return an HTML page with an
    // og:image meta tag instead of the image directly.
    const looksLikeHtml =
      (res.headers.get('content-type') || '').toLowerCase().includes('text/html') ||
      buffer.subarray(0, 512).toString('utf8').toLowerCase().includes('<html');
    if (looksLikeHtml) {
      const html = buffer.toString('utf8');
      const og =
        html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i) ||
        html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i);
      if (og && og[1]) {
        let imgUrl: string;
        try {
          imgUrl = new URL(og[1].replace(/&amp;/g, '&'), res.url || url.toString()).toString();
        } catch {
          throw new UpstreamError('invalid og:image');
        }
        const imgRes = await fetchPublic(imgUrl, {
          signal: controller.signal,
          headers: { 'User-Agent': UA },
        });
        if (!imgRes.ok) throw new UpstreamError(`HTTP ${imgRes.status}`);
        const img = await readCapped(imgRes, MAX_REMOTE_BYTES);
        if (sniffPhoto(img)) return img;
      }
    }

    throw new UpstreamError('response was not a photo');
  } finally {
    clearTimeout(timer);
  }
}

export const POST = withOwner(async function POST(req: NextRequest) {
  try {
    const body: Record<string, unknown> = await req.json();
    const url = typeof body.url === 'string' ? body.url.trim() : '';
    const kind = body.kind === 'reference' ? 'reference' : 'item';
    const replace = body.replace === true;
    if (!url) {
      return NextResponse.json({ error: 'a valid http(s) URL is required' }, { status: 400 });
    }

    let buffer: Buffer;
    try {
      buffer = await fetchImage(url);
    } catch (err) {
      if (err instanceof BlockedUrlError) return blockedUrlResponse();
      if (err instanceof UpstreamError) {
        logCall('image', 'import-url', { ok: false, error: redactSecrets(err.message).slice(0, 200) });
        return NextResponse.json(
          { error: 'could not download that image', code: 'fetch_failed' },
          { status: 502 }
        );
      }
      if (errText(err) === 'response too large') {
        return NextResponse.json({ error: 'image is too large', code: 'payload_too_large' }, { status: 413 });
      }
      throw err;
    }

    const photo = sniffPhoto(buffer);
    if (!photo) {
      return NextResponse.json(
        { error: 'that URL did not return a supported image', code: 'unsupported_media_type' },
        { status: 400 }
      );
    }
    if (buffer.length > MAX_REMOTE_BYTES) {
      return NextResponse.json({ error: 'image is too large', code: 'payload_too_large' }, { status: 413 });
    }

    // Extension comes from the sniffed bytes, not the URL's last segment.
    const saved = saveUpload(buffer, `import${photo.ext}`);
    const db = getDb();
    const owner = currentOwner();

    if (kind === 'reference') {
      const existingProfile = db.prepare('SELECT id FROM user_profile WHERE owner_id = ? ORDER BY id LIMIT 1').get(owner) as { id: number } | undefined;
      const activeRef = existingProfile
        ? (db.prepare('SELECT id FROM reference_image WHERE profile_id = ? AND active = 1 AND owner_id = ? LIMIT 1').get(existingProfile.id, owner) as { id: number } | undefined)
        : undefined;
      // Protect the original reference: only set it if none exists yet, unless
      // the user explicitly asked to replace it.
      if (!activeRef || replace) {
        let profileId: number;
        if (existingProfile) {
          profileId = existingProfile.id;
        } else {
          const info = db.prepare('INSERT INTO user_profile (display_name, owner_id) VALUES (?, ?)').run('', owner);
          profileId = Number(info.lastInsertRowid);
        }
        db.prepare('UPDATE reference_image SET active = 0 WHERE profile_id = ? AND owner_id = ?').run(profileId, owner);
        const info = db
          .prepare('INSERT INTO reference_image (profile_id, path, active, owner_id) VALUES (?, ?, 1, ?)')
          .run(profileId, saved.path, owner);
        db.prepare("UPDATE user_profile SET consent_at = datetime('now') WHERE id = ? AND owner_id = ?").run(profileId, owner);
        return NextResponse.json({ ok: true, kind: 'reference', imageUrl: fileUrl('uploads', saved.path), id: Number(info.lastInsertRowid) });
      }
      // fall through: a reference already exists, so store this as a closet item
    }

    const existing = db
      .prepare('SELECT id FROM closet_item WHERE image_path = ? AND archived = 0 AND owner_id = ? LIMIT 1')
      .get(saved.path, owner) as { id: number } | undefined;
    if (existing) {
      return NextResponse.json({ ok: true, kind, imageUrl: fileUrl('uploads', saved.path), id: existing.id, duplicate: true });
    }

    const info = db
      .prepare('INSERT INTO closet_item (image_path, category, decompose_status, owner_id) VALUES (?, ?, ?, ?)')
      .run(saved.path, 'other', 'queued', owner);
    const itemId = Number(info.lastInsertRowid);
    trackTagging(itemId, owner);
    trackDecompose(itemId, owner);
    return NextResponse.json({ ok: true, kind, imageUrl: fileUrl('uploads', saved.path), id: itemId });
  } catch (err) {
    if (err instanceof BlockedUrlError) return blockedUrlResponse();
    logCall('image', 'import-url', { ok: false, error: redactSecrets(errText(err)).slice(0, 200) });
    return NextResponse.json({ error: 'import failed', code: 'import_failed' }, { status: 500 });
  }
});
