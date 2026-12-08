import { getDb } from './db';
import { currentOwner } from './owner';
import { getStylistProvider } from './providers';
import type { ClosetItemLike, StylistSuggestion } from './providers/types';
import { parseJson } from './types';

export async function suggestOutfits(aesthetic: string, provider?: string): Promise<StylistSuggestion[]> {
  const db = getDb();
  const owner = currentOwner();
  const items = db
    .prepare('SELECT id, category, colors, material, notes, description FROM closet_item WHERE archived = 0 AND owner_id = ?')
    .all(owner) as ClosetItemLike[];
  const profile = db.prepare('SELECT height_cm, weight_kg, build, fit_prefs FROM user_profile WHERE owner_id = ? ORDER BY id LIMIT 1').get(owner) as
    | { height_cm: number | null; weight_kg: number | null; build: string; fit_prefs: string }
    | undefined;

  const suggestions = await getStylistProvider(provider).suggest({
    aesthetic,
    items,
    bodyProfile: {
      heightCm: profile?.height_cm ?? null,
      weightKg: profile?.weight_kg ?? null,
      build: profile?.build ?? '',
      fitPrefs: profile?.fit_prefs ?? '',
    },
  });

  const insert = db.prepare(
    'INSERT INTO stylist_recommendation (aesthetic, recipe_id, owned_item_ids, missing_items, reasoning, owner_id) VALUES (?, ?, ?, ?, ?, ?)'
  );
  for (const s of suggestions) {
    const slots = s.recipe.slots;
    const slotEntries = Object.entries(slots);
    let recipeId: number | null = null;
    if (slotEntries.length) {
      const existing = db
        .prepare('SELECT id FROM outfit_recipe WHERE name = ? AND owner_id = ? ORDER BY id DESC LIMIT 1')
        .get(s.recipe.name, owner) as { id: number } | undefined;
      if (existing) {
        recipeId = existing.id;
      } else {
        const rec = db
          .prepare('INSERT INTO outfit_recipe (name, aesthetic, slots, owner_id) VALUES (?, ?, ?, ?)')
          .run(s.recipe.name, s.recipe.aesthetic, JSON.stringify(slots), owner);
        recipeId = Number(rec.lastInsertRowid);
      }
    }
    const inserted = insert.run(aesthetic, recipeId, JSON.stringify(s.ownedItemIds), JSON.stringify(s.missingItems), s.reasoning, owner);
    s.id = Number(inserted.lastInsertRowid);
    s.recipeId = recipeId;
  }
  return suggestions;
}

export interface StylistHistoryItem {
  id: number;
  aesthetic: string;
  recipeName: string | null;
  recipeSlots: Record<string, number>;
  ownedItemIds: number[];
  missingItems: { slot: string; suggestion: string }[];
  reasoning: string;
  createdAt: string;
}

export function listStylistHistory(limit = 10): StylistHistoryItem[] {
  const db = getDb();
  const owner = currentOwner();
  const rows = db
    .prepare(
      `SELECT s.id, s.aesthetic, s.recipe_id, s.owned_item_ids, s.missing_items, s.reasoning, s.created_at,
              r.name AS recipe_name, r.slots AS recipe_slots
       FROM stylist_recommendation s
       LEFT JOIN outfit_recipe r ON r.id = s.recipe_id AND r.owner_id = ?
       WHERE s.owner_id = ?
       ORDER BY s.id DESC LIMIT ?`
    )
    .all(owner, owner, limit) as Array<{
    id: number;
    aesthetic: string;
    recipe_id: number | null;
    owned_item_ids: string;
    missing_items: string;
    reasoning: string;
    created_at: string;
    recipe_name: string | null;
    recipe_slots: string | null;
  }>;
  return rows.map((r) => ({
    id: r.id,
    aesthetic: r.aesthetic,
    recipeName: r.recipe_name,
    recipeSlots: parseJson<Record<string, number>>(r.recipe_slots || '{}', {}),
    ownedItemIds: parseJson<number[]>(r.owned_item_ids, []),
    missingItems: parseJson<{ slot: string; suggestion: string }[]>(r.missing_items, []),
    reasoning: r.reasoning,
    createdAt: r.created_at,
  }));
}