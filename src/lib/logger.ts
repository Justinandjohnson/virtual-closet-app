import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './db';

const LOG_DIR = path.join(DATA_DIR, 'logs');
export const LOG_FILE = path.join(LOG_DIR, 'app.log');

// Keep the log file bounded: it lives under data/ (version-controlled in this
// repo) and used to be append-only forever. Rotate at 5 MB, keep 3 older files.
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_ROTATED = 3;
const MAX_LINE_BYTES = 8 * 1024;
const MAX_STRING_CHARS = 512;
const MAX_DEPTH = 5;
const MAX_ARRAY_ITEMS = 50;
const MAX_OBJECT_KEYS = 40;
const TAIL_CHUNK_BYTES = 64 * 1024;
const TAIL_MAX_BYTES = 4 * 1024 * 1024;

// Never persist raw speech, prompts, request bodies, auth headers or image
// blobs. Store a length and a short hash so a log still proves what happened
// without containing the user's words or photos.
const REDACT_KEY =
  /(pass(word)?|secret|token|api[_-]?key|authorization|cookie|transcript|utterance|speech|\btext\b|prompt|content|args|payload|audio|base64|data[_-]?url|image(b64)?$)/i;

const DATA_URL_RE = /data:[a-z0-9.+-]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]{20,}/gi;
const API_KEY_RE = /\bsk-[A-Za-z0-9_-]{8,}\b/g;
const BEARER_RE = /\b(Bearer\s+)[A-Za-z0-9._~+/-]{8,}=*/gi;
const LONG_BLOB_RE = /[A-Za-z0-9+/=]{400,}/g;

function ensure(): void {
  fs.mkdirSync(LOG_DIR, { recursive: true });
}

function shortHash(s: string): string {
  return crypto.createHash('sha256').update(s).digest('hex').slice(0, 10);
}

function scrubString(value: string, key?: string): unknown {
  if (key && REDACT_KEY.test(key)) {
    return { redacted: true, chars: value.length, sha: shortHash(value) };
  }
  let s = value;
  s = s.replace(DATA_URL_RE, (m) => `data:base64,<redacted ${m.length} chars>`);
  s = s.replace(API_KEY_RE, 'sk-***');
  s = s.replace(BEARER_RE, '$1***');
  s = s.replace(LONG_BLOB_RE, (m) => m.slice(0, 32) + `…<redacted ${m.length} chars>`);
  if (s.length > MAX_STRING_CHARS) {
    return s.slice(0, MAX_STRING_CHARS) + `… [${s.length - MAX_STRING_CHARS} more chars, sha ${shortHash(s)}]`;
  }
  return s;
}

function sanitize(value: unknown, key: string | undefined, depth: number): unknown {
  if (value == null) return value;
  if (typeof value === 'string') return scrubString(value, key);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  // Already redacted when written — do not turn the marker into another marker
  // when readLogs re-sanitizes an entry.
  if (typeof value === 'object' && (value as { redacted?: unknown }).redacted === true) return value;
  if (Array.isArray(value)) {
    if (key && REDACT_KEY.test(key)) return { redacted: true, kind: 'array', items: value.length };
    if (depth >= MAX_DEPTH) return `[array ${value.length}]`;
    const out = value.slice(0, MAX_ARRAY_ITEMS).map((v) => sanitize(v, undefined, depth + 1));
    if (value.length > MAX_ARRAY_ITEMS) out.push(`… ${value.length - MAX_ARRAY_ITEMS} more`);
    return out;
  }
  if (typeof value === 'object') {
    if (key && REDACT_KEY.test(key)) {
      return { redacted: true, kind: 'object', keys: Object.keys(value as object).length };
    }
    if (depth >= MAX_DEPTH) return '[object]';
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, MAX_OBJECT_KEYS)) {
      out[k] = sanitize(v, k, depth + 1);
    }
    return out;
  }
  return String(value);
}

function rotateIfNeeded(): void {
  let size = 0;
  try {
    size = fs.statSync(LOG_FILE).size;
  } catch {
    return; // no log file yet
  }
  if (size < MAX_FILE_BYTES) return;
  try {
    for (let i = MAX_ROTATED - 1; i >= 1; i--) {
      const from = `${LOG_FILE}.${i}`;
      const to = `${LOG_FILE}.${i + 1}`;
      if (!fs.existsSync(from)) continue;
      if (fs.existsSync(to)) fs.unlinkSync(to);
      fs.renameSync(from, to);
    }
    const first = `${LOG_FILE}.1`;
    if (fs.existsSync(first)) fs.unlinkSync(first);
    fs.renameSync(LOG_FILE, first);
  } catch {
    // Rotation is best-effort; never break logging because a rename failed.
  }
}

export type LogLevel = 'info' | 'warn' | 'error' | 'voice' | 'agent' | 'job' | 'call' | 'latency';

let traceCounter = 0;
export function newTrace(prefix = 't'): string {
  traceCounter += 1;
  return `${prefix}${Date.now().toString(36)}-${traceCounter}`;
}

export function log(level: LogLevel, msg: string, meta: Record<string, unknown> = {}): void {
  try {
    ensure();
    rotateIfNeeded();
    const clean = sanitize(meta, undefined, 0) as Record<string, unknown> | undefined;
    let line = JSON.stringify({ ts: new Date().toISOString(), level, msg, ...(clean ?? {}) });
    if (Buffer.byteLength(line) > MAX_LINE_BYTES) {
      line = JSON.stringify({
        ts: new Date().toISOString(),
        level,
        msg,
        truncated: true,
        bytes: Buffer.byteLength(line),
      });
    }
    fs.appendFileSync(LOG_FILE, line + '\n');
  } catch {
    // logging must never crash the app
  }
}

// Structured record for a single provider/agent interaction. Every AI call in
// the pipeline writes one of these so the viewer can show the full chain.
export interface CallLog {
  component: 'stt' | 'tts' | 'agent' | 'image' | 'video' | 'vision' | 'stylist' | 'prompt' | 'voice-turn' | 'job' | 'realtime' | 'pinterest' | 'export';
  stage: string;
  model?: string;
  ms?: number;
  ok?: boolean;
  cost?: number;
  trace?: string;
  error?: string;
  detail?: Record<string, unknown>;
}

export function logCall(component: CallLog['component'], stage: string, meta: Omit<CallLog, 'component' | 'stage'> = {}): void {
  log('call', stage, { component, ...meta });
}

export function latency(stage: string, ms: number, meta: Record<string, unknown> = {}): void {
  log('latency', stage, { ms, ...meta });
}

function countNewlines(buf: Buffer): number {
  let n = 0;
  for (let i = 0; i < buf.length; i++) if (buf[i] === 10) n++;
  return n;
}

// Read only the tail of the log, newest chunks first, instead of slurping a
// possibly 100 MB file to display the last entries.
function readTailLines(maxLines: number): string[] {
  const fd = fs.openSync(LOG_FILE, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    let pos = size;
    let bytesRead = 0;
    let newlines = 0;
    const chunks: Buffer[] = [];
    while (pos > 0 && newlines <= maxLines && bytesRead < TAIL_MAX_BYTES) {
      const len = Math.min(TAIL_CHUNK_BYTES, pos, TAIL_MAX_BYTES - bytesRead);
      if (len <= 0) break;
      pos -= len;
      const buf = Buffer.allocUnsafe(len);
      const read = fs.readSync(fd, buf, 0, len, pos);
      const chunk = buf.subarray(0, read);
      chunks.unshift(chunk);
      bytesRead += read;
      newlines += countNewlines(chunk);
    }
    return Buffer.concat(chunks).toString('utf8').split('\n').filter(Boolean);
  } finally {
    fs.closeSync(fd);
  }
}

// Read the most recent log entries, newest first.
export function readLogs(limit = 100, component?: string): Array<Record<string, unknown>> {
  try {
    if (!fs.existsSync(LOG_FILE)) return [];
    const lines = readTailLines(1000).slice(-1000);
    const entries: Array<Record<string, unknown>> = [];
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        entries.push(sanitize(parsed, undefined, 0) as Record<string, unknown>);
      } catch {
        // skip malformed
      }
    }
    let out = component ? entries.filter((e) => e.component === component) : entries;
    out = out.reverse();
    return out.slice(0, limit);
  } catch {
    return [];
  }
}
