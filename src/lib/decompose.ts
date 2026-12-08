import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { getDb } from './db';
import { currentOwner } from './owner';
import { readFile, saveUpload, mimeForName, dataUrlFromBuffer, resolveFilePath } from './storage';
import { CATEGORIES } from './types';
import { logCall } from './logger';
import { reindexItem } from './closetSearch';
import { cfg } from './settings';

// A whole-outfit photo can contain several garments. `decomposeImage` asks a
// grounding vision model for one bounding box + tags per garment, then crops
// each one locally with ffmpeg so the closet gets a separate image per piece.
// `decomposeItem` runs that for a stored closet row and persists the result.

export interface Garment {
  id: string; // 'g1','g2',...
  label: string;
  category: string; // one of CATEGORIES, else 'other'
  colors: string;
  material: string;
  description: string; // <= ~3 sentences / 400 chars
  bbox: [number, number, number, number]; // [x1,y1,x2,y2] pixels
  cropPath: string; // filename saved in uploads/
  confidence: number; // 0..1
}

export interface Breakdown {
  outfitSummary: string;
  garments: Garment[];
}

const ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';
// qwen3-vl-32b-instruct was deprecated (HTTP 404). 235b-a22b grounds boxes well.
const DEFAULT_MODEL = 'qwen/qwen3-vl-235b-a22b-instruct';
const CATEGORY_SET = new Set<string>(CATEGORIES);

// Pull the first JSON object out of a model reply, tolerating markdown fences
// and surrounding prose. Returns null when nothing parseable is present.
function extractJson(text: string): Record<string, unknown> | null {
  const cleaned = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  try {
    return JSON.parse(cleaned) as Record<string, unknown>;
  } catch {
    // fall through to first { ... } block
  }
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>;
    } catch {
      return null;
    }
  }
  return null;
}

function asString(v: unknown, max: number): string {
  return typeof v === 'string' ? v.trim().slice(0, max) : '';
}

function toNumber(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
}

// ffprobe the real pixel size of the source image. Returns null if ffprobe is
// unavailable, in which case we simply skip padding.
function probeSize(file: string): { width: number; height: number } | null {
  try {
    const out = execFileSync(
      'ffprobe',
      ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', file],
      { timeout: 15000 }
    )
      .toString()
      .trim();
    const [w, h] = out.split(',').map((s) => Number(s));
    if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) return { width: w, height: h };
    return null;
  } catch {
    return null;
  }
}

function evenFloor(n: number): number {
  const f = Math.floor(n);
  return f % 2 === 0 ? f : f - 1;
}

// Crop one garment out of the source file. Best-effort: any failure returns
// '' so the garment is kept without a crop rather than losing the whole item.
function cropGarment(source: string, bbox: [number, number, number, number], idx: number): string {
  const nonce = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const outP = path.join(os.tmpdir(), `vc-crop-${nonce}-${idx}.jpg`);
  try {
    const size = probeSize(source);
    let [x1, y1, x2, y2] = bbox;
    if (size) {
      // ~4% padding, clamped so the crop never leaves the original image.
      const padX = Math.round(size.width * 0.04);
      const padY = Math.round(size.height * 0.04);
      x1 = Math.max(0, x1 - padX);
      y1 = Math.max(0, y1 - padY);
      x2 = Math.min(size.width, x2 + padX);
      y2 = Math.min(size.height, y2 + padY);
    }
    const w = evenFloor(x2 - x1);
    const h = evenFloor(y2 - y1);
    if (w < 2 || h < 2) throw new Error('too small');
    const x = evenFloor(x1);
    const y = evenFloor(y1);
    execFileSync(
      'ffmpeg',
      ['-y', '-loglevel', 'error', '-i', source, '-vf', `crop=${w}:${h}:${x}:${y}`, outP],
      { timeout: 20000 }
    );
    const buf = fs.readFileSync(outP);
    if (buf.length < 200) throw new Error('empty crop');
    return saveUpload(buf, `g${idx}.jpg`).name;
  } catch {
    return '';
  } finally {
    try {
      fs.unlinkSync(outP);
    } catch {
      /* already gone */
    }
  }
}

// Ask the vision model to ground every visible garment in the image and return
// each with a bounding box, tags, and a short description.
export async function decomposeImage(imagePath: string): Promise<Breakdown> {
  const key = cfg('OPENROUTER_API_KEY');
  if (!key) throw new Error('OPENROUTER_API_KEY is not set');
  const model = cfg('OPENROUTER_DECOMPOSE_MODEL') || DEFAULT_MODEL;

  // Send the FULL-resolution image so the model's pixel bounding boxes line up
  // exactly with the file we crop from. (Downscaling the input shifted every
  // box, producing wrong crops.)
  const buf = readFile('uploads', imagePath);
  const dataUrl = dataUrlFromBuffer(buf, mimeForName(imagePath));

  const system = [
    'You decompose a single photo that may show a whole outfit into its individual garments.',
    'List EVERY visible wearable garment (tops, bottoms, shoes, outerwear, hats, watches, bags, accessories).',
    'For each, give a tight bounding box in PIXELS using the ORIGINAL image coordinate space: [x1,y1,x2,y2] with the origin at the top-left, x1<x2, y1<y2.',
    'Return STRICT JSON, no markdown: {"outfit_summary":"<=3 sentences","garments":[{"label":"short name","category":"shirt|pants|shoes|watch|hat|outerwear|accessory|other","colors":"short comma-separated list or empty","material":"short word or empty","description":"<=3 sentences on style, fit, pattern, detailing from the photo only, no invented brand names","bbox":[x1,y1,x2,y2],"confidence":0.0}]}.',
  ].join(' ');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 40_000);
  const t0 = Date.now();
  try {
    const res = await fetch(ENDPOINT, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
        'HTTP-Referer': 'http://localhost:3000',
        'X-OpenRouter-Title': 'Virtual Closet',
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: system },
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Break this outfit into garments with pixel bounding boxes.' },
              { type: 'image_url', image_url: { url: dataUrl } },
            ],
          },
        ],
        response_format: { type: 'json_object' },
        temperature: 0.1,
      }),
      signal: controller.signal,
    });

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      logCall('vision', 'decompose', { model, ms: Date.now() - t0, ok: false, error: `HTTP ${res.status}` });
      throw new Error(`Decompose failed (${res.status}): ${body.slice(0, 300)}`);
    }

    const data = await res.json();
    const content: unknown = data?.choices?.[0]?.message?.content;
    const parsed = typeof content === 'string' ? extractJson(content) : null;
    if (!parsed) {
      logCall('vision', 'decompose', { model, ms: Date.now() - t0, ok: false, error: 'unparseable response' });
      throw new Error('Decompose returned an unparseable response');
    }

    const outfitSummary = asString(parsed.outfit_summary, 600);
    const rawGarments = Array.isArray(parsed.garments) ? (parsed.garments as unknown[]) : [];
    const garments: Garment[] = [];

    for (const raw of rawGarments) {
      if (!raw || typeof raw !== 'object') continue;
      const g = raw as Record<string, unknown>;

      // Validate/clamp the bounding box; skip a garment without a usable box.
      const box = Array.isArray(g.bbox) ? (g.bbox as unknown[]) : [];
      if (box.length < 4) continue;
      const n0 = toNumber(box[0]);
      const n1 = toNumber(box[1]);
      const n2 = toNumber(box[2]);
      const n3 = toNumber(box[3]);
      if (n0 === null || n1 === null || n2 === null || n3 === null) continue;
      const x1 = Math.max(0, n0);
      const y1 = Math.max(0, n1);
      const x2 = Math.max(0, n2);
      const y2 = Math.max(0, n3);
      if (!(x2 > x1 && y2 > y1)) continue;

      const rawCategory = asString(g.category, 40).toLowerCase();
      const category = CATEGORY_SET.has(rawCategory) ? rawCategory : 'other';
      const confidence = Math.min(1, Math.max(0, toNumber(g.confidence) ?? 0));
      const bbox: [number, number, number, number] = [x1, y1, x2, y2];
      const idx = garments.length + 1;

      garments.push({
        id: `g${idx}`,
        label: asString(g.label, 120) || 'garment',
        category,
        colors: asString(g.colors, 200),
        material: asString(g.material, 120),
        description: asString(g.description, 400),
        bbox,
        cropPath: cropGarment(resolveFilePath('uploads', imagePath), bbox, idx),
        confidence,
      });
    }

    logCall('vision', 'decompose', { model, ms: Date.now() - t0, ok: true, detail: { garments: garments.length } });
    return { outfitSummary, garments };
  } finally {
    clearTimeout(timer);
  }
}

// Run decomposition for a stored closet row and persist the result. Best-effort:
// never throws, and marks the row failed when anything goes wrong.
export async function decomposeItem(itemId: number): Promise<void> {
  const db = getDb();
  const owner = currentOwner();
  try {
    const row = db.prepare('SELECT image_path FROM closet_item WHERE id = ? AND owner_id = ?').get(itemId, owner) as
      | { image_path: string }
      | undefined;
    if (!row) return;

    const breakdown = await decomposeImage(row.image_path);
    db.prepare('UPDATE closet_item SET outfit_summary = ?, garments = ?, decompose_status = ? WHERE id = ? AND owner_id = ?').run(
      breakdown.outfitSummary,
      JSON.stringify(breakdown.garments),
      'done',
      itemId,
      owner
    );
    // Keep the search index fresh for this item's new summary + garments.
    try {
      reindexItem(itemId);
    } catch {
      /* index is best-effort */
    }
  } catch {
    // Mark failure without throwing; the columns may not exist yet, so ignore
    // a secondary error from the status update too.
    try {
      db.prepare("UPDATE closet_item SET decompose_status = 'failed' WHERE id = ? AND owner_id = ?").run(itemId, owner);
    } catch {
      /* schema not migrated yet */
    }
  }
}
