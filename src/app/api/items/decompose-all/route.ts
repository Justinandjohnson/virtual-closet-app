import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { logCall } from '@/lib/logger';
import { errText, redactSecrets } from '@/app/api/_lib/guards';
import { spendGuard } from '@/app/api/_lib/access';
import {
  decomposeBatchActive,
  markDecomposeBatchFinished,
  markDecomposeBatchStarted,
  runDecompose,
  sweepStaleDecompose,
} from '@/app/api/_lib/work';
import { withOwner } from '@/lib/route';
import { currentOwner } from '@/lib/owner';

// A batch restart is skipped while one is already draining. The marker lives on
// globalThis so a dev reload / separate route bundle cannot start a second one.
export const POST = withOwner(async function POST(_req: NextRequest) {
  // A batch is one paid vision call per item: gate before claiming the batch.
  const gate = spendGuard();
  if (gate) return NextResponse.json(gate.body, { status: gate.status });
  try {
    if (decomposeBatchActive()) {
      return NextResponse.json({ queued: 0, note: 'already running' }, { status: 202 });
    }

    // Rows left `queued` by a process that died are unreachable by every other
    // path; fail them first so the selection below picks them up again.
    sweepStaleDecompose();

    const db = getDb();
    const owner = currentOwner();
    // Items that still need a breakdown: never attempted, previously failed, or
    // recorded as having no garments extracted yet.
    const rows = db
      .prepare(
        `SELECT id FROM closet_item
         WHERE archived = 0
           AND owner_id = ?
           AND (decompose_status IS NULL
                OR decompose_status IN ('none','failed')
                OR COALESCE(garments,'[]') = '[]')`
      )
      .all(owner) as { id: number }[];
    const ids = rows.map((r) => r.id);

    if (ids.length === 0) {
      return NextResponse.json({ queued: 0 }, { status: 202 });
    }

    const placeholders = ids.map(() => '?').join(',');
    db.prepare(`UPDATE closet_item SET decompose_status='queued' WHERE id IN (${placeholders}) AND owner_id = ?`).run(...ids, owner);

    markDecomposeBatchStarted();
    // Fire-and-forget: return immediately, drain the ids with a 3-worker pool.
    void (async () => {
      let next = 0;
      const worker = async () => {
        while (next < ids.length) {
          const id = ids[next++];
          try {
            await runDecompose(id, owner);
          } catch (err) {
            // runDecompose already marks the row failed; log so a batch that
            // dies is visible instead of silently leaving rows queued.
            logCall('vision', 'decompose-batch', { ok: false, error: redactSecrets(errText(err)).slice(0, 200) });
          }
        }
      };
      try {
        await Promise.all(Array.from({ length: Math.min(3, ids.length) }, () => worker()));
      } finally {
        markDecomposeBatchFinished();
      }
    })();

    return NextResponse.json({ queued: ids.length }, { status: 202 });
  } catch (err) {
    logCall('vision', 'decompose-batch', { ok: false, error: redactSecrets(errText(err)).slice(0, 200) });
    return NextResponse.json({ error: 'decompose batch failed', code: 'decompose_failed' }, { status: 500 });
  }
});
