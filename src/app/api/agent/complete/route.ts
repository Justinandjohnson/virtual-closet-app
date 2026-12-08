import { NextRequest, NextResponse } from 'next/server';
import { appendMemory } from '@/lib/memory';
import { withOwner } from '@/lib/route';

export const POST = withOwner(async function POST(req: NextRequest) {
  try {
    const body = (await req.json()) as Record<string, unknown>;
    const conversation = typeof body.conversation === 'string' && body.conversation ? body.conversation.slice(0, 120) : 'default';
    const reply = typeof body.reply === 'string' ? body.reply.trim().slice(0, 4000) : '';
    if (!reply) return NextResponse.json({ error: 'reply is required' }, { status: 400 });
    appendMemory(conversation, 'assistant', reply);
    return NextResponse.json({ ok: true });
  } catch {
    return NextResponse.json({ error: 'could not save the reply', code: 'memory_write_failed' }, { status: 500 });
  }
});
