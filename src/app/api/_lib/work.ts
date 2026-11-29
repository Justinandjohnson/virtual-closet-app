import { getDb } from '@/lib/db';
import { autoTagItem } from '@/lib/vision';
import { decomposeItem } from '@/lib/decompose';
import { logCall } from '@/lib/logger';
import { errText, redactSecrets } from './guards';

// Tagging and decomposition are fire-and-forget, but they must not disappear:
// failures land in the row and the log, and a batch that dies with the process
// is recoverable through the sweep instead of leaving rows `queued` forever.

const STALE_BATCH_MS = 15 * 60 * 1000;

interface WorkState {
  batchStartedAt?: number;
  inFlight: Set<number>;
}

const globalWork = globalThis as typeof globalThis & { __vcDecomposeWork?: WorkState };

function workState(): WorkState {
  const existing = globalWork.__vcDecomposeWork;
  if (existing) return existing;
  const created: WorkState = { inFlight: new Set<number>() };
  globalWork.__vcDecomposeWork = created;
  return created;
}

export function isDecomposing(itemId: number): boolean {
  return workState().inFlight.has(itemId);
}

export function decomposeBatchActive(): boolean {
  const startedAt = workState().batchStartedAt;
  return typeof startedAt === 'number' && Date.now() - startedAt < STALE_BATCH_MS;
}

export function markDecomposeBatchStarted(): void {
  workState().batchStartedAt = Date.now();
}

export function markDecomposeBatchFinished(): void {
  workState().batchStartedAt = undefined;
}

export function markDecomposeFailed(itemId: number): void {
  try {
    getDb().prepare("UPDATE closet_item SET decompose_status = 'failed' WHERE id = ?").run(itemId);
  } catch {
    /* schema not migrated yet */
  }
}

// A queued/running row with no live worker belongs to a process that died.
// `closet_item` has no updated_at column, so the process-level marker is the
// only reliable age signal.
export function sweepStaleDecompose(): number {
  if (decomposeBatchActive()) return 0;
  const inFlight = [...workState().inFlight];
  try {
    const db = getDb();
    const info = inFlight.length
      ? db
          .prepare(
            `UPDATE closet_item SET decompose_status = 'failed'
             WHERE decompose_status IN ('queued','running')
               AND id NOT IN (${inFlight.map(() => '?').join(',')})`
          )
          .run(...inFlight)
      : db
          .prepare(
            "UPDATE closet_item SET decompose_status = 'failed' WHERE decompose_status IN ('queued','running')"
          )
          .run();
    if (info.changes > 0) {
      logCall('vision', 'decompose-sweep', {
        ok: false,
        error: `marked ${info.changes} stale item(s) failed`,
      });
    }
    return info.changes;
  } catch {
    return 0;
  }
}

export function trackTagging(itemId: number): void {
  void autoTagItem(itemId).catch((err) => {
    const msg = redactSecrets(errText(err)).slice(0, 300);
    logCall('vision', 'tag', { ok: false, error: msg });
    try {
      getDb()
        .prepare("UPDATE closet_item SET tag_status = 'failed', tag_error = ? WHERE id = ?")
        .run(msg, itemId);
    } catch {
      /* row is gone */
    }
  });
}

export async function runDecompose(itemId: number): Promise<void> {
  const state = workState();
  state.inFlight.add(itemId);
  try {
    await decomposeItem(itemId);
  } catch (err) {
    const msg = redactSecrets(errText(err)).slice(0, 300);
    logCall('vision', 'decompose', { ok: false, error: msg });
    markDecomposeFailed(itemId);
  } finally {
    state.inFlight.delete(itemId);
  }
}

export function trackDecompose(itemId: number): void {
  void runDecompose(itemId);
}
