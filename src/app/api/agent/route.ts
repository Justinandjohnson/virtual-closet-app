import { NextRequest, NextResponse } from 'next/server';
import { runAgentTurn } from '@/lib/agentChat';
import { getDb } from '@/lib/db';
import { logCall, newTrace } from '@/lib/logger';
import { spendGuard } from '@/app/api/_lib/access';
import { errText, redactSecrets } from '@/app/api/_lib/guards';
import { withOwner } from '@/lib/route';
import { currentOwner } from '@/lib/owner';

// A provider failure is NOT a normal reply: it must not be rendered as the
// assistant's answer, written to conversation memory, or counted as a
// successful metric. Return a real error status instead.
function failureStatus(message: string): number {
  if (/OPENROUTER_API_KEY is not set/i.test(message)) return 503;
  if (/abort|timed out|timeout/i.test(message)) return 504;
  const http = message.match(/\((\d{3})\)/);
  if (http) {
    const status = Number(http[1]);
    if (status === 429) return 429;
    if (status >= 400 && status < 500) return 502;
    if (status >= 500) return 502;
  }
  return 502;
}

// One machine-readable code per honest status, so the client can tell
// "misconfigured" from "misheard you" from "rate limited".
function failureCode(status: number): string {
  if (status === 503) return 'agent_unavailable';
  if (status === 504) return 'agent_timeout';
  if (status === 429) return 'agent_rate_limited';
  return 'agent_failed';
}

// Record the failed turn server-side (the client only posts metrics for turns
// that produced a reply). Idempotent on (operation_id, surface).
function recordFailedMetric(operationId: string, startedAt: number): void {
  try {
    const owner = currentOwner();
    getDb()
      .prepare(
        `INSERT INTO agent_metric (operation_id, surface, total_ms, failure_count, rejected_count, owner_id)
         VALUES (?, 'text', ?, 1, 0, ?)
         ON CONFLICT(operation_id, surface) DO UPDATE SET
           total_ms = excluded.total_ms,
           failure_count = excluded.failure_count`
      )
      .run(operationId, Math.max(0, Date.now() - startedAt), owner);
  } catch {
    // metrics must never mask the real error
  }
}

export const POST = withOwner(async function POST(req: NextRequest) {
  const startedAt = Date.now();
  const trace = newTrace('agent');
  // Every turn is a paid model call (plus vision/tool calls). Gate first.
  const gate = spendGuard();
  if (gate) return NextResponse.json(gate.body, { status: gate.status });
  try {
    const body: Record<string, unknown> = await req.json();
    const transcript = String(body.transcript || '').trim();
    if (!transcript) {
      return NextResponse.json({ reply: 'I didn’t catch that.', actions: [] }, { status: 200 });
    }
    const slots = typeof body.slots === 'object' && body.slots !== null ? (body.slots as Record<string, number>) : undefined;
    const conversation = typeof body.conversation === 'string' && body.conversation ? body.conversation : 'default';
    const lookId = typeof body.lookId === 'number' ? body.lookId : undefined;
    const videoId = typeof body.videoId === 'number' ? body.videoId : undefined;
    const aesthetic = typeof body.aesthetic === 'string' ? body.aesthetic : undefined;
    const background = typeof body.background === 'string' ? body.background : undefined;
    const zoom = typeof body.zoom === 'number' ? body.zoom : undefined;
    const stage = body.stage === 'reference' || body.stage === 'fit' || body.stage === 'video' ? body.stage : undefined;
    const internal = body.internal === true;

    const result = await runAgentTurn({ transcript, conversation, slots, lookId, videoId, aesthetic, background, zoom, stage, internal, trace });
    return NextResponse.json({
      reply: result.reply,
      actions: result.actions,
      more: result.more,
      model: result.model,
      ms: result.ms,
      costUsd: result.costUsd,
      rejections: result.rejections,
      warnings: result.warnings,
      trace,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const status = failureStatus(msg);
    recordFailedMetric(trace, startedAt);
    // The raw exception can embed the provider's response body (model hints,
    // account metadata). Keep it in the log, redacted, and give the client a
    // stable {error, code} it can act on — plus a friendly `reply` and an empty
    // `actions` list so the current transcript UI still renders.
    logCall('agent', 'turn-failed', { trace, ok: false, error: redactSecrets(errText(err)).slice(0, 300) });
    return NextResponse.json(
      {
        error: 'the stylist is unavailable right now — please try again',
        code: failureCode(status),
        reply: 'The stylist is unavailable right now — please try again.',
        actions: [],
        retryable: status !== 503,
        trace,
      },
      { status, headers: status === 429 ? { 'Retry-After': '5' } : undefined }
    );
  }
});
