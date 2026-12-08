import { getDb } from './db';
import { currentOwner } from './owner';
import { readFile, mimeForName } from './storage';
import { logCall } from './logger';
import { cfg } from './settings';

const ALLOWED = new Set(['shirt', 'pants', 'shoes', 'watch', 'hat', 'outerwear', 'accessory', 'other']);

function extractJson(text: string): { category?: string; colors?: string; material?: string; description?: string } | null {
  let cleaned = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  try {
    return JSON.parse(cleaned) as { category?: string; colors?: string; material?: string; description?: string };
  } catch {
    // fall back to first { ... } block
  }
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(text.slice(start, end + 1)) as { category?: string; colors?: string; material?: string; description?: string };
    } catch {
      return null;
    }
  }
  return null;
}

export async function autoTagItem(itemId: number): Promise<void> {
  const db = getDb();
  const fail = (message: string) => {
    db.prepare("UPDATE closet_item SET tag_status = 'failed', tag_error = ?, confidence = NULL WHERE id = ? AND owner_id = ?").run(message.slice(0, 500), itemId, currentOwner());
  };
  const row = db.prepare('SELECT image_path FROM closet_item WHERE id = ? AND owner_id = ?').get(itemId, currentOwner()) as
    | { image_path: string }
    | undefined;
  if (!row) return;

  const key = cfg('OPENROUTER_API_KEY');
  if (!key) {
    fail('OPENROUTER_API_KEY is not configured; automatic tagging did not run.');
    return;
  }
  const model = cfg('OPENROUTER_VISION_MODEL') || 'deepseek/deepseek-v4-flash-vision-exp';

  let buf: Buffer;
  try {
    buf = readFile('uploads', row.image_path);
  } catch {
    fail('The uploaded image could not be read for tagging.');
    return;
  }
  const dataUrl = `data:${mimeForName(row.image_path)};base64,${buf.toString('base64')}`;

  try {
    db.prepare("UPDATE closet_item SET tag_status = 'running', tag_error = NULL WHERE id = ? AND owner_id = ?").run(itemId, currentOwner());
    const t0 = Date.now();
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
          {
            role: 'system',
            content:
              'You analyze a single clothing item photo for a virtual closet. Return STRICT JSON, no markdown: {"category":"shirt|pants|shoes|watch|hat|outerwear|accessory|other","colors":"short comma-separated list or empty","material":"short word or empty","description":"a precise 1-2 sentence description of the garment: style, fit, pattern, detailing, and any distinguishing features, from the photo only, no invented brand names"}.',
          },
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Classify this item.' },
              { type: 'image_url', image_url: { url: dataUrl } },
            ],
          },
        ],
        response_format: { type: 'json_object' },
        temperature: 0.1,
      }),
    });
    if (!res.ok) {
      logCall('vision', 'tag', { model, ms: Date.now() - t0, ok: false, error: `HTTP ${res.status}` });
      throw new Error(`Tagging provider returned HTTP ${res.status}.`);
    }
    const data = await res.json();
    const content = data?.choices?.[0]?.message?.content;
    logCall('vision', 'tag', { model, ms: Date.now() - t0, ok: true });
    if (!content) throw new Error('Tagging provider returned no result.');
    const parsed = extractJson(content);
    if (!parsed) throw new Error('Tagging provider returned an unreadable result.');
    if (!parsed.category || !ALLOWED.has(parsed.category)) throw new Error('Tagging provider returned an invalid category.');
    db.prepare("UPDATE closet_item SET category = ?, colors = ?, material = ?, description = ?, confidence = 1, tag_status = 'succeeded', tag_error = NULL WHERE id = ? AND owner_id = ?").run(
      parsed.category,
      String(parsed.colors || '').slice(0, 200),
      String(parsed.material || '').slice(0, 200),
      String(parsed.description || '').slice(0, 500),
      itemId,
      currentOwner()
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logCall('vision', 'tag', { model, ok: false, error: message.slice(0, 300) });
    fail(message);
  }
}
