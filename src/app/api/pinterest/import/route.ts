import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { saveUpload, uploadNameFor, fileUrl } from '@/lib/storage';
import { searchPinterest, boardPins } from '@/lib/pinterest';
import { logCall } from '@/lib/logger';
import { MAX_REMOTE_BYTES, imageDims, readCapped, sniffPhoto, type Photo } from '@/app/api/_lib/upload';
import { assertPublicUrl, BlockedUrlError, fetchPublic } from '@/app/api/_lib/urls';
import { trackDecompose, trackTagging } from '@/app/api/_lib/work';
import { errText, redactSecrets } from '@/app/api/_lib/guards';
import { withOwner } from '@/lib/route';
import { currentOwner } from '@/lib/owner';

// Scraping + N downloads + tagging can run for minutes; keep the response
// deadline explicit and stop the loop before the runtime kills the request.
export const maxDuration = 300;
const IMPORT_BUDGET_MS = 240_000;

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

// Playwright's "no browser installed" message ("Executable doesn't exist at …",
// "run npx playwright install"). A clone with no system Chrome/Edge hits this on
// the first scrape, so it deserves a 503 that names the fix rather than a
// generic pinterest_unavailable.
const BROWSER_MISSING_RE =
  /executable doesn'?t exist|playwright install|download new browsers|just installed or updated/i;

function browserMissingResponse(): NextResponse {
  return NextResponse.json(
    {
      error:
        'Pinterest needs a headless browser: run `npx playwright install chromium` in the app folder, then retry',
      code: 'pinterest_browser_missing',
    },
    { status: 503 }
  );
}

async function download(rawUrl: string): Promise<Photo | null> {
  let url: URL;
  try {
    url = await assertPublicUrl(rawUrl);
  } catch {
    return null;
  }

  const c = new AbortController();
  const t = setTimeout(() => c.abort(), 25000);
  try {
    const res = await fetchPublic(url.toString(), {
      headers: { 'User-Agent': UA, Referer: 'https://www.pinterest.com/' },
      signal: c.signal,
    });
    if (!res.ok) return null;
    let buf: Buffer;
    try {
      buf = await readCapped(res, MAX_REMOTE_BYTES);
    } catch {
      return null;
    }
    if (buf.length < 2000) return null;
    return sniffPhoto(buf);
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

export const POST = withOwner(async function POST(req: NextRequest) {
  const t0 = Date.now();
  try {
    const body: Record<string, unknown> = await req.json();
    const query = typeof body.query === 'string' && body.query.trim() ? body.query.trim() : '';
    const rawBoardUrl = typeof body.boardUrl === 'string' && body.boardUrl.trim() ? body.boardUrl.trim() : '';
    const requested = Number(body.limit);
    const limit = Number.isFinite(requested) ? Math.min(Math.max(1, Math.floor(requested)), 8) : 8;

    // A board URL drives a real browser. Only Pinterest hosts are allowed, and
    // the resolved address is still vetted so a poisoned DNS answer cannot send
    // the headless browser at an internal service.
    let boardUrl = '';
    if (rawBoardUrl) {
      let parsed: URL;
      try {
        parsed = await assertPublicUrl(rawBoardUrl);
      } catch (err) {
        if (err instanceof BlockedUrlError) {
          return NextResponse.json(
            { error: 'boardUrl must be a public pinterest.com link', code: 'invalid_board_url' },
            { status: 400 }
          );
        }
        throw err;
      }
      const host = parsed.hostname.toLowerCase();
      if (host !== 'pinterest.com' && !host.endsWith('.pinterest.com')) {
        return NextResponse.json(
          { error: 'boardUrl must be a pinterest.com link', code: 'invalid_board_url' },
          { status: 400 }
        );
      }
      boardUrl = parsed.toString();
    }

    if (!query && !boardUrl) {
      return NextResponse.json(
        { error: 'Provide a search query or a Pinterest board URL', code: 'missing_target' },
        { status: 400 }
      );
    }

    let pins: Awaited<ReturnType<typeof searchPinterest>>;
    try {
      pins = boardUrl ? await boardPins(boardUrl, limit) : await searchPinterest(query, limit);
    } catch (err) {
      logCall('pinterest', 'scrape', { ms: Date.now() - t0, ok: false, error: redactSecrets(errText(err)).slice(0, 200) });
      if (BROWSER_MISSING_RE.test(errText(err))) return browserMissingResponse();
      return NextResponse.json({ error: 'pinterest could not be reached', code: 'pinterest_unavailable' }, { status: 502 });
    }
    logCall('pinterest', 'scrape', { ms: Date.now() - t0, ok: pins.length > 0, detail: { found: pins.length, query: query || boardUrl } });

    const db = getDb();
    const owner = currentOwner();
    const imported: Array<{ id: number; imageUrl: string }> = [];
    let timedOut = false;
    for (const pin of pins) {
      if (Date.now() - t0 > IMPORT_BUDGET_MS) {
        timedOut = true;
        break;
      }
      const photo = await download(pin.imageUrl);
      if (!photo) continue;
      // Pinterest sometimes returns a small placeholder sprite instead of a pin
      // (observed: a 256x256 gradient PNG). A real garment photo is large, so a
      // tiny frame is not a garment — drop it rather than tag it as "other".
      const dims = imageDims(photo.buffer);
      if (dims && Math.min(dims.width, dims.height) < 400) {
        logCall('pinterest', 'skip-small', { detail: { w: dims.width, h: dims.height } });
        continue;
      }
      // Compute the hashed name first so an already-imported image is skipped,
      // and identical pins never create duplicate closet items.
      const name = uploadNameFor(photo.buffer, `pin${photo.ext}`);
      const existing = db
        .prepare('SELECT id, image_path FROM closet_item WHERE image_path = ? AND archived = 0 AND owner_id = ? LIMIT 1')
        .get(name, owner) as { id: number; image_path: string } | undefined;
      if (existing) {
        imported.push({ id: existing.id, imageUrl: fileUrl('uploads', existing.image_path) });
        continue;
      }
      const saved = saveUpload(photo.buffer, `pin${photo.ext}`);
      const info = db
        .prepare('INSERT INTO closet_item (image_path, category, source_name, decompose_status, owner_id) VALUES (?, ?, ?, ?, ?)')
        .run(saved.path, 'other', pin.imageUrl, 'queued', owner);
      const itemId = Number(info.lastInsertRowid);
      trackTagging(itemId, owner);
      trackDecompose(itemId, owner);
      imported.push({ id: itemId, imageUrl: fileUrl('uploads', saved.path) });
    }

    logCall('pinterest', 'import', { ms: Date.now() - t0, ok: imported.length > 0, detail: { imported: imported.length, timedOut } });
    return NextResponse.json({ ok: true, found: pins.length, imported: imported.length, items: imported, timedOut });
  } catch (err) {
    logCall('pinterest', 'import', { ms: Date.now() - t0, ok: false, error: redactSecrets(errText(err)).slice(0, 400) });
    return NextResponse.json({ error: 'pinterest import failed', code: 'pinterest_failed' }, { status: 500 });
  }
});
