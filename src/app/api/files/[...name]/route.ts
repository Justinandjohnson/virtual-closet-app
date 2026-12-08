import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { NextRequest } from 'next/server';
import { mimeForName, resolveFilePath } from '@/lib/storage';
import { withOwner } from '@/lib/route';

// Only raster photos may render inline out of `uploads`. Everything else there
// (a legacy .svg, a stray .mp4, an unknown extension) is served as a download so
// client-supplied bytes can never execute as a same-origin document.
const INLINE_UPLOAD_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);

// Serve the file from disk as a stream instead of reading it into a Buffer.
// `resolveFilePath` keeps the existing containment rule (basename inside the
// kind's base directory), so path traversal is still impossible.
async function bodyStream(full: string, start?: number, end?: number): Promise<ReadableStream<Uint8Array>> {
  const node =
    start === undefined || end === undefined
      ? fs.createReadStream(full)
      : fs.createReadStream(full, { start, end });
  // node:stream's ReadableStream type is not identical to the DOM one.
  return Readable.toWeb(node) as unknown as ReadableStream<Uint8Array>;
}

export const GET = withOwner(async function GET(req: NextRequest, { params }: { params: Promise<{ name: string[] }> }) {
  try {
    const { name: segments } = await params;
    const kind = segments[0];
    if (kind !== 'uploads' && kind !== 'outputs') {
      return notFound();
    }

    const filename = segments.slice(1).join('/');
    if (!filename) {
      return notFound();
    }

    let full: string;
    let stat: fs.Stats;
    try {
      full = resolveFilePath(kind, filename);
      stat = fs.statSync(full);
    } catch {
      return notFound();
    }
    if (!stat.isFile()) {
      return notFound();
    }

    const total = stat.size;
    const ext = path.extname(filename).toLowerCase();
    const downloadOnly = kind === 'uploads' && !INLINE_UPLOAD_EXT.has(ext);
    const safeName = path.basename(filename).replace(/[^A-Za-z0-9._-]/g, '_') || 'file';
    const base = {
      'Content-Type': downloadOnly ? 'application/octet-stream' : mimeForName(filename),
      'Content-Disposition': `${downloadOnly ? 'attachment' : 'inline'}; filename="${safeName}"`,
      // Defence in depth: never let the browser reinterpret these bytes, and
      // neutralise scripts even in server-generated SVG outputs.
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Accept-Ranges': 'bytes',
      // Never cache: a browser must always revalidate media files so it never
      // replays a stale (possibly truncated) copy of a video.
      'Cache-Control': 'no-store',
    };

    // Range requests are what let a browser <video> element seek and learn the
    // duration. Without 206 Partial Content the player never starts. Only the
    // requested window is read off disk and handed to the response as a stream,
    // so a seek in a large video never buffers the whole file.
    const range = req.headers.get('range');
    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
      if (m) {
        const startStr = m[1];
        const endStr = m[2];
        let start: number;
        let end: number;

        if (startStr === '') {
          // Suffix range: bytes=-N  →  last N bytes
          const n = endStr === '' ? 0 : parseInt(endStr, 10);
          start = Math.max(0, total - n);
          end = total - 1;
        } else {
          start = parseInt(startStr, 10);
          end = endStr === '' ? total - 1 : Math.min(parseInt(endStr, 10), total - 1);
        }

        if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= total) {
          return new Response(null, {
            status: 416,
            headers: { 'Content-Range': `bytes */${total}`, ...base },
          });
        }

        return new Response(await bodyStream(full, start, end), {
          status: 206,
          headers: {
            ...base,
            'Content-Range': `bytes ${start}-${end}/${total}`,
            'Content-Length': String(end - start + 1),
          },
        });
      }
    }

    return new Response(await bodyStream(full), {
      headers: {
        ...base,
        'Content-Length': String(total),
      },
    });
  } catch {
    // Never echo an fs error: it embeds the absolute install path.
    return jsonError({ error: 'could not read this file', code: 'file_read_failed' }, 500);
  }
});

function notFound() {
  return jsonError({ error: 'Not found', code: 'file_not_found' }, 404);
}

// Small helper so we don't have to import NextResponse just for JSON errors.
function jsonError(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'X-Content-Type-Options': 'nosniff' },
  });
}
