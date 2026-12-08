import { NextResponse } from 'next/server';
import { getOperation } from '@/lib/agentOperations';
import { withOwner } from '@/lib/route';

export const GET = withOwner(async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const operation = getOperation(id);
  if (!operation) return NextResponse.json({ error: 'operation not found' }, { status: 404 });
  return NextResponse.json(operation);
});
