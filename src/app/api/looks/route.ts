import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { fileUrl } from '@/lib/storage';
import { runTryOnJob } from '@/lib/jobs';
import { enqueue } from '@/lib/queue';
import { recordOperation } from '@/lib/agentOperations';
import { spendGuard } from '@/app/api/_lib/access';
import { redactSecrets } from '@/app/api/_lib/guards';
import { withOwner } from '@/lib/route';
import { currentOwner } from '@/lib/owner';

const LOOK_QUERY = `
SELECT g.id, g.image_path, g.alt_text, g.rating, g.favorite, g.created_at,
       j.id AS job_id, j.status AS job_status, j.provider AS job_provider,
       j.model AS job_model, j.error AS job_error, j.cost_usd AS job_cost_usd,
       r.id AS recipe_id, r.name AS recipe_name, r.aesthetic AS recipe_aesthetic
FROM generated_look g
JOIN try_on_job j ON j.id = g.job_id AND j.owner_id = ?
JOIN outfit_recipe r ON r.id = j.recipe_id AND r.owner_id = ?
WHERE g.owner_id = ?
`;

interface LookRow {
  id: number;
  image_path: string;
  alt_text: string;
  rating: number | null;
  favorite: number;
  created_at: string;
  job_id: number;
  job_status: string;
  job_provider: string;
  job_model: string;
  job_error: string | null;
  job_cost_usd: number | null;
  recipe_id: number;
  recipe_name: string;
  recipe_aesthetic: string;
}

function toLook(row: LookRow) {
  return {
    id: row.id,
    imageUrl: fileUrl('outputs', row.image_path),
    altText: row.alt_text,
    rating: row.rating,
    favorite: row.favorite,
    createdAt: row.created_at,
    job: {
      id: row.job_id,
      status: row.job_status,
      provider: row.job_provider,
      model: row.job_model,
      error: row.job_error ? redactSecrets(row.job_error) : row.job_error,
      costUsd: row.job_cost_usd,
    },
    recipe: { id: row.recipe_id, name: row.recipe_name, aesthetic: row.recipe_aesthetic },
  };
}

export const GET = withOwner(async function GET() {
  try {
    const db = getDb();
    const owner = currentOwner();
    const rows = db
      .prepare(`${LOOK_QUERY} ORDER BY g.created_at DESC, g.id DESC`)
      .all(owner, owner, owner) as LookRow[];
    return NextResponse.json(rows.map(toLook));
  } catch {
    return NextResponse.json({ error: 'could not read generated looks', code: 'looks_failed' }, { status: 500 });
  }
});

export const POST = withOwner(async function POST(req: NextRequest) {
  try {
    const db = getDb();
    const owner = currentOwner();
    const body: Record<string, unknown> = await req.json();
    const operationId = typeof body.operationId === 'string' ? body.operationId.trim().slice(0, 160) : '';
    if (operationId) {
      const prior = db.prepare('SELECT id, status FROM try_on_job WHERE operation_id = ? AND owner_id = ?').get(operationId, owner) as { id: number; status: string } | undefined;
      if (prior) {
        recordOperation(operationId, 'generate', prior.status === 'succeeded' ? 'completed' : prior.status === 'failed' ? 'failed' : 'pending', { jobId: prior.id, deduplicated: true }, prior.id);
        if (prior.status === 'queued') enqueue(() => runTryOnJob(prior.id, currentOwner()));
        return NextResponse.json({ jobId: prior.id, status: prior.status, deduplicated: true }, { status: prior.status === 'queued' || prior.status === 'running' ? 202 : 200 });
      }
    }

    // Spend gate. Reached only when this request would create NEW work: a
    // replayed operationId already returned the job it paid for above, so the
    // cap can never break idempotency or bill a duplicate.
    const gate = spendGuard();
    if (gate) return NextResponse.json(gate.body, { status: gate.status });

    const recipeId = body.recipeId;
    if (recipeId === undefined || (typeof recipeId !== 'number' && typeof recipeId !== 'string')) {
      return NextResponse.json({ error: 'recipeId is required' }, { status: 400 });
    }
    const numericId = Number(recipeId);
    if (!Number.isInteger(numericId)) {
      return NextResponse.json({ error: 'recipeId is required' }, { status: 400 });
    }

    const recipe = db.prepare('SELECT id FROM outfit_recipe WHERE id = ? AND owner_id = ?').get(numericId, owner);
    if (!recipe) {
      return NextResponse.json({ error: 'recipe not found' }, { status: 404 });
    }

    const provider = typeof body.provider === 'string' && body.provider ? body.provider : process.env.TRYON_PROVIDER || 'openrouter';
    const prompt = typeof body.prompt === 'string' ? body.prompt : '';
    const params = typeof body.params === 'object' && body.params !== null ? body.params : {};

    const info = db
      .prepare(
        `INSERT OR IGNORE INTO try_on_job (recipe_id, provider, prompt, params, status, operation_id, owner_id)
         VALUES (?, ?, ?, ?, 'queued', ?, ?)`
      )
      .run(numericId, provider, prompt, JSON.stringify(params), operationId || null, owner);
    if (operationId && info.changes === 0) {
      const prior = db.prepare('SELECT id, status FROM try_on_job WHERE operation_id = ? AND owner_id = ?').get(operationId, owner) as { id: number; status: string };
      return NextResponse.json({ jobId: prior.id, status: prior.status, deduplicated: true }, { status: prior.status === 'queued' || prior.status === 'running' ? 202 : 200 });
    }
    const jobId = Number(info.lastInsertRowid);
    recordOperation(operationId, 'generate', 'accepted', { jobId }, jobId);

    enqueue(() => runTryOnJob(jobId, currentOwner()));

    return NextResponse.json({ jobId, status: 'queued', deduplicated: false }, { status: 202 });
  } catch {
    return NextResponse.json({ error: 'could not read generated looks', code: 'looks_failed' }, { status: 500 });
  }
});
