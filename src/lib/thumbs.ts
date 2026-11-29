import { readFile, mimeForName } from './storage';
import { downscaleToDataUrl } from './image-downscale';

// Cached, downscaled data URLs for stored images. Used for anything we send to
// an image/vision model, so we send small payloads instead of multi-MB photos.
//
// Bounded LRU: a long agent session can touch every photo in the closet, and an
// unbounded map of base64 strings retained hundreds of MB until the process
// died. Cap by entry count AND by the approximate string bytes (UTF-16).
//
// Held on globalThis because this module is bundled into more than one route
// chunk; per-bundle copies would multiply the cap.
const MAX_ENTRIES = 64;
const MAX_BYTES = 32 * 1024 * 1024;

interface CachedThumb {
  url: string;
  bytes: number;
}

interface ThumbCacheState {
  entries: Map<string, CachedThumb>;
  bytes: number;
}

const g = globalThis as unknown as { __virtualClosetThumbCache?: ThumbCacheState };

function state(): ThumbCacheState {
  if (!g.__virtualClosetThumbCache) g.__virtualClosetThumbCache = { entries: new Map(), bytes: 0 };
  return g.__virtualClosetThumbCache;
}

function remember(key: string, url: string): void {
  const bytes = url.length * 2;
  // A single oversized entry is not worth pinning; skip it rather than evicting
  // everything and keeping the largest one.
  if (bytes > MAX_BYTES) return;
  const cache = state();
  const existing = cache.entries.get(key);
  if (existing) {
    cache.entries.delete(key);
    cache.bytes -= existing.bytes;
  }
  cache.entries.set(key, { url, bytes });
  cache.bytes += bytes;
  while (cache.entries.size > MAX_ENTRIES || cache.bytes > MAX_BYTES) {
    const oldest = cache.entries.keys().next();
    if (oldest.done) break;
    const entry = cache.entries.get(oldest.value);
    cache.entries.delete(oldest.value);
    if (entry) cache.bytes -= entry.bytes;
  }
}

export function smallDataUrl(kind: 'uploads' | 'outputs', name: string, maxDim = 768): string | null {
  const key = `${kind}/${name}@${maxDim}`;
  const cache = state();
  const hit = cache.entries.get(key);
  if (hit) {
    // Refresh LRU position.
    cache.entries.delete(key);
    cache.entries.set(key, hit);
    return hit.url;
  }
  try {
    const buf = readFile(kind, name);
    const url = downscaleToDataUrl(buf, mimeForName(name), maxDim);
    remember(key, url);
    return url;
  } catch {
    return null;
  }
}
