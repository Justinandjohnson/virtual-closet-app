import { chromium } from 'playwright';

export interface PinResult {
  imageUrl: string; // largest pinimg URL found for this pin
  pinId?: string;
  alt?: string;
  sourceUrl?: string;
}

const PIN_IMG_RE = /https:\/\/i\.pinimg\.com\/(?:originals|\d+x)\/([A-Za-z0-9/_\-]+?\.(?:jpg|jpeg|png|webp))/g;

// Prefer the original-size image for a given pinimg path (everything after the size segment).
function originalUrl(match: string): string {
  const seg = match.replace(PIN_IMG_RE, '$1');
  return `https://i.pinimg.com/originals/${seg}`;
}

async function launchBrowser() {
  // Use an installed browser when available (no download needed): Edge on
  // Windows, Chrome elsewhere. Falls back to Playwright's own Chromium.
  for (const channel of ['msedge', 'chrome']) {
    try {
      return await chromium.launch({ channel, headless: true });
    } catch {
      // try next
    }
  }
  return chromium.launch({ headless: true });
}

export async function searchPinterest(query: string, limit = 12, timeoutMs = 60000): Promise<PinResult[]> {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      viewport: { width: 1280, height: 900 },
    });
    const url = `https://www.pinterest.com/search/pins/?q=${encodeURIComponent(query)}`;
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    // Wait for pin images to render (login wall may appear; pins usually still render).
    try {
      await page.waitForSelector('img[src*="i.pinimg.com"]', { timeout: 20000 });
    } catch {
      // fall through — extract whatever rendered
    }
    // Scroll to trigger lazy loading up to a cap.
    for (let i = 0; i < 6; i++) {
      await page.mouse.wheel(0, 2400).catch(() => {});
      await page.waitForTimeout(700);
    }
    const raw = await page.evaluate(() => document.documentElement.outerHTML);
    const results: PinResult[] = [];
    const seen = new Set<string>();
    for (const m of raw.matchAll(PIN_IMG_RE)) {
      const orig = originalUrl(m[0]);
      if (seen.has(orig)) continue;
      seen.add(orig);
      results.push({ imageUrl: orig });
      if (results.length >= limit) break;
    }
    return results;
  } finally {
    await browser.close().catch(() => {});
  }
}

export async function boardPins(boardUrl: string, limit = 12, timeoutMs = 60000): Promise<PinResult[]> {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      viewport: { width: 1280, height: 900 },
    });
    await page.goto(boardUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    try {
      await page.waitForSelector('img[src*="i.pinimg.com"]', { timeout: 20000 });
    } catch {
      /* fall through */
    }
    for (let i = 0; i < 8; i++) {
      await page.mouse.wheel(0, 2400).catch(() => {});
      await page.waitForTimeout(700);
    }
    const raw = await page.evaluate(() => document.documentElement.outerHTML);
    const results: PinResult[] = [];
    const seen = new Set<string>();
    for (const m of raw.matchAll(PIN_IMG_RE)) {
      const orig = originalUrl(m[0]);
      if (seen.has(orig)) continue;
      seen.add(orig);
      results.push({ imageUrl: orig });
      if (results.length >= limit) break;
    }
    return results;
  } finally {
    await browser.close().catch(() => {});
  }
}