import { NextRequest, NextResponse } from 'next/server';
import { loadMemory } from '@/lib/memory';
import { log, logCall } from '@/lib/logger';
import { REALTIME_TOOLS } from '@/lib/realtimeTools';
import { buildAppState, type UiState } from '@/lib/appState';
import { cfg } from '@/lib/settings';
import { withOwner } from '@/lib/route';

// Unified-interface Realtime session broker: the browser sends its WebRTC SDP
// offer; this server exchanges it for an OpenAI Realtime answer using the
// server-side OpenAI key (the key never reaches the browser). The session
// config carries the tools plus a snapshot of app state so the voice agent is
// the same "seeing" agent as the rest of the app.

const MAX_BODY_BYTES = 256 * 1024;
const RATE_WINDOW_MS = 60_000;
const RATE_LIMIT_DEFAULT = 6;
const STAGED_TTL_MS = 120_000;

// In-memory per-IP throttle. This is a localhost app that spends money per
// session, so a burst limit is enough; no table, no persistence needed.
const sessionHits = new Map<string, number[]>();
// The client stages its UI snapshot with a state-only POST just before it opens
// the session (it cannot put appState in the SDP body). Hold it per client for a
// short time so the session that follows is built from the real screen.
const stagedStates = new Map<string, { ui: UiState; at: number }>();

function clientKey(req: NextRequest): string {
  const forwarded = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  return (forwarded || req.headers.get('x-real-ip') || 'local').slice(0, 80);
}

function stateKey(req: NextRequest): string {
  return `${clientKey(req)}|${(req.headers.get('user-agent') ?? '').slice(0, 120)}`;
}

function stageState(req: NextRequest, ui: UiState): void {
  const now = Date.now();
  if (stagedStates.size > 256) {
    for (const [key, value] of stagedStates) {
      if (now - value.at > STAGED_TTL_MS) stagedStates.delete(key);
    }
  }
  stagedStates.set(stateKey(req), { ui, at: now });
}

function takeStagedState(req: NextRequest): UiState | null {
  // Deliberately NOT deleted: a reconnect re-uses the snapshot the user's last
  // start staged (the page overwrites it on every new start, and it expires).
  const hit = stagedStates.get(stateKey(req));
  return hit && Date.now() - hit.at < STAGED_TTL_MS ? hit.ui : null;
}

function rateLimit(): number {
  const raw = Number(process.env.VOICE_SESSION_RATE_LIMIT);
  return Number.isSafeInteger(raw) && raw > 0 ? raw : RATE_LIMIT_DEFAULT;
}

function throttled(key: string): boolean {
  const now = Date.now();
  if (sessionHits.size > 512) {
    for (const [k, stamps] of sessionHits) {
      if (!stamps.length || now - stamps[stamps.length - 1] > RATE_WINDOW_MS) sessionHits.delete(k);
    }
  }
  const recent = (sessionHits.get(key) ?? []).filter((ts) => now - ts < RATE_WINDOW_MS);
  if (recent.length >= rateLimit()) {
    sessionHits.set(key, recent);
    return true;
  }
  recent.push(now);
  sessionHits.set(key, recent);
  return false;
}

function sameOrigin(req: NextRequest): boolean {
  const site = req.headers.get('sec-fetch-site');
  if (site && site !== 'same-origin' && site !== 'none') return false;
  const origin = req.headers.get('origin');
  if (!origin) return true;
  try {
    const host = req.headers.get('host');
    return !host || new URL(origin).host === host;
  } catch {
    return false;
  }
}

// Accept only the fields UiState declares, with real types, so junk in the body
// cannot reach buildAppState. Missing/absent appState simply means "unknown".
function readAppState(value: unknown): UiState {
  let raw: unknown = value;
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch {
      return {};
    }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const src = raw as Record<string, unknown>;
  const ui: UiState = {};
  if (src.slots && typeof src.slots === 'object' && !Array.isArray(src.slots)) {
    const slots: Record<string, number> = {};
    for (const [slot, id] of Object.entries(src.slots as Record<string, unknown>).slice(0, 16)) {
      if (typeof id === 'number' && Number.isSafeInteger(id) && id > 0) slots[slot.slice(0, 32)] = id;
    }
    ui.slots = slots;
  }
  const id = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : null);
  if ('lookId' in src) ui.lookId = id(src.lookId);
  if ('videoId' in src) ui.videoId = id(src.videoId);
  if ('focusedItemId' in src) ui.focusedItemId = id(src.focusedItemId);
  if (typeof src.pickerSlot === 'string') ui.pickerSlot = src.pickerSlot.slice(0, 40);
  if (typeof src.aesthetic === 'string') ui.aesthetic = src.aesthetic.slice(0, 200);
  if (typeof src.background === 'string') ui.background = src.background.slice(0, 500);
  if (typeof src.zoom === 'number' && Number.isFinite(src.zoom)) ui.zoom = src.zoom;
  const stage = src.stage;
  if (stage === 'reference' || stage === 'fit' || stage === 'video') ui.stage = stage;
  return ui;
}

export const POST = withOwner(async function POST(req: NextRequest) {
  const t0 = Date.now();
  const key = cfg('OPENAI_API_KEY');
  if (!key) {
    return NextResponse.json({ error: 'OPENAI_API_KEY is not set on the server' }, { status: 503 });
  }
  if (!sameOrigin(req)) {
    return NextResponse.json({ error: 'Cross-origin voice sessions are not allowed' }, { status: 403 });
  }

  const contentType = (req.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (contentType !== 'application/sdp' && contentType !== 'application/json') {
    return NextResponse.json({ error: 'Content-Type must be application/sdp or application/json' }, { status: 415 });
  }
  const declaredLength = Number(req.headers.get('content-length') ?? 0);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
    return NextResponse.json({ error: 'Request body is too large' }, { status: 413 });
  }

  let sdp = '';
  let ui: UiState = {};
  try {
    const text = await req.text();
    if (text.length > MAX_BODY_BYTES) {
      return NextResponse.json({ error: 'Request body is too large' }, { status: 413 });
    }
    if (contentType === 'application/json') {
      const body = JSON.parse(text) as Record<string, unknown>;
      sdp = typeof body?.sdp === 'string' ? body.sdp : '';
      // The client POSTs { sdp, appState } so the agent knows what is actually
      // on screen; absent appState keeps the old "unknown state" behaviour.
      ui = readAppState(body?.appState);
    } else {
      sdp = text;
    }
  } catch {
    sdp = '';
  }
  if (!sdp.trim()) {
    // State-only POST: stage the snapshot for the session that starts next.
    if (Object.keys(ui).length) {
      stageState(req, ui);
      return NextResponse.json({ ok: true, staged: true });
    }
    return NextResponse.json({ error: 'SDP offer is required' }, { status: 400 });
  }
  // Only real sessions are throttled; staging a snapshot costs nothing.
  if (throttled(clientKey(req))) {
    return NextResponse.json({ error: 'Too many voice sessions - wait a minute, then try again.' }, { status: 429, headers: { 'Retry-After': '60' } });
  }
  // Prefer the snapshot sent with the SDP; otherwise use the one the client
  // staged moments earlier. Both are validated field by field.
  const staged = takeStagedState(req);
  if (!Object.keys(ui).length && staged) ui = staged;

  // ---- Build live app context from the snapshot the client sent. COMPACT for
  // voice: the closet is summarized (id + category + short description) and
  // details come from tools, so the instructions stay small and accurate.
  const { text: stateText } = buildAppState(ui, { compact: true });
  const stateIsKnown = Object.keys(ui).length > 0;
  const memory = loadMemory('default', 8);

  const memoryLines = memory.map((m) => `${m.role}: ${m.content}`).join('\n');

  const model = cfg('OPENAI_REALTIME_MODEL') || 'gpt-realtime-2.1';
  const voice = cfg('OPENAI_REALTIME_VOICE') || 'marin';
  const instructions = [
    'You are the stylist voice agent for a virtual-closet try-on app. You speak, you can SEE what is on screen, and you can CONTROL every part of the app with tools.',
    stateIsKnown
      ? 'You are given the live app state below, captured when this call connected — the main stage, the fit boxes, every closet item, every fit, every video, the background library, and the profile. Treat it as ground truth, and call get_app_state whenever the user switches view, before you comment on what is on screen, or after you make changes.'
      : 'The app state below could not be read from the screen at connect, so it may be incomplete. Call get_app_state before your first comment about what is on screen.',
    'You can do ANYTHING the app can: build fits, generate images, make videos, create and change backgrounds, search and import Pinterest, edit the closet, favorite/delete fits and videos, zoom the stage, and update the profile. When the user asks for a change, call the matching tool, then say what you did.',
    'The closet below is only a SHORT summary (id, category, a line of description). To see an item\'s full details or the individual garment pieces inside a photo, call get_item or list_garments; to FIND items call search_closet. To dress the person: use assign (whole photo as an item) or assign_garment (one specific piece, e.g. the trousers inside a full-outfit photo). Never guess an item id — look it up.',
    'set_background accepts ONLY "white", "original", or an image URL. A scene description is NOT resolved automatically: for a scene call generate_background(scene), or call search_background first and pass one of the returned URLs to set_background.',
    'Call look_at_screen before commenting on how something looks, and call get_app_state whenever you need to re-read the current state (for example after making changes).',
    'You keep durable notes about the user (listed in the state). When they tell you something lasting about themselves — a preference, a dislike, a measurement, or a style opinion — save it with the save_note tool. Keep notes short and factual.',
    'Distinguish OLD images from the NEW one: a fit is only "the new one" if its job just succeeded. The state lists the recent generation jobs (every fit shows the job that produced it) and any failures with their error text. If a job is still running or failed, the newest fit shown may be an OLD one — do not call it new. If something failed, say so plainly, explain the reason, and offer to retry with retry_fit / retry_video.',
    'Critique fits honestly: silhouette, proportions, colors, how the aesthetic suits their face/body/hair, concrete suggestions.',
    'MULTIPLE LOOKS / DO NOT WAIT: when the user asks for more than one look, do NOT stop after the first. generate only QUEUES a render (~1 minute) and returns immediately — never say you are waiting for an image. For each look: change the fit boxes (clear_fit, then assign / set_aesthetic / set_background) and call generate, then immediately go on to the next look. Renders cost money and are capped per session: queue only what is allowed, and if a tool is refused for the cap, relay the reason and ask the user to continue in a new request. After you have queued them all, tell the user how many are rendering; when a fit finishes you will be told and can look at it then.',
    stateText,
    `Recent conversation:\n${memoryLines || '(none)'}`,
    'Be concise (1-4 sentences per reply). Never invent items.',
  ].join('\n');

  const sessionConfig = JSON.stringify({
    type: 'realtime',
    model,
    output_modalities: ['audio'],
    max_output_tokens: 1024,
    audio: {
      input: { turn_detection: { type: 'server_vad', create_response: false, interrupt_response: true } },
      output: { voice },
    },
    instructions,
    tools: REALTIME_TOOLS,
    tool_choice: 'auto',
  });

  try {
    const fd = new FormData();
    fd.set('sdp', sdp);
    fd.set('session', sessionConfig);

    const r = await fetch('https://api.openai.com/v1/realtime/calls', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'OpenAI-Safety-Identifier': 'virtual-closet-user',
      },
      body: fd,
    });
    const text = await r.text();
    const ms = Date.now() - t0;
    logCall('realtime', 'session', { model, ms, ok: r.ok, detail: { status: r.status, stateKnown: stateIsKnown } });
    if (!r.ok) {
      log('voice', 'realtime_session_failed', { status: r.status, body: text.slice(0, 400) });
      return NextResponse.json({ error: `Realtime session failed (${r.status}): ${text.slice(0, 300)}` }, { status: r.status });
    }
    return new NextResponse(text, { status: 201, headers: { 'Content-Type': 'application/sdp' } });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logCall('realtime', 'session', { model, ms: Date.now() - t0, ok: false, error: msg });
    return NextResponse.json({ error: msg }, { status: 502 });
  }
});
