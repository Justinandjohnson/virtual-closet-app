import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { logCall } from '@/lib/logger';
import { parseJson } from '@/lib/types';
import { isDecomposing, markDecomposeFailed, trackDecompose } from '@/app/api/_lib/work';
import { spendGuard } from '@/app/api/_lib/access';
import { errText, redactSecrets } from '@/app/api/_lib/guards';
import { withOwner } from '@/lib/route';
import { currentOwner } from '@/lib/owner';

export const POST = withOwner(async function POST(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  // Decomposition is a paid vision call, so gate it before touching any state.
  const gate = spendGuard();
  if (gate) return NextResponse.json(gate.body, { status: gate.status });
  try {
    const { id } = await params;
    const itemId = Number(id);
    if (!Number.isInteger(itemId)) {
      return NextResponse.json({ error: 'invalid item id' }, { status: 400 });
    }

    const db = getDb();
    const owner = currentOwner();
    const existing = db.prepare('SELECT id, decompose_status FROM closet_item WHERE id = ? AND owner_id = ?').get(itemId, owner) as
      | { id: number; decompose_status: string | null }
      | undefined;
    if (!existing) {
      return NextResponse.json({ error: 'item not found' }, { status: 404 });
    }
    // Don't stack duplicate work if a breakdown is already in flight.
    const inFlight = existing.decompose_status === 'queued' || existing.decompose_status === 'running';
    if (inFlight && isDecomposing(itemId)) {
      return NextResponse.json({ queued: false, itemId, note: 'already in progress' }, { status: 200 });
    }
    // Queued/running with no live worker means the process that started it
    // died; clear the marker so this request can retry instead of being told
    // "already in progress" forever.
    if (inFlight) markDecomposeFailed(itemId, owner);

    db.prepare("UPDATE closet_item SET decompose_status='queued' WHERE id=? AND owner_id=?").run(itemId, owner);
    // Run OUTSIDE the generation queue so a breakdown never delays a try-on.
    trackDecompose(itemId, owner);

    return NextResponse.json({ queued: true, itemId }, { status: 202 });
  } catch (err) {
    // A raw exception here can be a vision/provider body or a sqlite path.
    logCall('vision', 'decompose', { ok: false, error: redactSecrets(errText(err)).slice(0, 200) });
    return NextResponse.json({ error: 'could not queue the breakdown', code: 'decompose_failed' }, { status: 500 });
  }
});

export const GET = withOwner(async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const itemId = Number(id);
    if (!Number.isInteger(itemId)) {
      return NextResponse.json({ error: 'invalid item id' }, { status: 400 });
    }

    const db = getDb();
    const owner = currentOwner();
    const row = db
      .prepare(
        'SELECT id, category, colors, material, description, outfit_summary, garments, decompose_status FROM closet_item WHERE id=? AND owner_id=?'
      )
      .get(itemId, owner) as
      | {
          id: number;
          category: string;
          colors: string;
          material: string;
          description: string;
          outfit_summary: string | null;
          garments: string | null;
          decompose_status: string | null;
        }
      | undefined;
    if (!row) {
      return NextResponse.json({ error: 'item not found' }, { status: 404 });
    }

    return NextResponse.json({
      status: row.decompose_status ?? 'none',
      outfitSummary: row.outfit_summary ?? '',
      garments: parseJson(row.garments ?? '', []),
    });
  } catch {
    return NextResponse.json({ error: 'could not read the breakdown', code: 'decompose_read_failed' }, { status: 500 });
  }
});
