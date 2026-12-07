import { logCall } from './logger';
import type { TryOnInput } from './providers/types';
import { cfg } from './settings';

function promptModel(): string {
  return cfg('OPENROUTER_PROMPT_MODEL') || 'deepseek/deepseek-v4-flash-vision-exp';
}

interface AgentResult {
  prompt: string;
  agent: boolean;
  costUsd: number | null;
}

// LLM agent: given the full closet context (tags, notes, descriptions, body
// profile, aesthetic) it produces a single strong image-generation prompt that
// stays grounded in the actual items. Failures are surfaced instead of silently
// substituting a different prompt path.
export async function agentTryOnPrompt(input: TryOnInput): Promise<AgentResult> {
  const key = cfg('OPENROUTER_API_KEY');
  if (!key) throw new Error('OPENROUTER_API_KEY is not configured; prompt generation did not run.');

  const itemLines = input.slots
    .map((s, i) => {
      if (s.slot === 'background') {
        return `- Item ${i + 1} — BACKGROUND SCENE: this image is the new background. Place the person in it with natural lighting/shadows; it is not clothing.`;
      }
      if (s.slot === 'wholefit') {
        const bits = [`Item ${i + 1} — WHOLE OUTFIT: this single image shows the COMPLETE outfit worn together (top, bottom, footwear, accessories)`];
        if (s.colors) bits.push(`color: ${s.colors}`);
        if (s.material) bits.push(`material: ${s.material}`);
        if (s.description) bits.push(`description: ${s.description}`);
        return `- ${bits.join(', ')}`;
      }
      const bits = [`Item ${i + 1} — BODY PART "${s.slot}" (${s.category})`];
      if (s.colors) bits.push(`color: ${s.colors}`);
      if (s.material) bits.push(`material: ${s.material}`);
      if (s.notes) bits.push(`notes: ${s.notes}`);
      if (s.description) bits.push(`description: ${s.description}`);
      return `- ${bits.join(', ')}`;
    })
    .join('\n');

  const bodyBits: string[] = [];
  if (input.bodyProfile.heightCm) bodyBits.push(`${input.bodyProfile.heightCm} cm tall`);
  if (input.bodyProfile.weightKg) bodyBits.push(`around ${input.bodyProfile.weightKg} kg`);
  if (input.bodyProfile.build) bodyBits.push(input.bodyProfile.build);
  if (input.bodyProfile.fitPrefs) bodyBits.push(`fit preference: ${input.bodyProfile.fitPrefs}`);

  const system = [
    'You are a virtual try-on image prompt engineer.',
    'The image model receives reference images in this exact order: IMAGE 1 is the original photo of the user (the person). IMAGES 2..N are garment/product photos, one per item, in the order listed.',
    'The goal: keep IMAGE 1 as the base — the SAME person, face, head, hair, skin tone, body shape, pose, and framing — and dress them in the clothing taken from the garment photos.',
    'IMPORTANT: the garment photos (images 2..N) often show OTHER models wearing the clothes, in shops or other scenes. You must completely ignore those people, their faces, their bodies, and their backgrounds. Extract ONLY the clothing.',
    'You are given the garment items with their colors, materials, notes, and visual descriptions, plus a body profile and target aesthetic.',
    'Write ONE image-generation prompt that composites ALL of the garments from images 2..N onto the person in image 1.',
    'Rules:',
    '- IMAGE 1 is the ONLY source of the person. Reproduce that exact person, unchanged: face, hair, skin tone, age, body proportions. Do not invent or substitute a different person.',
    '- Take ONLY the clothing (fit, color, fabric, pattern, shape) from images 2..N. Never copy any person, face, body, or background from those images.',
    '- Replace the ENTIRE outfit: the person must end up wearing ONLY the garments provided (images 2..N). Remove any clothing visible on the person in IMAGE 1 that is not one of those garments, so nothing the user did not select remains.',
    '- When an item is labeled "BACKGROUND SCENE", that image is the backdrop — place the person in it, never treat it as clothing.',
    '- When an item is labeled "WHOLE OUTFIT", that single image contains the entire completed outfit (top, bottom, footwear, accessories) worn together: extract EVERY article and dress the person in the full combination exactly as shown, item for item. Do not drop any piece.',
    '- When items are labeled by BODY PART, EVERY item must appear on the person, each worn on its labeled part (shirt=upper body top, pants=legs, shoes=feet, outerwear=over the top, hat=head, etc.). Each image maps to the body part named next to it. Do not omit or swap any item.',
    '- Use every detail above (colors, materials, descriptions) so the model renders the exact garments on the person.',
    '- Do not invent extra logos, text, or garments - no belt, jewellery, hat, or accessory that is not in the garment images.',
    '- Output ONLY the prompt, no markdown, no quotes, no preamble.',
  ].join('\n');

  const user = [
    `Outfit name: ${input.outfitName}`,
    input.aesthetic ? `Target aesthetic: ${input.aesthetic}` : '',
    bodyBits.length ? `Body profile of the person: ${bodyBits.join(', ')}` : '',
    'Image order: IMAGE 1 = the person (keep exactly). IMAGES 2..N = garments (take only the clothing).',
    'Garments (in the same order as they appear after image 1):',
    itemLines,
    '',
    'Write the try-on image generation prompt now.',
  ]
    .filter(Boolean)
    .join('\n');

  const t0 = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  try {
    const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
        'HTTP-Referer': 'http://localhost:3000',
        'X-OpenRouter-Title': 'Virtual Closet',
      },
      body: JSON.stringify({
        model: promptModel(),
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        temperature: 0.5,
        max_tokens: 2000,
        // The configured model is a reasoning model: with a small max_tokens it
        // spends the whole budget on hidden reasoning and returns empty content
        // (finish_reason "length"), which made every try-on fail. This step needs
        // no reasoning, so disable it and leave headroom for the prompt itself.
        reasoning: { enabled: false },
      }),
    });
    if (!res.ok) {
      const txt = (await res.text()).slice(0, 200);
      logCall('prompt', 'build', { model: promptModel(), ms: Date.now() - t0, ok: false, error: `HTTP ${res.status}: ${txt}` });
      throw new Error(`Prompt generation failed (${res.status}): ${txt}`);
    }
    const data = await res.json();
    const content = data?.choices?.[0]?.message?.content;
    const costUsd = typeof data?.usage?.cost === 'number' && Number.isFinite(data.usage.cost) ? data.usage.cost : null;
    // Validate BEFORE writing a success record, so an empty completion is never
    // logged as ok and then thrown.
    if (!content || typeof content !== 'string' || content.trim().length < 30) {
      logCall('prompt', 'build', { model: promptModel(), ms: Date.now() - t0, ok: false, error: 'empty completion' });
      throw new Error('Prompt generation returned an empty or incomplete result.');
    }
    logCall('prompt', 'build', { model: promptModel(), ms: Date.now() - t0, ok: true, cost: costUsd ?? undefined });
    return { prompt: content.trim(), agent: true, costUsd };
  } finally {
    clearTimeout(timer);
  }
}
