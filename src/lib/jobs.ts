import { createHash } from 'node:crypto';
import { getDb, getDbAsync } from './db';
import { readFile, saveOutput } from './storage';
import { getProvider } from './providers';
import { agentTryOnPrompt } from './agent';
import { downloadAndStoreImage } from './background';
import { logCall } from './logger';
import type { TryOnInput } from './providers/types';
import { recordOperation } from './agentOperations';
import { parseJson } from './types';

function sha1(s: string): string {
  return createHash('sha1').update(s).digest('hex').slice(0, 10);
}

export async function runTryOnJob(jobId: number): Promise<void> {
  const db = await getDbAsync();
  const job = db.prepare('SELECT * FROM try_on_job WHERE id = ?').get(jobId) as
    | { id: number; recipe_id: number; provider: string; model: string; prompt: string; params: string; operation_id: string | null; status: string }
    | undefined;
  if (!job) return;
  const jobStart = Date.now();
  const trace = `job:${jobId}`;

  const claimed = db.prepare("UPDATE try_on_job SET status = 'running', updated_at = datetime('now') WHERE id = ? AND status = 'queued'").run(jobId);
  if (claimed.changes === 0) return;

  try {
    const recipe = db.prepare('SELECT * FROM outfit_recipe WHERE id = ?').get(job.recipe_id) as
      | { id: number; name: string; aesthetic: string; slots: string; background: string; garment_refs: string }
      | undefined;
    if (!recipe) throw new Error(`recipe ${job.recipe_id} not found`);

    const slotMap = parseJson<Record<string, number>>(recipe.slots, {});
    // Per-slot garment references { slot: 'g2' } → send that garment's CROP
    // instead of the whole photo.
    const garmentRefs = parseJson<Record<string, string>>(recipe.garment_refs ?? '{}', {});
    // Legacy safety: if an old recipe stored BOTH a whole-fit and body slots, the
    // body slots are the newer intent — never also send the whole-fit photo.
    if (Object.keys(slotMap).some((k) => k !== 'wholefit')) delete slotMap.wholefit;
    // Keep the slot name (shirt/outerwear/hat/...) so the model knows which
    // body part each image belongs to, instead of flattening to bare ids.
    const slotEntries = Object.entries(slotMap).filter((entry): entry is [string, number] => typeof entry[1] === 'number');
    const ids = slotEntries.map(([, id]) => id);
    const items: Record<number, { id: number; image_path: string; category: string; colors: string; material: string; notes: string; description: string; garments: string }> = {};
    if (ids.length) {
      const stmt = db.prepare("SELECT id, image_path, category, colors, material, notes, description, COALESCE(garments,'[]') AS garments FROM closet_item WHERE id IN (" + ids.map(() => '?').join(',') + ') AND archived = 0');
      for (const row of stmt.all(...ids) as Array<{ id: number; image_path: string; category: string; colors: string; material: string; notes: string; description: string; garments: string }>)
        items[row.id] = row;
    }

    // Per-fit background: 'white' or a scene image URL (applied at generation).
    // Scene URLs may be absolute (Pinterest) or relative storage paths
    // (/api/files/uploads/<name> from a generated background).
    let background: { kind: 'none' } | { kind: 'white' } | { kind: 'scene'; imagePath: string } = { kind: 'none' };
    if (recipe.background === 'white') {
      background = { kind: 'white' };
    } else if (recipe.background && /^https?:\/\//i.test(recipe.background)) {
      // Legacy recipes stored a remote URL; download it (with one retry) so the
      // background is applied reliably instead of being silently dropped.
      let name = await downloadAndStoreImage(recipe.background);
      if (!name) name = await downloadAndStoreImage(recipe.background);
      if (name) background = { kind: 'scene', imagePath: name };
    } else if (recipe.background && recipe.background.startsWith('/api/files/uploads/')) {
      // Already stored locally (generated background) — use the filename directly.
      const name = recipe.background.split('/').pop() ?? '';
      if (name) background = { kind: 'scene', imagePath: name };
    }

    const profile = db.prepare('SELECT id FROM user_profile ORDER BY id LIMIT 1').get() as { id: number } | undefined;
    let referenceImagePath = '';
    if (profile) {
      const ref = db.prepare('SELECT path FROM reference_image WHERE profile_id = ? AND active = 1 ORDER BY id DESC LIMIT 1').get(profile.id) as { path: string } | undefined;
      if (ref) referenceImagePath = ref.path;
    }

    const input: TryOnInput = {
      referenceImagePath,
      outfitName: recipe.name,
      aesthetic: recipe.aesthetic || undefined,
      slots: [
        ...slotEntries.map(([slotName, id]) => {
          const it = items[id];
          // If this slot references a specific garment piece, send its CROP
          // (so the model only ever sees the chosen garment, not the whole photo).
          let imagePath = it?.image_path ?? '';
          // A chosen garment piece must describe ITSELF, not its parent photo.
          // Copying the parent's tags told the model "shirt" for the trousers and
          // the boots that came out of the same picture (the shirt became the pants).
          let category = it?.category ?? 'other';
          let colors = it?.colors || undefined;
          let material = it?.material || undefined;
          let description = it?.description || undefined;
          const ref = garmentRefs[slotName];
          if (ref && it) {
            type Piece = { id: string; label?: string; category?: string; colors?: string; material?: string; description?: string; cropPath?: string };
            const gs = parseJson<Piece[]>(it.garments, []);
            const g = gs.find((x) => x.id === ref && x.cropPath);
            if (g?.cropPath) {
              imagePath = g.cropPath;
              if (g.category) category = g.category;
              if (g.colors) colors = g.colors;
              if (g.material) material = g.material;
              if (g.description) description = g.description;
            }
          }
          return {
            slot: slotName,
            category,
            imagePath,
            colors,
            material,
            notes: it?.notes || undefined,
            description,
          };
        }),
        ...(background.kind === 'scene' ? [{ slot: 'background', category: 'background', imagePath: background.imagePath }] : []),
      ],
      bodyProfile: {
        heightCm: profile ? (db.prepare('SELECT height_cm FROM user_profile WHERE id = ?').get(profile.id) as { height_cm: number | null }).height_cm : null,
        weightKg: profile ? (db.prepare('SELECT weight_kg FROM user_profile WHERE id = ?').get(profile.id) as { weight_kg: number | null }).weight_kg : null,
        build: profile ? (db.prepare('SELECT build FROM user_profile WHERE id = ?').get(profile.id) as { build: string }).build : '',
        fitPrefs: profile ? (db.prepare('SELECT fit_prefs FROM user_profile WHERE id = ?').get(profile.id) as { fit_prefs: string }).fit_prefs : '',
      },
      prompt: undefined,
      seed: undefined,
    };

    // Let the DeepSeek agent compose the try-on prompt from all item attributes,
    // tags and descriptions. Falls back to the deterministic builder if it fails.
    const built = job.prompt ? { prompt: job.prompt, agent: false, costUsd: null } : await agentTryOnPrompt(input);
    input.prompt = built.prompt;
    // ALWAYS force a full outfit replacement. The agent-composed prompt only
    // *sometimes* includes this, and when it's missing the model keeps the
    // person's ORIGINAL clothing — the original tee, jeans and shoes leaked into
    // the render even though they weren't in the fit. Appended every time so it
    // can never be omitted.
    if (!/OUTFIT REPLACEMENT/i.test(input.prompt)) {
      input.prompt +=
        '\nOUTFIT REPLACEMENT — MANDATORY: the person must wear ONLY the garments described above from the reference images. ' +
        'Completely REMOVE every article of clothing they are wearing in IMAGE 1 — the original top, jacket, trousers, shoes and hat — so that NONE of the original outfit remains. ' +
        'Do not copy, keep or blend any clothing from IMAGE 1; for any body area not covered by a selected garment use a plain neutral base layer, never the original item.';
    }
    // White background OR scene background: force it into the FINAL prompt so
    // the model renders exactly the requested backdrop. This MUST be appended
    // after the agent builds the prompt (the agent's mention is too weak and was
    // intermittently ignored — sometimes the original background survived).
    if (background.kind === 'white') {
      input.prompt +=
        '\nBACKGROUND: the entire background must be a seamless pure white studio background. Remove any original background.';
    } else if (background.kind === 'scene') {
      input.prompt +=
        '\nBACKGROUND — MANDATORY: completely REPLACE the original background. The LAST reference image is the new background scene. ' +
        'Place the person standing in that exact scene, full body, at a natural scale, with matching perspective, lighting, and contact shadows. ' +
        'The original background from IMAGE 1 must be removed entirely — do not keep any part of it. Do not treat the last image as clothing and do not copy any person from it.';
    }
    db.prepare("UPDATE try_on_job SET prompt = ?, params = ?, provider = ? WHERE id = ?").run(
      input.prompt,
      JSON.stringify({ agentPrompt: built.agent }),
      job.provider || 'openrouter',
      jobId
    );

    const provider = getProvider(job.provider || 'openrouter');
    const result = await provider.generate(input);

    const bytes = Buffer.from(result.bytesBase64, 'base64');
    const saved = saveOutput(bytes, result.contentType === 'image/svg+xml' ? 'look.svg' : 'look.png');

    const recipeSnapshot = {
      recipeId: recipe.id,
      name: recipe.name,
      aesthetic: recipe.aesthetic,
      slots: slotMap,
      itemIds: ids,
    };
    const inputHashes = {
      reference: referenceImagePath ? sha1(referenceImagePath) : '',
      items: ids.map((id) => `${id}:${sha1(items[id]?.image_path ?? '')}`),
    };

    const lookInfo = db
      .prepare(
        'INSERT INTO generated_look (job_id, image_path, recipe_snapshot, input_hashes, provider_meta, alt_text) VALUES (?, ?, ?, ?, ?, ?)'
      )
      .run(jobId, saved.path, JSON.stringify(recipeSnapshot), JSON.stringify(inputHashes), JSON.stringify(result.meta), `Try-on look for ${recipe.name}`);

    const totalCostUsd = result.costUsd == null && built.costUsd == null ? null : (result.costUsd ?? 0) + (built.costUsd ?? 0);
    db.prepare("UPDATE try_on_job SET status = 'succeeded', error = NULL, output_artifact_id = ?, cost_usd = ?, model = ?, updated_at = datetime('now') WHERE id = ?")
      .run(lookInfo.lastInsertRowid, totalCostUsd, result.model, jobId);
    recordOperation(job.operation_id || '', 'generate', 'completed', { jobId, lookId: Number(lookInfo.lastInsertRowid) }, jobId);
    logCall('job', 'try-on', { trace, model: result.model, ms: Date.now() - jobStart, ok: true, cost: totalCostUsd ?? undefined, detail: { slots: Object.keys(slotMap).length, promptCostUsd: built.costUsd, generationCostUsd: result.costUsd } });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    db.prepare("UPDATE try_on_job SET status = 'failed', error = ?, updated_at = datetime('now') WHERE id = ? AND status = 'running'").run(msg.slice(0, 2000), jobId);
    recordOperation(job.operation_id || '', 'generate', 'uncertain', { jobId }, jobId, msg.slice(0, 500));
    logCall('job', 'try-on', { trace, model: job.model, ms: Date.now() - jobStart, ok: false, error: msg.slice(0, 500) });
  }
}

export function getReferenceImageBuffer(): Buffer | null {
  const db = getDb();
  const profile = db.prepare('SELECT id FROM user_profile ORDER BY id LIMIT 1').get() as { id: number } | undefined;
  if (!profile) return null;
  const ref = db.prepare('SELECT path FROM reference_image WHERE profile_id = ? AND active = 1 ORDER BY id DESC LIMIT 1').get(profile.id) as { path: string } | undefined;
  if (!ref) return null;
  return readFile('uploads', ref.path);
}
