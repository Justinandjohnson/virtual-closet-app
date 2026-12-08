import fs from 'node:fs';
import path from 'node:path';
import { getDb, DATA_DIR, UPLOADS_DIR, OUTPUTS_DIR } from './db';
import { currentOwner } from './owner';
import { parseJson } from './types';

// Exports EVERYTHING the user owns into a single folder, so it can be opened
// locally or handed to another AI: all generated fits, all videos, the closet,
// the person photo, plus a self-describing manifest.json that tags each file.

export interface ExportResult {
  dir: string;
  files: number;
  counts: { fits: number; videos: number; items: number; reference: number };
}

interface Entry {
  [key: string]: unknown;
}

function extOf(name: string, fallback: string): string {
  const e = path.extname(name).toLowerCase();
  return /^\.[a-z0-9]{1,5}$/.test(e) ? e : fallback;
}

function copyInto(srcDir: string, name: string, destSub: string, destName: string, root: string): boolean {
  try {
    const from = path.join(srcDir, name);
    if (!fs.existsSync(from)) return false;
    const to = path.join(root, destSub, destName);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
    return true;
  } catch {
    return false;
  }
}

interface ItemRow {
  id: number;
  image_path: string;
  category: string;
  colors: string;
  material: string;
  description: string;
  outfit_summary: string;
  garments: string;
}

export function exportAll(): ExportResult {
  const db = getDb();
  const owner = currentOwner();
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const root = path.join(DATA_DIR, 'exports', `virtual-closet-export-${stamp}`);
  fs.mkdirSync(root, { recursive: true });

  const entries: Entry[] = [];
  const counts = { fits: 0, videos: 0, items: 0, reference: 0 };

  // ---- The closet (every garment: the source of the tags) ----
  const items = db
    .prepare("SELECT id, image_path, category, colors, material, description, COALESCE(outfit_summary,'') AS outfit_summary, COALESCE(garments,'[]') AS garments FROM closet_item WHERE archived = 0 AND owner_id = ? ORDER BY id")
    .all(owner) as ItemRow[];
  for (const it of items) {
    const ext = extOf(it.image_path, '.png');
    const file = `item-${it.id}${ext}`;
    if (copyInto(UPLOADS_DIR, it.image_path, 'closet', file, root)) {
      counts.items += 1;
      let pieces: unknown = [];
      try {
        pieces = JSON.parse(it.garments);
      } catch {
        pieces = [];
      }
      entries.push({
        file: `closet/${file}`,
        kind: 'closet_item',
        itemId: it.id,
        category: it.category,
        colors: it.colors,
        material: it.material,
        description: it.description,
        outfitSummary: it.outfit_summary,
        garments: pieces,
      });
    }
  }

  // ---- The person photo (identity source) ----
  const ref = db.prepare('SELECT id, path FROM reference_image WHERE active = 1 AND owner_id = ? ORDER BY id DESC LIMIT 1').get(owner) as
    | { id: number; path: string }
    | undefined;
  if (ref) {
    const ext = extOf(ref.path, '.png');
    const file = `reference-${ref.id}${ext}`;
    if (copyInto(UPLOADS_DIR, ref.path, 'reference', file, root)) {
      counts.reference = 1;
      entries.push({
        file: `reference/${file}`,
        kind: 'person_reference',
        referenceId: ref.id,
        note: 'The person. This is the identity source for every fit (never an AI-generated image).',
      });
    }
  }

  // ---- Every generated fit, with the tags of the garments it wears ----
  const looks = db
    .prepare(
      `SELECT g.id, g.image_path, g.created_at, g.recipe_snapshot, g.favorite, g.alt_text,
              g.job_id, j.prompt, j.model, j.status AS job_status, j.cost_usd,
              r.name, r.aesthetic, r.background, r.slots AS recipe_slots
       FROM generated_look g
       JOIN try_on_job j ON j.id = g.job_id AND j.owner_id = ?
       JOIN outfit_recipe r ON r.id = j.recipe_id AND r.owner_id = ?
       WHERE g.owner_id = ?
       ORDER BY g.id`
    )
    .all(owner, owner, owner) as Array<{
    id: number;
    image_path: string;
    created_at: string;
    recipe_snapshot: string;
    favorite: number;
    alt_text: string;
    job_id: number;
    prompt: string;
    model: string;
    job_status: string;
    cost_usd: number | null;
    name: string;
    aesthetic: string;
    background: string;
    recipe_slots: string;
  }>;
  for (const l of looks) {
    const ext = extOf(l.image_path, '.png');
    const file = `fit-${l.id}${ext}`;
    if (!copyInto(OUTPUTS_DIR, l.image_path, 'fits', file, root)) continue;
    counts.fits += 1;
    const snapshot = parseJson<{ slots?: Record<string, number> }>(l.recipe_snapshot, {});
    const slots = snapshot.slots ?? parseJson<Record<string, number>>(l.recipe_slots, {});
    const worn = Object.entries(slots)
      .filter(([, id]) => typeof id === 'number')
      .map(([slot, itemId]) => {
        const it = items.find((x) => x.id === itemId);
        return {
          slot,
          itemId,
          category: it?.category ?? null,
          colors: it?.colors ?? null,
          material: it?.material ?? null,
          description: it?.description ?? null,
          itemFile: it ? `closet/item-${it.id}${extOf(it.image_path, '.png')}` : null,
        };
      });
    entries.push({
      file: `fits/${file}`,
      kind: 'fit',
      lookId: l.id,
      name: l.name,
      aesthetic: l.aesthetic,
      favorite: !!l.favorite,
      createdAt: l.created_at,
      jobId: l.job_id,
      model: l.model,
      jobStatus: l.job_status,
      costUsd: l.cost_usd,
      background: l.background || 'original (the person photo’s own background)',
      prompt: l.prompt,
      wornGarments: worn,
    });
  }

  // ---- Every video ----
  const vids = db
    .prepare(
      `SELECT v.id, v.look_id, v.status, v.model, v.error, v.output_path, v.motion_prompt, v.created_at, r.name
       FROM video_job v
       JOIN generated_look g ON g.id = v.look_id AND g.owner_id = ?
       JOIN try_on_job j ON j.id = g.job_id AND j.owner_id = ?
       JOIN outfit_recipe r ON r.id = j.recipe_id AND r.owner_id = ?
       WHERE v.owner_id = ?
       ORDER BY v.id`
    )
    .all(owner, owner, owner, owner) as Array<{
    id: number;
    look_id: number;
    status: string;
    model: string;
    error: string | null;
    output_path: string | null;
    motion_prompt: string;
    created_at: string;
    name: string;
  }>;
  for (const v of vids) {
    if (v.status !== 'succeeded' || !v.output_path) {
      entries.push({ kind: 'video', videoId: v.id, forFit: v.look_id, status: v.status, error: v.error, note: 'no file (failed or still generating)' });
      continue;
    }
    const ext = extOf(v.output_path, '.mp4');
    const file = `video-${v.id}${ext}`;
    if (!copyInto(OUTPUTS_DIR, v.output_path, 'videos', file, root)) continue;
    counts.videos += 1;
    entries.push({
      file: `videos/${file}`,
      kind: 'video',
      videoId: v.id,
      forFit: v.look_id,
      fitFile: `fits/fit-${v.look_id}.png`,
      name: v.name,
      status: v.status,
      model: v.model,
      motionPrompt: v.motion_prompt,
      createdAt: v.created_at,
    });
  }

  const manifest = {
    app: 'Virtual Closet',
    exportedAt: new Date().toISOString(),
    about:
      'Every entry describes ONE file in this folder. Read it to know what each image/video is: its kind, which garments it wears (with their tags), the aesthetic, the background, and the exact prompt used. Folders: fits/ = generated try-on photos, videos/ = generated clips, closet/ = your garment photos (the tag source), reference/ = your person photo.',
    counts,
    entries,
  };
  fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');

  const readme = [
    'Virtual Closet — export',
    '',
    `Exported: ${new Date().toISOString()}`,
    '',
    'What is here:',
    '- fits/       generated try-on photos of you',
    '- videos/     generated animation clips',
    '- closet/     your garment photos (these are the "tags")',
    '- reference/  your original person photo (identity source)',
    '- manifest.json  machine-readable tags for EVERY file above',
    '',
    'manifest.json entries look like:',
    '  { "file": "fits/fit-53.png", "kind": "fit", "name": "My fit",',
    '    "aesthetic": "casual", "prompt": "...",',
    '    "wornGarments": [ { "slot": "outerwear", "itemId": 45,',
    '      "category": "outerwear", "colors": "black leather", "itemFile": "closet/item-45.png" } ] }',
    '',
    'You can hand this whole folder to any AI: point it at manifest.json and',
    'the images it references.',
  ].join('\n');
  fs.writeFileSync(path.join(root, 'README.txt'), readme, 'utf8');

  return { dir: root, files: entries.length, counts };
}
