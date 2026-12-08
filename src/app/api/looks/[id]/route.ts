import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { fileUrl } from '@/lib/storage';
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

export const GET = withOwner(async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const db = getDb();
    const owner = currentOwner();
    const { id } = await params;

    const row = db
      .prepare(`${LOOK_QUERY} AND g.id = ?`)
      .get(owner, owner, owner, id) as LookRow | undefined;
    if (!row) {
      return NextResponse.json({ error: 'look not found' }, { status: 404 });
    }
    return NextResponse.json(toLook(row));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
});

export const DELETE = withOwner(async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const db = getDb();
    const owner = currentOwner();
    const { id } = await params;
    const existing = db.prepare('SELECT id FROM generated_look WHERE id = ? AND owner_id = ?').get(id, owner);
    if (!existing) {
      return NextResponse.json({ error: 'look not found' }, { status: 404 });
    }
    db.prepare('DELETE FROM video_job WHERE look_id = ? AND owner_id = ?').run(id, owner);
    db.prepare('DELETE FROM generated_look WHERE id = ? AND owner_id = ?').run(id, owner);
    return NextResponse.json({ ok: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
});

export const PATCH = withOwner(async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const db = getDb();
    const owner = currentOwner();
    const { id } = await params;
    const body: Record<string, unknown> = await req.json();

    const existing = db.prepare('SELECT id FROM generated_look WHERE id = ? AND owner_id = ?').get(id, owner);
    if (!existing) {
      return NextResponse.json({ error: 'look not found' }, { status: 404 });
    }

    const sets: string[] = [];
    const vals: (string | number)[] = [];

    if (body.favorite !== undefined) {
      sets.push('favorite = ?');
      vals.push(body.favorite ? 1 : 0);
    }
    if (body.rating !== undefined) {
      if (body.rating === null) {
        sets.push('rating = NULL');
      } else {
        sets.push('rating = ?');
        vals.push(Number(body.rating));
      }
    }
    if (body.altText !== undefined) {
      sets.push('alt_text = ?');
      vals.push(String(body.altText));
    }
    if (!sets.length) {
      const row = db
        .prepare(`${LOOK_QUERY} AND g.id = ?`)
        .get(owner, owner, owner, id) as LookRow;
      return NextResponse.json(toLook(row));
    }

    vals.push(id, owner);
    db.prepare(`UPDATE generated_look SET ${sets.join(', ')} WHERE id = ? AND owner_id = ?`).run(...vals);

    const row = db
        .prepare(`${LOOK_QUERY} AND g.id = ?`)
        .get(owner, owner, owner, id) as LookRow;
    return NextResponse.json(toLook(row));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
});