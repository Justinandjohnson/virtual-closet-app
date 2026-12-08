import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { UPLOADS_DIR, OUTPUTS_DIR, LOCAL_OWNER } from './db';
import { currentOwner } from './owner';

const EXT_TO_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
};

function safeExt(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  return /^\.[a-z0-9]{1,5}$/.test(ext) ? ext : '.png';
}

function saveBuffer(dir: string, buffer: Buffer, filename: string): { path: string; name: string; mime: string } {
  fs.mkdirSync(dir, { recursive: true });
  const hash = crypto.createHash('sha256').update(buffer).digest('hex').slice(0, 20);
  const ext = safeExt(filename);
  const name = `${hash}${ext}`;
  const full = path.join(dir, name);
  fs.writeFileSync(full, buffer);
  return { path: name, name, mime: EXT_TO_MIME[ext] ?? 'application/octet-stream' };
}

// Per-account directory. `accounts/<id>` namespaces every hosted account's
// bytes, so one person's photo can never be reached through another person's
// URL. The local/desktop owner keeps the historical flat layout, which means
// existing installs need no data migration.
function ownerDir(base: string): string {
  const owner = currentOwner();
  return owner === LOCAL_OWNER ? base : path.join(base, 'accounts', owner);
}

// Deterministic upload filename (content hash), so identical images map to the
// same file. Used for dedupe: dropping the same photo twice must not duplicate.
export function uploadNameFor(buffer: Buffer, filename: string): string {
  const hash = crypto.createHash('sha256').update(buffer).digest('hex').slice(0, 20);
  return `${hash}${safeExt(filename)}`;
}

export function saveUpload(buffer: Buffer, filename: string) {
  return saveBuffer(ownerDir(UPLOADS_DIR), buffer, filename);
}

export function saveOutput(buffer: Buffer, filename: string) {
  return saveBuffer(ownerDir(OUTPUTS_DIR), buffer, filename);
}

export function resolveFilePath(kind: 'uploads' | 'outputs', name: string): string {
  const base = ownerDir(kind === 'uploads' ? UPLOADS_DIR : OUTPUTS_DIR);
  const full = path.resolve(base, path.basename(name));
  const baseResolved = path.resolve(base);
  if (!full.startsWith(baseResolved + path.sep)) throw new Error('unsafe path');
  return full;
}

// Small files (thumbnails, crops, reference photos) are read on almost every
// request — for example the files route, vision calls and the background
// library. Cache the bytes for unchanged small files instead of hitting disk
// each time; large media (videos) is always read fresh. The cache is byte- and
// entry-bounded so it cannot grow with the library.
//
// On globalThis because Next bundles storage.ts into several route chunks; a
// module-level cache would multiply the bound by the number of bundles.
const CACHE_MAX_BYTES = 24 * 1024 * 1024;
const CACHE_MAX_ENTRIES = 64;
const CACHE_MAX_FILE_BYTES = 256 * 1024;

interface CachedRead {
  buffer: Buffer;
  mtimeMs: number;
  size: number;
}

interface ReadCacheState {
  entries: Map<string, CachedRead>;
  bytes: number;
}

const g = globalThis as unknown as { __virtualClosetReadCache?: ReadCacheState };

function readCacheState(): ReadCacheState {
  if (!g.__virtualClosetReadCache) g.__virtualClosetReadCache = { entries: new Map(), bytes: 0 };
  return g.__virtualClosetReadCache;
}

function evictReads(state: ReadCacheState): void {
  while (state.entries.size > CACHE_MAX_ENTRIES || state.bytes > CACHE_MAX_BYTES) {
    const oldest = state.entries.keys().next();
    if (oldest.done) break;
    const entry = state.entries.get(oldest.value);
    state.entries.delete(oldest.value);
    if (entry) state.bytes -= entry.buffer.byteLength;
  }
}

function cacheRead(full: string, mtimeMs: number, size: number, buffer: Buffer): void {
  if (buffer.byteLength > CACHE_MAX_FILE_BYTES) return;
  const state = readCacheState();
  const existing = state.entries.get(full);
  if (existing) {
    state.entries.delete(full);
    state.bytes -= existing.buffer.byteLength;
  }
  state.entries.set(full, { buffer, mtimeMs, size });
  state.bytes += buffer.byteLength;
  evictReads(state);
}

export function readFile(kind: 'uploads' | 'outputs', name: string): Buffer {
  const full = resolveFilePath(kind, name);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(full);
  } catch (err) {
    throw err;
  }
  if (stat.size <= CACHE_MAX_FILE_BYTES) {
    const state = readCacheState();
    const hit = state.entries.get(full);
    if (hit && hit.size === stat.size && hit.mtimeMs === stat.mtimeMs) {
      // Refresh LRU position.
      state.entries.delete(full);
      state.entries.set(full, hit);
      // Hand out a copy so a caller mutating the buffer cannot corrupt the cache.
      return Buffer.from(hit.buffer);
    }
  }
  const buffer = fs.readFileSync(full);
  if (stat.size <= CACHE_MAX_FILE_BYTES) {
    cacheRead(full, stat.mtimeMs, stat.size, buffer);
    return Buffer.from(buffer);
  }
  return buffer;
}

// Async read for callers that can await (upload handling, background work).
// Path safety is identical to readFile.
export async function readFileAsync(kind: 'uploads' | 'outputs', name: string): Promise<Buffer> {
  return fs.promises.readFile(resolveFilePath(kind, name));
}

export interface ReadHandle {
  size: number;
  read(start: number, length: number): Buffer;
  close(): void;
}

// Ranged access for streaming callers: opens the file once and reads only the
// requested bytes, so a video Range request no longer buffers the whole file.
// The caller owns the handle and must call close().
export function openRead(kind: 'uploads' | 'outputs', name: string): ReadHandle {
  const full = resolveFilePath(kind, name);
  const fd = fs.openSync(full, 'r');
  let size = 0;
  try {
    size = fs.fstatSync(fd).size;
  } catch (err) {
    fs.closeSync(fd);
    throw err;
  }
  return {
    size,
    read(start: number, length: number): Buffer {
      if (length <= 0 || start >= size) return Buffer.alloc(0);
      const want = Math.min(length, size - Math.max(0, start));
      const buf = Buffer.allocUnsafe(want);
      const read = fs.readSync(fd, buf, 0, want, Math.max(0, start));
      return buf.subarray(0, read);
    },
    close(): void {
      try {
        fs.closeSync(fd);
      } catch {
        /* already closed */
      }
    },
  };
}

export function mimeForName(name: string): string {
  const ext = path.extname(name).toLowerCase();
  return EXT_TO_MIME[ext] ?? 'application/octet-stream';
}

export function fileUrl(kind: 'uploads' | 'outputs', name: string): string {
  return `/api/files/${kind}/${encodeURIComponent(name)}`;
}

export function dataUrlFromBuffer(buffer: Buffer, mime: string): string {
  return `data:${mime};base64,${buffer.toString('base64')}`;
}
