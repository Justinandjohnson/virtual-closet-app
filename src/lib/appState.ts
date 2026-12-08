// Builds a COMPLETE, live snapshot of the app for the agent: the person photo,
// profile, fit builder, every closet item, every fit, every video, the
// background library, recipes, and the current on-screen selection. This is the
// agent's eyes — both the text agent (per turn) and the voice agent (at connect
// and on demand via get_app_state) read the same snapshot.
import { getDb } from './db';
import { currentOwner } from './owner';
import { fileUrl } from './storage';
import { ffmpegAvailable, FFMPEG_MISSING_MESSAGE } from './image-downscale';

export interface UiState {
  slots?: Record<string, number>;
  lookId?: number | null;
  videoId?: number | null;
  /** The closet item the user last clicked on (what they are pointing at). */
  focusedItemId?: number | null;
  /** Which body slot's item picker is currently open, if any. */
  pickerSlot?: string | null;
  aesthetic?: string;
  background?: string;
  zoom?: number;
  stage?: 'reference' | 'fit' | 'video';
}

export interface AppState {
  reference: { id: number; imageUrl: string } | null;
  profile: { heightCm: number | null; weightKg: number | null; build: string; fitPrefs: string } | null;
  items: Array<{ id: number; category: string; colors: string; material: string; description: string; outfitSummary: string; garments: Array<{ id: string; label: string; category: string; colors: string; material: string; description: string }>; imageUrl: string }>;
  looks: Array<{ id: number; jobId: number; name: string; aesthetic: string; favorite: boolean; createdAt: string; imageUrl: string; itemIds: number[] }>;
  videos: Array<{ id: number; lookId: number; status: string; model: string; error: string | null; outputUrl: string | null; ageSec: number }>;
  jobs: Array<{ id: number; status: string; error: string | null; model: string; costUsd: number | null; recipeId: number; recipeName: string; lookId: number | null; ageSec: number }>;
  pendingFits: Array<{ id: number; name: string; status: string; provider: string; model: string; ageSec: number }>;
  pendingVideos: Array<{ id: number; lookId: number; status: string }>;
  backgrounds: Array<{ id: number; label: string; source: string; imageUrl: string }>;
  recipes: Array<{ id: number; name: string; aesthetic: string; background: string; itemIds: number[] }>;
  notes: Array<{ id: number; content: string; createdAt: string }>;
  ui: UiState;
}

function parseSlots(raw: unknown): number[] {
  try {
    const obj = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!obj || typeof obj !== 'object') return [];
    return Object.values(obj as Record<string, unknown>).filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  } catch {
    return [];
  }
}

// A generated look stores its full recipe snapshot; pull the nested slot map.
function snapshotSlotIds(raw: string): number[] {
  try {
    const obj = JSON.parse(raw) as { slots?: unknown };
    return parseSlots(obj?.slots ?? {});
  } catch {
    return [];
  }
}

// A closet item's `garments` column is a JSON array of per-garment breakdowns
// (from decompose.ts). Tolerate anything malformed by returning [].
function parseGarments(raw: string): Array<{ id: string; label: string; category: string; colors: string; material: string; description: string }> {
  try {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((g) => g && typeof g === 'object' && typeof g.id === 'string')
      .map((g) => ({
        id: String(g.id),
        label: String(g.label || ''),
        category: String(g.category || ''),
        colors: String(g.colors || ''),
        material: String(g.material || ''),
        description: String(g.description || ''),
      }));
  } catch {
    return [];
  }
}

export function buildAppState(ui: UiState = {}, opts: { compact?: boolean } = {}): { state: AppState; text: string } {
  const db = getDb();
  const owner = currentOwner();

  const profileRow = db.prepare('SELECT height_cm, weight_kg, build, fit_prefs FROM user_profile WHERE owner_id = ? ORDER BY id LIMIT 1').get(owner) as
    | { height_cm: number | null; weight_kg: number | null; build: string; fit_prefs: string }
    | undefined;
  const refRow = db.prepare('SELECT id, path FROM reference_image WHERE active = 1 AND owner_id = ? ORDER BY id DESC LIMIT 1').get(owner) as { id: number; path: string } | undefined;

  const itemRows = db
    .prepare("SELECT id, image_path, category, colors, material, description, COALESCE(outfit_summary,'') AS outfit_summary, COALESCE(garments,'[]') AS garments FROM closet_item WHERE archived = 0 AND owner_id = ? ORDER BY id")
    .all(owner) as Array<{ id: number; image_path: string; category: string; colors: string; material: string; description: string; outfit_summary: string; garments: string }>;
  const lookRows = db
    .prepare(
      `SELECT g.id, g.image_path, g.favorite, g.created_at, g.recipe_snapshot, g.job_id, r.name, r.aesthetic
       FROM generated_look g
       JOIN try_on_job j ON j.id = g.job_id AND j.owner_id = ?
       JOIN outfit_recipe r ON r.id = j.recipe_id AND r.owner_id = ?
       WHERE g.owner_id = ?
       ORDER BY g.id DESC`
    )
    .all(owner, owner, owner) as Array<{ id: number; image_path: string; favorite: number; created_at: string; recipe_snapshot: string; job_id: number; name: string; aesthetic: string }>;
  const videoRows = db
    .prepare(
      `SELECT id, look_id, status, model, error, output_path,
              CAST((julianday('now') - julianday(updated_at)) * 86400 AS INTEGER) AS age_sec
       FROM video_job WHERE owner_id = ? ORDER BY id DESC`
    )
    .all(owner) as Array<{ id: number; look_id: number; status: string; model: string; error: string | null; output_path: string | null; age_sec: number }>;
  const jobRows = db
    .prepare(
      `SELECT j.id, j.status, j.error, j.model, j.cost_usd, j.recipe_id, r.name AS recipe_name,
              g.id AS look_id,
              CAST((julianday('now') - julianday(j.updated_at)) * 86400 AS INTEGER) AS age_sec
       FROM try_on_job j
       JOIN outfit_recipe r ON r.id = j.recipe_id AND r.owner_id = ?
       LEFT JOIN generated_look g ON g.job_id = j.id AND g.owner_id = ?
       WHERE j.owner_id = ?
       ORDER BY j.id DESC LIMIT 10`
    )
    .all(owner, owner, owner) as Array<{ id: number; status: string; error: string | null; model: string; cost_usd: number | null; recipe_id: number; recipe_name: string; look_id: number | null; age_sec: number }>;
  const bgRows = db
    .prepare('SELECT id, image_path, source, label FROM background_asset WHERE archived = 0 AND owner_id = ? ORDER BY id DESC')
    .all(owner) as Array<{ id: number; image_path: string; source: string; label: string }>;
  const recipeRows = db
    .prepare('SELECT id, name, aesthetic, background, slots FROM outfit_recipe WHERE owner_id = ? ORDER BY id DESC LIMIT 40')
    .all(owner) as Array<{ id: number; name: string; aesthetic: string; background: string; slots: string }>;
  const noteRows = db.prepare('SELECT id, content, created_at FROM user_note WHERE owner_id = ? ORDER BY id ASC LIMIT 50').all(owner) as Array<{ id: number; content: string; created_at: string }>;
  const pendingFitRows = db
    .prepare(
      `SELECT j.id, j.status, j.provider, j.model, r.name,
              CAST((julianday('now') - julianday(j.updated_at)) * 86400 AS INTEGER) AS age_sec
       FROM try_on_job j JOIN outfit_recipe r ON r.id = j.recipe_id AND r.owner_id = ?
       WHERE j.status IN ('queued','running') AND j.owner_id = ? ORDER BY j.id DESC LIMIT 5`
    )
    .all(owner, owner) as Array<{ id: number; status: string; provider: string; model: string; name: string; age_sec: number }>;
  const pendingVideoRows = db
    .prepare(`SELECT id, look_id, status FROM video_job WHERE status IN ('queued','running') AND owner_id = ? ORDER BY id DESC LIMIT 5`)
    .all(owner) as Array<{ id: number; look_id: number; status: string }>;

  const state: AppState = {
    reference: refRow ? { id: refRow.id, imageUrl: fileUrl('uploads', refRow.path) } : null,
    profile: profileRow
      ? { heightCm: profileRow.height_cm, weightKg: profileRow.weight_kg, build: profileRow.build, fitPrefs: profileRow.fit_prefs }
      : null,
    items: itemRows.map((r) => ({
      id: r.id,
      category: r.category,
      colors: r.colors,
      material: r.material,
      description: r.description,
      outfitSummary: r.outfit_summary,
      garments: parseGarments(r.garments),
      imageUrl: fileUrl('uploads', r.image_path),
    })),
    looks: lookRows.map((r) => ({
      id: r.id,
      jobId: r.job_id,
      name: r.name,
      aesthetic: r.aesthetic,
      favorite: !!r.favorite,
      createdAt: r.created_at,
      imageUrl: fileUrl('outputs', r.image_path),
      itemIds: snapshotSlotIds(r.recipe_snapshot),
    })),
    videos: videoRows.map((r) => ({
      id: r.id,
      lookId: r.look_id,
      status: r.status,
      model: r.model,
      error: r.error,
      outputUrl: r.output_path ? fileUrl('outputs', r.output_path) : null,
      ageSec: r.age_sec,
    })),
    jobs: jobRows.map((r) => ({
      id: r.id,
      status: r.status,
      error: r.error,
      model: r.model,
      costUsd: r.cost_usd,
      recipeId: r.recipe_id,
      recipeName: r.recipe_name,
      lookId: r.look_id,
      ageSec: r.age_sec,
    })),
    backgrounds: bgRows.map((r) => ({ id: r.id, label: r.label, source: r.source, imageUrl: fileUrl('uploads', r.image_path) })),
    recipes: recipeRows.map((r) => ({ id: r.id, name: r.name, aesthetic: r.aesthetic, background: r.background, itemIds: parseSlots(r.slots) })),
    notes: noteRows.map((r) => ({ id: r.id, content: r.content, createdAt: r.created_at })),
    pendingFits: pendingFitRows.map((r) => ({ id: r.id, name: r.name, status: r.status, provider: r.provider, model: r.model, ageSec: r.age_sec })),
    pendingVideos: pendingVideoRows.map((r) => ({ id: r.id, lookId: r.look_id, status: r.status })),
    ui,
  };

  return { state, text: renderAppState(state, opts) };
}

function itemLabel(state: AppState, id: number): string {
  const it = state.items.find((i) => i.id === id);
  if (!it) return `#${id} (removed)`;
  const bits = [it.category, it.colors, it.material, it.description.slice(0, 60)].filter(Boolean);
  return `#${id} ${bits.join(' ')}`.trim();
}

// Compact label for the (long) fit list — id + category only, keeps prompts small.
function shortLabel(state: AppState, id: number): string {
  const it = state.items.find((i) => i.id === id);
  return it ? `#${id} ${it.category}` : `#${id} (removed)`;
}

function cap<T>(arr: T[], n: number): { rows: T[]; more: number } {
  return { rows: arr.slice(0, n), more: Math.max(0, arr.length - n) };
}

export function renderAppState(state: AppState, opts: { compact?: boolean } = {}): string {
  const prof = state.profile;
  const bodyBits = prof
    ? [prof.heightCm ? `${prof.heightCm}cm` : '', prof.weightKg ? `${prof.weightKg}kg` : '', prof.build, prof.fitPrefs ? `fit:${prof.fitPrefs}` : '']
        .filter(Boolean)
        .join(', ')
    : '';

  const slotLines = state.ui.slots
    ? Object.entries(state.ui.slots)
        .map(([s, id]) => `${s}: ${itemLabel(state, id)}`)
        .join('; ') || '(empty)'
    : '(unknown)';

  const stage =
    state.ui.stage === 'video'
      ? `video #${state.ui.videoId ?? '?'}`
      : state.ui.stage === 'fit'
        ? `fit #${state.ui.lookId ?? '?'}`
        : state.ui.stage === 'reference'
          ? 'the person photo'
          : state.ui.lookId
            ? `fit #${state.ui.lookId}`
            : state.ui.videoId
              ? `video #${state.ui.videoId}`
              : 'the person photo';

  const items = cap(state.items, opts.compact ? 25 : 40);
  const itemLines = items.rows
    .map((it) => {
      const head = `#${it.id} ${[it.category, it.colors, it.material].filter(Boolean).join(' ')}${it.description ? ' — ' + it.description.slice(0, 70) : ''}`;
      // Voice (compact) gets no per-item pieces or summaries — it looks those up
      // with the search_closet / get_item / list_garments tools. This keeps the
      // voice instructions small so the agent stays sharp.
      if (opts.compact) return head;
      const summary = it.outfitSummary ? ` | whole look: ${it.outfitSummary.slice(0, 120)}` : '';
      const pieces = it.garments.length ? ` | pieces: ${it.garments.map((g) => `${g.id} ${g.category}`).join(', ')}` : '';
      return head + summary + pieces;
    })
    .join('\n');
  const looks = cap(state.looks, opts.compact ? 8 : 20);
  const lookLines = looks.rows
    .map((l) => `#${l.id} "${l.name}"${l.aesthetic ? ` [${l.aesthetic}]` : ''}${l.favorite ? ' ★' : ''} (from job #${l.jobId}) — items: ${l.itemIds.map((id) => shortLabel(state, id)).join(', ') || 'n/a'}`)
    .join('\n');
  const videos = cap(state.videos, 15);
  const videoLines = videos.rows.map((v) => `#${v.id} for fit #${v.lookId} — ${v.status}${v.model ? ` (${v.model})` : ''}${v.error ? ` — ${v.error.slice(0, 80)}` : ''}`).join('\n');
  const bgs = cap(state.backgrounds, 15);
  const bgLines = bgs.rows.map((b) => `#${b.id} "${b.label || b.source}" (${b.source})`).join('\n');
  const recipes = cap(state.recipes, opts.compact ? 0 : 10);
  const recipeLines = recipes.rows.map((r) => `#${r.id} "${r.name}"${r.aesthetic ? ` [${r.aesthetic}]` : ''}${r.background ? ` bg:${r.background.slice(0, 40)}` : ''}`).join('\n');
  const notesLines = state.notes.map((n) => `#${n.id} ${n.content}`).join('\n');
  const pendingLines = [
    ...state.pendingFits.map((f) => `fit job #${f.id} "${f.name}" — ${f.status} (${f.ageSec}s, ${f.provider} ${f.model})`),
    ...state.pendingVideos.map((v) => `video #${v.id} for fit #${v.lookId} — ${v.status}`),
  ].join('\n');
  const newestFit = state.looks[0];
  const jobLines = state.jobs
    .map(
      (j) =>
        `job #${j.id} — ${j.status} — recipe "${j.recipeName}" — ${j.lookId ? `produced fit #${j.lookId}` : 'no fit produced'}` +
        `${j.error ? ` — ERROR: ${j.error.slice(0, 160)}` : ''} (${j.ageSec}s ago${j.model ? `, ${j.model}` : ''}${j.costUsd != null ? `, $${j.costUsd}` : ''})`
    )
    .join('\n');
  const failedJobs = state.jobs.filter((j) => j.status === 'failed');
  const failedVideos = state.videos.filter((v) => v.status === 'failed');
  const failureLines = [
    ...failedJobs.map((j) => `fit job #${j.id} ("${j.recipeName}") FAILED: ${j.error || 'unknown error'}`),
    ...failedVideos.map((v) => `video #${v.id} (fit #${v.lookId}) FAILED: ${v.error || 'unknown error'}`),
  ].join('\n');
  const more = (n: number) => (n > 0 ? `\n… and ${n} more` : '');

  return [
    'CURRENT APP STATE (live — this is exactly what the user sees and owns):',
    `- Main stage is showing: ${stage}.`,
    `- Person photo: ${state.reference ? `set (reference #${state.reference.id})` : 'NOT SET'}.`,
    `- Image pipeline: ${ffmpegAvailable() ? 'ffmpeg available (reference images are downscaled before generation).' : `${FFMPEG_MISSING_MESSAGE} — tell the user if generations are slow or fail.`}`,
    `- Body profile: ${bodyBits || 'not set'}.`,
    `- Fit builder (unsaved, on screen): ${slotLines}.`,
    `- The user last clicked on: ${state.ui.focusedItemId ? itemLabel(state, state.ui.focusedItemId) : '(nothing in particular)'}.`,
    `- Item picker open for slot: ${state.ui.pickerSlot || 'none'}.`,
    `- Aesthetic for next generation: ${state.ui.aesthetic ? `"${state.ui.aesthetic}"` : '(none)'}.`,
    `- Background for next generation: ${state.ui.background ? state.ui.background : '(white/default)'}${state.ui.zoom && state.ui.zoom !== 1 ? ` | zoom ${state.ui.zoom.toFixed(2)}x` : ''}.`,
    `- Notes you have saved about the user (durable — use saveNote/deleteNote to change):\n${notesLines || '(none)'}`,
    `- Being generated RIGHT NOW (mention this if the user asks what is happening):\n${pendingLines || 'nothing in progress'}${state.pendingFits.length + state.pendingVideos.length > 1 ? '\n(Generations run ONE AT A TIME — the "queued" ones are waiting their turn; do not say several are running at once.)' : ''}`,
    `- Newest fit: ${newestFit ? `fit #${newestFit.id} "${newestFit.name}" (from job #${newestFit.jobId}, created ${newestFit.createdAt})` : 'none yet'}.`,
    `- Recent generation jobs (newest first — use this to know which image is genuinely NEW vs an OLD one, and to trace a fit back to the job that made it):\n${jobLines || '(none)'}`,
    `- FAILURES (if any, tell the user plainly, explain the reason from the error text, and offer to retry with retryFit/retryVideo):\n${failureLines || 'none'}`,
    `- Closet (${state.items.length} items):\n${itemLines || '(none)'}${more(items.more)}`,
    `- Fits (${state.looks.length}):\n${lookLines || '(none)'}${more(looks.more)}`,
    `- Videos (${state.videos.length}):\n${videoLines || '(none)'}${more(videos.more)}`,
    `- Background library (${state.backgrounds.length}):\n${bgLines || '(none)'}${more(bgs.more)}`,
    `- Saved recipes (${state.recipes.length}):\n${recipeLines || '(none)'}${more(recipes.more)}`,
  ].join('\n');
}
