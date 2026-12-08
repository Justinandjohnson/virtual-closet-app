import { getDb, LOCAL_OWNER } from './db';
import { currentOwner } from './owner';
import { storedKey } from './wallet';

// Runtime-editable AI configuration.
//
// Values saved from the app UI live in the `app_setting` table and win over the
// process environment, which in turn wins over the built-in module default.
// Everything that talks to a model resolves its key/model through cfg() at call
// time, so a change in the settings panel takes effect on the next request
// without restarting the server.

export interface SettingSpec {
  key: string;
  label: string;
  group: 'keys' | 'models' | 'video';
  type: 'secret' | 'text' | 'number';
  hint?: string;
}

export const AI_SETTINGS: SettingSpec[] = [
  {
    key: 'OPENROUTER_API_KEY',
    label: 'OpenRouter API key',
    group: 'keys',
    type: 'secret',
    hint: 'One key covers tagging, try-on, garment splitting, stylist, agent and video.',
  },
  {
    key: 'OPENAI_API_KEY',
    label: 'OpenAI API key',
    group: 'keys',
    type: 'secret',
    hint: 'Only needed for the realtime voice agent.',
  },
  {
    key: 'OPENROUTER_VISION_MODEL',
    label: 'Auto-tag model (reads garment photos)',
    group: 'models',
    type: 'text',
  },
  {
    key: 'OPENROUTER_DECOMPOSE_MODEL',
    label: 'Garment split model (bounding boxes)',
    group: 'models',
    type: 'text',
  },
  {
    key: 'OPENROUTER_IMAGE_MODEL',
    label: 'Try-on image model',
    group: 'models',
    type: 'text',
    hint: 'Must accept input references (image-to-image).',
  },
  {
    key: 'OPENROUTER_PROMPT_MODEL',
    label: 'Try-on prompt writer',
    group: 'models',
    type: 'text',
    hint: 'A reasoning model needs reasoning disabled and a generous token budget.',
  },
  {
    key: 'OPENROUTER_STYLIST_MODEL',
    label: 'Stylist model',
    group: 'models',
    type: 'text',
  },
  {
    key: 'OPENROUTER_AGENT_MODEL',
    label: 'Chat agent model',
    group: 'models',
    type: 'text',
  },
  {
    key: 'OPENROUTER_VIDEO_MODEL',
    label: 'Video model',
    group: 'video',
    type: 'text',
    hint: 'Must exist on OpenRouter’s video models list (e.g. google/veo-3.1-lite).',
  },
  {
    key: 'OPENROUTER_VIDEO_DURATION',
    label: 'Video duration (seconds)',
    group: 'video',
    type: 'number',
    hint: 'veo-3.1-lite supports 4, 6 or 8.',
  },
  {
    key: 'OPENROUTER_VIDEO_RESOLUTION',
    label: 'Video resolution',
    group: 'video',
    type: 'text',
    hint: 'e.g. 720p or 1080p.',
  },
  {
    key: 'OPENAI_REALTIME_MODEL',
    label: 'Realtime voice model',
    group: 'models',
    type: 'text',
  },
  {
    key: 'OPENAI_REALTIME_VOICE',
    label: 'Realtime voice',
    group: 'models',
    type: 'text',
  },
];

const SPEC_BY_KEY = new Map(AI_SETTINGS.map((s) => [s.key, s]));

let stmt: { get: (k: string) => { value: string } | undefined } | null = null;

function readSaved(key: string): string | null {
  if (!stmt) {
    const db = getDb();
    const prepared = db.prepare('SELECT value FROM app_setting WHERE key = ?');
    stmt = prepared as unknown as { get: (k: string) => { value: string } | undefined };
  }
  const row = stmt.get(key);
  if (!row) return null;
  return row.value;
}

/** Saved value → environment → fallback. Never throws for a missing setting. */
export function cfg(key: string, fallback = ''): string {
  // In hosted mode the OpenRouter key belongs to the account, not the machine:
  // each account's free credit is a real, limited key issued to them. A signed-in
  // owner therefore overrides the machine-wide key entirely. Desktop (owner
  // 'local') falls through to the saved/env value exactly as before.
  if (key === 'OPENROUTER_API_KEY') {
    const owner = currentOwner();
    if (owner !== LOCAL_OWNER) {
      // No fallback to the machine key: in hosted mode that key is the
      // operator's money, and an account without a wallet must fail loudly
      // rather than quietly spend it.
      return storedKey(owner) ?? fallback;
    }
  }
  const saved = readSaved(key);
  if (saved !== null && saved !== '') return saved;
  const env = process.env[key];
  if (env !== undefined && env !== '') return env;
  return fallback;
}

function mask(value: string): string {
  if (!value) return '';
  if (value.length <= 4) return '••••';
  return `••••${value.slice(-4)}`;
}

export interface SettingsPayload {
  settings: Array<{
    key: string;
    label: string;
    group: string;
    type: string;
    hint?: string;
    value: string;
    source: 'saved' | 'env' | 'default';
    isSet: boolean;
  }>;
}

export function readSettings(): SettingsPayload {
  const db = getDb();
  const savedRows = db.prepare('SELECT key, value FROM app_setting').all() as Array<{ key: string; value: string }>;
  const saved = new Map(savedRows.map((r) => [r.key, r.value]));

  const settings = AI_SETTINGS.map((spec) => {
    const savedValue = saved.get(spec.key);
    const envValue = process.env[spec.key];
    let value = '';
    let source: 'saved' | 'env' | 'default' = 'default';
    if (savedValue !== undefined && savedValue !== '') {
      value = savedValue;
      source = 'saved';
    } else if (envValue !== undefined && envValue !== '') {
      value = envValue;
      source = 'env';
    }
    const isSet = spec.type === 'secret' ? Boolean(value) : Boolean(value);
    if (spec.type === 'secret') {
      return {
        key: spec.key,
        label: spec.label,
        group: spec.group,
        type: spec.type,
        hint: spec.hint,
        value: mask(value),
        source,
        isSet,
      };
    }
    return {
      key: spec.key,
      label: spec.label,
      group: spec.group,
      type: spec.type,
      hint: spec.hint,
      value,
      source,
      isSet,
    };
  });

  return { settings };
}

export function writeSettings(values: Record<string, unknown>): SettingsPayload {
  const db = getDb();
  const upsert = db.prepare(
    `INSERT INTO app_setting (key, value, updated_at) VALUES (?, ?, datetime('now'))
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`
  );
  const remove = db.prepare('DELETE FROM app_setting WHERE key = ?');

  for (const [key, raw] of Object.entries(values)) {
    const spec = SPEC_BY_KEY.get(key);
    if (!spec) continue;
    const value = typeof raw === 'string' ? raw.trim() : raw == null ? '' : String(raw).trim();
    if (value === '') {
      remove.run(key);
      continue;
    }
    if (spec.type === 'number' && !/^\d+$/.test(value)) {
      throw new Error(`${spec.label} must be a whole number.`);
    }
    if (spec.type === 'text' && /\s/.test(value)) {
      throw new Error(`${spec.label} must be a model slug with no spaces.`);
    }
    upsert.run(key, value);
  }

  return readSettings();
}
