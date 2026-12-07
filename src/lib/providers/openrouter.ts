import fs from 'node:fs';
import { resolveFilePath } from '../storage';
import { smallDataUrl } from '../thumbs';
import { buildTryOnPrompt } from '../prompt';
import { logCall } from '../logger';
import type { TryOnInput, TryOnProvider, TryOnResult } from './types';
import { cfg } from '../settings';

const ENDPOINT = 'https://openrouter.ai/api/v1/images';
const MODELS_ENDPOINT = 'https://openrouter.ai/api/v1/images/models';
const DEFAULT_MODEL = 'bytedance-seed/seedream-5-0-pro';
const TIMEOUT_MS = 300000;

interface InputReference {
  type: 'image_url';
  image_url: { url: string };
}

interface Capabilities {
  aspectRatios?: string[];
  hasQuality: boolean;
  resolutions?: string[];
  hasSeed: boolean;
  inputReferencesMax: number;
}

const cache = new Map<string, Capabilities>();

// Test hook: clears the in-memory capabilities cache so tests can vary a model's
// advertised parameters between runs.
export function resetProviderCapabilitiesCache(): void {
  cache.clear();
}

async function getCapabilities(model: string): Promise<Capabilities> {
  const hit = cache.get(model);
  if (hit) return hit;

  const caps: Capabilities = { hasQuality: false, hasSeed: false, inputReferencesMax: 16 };
  const key = cfg('OPENROUTER_API_KEY');
  try {
    if (key) {
      const res = await fetch(`${MODELS_ENDPOINT}/${model}/endpoints`, {
        headers: { Authorization: `Bearer ${key}` },
      });
      if (res.ok) {
        const json = await res.json();
        const p = (json.endpoints?.[0]?.supported_parameters ?? {}) as Record<string, { values?: string[]; max?: number }>;
        if (Array.isArray(p.aspect_ratio?.values) && p.aspect_ratio!.values!.length) {
          caps.aspectRatios = p.aspect_ratio!.values!;
        }
        caps.hasQuality = 'quality' in p;
        if (Array.isArray(p.resolution?.values) && p.resolution!.values!.length) {
          caps.resolutions = p.resolution!.values!;
        }
        caps.hasSeed = 'seed' in p;
        if (typeof p.input_references?.max === 'number') caps.inputReferencesMax = p.input_references.max;
      }
    }
  } catch {
    // network hiccup: use safe defaults
  }
  cache.set(model, caps);
  return caps;
}

function fileExists(kind: 'uploads' | 'outputs', name: string): boolean {
  try {
    return fs.existsSync(resolveFilePath(kind, name));
  } catch {
    return false;
  }
}

function readAsDataUrl(kind: 'uploads' | 'outputs', name: string): string | null {
  return smallDataUrl(kind, name);
}

export function createOpenRouterProvider(): TryOnProvider {
  const model = cfg('OPENROUTER_IMAGE_MODEL') || DEFAULT_MODEL;

  async function doGenerate(input: TryOnInput, apiKey: string): Promise<TryOnResult> {
      const genStart = Date.now();
      const prompt = input.prompt || buildTryOnPrompt(input);
      const caps = await getCapabilities(model);

      // Reference photo first (if any), then each garment image. Cap to what the
      // model accepts; anything beyond the cap is still fully described in the
      // text prompt, so multi-garment outfits degrade gracefully instead of failing.
      const references: InputReference[] = [];
      let referenceIncluded = false;
      if (input.referenceImagePath && fileExists('uploads', input.referenceImagePath)) {
        const url = smallDataUrl('uploads', input.referenceImagePath, 768);
        if (url) {
          references.push({ type: 'image_url', image_url: { url } });
          referenceIncluded = true;
        }
      }
      for (const slot of input.slots) {
        const url = slot.imagePath ? smallDataUrl('uploads', slot.imagePath, 768) : null;
        if (url) references.push({ type: 'image_url', image_url: { url } });
      }
      const cap = Math.max(0, caps.inputReferencesMax);

      const body: Record<string, unknown> = { model, prompt };
      body.n = 1;
      if (caps.aspectRatios?.length) {
        if (caps.aspectRatios.includes('3:4')) body.aspect_ratio = '3:4';
        else if (caps.aspectRatios.includes('auto')) body.aspect_ratio = 'auto';
        else body.aspect_ratio = caps.aspectRatios[0];
      }
      if (caps.hasQuality) body.quality = 'high';
      if (caps.resolutions?.length) {
        if (caps.resolutions.includes('1K')) body.resolution = '1K';
        else body.resolution = caps.resolutions[0];
      }
      if (caps.hasSeed && input.seed != null) body.seed = input.seed;
      if (cap > 0 && references.length) body.input_references = references.slice(0, cap);

      const attemptController = new AbortController();
      const attemptTimer = setTimeout(() => attemptController.abort(), TIMEOUT_MS);
      let res: Response;
      try {
        res = await fetch(ENDPOINT, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
            'HTTP-Referer': 'http://localhost:3000',
            'X-OpenRouter-Title': 'Virtual Closet',
          },
          body: JSON.stringify(body),
          signal: attemptController.signal,
        });
      } finally {
        clearTimeout(attemptTimer);
      }

      if (!res.ok) {
        const text = await res.text();
        throw new Error(`OpenRouter image API request failed: HTTP ${res.status} - ${text.slice(0, 500)}`);
      }

      const json = (await res.json()) as {
            data: Array<{ b64_json: string; media_type?: string }>;
            usage?: { cost?: number };
            created?: number;
          };
      const first = json.data[0];
      if (!first) throw new Error('OpenRouter image API returned an empty data array');

      logCall('image', 'generate', {
            model,
            ms: Date.now() - genStart,
            ok: true,
            cost: json.usage?.cost,
            detail: { outfit: input.outfitName, slots: input.slots.length, refsSent: Math.min(references.length, cap) },
          });

      return {
            provider: 'openrouter',
            model,
            contentType: first.media_type || 'image/png',
            bytesBase64: first.b64_json,
            costUsd: json.usage?.cost,
            meta: {
              created: json.created,
              media_type: first.media_type,
              referenceIncluded,
              garmentCount: Math.max(0, references.length - (referenceIncluded ? 1 : 0)),
              totalReferencesSent: Math.min(references.length, cap),
            },
      }
  }

  return {
    name: 'openrouter',
    model,
    async generate(input: TryOnInput): Promise<TryOnResult> {
      const apiKey = cfg('OPENROUTER_API_KEY');
      if (!apiKey) {
        throw new Error('OPENROUTER_API_KEY is not set. Set it in your environment (e.g. .env.local).');
      }
      const genStart = Date.now();
      try {
        return await doGenerate(input, apiKey);
      } catch (err) {
        logCall('image', 'generate', {
          model,
          ms: Date.now() - genStart,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          detail: { outfit: input.outfitName, slots: input.slots.length },
        });
        throw err;
      }
    },
  };
}
