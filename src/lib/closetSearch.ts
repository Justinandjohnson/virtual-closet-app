// Full-text search over the closet using SQLite FTS5. The virtual table
// `closet_fts` is kept in sync with `closet_item`: `ensureClosetFts` lazily
// (re)builds it when the row counts diverge, and `reindexItem` updates a single
// row after a tag/decompose change. Every public function swallows errors so a
// broken index can never crash a caller — search simply degrades to [] or LIKE.
import { getDb } from './db';
import { currentOwner } from './owner';
import { logCall } from './logger';

export interface ClosetHit {
  id: number;
  name: string;
  category: string;
  color: string;
  summary: string;
}

// Row shape read from closet_item for indexing. COALESCE keeps NULLs out.
interface ItemRow {
  id: number;
  category: string;
  colors: string;
  material: string;
  description: string;
  outfit_summary: string;
  garments: string;
}

const ITEM_COLUMNS =
  "id, category, COALESCE(colors,'') AS colors, COALESCE(material,'') AS material, " +
  "COALESCE(description,'') AS description, COALESCE(outfit_summary,'') AS outfit_summary, " +
  "COALESCE(garments,'[]') AS garments";

// Machine-wide on purpose: both reads feed the shared closet_fts rebuild, which
// indexes every account's rows into one table. scope-audit: global
const SELECT_ITEM_BY_ID = `SELECT ${ITEM_COLUMNS} FROM closet_item WHERE id = ? AND archived = 0`; // scope-audit: global
const SELECT_ACTIVE_ITEMS = `SELECT ${ITEM_COLUMNS} FROM closet_item WHERE archived = 0 ORDER BY id`; // scope-audit: global

const CREATE_FTS =
  'CREATE VIRTUAL TABLE IF NOT EXISTS closet_fts USING fts5(item_id UNINDEXED, name, category, color, summary, tags, tokenize="unicode61")';

// One FTS row per item. Returns the six positional values in table order.
// `name` is the item's description first sentence (falling back to category),
// `tags` folds in the material plus every decomposed garment's text.
function ftsValues(r: ItemRow): [number, string, string, string, string, string] {
  return [
    r.id,
    firstSentence(r.description) || r.category,
    r.category,
    r.colors,
    r.outfit_summary,
    buildTags(r),
  ];
}

// First sentence of a description, trimmed and length-capped so the indexed
// `name` stays short and readable.
function firstSentence(text: string): string {
  const trimmed = (text || '').trim();
  if (!trimmed) return '';
  const match = trimmed.match(/^[^.!?]*[.!?]/);
  const sentence = (match ? match[0] : trimmed).trim();
  return sentence.length > 120 ? sentence.slice(0, 120) : sentence;
}

// Concatenate searchable text for the hidden `tags` column: material plus each
// garment's label, category, colors and description. Malformed JSON is ignored.
function buildTags(r: ItemRow): string {
  const parts: string[] = [];
  if (r.material) parts.push(r.material);
  try {
    const parsed = JSON.parse(r.garments);
    if (Array.isArray(parsed)) {
      for (const g of parsed) {
        if (!g || typeof g !== 'object') continue;
        for (const key of ['label', 'category', 'colors', 'description'] as const) {
          const v = (g as Record<string, unknown>)[key];
          if (typeof v === 'string' && v.trim()) parts.push(v.trim());
        }
      }
    }
  } catch {
    // tolerate malformed garments JSON
  }
  return parts.join(' ');
}

// Lazy builder: create the table, then rebuild whenever the indexed count does
// not match the number of live items (covers first run, archives, new rows).
export function ensureClosetFts(): void {
  try {
    const db = getDb();
    db.exec(CREATE_FTS);
    const indexed = (db.prepare('SELECT COUNT(*) AS n FROM closet_fts').get() as { n: number }).n;
    // Must stay machine-wide to match the global index count. scope-audit: global
    const active = (db.prepare('SELECT COUNT(*) AS n FROM closet_item WHERE archived = 0').get() as { n: number }).n;
    if (indexed === active) return;

    const rows = db.prepare(SELECT_ACTIVE_ITEMS).all() as ItemRow[];
    const insert = db.prepare('INSERT INTO closet_fts (item_id, name, category, color, summary, tags) VALUES (?, ?, ?, ?, ?, ?)');
    const rebuild = db.transaction((items: ItemRow[]) => {
      db.prepare('DELETE FROM closet_fts').run();
      for (const r of items) insert.run(...ftsValues(r));
    });
    rebuild(rows);
  } catch (err) {
    logCall('vision', 'search', { ok: false, error: String(err) });
  }
}

// Replace the FTS row for a single item. Missing or archived items are removed.
export function reindexItem(itemId: number): void {
  try {
    const db = getDb();
    db.exec(CREATE_FTS);
    db.prepare('DELETE FROM closet_fts WHERE item_id = ?').run(itemId);
    const row = db.prepare(SELECT_ITEM_BY_ID).get(itemId) as ItemRow | undefined;
    if (!row) return;
    db.prepare('INSERT INTO closet_fts (item_id, name, category, color, summary, tags) VALUES (?, ?, ?, ?, ?, ?)').run(...ftsValues(row));
  } catch (err) {
    logCall('vision', 'search', { ok: false, error: String(err) });
  }
}

// Turn a user query into a safe FTS5 MATCH expression: each whitespace token is
// quoted as a literal phrase, so operators (*, :, -, NEAR) can't throw syntax
// errors. Empty query => no match.
function buildMatchQuery(query: string): string {
  const tokens = query
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/"/g, '""'))
    .filter(Boolean);
  return tokens.map((t) => `"${t}"`).join(' ');
}

// Ranked full-text search. Falls back to a LIKE scan if MATCH throws.
export function searchCloset(query: string, limit = 20): ClosetHit[] {
  const q = (query || '').trim();
  if (!q) return [];
  const n = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 20;
  try {
    ensureClosetFts();
    const db = getDb();
    const owner = currentOwner();
    const match = buildMatchQuery(q);
    try {
      // The index is shared across accounts, so every hit is re-checked against
      // the caller's own closet_item rows before it is returned.
      const rows = db
        .prepare(
          'SELECT closet_fts.item_id, closet_fts.name, closet_fts.category, closet_fts.color, closet_fts.summary ' +
            'FROM closet_fts JOIN closet_item c ON c.id = closet_fts.item_id AND c.owner_id = ? AND c.archived = 0 ' +
            'WHERE closet_fts MATCH ? ORDER BY bm25(closet_fts) LIMIT ?',
        )
        .all(owner, match, n) as Array<{ item_id: number; name: string; category: string; color: string; summary: string }>;
      return rows.map(toHit);
    } catch (matchErr) {
      // MATCH syntax/index failure: degrade to a substring scan over the same columns.
      const like = `%${q}%`;
      const rows = db
        .prepare(
          'SELECT closet_fts.item_id, closet_fts.name, closet_fts.category, closet_fts.color, closet_fts.summary ' +
            'FROM closet_fts JOIN closet_item c ON c.id = closet_fts.item_id AND c.owner_id = ? AND c.archived = 0 ' +
            'WHERE closet_fts.name LIKE ? OR closet_fts.category LIKE ? OR closet_fts.color LIKE ? OR closet_fts.summary LIKE ? OR closet_fts.tags LIKE ? ' +
            'ORDER BY closet_fts.item_id DESC LIMIT ?',
        )
        .all(owner, like, like, like, like, like, n) as Array<{ item_id: number; name: string; category: string; color: string; summary: string }>;
      logCall('vision', 'search', { ok: false, error: `match fallback: ${String(matchErr)}`, detail: { query: q, hits: rows.length } });
      return rows.map(toHit);
    }
  } catch (err) {
    logCall('vision', 'search', { ok: false, error: String(err) });
    return [];
  }
}

// Newest-first listing of one category, bypassing FTS (deterministic order).
export function listCategory(category: string, limit = 50): ClosetHit[] {
  const n = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 50;
  try {
    const db = getDb();
    const owner = currentOwner();
    const rows = db
      .prepare(
        "SELECT id, COALESCE(description,'') AS description, COALESCE(outfit_summary,'') AS outfit_summary, COALESCE(colors,'') AS colors " +
          'FROM closet_item WHERE archived = 0 AND category = ? AND owner_id = ? ORDER BY id DESC LIMIT ?',
      )
      .all(category, owner, n) as Array<{ id: number; description: string; outfit_summary: string; colors: string }>;
    return rows.map((r) => ({
      id: Number(r.id),
      name: (r.description || '').slice(0, 80),
      category,
      color: r.colors,
      summary: r.outfit_summary,
    }));
  } catch (err) {
    logCall('vision', 'search', { ok: false, error: String(err) });
    return [];
  }
}

function toHit(r: { item_id: number; name: string; category: string; color: string; summary: string }): ClosetHit {
  return {
    id: Number(r.item_id),
    name: r.name ?? '',
    category: r.category ?? '',
    color: r.color ?? '',
    summary: r.summary ?? '',
  };
}
