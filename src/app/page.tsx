'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { RealtimeSession } from '@/lib/realtimeClient';
import {
  actionOutcome,
  snapshotFitRequest,
  summarizeOutcomes,
  validateActionShape,
  type ActionOutcome,
  type FitRequestSnapshot,
} from '@/lib/agentExecution';

interface Item {
  id: number;
  category: string;
  colors: string;
  material: string;
  imageUrl: string;
  outfit_summary?: string;
  garments?: string;
  decompose_status?: string;
  tag_status?: string;
  tag_error?: string | null;
}

interface GarmentPiece {
  id: string;
  label: string;
  category: string;
  colors: string;
  material: string;
  description: string;
  cropPath: string;
  confidence: number;
}

function parseGarmentPieces(raw: string | undefined): GarmentPiece[] {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? (arr as GarmentPiece[]).filter((g) => g && g.id && g.cropPath) : [];
  } catch {
    return [];
  }
}

interface Look {
  id: number;
  imageUrl: string;
  altText: string;
  rating: number | null;
  favorite: number;
  job: { id: number; status: string; provider: string; model: string; error: string | null };
  // `slots` is optional: when the looks API returns the recipe's slot map the
  // "used:" chip can describe an old fit exactly; otherwise the client keeps
  // its own look → slots map for fits it submitted in this session.
  recipe: { id: number; name: string; aesthetic: string; slots?: unknown };
}

interface Video {
  id: number;
  lookId: number;
  status: string;
  error: string | null;
  driftScore: number | null;
  outputUrl: string | null;
  lookImageUrl: string | null;
  recipeName: string | null;
  provider: string;
  model: string;
}

interface Outfit {
  id: number;
  name: string;
  slots: Record<string, number>;
  background?: string;
}

const SLOTS = [
  { key: 'shirt', label: 'Top' },
  { key: 'outerwear', label: 'Coat' },
  { key: 'pants', label: 'Bottom' },
  { key: 'shoes', label: 'Shoes' },
  { key: 'hat', label: 'Hat' },
  { key: 'watch', label: 'Watch' },
  { key: 'accessory', label: 'Extra' },
  { key: 'other', label: 'Other' },
] as const;

// Every key that may legitimately appear in `slots`. Kept in one place and
// rendered in full by the fit bar, so a slot can never be assigned by the agent
// or a drop and then be invisible/unclearable.
const SLOT_KEY_SET = new Set<string>([...SLOTS.map((s) => s.key), 'wholefit']);

// THE guard against stale/invisible garments. Keeps only real slots with numeric
// ids, and makes whole-fit exclusive with body slots: if you've put items in
// body boxes, a lingering `wholefit` is dropped (and it is dropped the moment
// you assign a body item). Used by every slot setter AND by submit, so what is
// generated is exactly what the UI shows.
function normalizeSlots(slots: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(slots)) {
    if (SLOT_KEY_SET.has(k) && typeof v === 'number' && Number.isFinite(v)) out[k] = v;
  }
  if (Object.keys(out).some((k) => k !== 'wholefit')) delete out.wholefit;
  return out;
}

// Read the server's own explanation before falling back to the status code.
// Every route answers a failure with `{ error }` (a few with `{ message }`),
// and that string is the only thing that tells a user what is actually
// misconfigured — a missing key, a locked DB, a rejected model name.
async function errorText(res: Response): Promise<string> {
  const fallback = `Request failed (${res.status})`;
  let raw = '';
  try {
    raw = await res.text();
  } catch {
    return fallback;
  }
  if (!raw.trim()) return fallback;
  try {
    const body = JSON.parse(raw) as { error?: unknown; message?: unknown };
    const message = typeof body.error === 'string' ? body.error : typeof body.message === 'string' ? body.message : '';
    return message || fallback;
  } catch {
    return raw.trim().slice(0, 300);
  }
}

// A missing key is a setup problem, not a failed request: say what to add.
function setupHint(message: string): string {
  const key = message.match(/\b([A-Z][A-Z0-9_]*_API_KEY)\b/);
  if (key && /not (set|configured)|missing/i.test(message)) {
    return `Add ${key[1]} to .env.local, then restart the app.`;
  }
  return message;
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  if (!res.ok) throw new Error(setupHint(await errorText(res)));
  return res.json() as Promise<T>;
}

// A slot may only point at a real closet item. Pruning on every fresh item list
// keeps a deleted item from being sent to the image model as an empty garment.
function pruneSlotIds(slots: Record<string, number>, ids: Set<number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(slots)) if (ids.has(v)) out[k] = v;
  return out;
}

function pruneGarmentRefs(refs: Record<string, string>, slots: Record<string, number>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(refs)) if (slots[k] != null) out[k] = v;
  return out;
}

// One snapshot shape for the agent: /api/state renders it as text and the voice
// broker receives it when a session starts, so the spoken agent and the typed
// agent begin from exactly what is on screen.
function buildUiSnapshot(ui: {
  slots: Record<string, number>;
  selectedLookId: number | null;
  selectedVideoId: number | null;
  focusedItemId: number | null;
  pickerSlot: string | null;
  aesthetic: string;
  fitBackground: string;
  zoom: number;
}) {
  const stage: 'video' | 'fit' | 'reference' = ui.selectedVideoId ? 'video' : ui.selectedLookId ? 'fit' : 'reference';
  return {
    slots: ui.slots,
    lookId: ui.selectedLookId,
    videoId: ui.selectedVideoId,
    focusedItemId: ui.focusedItemId,
    pickerSlot: ui.pickerSlot,
    aesthetic: ui.aesthetic,
    background: ui.fitBackground,
    zoom: ui.zoom,
    stage,
  };
}

const afterBrowserPaint = () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));

// Collect what a drop carries:
// - real files (Explorer/Finder/desktop) -> files
// - images dragged from another browser tab -> URLs (text/uri-list / text/plain)
// URL fetches are done server-side (see /api/import-url) because the browser
// blocks cross-origin fetches with CORS.
function parseDrop(dt: DataTransfer | null): { files: File[]; urls: string[] } {
  const files: File[] = [];
  const urls: string[] = [];
  if (!dt) return { files, urls };

  for (const file of Array.from(dt.files ?? [])) {
    if (file.size > 0) files.push(file);
  }
  for (const item of Array.from(dt.items ?? [])) {
    if (item.kind === 'file') {
      const f = item.getAsFile();
      if (f && f.size > 0 && !files.some((x) => x.name === f.name && x.size === f.size)) files.push(f);
    }
  }

  if (files.length === 0) {
    const text = new Set<string>();
    for (const type of ['text/uri-list', 'text/plain']) {
      try {
        const v = dt.getData(type);
        if (v) text.add(v.trim());
      } catch {
        // ignore
      }
    }
    for (const raw of text) {
      for (const url of raw.match(/https?:\/\/[^\s]+/g) ?? []) {
        if (!urls.includes(url)) urls.push(url);
      }
    }
  }
  return { files, urls };
}

export default function Page() {
  const [reference, setReference] = useState<string | null>(null);
  const [items, setItems] = useState<Item[]>([]);
  const [looks, setLooks] = useState<Look[]>([]);
  const [videos, setVideos] = useState<Video[]>([]);
  const [vidPending, setVidPending] = useState<Record<number, string>>({});
  const [jobs, setJobs] = useState<Array<{ id: number; status: string }>>([]);
  const [profile, setProfile] = useState<{ heightCm: number | null; weightKg: number | null; build: string; fitPrefs: string } | null>(null);

  const [status, setStatus] = useState('Drop your photo and clothes anywhere');
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [submittingFit, setSubmittingFit] = useState(false);
  // Non-blocking banner: one failed endpoint must not blank the whole board.
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [notesList, setNotesList] = useState<Array<{ id: number; content: string }>>([]);
  const [exportBusy, setExportBusy] = useState(false);
  const [exportPath, setExportPath] = useState('');
  // Which fit boxes each look on screen was actually generated from (look id →
  // slots), so the "used:" chip can describe the displayed look, not the last
  // submit. Seeded from `recipe.slots` too when the looks API provides it.
  const [slotsByLook, setSlotsByLook] = useState<Record<number, Record<string, number>>>({});
  const [slots, setSlots] = useState<Record<string, number>>({});
  const [garmentRefs, setGarmentRefs] = useState<Record<string, string>>({});
  const [aesthetic, setAestheticState] = useState('');
  const [fitBackground, setFitBackground] = useState('');
  const [zoom, setZoom] = useState(1);
  const [pickerSlot, setPickerSlot] = useState<string | null>(null);
  const [focusedItemId, setFocusedItemId] = useState<number | null>(null);
  const [selectedLookId, setSelectedLookId] = useState<number | null>(null);
  const [selectedVideoId, setSelectedVideoId] = useState<number | null>(null);

  const hydratedRef = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const refInputRef = useRef<HTMLInputElement>(null);
  // Synchronous in-flight guard for paid renders: React state is too late to
  // stop a double click that lands inside the first POST's round trip.
  const submitGuardRef = useRef(false);
  const videoStartRef = useRef(false);
  // Latest fit boxes, kept in sync synchronously by agent actions so a rapid
  // run of voice tool calls (clear_fit → assign → generate) always uses fresh
  // slots even when React hasn't re-rendered between them.
  const slotsRef = useRef<Record<string, number>>({});
  const garmentRefsRef = useRef<Record<string, string>>({});

  const anyTagPending = items.length > 0 && items.some((it) => it.tag_status === 'pending' || it.tag_status === 'running');
  const tagsDone = items.length > 0 && !anyTagPending;

  const refresh = useCallback(async () => {
    // allSettled, not all: one broken endpoint must never discard the six that
    // loaded, and the failure has to reach the user instead of being swallowed.
    const results = await Promise.allSettled([
      fetchJson<{ profile: { heightCm: number | null; weightKg: number | null; build: string; fitPrefs: string } | null; referenceImage: { imageUrl: string } | null }>('/api/profile'),
      fetchJson<Item[]>('/api/items'),
      fetchJson<Look[]>('/api/looks'),
      fetchJson<Video[]>('/api/videos'),
      fetchJson<Outfit[]>('/api/outfits'),
      fetchJson<Array<{ id: number; imageUrl: string; source: string; label: string }>>('/api/backgrounds'),
      fetchJson<Array<{ id: number; status: string }>>('/api/jobs'),
    ]);
    const [p, i, l, v, o, b, j] = results;
    const failures: string[] = [];
    for (const r of results) {
      if (r.status === 'rejected') failures.push(r.reason instanceof Error ? r.reason.message : String(r.reason));
    }
    if (p.status === 'fulfilled') {
      setReference(p.value.referenceImage?.imageUrl ?? null);
      setProfile(p.value.profile);
    }
    if (i.status === 'fulfilled') {
      const nextItems = i.value;
      const ids = new Set(nextItems.map((it) => it.id));
      setItems(nextItems);
      // A deleted item must never survive as a dangling id in a fit box. Keep
      // the previous object when nothing was pruned so the 4 s poll does not
      // churn state (and re-render the whole board) every tick.
      setSlots((cur) => {
        const next = pruneSlotIds(cur, ids);
        return Object.keys(next).length === Object.keys(cur).length ? cur : next;
      });
      setGarmentRefs((cur) => {
        const next = pruneGarmentRefs(cur, pruneSlotIds(slotsRef.current, ids));
        return Object.keys(next).length === Object.keys(cur).length ? cur : next;
      });
      setFocusedItemId((cur) => (cur != null && !ids.has(cur) ? null : cur));
    }
    if (l.status === 'fulfilled') {
      setLooks(l.value);
      latestLookIdRef.current = l.value[0]?.id ?? null;
    }
    if (v.status === 'fulfilled') setVideos(v.value);
    if (o.status === 'fulfilled') {
      // Start each session with EMPTY fit boxes, so a generation can only ever
      // use garments you deliberately add now (no silent prefill from the last
      // recipe, which looked like "items I didn't select").
      if (!hydratedRef.current) {
        hydratedRef.current = true;
        setFitBackground((cur) => cur || o.value[0]?.background || '');
      }
    }
    if (b.status === 'fulfilled') setBgAssets(b.value);
    if (j.status === 'fulfilled') setJobs(j.value);
    setRefreshError(failures.length ? setupHint(failures[0]) : null);
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Live board: poll so any render that finishes in the background — whether the
  // agent or you started it — appears on the stage and in the gallery with no
  // manual refresh.
  useEffect(() => {
    const id = setInterval(() => void refresh(), 4000);
    return () => clearInterval(id);
  }, [refresh]);

  useEffect(() => {
    if (!anyTagPending) return;
    const id = setInterval(async () => {
      try {
        const i = await fetchJson<Item[]>('/api/items');
        setItems(i);
        if (!i.some((it) => it.tag_status === 'pending' || it.tag_status === 'running')) clearInterval(id);
      } catch {
        // transient
      }
    }, 3000);
    return () => clearInterval(id);
  }, [anyTagPending]);

  // Deleting an item must also empty every fit box it was sitting in: a dead id
  // in a slot still reaches the image model as an empty garment. `slotsRef` is
  // updated synchronously so an agent action right after the delete is clean.
  const removeItem = async (id: number) => {
    try {
      await fetchJson(`/api/items/${id}`, { method: 'DELETE' });
      setItems((cur) => cur.filter((it) => it.id !== id));
      const nextSlots: Record<string, number> = {};
      for (const [k, v] of Object.entries(slotsRef.current)) if (v !== id) nextSlots[k] = v;
      slotsRef.current = nextSlots;
      setSlots(nextSlots);
      const nextRefs: Record<string, string> = {};
      for (const [k, v] of Object.entries(garmentRefsRef.current)) if (nextSlots[k] != null) nextRefs[k] = v;
      garmentRefsRef.current = nextRefs;
      setGarmentRefs(nextRefs);
      setFocusedItemId((cur) => (cur === id ? null : cur));
      setStatus('Item removed from your closet.');
    } catch (e) {
      setStatus(e instanceof Error ? `Could not delete that item: ${e.message}` : 'Could not delete that item.');
    }
  };

  // The stage always defaults to YOUR photo. A generated fit is only shown when
  // you explicitly select it, so a bad generation can never silently replace you.
  const selectedLook = looks.find((l) => l.id === selectedLookId) ?? null;
  const selectedVideo = videos.find((v) => v.id === selectedVideoId) ?? null;
  // How many renders are in flight right now (started by the agent or by hand).
  const fitRunning = jobs.filter((j) => j.status === 'running' || j.status === 'queued').length;
  const vidRunning = videos.filter((v) => v.status === 'running' || v.status === 'queued').length;
  const rendering = fitRunning + vidRunning;
  // Exactly what "Generate fit" would send right now — used to gate the paid
  // buttons and to describe the look on screen.
  const fittedSlots = normalizeSlots(slots);
  const fittedSlotCount = Object.keys(fittedSlots).length;
  // The fit boxes the DISPLAYED look was generated from: the looks API may
  // return the recipe's slots; otherwise use what this session submitted for it.
  const displayedSlots: Record<string, number> | null = (() => {
    if (!selectedLook) return null;
    const raw = selectedLook.recipe.slots;
    let fromRecipe: Record<string, number> | null = null;
    if (raw && typeof raw === 'object') fromRecipe = raw as Record<string, number>;
    else if (typeof raw === 'string') {
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') fromRecipe = parsed as Record<string, number>;
      } catch {
        fromRecipe = null;
      }
    }
    return fromRecipe ?? slotsByLook[selectedLook.id] ?? null;
  })();

  const uploadReference = async (file: File, replace = false) => {
    const fd = new FormData();
    fd.append('file', file);
    if (replace) fd.append('replace', '1');
    await fetchJson('/api/profile/reference', { method: 'POST', body: fd });
  };

  const replaceReference = async (file: File) => {
    setBusy(true);
    setStatus('Replacing your reference photo…');
    try {
      await uploadReference(file, true);
      await refresh();
      setStatus('Reference photo replaced.');
    } catch (e) {
      setStatus(e instanceof Error ? e.message : 'Replace failed');
    } finally {
      setBusy(false);
    }
  };

  const uploadItems = async (files: File[]) => {
    await Promise.all(
      files.map((file) => {
        const fd = new FormData();
        fd.append('file', file);
        return fetchJson('/api/items', { method: 'POST', body: fd });
      }),
    );
  };

  const pollLook = useCallback(
    (jobId: number, usedSlots?: Record<string, number>) => {
      setBusy(true);
      setStatus('Generating your look…');
      let tries = 0;
      const tick = async () => {
        tries++;
        try {
          const job = await fetchJson<{ status: string; error: string | null; look?: { id: number } }>(`/api/jobs/${jobId}`);
          if (job.status === 'succeeded') {
            setStatus('Done. New fit ready.');
            // Remember which boxes produced THIS look, for the "used:" chip.
            if (job.look?.id && usedSlots) {
              const lookId = job.look.id;
              const copy = { ...usedSlots };
              setSlotsByLook((cur) => ({ ...cur, [lookId]: copy }));
            }
            await refresh();
            // Surface the new fit on the stage so "Generate Fit" visibly works.
            setSelectedLookId((cur) => job.look?.id ?? cur ?? latestLookIdRef.current);
            setBusy(false);
          } else if (job.status === 'failed') {
            setStatus(`Generation failed: ${job.error || 'unknown error'}`);
            notifyVoiceRef.current?.(`The fit generation failed: ${job.error || 'unknown error'}. I can retry it for you.`);
            await refresh();
            setBusy(false);
          } else if (tries > 36) {
            // ~90s without a terminal state: stop polling so the button unlocks.
            setStatus('Generation is taking longer than usual — check back shortly.');
            setBusy(false);
          } else {
            setTimeout(tick, 2500);
          }
        } catch {
          if (tries > 36) {
            setStatus('Generation check failed. Retry generate.');
            setBusy(false);
          } else {
            setTimeout(tick, 2500);
          }
        }
      };
      setTimeout(tick, 2500);
    },
    [refresh],
  );

  // Lets the generation path tell the live voice agent that a fit has started
  // (a ref because submitFit is defined before notifyVoice).
  const notifyVoiceRef = useRef<((text: string, imageUrl?: string | null) => void) | null>(null);

  const submitFit = useCallback(
    async (
      slotMap: Record<string, number>,
      name: string,
      aestheticOverride?: string,
      backgroundOverride?: string,
      garmentRefsOverride?: Record<string, string>,
      operationId = crypto.randomUUID(),
    ): Promise<{ jobId: number; status: string; deduplicated: boolean }> => {
      // Send EXACTLY the visible fit: drop stale/invisible keys and make
      // whole-fit exclusive with body slots. What is generated can only ever be
      // what the fit bar shows.
      const clean = normalizeSlots(slotMap);
      const ids = Object.values(clean).filter((v) => typeof v === 'number');
      if (!ids.length) {
        setStatus('Pick at least one item for your fit.');
        throw new Error('Pick at least one item for your fit.');
      }
      // One paid render at a time. Without this, a double click mints two
      // operationIds (server dedupe cannot help) and pays for two images.
      if (submitGuardRef.current) {
        setStatus('A fit is already starting — give it a second.');
        throw new Error('A fit is already starting — give it a second.');
      }
      submitGuardRef.current = true;
      setSubmittingFit(true);
      try {
        // Only keep garment references for slots that survived normalization.
        const cleanRefs: Record<string, string> = {};
        const refs = garmentRefsOverride ?? garmentRefsRef.current;
        for (const k of Object.keys(clean)) if (refs[k]) cleanRefs[k] = refs[k];
        setSlots(clean);
        setGarmentRefs(cleanRefs);
        setStatus('Saving outfit…');
        const outfit = await fetchJson<{ id: number }>('/api/outfits', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name, aesthetic: (aestheticOverride ?? aesthetic).trim() || 'casual', slots: clean, background: backgroundOverride ?? fitBackground, garmentRefs: cleanRefs, operationId: `${operationId}:recipe` }),
        });
        const look = await fetchJson<{ jobId: number; status: string; deduplicated?: boolean }>('/api/looks', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ recipeId: outfit.id, provider: 'openrouter', operationId }),
        });
        notifyVoiceRef.current?.('A new try-on fit is being generated right now — it will appear shortly, on the main stage.');
        pollLook(look.jobId, clean);
        return { jobId: look.jobId, status: look.status, deduplicated: look.deduplicated === true };
      } catch (e) {
        setStatus(e instanceof Error ? e.message : 'Generation failed');
        throw e;
      } finally {
        submitGuardRef.current = false;
        setSubmittingFit(false);
      }
    },
    [pollLook, aesthetic, fitBackground],
  );

  const importUrls = async (urls: string[]) => {
    setBusy(true);
    setStatus(`Importing ${urls.length} image${urls.length === 1 ? '' : 's'}…`);
    try {
      const firstIsRef = !reference;
      for (let i = 0; i < urls.length; i++) {
        await fetchJson('/api/import-url', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: urls[i], kind: firstIsRef && i === 0 ? 'reference' : 'item' }),
        });
      }
      await refresh();
    } catch (e) {
      setStatus(e instanceof Error ? `Import failed: ${e.message}` : 'Import failed');
    } finally {
      setBusy(false);
    }
  };

  const onDropFiles = async (dt: DataTransfer | null) => {
    const { files, urls } = parseDrop(dt);
    if (!files.length && !urls.length) {
      setStatus('That drop didn’t contain images. Drag photos from your computer.');
      return;
    }
    if (files.length) await onFiles(files);
    if (urls.length) await importUrls(urls);
  };

  const onFiles = async (files: File[]) => {
    if (!files.length) return;
    setBusy(true);
    let uploadedItems = 0;
    try {
      if (!reference) {
        const [first, ...rest] = files;
        setStatus('Setting your photo…');
        await uploadReference(first);
        setStatus('Photo set. Now drop your clothes — anything, they’ll be tagged automatically.');
        if (rest.length) {
          setStatus('Uploading clothes…');
          await uploadItems(rest);
          uploadedItems = rest.length;
        }
      } else {
        setStatus(`Uploading ${files.length} item${files.length === 1 ? '' : 's'}…`);
        await uploadItems(files);
        uploadedItems = files.length;
      }
      await refresh();
      // Nothing is generated automatically: say what the next step is.
      if (uploadedItems) setStatus('Items added — tagging runs automatically. Pick pieces below, then press Generate fit.');
    } catch (e) {
      setStatus(e instanceof Error ? `Upload failed: ${e.message}` : 'Upload failed');
    } finally {
      setBusy(false);
    }
  };

  const startVideoFor = useCallback(async (lookId: number, operationId = crypto.randomUUID()): Promise<{ jobId: number; status: string; deduplicated: boolean }> => {
    try {
      setStatus('Making a short video…');
      const res = await fetchJson<{ jobId: number; status: string; deduplicated?: boolean }>('/api/videos', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ lookId, motionPrompt: 'slow turn, walking forward, neutral studio lighting', provider: 'openrouter', operationId }),
      });
      setVidPending((p) => ({ ...p, [res.jobId]: 'generating…' }));
      // Bounded like pollLook: without a cap a dead job retried every 4 s for the
      // life of the tab, kept the global progress bar up, and pinned a "…" tile.
      let tries = 0;
      const MAX_TRIES = 60; // ~4 minutes
      const clearPending = () =>
        setVidPending((p) => {
          const n = { ...p };
          delete n[res.jobId];
          return n;
        });
      const tick = async () => {
        tries++;
        try {
          const v = await fetchJson<Video>(`/api/videos/${res.jobId}`);
          if (v.status === 'succeeded' || v.status === 'failed') {
            clearPending();
            setStatus(v.status === 'succeeded' ? 'Video ready.' : `Video failed: ${v.error || ''}`);
            if (v.status === 'failed') notifyVoiceRef.current?.(`The video generation failed: ${v.error || 'unknown error'}. I can retry it for you.`);
            if (v.status === 'succeeded') setSelectedVideoId(res.jobId);
            await refresh();
            return;
          }
          if (tries >= MAX_TRIES) {
            clearPending();
            setStatus('The video is taking longer than usual — check back shortly.');
            await refresh();
            return;
          }
          setTimeout(tick, 4000);
        } catch (e) {
          if (tries >= MAX_TRIES) {
            clearPending();
            setStatus(e instanceof Error ? `Could not check the video: ${e.message}` : 'Could not check the video.');
            return;
          }
          setTimeout(tick, 4000);
        }
      };
      setTimeout(tick, 4000);
      return { jobId: res.jobId, status: res.status, deduplicated: res.deduplicated === true };
    } catch (e) {
      setStatus(e instanceof Error ? e.message : 'Video failed');
      throw e;
    }
  }, [refresh]);

  const makeVideo = async () => {
    if (!selectedLook || videoStartRef.current || vidRunning > 0) return;
    videoStartRef.current = true;
    try {
      await startVideoFor(selectedLook.id);
    } catch {
      // status is shown by startVideoFor
    } finally {
      videoStartRef.current = false;
    }
  };

  const favorite = async () => {
    if (!selectedLook) return;
    try {
      await fetchJson(`/api/looks/${selectedLook.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ favorite: selectedLook.favorite ? 0 : 1 }),
      });
      await refresh();
    } catch {
      // status is unchanged when favoriting fails
    }
  };

  const deleteFit = async (lookId: number) => {
    try {
      await fetchJson(`/api/looks/${lookId}`, { method: 'DELETE' });
      setSelectedLookId((cur) => (cur === lookId ? null : cur));
      await refresh();
    } catch {
      throw new Error('Could not delete that fit.');
    }
  };

  const deleteVideo = async (videoId: number) => {
    try {
      await fetchJson(`/api/videos/${videoId}`, { method: 'DELETE' });
      setSelectedVideoId((cur) => (cur === videoId ? null : cur));
      await refresh();
    } catch {
      throw new Error('Could not delete that video.');
    }
  };

  type AgentAction = { type: string; [key: string]: unknown };
  const runAgentActions = useCallback(
    async (actions: AgentAction[], initial?: { slots?: Record<string, number>; aesthetic?: string; background?: string; selectedLookId?: number | null }): Promise<{ text: string; slots: Record<string, number>; aesthetic: string; background: string; selectedLookId: number | null; outcomes: ActionOutcome[] }> => {
      const notes: string[] = [];
      const outcomes: ActionOutcome[] = [];
      const pendingLooks: FitRequestSnapshot[] = [];
      const num = (v: unknown): number => (typeof v === 'number' ? v : Number(v));
      const str = (v: unknown): string => (typeof v === 'string' ? v : String(v ?? ''));
      // Track slot mutations locally so assign + generate in the same batch uses
      // the updated fit (setSlots is async; the closure `slots` would be stale).
      // Seed from the ref so back-to-back voice tool calls stay fresh too.
      const slotState: Record<string, number> = { ...(initial?.slots ?? slotsRef.current) };
      const garmentRefState: Record<string, string> = { ...garmentRefsRef.current };
      let aestheticState = initial?.aesthetic ?? aesthetic;
      let backgroundState = initial?.background ?? fitBackground;
      let selectedLookState = initial?.selectedLookId === undefined ? selectedLookId : initial.selectedLookId;

      for (let actionIndex = 0; actionIndex < actions.length; actionIndex++) {
        const a = actions[actionIndex];
        const operationId = str(a.operationId) || crypto.randomUUID();
        const actionId = str(a.actionId) || `${operationId}:${actionIndex}`;
        const noteStart = notes.length;
        try {
        const semantic = await fetch('/api/agent/validate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(a) });
        if (!semantic.ok) {
          const rejection = (await semantic.json().catch(() => ({}))) as { errorCode?: string; summary?: string };
          outcomes.push(actionOutcome(a, operationId, actionId, 'rejected', rejection.summary || 'Action validation failed.', { errorCode: rejection.errorCode || 'invalid_reference' }));
          continue;
        }
        switch (a.type) {
          case 'assign': {
            const slot = str(a.slot);
            const itemId = num(a.itemId);
            if (slot && itemId) {
              // ONE PHOTO = ONE SLOT. A single closet photo must never fill several
              // slots: that sends the same picture three times and the model can only
              // guess which part belongs to which body part. Assigning an item here
              // releases it from any other slot.
              const freed: string[] = [];
              for (const k of Object.keys(slotState)) {
                if (k !== slot && slotState[k] === itemId) { delete slotState[k]; freed.push(k); }
              }
              if (freed.length) {
                setSlots((cur) => { const n = { ...cur }; for (const k of freed) delete n[k]; return normalizeSlots(n); });
                setGarmentRefs((cur) => { const n = { ...cur }; for (const k of freed) delete n[k]; return n; });
                for (const k of freed) delete garmentRefState[k];
                notes.push(`freed ${freed.join(', ')} (same photo)`);
              }
              Object.assign(slotState, normalizeSlots({ ...slotState, [slot]: itemId }));
              setSlots((cur) => normalizeSlots({ ...cur, [slot]: itemId }));
              setGarmentRefs((cur) => {
                const n = { ...cur };
                delete n[slot];
                return n;
              });
              delete garmentRefState[slot];
              notes.push(`${slot} set`);
            }
            break;
          }
          case 'assignGarment': {
            const slot = str(a.slot);
            const itemId = num(a.itemId);
            const garmentId = str(a.garmentId);
            if (slot && itemId && garmentId) {
              // The slot must get the body part it names. A full-outfit photo split
              // three ways sent the shirt as the trousers and the belt went missing;
              // only the photo whose tagged category matches the slot may fill it.
              Object.assign(slotState, normalizeSlots({ ...slotState, [slot]: itemId }));
              setSlots((cur) => normalizeSlots({ ...cur, [slot]: itemId }));
              setGarmentRefs((cur) => ({ ...cur, [slot]: garmentId }));
              garmentRefState[slot] = garmentId;
              notes.push(`${slot} set to garment ${garmentId} of item #${itemId}`);
            }
            break;
          }
          case 'retagItem': {
            const itemId = num(a.itemId);
            if (itemId) {
              await fetchJson(`/api/items/${itemId}/decompose`, { method: 'POST' });
              notes.push('re-checking that item\'s tags now');
            }
            break;
          }
          case 'clearSlot': {
            const slot = str(a.slot);
            delete slotState[slot];
            setSlots((cur) => {
              const n = { ...cur };
              delete n[slot];
              return n;
            });
            setGarmentRefs((cur) => {
              const n = { ...cur };
              delete n[slot];
              return n;
            });
            delete garmentRefState[slot];
            notes.push(`${slot} cleared`);
            break;
          }
          case 'clearFit': {
            for (const k of Object.keys(slotState)) delete slotState[k];
            setSlots({});
            setGarmentRefs({});
            for (const k of Object.keys(garmentRefState)) delete garmentRefState[k];
            notes.push('fit cleared');
            break;
          }
          case 'wholeFit': {
            const itemId = num(a.itemId);
            if (itemId) {
              // Whole-fit is exclusive: clear any body slots.
              for (const k of Object.keys(slotState)) delete slotState[k];
              const whole = { wholefit: itemId } as Record<string, number>;
              slotState['wholefit'] = itemId;
              setSlots(whole);
              setGarmentRefs({});
              for (const k of Object.keys(garmentRefState)) delete garmentRefState[k];
              pendingLooks.push(snapshotFitRequest({ slots: whole, garmentRefs: garmentRefState, aesthetic: aestheticState, background: backgroundState }, operationId, actionId, 'Whole fit', 'wholeFit'));
              notes.push('whole fit queued — it is rendering in the background; keep going');
            }
            break;
          }
          case 'setAesthetic': {
            const value = str(a.value);
            setAestheticState(value);
            aestheticState = value;
            notes.push('aesthetic set');
            break;
          }
          case 'generate':
            pendingLooks.push(snapshotFitRequest({ slots: slotState, garmentRefs: garmentRefState, aesthetic: aestheticState, background: backgroundState }, operationId, actionId, 'Agent fit'));
            notes.push('queued a fit — it is rendering in the background now; do not wait, you can set up the next look');
            break;
          case 'selectFit':
            setSelectedVideoId(null);
            setSelectedLookId(num(a.lookId));
            selectedLookState = num(a.lookId);
            notes.push('showing that fit');
            break;
          case 'selectVideo':
            setSelectedVideoId(num(a.videoId));
            notes.push('showing that video');
            break;
          case 'showReference':
            setSelectedLookId(null);
            setSelectedVideoId(null);
            selectedLookState = null;
            notes.push('back to your photo');
            break;
          case 'setZoom': {
            const mode = str(a.mode);
            setZoom((z) => (mode === 'in' ? Math.min(3, z + 0.25) : mode === 'out' ? Math.max(1, z - 0.25) : 1));
            notes.push(`zoom ${mode}`);
            break;
          }
          case 'favorite':
            await fetchJson(`/api/looks/${num(a.lookId)}`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ favorite: a.value !== false }),
            });
            notes.push('favorite updated');
            break;
          case 'deleteItem':
            await fetchJson(`/api/items/${num(a.itemId)}`, { method: 'DELETE' });
            notes.push('item removed from your closet');
            break;
          case 'deleteFit':
            await deleteFit(num(a.lookId));
            notes.push('fit removed');
            break;
          case 'deleteVideo':
            await deleteVideo(num(a.videoId));
            notes.push('video removed');
            break;
          case 'deleteBackground':
            await fetchJson(`/api/backgrounds/${num(a.id)}`, { method: 'DELETE' });
            notes.push('background removed');
            break;
          case 'importUrl':
            await fetchJson('/api/import-url', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ url: str(a.url), kind: a.kind === 'reference' ? 'reference' : 'item', replace: a.replace === true }),
            });
            notes.push(a.kind === 'reference' ? 'person photo updated' : 'imported that image');
            break;
          case 'importPinterest': {
            const res = await fetchJson<{ imported: number }>('/api/pinterest/import', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ query: str(a.query), limit: 12 }),
            });
            notes.push(`imported ${res.imported} items from Pinterest`);
            break;
          }
          case 'searchBackground': {
            const res = await fetchJson<{ urls: string[] }>(`/api/pinterest/background?q=${encodeURIComponent(str(a.query))}&limit=10`);
            setBgResults(res.urls);
            setBgOpen(true);
            notes.push(`found ${res.urls.length} background options`);
            break;
          }
          case 'setBackground': {
            const value = str(a.value).trim();
            if (value === 'white' || value === 'original') {
              const normalized = value === 'original' ? '' : 'white';
              setFitBackground(normalized);
              backgroundState = normalized;
              notes.push(`background set to ${value}`);
              break;
            }
            if (/^https?:\/\//i.test(value) || value.startsWith('/api/files/')) {
              setFitBackground(value);
              backgroundState = value;
              notes.push('background set');
              break;
            }
            throw new Error('A scene description is not a background selection. Search or generate it explicitly first.');
          }
          case 'generateBackground': {
            const res = await fetchJson<{ imageUrl: string; backgroundUrl: string }>('/api/background-generate', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ scene: str(a.scene) }),
            });
            setFitBackground(res.backgroundUrl);
            backgroundState = res.backgroundUrl;
            setBgResults([res.backgroundUrl]);
            notes.push('background generated and placed you in it');
            break;
          }
          case 'makeVideo': {
            const lookId = num(a.lookId) || selectedLookState || undefined;
            if (lookId) {
              await startVideoFor(lookId, operationId);
              notes.push('video generating');
            } else {
              throw new Error('No fit is selected to animate.');
            }
            break;
          }
          case 'setProfile': {
            const body: Record<string, unknown> = {};
            if (a.heightCm !== undefined) body.heightCm = num(a.heightCm);
            if (a.weightKg !== undefined) body.weightKg = num(a.weightKg);
            if (a.build !== undefined) body.build = str(a.build);
            if (a.fitPrefs !== undefined) body.fitPrefs = str(a.fitPrefs);
            if (Object.keys(body).length) {
              await fetchJson('/api/profile', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
              notes.push('profile updated');
            }
            break;
          }
          case 'saveNote': {
            const content = str(a.content);
            if (content.trim()) {
              await fetchJson('/api/notes', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content }) });
              notes.push('saved a note about you');
            }
            break;
          }
          case 'deleteNote':
            await fetchJson(`/api/notes?id=${num(a.noteId)}`, { method: 'DELETE' });
            notes.push('note deleted');
            break;
          case 'retryFit': {
            const jobId = num(a.jobId);
            await fetchJson(`/api/jobs/${jobId}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ operationId }) });
            notifyVoiceRef.current?.('Retrying the failed fit — a new generation is running now.');
            notes.push('retrying the failed fit');
            break;
          }
          case 'retryVideo': {
            const videoId = num(a.videoId);
            const vid = videos.find((x) => x.id === videoId);
            const lookId = vid?.lookId ?? selectedLookId ?? undefined;
            if (lookId) {
              await startVideoFor(lookId, operationId);
              notes.push('retrying the video');
            } else {
              throw new Error('Could not find that video to retry.');
            }
            break;
          }
          default:
            break;
        }
        if (a.type !== 'generate' && a.type !== 'wholeFit') {
          outcomes.push(actionOutcome(a, operationId, actionId, 'completed', notes.slice(noteStart).join('; ') || 'Completed.'));
        }
        } catch (error) {
          const summary = error instanceof Error ? error.message : String(error);
          notes.push(`${a.type} failed: ${summary}`);
          outcomes.push(actionOutcome(a, operationId, actionId, 'failed', summary, { errorCode: 'execution_failed', retryable: false }));
        }
      }

      if (pendingLooks.length) {
        // The agent may emit several `generate`s in one turn — render one fit per
        // generate (the queue runs them one at a time).
        for (const look of pendingLooks) {
          const action: AgentAction = { type: look.actionType };
          const started = performance.now();
          try {
            const accepted = await submitFit(look.slots, look.name, look.aesthetic, look.background, look.garmentRefs, look.operationId);
            outcomes.push(actionOutcome(action, look.operationId, look.actionId, accepted.status === 'succeeded' ? 'completed' : 'accepted', accepted.deduplicated ? `Existing job #${accepted.jobId} reconciled.` : `Job #${accepted.jobId} accepted.`, { jobId: accepted.jobId, durationMs: performance.now() - started }));
          } catch (error) {
            const summary = error instanceof Error ? error.message : String(error);
            outcomes.push(actionOutcome(action, look.operationId, look.actionId, 'uncertain', `Job acceptance could not be confirmed: ${summary}`, { errorCode: 'acceptance_unknown', retryable: false, durationMs: performance.now() - started }));
          }
        }
      } else if (actions.length) {
        await refresh();
      }
      slotsRef.current = { ...slotState };
      garmentRefsRef.current = { ...garmentRefState };
      return { text: summarizeOutcomes(outcomes), slots: slotState, aesthetic: aestheticState, background: backgroundState, selectedLookId: selectedLookState, outcomes };
    },
    [submitFit, selectedLookId, deleteFit, deleteVideo, startVideoFor, videos, aesthetic, fitBackground]
  );

  const [agentReply, setAgentReply] = useState('');
  const [showLogs, setShowLogs] = useState(false);
  const [logs, setLogs] = useState<Array<Record<string, unknown>>>([]);
  const logsRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!showLogs) return;
    let cancelled = false;
    const poll = async () => {
      try {
        const r = await fetchJson<{ logs: Array<Record<string, unknown>> }>('/api/logs?limit=80');
        if (!cancelled) setLogs(r.logs);
      } catch {
        // transient
      }
    };
    void poll();
    const id = setInterval(poll, 2500);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [showLogs]);

  useEffect(() => {
    if (showLogs && logsRef.current) logsRef.current.scrollTop = logsRef.current.scrollHeight;
  }, [logs, showLogs]);

  // Load the agent's saved notes whenever the settings panel is opened.
  useEffect(() => {
    if (!showSettings) return;
    void (async () => {
      try {
        const r = await fetchJson<{ notes: Array<{ id: number; content: string }> }>('/api/notes');
        setNotesList(r.notes);
      } catch {
        /* ignore */
      }
    })();
  }, [showSettings]);

  const doExport = async () => {
    setExportBusy(true);
    setExportPath('');
    setStatus('Exporting all images, videos and tags…');
    try {
      const r = await fetchJson<{ dir: string; files: number; counts: { fits: number; videos: number; items: number; reference: number } }>(
        '/api/export',
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ open: true }) }
      );
      setExportPath(r.dir);
      setStatus(`Exported ${r.files} files — ${r.counts.fits} fits, ${r.counts.videos} videos, ${r.counts.items} garments. Folder: ${r.dir}`);
    } catch (e) {
      setStatus(e instanceof Error ? `Export failed: ${e.message}` : 'Export failed');
    } finally {
      setExportBusy(false);
    }
  };
  const [agentBusy, setAgentBusy] = useState(false);
  const [listening, setListening] = useState(false);
  const [voiceStarting, setVoiceStarting] = useState(false);
  const [voicePlaybackBlocked, setVoicePlaybackBlocked] = useState(false);
  const realtimeRef = useRef<RealtimeSession | null>(null);
  const micStartingRef = useRef(false);
  const injectedRef = useRef(false);
  const latestLookIdRef = useRef<number | null>(null);
  const [realtimeTranscript, setRealtimeTranscript] = useState('');
  const [hoverPreview, setHoverPreview] = useState<{ url: string; x: number; y: number } | null>(null);
  const [pinterestQuery, setPinterestQuery] = useState('');
  const [pinterestBusy, setPinterestBusy] = useState(false);
  const [bgOpen, setBgOpen] = useState(false);
  const [bgQuery, setBgQuery] = useState('');
  const [bgResults, setBgResults] = useState<string[]>([]);
  const [bgBusy, setBgBusy] = useState(false);
  const [bgAssets, setBgAssets] = useState<Array<{ id: number; imageUrl: string; source: string; label: string }>>([]);

  const searchBackgrounds = async () => {
    const q = bgQuery.trim();
    if (!q) return;
    setBgBusy(true);
    setStatus(`Finding backgrounds for “${q}”…`);
    try {
      const res = await fetchJson<{ urls: string[] }>(`/api/pinterest/background?q=${encodeURIComponent(q)}&limit=10`);
      setBgResults(res.urls);
      setStatus(res.urls.length ? 'Pick a background below.' : 'No backgrounds found.');
    } catch (e) {
      setStatus(e instanceof Error ? `Background search failed: ${e.message}` : 'Background search failed');
    } finally {
      setBgBusy(false);
    }
  };

  const generateBackground = async () => {
    const q = bgQuery.trim();
    if (!q) return;
    setBgBusy(true);
    setStatus(`Creating a “${q}” background and placing you in it…`);
    try {
      const res = await fetchJson<{ ok: boolean; imageUrl: string; backgroundUrl: string }>('/api/background-generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scene: q }),
      });
      setFitBackground(res.backgroundUrl);
      // Store the empty SCENE, not `imageUrl` (the person composited into it):
      // reusing the composite as a background would render the person onto a
      // picture of themselves on the next fit.
      setBgResults([res.backgroundUrl]);
      setStatus('Background generated — Generate fit to see it on you.');
      await refresh();
    } catch (e) {
      setStatus(e instanceof Error ? `Background generation failed: ${e.message}` : 'Background generation failed');
    } finally {
      setBgBusy(false);
    }
  };

  const uploadBg = async (file: File) => {
    const fd = new FormData();
    fd.append('file', file);
    fd.append('source', 'upload');
    fd.append('label', 'Uploaded background');
    setBgBusy(true);
    setStatus('Adding background…');
    try {
      const row = await fetchJson<{ id: number; imageUrl: string }>('/api/backgrounds', { method: 'POST', body: fd });
      setFitBackground(row.imageUrl);
      await refresh();
      setStatus('Background added and selected for this fit.');
    } catch (e) {
      setStatus(e instanceof Error ? `Background add failed: ${e.message}` : 'Background add failed');
    } finally {
      setBgBusy(false);
    }
  };

  const deleteBg = async (id: number) => {
    try {
      await fetchJson(`/api/backgrounds/${id}`, { method: 'DELETE' });
      await refresh();
    } catch {
      // ignore
    }
  };

  const searchPinterest = async () => {
    const q = pinterestQuery.trim();
    if (!q) return;
    setPinterestBusy(true);
    setStatus(`Searching Pinterest for “${q}”…`);
    try {
      const res = await fetchJson<{ found: number; imported: number; items: Array<{ id: number }> }>('/api/pinterest/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: q, limit: 12 }),
      });
      setStatus(res.imported > 0 ? `Imported ${res.imported} items from Pinterest (${res.found} found).` : 'No new images from Pinterest.');
      setPinterestQuery('');
      await refresh();
    } catch (e) {
      setStatus(e instanceof Error ? `Pinterest failed: ${e.message}` : 'Pinterest failed');
    } finally {
      setPinterestBusy(false);
    }
  };
  const onHover = useCallback((e: React.MouseEvent, url: string) => {
    setHoverPreview({ url, x: e.clientX, y: e.clientY });
  }, []);
  const onHoverMove = useCallback((e: React.MouseEvent, url: string) => {
    setHoverPreview({ url, x: e.clientX, y: e.clientY });
  }, []);
  const onHoverLeave = useCallback(() => setHoverPreview(null), []);

  const askAgent = useCallback(
    async (transcript: string) => {
      if (!transcript.trim() || agentBusy) return;
      const turnStarted = performance.now();
      setAgentBusy(true);
      setAgentReply('Working on it.');
      await afterBrowserPaint();
      const firstFeedbackMs = performance.now() - turnStarted;
      try {
        // Drive the whole task: if the agent says it has more steps ("more":
        // true), call it again with the result of this step until it is done.
        // This is what lets a request like "make three fits" actually finish
        // instead of stopping after the first action.
        const MAX_STEPS = 8;
        let step = 0;
        let curTranscript = transcript.trim();
        let internal = false;
        let curSlots: Record<string, number> = slots;
        let curAesthetic = aesthetic;
        let curBackground = fitBackground;
        let curSelectedLookId = selectedLookId;
        const operationId = crypto.randomUUID();
        const allOutcomes: ActionOutcome[] = [];
        let finalReply = '';
        let unfinished = false;
        let planningMs = 0;
        let executionMs = 0;
        let costUsd = 0;
        while (step < MAX_STEPS) {
          const planningStarted = performance.now();
          const res = await fetchJson<{ reply: string; actions: AgentAction[]; more?: boolean; costUsd?: number | null; rejections?: Array<{ type: string; errorCode: string; summary: string }> }>('/api/agent', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              transcript: curTranscript,
              internal,
              slots: curSlots,
              lookId: curSelectedLookId ?? undefined,
              videoId: selectedVideoId ?? undefined,
              focusedItemId: focusedItemId ?? undefined,
              pickerSlot: pickerSlot ?? undefined,
              aesthetic: curAesthetic,
              background: curBackground,
              zoom,
              stage: selectedVideoId ? 'video' : selectedLookId ? 'fit' : 'reference',
            }),
          });
          planningMs += performance.now() - planningStarted;
          if (typeof res.costUsd === 'number' && Number.isFinite(res.costUsd)) costUsd += res.costUsd;
          finalReply = res.reply;
          const correlated = res.actions.map((action, index) => ({ ...action, operationId: `${operationId}:${step}:${index}`, actionId: `${step}:${index}` }));
          const executionStarted = performance.now();
          const outcome = await runAgentActions(correlated, { slots: curSlots, aesthetic: curAesthetic, background: curBackground, selectedLookId: curSelectedLookId });
          executionMs += performance.now() - executionStarted;
          allOutcomes.push(...outcome.outcomes);
          for (const [index, rejection] of (res.rejections ?? []).entries()) allOutcomes.push(actionOutcome({ type: rejection.type }, `${operationId}:${step}:rejected:${index}`, `${step}:rejected:${index}`, 'rejected', rejection.summary, { errorCode: rejection.errorCode }));
          curSlots = outcome.slots;
          curAesthetic = outcome.aesthetic;
          curBackground = outcome.background;
          curSelectedLookId = outcome.selectedLookId;
          if (!res.more || !res.actions.length) break;
          internal = true;
          curTranscript = `Continue the same task. Result of the previous step: ${outcome.text || 'done'}. Emit the next actions, or set "more": false if the whole task is finished.`;
          step++;
          if (step >= MAX_STEPS) unfinished = true;
        }
        const failed = allOutcomes.filter((item) => item.status === 'failed' || item.status === 'rejected' || item.status === 'uncertain');
        const verified = unfinished
          ? `I stopped after ${MAX_STEPS} steps before the task was fully finished. ${summarizeOutcomes(allOutcomes)}`
          : failed.length
            ? `I could not finish every step. ${summarizeOutcomes(allOutcomes)}`
            : allOutcomes.length
              ? `${finalReply} ${summarizeOutcomes(allOutcomes)}`
              : finalReply;
        setAgentReply(verified);
        await afterBrowserPaint();
        const statusCount = (status: ActionOutcome['status']) => allOutcomes.filter((item) => item.status === status).length;
        await fetchJson('/api/agent/complete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ conversation: 'default', reply: verified }) });
        await fetchJson('/api/agent/metrics', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ operationId, surface: 'text', planningMs, executionMs, totalMs: performance.now() - turnStarted, firstFeedbackMs, actionCount: allOutcomes.length, failureCount: failed.length, acceptedCount: statusCount('accepted'), completedCount: statusCount('completed'), pendingCount: statusCount('pending'), uncertainCount: statusCount('uncertain'), rejectedCount: statusCount('rejected'), costUsd }),
        });
      } catch (e) {
        setAgentReply(e instanceof Error ? `Agent error: ${e.message}` : 'Agent error');
      } finally {
        setAgentBusy(false);
      }
    },
    [runAgentActions, slots, selectedLookId, selectedVideoId, focusedItemId, pickerSlot, aesthetic, fitBackground, zoom, agentBusy]
  );

  const toDataUrl = async (url: string): Promise<string | null> => {
    try {
      const res = await fetch(url);
      if (!res.ok) return null;
      const blob = await res.blob();
      return await new Promise((resolve) => {
        const reader = new FileReader();
        reader.onloadend = () => resolve(typeof reader.result === 'string' ? reader.result : null);
        reader.readAsDataURL(blob);
      });
    } catch {
      return null;
    }
  };

  const toVoiceDataUrl = async (url: string): Promise<string | null> => {
    try {
      const res = await fetch(url);
      if (!res.ok) return null;
      const source = await res.blob();
      const bitmap = await createImageBitmap(source);
      const maxSide = 1024;
      const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
      const width = Math.max(1, Math.round(bitmap.width * scale));
      const height = Math.max(1, Math.round(bitmap.height * scale));
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      canvas.getContext('2d')?.drawImage(bitmap, 0, 0, width, height);
      bitmap.close();
      const optimized = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.78));
      if (!optimized) return null;
      return await new Promise((resolve) => {
        const reader = new FileReader();
        reader.onloadend = () => resolve(typeof reader.result === 'string' ? reader.result : null);
        reader.readAsDataURL(optimized);
      });
    } catch {
      return null;
    }
  };

  // Latest-value refs so the stable realtime callback always reads current state.
  const uiRef = useRef<{
    reference: string | null;
    selectedLook: Look | null;
    selectedVideo: Video | null;
    selectedLookId: number | null;
    selectedVideoId: number | null;
    focusedItemId: number | null;
    pickerSlot: string | null;
    slots: Record<string, number>;
    aesthetic: string;
    fitBackground: string;
    zoom: number;
  }>({ reference: null, selectedLook: null, selectedVideo: null, selectedLookId: null, selectedVideoId: null, focusedItemId: null, pickerSlot: null, slots: {}, aesthetic: '', fitBackground: '', zoom: 1 });
  useEffect(() => {
    uiRef.current = { reference, selectedLook, selectedVideo, selectedLookId, selectedVideoId, focusedItemId, pickerSlot, slots, aesthetic, fitBackground, zoom };
    slotsRef.current = slots;
    garmentRefsRef.current = garmentRefs;
  });
  const runActionsRef = useRef(runAgentActions);
  useEffect(() => {
    runActionsRef.current = runAgentActions;
  });

  // The single image currently on the main stage: a fit, a video's frame, or the
  // person's photo. This is what the user is looking at right now.
  const stageImageUrl = (): string | null => (selectedVideo ? selectedVideo.lookImageUrl : selectedLook ? selectedLook.imageUrl : reference);
  const lastInjectRef = useRef<string | null>(null);

  // The realtime agent speaks, SEES the screen, and runs the SAME actions as the
  // text agent. Tool names/args arrive snake_case from OpenAI; they map 1:1 onto
  // the camelCase actions in the shared spec, so no per-tool switch is needed.
  const handleRealtimeToolRaw = useCallback(
    async (name: string, args: Record<string, unknown>, callId = crypto.randomUUID()): Promise<string> => {
      const toCamel = (s: string) => s.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
      const ui = uiRef.current;
      const proposed: AgentAction = { type: toCamel(name) };
      for (const [key, value] of Object.entries(args)) proposed[toCamel(key)] = value;
      const validation = validateActionShape(proposed, true);
      if (!validation.ok || !validation.action) {
        return JSON.stringify(actionOutcome(proposed, callId, callId, 'rejected', validation.summary || 'Invalid tool call.', { errorCode: validation.errorCode, retryable: false }));
      }
      const voiceResult = (status: 'completed' | 'failed', summary: string, errorCode?: string) =>
        JSON.stringify(actionOutcome(validation.action!, callId, callId, status, summary, { errorCode, retryable: false }));

      if (name === 'get_app_state') {
        try {
          const res = await fetchJson<{ text: string }>('/api/state', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(buildUiSnapshot(ui)),
          });
          return voiceResult('completed', res.text);
        } catch (e) {
          return voiceResult('failed', `Could not read state: ${e instanceof Error ? e.message : String(e)}`, 'state_read_failed');
        }
      }

      if (name === 'look_at_screen') {
        const session = realtimeRef.current;
        if (!session) return voiceResult('failed', 'Voice session is not connected.', 'not_connected');
        const parts: Array<Record<string, unknown>> = [];
        let referenceData: string | null = null;
        if (ui.reference) {
          referenceData = await toVoiceDataUrl(ui.reference);
          if (referenceData) parts.push({ type: 'input_image', image_url: { url: referenceData } });
        }
        const stageImg = ui.selectedLook?.imageUrl ?? ui.selectedVideo?.lookImageUrl ?? null;
        if (stageImg) {
          const d = await toVoiceDataUrl(stageImg);
          if (d && d !== referenceData) parts.push({ type: 'input_image', image_url: { url: d } });
        }
        parts.push({ type: 'input_text', text: 'Here is the current screen: the person, then the fit/video being viewed. Look closely and respond about it.' });
        session.replaceContextMessage(parts);
        return voiceResult('completed', 'The current screen was provided for inspection.');
      }

      if (name === 'search_closet') {
        const q = String(args.query ?? '').trim();
        if (!q) return voiceResult('failed', 'Search query is empty.', 'missing_query');
        try {
          const res = await fetchJson<{ results: Array<{ id: number; name: string; category: string; color: string; summary: string }> }>(
            `/api/closet/search?q=${encodeURIComponent(q)}&limit=12`
          );
          if (!res.results.length) return voiceResult('completed', `No items matched "${q}".`);
          return voiceResult('completed', res.results.map((r) => `#${r.id} ${r.category} ${r.color} - ${r.summary || r.name}`).join('\n'));
        } catch (e) {
          return voiceResult('failed', `Search failed: ${e instanceof Error ? e.message : String(e)}`, 'search_failed');
        }
      }

      if (name === 'get_item' || name === 'list_garments') {
        const itemId = Number(args.item_id);
        if (!Number.isInteger(itemId)) return voiceResult('failed', 'Item id is invalid.', 'invalid_item_id');
        try {
          const res = await fetchJson<{ status: string; outfitSummary: string; garments: Array<{ id: string; label: string; category: string; colors: string; description: string }> }>(
            `/api/items/${itemId}/decompose`
          );
          if (name === 'list_garments') {
            if (!res.garments.length) return voiceResult('completed', `Item #${itemId} has no garment breakdown yet (status ${res.status}).`);
            return voiceResult('completed', res.garments.map((g) => `${g.id} ${g.category} ${g.colors} - ${g.label}: ${g.description}`).join('\n'));
          }
          return voiceResult('completed', `Item #${itemId} (${res.status}). Whole look: ${res.outfitSummary || 'n/a'}. Pieces: ${res.garments.map((g) => `${g.id} ${g.category}`).join(', ') || 'none'}.`);
        } catch (e) {
          return voiceResult('failed', `Lookup failed: ${e instanceof Error ? e.message : String(e)}`, 'lookup_failed');
        }
      }

      const action: AgentAction = { ...validation.action, operationId: callId, actionId: callId };
      const r = await runActionsRef.current([action]);
      return JSON.stringify(r.outcomes[0] ?? actionOutcome(action, callId, callId, 'failed', 'No execution result was returned.', { errorCode: 'missing_result' }));
    },
    [toVoiceDataUrl]
  );

  // Wrap the tool handler so every realtime tool call (and its outcome) is
  // recorded server-side — voice runs in the browser, so without this we can't
  // see what the voice agent actually called.
  const handleRealtimeTool = useCallback(
    async (name: string, args: Record<string, unknown>, callId: string): Promise<string> => {
      const started = performance.now();
      const result = await handleRealtimeToolRaw(name, args, callId);
      let status = 'failed';
      try { const parsed = JSON.parse(result) as { status?: string }; status = parsed.status || 'failed'; } catch { status = 'failed'; }
      const failed = status === 'failed' || status === 'rejected' || status === 'uncertain';
      void fetchJson('/api/agent/metrics', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ operationId: callId, surface: 'voice', executionMs: performance.now() - started, totalMs: performance.now() - started, actionCount: 1, failureCount: failed ? 1 : 0, acceptedCount: status === 'accepted' ? 1 : 0, completedCount: status === 'completed' ? 1 : 0, pendingCount: status === 'pending' ? 1 : 0, uncertainCount: status === 'uncertain' ? 1 : 0, rejectedCount: status === 'rejected' ? 1 : 0 }) }).catch(() => {});
      void fetchJson('/api/log', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name,
          args: JSON.stringify(args).slice(0, 200),
          result,
          ok: !/error|failed|unknown tool/i.test(result),
        }),
      }).catch(() => {});
      return result;
    },
    [handleRealtimeToolRaw]
  );

  const startMic = async () => {
    if (micStartingRef.current || realtimeRef.current?.isActive) return;
    micStartingRef.current = true;
    setVoiceStarting(true);
    setRealtimeTranscript('');
    setVoicePlaybackBlocked(false);
    const session = new RealtimeSession({
      onStatus: (status, detail) => {
        if (realtimeRef.current !== session) return;
        setListening(status === 'listening');
        setVoiceStarting(status === 'connecting');
        setAgentReply(status === 'listening' ? 'Connected — talk now' : detail ? `${status}: ${detail}` : status);
        if (status === 'listening' && !injectedRef.current && reference) {
          injectedRef.current = true;
          void (async () => {
            const parts: Array<Record<string, unknown>> = [];
            const refData = await toVoiceDataUrl(reference);
            if (refData) parts.push({ type: 'input_image', image_url: { url: refData } });
            const stage = stageImageUrl();
            if (stage && stage !== reference) {
              const stageData = await toVoiceDataUrl(stage);
              if (stageData && stageData !== refData) parts.push({ type: 'input_image', image_url: { url: stageData } });
            }
            lastInjectRef.current = stage ?? reference;
            parts.push({ type: 'input_text', text: 'Context for you (do not reply to this alone): this is what is on screen — first the person, then the image on the main stage (a fit, or a frame of a video). Use it when I speak to you.' });
            session.replaceContextMessage(parts);
          })();
        }
      },
      onTranscript: (delta) => {
        if (realtimeRef.current === session) setRealtimeTranscript((prev) => (prev + delta).slice(-600));
      },
      onToolCall: handleRealtimeTool,
      onPlaybackBlocked: (blocked) => {
        if (realtimeRef.current !== session) return;
        setVoicePlaybackBlocked(blocked);
        if (blocked) setAgentReply('Voice audio is blocked. Press enable live audio to hear the current stream.');
      },
      onDiagnostic: (event, value) => {
        if (realtimeRef.current !== session) return;
        void fetch('/api/log', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ event, value }),
        }).catch(() => {});
      },
    });
    realtimeRef.current = session;
    setAgentReply('Connecting…');
    // Hand the broker the same live snapshot the stage shows, as a JSON body,
    // BEFORE the SDP offer goes out: the session instructions are built from
    // this state, so the spoken agent starts from what is actually on screen.
    // A failure here is not fatal — the SDP handshake reports the real problem.
    try {
      await fetch('/api/voice/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ appState: buildUiSnapshot({ slots, selectedLookId, selectedVideoId, focusedItemId, pickerSlot, aesthetic, fitBackground, zoom }) }),
      });
    } catch {
      /* the SDP handshake surfaces voice failures */
    }
    try {
      await session.start();
      if (realtimeRef.current === session && !session.isActive) realtimeRef.current = null;
    } finally {
      if (realtimeRef.current === session || !realtimeRef.current) {
        micStartingRef.current = false;
        if (!session.isActive) setVoiceStarting(false);
      }
    }
  };

  const stopMic = () => {
    realtimeRef.current?.stop();
    realtimeRef.current = null;
    micStartingRef.current = false;
    injectedRef.current = false;
    setListening(false);
    setVoiceStarting(false);
    setRealtimeTranscript('');
    setVoicePlaybackBlocked(false);
  };

  const toggleMic = () => {
    if (voiceStarting || listening || realtimeRef.current?.isActive) {
      stopMic();
    } else {
      void startMic();
    }
  };

  useEffect(() => {
    const releaseVoice = () => {
      realtimeRef.current?.stop({ preserveStatus: true });
      realtimeRef.current = null;
      micStartingRef.current = false;
    };
    window.addEventListener('pagehide', releaseVoice);
    return () => {
      window.removeEventListener('pagehide', releaseVoice);
      releaseVoice();
    };
  }, []);

  // Silently feed an update (text and/or image) into the live voice session so
  // the agent knows what is happening without being spoken to.
  const notifyVoice = useCallback(
    (text: string, imageUrl?: string | null) => {
      const session = realtimeRef.current;
      if (!session?.isActive) return;
      void (async () => {
        const parts: Array<Record<string, unknown>> = [];
        let hasImage = false;
        if (imageUrl) {
          const d = await toVoiceDataUrl(imageUrl);
          if (d) {
            hasImage = true;
            parts.push({ type: 'input_image', image_url: { url: d } });
          }
        }
        parts.push({ type: 'input_text', text });
        if (hasImage) session.replaceContextMessage(parts);
        else session.send({ type: 'conversation.item.create', item: { type: 'message', role: 'user', content: parts } });
      })();
    },
    [toVoiceDataUrl]
  );

  // Keep the notify ref pointing at the live function for the generation path.
  useEffect(() => {
    notifyVoiceRef.current = notifyVoice;
  });

  // Tell the talking agent when a NEW FIT lands, and give it the image to see.
  const seenLookIdsRef = useRef<Set<number> | null>(null);
  useEffect(() => {
    if (!listening) {
      seenLookIdsRef.current = null;
      return;
    }
    const ids = new Set(looks.map((l) => l.id));
    if (seenLookIdsRef.current === null) {
      seenLookIdsRef.current = ids; // baseline when the session connects
      return;
    }
    const fresh = looks.filter((l) => !seenLookIdsRef.current!.has(l.id));
    seenLookIdsRef.current = ids;
    if (fresh.length) {
      const l = fresh[0];
      notifyVoice(`A new fit just finished generating: "${l.recipe.name}" (fit #${l.id}). Here it is — take a look.`, l.imageUrl);
    }
  }, [looks, listening, notifyVoice]);

  // Tell the talking agent when a VIDEO finishes.
  const seenVideoIdsRef = useRef<Set<number> | null>(null);
  useEffect(() => {
    if (!listening) {
      seenVideoIdsRef.current = null;
      return;
    }
    const ids = new Set(videos.map((v) => v.id));
    if (seenVideoIdsRef.current === null) {
      seenVideoIdsRef.current = ids;
      return;
    }
    const fresh = videos.filter((v) => !seenVideoIdsRef.current!.has(v.id) && v.status === 'succeeded');
    seenVideoIdsRef.current = ids;
    if (fresh.length) {
      notifyVoice(`A new video just finished generating (video #${fresh[0].id} for fit #${fresh[0].lookId}).`, fresh[0].lookImageUrl);
    }
  }, [videos, listening, notifyVoice]);

  // Keep the live voice agent's view in sync: when the user switches what they
  // are looking at (a different fit or video), silently feed the new image in.
  useEffect(() => {
    if (!listening) return;
    const session = realtimeRef.current;
    if (!session?.isActive) return;
    const url = stageImageUrl();
    if (!url || url === lastInjectRef.current) return;
    lastInjectRef.current = url;
    void (async () => {
      const d = await toVoiceDataUrl(url);
      if (!d) return;
      session.replaceContextMessage([
        { type: 'input_image', image_url: { url: d } },
        { type: 'input_text', text: 'The user just switched the view. This is the image now on the main stage.' },
      ]);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listening, selectedLookId, selectedVideoId, reference]);

  const [agentInput, setAgentInput] = useState('');
  const submitAgentText = () => {
    if (!agentInput.trim()) return;
    setAgentReply(`You: ${agentInput}`);
    void askAgent(agentInput);
    setAgentInput('');
  };

  return (
    <main
      className={`drop-app ${dragging ? 'drag-active' : ''}`}
      onDragEnter={(e) => {
        e.preventDefault();
        setDragging(true);
      }}
      onDragOver={(e) => {
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={(e) => {
        e.preventDefault();
        if (e.currentTarget === e.target) setDragging(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setDragging(false);
        void onDropFiles(e.dataTransfer);
      }}
    >
      <header className="drop-top">
        <span className="brand">Virtual Closet</span>
        {reference && (
          <button
            className="chip done chip-btn"
            title="This is your reference photo — click to replace it"
            onClick={(e) => {
              e.stopPropagation();
              refInputRef.current?.click();
            }}
          >
            <img className="chip-img" src={reference} alt="you" />
            your photo ✓
          </button>
        )}
        <span className="chip">{items.length} item{items.length === 1 ? '' : 's'}</span>
        {profile?.heightCm && <span className="chip">{profile.heightCm}cm</span>}
        <span className="step-chips">
          <span className={`chip step ${tagsDone ? 'done' : items.length ? 'active' : ''}`}>Tag</span>
          <span className={`chip step ${tagsDone && !looks.length ? 'active' : ''} ${looks.length ? 'done' : ''}`}>Dress</span>
          <span className={`chip step ${looks.length ? 'done' : ''}`}>Try-on</span>
        </span>
        <div className="pbar">
          <button className="link" onClick={(e) => { e.stopPropagation(); setShowSettings((s) => !s); }}>
            ⚙
          </button>
          <button className="link" onClick={(e) => { e.stopPropagation(); void refresh(); }}>
            ↻
          </button>
        </div>
      </header>

      {refreshError && (
        <div className="app-banner" role="status" aria-live="polite">
          <span>Some data could not load: {refreshError}</span>
          <button className="link" onClick={() => void refresh()}>
            retry
          </button>
        </div>
      )}

      {showSettings && (
        <>
          <AiSettingsPanel />
          <ProfileForm profile={profile} onSaved={(p) => { setProfile(p); setShowSettings(false); }} />
          <div className="notes-panel">
            <div className="notes-title">Notes about you · agent memory</div>
            {notesList.length === 0 ? (
              <div className="notes-empty">
                No notes yet. Tell the agent things like “I hate brown” or “I prefer slim fits” and it will remember.
              </div>
            ) : (
              <div className="notes-list">
                {notesList.map((n) => (
                  <div key={n.id} className="note-row">
                    <span>{n.content}</span>
                    <button
                      className="link"
                      title="Delete this note"
                      onClick={() =>
                        void (async () => {
                          try {
                            await fetchJson(`/api/notes?id=${n.id}`, { method: 'DELETE' });
                            const r = await fetchJson<{ notes: Array<{ id: number; content: string }> }>('/api/notes');
                            setNotesList(r.notes);
                          } catch {
                            /* ignore */
                          }
                        })()
                      }
                    >
                      ✕
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
          <div className="notes-panel">
            <div className="notes-title">Export everything</div>
            <div className="notes-empty">
              Save every fit, video, garment and tag into one folder you can open — or hand to any AI (it includes a manifest.json that tags each file).
            </div>
            <button className="pill" style={{ marginTop: 8 }} onClick={() => void doExport()} disabled={exportBusy}>
              {exportBusy ? 'Exporting…' : '⬇ Export all images + tags'}
            </button>
            {exportPath && <div className="notes-empty" style={{ marginTop: 8, wordBreak: 'break-all' }}>{exportPath}</div>}
          </div>
        </>
      )}

      <div className="drop-center">
        {(busy || rendering > 0 || Object.keys(vidPending).length > 0 || bgBusy) && (
          <div className="gen-progress" role="status" aria-live="polite">
            <div className="gen-progress-label">
              <span className="gen-progress-spinner" />
              {rendering > 0 ? `${status}${rendering > 1 ? ` · ${rendering} rendering` : ''}` : status}
            </div>
            <div className="gen-progress-track">
              <div className="gen-progress-bar" />
            </div>
          </div>
        )}
        {selectedVideo?.status === 'succeeded' && selectedVideo.outputUrl ? (
          <>
            {selectedVideo.outputUrl.endsWith('.svg') ? (
              <object className="result-vid" data={selectedVideo.outputUrl} type="image/svg+xml" aria-label={selectedVideo.recipeName || 'video preview'} style={{ transform: `scale(${zoom})`, transformOrigin: 'center', transition: 'transform 0.15s ease' }} />
            ) : (
              <video className="result-vid" controls autoPlay muted playsInline preload="metadata" src={selectedVideo.outputUrl} style={{ transform: `scale(${zoom})`, transformOrigin: 'center', transition: 'transform 0.15s ease' }} />
            )}
            <div className="result-bar">
              <button className="pill" onClick={(e) => { e.stopPropagation(); setSelectedVideoId(null); }}>
                ← your photo
              </button>
              <span className="chip">{selectedVideo.recipeName || 'video'} · video</span>
              <span className="chip">{selectedVideo.provider} {selectedVideo.model}</span>
            </div>
          </>
        ) : selectedLook ? (
          <>
            <img className="result-img" src={selectedLook.imageUrl} alt={selectedLook.altText || 'Your look'} style={{ transform: `scale(${zoom})`, transformOrigin: 'center', transition: 'transform 0.15s ease' }} />
            <div className="result-bar">
              <button className="pill" onClick={(e) => { e.stopPropagation(); setSelectedVideoId(null); setSelectedLookId(null); }}>
                ← your photo
              </button>
              <span className="chip">{selectedLook.recipe.name}</span>
              {displayedSlots && Object.keys(displayedSlots).length > 0 && (
                <span className="chip" title="The fit boxes this look was generated from">
                  used: {Object.entries(displayedSlots).map(([k, id]) => `${k} #${id}`).join(' · ')}
                </span>
              )}
              <span className="chip">
                {selectedLook.job.provider} {selectedLook.job.model}
                {selectedLook.job.status === 'failed' && ` · ${selectedLook.job.error}`}
              </span>
              <span className="actions">
                <button
                  className="pill"
                  onClick={(e) => {
                    e.stopPropagation();
                    // Regenerate from the fit boxes you actually have — never from
                    // random first-of-category closet items.
                    if (!fittedSlotCount) {
                      setStatus('Pick some pieces in the fit boxes first.');
                      return;
                    }
                    void submitFit(fittedSlots, 'New look').catch(() => {});
                  }}
                  disabled={busy || submittingFit || fitRunning > 0 || !fittedSlotCount}
                  title={fittedSlotCount ? 'Generate another fit from these fit boxes' : 'Pick some pieces first'}
                >
                  ↻ new look
                </button>
                <button
                  className="pill"
                  onClick={(e) => { e.stopPropagation(); void makeVideo(); }}
                  disabled={busy || vidRunning > 0}
                  title="Animate this fit into a short video"
                >
                  ▶ video
                </button>
                <button className="pill" onClick={(e) => { e.stopPropagation(); void favorite(); }}>
                  {selectedLook.favorite ? '★' : '☆'}
                </button>
              </span>
            </div>
          </>
        ) : (
          <div
            className={`hero ${dragging ? 'hover' : ''}`}
            onClick={() => {
              // Click-to-choose lives on the empty-state hero ONLY. Every other
              // control on the page stays a control.
              if (!reference) inputRef.current?.click();
            }}
          >
            {!reference ? (
              <>
                <div className="hero-big">{dragging ? 'Release to drop' : 'Drop your photo here first'}</div>
                <div className="hero-sub">
                  Start with a photo of yourself (a full-body shot works best). After that, drop clothes — the app tags, dresses, and tries everything on for you.
                </div>
                <div className="hero-hint">any image works · or click to choose</div>
              </>
            ) : (
              <>
                <img className="hero-photo" src={reference} alt="Your reference photo" style={{ transform: `scale(${zoom})`, transformOrigin: 'center', transition: 'transform 0.15s ease' }} />
                <div className="hero-big">This is you</div>
                <div className="hero-sub">
                  {items.length === 0
                    ? 'Add your first piece with “＋ Add clothes” below (or drop a garment photo anywhere on this page). Then press Generate fit to see yourself in it.'
                    : 'Pick pieces below and hit Generate fit to see yourself in them. Click any past fit to view it — your photo always stays here.'}
                </div>
                <div className="bg-row">
                  <button
                    className="pill primary"
                    onClick={(e) => { e.stopPropagation(); inputRef.current?.click(); }}
                    title="Add a garment photo to your closet"
                  >
                    ＋ Add clothes
                  </button>
                  <button className="pill" onClick={(e) => { e.stopPropagation(); refInputRef.current?.click(); }}>
                    Use a better photo
                  </button>
                </div>
                <div className="bg-row">
                  <button className="pill" onClick={(e) => { e.stopPropagation(); setZoom((z) => Math.max(0.5, z - 0.15)); }} title="Zoom out">
                    −
                  </button>
                  <button className="pill" onClick={(e) => { e.stopPropagation(); setZoom((z) => Math.min(3, z + 0.15)); }} title="Zoom in">
                    +
                  </button>
                  <button className="pill" onClick={(e) => { e.stopPropagation(); setZoom(1); }} title="Reset zoom">
                    fit
                  </button>
                </div>
              </>
            )}
          </div>
        )}
      </div>

      {looks.length > 0 && (
        <div className="tray">
          <span className="tray-label">Your fits</span>
          <div className="tray-items">
            {looks.map((l) => (
              <div
                key={l.id}
                className={`tray-item ${l.id === selectedLookId ? 'fit-selected' : ''}`}
                title={l.recipe.name}
                onClick={() => { setSelectedVideoId(null); setSelectedLookId(l.id === selectedLookId ? null : l.id); }}
                style={{ cursor: 'pointer' }}
              >
                <img src={l.imageUrl} alt="" onMouseEnter={(e) => onHover(e, l.imageUrl)} onMouseMove={(e) => onHoverMove(e, l.imageUrl)} onMouseLeave={onHoverLeave} />
                <span className="tray-tag">{l.recipe.name}</span>
                <button className="tray-x" title="Remove this fit" onClick={(e) => { e.stopPropagation(); void deleteFit(l.id); }}>
                  ✕
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {(videos.length > 0 || Object.keys(vidPending).length > 0) && (
        <div className="tray">
          <span className="tray-label">Videos</span>
          <div className="tray-items">
            {videos.map((v) => (
              <div
                key={v.id}
                className={`tray-item ${v.id === selectedVideoId ? 'fit-selected' : ''}`}
                title={`${v.recipeName || 'video'} · ${v.status} — click to view`}
                onClick={() => setSelectedVideoId(v.id === selectedVideoId ? null : v.id)}
                style={{ cursor: 'pointer' }}
              >
                {v.status === 'succeeded' && v.outputUrl ? (
                  v.outputUrl.endsWith('.svg') ? (
                    <object className="fit-thumb" data={v.outputUrl} type="image/svg+xml" aria-label={v.recipeName || 'video'} style={{ width: '100%', height: '100%' }} />
                  ) : (
                    <video className="fit-thumb" src={v.outputUrl} muted preload="metadata" style={{ pointerEvents: 'none' }} />
                  )
                ) : v.lookImageUrl ? (
                  <img className="fit-thumb" src={v.lookImageUrl} alt="" onMouseEnter={(e) => onHover(e, v.lookImageUrl!)} onMouseMove={(e) => onHoverMove(e, v.lookImageUrl!)} onMouseLeave={onHoverLeave} />
                ) : (
                  <span className="fit-empty">…</span>
                )}
                <span className="tray-tag">{v.recipeName || 'video'} · {v.status}{v.driftScore != null ? ` · ${v.driftScore}` : ''}</span>
                {vidPending[v.id] && <span className="tray-tag">{vidPending[v.id]}</span>}
                <button className="tray-x" title="Remove this video" onClick={(e) => { e.stopPropagation(); void deleteVideo(v.id); }}>
                  ✕
                </button>
              </div>
            ))}
            {Object.keys(vidPending).length > 0 && (
              <div className="tray-item" title="video generating">
                <span className="fit-empty">…</span>
                <span className="tray-tag">{Object.values(vidPending)[0]}</span>
              </div>
            )}
          </div>
        </div>
      )}

      {items.length > 0 && (
        <div className="tray">
          <span className="tray-label">Closet · AI-tagged</span>
          <div className="tray-items">
            {items.map((it) => (
              <div
                key={it.id}
                className={`tray-item ${focusedItemId === it.id ? 'fit-selected' : ''}`}
                title={it.tag_status === 'failed' ? it.tag_error || 'Automatic tagging failed.' : it.material || it.category}
                draggable
                onClick={() => setFocusedItemId(it.id === focusedItemId ? null : it.id)}
                onDragStart={(e) => e.dataTransfer.setData('text/plain', String(it.id))}
              >
                <img src={it.imageUrl} alt="" onMouseEnter={(e) => onHover(e, it.imageUrl)} onMouseMove={(e) => onHoverMove(e, it.imageUrl)} onMouseLeave={onHoverLeave} />
                <span className="tray-tag">
                  {it.tag_status === 'failed' ? 'tag failed' : it.tag_status === 'pending' || it.tag_status === 'running' ? 'tagging' : it.category}
                  {it.colors ? ` · ${it.colors}` : ''}
                </span>
                <button
                  className="tray-fit"
                  title="Use this whole photo as the entire outfit and try it on me"
                  onClick={(e) => {
                    e.stopPropagation();
                    const whole = { wholefit: it.id } as Record<string, number>;
                    setSlots(whole);
                    void submitFit(whole, 'Whole fit').catch(() => {});
                  }}
                  disabled={busy || submittingFit || fitRunning > 0}
                >
                  whole fit
                </button>
                <button className="tray-x" onClick={() => void removeItem(it.id)}>✕</button>
              </div>
            ))}
          </div>
        </div>
      )}

      {items.length === 0 && reference && (
        <div
          className="dropzone"
          role="button"
          tabIndex={0}
          title="Add clothes — drop garment photos here, or click to choose"
          onClick={(e) => {
            e.stopPropagation();
            inputRef.current?.click();
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              inputRef.current?.click();
            }
          }}
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setDragging(false);
            void onDropFiles(e.dataTransfer);
          }}
        >
          ＋ Add clothes — drop garment photos here, or click to choose
        </div>
      )}

      {(() => {
        const fit = focusedItemId ? items.find((x) => x.id === focusedItemId) : null;
        if (!fit) return null;
        const pieces = parseGarmentPieces(fit.garments);
        const busy = fit.decompose_status === 'queued' || fit.decompose_status === 'running';
        if (!fit.outfit_summary && !pieces.length && !busy) return null;
        return (
          <div className="breakdown-panel" onClick={(e) => e.stopPropagation()}>
            <div className="breakdown-head">
              <span className="tray-label">#{fit.id} breakdown</span>
              <span className="muted">{fit.decompose_status || 'none'}</span>
              <button
                className="pill"
                onClick={() =>
                  void (async () => {
                    try {
                      await fetchJson(`/api/items/${fit.id}/decompose`, { method: 'POST' });
                      setStatus('Re-checking this item’s tags…');
                      setTimeout(() => void refresh(), 9000);
                    } catch {
                      /* ignore */
                    }
                  })()
                }
              >
                ↻ retag
              </button>
            </div>
            {fit.outfit_summary && <div className="breakdown-summary">Whole look: {fit.outfit_summary}</div>}
            {pieces.length > 0 && (
              <div className="breakdown-pieces">
                {pieces.map((g) => (
                  <div key={g.id} className="breakdown-piece" title={g.description}>
                    <img src={`/api/files/uploads/${g.cropPath}`} alt="" />
                    <span>
                      {g.id} · {g.category}
                    </span>
                    <span className="muted">{g.label}</span>
                  </div>
                ))}
              </div>
            )}
            {busy && !pieces.length && <div className="muted">Breaking this photo into garments…</div>}
          </div>
        );
      })()}

      {items.length > 0 && (
        <div className="fit-bar">
          <span className="tray-label">Your fit</span>
          <div className="fit-slots">
            {SLOTS.map((s) => {
              const id = slots[s.key];
              const it = id ? items.find((x) => x.id === id) : null;
              return (
                <div
                  key={s.key}
                  className={`fit-slot ${it ? 'filled' : ''}`}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={async (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    const files = Array.from(e.dataTransfer.files ?? []);
                    const n = Number(e.dataTransfer.getData('text/plain'));
                    if (files.length > 0) {
                      // A file dropped straight into a body box: upload it once,
                      // then assign that exact item to this slot. Never bubbles
                      // to the page uploader, so no duplicate closet item.
                      setStatus(`Adding to ${s.label}…`);
                      try {
                        const fd = new FormData();
                        fd.append('file', files[0]);
                        const created = await fetchJson<{ id: number }>('/api/items', { method: 'POST', body: fd });
                        setSlots((cur) => normalizeSlots({ ...cur, [s.key]: created.id }));
                        setStatus('Added. Generate fit to see it on you.');
                        await refresh();
                      } catch (err) {
                        // Never leave "Adding to Top…" up forever on a failed upload.
                        setStatus(err instanceof Error ? `Could not add that item: ${err.message}` : 'Could not add that item.');
                      }
                    } else if (Number.isInteger(n) && n) {
                      setSlots((cur) => normalizeSlots({ ...cur, [s.key]: n }));
                    }
                  }}
                  onClick={(e) => {
                    e.stopPropagation();
                    // An EMPTY box opens the picker. A FILLED box only shows/hides
                    // the picker — it never swaps its item. Changing a filled box
                    // is deliberate via the 🔁 control, so browsing the closet can
                    // never silently overwrite a box (the "#105 everywhere" trap).
                    if (!it) setPickerSlot(pickerSlot === s.key ? null : s.key);
                  }}
                  title={it ? `${s.label} — click ✕ to clear, or 🔁 to swap` : `${s.label} — click to pick an item, or drag one in`}
                >
                  {it ? <img className="fit-thumb" src={it.imageUrl} alt="" /> : <span className="fit-empty">{s.label}</span>}
                  {it && <span className="fit-slot-name">{[s.label, `#${id}`, garmentRefs[s.key]].filter(Boolean).join(' ')}</span>}
                  {it && (
                    <>
                      <button
                        className="tray-swap"
                        title={`Swap the item in ${s.label}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          setPickerSlot(pickerSlot === s.key ? null : s.key);
                        }}
                      >
                        🔁
                      </button>
                      <button
                        className="tray-x"
                        onClick={(e) => {
                          e.stopPropagation();
                          setSlots((cur) => {
                            const n = { ...cur };
                            delete n[s.key];
                            return n;
                          });
                        }}
                      >
                        ✕
                      </button>
                    </>
                  )}
                </div>
              );
            })}
            {slots.wholefit != null && (
              <div className="fit-slot filled" title="Whole fit — one photo used as the entire outfit">
                {(() => {
                  const wf = items.find((x) => x.id === slots.wholefit);
                  return wf ? <img className="fit-thumb" src={wf.imageUrl} alt="" /> : <span className="fit-empty">whole</span>;
                })()}
                <button
                  className="tray-x"
                  onClick={(e) => {
                    e.stopPropagation();
                    setSlots((cur) => {
                      const n = { ...cur };
                      delete n.wholefit;
                      return n;
                    });
                  }}
                >
                  ✕
                </button>
              </div>
            )}
            <div
              className={`fit-slot ${fitBackground ? 'filled' : ''}`}
              onClick={(e) => {
                e.stopPropagation();
                setBgOpen((v) => !v);
              }}
              title="Background for this fit — white or a Pinterest scene"
            >
              {fitBackground === 'white' ? (
                <span className="fit-empty">BG·white</span>
              ) : fitBackground ? (
                <img className="fit-thumb" src={fitBackground} alt="" />
              ) : (
                <span className="fit-empty">BG</span>
              )}
              {fitBackground && (
                <button
                  className="tray-x"
                  onClick={(e) => {
                    e.stopPropagation();
                    setFitBackground('');
                  }}
                >
                  ✕
                </button>
              )}
            </div>
          </div>
          <button
            className="pill"
            onClick={(e) => {
              e.stopPropagation();
              setSlots({});
              setFitBackground('');
            }}
            disabled={busy}
            title="Empty every fit box and the background"
          >
            Clear fit
          </button>
          <button
            className="pill primary"
            onClick={(e) => {
              e.stopPropagation();
              // submitFit is guarded too; disabling the button keeps the double
              // click from ever reaching the handler.
              void submitFit(slots, 'My fit').catch(() => {});
            }}
            disabled={busy || submittingFit || fitRunning > 0 || !fittedSlotCount}
            title={fittedSlotCount ? 'Render this fit' : 'Pick at least one item first'}
          >
            {submittingFit ? 'Starting…' : 'Generate fit'}
          </button>
        </div>
      )}

      {bgOpen && (
        <div className="bg-picker" onClick={(e) => e.stopPropagation()}>
          <div className="bg-row">
            <button
              className={`pill ${fitBackground === 'white' ? 'primary' : ''}`}
              onClick={() => {
                setFitBackground('white');
                setBgOpen(false);
              }}
            >
              White
            </button>
            <button
              className={`pill ${fitBackground === '' ? 'primary' : ''}`}
              onClick={() => {
                setFitBackground('');
                setBgOpen(false);
              }}
            >
              Original
            </button>
          </div>
          <div
            className="dropzone"
            style={{ minHeight: 42, fontSize: '0.78rem' }}
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault();
              e.stopPropagation();
              const f = e.dataTransfer.files?.[0];
              if (f) void uploadBg(f);
            }}
          >
            Drop a background image here (or click below to choose)
          </div>
          {bgAssets.length > 0 && (
            <div className="tray-items">
              {bgAssets.map((b) => (
                <div
                  key={b.id}
                  className={`tray-item ${b.imageUrl === fitBackground ? 'fit-selected' : ''}`}
                  title={`${b.label} — click to use`}
                  onClick={() => { setFitBackground(b.imageUrl); setBgOpen(false); }}
                  style={{ cursor: 'pointer' }}
                >
                  <img src={b.imageUrl} alt="" onMouseEnter={(e) => onHover(e, b.imageUrl)} onMouseMove={(e) => onHoverMove(e, b.imageUrl)} onMouseLeave={onHoverLeave} />
                  <button className="tray-x" title="Remove background" onClick={(e) => { e.stopPropagation(); void deleteBg(b.id); }}>
                    ✕
                  </button>
                </div>
              ))}
            </div>
          )}
          <div className="bg-row">
            <input
              className="voice-input"
              value={bgQuery}
              onChange={(e) => setBgQuery(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') void searchBackgrounds(); }}
              placeholder="describe or search a scene — city street, beach, loft…"
            />
            <button className="pill" onClick={() => void searchBackgrounds()} disabled={bgBusy}>
              {bgBusy ? 'searching…' : 'find'}
            </button>
            <button className="pill" onClick={() => void generateBackground()} disabled={bgBusy}>
              {bgBusy ? 'creating…' : '✨ generate'}
            </button>
          </div>
          {bgResults.length > 0 && (
            <div className="tray-items">
              {bgResults.map((u, i) => (
                <div
                  key={i}
                  className="tray-item"
                  title="Use as this fit's background (also saves to your library)"
                  onClick={() =>
                    void (async () => {
                      setBgOpen(false);
                      try {
                        // Save local NOW so generation never depends on Pinterest.
                        const row = await fetchJson<{ imageUrl: string }>('/api/backgrounds', {
                          method: 'POST',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify({ url: u, source: 'pinterest', label: 'Pinterest background' }),
                        });
                        setFitBackground(row.imageUrl);
                        await refresh();
                      } catch {
                        setFitBackground(u);
                      }
                    })()
                  }
                  style={{ cursor: 'pointer' }}
                >
                  <img src={u} alt="" onMouseEnter={(e) => onHover(e, u)} onMouseMove={(e) => onHoverMove(e, u)} onMouseLeave={onHoverLeave} />
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {pickerSlot && (
        <div className="fit-picker" onClick={(e) => e.stopPropagation()}>
          <div className="muted">
            Pick a {SLOTS.find((s) => s.key === pickerSlot)?.label} ({pickerSlot})
          </div>
          <div className="fit-picker-items">
            {items.map((it) => {
              const pieces = parseGarmentPieces(it.garments);
              return (
                <div key={it.id} className="pick-group">
                  <button
                    className="pick-item"
                    onClick={() => {
                      // A photo showing several garments can only be used piece by
                      // piece: taking the whole photo for one slot makes the model
                      // guess, and it invents things (a belt that was never assigned).
                      if (pieces.length > 1) {
                        setStatus('That photo shows more than one garment — pick one of its single pieces, or use a photo of just that item.');
                        return;
                      }
                      setSlots((cur) => normalizeSlots({ ...cur, [pickerSlot]: it.id }));
                      setGarmentRefs((cur) => {
                        const n = { ...cur };
                        delete n[pickerSlot];
                        return n;
                      });
                      setFocusedItemId(it.id);
                      setPickerSlot(null);
                    }}
                    title={`${it.category}${it.colors ? ' · ' + it.colors : ''} — use the whole photo`}
                  >
                    <img src={it.imageUrl} alt="" />
                    <span>{it.decompose_status === 'queued' || it.decompose_status === 'running' ? '…' : it.category}</span>
                  </button>
                  {pieces.length > 0 && (
                    <div className="pick-pieces">
                      {pieces.map((g) => (
                        <button
                          key={g.id}
                          className="pick-piece"
                          title={`${g.label || g.category} — use only this garment`}
                          onClick={() => {
                            setSlots((cur) => normalizeSlots({ ...cur, [pickerSlot]: it.id }));
                            setGarmentRefs((cur) => ({ ...cur, [pickerSlot]: g.id }));
                            setFocusedItemId(it.id);
                            setPickerSlot(null);
                          }}
                        >
                          <img src={`/api/files/uploads/${g.cropPath}`} alt="" />
                          <span>{g.category}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
          <div className="muted">Pick a whole photo, or a single garment from it (small tiles), or close.</div>
        </div>
      )}

      {showLogs && (
        <div className="log-panel">
          <div className="log-panel-head">
            <span>AI pipeline trace (live)</span>
            <span className="muted">realtime · agent · image · prompt · vision · pinterest · job</span>
          </div>
          <div className="log-panel-body" ref={logsRef}>
            {logs.length === 0 ? (
              <div className="log-line muted">No calls yet — talk, generate, or tag an item and watch it appear.</div>
            ) : (
              logs.map((l, i) => {
                const ms = typeof l.ms === 'number' ? `${l.ms}ms` : '';
                const ok = l.ok === true;
                const err = l.ok === false ? ' ✗' : '';
                const when = String(l.ts || '').slice(11, 19);
                return (
                  <div key={i} className={`log-line ${ok ? '' : err ? 'log-err' : ''}`}>
                    <span className="log-time">{when}</span>
                    <span className="log-comp">[{String(l.component || '')}]</span>
                    <span className="log-msg">{String(l.msg || '')}</span>
                    {l.model ? <span className="log-model"> {String(l.model)}</span> : null}
                    <span className={ok ? 'log-ms-ok' : 'log-ms'}>{ms}{err}</span>
                    {l.error ? <span className="log-err"> {String(l.error).slice(0, 160)}</span> : null}
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}

      <div className="voice-bar">
        <span className="tray-label">Pinterest</span>
        <input
          className="voice-input"
          value={pinterestQuery}
          onChange={(e) => setPinterestQuery(e.target.value)}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === 'Enter') void searchPinterest();
          }}
          placeholder="search Pinterest — e.g. men leather jacket outfit"
        />
        <button className="pill" onClick={(e) => { e.stopPropagation(); void searchPinterest(); }} disabled={pinterestBusy}>
          {pinterestBusy ? 'scraping…' : 'import'}
        </button>
      </div>

      <div className="voice-bar">
        <button
          className={`pill ${listening || voiceStarting ? 'primary' : ''}`}
          onClick={(e) => {
            e.stopPropagation();
            toggleMic();
          }}
          title="Talk to the stylist agent — works while you use the app"
        >
          {listening ? '■ stop' : '🎙 talk'}
        </button>
        {voicePlaybackBlocked && (
          <button
            className="pill primary"
            onClick={(e) => {
              e.stopPropagation();
              void realtimeRef.current?.resumeAudio().then((resumed) => {
                if (resumed) setAgentReply('Live voice audio enabled.');
              });
            }}
            title="Enable sound for the current live voice stream; earlier missed speech cannot be replayed"
          >
            enable live audio
          </button>
        )}
        <button
          className={`pill ${showLogs ? 'primary' : ''}`}
          onClick={(e) => {
            e.stopPropagation();
            setShowLogs((s) => !s);
          }}
          title="Show the live AI pipeline trace"
        >
          ◉ pipeline
        </button>
        <input
          className="voice-input"
          value={agentInput}
          onChange={(e) => setAgentInput(e.target.value)}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === 'Enter') submitAgentText();
          }}
          placeholder="or type to the agent…"
        />
        <button className="pill" onClick={(e) => { e.stopPropagation(); submitAgentText(); }}>
          send
        </button>
        <span className="voice-reply">
          {listening && realtimeTranscript
            ? `…${realtimeTranscript}`
            : agentBusy
              ? '…thinking'
              : agentReply || 'Ask the agent to dress you, critique the fit, or generate a new look.'}
        </span>
      </div>

      <footer className="drop-status">
        {status && <span className={status.startsWith('Done') || status.endsWith('ready.') ? 'ok' : status.startsWith('Generation failed') || status.startsWith('Video failed') ? 'error' : 'pending'}>{status}</span>}
      </footer>

      <input
        ref={inputRef}
        type="file"
        accept="image/*"
        multiple
        style={{ display: 'none' }}
        onChange={(e) => {
          if (e.target.files?.length) void onFiles(Array.from(e.target.files));
          e.target.value = '';
        }}
      />
      <input
        ref={refInputRef}
        type="file"
        accept="image/*"
        style={{ display: 'none' }}
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) void replaceReference(f);
          e.target.value = '';
        }}
      />

      {hoverPreview && (
        <div
          className="hover-preview"
          style={{ left: hoverPreview.x + 16, top: hoverPreview.y + 16 }}
          onMouseLeave={onHoverLeave}
        >
          <img src={hoverPreview.url} alt="" />
        </div>
      )}
    </main>
  );
}

function ProfileForm({
  profile,
  onSaved,
}: {
  profile: { heightCm: number | null; weightKg: number | null; build: string; fitPrefs: string } | null;
  onSaved: (p: { heightCm: number | null; weightKg: number | null; build: string; fitPrefs: string }) => void;
}) {
  const [height, setHeight] = useState(profile?.heightCm != null ? String(profile.heightCm) : '');
  const [weight, setWeight] = useState(profile?.weightKg != null ? String(profile.weightKg) : '');
  const [build, setBuild] = useState(profile?.build ?? '');
  const [fit, setFit] = useState(profile?.fitPrefs ?? '');

  const save = async () => {
    const body: Record<string, unknown> = { consent: true };
    if (height) body.heightCm = Number(height);
    if (weight) body.weightKg = Number(weight);
    if (build) body.build = build;
    if (fit) body.fitPrefs = fit;
    const res = await fetchJson<{ profile: { heightCm: number | null; weightKg: number | null; build: string; fitPrefs: string } }>('/api/profile', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    onSaved(res.profile);
  };

  return (
    <div className="profile-pop" onClick={(e) => e.stopPropagation()}>
      <input placeholder="height cm" value={height} onChange={(e) => setHeight(e.target.value)} />
      <input placeholder="weight kg" value={weight} onChange={(e) => setWeight(e.target.value)} />
      <input placeholder="build" value={build} onChange={(e) => setBuild(e.target.value)} />
      <input placeholder="fit" value={fit} onChange={(e) => setFit(e.target.value)} />
      <button className="pill" onClick={() => void save()}>save</button>
    </div>
  );
}

interface AiSetting {
  key: string;
  label: string;
  group: string;
  type: string;
  hint?: string;
  value: string;
  source: 'saved' | 'env' | 'default';
  isSet: boolean;
}

const AI_GROUPS: Array<{ id: string; title: string }> = [
  { id: 'keys', title: 'API keys' },
  { id: 'models', title: 'Models' },
  { id: 'video', title: 'Video' },
];

// Every model call resolves its key and slug at request time, so saving here
// changes the next request without editing a config file or restarting.
function AiSettingsPanel() {
  const [settings, setSettings] = useState<AiSetting[] | null>(null);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      const r = await fetchJson<{ settings: AiSetting[] }>('/api/settings');
      setSettings(r.settings);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const save = async () => {
    if (!Object.keys(draft).length) {
      setMsg('Nothing changed.');
      return;
    }
    setBusy(true);
    setError('');
    setMsg('');
    try {
      const r = await fetchJson<{ settings: AiSetting[] }>('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ values: draft }),
      });
      setSettings(r.settings);
      setDraft({});
      setMsg('Saved — the next AI call uses these values.');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  if (!settings) {
    return (
      <div className="ai-settings" onClick={(e) => e.stopPropagation()}>
        <div className="ai-settings-head">
          <strong>Models &amp; API key</strong>
        </div>
        {error ? <div className="ai-err">{error}</div> : <div className="ai-sub">loading…</div>}
      </div>
    );
  }

  return (
    <div className="ai-settings" onClick={(e) => e.stopPropagation()}>
      <div className="ai-settings-head">
        <strong>Models &amp; API key</strong>
        <span className="ai-sub">saved in this app’s database</span>
      </div>

      {AI_GROUPS.map((g) => {
        const rows = settings.filter((s) => s.group === g.id);
        if (!rows.length) return null;
        return (
          <div className="ai-group" key={g.id}>
            <div className="ai-group-title">{g.title}</div>
            {rows.map((s) => {
              const editing = draft[s.key] !== undefined;
              const display = editing ? draft[s.key] : s.type === 'secret' ? '' : s.value;
              return (
                <label className="ai-row" key={s.key}>
                  <span className="ai-label">{s.label}</span>
                  <input
                    type={s.type === 'secret' ? 'password' : 'text'}
                    inputMode={s.type === 'number' ? 'numeric' : undefined}
                    autoComplete="off"
                    spellCheck={false}
                    placeholder={
                      s.type === 'secret'
                        ? s.isSet
                          ? `saved ${s.value} — type to replace`
                          : 'paste a key'
                        : `built-in default${s.source === 'env' ? ' (from environment)' : ''}`
                    }
                    value={display}
                    onChange={(e) => {
                      setDraft((d) => ({ ...d, [s.key]: e.target.value }));
                      setMsg('');
                    }}
                  />
                  {s.hint && <span className="ai-hint">{s.hint}</span>}
                  <span className={`ai-src${s.source === 'saved' ? ' saved' : ''}`}>
                    {s.source === 'saved' ? 'saved in app' : s.source === 'env' ? 'from environment' : 'app default'}
                  </span>
                </label>
              );
            })}
          </div>
        );
      })}

      <div className="ai-actions">
        <button className="pill primary" disabled={busy} onClick={() => void save()}>
          {busy ? 'Saving…' : 'Save'}
        </button>
        <button className="pill" disabled={busy} onClick={() => setDraft({})}>
          Reset
        </button>
        {msg && <span className="ai-msg">{msg}</span>}
      </div>
      {error && <div className="ai-err">{error}</div>}
    </div>
  );
}
