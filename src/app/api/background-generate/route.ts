import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { saveUpload, fileUrl } from '@/lib/storage';
import { getProvider, type TryOnResult } from '@/lib/providers';
import { logCall } from '@/lib/logger';
import { sniffPhoto } from '@/app/api/_lib/upload';
import { spendGuard } from '@/app/api/_lib/access';
import { errText, providerFailure, redactSecrets } from '@/app/api/_lib/guards';
import { withOwner } from '@/lib/route';
import { currentOwner } from '@/lib/owner';

// Two sequential generations: this is the longest synchronous route in the app.
export const maxDuration = 300;

// Generate a brand-new background image from a text description, then composite
// the person (from the active reference) onto it. The ORIGINAL reference photo
// is never overwritten — the result is returned as a new image the UI can show.
export const POST = withOwner(async function POST(req: NextRequest) {
  const t0 = Date.now();
  // Cost gate first: this route runs TWO paid generations. Running it outside
  // the try keeps a guard failure from being reported as a generation failure.
  const gate = spendGuard();
  if (gate) return NextResponse.json(gate.body, { status: gate.status });
  try {
    const body: Record<string, unknown> = await req.json();
    const scene = typeof body.scene === 'string' && body.scene.trim() ? body.scene.trim() : '';
    if (!scene) {
      return NextResponse.json({ error: 'a scene description is required' }, { status: 400 });
    }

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

    // Step 1: generate the background scene (empty background, no person).
    const provider = getProvider('openrouter');
    let bgResult: TryOnResult;
    try {
      bgResult = await provider.generate({
        referenceImagePath: ref.path, // context for scale/composition, not copied
        slots: [],
        outfitName: 'Background generation',
        bodyProfile: { heightCm: null, weightKg: null, build: '', fitPrefs: '' },
        prompt:
          `A photorealistic background scene, EMPTY with no people: ${scene}. Wide shot, even soft lighting, high resolution. No text, no watermark. The scene should leave clear open space in the center for a person.`,
      });
    } catch (err) {
      const failure = providerFailure(err);
      logCall('image', 'background-generate', {
        ms: Date.now() - t0,
        ok: false,
        error: redactSecrets(errText(err)).slice(0, 300),
      });
      return NextResponse.json(failure.body, { status: failure.status });
    }

    const bgBytes = Buffer.from(bgResult.bytesBase64, 'base64');
    const bgPhoto = sniffPhoto(bgBytes);
    if (!bgPhoto) {
      logCall('image', 'background-generate', { model: bgResult.model, ms: Date.now() - t0, ok: false, error: 'unusable background bytes' });
      return NextResponse.json(
        { error: 'image generation returned an unusable image', code: 'provider_bad_response' },
        { status: 502 }
      );
    }
    const bgSaved = saveUpload(bgBytes, `bgscene${bgPhoto.ext}`);
    // Persist the generated scene into the background library so it's selectable
    // in the picker and reusable across fits.
    const existingBg = db.prepare('SELECT id FROM background_asset WHERE image_path = ? AND archived = 0 AND owner_id = ? LIMIT 1').get(bgSaved.path, owner) as { id: number } | undefined;
    if (!existingBg) {
      db.prepare('INSERT INTO background_asset (image_path, source, label, owner_id) VALUES (?, ?, ?, ?)').run(bgSaved.path, 'generated', scene, owner);
    }
    logCall('image', 'background-generate', { model: bgResult.model, ms: Date.now() - t0, ok: true, cost: bgResult.costUsd });

    // Step 2: composite the person from the ORIGINAL reference onto that scene.
    let compResult: TryOnResult;
    try {
      compResult = await provider.generate({
        referenceImagePath: ref.path,
        slots: [{ slot: 'background', category: 'background', imagePath: bgSaved.path }],
        outfitName: 'Background composite',
        bodyProfile: { heightCm: null, weightKg: null, build: '', fitPrefs: '' },
        prompt:
          'Keep the exact same person unchanged — same face, hair, skin tone, body proportions, pose, and lighting on the person. ' +
          'Use the SECOND reference image as the new background scene: place the person naturally into that environment, full body visible, ' +
          'with realistic lighting and shadows that fit the scene. Remove the original background. Do not alter the person in any way.',
      });
    } catch (err) {
      const failure = providerFailure(err);
      logCall('image', 'background-composite', {
        ms: Date.now() - t0,
        ok: false,
        error: redactSecrets(errText(err)).slice(0, 300),
      });
      return NextResponse.json(failure.body, { status: failure.status });
    }

    const bytes = Buffer.from(compResult.bytesBase64, 'base64');
    const photo = sniffPhoto(bytes);
    if (!photo) {
      logCall('image', 'background-composite', { model: compResult.model, ms: Date.now() - t0, ok: false, error: 'unusable composite bytes' });
      return NextResponse.json(
        { error: 'image generation returned an unusable image', code: 'provider_bad_response' },
        { status: 502 }
      );
    }
    const saved = saveUpload(bytes, `bgcomposite${photo.ext}`);
    logCall('image', 'background-composite', { model: compResult.model, ms: Date.now() - t0, ok: true, cost: compResult.costUsd });

    return NextResponse.json({
      ok: true,
      imageUrl: fileUrl('uploads', saved.path),
      backgroundUrl: fileUrl('uploads', bgSaved.path),
      model: compResult.model,
    });
  } catch (err) {
    logCall('image', 'background-generate', { ms: Date.now() - t0, ok: false, error: redactSecrets(errText(err)).slice(0, 300) });
    return NextResponse.json({ error: 'background generation failed', code: 'background_failed' }, { status: 500 });
  }
});
