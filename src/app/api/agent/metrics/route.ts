import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { withOwner } from '@/lib/route';
import { currentOwner } from '@/lib/owner';

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function count(value: unknown): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : 0;
}

function percentile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))];
}

export const POST = withOwner(async function POST(req: NextRequest) {
  try {
    const body = (await req.json()) as Record<string, unknown>;
    const operationId = typeof body.operationId === 'string' ? body.operationId.slice(0, 160) : '';
    const surface = body.surface === 'voice' ? 'voice' : body.surface === 'text' ? 'text' : '';
    if (!operationId || !surface) return NextResponse.json({ error: 'operationId and surface are required' }, { status: 400 });
    getDb().prepare(
      `INSERT INTO agent_metric (operation_id, surface, planning_ms, execution_ms, total_ms, first_feedback_ms, action_count, failure_count, accepted_count, completed_count, pending_count, uncertain_count, rejected_count, cost_usd, owner_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(operation_id, surface) DO UPDATE SET
         planning_ms = excluded.planning_ms, execution_ms = excluded.execution_ms, total_ms = excluded.total_ms,
         first_feedback_ms = excluded.first_feedback_ms, action_count = excluded.action_count, failure_count = excluded.failure_count,
         accepted_count = excluded.accepted_count, completed_count = excluded.completed_count, pending_count = excluded.pending_count,
         uncertain_count = excluded.uncertain_count, rejected_count = excluded.rejected_count, cost_usd = excluded.cost_usd`,
    ).run(operationId, surface, finite(body.planningMs), finite(body.executionMs), finite(body.totalMs), finite(body.firstFeedbackMs), count(body.actionCount), count(body.failureCount), count(body.acceptedCount), count(body.completedCount), count(body.pendingCount), count(body.uncertainCount), count(body.rejectedCount), finite(body.costUsd), currentOwner());
    return NextResponse.json({ ok: true });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
});

export const GET = withOwner(async function GET() {
  const rows = getDb().prepare('SELECT surface, planning_ms, execution_ms, total_ms, first_feedback_ms, action_count, failure_count, accepted_count, completed_count, pending_count, uncertain_count, rejected_count, cost_usd FROM agent_metric WHERE owner_id = ? ORDER BY id DESC LIMIT 500').all(currentOwner()) as Array<Record<string, number | string | null>>;
  const summary = ['text', 'voice'].map((surface) => {
    const selected = rows.filter((row) => row.surface === surface);
    const metric = (key: string) => selected.map((row) => row[key]).filter((value): value is number => typeof value === 'number');
    return {
      surface,
      samples: selected.length,
      planningMs: { p50: percentile(metric('planning_ms'), 0.5), p95: percentile(metric('planning_ms'), 0.95) },
      executionMs: { p50: percentile(metric('execution_ms'), 0.5), p95: percentile(metric('execution_ms'), 0.95) },
      totalMs: { p50: percentile(metric('total_ms'), 0.5), p95: percentile(metric('total_ms'), 0.95) },
      firstFeedbackMs: { p50: percentile(metric('first_feedback_ms'), 0.5), p95: percentile(metric('first_feedback_ms'), 0.95) },
      actions: selected.reduce((sum, row) => sum + Number(row.action_count || 0), 0),
      failures: selected.reduce((sum, row) => sum + Number(row.failure_count || 0), 0),
      accepted: selected.reduce((sum, row) => sum + Number(row.accepted_count || 0), 0),
      completed: selected.reduce((sum, row) => sum + Number(row.completed_count || 0), 0),
      pending: selected.reduce((sum, row) => sum + Number(row.pending_count || 0), 0),
      uncertain: selected.reduce((sum, row) => sum + Number(row.uncertain_count || 0), 0),
      rejected: selected.reduce((sum, row) => sum + Number(row.rejected_count || 0), 0),
      costUsd: selected.reduce((sum, row) => sum + Number(row.cost_usd || 0), 0),
    };
  });
  return NextResponse.json({ realObservedMetricsOnly: true, summary });
});
