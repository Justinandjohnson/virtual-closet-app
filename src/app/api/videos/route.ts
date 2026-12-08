import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { currentOwner } from '@/lib/owner';
import { runVideoJob, toVideo } from '@/lib/videos';
import { enqueue } from '@/lib/queue';
import { recordOperation } from '@/lib/agentOperations';
import { spendGuard } from '@/app/api/_lib/access';
import { withOwner } from '@/lib/route';

export const GET = withOwner(async function GET() {
  try {
    const db = getDb();
    const owner = currentOwner();
    const rows = db
      .prepare(
        `SELECT v.*, l.image_path AS look_image_path, r.name AS recipe_name
         FROM video_job v
         JOIN generated_look l ON l.id = v.look_id AND l.owner_id = ?
         JOIN try_on_job j ON j.id = l.job_id AND j.owner_id = ?
         JOIN outfit_recipe r ON r.id = j.recipe_id AND r.owner_id = ?
         WHERE v.owner_id = ?
         ORDER BY v.id DESC LIMIT 50`
      )
      .all(owner, owner, owner, owner) as Parameters<typeof toVideo>[0][];
    return NextResponse.json(rows.map(toVideo));
  } catch {
    return NextResponse.json({ error: 'could not read videos', code: 'videos_failed' }, { status: 500 });
  }
});

export const POST = withOwner(async function POST(req: NextRequest) {
  try {
    const db = getDb();
    const owner = currentOwner();
    const body = await req.json();
    const operationId = typeof body.operationId === 'string' ? body.operationId.trim().slice(0, 160) : '';
    if (operationId) {
      const prior = db.prepare('SELECT id, status FROM video_job WHERE operation_id = ? AND owner_id = ?').get(operationId, owner) as { id: number; status: string } | undefined;
      if (prior) {
        recordOperation(operationId, 'makeVideo', prior.status === 'succeeded' ? 'completed' : prior.status === 'failed' ? 'failed' : 'pending', { jobId: prior.id, deduplicated: true }, prior.id);
        if (prior.status === 'queued') enqueue(() => runVideoJob(prior.id, owner));
        return NextResponse.json({ jobId: prior.id, status: prior.status, deduplicated: true }, { status: prior.status === 'queued' || prior.status === 'running' ? 202 : 200 });
      }
    }
    // Spend gate. A replayed operationId returned the already-paid job above, so
    // the cap cannot break idempotency or bill a duplicate render.
    const gate = spendGuard();
    if (gate) return NextResponse.json(gate.body, { status: gate.status });

    const lookId = Number(body.lookId);
    if (!lookId || !Number.isInteger(lookId)) {
      return NextResponse.json({ error: 'lookId is required' }, { status: 400 });
    }
    const look = db.prepare('SELECT id FROM generated_look WHERE id = ? AND owner_id = ?').get(lookId, owner);
    if (!look) {
      return NextResponse.json({ error: 'look not found' }, { status: 404 });
    }
    const motionPrompt = String(body.motionPrompt || 'slow turn, walking forward, neutral studio lighting').trim();
    const provider = String(body.provider || process.env.VIDEO_PROVIDER || 'openrouter');
    const rec = db
      .prepare('INSERT OR IGNORE INTO video_job (look_id, motion_prompt, provider, params, operation_id, owner_id) VALUES (?, ?, ?, ?, ?, ?)')
      .run(lookId, motionPrompt, provider, JSON.stringify({}), operationId || null, owner);
    if (operationId && rec.changes === 0) {
      const prior = db.prepare('SELECT id, status FROM video_job WHERE operation_id = ? AND owner_id = ?').get(operationId, owner) as { id: number; status: string };
      return NextResponse.json({ jobId: prior.id, status: prior.status, deduplicated: true }, { status: prior.status === 'queued' || prior.status === 'running' ? 202 : 200 });
    }
    const jobId = Number(rec.lastInsertRowid);
    recordOperation(operationId, 'makeVideo', 'accepted', { jobId }, jobId);
    enqueue(() => runVideoJob(jobId, owner));
    return NextResponse.json({ jobId, status: 'queued', deduplicated: false }, { status: 202 });
  } catch {
    return NextResponse.json({ error: 'could not read videos', code: 'videos_failed' }, { status: 500 });
  }
});
