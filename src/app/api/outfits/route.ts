import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { parseJson } from '@/lib/types';
import { localizeBackgroundImage } from '@/lib/background';
import type { OutfitRecipeRow } from '@/lib/types';
import { recordOperation } from '@/lib/agentOperations';
import { assertPublicUrl, BlockedUrlError } from '@/app/api/_lib/urls';
import { blockedUrlResponse } from '@/app/api/_lib/guards';
import { withOwner } from '@/lib/route';
import { currentOwner } from '@/lib/owner';

function parseSlots(row: OutfitRecipeRow) {
  return { ...row, slots: parseJson<Record<string, number>>(row.slots, {}) };
}

export const GET = withOwner(async function GET() {
  try {
    const db = getDb();
    const owner = currentOwner();
    const rows = db.prepare('SELECT * FROM outfit_recipe WHERE owner_id = ? ORDER BY created_at DESC, id DESC').all(owner) as OutfitRecipeRow[];
    return NextResponse.json(rows.map(parseSlots));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
});

export const POST = withOwner(async function POST(req: NextRequest) {
  try {
    const db = getDb();
    const owner = currentOwner();
    const body: Record<string, unknown> = await req.json();
    const operationId = typeof body.operationId === 'string' ? body.operationId.trim().slice(0, 160) : '';
    if (operationId) {
      const prior = db.prepare('SELECT * FROM outfit_recipe WHERE operation_id = ? AND owner_id = ?').get(operationId, owner) as OutfitRecipeRow | undefined;
      if (prior) return NextResponse.json({ ...parseSlots(prior), deduplicated: true });
    }

    if (typeof body.name !== 'string' || !body.name.trim()) {
      return NextResponse.json({ error: 'name is required' }, { status: 400 });
    }

    // Sanitize slots server-side too: keep only real slot keys with numeric ids,
    // and make whole-fit exclusive with body slots. Guarantees a stray/invisible
    // key (e.g. a lingering `wholefit`) can never be stored and later sent to the
    // image model.
    const ALLOWED_SLOTS = new Set(['shirt', 'outerwear', 'pants', 'shoes', 'hat', 'watch', 'accessory', 'other', 'wholefit']);
    const rawSlots = typeof body.slots === 'object' && body.slots !== null ? (body.slots as Record<string, unknown>) : {};
    const slots: Record<string, number> = {};
    for (const [k, v] of Object.entries(rawSlots)) {
      if (ALLOWED_SLOTS.has(k) && typeof v === 'number' && Number.isFinite(v)) slots[k] = v;
    }
    if (Object.keys(slots).some((k) => k !== 'wholefit')) delete slots.wholefit;
    // Store a durable LOCAL copy of any remote background, so generation never
    // depends on the remote host being reachable (Pinterest flakiness used to
    // silently drop the background and keep the original photo's background).
    const rawBackground = typeof body.background === 'string' ? body.background : '';
    // A remote background is fetched by the server, so vet the target first (the
    // download helper only checks the scheme).
    if (/^https?:\/\//i.test(rawBackground)) {
      try {
        await assertPublicUrl(rawBackground);
      } catch (err) {
        if (err instanceof BlockedUrlError) return blockedUrlResponse();
        throw err;
      }
    }
    const background = rawBackground ? await localizeBackgroundImage(rawBackground) : '';
    // Optional per-slot garment references: { slot: 'g2' } pointing at a piece of
    // the decomposed item chosen for that slot (used to send the crop, not the
    // whole photo, to the image model).
    const garmentRefsIn = typeof body.garmentRefs === 'object' && body.garmentRefs !== null ? (body.garmentRefs as Record<string, unknown>) : {};
    const garmentRefs: Record<string, string> = {};
    for (const [k, v] of Object.entries(garmentRefsIn)) {
      if (typeof k === 'string' && typeof v === 'string' && v) garmentRefs[k] = v.slice(0, 20);
    }
    const info = db
      .prepare('INSERT OR IGNORE INTO outfit_recipe (name, aesthetic, slots, notes, background, garment_refs, operation_id, owner_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(
        body.name,
        typeof body.aesthetic === 'string' ? body.aesthetic : '',
        JSON.stringify(slots),
        typeof body.notes === 'string' ? body.notes : '',
        background,
        JSON.stringify(garmentRefs),
        operationId || null,
        owner
      );

    if (operationId && info.changes === 0) {
      const prior = db.prepare('SELECT * FROM outfit_recipe WHERE operation_id = ? AND owner_id = ?').get(operationId, owner) as OutfitRecipeRow;
      return NextResponse.json({ ...parseSlots(prior), deduplicated: true });
    }

    const row = db.prepare('SELECT * FROM outfit_recipe WHERE id = ? AND owner_id = ?').get(info.lastInsertRowid, owner) as OutfitRecipeRow;
    recordOperation(operationId, 'saveOutfit', 'completed', { recipeId: row.id });
    return NextResponse.json(parseSlots(row));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
});
