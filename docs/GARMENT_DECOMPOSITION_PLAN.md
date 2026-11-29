# Garment Decomposition — Build & Integration Plan

Branch: `feature/garment-decomposition`
Status: planned → building
Principle: **enhance, never replace.** Every existing column, function, action, and UI element stays. We only ADD.

> **Status note (annotated 2026-11).** This plan has since shipped: see
> `src/lib/decompose.ts`, `src/app/api/items/[id]/decompose/route.ts`,
> `src/app/api/items/decompose-all/route.ts`, the `garments` / `decompose_status`
> columns in `src/lib/db.ts`, and the garment UI in `src/app/page.tsx`. The body
> below is kept as the original design record; where it disagrees with the code,
> the annotated note wins. "planned → building" above is historical.

---

## 1. Goal

When an image is added to the closet (a product photo, but often a **full outfit**), break it down so the app and the agent know every garment inside it:

- **Whole-outfit summary** — one short paragraph, **max 3 sentences**.
- **Garments[]** — each garment in the image, its own:
  - stable id + parent image id
  - `category` (body part), `colors`, `material`
  - **description** (max 3 sentences) for that garment alone
  - `bbox` `[x1,y1,x2,y2]` and a **cropped file** of just that garment
  - `confidence`

Then: the agent can pass **the whole image** or **any single garment crop** into a try-on; a future agent can read the breakdown to pick which garment to reuse.

---

## 2. Constraints (why this stays simple)

- No Python, no GPU, no torch. Use **ffmpeg** (already present) for crops.

  > **Correction (2026-11):** `ffmpeg` is *not* "already present" on a fresh
  > machine. It is an undeclared system dependency: `ffmpeg` is required for
  > these crops (`src/lib/decompose.ts:115`) and for try-on downscaling /
  > video remux, and `ffprobe` is required to read image size
  > (`src/lib/decompose.ts:73`). A clone without them decomposes nothing. See
  > the Requirements section of `README.md`.
- One extra **OpenRouter** call per image (same provider/client we already use).
- Reuse the existing **job queue** + polling for async.
- Do **not** remove or rewrite existing behavior; the whole-image path stays as the fallback.
- If decomposition fails or is unavailable, the app behaves exactly as it does today.

---

## 3. Model choice

Primary: **`qwen/qwen3-vl-32b-instruct`** via OpenRouter (grounding VLM that returns JSON bounding boxes + lets us ask for category/colors/material/description in the same call).
Fallback model if boxes are poor: **`google/gemini-2.5-flash`** (normalized `box_2d`).
Env override: `OPENROUTER_DECOMPOSE_MODEL`.

> **Correction (2026-11):** `qwen/qwen3-vl-32b-instruct` was deprecated by the
> provider and now returns HTTP 404. The shipped default is
> `qwen/qwen3-vl-235b-a22b-instruct` (`src/lib/decompose.ts:34-35`), which is
> also what `.env.example` ships. No automatic fallback model is wired; the
> override is the only switch. Model output boxes are still assumed to be
> original-image pixels and are not rescaled — see
> `docs/audit/05-providers-domain.md` §3.

Request: send the image, ask for STRICT JSON:
```json
{
  "outfit_summary": "<=3 sentences describing the whole look>",
  "garments": [
    {
      "label": "black leather biker jacket",
      "category": "outerwear",
      "colors": "black",
      "material": "leather",
      "description": "<=3 sentences about this garment only>",
      "bbox": [x1, y1, x2, y2],
      "confidence": 0.0
    }
  ]
}
```
Rules enforced in code: category must be one of the existing `CATEGORIES`; bbox clamped to image bounds; descriptions truncated to ~3 sentences / 400 chars; if `garments` is empty → store summary only and keep today's single-category behavior.

---

## 4. Data model (additive only)

`closet_item` — ADD columns (never touch existing ones):
- `outfit_summary TEXT DEFAULT ''`
- `garments TEXT DEFAULT '[]'` — JSON array of garment objects (below)
- `decompose_status TEXT DEFAULT 'none'` — `none | queued | running | done | failed`

Garment JSON object stored in `garments`:
```json
{
  "id": "g1",
  "label": "black leather biker jacket",
  "category": "outerwear",
  "colors": "black",
  "material": "leather",
  "description": "...",
  "bbox": [120, 60, 640, 900],
  "cropPath": "abcd1234-g1.jpg",   // file in uploads/
  "confidence": 0.91
}
```

Migration lives in `db.ts` `migrate()` (guarded `PRAGMA table_info` checks, exactly like the existing `description`/`background` migrations).

---

## 5. New module — `src/lib/decompose.ts` (isolated, subagent-owned)

Exports:
```ts
export interface Garment { id: string; label: string; category: string; colors: string; material: string; description: string; bbox: [number,number,number,number]; cropPath: string; confidence: number; }
export interface Breakdown { outfitSummary: string; garments: Garment[]; }
export async function decomposeImage(imagePath: string): Promise<Breakdown>;  // pure; reads uploads/<imagePath>, writes crops, returns data (no DB)
export async function decomposeItem(itemId: number): Promise<void>;           // loads item, calls decomposeImage, writes closet_item columns
```
- Uses `smallDataUrl`/`readFile` from storage, OpenRouter via env key, ffmpeg to crop each bbox (with ~4% padding), `saveUpload` for crops.
- On any failure: set `decompose_status='failed'`, leave existing columns intact.

---

## 6. New route — `src/app/api/items/[id]/decompose/route.ts` (subagent-owned)

- `POST` → enqueue `decomposeItem(id)` on the existing queue (so it never blocks); sets `decompose_status='queued'`; returns `{ queued: true }`.
- `GET` → returns `{ status, outfitSummary, garments }` for polling.

---

## 7. Integration (main agent owns shared files — no subagent edits here)

1. **Upload hook** (`src/app/api/items/route.ts` and `import-url`): after inserting an item, enqueue `decomposeItem(newId)` (fire-and-forget, like the existing `autoTagItem`). Existing `autoTagItem` stays as-is.
2. **Queue** (`src/lib/queue.ts`): reuse as-is (already process-wide serial). Decompose jobs run through it.
3. **Agent vision/state** (`src/lib/appState.ts`): each item line gains its `outfit_summary` and a compact `garments` list (`g1 outerwear black leather — <desc>`), so the agent sees the breakdown without images.
4. **Agent actions** (`src/lib/agentActions.ts`): ADD (do not change existing):
   - `assignGarment { itemId, garmentId, slot }` — puts a specific garment crop into a slot.
   - `retagItem { itemId }` — re-run decomposition.
   - `addFromUrl { url }` / reuse `importPinterest` — add + auto-decompose.
   `assign` (whole item) stays.
5. **Client dispatch** (`src/app/page.tsx`): handle the new actions; a slot can point at a **garment** (`slots[slot] = itemId` + optional `garmentRef[slot] = garmentId`). Deterministic slot **suggestion** from `category` (opt-in; user can override).
6. **Generation** (`src/lib/jobs.ts` + provider): when a slot references a garment, send its **crop** instead of the whole image; otherwise send the whole image (today's behavior). Prompt builder unchanged apart from using the crop path.
7. **UI**: closet tray item shows the outfit summary + a row of garment crops (pickable); "split/retag" button. Filled fit boxes keep showing `slot #id`.
8. **Export** (`src/lib/export.ts`): include `outfitSummary` + `garments` in the manifest.

Everything above is **additive**; each existing code path has a fallback to today's behavior.

---

## 8. Deterministic slots + confidence + foolproofing

- Category→slot suggestion map (outerwear→Coat, shirt→Top, pants→Bottom, shoes→Shoes, hat→Hat, watch→Watch, accessory→Extra). **Suggested**, shown on the box, overridable.
- `confidence` per garment; `< 0.5` flagged in the UI and to the agent as "low confidence — verify".
- The agent may only reference ids that exist (existing validator extended to `garmentId`).
- Generation receives **only the crop** of the chosen garment → the model cannot copy an unselected garment.

---

## 9. Context management for the agent (large catalog, low latency)

The catalog will grow large; we must not stuff everything (or all images) into every turn. Recommended scheme (from research):

- **Tiered context (always injected, compact):** counts (`items/fits/videos`), the current fit + its one-line summary, a **rolling summary of the last ~10 fits** (refreshed lazily), capped `user_note` + `agent_memory` (~500 tokens), and a **capped index of ~40 recent/relevant items** — one line each (`#id category color — outfit_summary`). At ~12 tokens/line, 40 ≈ 600 tokens.
- **Everything else via tools (on demand):** `searchCloset(query)`, `getItem(id)`, `listGarments(itemId)`, `findItemsByCategory(category)`, `getFit(fitId)`, `statsCloset()`. Each returns **tiny JSON** (≤~400 tokens, `limit`/`includeImages` flags), and the server validates ids before returning — the agent can never invent one.
- **The ≤3-sentence summaries ARE the index:** stored once per item, reused for the compact line, search, and tool output; regenerated only when the item changes (async).
- **Search without a vector DB:** SQLite **FTS5 + bm25** over a small index (name/category/color/summary/tags), `LIKE` fallback; embeddings only if semantic recall later proves necessary.
- **Token budget / latency:** fixed floor ≈ ~1.7k tokens; target ≤4k in / ≤300 out; **no images in the agent path** (thumb URLs as strings only); cache the index + summaries; stream text. Voice: minimum grounded facts + function tools only.
- **Result:** prompt size stays ~constant as the catalog grows → stable latency.

---

## 10. Rollout

1. Branch + this doc + interfaces. (now)
2. `decompose.ts` + decompose route (subagents).
3. DB columns + upload hook + queue wiring (main).
4. Agent state + actions + client dispatch (main).
5. Generation crop usage (main).
6. UI breakdown + retag (main).
7. Export fields (main).
8. Review pass + tests.

---

## 11. Review checklist (enforced before merge)

- [ ] No existing export/function/column/action/UI element deleted.
- [ ] `closet_item`, `outfit_recipe`, `try_on_job`, `generated_look`, `video_job`, `agent_memory`, `user_note`, `background_asset` untouched except ADD columns.
- [ ] Existing actions (`assign`, `generate`, `wholeFit`, …) still work unchanged.
- [ ] Whole-image generation path still works when no garment crop is chosen.
- [ ] `autoTagItem` still present and used.
- [ ] `tsc --noEmit` clean; `next build` green; app boots; a real image decomposes.

---

## 12. Non-goals (kept out to stay simple)

- Local ML/Python/GPU segmentation (documented as a future offline upgrade; not built now).
- Separate `garment_component` table (JSON column is enough for v1).
- Per-garment masks (we crop by bbox; refine later only if needed).
