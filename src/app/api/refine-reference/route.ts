import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { saveUpload, fileUrl } from '@/lib/storage';
import { getProvider, type TryOnResult } from '@/lib/providers';
import { logCall } from '@/lib/logger';
import { MAX_REMOTE_BYTES, readCapped, sniffPhoto, type Photo } from '@/app/api/_lib/upload';
import { assertPublicUrl, BlockedUrlError, fetchPublic } from '@/app/api/_lib/urls';
import { spendGuard } from '@/app/api/_lib/access';
import { blockedUrlResponse, errText, providerFailure, redactSecrets } from '@/app/api/_lib/guards';
import { withOwner } from '@/lib/route';
import { currentOwner } from '@/lib/owner';

// Two provider calls (image generation + save) can legitimately run for
// minutes; declare the ceiling so a hosting runtime does not cut the response
// in half.
export const maxDuration = 300;

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

async function download(rawUrl: string): Promise<Photo | null> {
  let url: URL;
  try {
    url = await assertPublicUrl(rawUrl);
  } catch (err) {
    // A blocked target is a client error, not a download failure.
    if (err instanceof BlockedUrlError) throw err;
    return null;
  }

  const c = new AbortController();
  const t = setTimeout(() => c.abort(), 25000);
  try {
    const res = await fetchPublic(url.toString(), { headers: { 'User-Agent': UA }, signal: c.signal });
    if (!res.ok) return null;
    let buf: Buffer;
    try {
      buf = await readCapped(res, MAX_REMOTE_BYTES);
    } catch {
      return null;
    }
    if (buf.length < 2000) return null;
    return sniffPhoto(buf);
  } catch (err) {
    if (err instanceof BlockedUrlError) throw err;
    return null;
  } finally {
    clearTimeout(t);
  }
}

// IMPORTANT: this never changes the active reference. The ORIGINAL uploaded
// photo is always the person source. It only produces a preview image so the
// user can see what a background would look like; the real background is applied
// per-fit via outfit_recipe.background at generation time.
export const POST = withOwner(async function POST(req: NextRequest) {
  const t0 = Date.now();
  // Cost gate first: one paid image generation plus a possible download. Outside
  // the try so a guard failure is never reported as "preview failed".
  const gate = spendGuard();
  if (gate) return NextResponse.json(gate.body, { status: gate.status });
  try {
    const body: Record<string, unknown> = await req.json();
    const backgroundUrl = typeof body.backgroundUrl === 'string' && body.backgroundUrl.trim() ? body.backgroundUrl.trim() : '';

    const db = getDb();
    const owner = currentOwner();
    const profile = db.prepare('SELECT id FROM user_profile WHERE owner_id = ? ORDER BY id LIMIT 1').get(owner) as { id: number } | undefined;
    if (!profile) {
      return NextResponse.json({ error: 'no profile yet' }, { status: 400 });
    }
    const ref = db
      .prepare('SELECT id, path FROM reference_image WHERE profile_id = ? AND active = 1 AND owner_id = ? ORDER BY id DESC LIMIT 1')
      .get(profile.id, owner) as { id: number; path: string } | undefined;
    if (!ref) {
      return NextResponse.json({ error: 'no reference photo yet' }, { status: 400 });
    }

    let bgPath = '';
    if (backgroundUrl) {
      const bg = await download(backgroundUrl);
      if (!bg) {
        return NextResponse.json({ error: 'could not download the background image' }, { status: 400 });
      }
      bgPath = saveUpload(bg.buffer, `bg${bg.ext}`).path;
    }

    const provider = getProvider('openrouter');
    const prompt = backgroundUrl
      ? 'Keep the exact same person unchanged — same face, hair, skin tone, body proportions, pose, and lighting on the person. ' +
        'Use the SECOND reference image as the new background scene: place the person naturally into that environment, full body visible, ' +
        'with realistic lighting and shadows that fit the scene. Remove the original background. Do not alter the person in any way.'
      : 'Remove the background completely. Keep the exact same person unchanged — same face, hair, skin tone, body proportions, pose, clothing, and lighting on the person. ' +
        'Place them centered, full body visible, on a seamless pure white studio background with soft even lighting. Photorealistic. Do not alter the person in any way.';

    let result: TryOnResult;
    try {
      result = await provider.generate({
        referenceImagePath: ref.path,
        slots: bgPath ? [{ slot: 'background', category: 'background', imagePath: bgPath }] : [],
        outfitName: 'Background preview',
        bodyProfile: { heightCm: null, weightKg: null, build: '', fitPrefs: '' },
        prompt,
      });
    } catch (err) {
      const failure = providerFailure(err);
      logCall('image', 'refine-preview', {
        ms: Date.now() - t0,
        ok: false,
        error: redactSecrets(errText(err)).slice(0, 300),
      });
      return NextResponse.json(failure.body, { status: failure.status });
    }

    const bytes = Buffer.from(result.bytesBase64, 'base64');
    const photo = sniffPhoto(bytes);
    if (!photo) {
      logCall('image', 'refine-preview', { model: result.model, ms: Date.now() - t0, ok: false, error: 'unusable image bytes' });
      return NextResponse.json(
        { error: 'image generation returned an unusable image', code: 'provider_bad_response' },
        { status: 502 }
      );
    }
    const saved = saveUpload(bytes, `preview${photo.ext}`);

    // NOTE: active reference is NOT touched — the original stays the person.
    logCall('image', 'refine-preview', { model: result.model, ms: Date.now() - t0, ok: true, cost: result.costUsd, detail: { background: !!backgroundUrl } });
    return NextResponse.json({
      ok: true,
      imageUrl: fileUrl('uploads', saved.path),
      model: result.model,
      preview: true,
    });
  } catch (err) {
    if (err instanceof BlockedUrlError) return blockedUrlResponse();
    logCall('image', 'refine-preview', { ms: Date.now() - t0, ok: false, error: redactSecrets(errText(err)).slice(0, 300) });
    return NextResponse.json({ error: 'preview failed', code: 'preview_failed' }, { status: 500 });
  }
});
