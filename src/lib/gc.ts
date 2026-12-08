// scope-audit: global
// The orphan sweeper is machine-wide on purpose: it must see every account's
// rows, otherwise it would delete the files of every account it could not see.
import fs from 'node:fs';
import path from 'node:path';
import { getDb, OUTPUTS_DIR } from './db';
import { log } from './logger';

const DEFAULT_MIN_AGE_MS = 24 * 60 * 60 * 1000;

export interface PruneOrphansOptions {
  /**
   * Report only. Defaults to true so the boot-time call can never delete a
   * file; a maintenance caller passes `false` to actually unlink.
   */
  dryRun?: boolean;
  /**
   * Ignore files newer than this. Protects a file written by a request whose
   * row insert has not committed yet. Defaults to 24 h.
   */
  minAgeMs?: number;
}

export interface PruneOrphansResult {
  dryRun: boolean;
  /** Regular files considered in data/outputs. */
  scanned: number;
  /** Files still referenced by at least one row. */
  referenced: number;
  /** Unreferenced, old enough to remove (whether or not deleted). */
  orphans: string[];
  /** Files actually unlinked (empty on a dry run). */
  deleted: string[];
  /** Total bytes across `orphans`. */
  bytes: number;
  errors: string[];
}

/** Every regular file under `dir`, as a path relative to `root`. */
function walkFiles(root: string, dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(root, full, out);
    else if (entry.isFile()) out.push(path.relative(root, full));
  }
  return out;
}

function addName(set: Set<string>, value: unknown): void {
  if (typeof value !== 'string' || !value) return;
  // Rows store bare filenames, but basename keeps a corrupted value from
  // escaping the outputs directory comparison.
  set.add(path.basename(value));
}

// Every generated file that a row may still serve. Uploads live in a different
// directory, but referencing them here is harmless (names are content hashes)
// and protects an output that some import stored under uploads.
function referencedOutputNames(): Set<string> {
  const db = getDb();
  const names = new Set<string>();

  const lookRows = db.prepare('SELECT image_path FROM generated_look WHERE image_path IS NOT NULL').all() as Array<{
    image_path: string | null;
  }>;
  for (const row of lookRows) addName(names, row.image_path);

  const videoRows = db.prepare('SELECT output_path FROM video_job WHERE output_path IS NOT NULL').all() as Array<{
    output_path: string | null;
  }>;
  for (const row of videoRows) addName(names, row.output_path);

  const backgroundRows = db.prepare('SELECT image_path FROM background_asset WHERE image_path IS NOT NULL').all() as Array<{
    image_path: string | null;
  }>;
  for (const row of backgroundRows) addName(names, row.image_path);

  const refRows = db.prepare('SELECT path FROM reference_image WHERE path IS NOT NULL').all() as Array<{
    path: string | null;
  }>;
  for (const row of refRows) addName(names, row.path);

  const itemRows = db.prepare('SELECT image_path, garments FROM closet_item').all() as Array<{
    image_path: string | null;
    garments: string | null;
  }>;
  for (const row of itemRows) {
    addName(names, row.image_path);
    if (!row.garments) continue;
    try {
      const parsed: unknown = JSON.parse(row.garments);
      if (Array.isArray(parsed)) {
        for (const garment of parsed) {
          if (garment && typeof garment === 'object') {
            addName(names, (garment as { cropPath?: unknown }).cropPath);
          }
        }
      }
    } catch {
      /* a corrupted garments column must not abort the prune */
    }
  }

  return names;
}

/**
 * Report (and optionally delete) generated files in `data/outputs` that no row
 * references any more. Only the outputs directory is scanned — user uploads are
 * never touched.
 *
 * Safe to call on boot: dry-run by default, 24 h age floor, every failure is
 * returned/logged rather than thrown.
 */
export function pruneOrphanedFiles(options: PruneOrphansOptions = {}): PruneOrphansResult {
  const dryRun = options.dryRun !== false;
  const requestedAge = options.minAgeMs;
  const minAgeMs =
    typeof requestedAge === 'number' && Number.isFinite(requestedAge) && requestedAge >= 0
      ? requestedAge
      : DEFAULT_MIN_AGE_MS;

  const result: PruneOrphansResult = {
    dryRun,
    scanned: 0,
    referenced: 0,
    orphans: [],
    deleted: [],
    bytes: 0,
    errors: [],
  };

  let names: Set<string>;
  try {
    names = referencedOutputNames();
  } catch (err) {
    result.errors.push(`could not read referenced files: ${err instanceof Error ? err.message : String(err)}`);
    return result;
  }

  // Hosted accounts keep their files one level down, under accounts/<id>/, so
  // the sweep has to descend rather than look only at the top level. The
  // relative path is what gets reported and unlinked.
  let filesOnDisk: string[] = [];
  try {
    filesOnDisk = walkFiles(OUTPUTS_DIR, OUTPUTS_DIR);
  } catch (err) {
    result.errors.push(`could not list outputs: ${err instanceof Error ? err.message : String(err)}`);
    return result;
  }

  const cutoff = Date.now() - minAgeMs;

  for (const rel of filesOnDisk) {
    result.scanned += 1;
    const base = path.basename(rel);

    if (names.has(base)) {
      result.referenced += 1;
      continue;
    }

    const full = path.join(OUTPUTS_DIR, rel);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(full);
    } catch (err) {
      result.errors.push(`stat ${rel}: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    if (stat.mtimeMs > cutoff) continue;

    result.orphans.push(rel);
    result.bytes += stat.size;

    if (dryRun) continue;
    try {
      fs.unlinkSync(full);
      result.deleted.push(rel);
    } catch (err) {
      result.errors.push(`delete ${rel}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (result.orphans.length || result.errors.length) {
    try {
      log('warn', 'orphaned_outputs', {
        dryRun,
        scanned: result.scanned,
        referenced: result.referenced,
        orphans: result.orphans.length,
        deleted: result.deleted.length,
        bytes: result.bytes,
        sample: result.orphans.slice(0, 5),
        errors: result.errors.slice(0, 3),
      });
    } catch {
      /* logging must never break maintenance */
    }
  }

  return result;
}
