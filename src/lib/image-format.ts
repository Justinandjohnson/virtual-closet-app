import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ffmpegAvailable } from './image-downscale';

export const HEIC_FFMPEG_MESSAGE = 'HEIC images need ffmpeg — convert this photo to JPEG and re-upload';

const CONVERT_TIMEOUT_MS = 30_000;

function isHeicLike(format: string): boolean {
  const f = format.trim().toLowerCase();
  return /^\.?(heic|heif)$/.test(f) || /^image\/(heic|heif)(-sequence)?$/.test(f);
}

// Return the JPEG name in the same dialect the caller used: MIME in, MIME out;
// extension in, extension out. Keeps call sites that store `photo.ext` or
// `photo.mime` working without a second lookup table.
function jpegDialect(format: string): string {
  const f = format.trim().toLowerCase();
  if (f.startsWith('image/')) return 'image/jpeg';
  if (f.startsWith('.')) return '.jpg';
  return 'jpeg';
}

function runFfmpeg(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(
      'ffmpeg',
      args,
      { timeout: CONVERT_TIMEOUT_MS, windowsHide: true, maxBuffer: 1024 * 1024 },
      (err, _stdout, stderr) => {
        if (err) {
          reject(new Error(stderr ? stderr.slice(0, 300) : err.message));
          return;
        }
        resolve();
      }
    );
  });
}

// ffmpeg decodes the first frame of the HEIC/HEIF container and writes a
// baseline JPEG. No new dependency: ffmpeg is already the optional image
// accelerator used by image-downscale.ts.
async function convertHeicToJpeg(buffer: Buffer): Promise<Buffer> {
  const nonce = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  const inputPath = path.join(os.tmpdir(), `vc-heic-in-${nonce}.heic`);
  const outputPath = path.join(os.tmpdir(), `vc-heic-out-${nonce}.jpg`);
  try {
    fs.writeFileSync(inputPath, buffer);
    await runFfmpeg(['-y', '-loglevel', 'error', '-i', inputPath, '-frames:v', '1', '-q:v', '3', outputPath]);
    const out = fs.readFileSync(outputPath);
    // A JPEG must start with SOI; a truncated or empty file is a failure, not a
    // displayable photo.
    if (out.length < 100 || out[0] !== 0xff || out[1] !== 0xd8) {
      throw new Error('ffmpeg returned no usable JPEG');
    }
    return out;
  } finally {
    for (const p of [inputPath, outputPath]) {
      try {
        fs.unlinkSync(p);
      } catch {
        /* already gone */
      }
    }
  }
}

/**
 * Turn an uploaded photo into something a browser and the vision models can
 * display. HEIC/HEIF is converted to JPEG with ffmpeg; every other format is
 * returned unchanged.
 *
 * HEIC is the one case that cannot degrade silently: a browser cannot render it
 * and the image provider cannot decode it either, so a missing ffmpeg or a
 * failed conversion throws the actionable message above.
 *
 * `format` accepts either an extension ('.heic') or a MIME type
 * ('image/heic'); the returned `format` uses the same dialect and is
 * 'image/jpeg' / '.jpg' / 'jpeg' after a conversion.
 */
export async function toDisplayable(buffer: Buffer, format: string): Promise<{ buf: Buffer; format: string }> {
  if (!Buffer.isBuffer(buffer)) {
    throw new TypeError('toDisplayable expects a Buffer');
  }
  if (!isHeicLike(format)) {
    return { buf: buffer, format };
  }

  if (!ffmpegAvailable()) {
    throw new Error(HEIC_FFMPEG_MESSAGE);
  }

  try {
    const converted = await convertHeicToJpeg(buffer);
    return { buf: converted, format: jpegDialect(format) };
  } catch {
    // Missing codec, corrupt container, timeout, unwritable temp dir — all are
    // the same user-facing situation: convert the photo before uploading.
    throw new Error(HEIC_FFMPEG_MESSAGE);
  }
}
