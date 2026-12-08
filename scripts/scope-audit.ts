#!/usr/bin/env node
/**
 * Tenancy guard.
 *
 * Walks every TypeScript file under src/ and looks at each SQL string that
 * touches an owned table. Any statement without `owner_id` is a cross-account
 * leak, so this exits non-zero and prints the file and line.
 *
 * A statement that joins N owned tables needs N owner_id predicates, not one:
 * otherwise the join can read another account's rows through the side it
 * forgot.
 *
 * A file that is global by design (the orphan sweeper, which must see every
 * account's files) opts out with a comment: `// scope-audit: global`. A single
 * statement in an otherwise per-account file opts out when its own line, or the
 * line above, carries the same marker.
 *
 * Comments are stripped before literals are read, and a statement built by
 * concatenation (`"a" + ids.map(...) + "b"`) is merged back into one text, so
 * the guard sees the SQL the database sees rather than a fragment of it.
 *
 * Run: npx tsx scripts/scope-audit.ts
 */
import fs from 'node:fs';
import path from 'node:path';

const OWNED = [
  'user_profile',
  'reference_image',
  'closet_item',
  'outfit_recipe',
  'try_on_job',
  'generated_look',
  'video_job',
  'stylist_recommendation',
  'agent_memory',
  'user_note',
  'background_asset',
  'agent_operation',
  'agent_metric',
];

// Tables that are global by design (the account table itself, its wallet, the
// shared settings and login codes). They are keyed by account already or are
// machine-wide, so they are allowed to appear unscoped.
const GLOBAL = new Set(['account', 'account_wallet', 'app_setting', 'login_code']);

const TOUCH = new RegExp(`\\b(?:from|into|update|join)\\s+(?:${OWNED.join('|')})\\b`, 'i');
const REF = new RegExp(`\\b(?:from|into|update|join)\\s+(${OWNED.join('|')})\\b`, 'gi');

interface Violation {
  file: string;
  line: number;
  table: string;
  snippet: string;
}

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) out.push(full);
  }
  return out;
}

/**
 * Comments replaced by spaces, everything else untouched, so offsets and line
 * numbers still match the real file. An apostrophe in a comment ("the model's")
 * would otherwise pair with the next quote and shift every literal after it.
 */
function stripComments(src: string): string {
  const out = src.split('');
  let i = 0;
  let mode: 'code' | 'line' | 'block' | 'sq' | 'dq' | 'bt' = 'code';
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
    if (mode === 'code') {
      if (c === '/' && n === '/') {
        out[i] = out[i + 1] = ' ';
        mode = 'line';
        i += 2;
        continue;
      }
      if (c === '/' && n === '*') {
        out[i] = out[i + 1] = ' ';
        mode = 'block';
        i += 2;
        continue;
      }
      if (c === "'") mode = 'sq';
      else if (c === '"') mode = 'dq';
      else if (c === '`') mode = 'bt';
      i++;
      continue;
    }
    if (mode === 'line') {
      if (c === '\n') mode = 'code';
      else out[i] = ' ';
      i++;
      continue;
    }
    if (mode === 'block') {
      if (c === '*' && n === '/') {
        out[i] = out[i + 1] = ' ';
        mode = 'code';
        i += 2;
        continue;
      }
      if (c !== '\n') out[i] = ' ';
      i++;
      continue;
    }
    // Inside a string: keep it verbatim, honour escapes, close on the same quote.
    if (c === '\\') {
      i += 2;
      continue;
    }
    if ((mode === 'sq' && c === "'") || (mode === 'dq' && c === '"') || (mode === 'bt' && c === '`')) mode = 'code';
    i++;
  }
  return out.join('');
}

/** Every string literal that could hold SQL, with the line it starts on. */
function sqlLiterals(src: string): { text: string; line: number }[] {
  const stripped = stripComments(src);
  const re = /(['"`])((?:\\.|(?!\1)[^\\])*)\1/g;
  const found: { text: string; start: number; end: number }[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(stripped))) {
    found.push({ text: m[2], start: m.index, end: m.index + m[0].length });
  }
  // Rejoin a statement built by concatenation: `"a" + ids.map(...) + "b"`.
  // The glue is anything short of a statement boundary (a semicolon, or the
  // next `db.prepare(`/`db.exec(` call), so `).join(',') +` counts as glue too.
  const merged: { text: string; start: number; end: number }[] = [];
  for (const lit of found) {
    const prev = merged[merged.length - 1];
    if (prev) {
      const glue = stripped.slice(prev.end, lit.start);
      const isConcat =
        glue.length <= 400 && !glue.includes(';') && !/\b(?:prepare|exec)\s*\(/.test(glue);
      if (isConcat) {
        prev.text += lit.text;
        prev.end = lit.end;
        continue;
      }
    }
    merged.push({ ...lit });
  }
  const out: { text: string; line: number }[] = [];
  for (const lit of merged) {
    if (!TOUCH.test(lit.text) && !/\bselect\b/i.test(lit.text)) continue;
    out.push({ text: lit.text, line: src.slice(0, lit.start).split('\n').length });
  }
  return out;
}

const files = walk('src');
const violations: Violation[] = [];
let checked = 0;

for (const file of files) {
  const src = fs.readFileSync(file, 'utf8');
  if (/scope-audit:\s*global/.test(src)) continue;
  const lines = src.split('\n');
  // A statement is opted out when its own line, or the one above it, carries the
  // marker. Whole-file opt-out above is for modules that are global by nature
  // (the sweeper); this is for a single machine-wide statement inside a file
  // that is otherwise per-account (the shared FTS index and its maintenance).
  const optedOut = (n: number) => n >= 1 && n <= lines.length && /scope-audit:\s*global/.test(lines[n - 1]);
  for (const { text, line } of sqlLiterals(src)) {
    if (optedOut(line) || optedOut(line - 1)) continue;
    // Every owned table this literal mentions must be owner-filtered. Count
    // each mention, not each distinct table: re-joined concatenation fragments
    // and multi-join statements are then held to one predicate per reference.
    const refs: string[] = [];
    for (const m of text.matchAll(REF)) refs.push(m[1].toLowerCase());
    if (refs.length === 0) continue;
    checked++;
    // An INSERT names owner_id in the column list; a read/write names it in
    // WHERE. Either counts, but there must be one predicate per reference:
    // a join that filters only one side leaks through the other.
    const predicates = (text.match(/\bowner_id\b/gi) || []).length;
    if (predicates < refs.length) {
      for (const t of new Set(refs)) {
        violations.push({
          file,
          line,
          table: t,
          snippet: `${predicates}/${refs.length} owner predicate(s): ${text.replace(/\s+/g, ' ').slice(0, 110)}`,
        });
      }
    }
  }
}

if (violations.length > 0) {
  console.error(`scope-audit: ${violations.length} unscoped statement(s)\n`);
  for (const v of violations) {
    console.error(`  ${v.file}:${v.line}  [${v.table}]`);
    console.error(`    ${v.snippet}\n`);
  }
  process.exit(1);
}

console.log(`scope-audit: ok — ${checked} statement(s) on owned tables carry owner_id`);
