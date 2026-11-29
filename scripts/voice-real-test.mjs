// Live check of the voice/access endpoints against a running app.
//
// No mocks and no billable provider call: it exercises the HTTP contract the
// realtime voice client depends on — the access gate, /api/state, and
// /api/voice/session's content-type / staging behaviour. A real spoken session
// needs a browser microphone, so it is deliberately not attempted here.
//
// Needs the server already running (npm start) and honours:
//   VC_BASE_URL     server URL, default http://127.0.0.1:3000
//   VC_ACCESS_CODE  sent as x-vc-access; also read from .env.local
//
// Usage:  npm run test:voice
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE = (process.env.VC_BASE_URL || 'http://127.0.0.1:3000').replace(/\/+$/, '');

// Next.js loads .env.local for the server; a plain node script does not, so read
// the same file here instead of asking the user to export values twice.
function loadEnvLocal() {
  const file = path.join(ROOT, '.env.local');
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m) continue;
    const value = m[2].replace(/^["']|["']$/g, '');
    if (process.env[m[1]] === undefined) process.env[m[1]] = value;
  }
}
loadEnvLocal();

const ACCESS_CODE = (process.env.VC_ACCESS_CODE || '').trim();

function headers(extra = {}) {
  return ACCESS_CODE ? { 'x-vc-access': ACCESS_CODE, ...extra } : { ...extra };
}

async function request(pathname, init = {}) {
  const res = await fetch(BASE + pathname, {
    ...init,
    headers: headers(init.headers || {}),
  });
  const type = res.headers.get('content-type') || '';
  const body = type.includes('application/json') ? await res.json().catch(() => null) : await res.text();
  return { res, body, type };
}

let pass = 0;
const ok = (name) => {
  pass += 1;
  console.log(`  ok  ${name}`);
};

// 1) The server is up and answering.
console.log('server');
{
  let state;
  try {
    state = await request('/api/state');
  } catch (err) {
    console.error(`Could not reach ${BASE} — start the app first (npm start).`);
    console.error(`  ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
  assert.equal(state.res.status, 200, `/api/state should answer 200 (got ${state.res.status})`);
  assert.ok(state.body && typeof state.body === 'object', '/api/state should return JSON');
  ok('/api/state answered');
}

// 2) The access gate: with a code configured, no code means 401 and the header
// means 200. With no code configured the app is loopback-only, so this check
// says so instead of guessing.
console.log('access gate');
if (ACCESS_CODE) {
  const denied = await fetch(`${BASE}/api/state`);
  assert.equal(denied.status, 401, `a code-less request should be 401 (got ${denied.status})`);
  const body = await denied.json().catch(() => null);
  assert.equal(body?.code, 'access_denied', 'denial should be {"code":"access_denied"}');
  ok('code-less request refused with 401 access_denied');

  const allowed = await request('/api/state');
  assert.equal(allowed.res.status, 200, 'the x-vc-access header should be accepted');
  ok('x-vc-access header accepted');
} else {
  console.log('  --  VC_ACCESS_CODE is not set: loopback-only mode, gate not exercised.');
}

// 3) The voice session endpoint's cheap contract. It needs a server-side
// OPENAI_API_KEY; without one it answers 503 before anything else.
console.log('voice session');
{
  const probe = await request('/api/voice/session', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });

  if (probe.res.status === 503) {
    console.log('  --  OPENAI_API_KEY is not set on the server: voice is off (no fallback).');
  } else {
    const badType = await request('/api/voice/session', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: 'not a session',
    });
    assert.equal(
      badType.res.status,
      415,
      `a text/plain session request should be 415 (got ${badType.res.status})`
    );
    ok('non-SDP content type refused with 415');

    // Staging a UI snapshot is free and must not be throttled.
    const staged = await request('/api/voice/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ appState: { stage: 'fit', slots: { top: 1 } } }),
    });
    assert.equal(staged.res.status, 200, `staging a snapshot should answer 200 (got ${staged.res.status})`);
    assert.equal(staged.body?.staged, true, 'staging should answer {"staged":true}');
    ok('app snapshot staged');

    // An empty body is a client bug, and must be a clean 400 rather than a
    // provider call with an empty SDP offer.
    const empty = await request('/api/voice/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(empty.res.status, 400, `an empty session request should be 400 (got ${empty.res.status})`);
    ok('empty session request refused with 400');
  }
}

console.log(`\nALL VOICE ENDPOINT TESTS PASSED (${pass} checks)`);
