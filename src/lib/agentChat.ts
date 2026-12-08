import { getDb } from './db';
import { currentOwner } from './owner';
import { smallDataUrl } from './thumbs';
import { appendMemory, loadMemory } from './memory';
import { log, logCall, latency } from './logger';
import { AGENT_ACTIONS, SLOTS, agentActionDocs } from './agentActions';
import { capPaidActions, paidActionBudget, validateActionShape } from './agentExecution';
import { buildAppState, type UiState } from './appState';
import { cfg } from './settings';

export const VALID_SLOTS = SLOTS;

export interface AgentAction {
  type: string;
  [key: string]: unknown;
}

export interface AgentTurnInput extends UiState {
  transcript: string;
  conversation?: string;
  // The fit the user is currently viewing (clicked in the UI). Its image is
  // passed to the agent so you can discuss exactly the render on screen.
  lookId?: number;
  // Correlates all calls of one user turn in the logs.
  trace?: string;
  // A continuation of the SAME task (the client is auto-driving a multi-step
  // request). Internal turns are not written to conversation memory.
  internal?: boolean;
}

export interface AgentTurnResult {
  reply: string;
  actions: AgentAction[];
  // True when the agent says it still has more steps of the same task to do,
  // so the client should call it again with the result of this step.
  more: boolean;
  model: string;
  ms: number;
  costUsd: number | null;
  rejections: Array<{ type: string; errorCode: string; summary: string }>;
  // Things the agent must be told about (e.g. a photo that could not be
  // attached) so it never claims to have seen input it never received.
  warnings: string[];
}

function extractJson(text: string): Record<string, unknown> | null {
  let cleaned = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  try {
    return JSON.parse(cleaned) as Record<string, unknown>;
  } catch {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>;
      } catch {
        return null;
      }
    }
    return null;
  }
}

function imagePart(path: string, kind: 'uploads' | 'outputs'): { type: string; image_url: { url: string } } | null {
  const url = smallDataUrl(kind, path);
  return url ? { type: 'image_url', image_url: { url } } : null;
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

// Which id-space each id-typed param refers to, for existence validation.
const ID_SPACES: Record<string, 'items' | 'looks' | 'videos' | 'backgrounds' | 'notes' | 'jobs'> = {
  itemId: 'items',
  lookId: 'looks',
  videoId: 'videos',
  id: 'backgrounds',
  noteId: 'notes',
  jobId: 'jobs',
};

export async function runAgentTurn(input: AgentTurnInput): Promise<AgentTurnResult> {
  const db = getDb();
  const owner = currentOwner();
  const transcript = input.transcript.trim();
  const conversation = input.conversation || 'default';
  const t0 = Date.now();
  const model = cfg('OPENROUTER_AGENT_MODEL') || 'deepseek/deepseek-v4-flash-vision-exp';
  const key = cfg('OPENROUTER_API_KEY');
  if (!key) throw new Error('OPENROUTER_API_KEY is not set');

  // ---- Full live app state (the agent's eyes) ----
  const ui: UiState = {
    slots: input.slots,
    lookId: input.lookId ?? null,
    videoId: input.videoId ?? null,
    focusedItemId: input.focusedItemId ?? null,
    pickerSlot: input.pickerSlot ?? null,
    aesthetic: input.aesthetic,
    background: input.background,
    zoom: input.zoom,
    stage: input.stage,
  };
  const { state, text: stateText } = buildAppState(ui);

  // ---- Images: exactly what the user is looking at, plus the gallery. Each
  // image is numbered and labeled so the agent knows which is which. ----
  const refRow = db.prepare('SELECT path FROM reference_image WHERE active = 1 AND owner_id = ? ORDER BY id DESC LIMIT 1').get(owner) as { path: string } | undefined;
  const content: Array<{ type: string; text?: string; image_url?: { url: string } }> = [];
  const MAX_IMAGES = 13;
  // Every image we MEANT to attach but could not (missing file, undecodable,
  // image ceiling). The model is told about them instead of silently getting a
  // text-only turn while the prompt says "you can SEE …".
  const missingImages: string[] = [];
  let imgIndex = 0;
  const addImage = (path: string, kind: 'uploads' | 'outputs', label: string): void => {
    if (imgIndex >= MAX_IMAGES) {
      missingImages.push(`${label} (not attached: image limit of ${MAX_IMAGES} reached)`);
      return;
    }
    const p = imagePart(path, kind);
    if (!p) {
      missingImages.push(label);
      return;
    }
    imgIndex += 1;
    content.push({ type: 'text', text: `IMAGE ${imgIndex} = ${label}.` }, p);
  };

  // 1) The person (their real uploaded photo, always the identity source).
  if (refRow) addImage(refRow.path, 'uploads', 'the person (the user — their real photo)');

  // 2) Whatever is on the main stage RIGHT NOW: a fit, a video's frame, or the
  // person's photo (already shown above). This is what "this" means to them.
  const stage = input.stage ?? (input.videoId ? 'video' : input.lookId ? 'fit' : 'reference');
  let stageLookId: number | null = null;
  if (stage === 'video' && input.videoId) {
    const v = db.prepare('SELECT look_id FROM video_job WHERE id = ? AND owner_id = ?').get(input.videoId, owner) as { look_id: number } | undefined;
    stageLookId = v?.look_id ?? null;
  } else if (stage === 'fit') {
    stageLookId = input.lookId ?? state.looks[0]?.id ?? null;
  } else if (stage === 'reference') {
    stageLookId = null;
  } else {
    stageLookId = input.lookId ?? state.looks[0]?.id ?? null;
  }
  if (stageLookId) {
    const row = db.prepare('SELECT image_path FROM generated_look WHERE id = ? AND owner_id = ?').get(stageLookId, owner) as { image_path: string } | undefined;
    const l = state.looks.find((x) => x.id === stageLookId);
    const which =
      stage === 'video'
        ? `the fit shown in the VIDEO the user is watching right now (video #${input.videoId ?? '?'} base frame)`
        : 'the fit currently on the main stage — what the user is looking at';
    if (row) addImage(row.image_path, 'outputs', `${which}${l ? ` ("${l.name}", fit #${l.id})` : ''}`);
  }

  // 3) The fits gallery: recent fits so the agent can see what is displayed.
  const gallery = state.looks.filter((l) => l.id !== stageLookId).slice(0, 5);
  for (const l of gallery) {
    const row = db.prepare('SELECT image_path FROM generated_look WHERE id = ? AND owner_id = ?').get(l.id, owner) as { image_path: string } | undefined;
    if (row) addImage(row.image_path, 'outputs', `a fit in the gallery ("${l.name}", fit #${l.id})`);
  }

  // 4) Closet items currently in the fit boxes, then the next few.
  const slotItemIds = new Set(Object.values(input.slots ?? {}).filter((v): v is number => typeof v === 'number'));
  const orderedItems = [...state.items.filter((it) => slotItemIds.has(it.id)), ...state.items.filter((it) => !slotItemIds.has(it.id))];
  for (const it of orderedItems.slice(0, 6)) {
    const row = db.prepare('SELECT image_path FROM closet_item WHERE id = ? AND owner_id = ?').get(it.id, owner) as { image_path: string } | undefined;
    if (row) addImage(row.image_path, 'uploads', `a closet item (#${it.id} ${it.category})${slotItemIds.has(it.id) ? ' — currently in the fit' : ''}`);
  }

  if (missingImages.length) {
    // Labels only — never log image bytes.
    log('agent', 'images_missing', {
      trace: input.trace,
      count: missingImages.length,
      labels: missingImages.map((label) => label.slice(0, 120)),
    });
  }

  // The app-state renderer lists only part of the closet. Append the rest (up to
  // a configurable cap) in compact form so a big closet stays reachable, and say
  // plainly when even that is only a subset.
  const listedIds = new Set<number>();
  {
    const start = stateText.indexOf('- Closet (');
    const end = stateText.indexOf('\n- Fits (', start);
    const section = start >= 0 ? stateText.slice(start, end > start ? end : undefined) : '';
    for (const match of section.matchAll(/^#(\d+) /gm)) listedIds.add(Number(match[1]));
  }
  const extraCapRaw = Number(process.env.AGENT_CLOSET_CONTEXT_CAP);
  const CLOSET_CONTEXT_CAP = Number.isSafeInteger(extraCapRaw) && extraCapRaw > 0 ? extraCapRaw : 120;
  const extraItems = state.items.filter((it) => !listedIds.has(it.id)).slice(0, Math.max(0, CLOSET_CONTEXT_CAP - listedIds.size));
  const extraItemLines = extraItems
    .map((it) => `#${it.id} ${[it.category, it.colors, it.material].filter(Boolean).join(' ')}${it.description ? ' — ' + it.description.slice(0, 50) : ''}`)
    .join('\n');
  const closetListed = listedIds.size + extraItems.length;
  const closetSubsetNote =
    state.items.length > closetListed
      ? `- The closet holds ${state.items.length} items; only ${closetListed} are listed here. If the user means an item that is not listed, say you cannot see that item and ask them to describe it or point at it — never invent an id.`
      : '';
  const missingImageNote = missingImages.length
    ? `CRITICAL: these images could NOT be attached to this request (missing or undecodable): ${missingImages.join('; ')}. You have NOT seen them. Do not describe or critique them; say the photo could not be loaded and ask for it again.`
    : '';

  const memory = loadMemory(conversation, 12);
  const memoryLines = memory.map((m) => `${m.role}: ${m.content}`).join('\n');

  const system = [
    'You are the stylist agent for a virtual-closet try-on app. You can SEE the person, the fit currently on screen, and the closet, and you can CONTROL every part of the app with JSON actions.',
    'You are given the live app state below — the main stage, the fit boxes, the closet, every fit, every video, the background library, and the profile. Treat it as ground truth: only reference ids that appear in it. When the closet list says it is a subset, only the listed items are visible to you.',
    'The images above are numbered and labeled. When the user talks about "this", "how it looks", or what is on screen, they mean the image labeled as being on the main stage right now — a fit, or the video they are watching. Critique that specific image: fit, silhouette, proportions on their body, colors, how the aesthetic suits their face/body/hair, and concrete suggestions. Be specific and honest, not generic.',
    'You can do ANYTHING the app can: build fits, generate images, make videos, change backgrounds, search/import Pinterest, edit the closet, favorite/delete fits, zoom, and update the profile. When the user asks for a change, emit the action(s) that do it, then say what you did.',
    'You keep durable NOTES about the user (listed in the state below). Whenever they tell you something lasting about themselves — a preference, a dislike ("no brown"), a measurement, or a style opinion — save it with saveNote. Keep notes short and factual; never save transient chatter.',
    'Distinguish OLD images from the NEW one: a fit is only "the new one" if its job just succeeded. Use the "Recent generation jobs" and "Being generated RIGHT NOW" sections — if a job is still running or failed, the newest fit shown may be an OLD one. Never call an old fit the new one, and never guess. Every fit lists the job that made it (fit #N from job #M).',
    'If something FAILED (see the FAILURES section), tell the user plainly, explain the reason from the error text, and offer to fix it — retry with retryFit (jobId) or retryVideo (videoId).',
    'Closet items are decomposed: each may show a "whole look" summary plus "pieces" — the individual garments inside that photo, each with an id like g1 (for example the trousers inside a full-outfit shot). To wear one specific piece, use assignGarment(itemId, garmentId, slot); to use the whole photo, use assign. If an item\'s tags or breakdown look wrong, If no closet item matches a needed body part, request it: call importPinterest with a query for that single item (for example "men black western jeans" or "men black cowboy boots"), then assign the new item. Never fill a slot with an item of a different body part to avoid an import. ONE PHOTO = ONE SLOT: never fill two slots from the same itemId - the app releases the earlier slot. Build a fit from DIFFERENT items, each matching its body part: a pants photo on pants, a shoes photo on shoes, a shirt photo on shirt. Read each item category in the closet list and match it to the slot. Only when one photo is a complete outfit worn together should you use it alone, on the wholefit slot - never split it across three slots. call retagItem(itemId) and tell the user you are re-checking it.',
    'Available actions (emit ONLY these types; include required args):',
    agentActionDocs(),
    'setBackground accepts ONLY "white", "original", or an image URL. A scene description does not resolve automatically: to place the user in a scene, call generateBackground with the scene (it generates and applies it), or call searchBackground to get URLs and then setBackground with one of them. Never pass a scene description to setBackground.',
    `SPEND LIMIT: at most ${paidActionBudget().total} paid actions per reply in total (generate, makeVideo, generateBackground, retagItem; makeVideo and generateBackground are capped at 1 each, retagItem at 2). Anything past the limit is refused by the app, so queue only that many and tell the user to ask for the rest as a new request.`,
    'Only use itemIds/lookIds/videoIds that exist in the state above. Pick the best-matching id when the user describes an item.',
    'If a request needs a photo you do not have, say so and emit no actions. Never invent items.',
    'MULTI-STEP TASKS: when the user asks for several outcomes (for example "make three different fits", "search Pinterest and then style a few looks", or any request that needs more than one action), FINISH the whole task - do not stop after the first step. Strongly prefer emitting the COMPLETE sequence of actions in one reply: you may emit several assign/assignGarment + generate actions in a row; each generate renders the fit that is in the boxes at that point, so clear or change the boxes between them. Only set "more": true when you genuinely need to SEE a step result before deciding the next step; then you will be called again with the result and you keep going until the task is done. Set "more": false when the whole task is finished. Never end a multi-outcome request with just an explanation of what you plan to do.',
    'Return STRICT JSON, no markdown: {"reply":"your spoken reply, 1-4 sentences","actions":[...],"more":false}',
  ].join('\n');

  const userText = [
    stateText,
    extraItemLines ? `More closet items (beyond the list above):\n${extraItemLines}` : '',
    closetSubsetNote,
    missingImageNote,
    `Conversation so far:\n${memoryLines || '(none)'}`,
    `User said: "${transcript}"`,
    'Respond with JSON now.',
  ]
    .filter(Boolean)
    .join('\n\n');

  const user = [...content, { type: 'text', text: userText }];

  // Persist the user's message BEFORE calling the model, so a FAILED turn never
  // loses the request. (Previously the user turn was saved only after success,
  // so when the model returned an empty response the request vanished and a
  // follow-up "try again" had no context to work from.) Internal continuation
  // turns are NOT persisted — only the real user message and final reply are.
  if (!input.internal) appendMemory(conversation, 'user', transcript);

  // A request may have reached the paid provider even when its response is lost,
  // so never resubmit a turn automatically without provider idempotency.
  let contentStr: string | null = null;
  let costUsd: number | null = null;
  let lastErr = '';
  {
    const t0b = Date.now();
    const res = await fetchWithTimeout(
      'https://openrouter.ai/api/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
          'HTTP-Referer': 'http://localhost:3000',
          'X-OpenRouter-Title': 'Virtual Closet',
        },
        body: JSON.stringify({
          model,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: user },
          ],
          response_format: { type: 'json_object' },
          temperature: 0.4,
          // The configured model is a reasoning model. With a tight budget it
          // spends every token on hidden reasoning and returns empty content
          // (finish_reason "length"), which surfaced as an empty agent turn.
          max_tokens: 2600,
          reasoning: { enabled: false },
        }),
      },
      45_000
    );
    const attemptMs = Date.now() - t0b;
    latency('agent', attemptMs, { model, transcript: transcript.slice(0, 80) });
    if (!res.ok) {
      const t = await res.text().catch(() => '');
      lastErr = `HTTP ${res.status}: ${t.slice(0, 200)}`;
      logCall('agent', 'turn', { model, ms: attemptMs, ok: false, trace: input.trace, error: lastErr });
      throw new Error(`Agent failed (${res.status}): ${t.slice(0, 300)}`);
    }
    const data = await res.json();
    costUsd = typeof data?.usage?.cost === 'number' && Number.isFinite(data.usage.cost) ? data.usage.cost : null;
    const c = data?.choices?.[0]?.message?.content;
    if (typeof c === 'string' && c.trim()) {
      contentStr = c;
    }
  }
  const ms = Date.now() - t0;
  if (!contentStr) {
    logCall('agent', 'turn', { model, ms, ok: false, trace: input.trace, error: 'empty response' });
    throw new Error('Agent returned empty response');
  }

  const parsed = extractJson(contentStr);
  const rawActions = Array.isArray(parsed?.actions) ? (parsed.actions as AgentAction[]) : [];
  const replyText = typeof parsed?.reply === 'string' ? parsed.reply.trim() : '';
  if (!parsed || (!replyText && !rawActions.length)) {
    // Neither prose nor actions: a malformed turn must not masquerade as "Done."
    logCall('agent', 'turn', { model, ms, ok: false, trace: input.trace, error: 'malformed turn (no reply, no actions)' });
    throw new Error('Agent returned a malformed turn (no reply and no actions)');
  }
  let reply = replyText || 'Done.';
  const more = parsed?.more === true;

  const validation = validateActionsDetailed(rawActions);
  // Hard budget: every paid action (render/video/background/retag) is counted and
  // anything past the cap is refused with a message the model can relay.
  const capped = capPaidActions(validation.actions);
  const actions = capped.actions as AgentAction[];
  const rejections = [...validation.rejections, ...capped.refused];
  if (capped.refused.length) {
    const n = capped.refused.length;
    reply = `${reply} (${n} extra paid action${n === 1 ? ' was' : 's were'} not run — the per-turn limit is ${paidActionBudget().total}. Ask me again for the rest.)`;
  }

  logCall('agent', 'turn', { model, ms, ok: true, trace: input.trace, cost: costUsd ?? undefined, detail: { actions: actions.length, images: imgIndex, missingImages: missingImages.length, refused: capped.refused.length, more } });
  log('agent', 'turn', { model, ms, actions: actions.length, reply: reply.slice(0, 120), trace: input.trace, more });

  return { reply, actions, more, model, ms, costUsd, rejections, warnings: missingImages.map((label) => `Image not attached: ${label}`) };
}

// Validate proposed actions against the action spec and the live DB, so a
// hallucinated id or malformed arg can never corrupt state.
export function validateActions(rawActions: AgentAction[]): AgentAction[] {
  return validateActionsDetailed(rawActions).actions;
}

export function validateActionsDetailed(rawActions: AgentAction[]): { actions: AgentAction[]; rejections: Array<{ type: string; errorCode: string; summary: string }> } {
  const db = getDb();
  const owner = currentOwner();
  const ids = {
    items: new Set((db.prepare('SELECT id FROM closet_item WHERE archived = 0 AND owner_id = ?').all(owner) as Array<{ id: number }>).map((r) => r.id)),
    looks: new Set((db.prepare('SELECT id FROM generated_look WHERE owner_id = ?').all(owner) as Array<{ id: number }>).map((r) => r.id)),
    videos: new Set((db.prepare('SELECT id FROM video_job WHERE owner_id = ?').all(owner) as Array<{ id: number }>).map((r) => r.id)),
    backgrounds: new Set((db.prepare('SELECT id FROM background_asset WHERE archived = 0 AND owner_id = ?').all(owner) as Array<{ id: number }>).map((r) => r.id)),
    notes: new Set((db.prepare('SELECT id FROM user_note WHERE owner_id = ?').all(owner) as Array<{ id: number }>).map((r) => r.id)),
    jobs: new Set((db.prepare('SELECT id FROM try_on_job WHERE owner_id = ?').all(owner) as Array<{ id: number }>).map((r) => r.id)),
  };
  const byType = new Map(AGENT_ACTIONS.map((a) => [a.type, a]));
  const out: AgentAction[] = [];
  const rejections: Array<{ type: string; errorCode: string; summary: string }> = [];
  for (const a of rawActions) {
    const shaped = validateActionShape(a, false);
    if (!shaped.ok || !shaped.action) {
      rejections.push({ type: typeof a?.type === 'string' ? a.type : 'unknown', errorCode: shaped.errorCode || 'invalid_action', summary: shaped.summary || 'Invalid action.' });
      continue;
    }
    const candidate = shaped.action;
    const spec = byType.get(candidate.type);
    if (!spec || spec.voiceOnly) {
      rejections.push({ type: candidate.type, errorCode: 'unsupported_action', summary: `Unsupported text action: ${candidate.type}.` });
      continue;
    }
    const clean: AgentAction = { type: a.type };
    let ok = true;
    for (const p of spec.params) {
      const v = candidate[p.name];
      if (v === undefined || v === null) {
        if (p.required) {
          ok = false;
          break;
        }
        continue;
      }
      if (p.type === 'number' && typeof v !== 'number') {
        ok = false;
        break;
      }
      if (p.type === 'boolean' && typeof v !== 'boolean') {
        ok = false;
        break;
      }
      if (p.type === 'string' && typeof v !== 'string') {
        ok = false;
        break;
      }
      if (p.enum && typeof v === 'string' && !(p.enum as readonly string[]).includes(v)) {
        ok = false;
        break;
      }
      const space = ID_SPACES[p.name];
      if (space && typeof v === 'number' && !ids[space].has(v)) {
        ok = false;
        break;
      }
      clean[p.name] = p.type === 'string' ? (v as string).slice(0, 500) : v;
    }
    // garmentId must look like a real piece id (g1, g2, ...).
    if (ok && a.type === 'assignGarment') {
      if (typeof clean.garmentId !== 'string' || !/^g\d+$/.test(clean.garmentId)) ok = false;
    }
    if (ok) out.push(clean);
    else rejections.push({ type: candidate.type, errorCode: 'invalid_reference', summary: `${candidate.type} referenced missing or invalid data.` });
  }
  return { actions: out, rejections };
}
