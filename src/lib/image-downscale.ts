import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { log } from './logger';

const EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
};

export const FFMPEG_MISSING_MESSAGE =
  'ffmpeg not found — images will not be downscaled; image-model requests may carry multi-MB payloads (install ffmpeg to fix)';

// Probe once per process and share the answer across every route bundle.
const g = globalThis as unknown as {
  __vcFfmpegAvailable?: boolean;
  __vcFfmpegWarned?: boolean;
  __vcDownscaleFailureLogged?: boolean;
};

function warnOnce(kind: 'missing' | 'failure', message: string): void {
  if (kind === 'missing') {
    if (g.__vcFfmpegWarned) return;
    g.__vcFfmpegWarned = true;
  } else {
    if (g.__vcDownscaleFailureLogged) return;
    g.__vcDownscaleFailureLogged = true;
  }
  try {
    log('warn', kind === 'missing' ? 'ffmpeg_missing' : 'ffmpeg_downscale_failed', { message });
  } catch {
    /* logging must never break an image path */
  }
  try {
    console.warn(`[virtual-closet] ${message}`);
  } catch {
    /* no console (edge) */
  }
}

/**
 * Single capability check for the ffmpeg-dependent image paths
 * (downscaling here, garment cropping in decompose.ts and fast-start remux in
 * videos.ts). Cached process-wide; never throws.
 */
export function ffmpegAvailable(): boolean {
  if (typeof g.__vcFfmpegAvailable === 'boolean') return g.__vcFfmpegAvailable;
  try {
    execFileSync('ffmpeg', ['-version'], { timeout: 3000, stdio: 'ignore', windowsHide: true });
    g.__vcFfmpegAvailable = true;
  } catch {
    g.__vcFfmpegAvailable = false;
    warnOnce('missing', FFMPEG_MISSING_MESSAGE);
  }
  return g.__vcFfmpegAvailable;
}

// Downscale an image to a small JPEG so we never ship multi-megabyte base64
// payloads to image/vision models — the single biggest cause of slow
// generations (user photos here are 1-4 MB each, times up to 6 references).
// Uses ffmpeg when it is available. When it is not, the original is returned so
// the app still works, but the missing capability is logged once instead of
// silently degrading to 3.7 MB request bodies.
export function downscaleToDataUrl(buffer: Buffer, mime: string, maxDim = 768, quality = 4): string {
  const original = `data:${mime};base64,${buffer.toString('base64')}`;
  if (!ffmpegAvailable()) return original;
  let inP = '';
  let outP = '';
  try {
    const ext = EXT[mime] || '.img';
    const nonce = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    inP = path.join(os.tmpdir(), `vc-img-in-${nonce}${ext}`);
    outP = path.join(os.tmpdir(), `vc-img-out-${nonce}.jpg`);
    fs.writeFileSync(inP, buffer);
    // scale width down to maxDim (never up), keep aspect, height rounded even.
    execFileSync(
      'ffmpeg',
      ['-y', '-loglevel', 'error', '-i', inP, '-vf', `scale=min(${maxDim}\\,iw):-2`, '-q:v', String(quality), outP],
      { timeout: 20000, windowsHide: true }
    );
    const out = fs.readFileSync(outP);
    if (out.length < 200) {
      warnOnce('failure', 'ffmpeg produced an empty downscale — sending the original image bytes');
      return original;
    }
    return `data:image/jpeg;base64,${out.toString('base64')}`;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    warnOnce('failure', `ffmpeg downscale failed (${msg.slice(0, 160)}) — sending the original image bytes`);
    return original;
  } finally {
    for (const p of [inP, outP]) {
      if (!p) continue;
      try {
        fs.unlinkSync(p);
      } catch {
        /* already gone */
      }
    }
  }
}
