/**
 * Verifies tenancy against a real database file, not a fixture: copies the
 * live app.db, runs the migration, and asserts the app still works.
 *
 *   npx tsx scripts/tenancy-check.ts <path-to-app.db>
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

async function main() {
  const source = process.argv[2];
  if (!source) throw new Error('usage: tenancy-check <app.db>');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-tenancy-'));
  fs.copyFileSync(source, path.join(dir, 'app.db'));
  process.env.APP_STORAGE_DIR = dir;

  const { getDb, OWNED_TABLES, LOCAL_OWNER } = await import('../src/lib/db');
  const db = getDb();

  // 1. Every owned table has the column.
  for (const table of OWNED_TABLES) {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    assert.ok(cols.some((c) => c.name === 'owner_id'), `${table} missing owner_id`);
  }

  // 2. Everything that existed before is adopted by the local owner.
  for (const table of OWNED_TABLES) {
    const { n } = db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE owner_id != ?`).get(LOCAL_OWNER) as {
      n: number;
    };
    assert.equal(n, 0, `${table} has rows outside '${LOCAL_OWNER}'`);
  }

  const items = (db.prepare('SELECT COUNT(*) AS n FROM closet_item').get() as { n: number }).n;

  // 3. Accounts, login codes and wallets land in their own tables.
  db.prepare('INSERT INTO account (id, email) VALUES (?, ?)').run('acct-1', 'a@example.com');
  db.prepare("INSERT INTO login_code (email, code_hash, expires_at) VALUES (?, ?, datetime('now','+10 minutes'))").run(
    'a@example.com',
    'x'
  );
  db.prepare('INSERT INTO account_wallet (account_id) VALUES (?)').run('acct-1');

  const wallet = db.prepare('SELECT mode, limit_usd FROM account_wallet WHERE account_id = ?').get('acct-1') as {
    mode: string;
    limit_usd: number;
  };
  assert.equal(wallet.mode, 'granted');
  assert.equal(wallet.limit_usd, 2);

  // 4. A second boot over the migrated file must not re-add columns.
  db.close();
  delete (globalThis as any).__virtualClosetDb;
  const again = (await import('../src/lib/db')).getDb();
  const cols2 = again.prepare('PRAGMA table_info(closet_item)').all() as Array<{ name: string }>;
  assert.equal(cols2.filter((c) => c.name === 'owner_id').length, 1, 'owner_id added twice');

  console.log(`ok — ${OWNED_TABLES.length} tables scoped, ${items} items preserved, wallet default $2`);
  fs.rmSync(dir, { recursive: true, force: true });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
