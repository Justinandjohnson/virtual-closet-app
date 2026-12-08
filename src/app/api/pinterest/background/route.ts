import { NextRequest, NextResponse } from 'next/server';
import { searchPinterest } from '@/lib/pinterest';
import { logCall } from '@/lib/logger';
import { errText, redactSecrets } from '@/app/api/_lib/guards';
import { withOwner } from '@/lib/route';

// Playwright fails with this family of messages when it has no browser build to
// launch (a fresh clone, or a machine with no system Chrome/Edge). That is a
// setup step for the operator, not a Pinterest outage, so it gets its own 503
// that names the fix instead of a generic "search failed".
const BROWSER_MISSING_RE =
  /executable doesn'?t exist|playwright install|download new browsers|just installed or updated/i;

function browserMissingResponse(): NextResponse {
  return NextResponse.json(
    {
      error:
        'Pinterest needs a headless browser: run `npx playwright install chromium` in the app folder, then retry',
      code: 'pinterest_browser_missing',
    },
    { status: 503 }
  );
}

// Search Pinterest for scene/background images and return the URLs so the user
// can pick one to use as the new reference background. Nothing is imported.
export const GET = withOwner(async function GET(req: NextRequest) {
  const t0 = Date.now();
  try {
    const query = (req.nextUrl.searchParams.get('q') || '').trim();
    if (!query) {
      return NextResponse.json({ error: 'q is required', code: 'missing_query' }, { status: 400 });
    }
    const limit = Math.min(Number(req.nextUrl.searchParams.get('limit')) || 10, 16);
    const pins = await searchPinterest(query, limit);
    logCall('pinterest', 'background-search', { ms: Date.now() - t0, ok: pins.length > 0, detail: { found: pins.length, query } });
    return NextResponse.json({ urls: pins.map((p) => p.imageUrl) });
  } catch (err) {
    logCall('pinterest', 'background-search', { ms: Date.now() - t0, ok: false, error: redactSecrets(errText(err)).slice(0, 300) });
    if (BROWSER_MISSING_RE.test(errText(err))) return browserMissingResponse();
    return NextResponse.json(
      { error: 'Pinterest search failed — it needs a local Chrome/Edge browser', code: 'pinterest_failed' },
      { status: 502 }
    );
  }
});