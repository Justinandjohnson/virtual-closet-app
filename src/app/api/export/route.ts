import path from 'node:path';
import { NextRequest, NextResponse } from 'next/server';
import { exportAll } from '@/lib/export';
import { DATA_DIR } from '@/lib/db';
import { logCall } from '@/lib/logger';
import { errText, redactSecrets } from '@/app/api/_lib/guards';
import { withOwner } from '@/lib/route';

// Export the library to a folder on the machine that runs the app. The response
// carries metadata only: no OS window is opened (an unauthenticated caller must
// not be able to steal focus) and the host's absolute path never leaves the
// server. `dir` stays for the current client but is app-relative.
export const POST = withOwner(async function POST(_req: NextRequest) {
  const t0 = Date.now();
  try {
    const result = exportAll();
    // Report the folder relative to the data dir ("exports/<stamp>"), never a
    // host path and never something that walks up out of the project.
    const relativeDir = path.relative(DATA_DIR, result.dir).split(path.sep).join('/') || path.basename(result.dir);
    logCall('export', 'all', {
      ms: Date.now() - t0,
      ok: true,
      detail: { files: result.files, ...result.counts },
    });
    return NextResponse.json({
      ok: true,
      dir: relativeDir,
      files: result.files,
      counts: result.counts,
      exportedAt: new Date().toISOString(),
    });
  } catch (err) {
    // The raw fs error contains the install path (and the user name).
    logCall('export', 'all', {
      ms: Date.now() - t0,
      ok: false,
      error: redactSecrets(errText(err)).slice(0, 200),
    });
    return NextResponse.json({ error: 'export failed', code: 'export_failed' }, { status: 500 });
  }
});
