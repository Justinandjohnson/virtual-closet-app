import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { fileUrl } from '@/lib/storage';
import { parseJson } from '@/lib/types';
import type { OutfitRecipeRow } from '@/lib/types';
import { withOwner } from '@/lib/route';
import { currentOwner } from '@/lib/owner';

export const GET = withOwner(async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const db = getDb();
    const owner = currentOwner();
    const { id } = await params;

    const row = db.prepare('SELECT * FROM outfit_recipe WHERE id = ? AND owner_id = ?').get(id, owner) as OutfitRecipeRow | undefined;
    if (!row) {
      return NextResponse.json({ error: 'recipe not found' }, { status: 404 });
    }

    const slots = parseJson<Record<string, number>>(row.slots, {});
    const slotsDetail: Record<string, { itemId: number; category: string; imageUrl: string }> = {};
    for (const [slotName, itemId] of Object.entries(slots)) {
      const item = db.prepare('SELECT id, category, image_path FROM closet_item WHERE id = ? AND owner_id = ?').get(itemId, owner) as
        | { id: number; category: string; image_path: string }
        | undefined;
      if (item) {
        slotsDetail[slotName] = { itemId: item.id, category: item.category, imageUrl: fileUrl('uploads', item.image_path) };
      }
    }

    return NextResponse.json({ ...row, slots, slotsDetail });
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
    const recipeId = Number(id);
    if (!Number.isInteger(recipeId) || recipeId <= 0) {
      return NextResponse.json({ error: 'invalid outfit id' }, { status: 400 });
    }

    const recipe = db.prepare('SELECT id FROM outfit_recipe WHERE id = ? AND owner_id = ?').get(recipeId, owner);
    if (!recipe) {
      return NextResponse.json({ error: 'recipe not found' }, { status: 404 });
    }

    // Every read path (looks, videos, jobs, export) INNER JOINs this recipe.
    // Hard-deleting it while fits exist would silently hide those PNGs forever,
    // so refuse and let the caller delete the fits first.
    const counts = db
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM try_on_job WHERE recipe_id = ? AND owner_id = ?) AS jobs,
           (SELECT COUNT(*) FROM try_on_job WHERE recipe_id = ? AND owner_id = ? AND status IN ('queued','running')) AS active,
           (SELECT COUNT(*) FROM generated_look g
              JOIN try_on_job j ON j.id = g.job_id AND j.owner_id = ?
             WHERE j.recipe_id = ? AND g.owner_id = ?) AS looks,
           (SELECT COUNT(*) FROM video_job v
              JOIN generated_look g ON g.id = v.look_id AND g.owner_id = ?
              JOIN try_on_job j ON j.id = g.job_id AND j.owner_id = ?
             WHERE j.recipe_id = ? AND v.owner_id = ?) AS videos`
      )
      .get(recipeId, owner, recipeId, owner, owner, recipeId, owner, owner, owner, recipeId, owner) as { jobs: number; active: number; looks: number; videos: number };

    if (counts.looks > 0 || counts.videos > 0 || counts.active > 0) {
      return NextResponse.json(
        {
          error: `outfit still has ${counts.looks} generated look(s), ${counts.videos} video(s) and ${counts.active} running job(s); delete/cancel those first`,
          code: 'outfit_in_use',
          dependents: counts,
        },
        { status: 409 }
      );
    }

    // No generated artifacts depend on it. Remaining job rows are run history
    // with no visible output, so drop them together with the recipe instead of
    // leaving orphans that the joins can never surface.
    const deleted = db.transaction(() => {
      db.prepare('DELETE FROM try_on_job WHERE recipe_id = ? AND owner_id = ?').run(recipeId, owner);
      return db.prepare('DELETE FROM outfit_recipe WHERE id = ? AND owner_id = ?').run(recipeId, owner);
    })();
    if (!deleted.changes) {
      return NextResponse.json({ error: 'recipe not found' }, { status: 404 });
    }

    return NextResponse.json({ ok: true, deletedJobs: counts.jobs });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
});