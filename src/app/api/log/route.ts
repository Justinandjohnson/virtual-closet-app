import { NextRequest, NextResponse } from 'next/server';
import { log } from '@/lib/logger';
import { withOwner } from '@/lib/route';

// Lightweight client -> server log sink, used to record realtime voice tool
// calls (which otherwise happen entirely in the browser) so they're visible in
// the pipeline trace and data/logs/app.log.
export const POST = withOwner(async function POST(req: NextRequest) {
  try {
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const diagnosticEvents = new Set([
      'mic_request', 'mic_acquired', 'ice_gathered', 'broker_started', 'broker_completed',
      'remote_description_set', 'startup_failed', 'ownership_blocked',
      'usage_input_tokens', 'usage_output_tokens', 'usage_total_tokens',
      'rate_limit_limit', 'rate_limit_remaining', 'rate_limit_reset_seconds',
      'connection_open', 'connection_closed', 'input_speech_started', 'input_speech_stopped',
      'response_created', 'response_done', 'remote_audio_received', 'playback_started', 'playback_blocked',
    ]);
    if (typeof body.event === 'string' && diagnosticEvents.has(body.event)) {
      const value = typeof body.value === 'string' ? body.value.slice(0, 40) : undefined;
      log('call', 'voice_diagnostic', { event: body.event, value });
      return NextResponse.json({ ok: true });
    }
    const name = typeof body.name === 'string' ? body.name.slice(0, 60) : 'tool';
    log('call', 'voice_tool', {
      name,
      ok: body.ok !== false,
      args: typeof body.args === 'string' ? body.args.slice(0, 200) : undefined,
      result: typeof body.result === 'string' ? body.result.slice(0, 200) : undefined,
    });
    return NextResponse.json({ ok: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
});
