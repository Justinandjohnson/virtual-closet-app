import type Database from 'better-sqlite3';
import { getDb } from './db';
import { withOwner } from './owner';
import { getVideoProvider } from './providers';
import { fileUrl, saveOutput } from './storage';
import type { VideoTryOnInput } from './providers/types';
import { parseJson } from './types';
import { execFileSync } from 'node:child_process';
import { recordOperation } from './agentOperations';
import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';

export interface VideoRow {
  id: number;
  look_id: number;
  motion_prompt: string;
  provider: string;
  model: string;
  status: string;
  error: string | null;
  drift_score: number | null;
  output_path: string | null;
  cost_usd: number | null;
  params: string; // JSON
  created_at: string;
  look_image_path: string | null;
  recipe_name: string | null;
}

export interface VideoApiShape {
  id: number;
  lookId: number;
  motionPrompt: string;
  provider: string;
  model: string;
  status: string;
  error: string | null;
  driftScore: number | null;
  costUsd: number | null;
  params: Record<string, unknown>;
  createdAt: string;
  outputUrl: string | null;
  lookImageUrl: string | null;
  recipeName: string | null;
}

export function toVideo(v: VideoRow): VideoApiShape {
  return {
    id: v.id,
    lookId: v.look_id,
    motionPrompt: v.motion_prompt,
    provider: v.provider,
    model: v.model,
    status: v.status,
    error: v.error,
    driftScore: v.drift_score,
    costUsd: v.cost_usd,
    params: parseJson<Record<string, unknown>>(v.params || '{}', {}),
    createdAt: v.created_at,
    outputUrl: v.output_path ? fileUrl('outputs', v.output_path) : null,
    lookImageUrl: v.look_image_path ? fileUrl('outputs', v.look_image_path) : null,
    recipeName: v.recipe_name,
  };
}

// Remux an MP4 so the moov atom sits at the front (fast-start). Browser
// <video> players need moov to begin streaming; files muxed with moov at the
// end stall until the whole file (or a tail fetch) arrives. Uses ffmpeg with
// stream copy (no re-encode, ~instant). Falls back to the original bytes if
// anything fails so a valid video is never lost.
function fastStartMp4(bytes: Buffer): Buffer {
  let inP = '';
  let outP = '';
  try {
    const tmp = os.tmpdir();
    const nonce = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    inP = nodePath.join(tmp, `vc-in-${nonce}.mp4`);
    outP = nodePath.join(tmp, `vc-out-${nonce}.mp4`);
    fs.writeFileSync(inP, bytes);
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', inP, '-c', 'copy', '-movflags', '+faststart', outP]);
    return fs.readFileSync(outP);
  } catch {
    return bytes;
  } finally {
    for (const p of [inP, outP]) {
      if (!p) continue;
      try { fs.unlinkSync(p); } catch { /* already gone */ }
    }
  }
}

type VideoJobRow = {
  id: number;
  look_id: number;
  motion_prompt: string;
  provider: string;
  model: string;
  operation_id: string | null;
  status: string;
  owner_id: string;
};

export async function runVideoJob(jobId: number, ownerId: string): Promise<void> {
  const db = getDb();
  const job = db.prepare('SELECT * FROM video_job WHERE id = ? AND owner_id = ?').get(jobId, ownerId) as
    | VideoJobRow
    | undefined;
  if (!job) return;

  // The serial queue drains long after the request that queued this job has
  // returned, so there is no ambient owner context here. Re-enter explicitly:
  // the provider key, the output path and every statement below resolve the
  // owner from this context.
  await withOwner(job.owner_id, () => execVideoJob(db, job));
}

async function execVideoJob(db: Database.Database, job: VideoJobRow): Promise<void> {
  const owner = job.owner_id;
  const jobId = job.id;

  const claimed = db.prepare("UPDATE video_job SET status = 'running', updated_at = datetime('now') WHERE id = ? AND status = 'queued' AND owner_id = ?").run(jobId, owner);
  if (claimed.changes === 0) return;

  try {
    const look = db.prepare('SELECT * FROM generated_look WHERE id = ? AND owner_id = ?').get(job.look_id, owner) as
      | { id: number; image_path: string; recipe_snapshot: string }
      | undefined;
    if (!look) throw new Error(`look ${job.look_id} not found`);

    const snapshot = parseJson<{ name?: string; aesthetic?: string; slots?: Record<string, number> }>(look.recipe_snapshot, {});
    // Pull the real garment details from the item ids in the snapshot so the
    // video prompt describes exactly what is worn.
    const itemIds = Object.values(snapshot.slots ?? {}).filter((v): v is number => typeof v === 'number');
    const garmentBits: string[] = [];
    if (itemIds.length) {
      const rows = db
        .prepare('SELECT category, colors, material, description FROM closet_item WHERE id IN (' + itemIds.map(() => '?').join(',') + ') AND archived = 0 AND owner_id = ?')
        .all(...itemIds, owner) as Array<{ category: string; colors: string; material: string; description: string }>;
      for (const r of rows) {
        const bits = [r.category];
        if (r.colors) bits.push(r.colors);
        if (r.material) bits.push(r.material);
        if (r.description) bits.push(r.description.slice(0, 120));
        garmentBits.push(bits.filter(Boolean).join(', '));
      }
    }
    const summaryBits = [`Outfit "${snapshot.name || 'untitled'}"`];
    if (snapshot.aesthetic) summaryBits.push(`aesthetic: ${snapshot.aesthetic}`);
    if (garmentBits.length) summaryBits.push(`garments: ${garmentBits.join('; ')}`);
    const summary = summaryBits.filter(Boolean).join(' — ');

    const profile = db.prepare('SELECT height_cm, weight_kg, build, fit_prefs FROM user_profile WHERE owner_id = ? ORDER BY id LIMIT 1').get(owner) as
      | { height_cm: number | null; weight_kg: number | null; build: string; fit_prefs: string }
      | undefined;

    const input: VideoTryOnInput = {
      lookImagePath: look.image_path,
      motionPrompt: job.motion_prompt || 'slow turn, walking forward, neutral studio lighting',
      outfitSummary: summary,
      bodyProfile: {
        heightCm: profile?.height_cm ?? null,
        weightKg: profile?.weight_kg ?? null,
        build: profile?.build ?? '',
        fitPrefs: profile?.fit_prefs ?? '',
      },
      seed: undefined,
    };

    const provider = getVideoProvider(job.provider || 'openrouter');
    const result = await provider.generate(input);

    const bytes = Buffer.from(result.bytesBase64, 'base64');
    // Browsers start HTTP playback instantly when the moov atom is at the front    // (fast-start). Veo/OpenRouter muxes moov at the END, which stalls the
    // <video> player. Remux mp4s; SVG outputs pass through untouched.
    const finalBytes = result.contentType.includes('svg') ? bytes : fastStartMp4(bytes);
    const saved = saveOutput(finalBytes, result.contentType.includes('svg') ? 'video.svg' : 'video.mp4');

    db.prepare("UPDATE video_job SET status = 'succeeded', output_path = ?, drift_score = ?, cost_usd = ?, model = ?, params = ?, updated_at = datetime('now') WHERE id = ? AND owner_id = ?")
      .run(saved.path, result.driftScore, result.costUsd, result.model, JSON.stringify({
        ...result.meta,
        motionPrompt: input.motionPrompt,
        outfitSummary: input.outfitSummary,
        bodyProfile: input.bodyProfile,
      }), jobId, owner);
    recordOperation(job.operation_id || '', 'makeVideo', 'completed', { jobId }, jobId);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    db.prepare("UPDATE video_job SET status = 'failed', error = ?, updated_at = datetime('now') WHERE id = ? AND owner_id = ?").run(msg.slice(0, 2000), jobId, owner);
    recordOperation(job.operation_id || '', 'makeVideo', 'uncertain', { jobId }, jobId, msg.slice(0, 500));
  }
}
