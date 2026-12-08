import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { enqueue } from './queue';

export const DATA_DIR = process.env.APP_STORAGE_DIR
  ? path.resolve(process.env.APP_STORAGE_DIR)
  : path.join(process.cwd(), 'data');

export const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
export const OUTPUTS_DIR = path.join(DATA_DIR, 'outputs');
const DB_PATH = path.join(DATA_DIR, 'app.db');

const BUSY_TIMEOUT_MS = 5000;
// Provider deadlines (openrouter image: 5 min, video: 20 min) plus margin.
const FIT_STALE_MINUTES = 10;
const VIDEO_STALE_MINUTES = 25;

// Next.js compiles this module into every route bundle, so a module-level
// `let db` is a per-route singleton, not a per-process one: the home page's
// parallel fetches would open several connections and each would run the DDL
// and migration writes. Keep the handle on globalThis (same trick as
// queue.ts) so every bundle shares one connection and one init.
interface DbState {
  db: Database.Database | null;
  ready: Promise<Database.Database> | null;
}

const g = globalThis as unknown as { __virtualClosetDb?: DbState };

function state(): DbState {
  if (!g.__virtualClosetDb) g.__virtualClosetDb = { db: null, ready: null };
  return g.__virtualClosetDb;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS user_profile (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  display_name TEXT NOT NULL DEFAULT '',
  height_cm REAL,
  weight_kg REAL,
  build TEXT DEFAULT '',
  fit_prefs TEXT DEFAULT '',
  consent_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS reference_image (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  profile_id INTEGER NOT NULL REFERENCES user_profile(id),
  path TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS closet_item (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  image_path TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'other',
  colors TEXT DEFAULT '',
  material TEXT DEFAULT '',
  notes TEXT DEFAULT '',
  source_name TEXT DEFAULT '',
  description TEXT DEFAULT '',
  outfit_summary TEXT DEFAULT '',
  garments TEXT DEFAULT '[]',
  decompose_status TEXT DEFAULT 'none',
  tag_status TEXT NOT NULL DEFAULT 'unknown',
  tag_error TEXT,
  confidence REAL,
  archived INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS outfit_recipe (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  aesthetic TEXT DEFAULT '',
  slots TEXT NOT NULL DEFAULT '{}',
  notes TEXT DEFAULT '',
  background TEXT DEFAULT '',
  garment_refs TEXT DEFAULT '{}',
  operation_id TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS try_on_job (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  recipe_id INTEGER NOT NULL REFERENCES outfit_recipe(id),
  provider TEXT NOT NULL,
  model TEXT DEFAULT '',
  prompt TEXT NOT NULL DEFAULT '',
  params TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'queued',
  error TEXT,
  output_artifact_id INTEGER,
  cost_usd REAL,
  operation_id TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS generated_look (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id INTEGER NOT NULL REFERENCES try_on_job(id),
  image_path TEXT NOT NULL,
  recipe_snapshot TEXT NOT NULL DEFAULT '{}',
  input_hashes TEXT NOT NULL DEFAULT '{}',
  provider_meta TEXT NOT NULL DEFAULT '{}',
  rating INTEGER,
  favorite INTEGER NOT NULL DEFAULT 0,
  alt_text TEXT DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS video_job (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  look_id INTEGER NOT NULL REFERENCES generated_look(id),
  motion_prompt TEXT NOT NULL DEFAULT '',
  provider TEXT NOT NULL,
  model TEXT DEFAULT '',
  params TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'queued',
  error TEXT,
  drift_score REAL,
  output_path TEXT,
  cost_usd REAL,
  operation_id TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS stylist_recommendation (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  aesthetic TEXT NOT NULL,
  recipe_id INTEGER,
  owned_item_ids TEXT NOT NULL DEFAULT '[]',
  missing_items TEXT NOT NULL DEFAULT '[]',
  reasoning TEXT DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS agent_memory (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation TEXT NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS user_note (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  content TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS background_asset (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  image_path TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'upload',
  label TEXT DEFAULT '',
  archived INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS agent_operation (
  operation_id TEXT PRIMARY KEY,
  action_type TEXT NOT NULL,
  status TEXT NOT NULL,
  job_id INTEGER,
  result_json TEXT NOT NULL DEFAULT '{}',
  error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS agent_metric (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  operation_id TEXT NOT NULL,
  surface TEXT NOT NULL,
  planning_ms REAL,
  execution_ms REAL,
  total_ms REAL,
  first_feedback_ms REAL,
  action_count INTEGER NOT NULL DEFAULT 0,
  failure_count INTEGER NOT NULL DEFAULT 0,
  accepted_count INTEGER NOT NULL DEFAULT 0,
  completed_count INTEGER NOT NULL DEFAULT 0,
  pending_count INTEGER NOT NULL DEFAULT 0,
  uncertain_count INTEGER NOT NULL DEFAULT 0,
  rejected_count INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS app_setting (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- Hosted mode: one row per person who signed up. The id doubles as the owner
-- key on every data row, so a single column scopes all queries.
CREATE TABLE IF NOT EXISTS account (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  disabled INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS login_code (
  email TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_login_code_email ON login_code(email, created_at DESC);
-- One wallet per account. mode 'granted' = the free credit key we minted;
-- 'own' = the person pasted their own key and we stop paying.
CREATE TABLE IF NOT EXISTS account_wallet (
  account_id TEXT PRIMARY KEY REFERENCES account(id),
  mode TEXT NOT NULL DEFAULT 'granted',
  key_hash TEXT,
  key_hint TEXT,
  key_cipher TEXT,
  limit_usd REAL NOT NULL DEFAULT 2,
  remaining_usd REAL,
  checked_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`;

/**
 * Open the database, apply the schema and migrations, and reconcile jobs left
 * behind by a previous process. Fully synchronous, so once it returns the
 * global handle is valid for every route bundle.
 */
function initDatabase(): Database.Database {
  const s = state();
  if (s.db) return s.db;

  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
  fs.mkdirSync(OUTPUTS_DIR, { recursive: true });

  const next = new Database(DB_PATH, { timeout: BUSY_TIMEOUT_MS });
  try {
    // better-sqlite3 defaults to a 5 s busy timeout but be explicit: several
    // processes (dev server, scripts) may open the same file.
    next.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
    const mode = next.pragma('journal_mode = WAL', { simple: true });
    if (String(mode).toLowerCase() !== 'wal') {
      // Do not throw: the app still works, it just loses reader/writer
      // concurrency (e.g. a network share that cannot use WAL).
      console.warn('[virtual-closet] WAL unavailable; journal_mode =', mode);
    }
    // Enforce the REFERENCES clauses. This must be set per connection and
    // before any write; it is a no-op inside a transaction, so do it here.
    // Every implemented delete path is ordered children-first (verified):
    //   outfits/[id] -> try_on_job then outfit_recipe (refuses while looks or
    //                   videos exist),
    //   looks/[id]   -> video_job then generated_look,
    //   videos/[id]  -> leaf video_job,
    // and src/lib deletes (notes, memory, FTS) touch no FK-parented tables.
    // The migration below only does DDL/repairs. See docs/audit/fixes-09-data.md.
    next.pragma('foreign_keys = ON');
    next.exec(SCHEMA);
    migrate(next);

    // Existing databases may contain orphans from the years this pragma was
    // off. They do not block future writes, but surface them once on boot
    // instead of staying invisible. Never repair/delete data here.
    try {
      const orphans = next.pragma('foreign_key_check') as Array<{ table: string; rowid: number }>;
      if (orphans.length) {
        console.warn(
          `[virtual-closet] foreign_key_check found ${orphans.length} orphaned row(s); first: ${orphans
            .slice(0, 5)
            .map((o) => `${o.table}#${o.rowid}`)
            .join(', ')}`
        );
      }
    } catch (err) {
      // An integrity probe must never prevent the app from starting.
      console.warn('[virtual-closet] foreign_key_check failed:', err instanceof Error ? err.message : err);
    }

    resumeInterruptedJobs(next);
    s.db = next;

    // Boot-time orphan-file report. Outputs only (never user uploads), and
    // dry-run by default: it logs what it would remove instead of deleting on
    // a path that the request that just booted cannot verify. Callable with
    // { dryRun: false } by a maintenance caller.
    if (process.env.NEXT_PHASE !== 'phase-production-build') {
      void import('./gc')
        .then(({ pruneOrphanedFiles }) => pruneOrphanedFiles({ dryRun: true }))
        .catch(() => {
          /* best-effort; never break boot */
        });
    }
    return next;
  } catch (err) {
    // Never cache a half-initialized handle: the next request retries cleanly.
    try {
      next.close();
    } catch {
      /* already closed */
    }
    throw err;
  }
}

export function getDb(): Database.Database {
  const s = state();
  if (s.db) return s.db;
  return initDatabase();
}

/**
 * Promise-shaped accessor for async callers. Shares the same global handle and
 * keeps a single in-flight initialization promise so concurrent awaits cannot
 * open a second connection.
 */
export function getDbAsync(): Promise<Database.Database> {
  const s = state();
  if (s.db) return Promise.resolve(s.db);
  if (!s.ready) {
    s.ready = new Promise<Database.Database>((resolve, reject) => {
      try {
        resolve(initDatabase());
      } catch (err) {
        reject(err);
      }
    }).catch((err) => {
      // Allow the next request to retry after a failed init.
      s.ready = null;
      throw err;
    });
  }
  return s.ready;
}

/**
 * Tables whose rows belong to one account. Every one of them gains an
 * `owner_id` column; existing single-user data is adopted by the reserved
 * owner 'local' so the desktop app keeps working untouched.
 */
export const OWNED_TABLES = [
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
] as const;

export const LOCAL_OWNER = 'local';

// Column additions for databases created before newer schema made it into the file.
function migrate(d: Database.Database): void {
  // Serialize migrations across processes: the PRAGMA table_info probes and the
  // ALTER TABLE that follows them are not atomic on their own, so two servers
  // starting together could both try to add the same column.
  d.transaction(() => {
    const cols = d.prepare('PRAGMA table_info(closet_item)').all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'description')) {
      d.exec("ALTER TABLE closet_item ADD COLUMN description TEXT DEFAULT ''");
    }
    if (!cols.some((c) => c.name === 'outfit_summary')) {
      d.exec("ALTER TABLE closet_item ADD COLUMN outfit_summary TEXT DEFAULT ''");
    }
    if (!cols.some((c) => c.name === 'garments')) {
      d.exec("ALTER TABLE closet_item ADD COLUMN garments TEXT DEFAULT '[]'");
    }
    if (!cols.some((c) => c.name === 'decompose_status')) {
      d.exec("ALTER TABLE closet_item ADD COLUMN decompose_status TEXT DEFAULT 'none'");
    }
    if (!cols.some((c) => c.name === 'tag_status')) d.exec("ALTER TABLE closet_item ADD COLUMN tag_status TEXT NOT NULL DEFAULT 'unknown'");
    if (!cols.some((c) => c.name === 'tag_error')) d.exec('ALTER TABLE closet_item ADD COLUMN tag_error TEXT');
    const outfitCols = d.prepare('PRAGMA table_info(outfit_recipe)').all() as Array<{ name: string }>;
    if (!outfitCols.some((c) => c.name === 'background')) {
      d.exec("ALTER TABLE outfit_recipe ADD COLUMN background TEXT DEFAULT ''");
    }
    if (!outfitCols.some((c) => c.name === 'garment_refs')) {
      d.exec("ALTER TABLE outfit_recipe ADD COLUMN garment_refs TEXT DEFAULT '{}'");
    }
    if (!outfitCols.some((c) => c.name === 'operation_id')) d.exec('ALTER TABLE outfit_recipe ADD COLUMN operation_id TEXT');
    const jobCols = d.prepare('PRAGMA table_info(try_on_job)').all() as Array<{ name: string }>;
    if (!jobCols.some((c) => c.name === 'operation_id')) d.exec('ALTER TABLE try_on_job ADD COLUMN operation_id TEXT');
    const videoCols = d.prepare('PRAGMA table_info(video_job)').all() as Array<{ name: string }>;
    if (!videoCols.some((c) => c.name === 'operation_id')) d.exec('ALTER TABLE video_job ADD COLUMN operation_id TEXT');
    const metricCols = d.prepare('PRAGMA table_info(agent_metric)').all() as Array<{ name: string }>;
    for (const [name, sql] of [
      ['accepted_count', "INTEGER NOT NULL DEFAULT 0"],
      ['completed_count', "INTEGER NOT NULL DEFAULT 0"],
      ['pending_count', "INTEGER NOT NULL DEFAULT 0"],
      ['uncertain_count', "INTEGER NOT NULL DEFAULT 0"],
      ['rejected_count', "INTEGER NOT NULL DEFAULT 0"],
      ['cost_usd', 'REAL'],
    ] as const) if (!metricCols.some((c) => c.name === name)) d.exec(`ALTER TABLE agent_metric ADD COLUMN ${name} ${sql}`);
    d.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_outfit_operation ON outfit_recipe(operation_id) WHERE operation_id IS NOT NULL');
    d.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_try_on_operation ON try_on_job(operation_id) WHERE operation_id IS NOT NULL');
    d.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_video_operation ON video_job(operation_id) WHERE operation_id IS NOT NULL');
    d.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_metric_operation_surface ON agent_metric(operation_id, surface)');

    // Read-path indexes. Created after the column migrations above (an older
    // database may not have tag_status yet) and idempotent, so every boot on an
    // existing file converges without a schema rewrite.
    for (const sql of [
      'CREATE INDEX IF NOT EXISTS idx_item_archived ON closet_item(archived, id)',
      'CREATE INDEX IF NOT EXISTS idx_item_tag_status ON closet_item(tag_status, id)',
      'CREATE INDEX IF NOT EXISTS idx_look_job ON generated_look(job_id)',
      'CREATE INDEX IF NOT EXISTS idx_look_created ON generated_look(created_at)',
      'CREATE INDEX IF NOT EXISTS idx_job_recipe ON try_on_job(recipe_id)',
      'CREATE INDEX IF NOT EXISTS idx_job_status ON try_on_job(status, id)',
      'CREATE INDEX IF NOT EXISTS idx_video_look ON video_job(look_id)',
      'CREATE INDEX IF NOT EXISTS idx_video_status ON video_job(status, id)',
      'CREATE INDEX IF NOT EXISTS idx_background_archived ON background_asset(archived, id)',
      'CREATE INDEX IF NOT EXISTS idx_memory_conversation ON agent_memory(conversation, id)',
      'CREATE INDEX IF NOT EXISTS idx_ref_profile_active ON reference_image(profile_id, active)',
      'CREATE INDEX IF NOT EXISTS idx_agent_operation_status ON agent_operation(status)',
      'CREATE INDEX IF NOT EXISTS idx_note_content ON user_note(content)',
    ]) {
      d.exec(sql);
    }

    // Tenancy. Every data table gains an owner key; rows written before
    // accounts existed are adopted by 'local', which is the identity the
    // desktop build resolves to. Adding the column is a no-op once it exists.
    for (const table of OWNED_TABLES) {
      const tableCols = d.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      if (!tableCols.some((c) => c.name === 'owner_id')) {
        d.exec(`ALTER TABLE ${table} ADD COLUMN owner_id TEXT NOT NULL DEFAULT '${LOCAL_OWNER}'`);
      }
      d.exec(`CREATE INDEX IF NOT EXISTS idx_${table}_owner ON ${table}(owner_id)`);
    }

    // A cached copy of the wallet's live balance, so a paid call can be refused
    // without a network round-trip on every request. OpenRouter still enforces
    // the hard limit itself; this is only what lets us say so politely.
    const walletCols = d.prepare('PRAGMA table_info(account_wallet)').all() as Array<{ name: string }>;
    if (!walletCols.some((c) => c.name === 'remaining_usd')) {
      d.exec('ALTER TABLE account_wallet ADD COLUMN remaining_usd REAL');
    }
    if (!walletCols.some((c) => c.name === 'checked_at')) {
      d.exec('ALTER TABLE account_wallet ADD COLUMN checked_at TEXT');
    }

    // If (and only if) no reference is active — e.g. the old boot-time reset
    // left a profile with none — promote the oldest photo so image generation
    // has a person. NEVER override a choice the user made: the previous code
    // reset active to the oldest row on every boot, which silently swapped the
    // user's person photo back to the first upload after each restart.
    // Desktop-only repair, so it is scoped to LOCAL_OWNER: at boot there is no
    // request context, and a hosted account's person photo must never be
    // reassigned by another account's startup.
    const active = d
      .prepare('SELECT id FROM reference_image WHERE active = 1 AND owner_id = ? LIMIT 1')
      .get(LOCAL_OWNER);
    if (!active) {
      const firstRef = d
        .prepare('SELECT id FROM reference_image WHERE owner_id = ? ORDER BY id ASC LIMIT 1')
        .get(LOCAL_OWNER) as { id: number } | undefined;
      if (firstRef) {
        d.prepare('UPDATE reference_image SET active = 1 WHERE id = ? AND owner_id = ?').run(firstRef.id, LOCAL_OWNER);
      }
    }
  }).immediate();
}

/**
 * Reconcile durable job rows with the volatile in-memory queue.
 *
 * - `queued` rows: nobody is working on them (there is no executor in a fresh
 *   process), so enqueue them; runTryOnJob/runVideoJob claim atomically and a
 *   duplicate enqueue is harmless.
 * - `running` rows: at boot no executor in THIS process can own them, because
 *   initialization runs before any job here can start. Mark them failed with an
 *   explicit retry hint instead of leaving them "running" forever (appState used
 *   to report them as being generated right now). We intentionally do not
 *   auto-requeue them: the provider may already have billed a generation whose
 *   result was lost, and silently paying twice is worse than a visible retry.
 *
 * Runs once per process, before the global handle is published.
 */
function resumeInterruptedJobs(d: Database.Database): void {
  // A production build can touch module code; never start generations then.
  if (process.env.NEXT_PHASE === 'phase-production-build') return;

  type Pending = { id: number; owner_id: string };
  const queuedFits = d.prepare("SELECT id, owner_id FROM try_on_job WHERE status = 'queued' ORDER BY id").all() as Pending[];
  const queuedVideos = d.prepare("SELECT id, owner_id FROM video_job WHERE status = 'queued' ORDER BY id").all() as Pending[];
  const runningFits = d.prepare("SELECT id, owner_id FROM try_on_job WHERE status = 'running'").all() as Pending[];
  const runningVideos = d.prepare("SELECT id, owner_id FROM video_job WHERE status = 'running'").all() as Pending[];

  // One row at a time, scoped by owner: a boot-time sweep must never touch
  // another account's jobs, and the CASE already reads updated_at per row.
  const failFit = d.prepare(
    `UPDATE try_on_job
        SET status = 'failed',
            error = CASE
              WHEN updated_at < datetime('now', ?)
                THEN 'interrupted by server restart (stale, no worker) — use retry to run it again'
              ELSE 'interrupted by server restart (was still marked running, no worker after restart) — use retry to run it again'
            END,
            updated_at = datetime('now')
      WHERE id = ? AND owner_id = ?`
  );
  for (const { id, owner_id } of runningFits) failFit.run(`-${FIT_STALE_MINUTES} minutes`, id, owner_id);

  const failVideo = d.prepare(
    `UPDATE video_job
        SET status = 'failed',
            error = CASE
              WHEN updated_at < datetime('now', ?)
                THEN 'interrupted by server restart (stale, no worker) — use retry to run it again'
              ELSE 'interrupted by server restart (was still marked running, no worker after restart) — use retry to run it again'
            END,
            updated_at = datetime('now')
      WHERE id = ? AND owner_id = ?`
  );
  for (const { id, owner_id } of runningVideos) failVideo.run(`-${VIDEO_STALE_MINUTES} minutes`, id, owner_id);

  for (const { id, owner_id } of queuedFits) {
    enqueue(async () => {
      const { runTryOnJob } = await import('./jobs');
      await runTryOnJob(id, owner_id);
    });
  }
  for (const { id, owner_id } of queuedVideos) {
    enqueue(async () => {
      const { runVideoJob } = await import('./videos');
      await runVideoJob(id, owner_id);
    });
  }
}
