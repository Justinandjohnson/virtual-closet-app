// Single source of truth for everything the agent can DO. Both surfaces derive
// from this list:
//   - the text agent (DeepSeek) gets it rendered as prompt docs (agentActionDocs)
//   - the voice agent (OpenAI Realtime) gets it rendered as function tools
//     (realtimeTools)
// and the client dispatches the same camelCase action objects for both.
//
// Keeping one definition means the two agents can never drift: adding an action
// here makes it available to voice and text at once.

export const SLOTS = ['shirt', 'outerwear', 'pants', 'shoes', 'hat', 'watch', 'accessory', 'other'] as const;

export interface ActionParam {
  name: string; // camelCase
  type: 'string' | 'number' | 'boolean';
  description: string;
  enum?: readonly string[];
  required?: boolean;
}

export interface ActionDef {
  type: string; // camelCase action type
  description: string;
  params: ActionParam[];
  /** Not a mutating app action; handled specially by the voice client. */
  voiceOnly?: boolean;
}

export const AGENT_ACTIONS: ActionDef[] = [
  // ---- Stage / view -------------------------------------------------------
  {
    type: 'selectFit',
    description: 'Show a generated fit (photo try-on) on the main stage.',
    params: [{ name: 'lookId', type: 'number', description: 'id of the fit to show', required: true }],
  },
  {
    type: 'selectVideo',
    description: 'Show a generated video on the main stage so it can be played.',
    params: [{ name: 'videoId', type: 'number', description: 'id of the video to show', required: true }],
  },
  { type: 'showReference', description: 'Return the main stage to the person’s original photo.', params: [] },
  {
    type: 'setZoom',
    description: 'Zoom the main stage in, out, or back to normal.',
    params: [{ name: 'mode', type: 'string', description: 'zoom direction', enum: ['in', 'out', 'reset'] as const, required: true }],
  },

  // ---- Fit building -------------------------------------------------------
  {
    type: 'assign',
    description: 'Put an owned closet item into a body slot of the fit.',
    params: [
      { name: 'slot', type: 'string', description: 'body slot', enum: SLOTS, required: true },
      { name: 'itemId', type: 'number', description: 'closet item id', required: true },
    ],
  },
  {
    type: 'assignGarment',
    description:
      'Put ONE specific garment from a decomposed closet image into a body slot — e.g. the trousers inside a full-outfit photo. Use the garmentId shown in that item\'s breakdown (pieces). This sends the garment crop to the model instead of the whole photo.',
    params: [
      { name: 'itemId', type: 'number', description: 'closet item (image) id', required: true },
      { name: 'garmentId', type: 'string', description: 'garment id inside that item, e.g. "g2"', required: true },
      { name: 'slot', type: 'string', description: 'body slot', enum: SLOTS, required: true },
    ],
  },
  {
    type: 'retagItem',
    description: 'Re-run the AI breakdown/tagging for a closet item (use when its tags or breakdown look wrong, or it has none yet).',
    params: [{ name: 'itemId', type: 'number', description: 'closet item id', required: true }],
  },
  {
    type: 'clearSlot',
    description: 'Remove whatever is in one body slot of the fit.',
    params: [{ name: 'slot', type: 'string', description: 'body slot', enum: SLOTS, required: true }],
  },
  { type: 'clearFit', description: 'Empty every fit slot.', params: [] },
  {
    type: 'wholeFit',
    description: 'Use one closet photo as the entire outfit (all clothes in that image) and queue a try-on from it. Returns immediately — do NOT wait for the render.',
    params: [{ name: 'itemId', type: 'number', description: 'closet item id to use as the whole outfit', required: true }],
  },
  { type: 'generate', description: 'Queue a try-on IMAGE from the current fit boxes, aesthetic, and background. It renders in the background (~1 minute) and this returns IMMEDIATELY — never wait for it. To make several looks, change the boxes (or clearFit) and call generate again right away; each call queues its own render in order.', params: [] },
  {
    type: 'setAesthetic',
    description: 'Change the aesthetic/style used for the next generation.',
    params: [{ name: 'value', type: 'string', description: 'short style phrase, e.g. "old money", "streetwear"', required: true }],
  },
  {
    type: 'favorite',
    description: 'Mark or unmark a fit as a favorite.',
    params: [
      { name: 'lookId', type: 'number', description: 'id of the fit', required: true },
      { name: 'value', type: 'boolean', description: 'true to favorite, false to unfavorite', required: true },
    ],
  },

  // ---- Closet -------------------------------------------------------------
  {
    type: 'deleteFit',
    description: 'Remove a generated fit and its dependent videos.',
    params: [{ name: 'lookId', type: 'number', description: 'id of the fit', required: true }],
  },
  {
    type: 'deleteItem',
    description: 'Remove an item from the closet.',
    params: [{ name: 'itemId', type: 'number', description: 'closet item id', required: true }],
  },
  {
    type: 'importUrl',
    description: 'Import an image from a URL into the closet (or, only if asked, set it as the person photo).',
    params: [
      { name: 'url', type: 'string', description: 'http(s) image URL', required: true },
      { name: 'kind', type: 'string', description: 'import as a closet item or as the person photo', enum: ['item', 'reference'] as const },
      { name: 'replace', type: 'boolean', description: 'when kind is reference and one already exists, replace the person photo (only if the user explicitly asked)' },
    ],
  },
  {
    type: 'importPinterest',
    description: 'Search Pinterest for clothing images and import them into the closet.',
    params: [{ name: 'query', type: 'string', description: 'short search query', required: true }],
  },

  // ---- Background ---------------------------------------------------------
  {
    type: 'searchBackground',
    description: 'Search Pinterest for background scene images and show them as options.',
    params: [{ name: 'query', type: 'string', description: 'scene description', required: true }],
  },
  {
    type: 'setBackground',
    description:
      'Set the background used for the next fit. The value MUST be exactly "white", "original", or an image URL (http(s)://… or /api/files/…). A scene description is NOT accepted and does not resolve automatically: to get a scene, call searchBackground(query) and then setBackground with one of the returned URLs, or call generateBackground(scene) which creates and applies it in one step.',
    params: [{ name: 'value', type: 'string', description: '"white", "original", or an image URL (never a scene description)', required: true }],
  },
  {
    type: 'generateBackground',
    description: 'AI-generate a background scene and place the person into it.',
    params: [{ name: 'scene', type: 'string', description: 'scene description, e.g. "Paris rooftop at sunset"', required: true }],
  },
  {
    type: 'deleteBackground',
    description: 'Remove a saved background from the library.',
    params: [{ name: 'id', type: 'number', description: 'background asset id', required: true }],
  },

  // ---- Video --------------------------------------------------------------
  {
    type: 'makeVideo',
    description: 'Generate a short animation video from a fit. Defaults to the fit currently on screen.',
    params: [{ name: 'lookId', type: 'number', description: 'fit id to animate (optional; defaults to the fit on screen)' }],
  },
  {
    type: 'deleteVideo',
    description: 'Remove a generated video.',
    params: [{ name: 'videoId', type: 'number', description: 'video id', required: true }],
  },

  // ---- Recovery / retry ---------------------------------------------------
  {
    type: 'retryFit',
    description:
      'Re-run a try-on generation that failed (use the job id from the failures list). Regenerates from the same outfit.',
    params: [{ name: 'jobId', type: 'number', description: 'id of the failed fit job', required: true }],
  },
  {
    type: 'retryVideo',
    description: 'Re-run a video generation that failed.',
    params: [{ name: 'videoId', type: 'number', description: 'id of the failed video', required: true }],
  },

  // ---- Profile ------------------------------------------------------------
  {
    type: 'setProfile',
    description: 'Update the user’s body profile used for try-on fidelity.',
    params: [
      { name: 'heightCm', type: 'number', description: 'height in cm' },
      { name: 'weightKg', type: 'number', description: 'weight in kg' },
      { name: 'build', type: 'string', description: 'build, e.g. slim, athletic, broad' },
      { name: 'fitPrefs', type: 'string', description: 'fit preference, e.g. regular, slim, oversized' },
    ],
  },

  // ---- Notes about the user ----------------------------------------------
  {
    type: 'saveNote',
    description:
      'Save a durable note about the user — a preference, measurement, style opinion, dislike, or anything worth remembering across sessions (e.g. "prefers slim fits", "hates brown"). Use this whenever the user tells you something lasting about themselves.',
    params: [{ name: 'content', type: 'string', description: 'the note, one short sentence', required: true }],
  },
  {
    type: 'deleteNote',
    description: 'Delete a saved note about the user by its id.',
    params: [{ name: 'noteId', type: 'number', description: 'id of the note to delete', required: true }],
  },

  // ---- Voice-only: senses ------------------------------------------------
  {
    type: 'getAppState',
    description:
      'Re-read the FULL current state of the app (screen, fit boxes, closet, fits, videos, backgrounds, profile). Call this after making changes, or whenever you need to see exactly what is there now.',
    params: [],
    voiceOnly: true,
  },
  {
    type: 'lookAtScreen',
    description:
      'Look at what is currently on screen (the person photo and the fit or video being viewed) so you can critique it. Call this before commenting on how something looks.',
    params: [],
    voiceOnly: true,
  },
  {
    type: 'searchCloset',
    description: 'Search the closet by text (category, color, material, garment description) when the item is not in the current index. Returns matching items with their ids.',
    params: [{ name: 'query', type: 'string', description: 'search text, e.g. "brown leather boots"', required: true }],
    voiceOnly: true,
  },
  {
    type: 'getItem',
    description: "Get one closet item's details and its garment breakdown (place pieces g1,g2,…).",
    params: [{ name: 'itemId', type: 'number', description: 'closet item id', required: true }],
    voiceOnly: true,
  },
  {
    type: 'listGarments',
    description: "List the individual garment pieces inside one closet image (so you can wear a specific piece via assignGarment).",
    params: [{ name: 'itemId', type: 'number', description: 'closet item id', required: true }],
    voiceOnly: true,
  },
];

function snake(name: string): string {
  return name.replace(/[A-Z]/g, (c) => '_' + c.toLowerCase());
}

/** Prompt text (bullet lines) describing every action, for the text agent. */
export function agentActionDocs(): string {
  return AGENT_ACTIONS.filter((a) => !a.voiceOnly)
    .map((a) => {
      const shape = a.params.length
        ? `{${a.params.map((p) => `"${p.name}":${p.type === 'number' ? '<number>' : p.type === 'boolean' ? '<bool>' : '<string>'}`).join(',')}}`
        : '{}';
      const extra = a.params.some((p) => p.enum) ? ` (${a.params.filter((p) => p.enum).map((p) => `${p.name}: ${p.enum!.join('|')}`).join('; ')})` : '';
      return `- {"type":"${a.type}", ...}${a.params.length ? '' : ''} ${a.description} Args: ${shape}${extra}`;
    })
    .join('\n');
}

interface ToolParam {
  type: string;
  description: string;
  enum?: readonly string[];
}

/** Action types that cost money (a paid render or a paid vision/LLM call). */
export const PAID_ACTION_TYPES: readonly string[] = ['generate', 'makeVideo', 'generateBackground', 'retagItem'];

export function isPaidAction(type: string): boolean {
  return PAID_ACTION_TYPES.includes(type);
}

/** Refuse a scene description as a background value — the client only accepts
 *  "white", "original", or an image URL (see the setBackground description). */
export function isBackgroundSelection(value: string): boolean {
  const v = value.trim();
  return v === 'white' || v === 'original' || /^https?:\/\//i.test(v) || v.startsWith('/api/files/');
}

/** OpenAI Realtime function-tool definitions, generated from the same spec. */
export function realtimeTools(): Array<Record<string, unknown>> {
  return AGENT_ACTIONS.map((a) => {
    const properties: Record<string, ToolParam> = {};
    const required: string[] = [];
    for (const p of a.params) {
      const prop: ToolParam = { type: p.type, description: p.description };
      if (p.enum) prop.enum = p.enum;
      properties[snake(p.name)] = prop;
      if (p.required) required.push(snake(p.name));
    }
    return {
      type: 'function',
      name: snake(a.type),
      description: a.description,
      parameters: { type: 'object', properties, ...(required.length ? { required } : {}) },
    };
  });
}

/** All tool names (snake) that the voice client should recognise. */
export const REALTIME_TOOL_NAMES = new Set(AGENT_ACTIONS.map((a) => snake(a.type)));

/** Snake-case names of the paid tools, so the voice session can count them. */
export const REALTIME_PAID_TOOL_NAMES = new Set(AGENT_ACTIONS.filter((a) => isPaidAction(a.type)).map((a) => snake(a.type)));
