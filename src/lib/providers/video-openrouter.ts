import { readFile, mimeForName } from '../storage';
import type { VideoGenerationProvider, VideoTryOnInput, VideoTryOnResult } from './types';
import { cfg } from '../settings';

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

// Cache each model's supported durations/resolutions so we never send an
// unsupported duration (which the API rejects with a 400).
const capsCache = new Map<string, { durations: number[]; resolutions: string[] }>();

async function getVideoCaps(model: string, key: string): Promise<{ durations: number[]; resolutions: string[] }> {
  const hit = capsCache.get(model);
  if (hit) return hit;
  let caps: { durations: number[]; resolutions: string[] } = { durations: [], resolutions: [] };
  try {
    const res = await fetch('https://openrouter.ai/api/v1/videos/models', { headers: { Authorization: `Bearer ${key}` } });
    if (res.ok) {
      const j = (await res.json()) as { data?: Array<{ id?: string; supported_durations?: number[]; supported_resolutions?: string[] }> };
      const m = (j.data ?? []).find((x) => x?.id === model);
      if (m) {
        caps = {
          durations: Array.isArray(m.supported_durations) ? m.supported_durations.map(Number) : [],
          resolutions: Array.isArray(m.supported_resolutions) ? m.supported_resolutions : [],
        };
      }
    }
  } catch {
    /* fall back to the requested values */
  }
  capsCache.set(model, caps);
  return caps;
}

function nearestDuration(want: number, options: number[]): number {
  if (!options.length) return want;
  return options.reduce((a, b) => (Math.abs(b - want) < Math.abs(a - want) ? b : a));
}

export function createOpenRouterVideoProvider(): VideoGenerationProvider {
  // Default to the 8-second clip veo-3.1-lite supports (4/6/8 only).
  const model = cfg('OPENROUTER_VIDEO_MODEL') || 'google/veo-3.1-lite';
  const wantDuration = Number(cfg('OPENROUTER_VIDEO_DURATION') || '8') || 8;
  const wantResolution = cfg('OPENROUTER_VIDEO_RESOLUTION') || '720p';
  const name = 'openrouter';

  return {
    name,
    model,
    async generate(input: VideoTryOnInput): Promise<VideoTryOnResult> {
      const key = cfg('OPENROUTER_API_KEY');
      if (!key) throw new Error('OPENROUTER_API_KEY is not set');

      const lookBuf = readFile('outputs', input.lookImagePath);
      const dataUrl = `data:${mimeForName(input.lookImagePath)};base64,${lookBuf.toString('base64')}`;

      const headers = {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
        'HTTP-Referer': 'http://localhost:3000',
        'X-OpenRouter-Title': 'Virtual Closet',
      };

      const bodyBits: string[] = [];
      if (input.bodyProfile.heightCm) bodyBits.push(`${input.bodyProfile.heightCm} cm tall`);
      if (input.bodyProfile.weightKg) bodyBits.push(`around ${input.bodyProfile.weightKg} kg`);
      if (input.bodyProfile.build) bodyBits.push(input.bodyProfile.build);
      if (input.bodyProfile.fitPrefs) bodyBits.push(`fit preference: ${input.bodyProfile.fitPrefs}`);

      const prompt = [
        'Create a smooth, photorealistic animated try-on video of the person in the FIRST FRAME image, wearing the exact outfit shown.',
        input.outfitSummary ? `Outfit details: ${input.outfitSummary}.` : 'Wear the exact clothing visible in the first frame.',
        bodyBits.length ? `Body profile: ${bodyBits.join(', ')}.` : '',
        `Motion: ${input.motionPrompt}.`,
        'CONSTRAINTS:',
        '- Keep the person identity, face, skin tone, body proportions, pose, and clothing exactly as in the first frame — no changes to the person or garments.',
        '- Preserve garment colors, fabric, patterns, and fit identical to the source outfit.',
        '- Keep the same background and lighting as the first frame; no added people or objects.',
        '- Do NOT add, invent, or reveal any accessory that is not visible in the first frame — no belt, buckle, hat, jewellery, bag, or glasses. If the waist reads as plain, leave it plain.',
        '- Keep the full body in frame with the same framing and distance as the first frame; do not cut to a tighter shot.',
        '- Smooth natural movement only; no morphing, distortion, or text.',
      ]
        .filter(Boolean)
        .join('\n');

      // Snap the requested duration/resolution to what this model actually
      // supports (so a 10s request never fails on a model capped at 8s).
      const caps = await getVideoCaps(model, key);
      const duration = nearestDuration(wantDuration, caps.durations);
      const resolution = caps.resolutions.includes(wantResolution) ? wantResolution : caps.resolutions[0] || wantResolution;

      const submit = await fetch('https://openrouter.ai/api/v1/videos', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model,
          prompt,
          duration,
          resolution,
          aspect_ratio: '9:16',
          frame_images: [
            {
              type: 'image_url',
              image_url: { url: dataUrl },
              frame_type: 'first_frame',
            },
          ],
          generate_audio: false,
          seed: input.seed,
        }),
      });
      if (!submit.ok) {
        const text = (await submit.text()).slice(0, 500);
        throw new Error(`video submit failed (${submit.status}): ${text}`);
      }
      const job = await submit.json();
      const pollingUrl = job.polling_url;

      const deadline = Date.now() + 20 * 60 * 1000;
      let status: Record<string, unknown> = {};
      while (Date.now() < deadline) {
        await sleep(20000);
        const pollRes = await fetch(pollingUrl, { headers });
        if (!pollRes.ok) {
          const text = (await pollRes.text()).slice(0, 300);
          throw new Error(`video poll failed (${pollRes.status}): ${text}`);
        }
        status = await pollRes.json();
        if (status.status === 'completed') break;
        if (status.status === 'failed' || status.status === 'cancelled' || status.status === 'expired') {
          throw new Error(`video ${status.status}: ${String(status.error ?? 'unknown error')}`);
        }
      }
      if (status.status !== 'completed') throw new Error('video generation timed out');

      const urls = status.unsigned_urls as string[];
      if (!urls?.length) throw new Error('no video url in response');
      const download = await fetch(urls[0], { headers });
      if (!download.ok) throw new Error(`video download failed (${download.status})`);
      const bytes = Buffer.from(await download.arrayBuffer());
      const usage = (status.usage as { cost?: number }) || {};

      return {
        provider: name,
        model,
        contentType: 'video/mp4',
        bytesBase64: bytes.toString('base64'),
        costUsd: usage.cost,
        driftScore: undefined,
        meta: { jobId: job.id, generationId: status.generation_id, duration, resolution, aspectRatio: '9:16' },
      };
    },
  };
}