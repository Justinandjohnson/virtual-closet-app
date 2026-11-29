import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { crc32, deflateSync } from 'node:zlib';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

const ROOT = path.join(__dirname, '..');

// The adapter reads references and the logger appends a call log through
// APP_STORAGE_DIR, so point it at a throwaway directory. The suite must never
// write into the user's real closet (data/) while testing it.
const STORAGE = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-contract-'));
process.env.APP_STORAGE_DIR = STORAGE;

after(() => {
  fs.rmSync(STORAGE, { recursive: true, force: true });
});

let providerModule: typeof import('../src/lib/providers/openrouter');
let promptModule: typeof import('../src/lib/prompt');
type TryOnInput = import('../src/lib/providers/types').TryOnInput;

function makePng(): Buffer {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const chunk = (type: string, data: Buffer): Buffer => {
    const out = Buffer.alloc(8 + data.length + 4);
    out.writeUInt32BE(data.length, 0);
    Buffer.from(type, 'ascii').copy(out, 4);
    data.copy(out, 8);
    const raw = crc32(Buffer.concat([Buffer.from(type, 'ascii'), data]));
    const crc = raw < 0 ? raw + 4294967296 : raw;
    out.writeUInt32BE(crc, 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const idat = deflateSync(Buffer.from([0, 255, 0, 0, 255]));
  return Buffer.concat([signature, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}

function makeInput(): TryOnInput {
  return {
    referenceImagePath: 'sample.png',
    slots: [{ slot: 'top', category: 'shirt', imagePath: 'sample.png' }],
    outfitName: 'Contract Test Outfit',
    bodyProfile: { heightCm: 175, weightKg: 70, build: 'slim', fitPrefs: 'regular' },
  };
}

function fixture(): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'openrouter-image-response.json'), 'utf8'));
}

async function withEnv<T>(vars: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const prev = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(vars)) {
    prev.set(key, process.env[key]);
    process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of prev) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function withStubbedFetch<T>(impl: (url: string, init: RequestInit) => Promise<unknown>, fn: () => Promise<T>): Promise<T> {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init: any) => impl(String(input), init)) as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = realFetch;
  }
}

before(async () => {
  const uploadsDir = path.join(STORAGE, 'uploads');
  fs.mkdirSync(uploadsDir, { recursive: true });
  fs.writeFileSync(path.join(uploadsDir, 'sample.png'), makePng());
  providerModule = await import('../src/lib/providers/openrouter');
  promptModule = await import('../src/lib/prompt');
});

test('buildTryOnPrompt states the preservation constraints and slot categories', () => {
  const prompt = promptModule.buildTryOnPrompt(makeInput());
  // The prompt was rewritten (src/lib/prompt.ts:22-30, 59-60); the old literal
  // "preserve the person face" no longer exists. Assert the intent the code
  // actually encodes, quoting the wording that is there today.
  assert.match(prompt, /same face/, 'prompt must require the same face');
  assert.match(prompt, /body proportions/, 'prompt must preserve body proportions');
  assert.match(
    prompt,
    /the FIRST reference image is the person and is the ONLY source of face, identity, hair, skin tone, and body proportions/,
    'prompt must say the person photo is the only source of identity'
  );
  assert.match(prompt, /Replace the ENTIRE outfit/, 'prompt must state whole-outfit replacement');
  assert.match(prompt, /^Constraints:$/m, 'prompt must have a Constraints block');
  for (const slot of makeInput().slots) {
    assert.ok(prompt.includes(slot.category), `prompt should mention slot category "${slot.category}"`);
  }
});

test('openrouter adapter builds the correct request body', async () => {
  const captured: { url?: string; headers?: Record<string, string>; body?: any } = {};
  const caps = {
    endpoints: [
      {
        supported_parameters: {
          aspect_ratio: { type: 'enum', values: ['1:1', '3:4', '9:16'] },
          quality: { type: 'enum', values: ['low', 'high'] },
          n: { type: 'range', min: 1, max: 1 },
          input_references: { type: 'range', min: 0, max: 16 },
        },
      },
    ],
  };
  await withEnv(
    { OPENROUTER_API_KEY: 'test-key', OPENROUTER_IMAGE_MODEL: 'test-model' },
    () =>
      withStubbedFetch(
        async (url, init) => {
          if (url.includes('/images/models/')) {
            return { ok: true, status: 200, json: async () => caps, text: async () => '' };
          }
          captured.url = url;
          captured.headers = init.headers as Record<string, string>;
          captured.body = JSON.parse(init.body as string);
          return { ok: true, status: 200, json: async () => fixture(), text: async () => '' };
        },
        async () => {
          const provider = providerModule.createOpenRouterProvider();
          await provider.generate(makeInput());
        },
      ),
  );

  assert.equal(captured.url, 'https://openrouter.ai/api/v1/images');
  assert.equal(captured.headers?.Authorization, 'Bearer test-key');
  assert.equal(captured.headers?.['Content-Type'], 'application/json');
  assert.equal(captured.body.model, 'test-model');
  assert.ok(typeof captured.body.prompt === 'string' && captured.body.prompt.length > 0, 'prompt should be non-empty');
  assert.ok(Array.isArray(captured.body.input_references), 'input_references should be an array');
  assert.equal(captured.body.input_references.length, 2, 'reference photo + one slot image');
  for (const ref of captured.body.input_references) {
    assert.equal(ref.type, 'image_url');
  }
  assert.match(captured.body.input_references[0].image_url.url, /^data:image\/(png|jpeg);base64,/);
  // References are downscaled to JPEG when ffmpeg is on PATH and left as the
  // original PNG when it is not (src/lib/image-downscale.ts:19-40), so the mime
  // prefix is host-dependent. Assert real image bytes instead of the prefix.
  const firstRef = captured.body.input_references[0].image_url.url as string;
  const refBytes = Buffer.from(firstRef.slice(firstRef.indexOf(',') + 1), 'base64');
  const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const isPng = refBytes.subarray(0, 8).equals(pngMagic);
  const isJpeg = refBytes[0] === 0xff && refBytes[1] === 0xd8 && refBytes[2] === 0xff;
  assert.ok(
    isPng || isJpeg,
    `reference 0 must decode to a PNG or JPEG (got ${refBytes.subarray(0, 4).toString('hex')})`
  );
  assert.equal(captured.body.quality, 'high', 'quality should be set because the model supports it');
  assert.equal(captured.body.aspect_ratio, '3:4', 'prefer portrait aspect when supported');
  assert.equal(captured.body.n, 1);
});

test('openrouter adapter omits unsupported params and caps references', async () => {
  (providerModule as unknown as { resetProviderCapabilitiesCache: () => void }).resetProviderCapabilitiesCache();
  const captured: { body?: any } = {};
  const caps = {
    endpoints: [
      {
        supported_parameters: {
          n: { type: 'range', min: 1, max: 1 },
          input_references: { type: 'range', min: 0, max: 1 },
        },
      },
    ],
  };
  await withEnv(
    { OPENROUTER_API_KEY: 'test-key', OPENROUTER_IMAGE_MODEL: 'test-model' },
    () =>
      withStubbedFetch(
        async (url, init) => {
          if (url.includes('/images/models/')) {
            return { ok: true, status: 200, json: async () => caps, text: async () => '' };
          }
          captured.body = JSON.parse(init.body as string);
          return { ok: true, status: 200, json: async () => fixture(), text: async () => '' };
        },
        async () => {
          const provider = providerModule.createOpenRouterProvider();
          await provider.generate(makeInput());
        },
      ),
  );
  assert.equal(captured.body.quality, undefined, 'quality must not be sent when unsupported');
  assert.equal(captured.body.aspect_ratio, undefined, 'aspect_ratio must not be sent when unsupported');
  assert.ok(captured.body.input_references.length <= 1, 'references must be capped to the model maximum');
});

test('openrouter adapter normalizes the result', async () => {
  await withEnv(
    { OPENROUTER_API_KEY: 'test-key', OPENROUTER_IMAGE_MODEL: 'test-model' },
    () =>
      withStubbedFetch(
        async () => ({ ok: true, status: 200, json: async () => fixture(), text: async () => '' }),
        async () => {
          const result = await providerModule.createOpenRouterProvider().generate(makeInput());
          assert.equal(result.provider, 'openrouter');
          assert.equal(result.contentType, 'image/png');
          assert.equal(result.costUsd, 0.04);
          assert.ok(typeof result.bytesBase64 === 'string' && result.bytesBase64.length > 0);
        },
      ),
  );
});

test('openrouter adapter rejects when the provider fails', async () => {
  await withEnv(
    { OPENROUTER_API_KEY: 'test-key', OPENROUTER_IMAGE_MODEL: 'test-model' },
    () =>
      withStubbedFetch(
        async () => ({ ok: false, status: 500, text: async () => 'boom' }),
        async () => {
          const provider = providerModule.createOpenRouterProvider();
          await assert.rejects(provider.generate(makeInput()));
        },
      ),
  );
});