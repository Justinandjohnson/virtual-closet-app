import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { fileUrl } from '@/lib/storage';
import { parseJson } from '@/lib/types';
import { runTryOnJob } from '@/lib/jobs';
import { enqueue } from '@/lib/queue';
import type { TryOnJobRow } from '@/lib/types';
import { recordOperation } from '@/lib/agentOperations';
import { redactSecrets } from '@/app/api/_lib/guards';

// Retry a fit job: re-run the SAME outfit (recipe) as a fresh job.
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const db = getDb();
    const { id } = await params;
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const operationId = typeof body.operationId === 'string' ? body.operationId.trim().slice(0, 160) : '';
    if (operationId) {
      const prior = db.prepare('SELECT id, status FROM try_on_job WHERE operation_id = ?').get(operationId) as { id: number; status: string } | undefined;
      if (prior) {
        recordOperation(operationId, 'generate', prior.status === 'succeeded' ? 'completed' : prior.status === 'failed' ? 'failed' : 'pending', { jobId: prior.id, retriedFrom: Number(id), deduplicated: true }, prior.id);
        if (prior.status === 'queued') enqueue(() => runTryOnJob(prior.id));
        return NextResponse.json({ jobId: prior.id, status: prior.status, retriedFrom: Number(id), deduplicated: true }, { status: prior.status === 'queued' || prior.status === 'running' ? 202 : 200 });
      }
    }
    const row = db.prepare('SELECT * FROM try_on_job WHERE id = ?').get(id) as TryOnJobRow | undefined;
    if (!row) {
      return NextResponse.json({ error: 'job not found' }, { status: 404 });
    }
    const info = db
      .prepare(
        `INSERT OR IGNORE INTO try_on_job (recipe_id, provider, prompt, params, status, operation_id)
         VALUES (?, ?, ?, ?, 'queued', ?)`
      )
      .run(row.recipe_id, row.provider, row.prompt || '', row.params || '{}', operationId || null);
    if (operationId && info.changes === 0) {
      const prior = db.prepare('SELECT id, status FROM try_on_job WHERE operation_id = ?').get(operationId) as { id: number; status: string };
      recordOperation(operationId, 'generate', prior.status === 'succeeded' ? 'completed' : prior.status === 'failed' ? 'failed' : 'pending', { jobId: prior.id, retriedFrom: row.id, deduplicated: true }, prior.id);
      if (prior.status === 'queued') enqueue(() => runTryOnJob(prior.id));
      return NextResponse.json({ jobId: prior.id, status: prior.status, retriedFrom: row.id, deduplicated: true }, { status: prior.status === 'queued' || prior.status === 'running' ? 202 : 200 });
    }
    const jobId = Number(info.lastInsertRowid);
    recordOperation(operationId, 'generate', 'accepted', { jobId, retriedFrom: row.id }, jobId);
    enqueue(() => runTryOnJob(jobId));
    return NextResponse.json({ jobId, status: 'queued', retriedFrom: row.id }, { status: 202 });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const db = getDb();
    const { id } = await params;

    const row = db.prepare('SELECT * FROM try_on_job WHERE id = ?').get(id) as TryOnJobRow | undefined;
    if (!row) {
      return NextResponse.json({ error: 'job not found' }, { status: 404 });
    }

    let look: { id: number; imageUrl: string } | null = null;
    if (row.status === 'succeeded' && row.output_artifact_id) {
      const lookRow = db.prepare('SELECT id, image_path FROM generated_look WHERE id = ?').get(row.output_artifact_id) as
        | { id: number; image_path: string }
        | undefined;
      if (lookRow) {
        look = { id: lookRow.id, imageUrl: fileUrl('outputs', lookRow.image_path) };
      }
    }

    return NextResponse.json({
      ...row,
      error: row.error ? redactSecrets(row.error) : row.error,
      params: parseJson<Record<string, unknown>>(row.params, {}),
      look,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
