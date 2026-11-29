import { NextRequest, NextResponse } from 'next/server';
import { HEIC_FFMPEG_MESSAGE, toDisplayable } from '@/lib/image-format';

// Every multipart route funnels through this module so the size and type rules
// cannot drift apart. 15 MB is generous for a phone photo and far below the
// point where a buffered upload can hurt the process.
export const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;
export const MAX_REMOTE_BYTES = 20 * 1024 * 1024;

// Multipart boundaries and part headers ride along inside content-length.
const MULTIPART_OVERHEAD = 256 * 1024;

export interface Photo {
  buffer: Buffer;
  ext: '.png' | '.jpg' | '.webp' | '.heic';
  mime: string;
}

// Browsers sometimes send an empty or generic type; the bytes are the source of
// truth, so this list only short-circuits obviously wrong declarations.
const ALLOWED_DECLARED = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/heic',
  'image/heif',
]);

const HEIF_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1', 'heif']);

// Sniff real photo containers. SVG, GIF, video and anything else is rejected:
// /api/files renders these bytes same-origin, and an uploaded SVG is stored XSS.
export function sniffPhoto(buffer: Buffer): Photo | null {
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return { buffer, ext: '.png', mime: 'image/png' };
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { buffer, ext: '.jpg', mime: 'image/jpeg' };
  }
  if (
    buffer.length >= 12 &&
    buffer.toString('latin1', 0, 4) === 'RIFF' &&
    buffer.toString('latin1', 8, 12) === 'WEBP'
  ) {
    return { buffer, ext: '.webp', mime: 'image/webp' };
  }
  if (
    buffer.length >= 12 &&
    buffer.toString('latin1', 4, 8) === 'ftyp' &&
    HEIF_BRANDS.has(buffer.toString('latin1', 8, 12))
  ) {
    return { buffer, ext: '.heic', mime: 'image/heic' };
  }
  return null;
}

export function payloadTooLarge(): NextResponse {
  return NextResponse.json(
    { error: 'file is too large; photos must be 15 MB or smaller', code: 'payload_too_large' },
    { status: 413 }
  );
}

export function unsupportedPhoto(): NextResponse {
  return NextResponse.json(
    { error: 'only JPEG, PNG, WebP or HEIC photos are accepted', code: 'unsupported_media_type' },
    { status: 415 }
  );
}

// A HEIC that ffmpeg cannot turn into a JPEG is a user-fixable upload problem,
// not a server fault: the message tells them exactly what to do.
export function heicUnavailable(): NextResponse {
  return NextResponse.json(
    { error: HEIC_FFMPEG_MESSAGE, code: 'heic_unsupported' },
    { status: 415 }
  );
}

export function missingFile(): NextResponse {
  return NextResponse.json({ error: 'file is required' }, { status: 400 });
}

export type FormResult = { ok: true; form: FormData } | { ok: false; response: NextResponse };

// Reject an oversized body from its declared length before `formData()` buffers
// it. A body without content-length still hits the per-part size check below.
export async function readUploadForm(req: NextRequest): Promise<FormResult> {
  const declared = Number(req.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > MAX_UPLOAD_BYTES + MULTIPART_OVERHEAD) {
    return { ok: false, response: payloadTooLarge() };
  }
  try {
    return { ok: true, form: await req.formData() };
  } catch {
    return {
      ok: false,
      response: NextResponse.json({ error: 'invalid multipart body' }, { status: 400 }),
    };
  }
}

export type PhotoResult = { ok: true; photo: Photo } | { ok: false; response: NextResponse };

export async function readPhoto(entry: FormDataEntryValue | null): Promise<PhotoResult> {
  if (!entry || typeof entry === 'string') return { ok: false, response: missingFile() };

  const declared = (entry.type || '').toLowerCase().split(';')[0].trim();
  if (declared && !ALLOWED_DECLARED.has(declared)) return { ok: false, response: unsupportedPhoto() };
  if (entry.size > MAX_UPLOAD_BYTES) return { ok: false, response: payloadTooLarge() };

  const buffer = Buffer.from(await entry.arrayBuffer());
  if (buffer.length > MAX_UPLOAD_BYTES) return { ok: false, response: payloadTooLarge() };

  const photo = sniffPhoto(buffer);
  if (!photo) return { ok: false, response: unsupportedPhoto() };

  // HEIC/HEIF is a valid camera format but neither the browser nor the image
  // models can display it. Convert once here, at the single upload funnel, so
  // every stored photo is displayable. `sniffPhoto` above stays a pure
  // container check; only `readPhoto` (the route-facing contract) guarantees a
  // renderable result.
  if (photo.ext === '.heic') {
    try {
      const display = await toDisplayable(photo.buffer, photo.ext);
      return { ok: true, photo: { buffer: display.buf, ext: '.jpg', mime: 'image/jpeg' } };
    } catch {
      return { ok: false, response: heicUnavailable() };
    }
  }

  return { ok: true, photo };
}

// Read a remote response body without letting a hostile server decide how much
// memory we spend. Used by every download-from-URL path.
export async function readCapped(res: Response, maxBytes: number): Promise<Buffer> {
  const declared = Number(res.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > maxBytes) throw new Error('response too large');

  const body = res.body;
  if (!body) return Buffer.alloc(0);

  const reader = body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) throw new Error('response too large');
      chunks.push(Buffer.from(value));
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks);
}
