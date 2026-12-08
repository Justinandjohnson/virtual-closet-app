import { NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { parseJson } from '@/lib/types';
import { redactSecrets } from '@/app/api/_lib/guards';
import type { TryOnJobRow } from '@/lib/types';
import { withOwner } from '@/lib/route';
import { currentOwner } from '@/lib/owner';

export const GET = withOwner(async function GET() {
  try {
    const db = getDb();
    const owner = currentOwner();
    const rows = db
      .prepare(
        `SELECT j.*, r.name AS recipe_name
         FROM try_on_job j
         JOIN outfit_recipe r ON r.id = j.recipe_id AND r.owner_id = ?
         WHERE j.owner_id = ?
         ORDER BY j.created_at DESC, j.id DESC`
      )
      .all(owner, owner) as Array<TryOnJobRow & { recipe_name: string }>;

    const out = rows.map((row) => ({
      ...row,
      // Provider error text is persisted by the job runner; strip anything that
      // looks like a credential before it reaches the browser.
      error: row.error ? redactSecrets(row.error) : row.error,
      params: parseJson<Record<string, unknown>>(row.params, {}),
    }));
    return NextResponse.json(out);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
});