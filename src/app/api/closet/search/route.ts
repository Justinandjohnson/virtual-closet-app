import { NextRequest, NextResponse } from 'next/server';
import { searchCloset, listCategory } from '@/lib/closetSearch';
import { withOwner } from '@/lib/route';

export const GET = withOwner(async function GET(req: NextRequest) {
  try {
    const q = req.nextUrl.searchParams.get('q') || '';
    const category = req.nextUrl.searchParams.get('category');
    const limit = Math.min(50, Math.max(1, Number(req.nextUrl.searchParams.get('limit')) || 20));

    const results = category ? listCategory(category, limit) : searchCloset(q, limit);

    return NextResponse.json({ count: results.length, results });
  } catch {
    return NextResponse.json({ error: 'closet search failed', code: 'search_failed' }, { status: 500 });
  }
});
