// One-time setup: check the toolchain, create .env.local from the template if
// missing, ensure the data directory exists. Safe to run repeatedly.
// It never fails because of a missing optional tool or an empty key — it warns,
// so a run script can still start the app and tell the user what is missing.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const MIN_NODE_MAJOR = 22;
const root = path.resolve(process.cwd());
const envExample = path.join(root, '.env.example');
const envLocal = path.join(root, '.env.local');

// ---- 1. Node version -------------------------------------------------------
const major = Number(process.versions.node.split('.')[0]);
if (!Number.isFinite(major) || major < MIN_NODE_MAJOR) {
  console.error(`Node.js ${MIN_NODE_MAJOR}+ is required; this is ${process.version}.`);
  console.error('Install a current LTS release from https://nodejs.org and retry.');
  process.exit(1);
}
console.log(`Node ${process.version} — OK (needs ${MIN_NODE_MAJOR}+).`);

// ---- 2. ffmpeg / ffprobe (warning only) ------------------------------------
function hasBinary(bin) {
  const res = spawnSync(bin, ['-version'], {
    stdio: 'ignore',
    windowsHide: true,
    timeout: 10_000,
  });
  return !res.error && res.status === 0;
}

const missingMedia = ['ffmpeg', 'ffprobe'].filter((bin) => !hasBinary(bin));
if (missingMedia.length) {
  console.warn(`Warning: ${missingMedia.join(' and ')} not found on PATH.`);
  console.warn('  The app still starts, but try-on images are sent at full size,');
  console.warn('  garment crops / video remuxing will fail, and HEIC photos are');
  console.warn('  rejected instead of converted.');
  console.warn('  Windows: winget install Gyan.FFmpeg  |  macOS: brew install ffmpeg');
  console.warn('  Debian/Ubuntu: sudo apt install ffmpeg');
} else {
  console.log('ffmpeg and ffprobe — OK.');
}

// ---- 3. Playwright Chromium for Pinterest (warning only) -------------------
// Pinterest import/search drives a real headless browser: the app tries an
// installed Edge, then Chrome, then Playwright's own Chromium. Only the last of
// those needs a download, so a missing Chromium is a warning, not a failure.
function playwrightChromiumPath() {
  try {
    const require = createRequire(import.meta.url);
    const { chromium } = require('playwright');
    const exe = chromium.executablePath();
    return exe && fs.existsSync(exe) ? exe : null;
  } catch {
    // Playwright not installed yet (node_modules missing) or it has no known
    // executable for this platform — both mean "no Chromium we can point at".
    return null;
  }
}

if (playwrightChromiumPath()) {
  console.log('Playwright Chromium — OK.');
} else {
  console.warn('Warning: no Playwright Chromium found for Pinterest search/import.');
  console.warn('  If Microsoft Edge or Chrome is installed this is fine — the app uses it.');
  console.warn('  Otherwise run this once, in the repository root:');
  console.warn('    npx playwright install chromium');
  console.warn('  Without any of the three, Pinterest returns 503 and names that command.');
}

// ---- 4. .env.local ---------------------------------------------------------
let created = false;
if (!fs.existsSync(envLocal)) {
  if (fs.existsSync(envExample)) {
    fs.copyFileSync(envExample, envLocal);
    created = true;
    console.log('Created .env.local from .env.example.');
  } else {
    console.warn('Warning: no .env.example found; .env.local not created.');
  }
} else {
  console.log('.env.local already exists — leaving it as-is.');
}

// ---- 5. Required key -------------------------------------------------------
function readEnvValue(name) {
  if (!fs.existsSync(envLocal)) return '';
  const pattern = new RegExp(`^\\s*${name}\\s*=\\s*(.*)$`);
  for (const line of fs.readFileSync(envLocal, 'utf8').split(/\r?\n/)) {
    const match = pattern.exec(line);
    if (match) return match[1].trim().replace(/^["']|["']$/g, '');
  }
  return '';
}

const openRouterKey = readEnvValue('OPENROUTER_API_KEY');
const openAiKey = readEnvValue('OPENAI_API_KEY');

if (!openRouterKey) {
  console.log('');
  console.log('!! OPENROUTER_API_KEY is empty — AI features will not work.');
  console.log('   1. Get a key at https://openrouter.ai/keys');
  console.log('   2. Put it in .env.local:  OPENROUTER_API_KEY=sk-or-...');
  console.log('   3. Restart the server afterwards: Next.js reads .env.local only at boot.');
  console.log('   Everything else (closet, outfits, browsing) works without a key.');
}
if (!openAiKey) {
  console.log('   (Optional) OPENAI_API_KEY is empty — the realtime voice agent stays off.');
  console.log('   There is no fallback voice pipeline; voice needs that key.');
}

const accessCode = readEnvValue('VC_ACCESS_CODE');
if (accessCode) {
  console.log('VC_ACCESS_CODE is set — every request needs `?code=…` once (browser)');
  console.log('or the `x-vc-access` header (API clients). It is a shared secret, not accounts.');
  if (accessCode.length < 16) {
    console.warn('Warning: that access code is short. Use a long random value.');
  }
}

// ---- 6. Data directory -----------------------------------------------------
const dataDir = process.env.APP_STORAGE_DIR
  ? path.resolve(process.env.APP_STORAGE_DIR)
  : path.join(root, 'data');
fs.mkdirSync(dataDir, { recursive: true });
console.log(`Data directory: ${dataDir}`);
console.log(created ? 'Setup complete.' : 'Setup complete (nothing to create).');
