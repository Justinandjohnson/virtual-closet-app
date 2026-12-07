import type { MissingItem, StylistProvider, StylistRequest, StylistSuggestion } from './types';
import { cfg } from '../settings';

interface LlmSuggestion {
  name: string;
  slots?: Record<string, number | string>;
  missing_items?: { slot: string; suggestion: string }[];
  reasoning?: string;
}

interface LlmResponse {
  suggestions: LlmSuggestion[];
}

export function createOpenRouterStylistProvider(): StylistProvider {
  const model = cfg('OPENROUTER_STYLIST_MODEL') || 'deepseek/deepseek-v4-flash-vision-exp';
  const name = 'openrouter';

  return {
    name,
    model,
    async suggest(request: StylistRequest): Promise<StylistSuggestion[]> {
      const key = cfg('OPENROUTER_API_KEY');
      if (!key) throw new Error('OPENROUTER_API_KEY is not set');

      const owned = new Map<number, { id: number; category: string }>();
      for (const it of request.items) owned.set(it.id, { id: it.id, category: it.category });

      const inventory = request.items
        .map((it) => {
          const bits = [`#${it.id}`, it.category];
          if (it.colors) bits.push(it.colors);
          if (it.material) bits.push(it.material);
          if (it.description) bits.push(`(${it.description})`);
          if (it.notes) bits.push(`notes: ${it.notes}`);
          return bits.join(' ');
        })
        .join('\n');

      const profileBits: string[] = [];
      if (request.bodyProfile.heightCm) profileBits.push(`${request.bodyProfile.heightCm}cm`);
      if (request.bodyProfile.weightKg) profileBits.push(`${request.bodyProfile.weightKg}kg`);
      if (request.bodyProfile.build) profileBits.push(request.bodyProfile.build);
      if (request.bodyProfile.fitPrefs) profileBits.push(`fit: ${request.bodyProfile.fitPrefs}`);
      const profile = profileBits.length ? `Body profile: ${profileBits.join(', ')}.` : '';

      const system = [
        'You are a precise fashion stylist assistant.',
        'You may ONLY reference closet items by their exact numeric ID (the "#123" tokens). Never invent or imply items that are not in the provided closet.',
        'For each look, put the chosen item IDs in "slots" using their body-slot name as the key (shirt, pants, shoes, watch, hat, outerwear, accessory, other).',
        'If a required slot for a complete look is not owned, list it under "missing_items" as a shopping gap suggestion. Never pretend a missing item is owned.',
        'Give a short "reasoning" explaining why the items fit the requested aesthetic, considering color, silhouette, and body profile.',
        'Return ONLY strict JSON with no markdown and no prose around it, in exactly this shape:',
        '{"suggestions":[{"name":"look name","slots":{"shirt":123},"missing_items":[{"slot":"shoes","suggestion":"..."}],"reasoning":"..."}]}',
      ].join(' ');

      const user = [
        `Aesthetic: ${request.aesthetic}`,
        profile,
        'My closet:',
        inventory,
        'Now suggest up to 3 outfits in strict JSON.',
      ]
        .filter(Boolean)
        .join('\n');

      const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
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
          temperature: 0.6,
        }),
      });
      if (!res.ok) {
        const text = (await res.text()).slice(0, 500);
        throw new Error(`stylist request failed (${res.status}): ${text}`);
      }
      const data = await res.json();
      const content = data?.choices?.[0]?.message?.content;
      if (!content) throw new Error('stylist returned empty response');

      let parsed: LlmResponse;
      try {
        parsed = JSON.parse(content) as LlmResponse;
      } catch {
        throw new Error('stylist returned malformed JSON');
      }
      if (!Array.isArray(parsed.suggestions)) throw new Error('stylist returned no suggestions array');

      return parsed.suggestions
        .filter((s) => s && typeof s.name === 'string')
        .map((s): StylistSuggestion => {
          const slots: Record<string, number> = {};
          for (const [slot, val] of Object.entries(s.slots || {})) {
            const id = Number(val);
            if (Number.isInteger(id) && owned.has(id)) slots[slot] = id;
          }
          const ownedItemIds = Object.values(slots).filter((id, i, arr) => arr.indexOf(id) === i);
          const missingItems: MissingItem[] = Array.isArray(s.missing_items)
            ? s.missing_items
                .filter((m) => m && typeof m.slot === 'string' && typeof m.suggestion === 'string')
                .map((m) => ({ slot: m.slot, suggestion: m.suggestion }))
            : [];
          return {
            recipe: { name: s.name, aesthetic: request.aesthetic, slots },
            ownedItemIds,
            missingItems,
            reasoning: typeof s.reasoning === 'string' ? s.reasoning : '',
          };
        });
    },
  };
}