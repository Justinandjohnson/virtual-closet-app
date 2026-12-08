// Access control + spend budget for the API routes.
//
// The gate itself is imported by `src/middleware.ts` through `./access-edge`
// (edge runtime: no node builtins). This module is the node-side entry point:
// it re-exports the gate and adds the DB-backed daily spend cap. Middleware
// must never import this file, or better-sqlite3 would land in the edge bundle.

export * from './access-edge';
import { currentOwner } from '@/lib/owner';

const SPEND_CAP_ENV = 'MAX_PAID_ACTIONS_PER_DAY';
const DEFAULT_MAX_PAID_ACTIONS_PER_DAY = 100;

// One aggregate over the three tables that represent money already spent.
// created_at defaults to datetime('now') (UTC) and is compared against the
// same clock, so "today" is well defined and no extra table or index is needed.
// Scoped per account: one visitor's busy day must not exhaust another's.
const PAID_TODAY_SQL = `
  SELECT
    (SELECT COUNT(*) FROM try_on_job WHERE created_at >= datetime('now', 'start of day') AND owner_id = ?)
    + (SELECT COUNT(*) FROM video_job WHERE created_at >= datetime('now', 'start of day') AND owner_id = ?)
    + (SELECT COUNT(*) FROM generated_look WHERE created_at >= datetime('now', 'start of day') AND owner_id = ?)
    AS paid
`;

type DbModule = typeof import('@/lib/db');

let dbModule: DbModule | null = null;
let warned = false;

// Lazily loaded on purpose: importing this module must not open the database,
// and a route that never creates paid work should not pay for a connection.
function loadDb(): DbModule {
  if (!dbModule) dbModule = require('@/lib/db') as DbModule;
  return dbModule;
}

function configuredCap(): number {
  const raw = (process.env.MAX_PAID_ACTIONS_PER_DAY ?? '').trim();
  if (!raw) return DEFAULT_MAX_PAID_ACTIONS_PER_DAY;
  const parsed = Number(raw);
  // 0 is a valid hard stop ("no paid work today"); only reject junk/negatives.
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_MAX_PAID_ACTIONS_PER_DAY;
  return Math.floor(parsed);
}

function paidActionsToday(owner: string): number {
  const row = loadDb()
    .getDb()
    .prepare(PAID_TODAY_SQL)
    .get(owner, owner, owner) as { paid?: number | null } | undefined;
  return typeof row?.paid === 'number' ? row.paid : 0;
}

export interface SpendCap {
  body: { error: string; code: 'spend_cap' };
  status: number;
}

// Call before creating NEW paid work (never before replaying an operation id).
// A budget check must never take the app down, so every failure here allows the
// request and logs exactly once.
export function spendGuard(): SpendCap | null {
  try {
    const cap = configuredCap();
    const used = paidActionsToday(currentOwner());
    if (used < cap) return null;
    return {
      status: 429,
      body: {
        error:
          `daily paid-action budget reached (${used}/${cap}). Raise ${SPEND_CAP_ENV} ` +
          `in .env.local (or the process environment) to a higher number and restart the app.`,
        code: 'spend_cap',
      },
    };
  } catch (err) {
    if (!warned) {
      warned = true;
      const message = err instanceof Error ? err.message : String(err);
      console.warn(`[spend] budget check failed, allowing the request: ${message}`);
    }
    return null;
  }
}
