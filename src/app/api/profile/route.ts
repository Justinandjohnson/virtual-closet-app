import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { fileUrl } from '@/lib/storage';
import type { UserProfileRow } from '@/lib/types';
import { withOwner } from '@/lib/route';
import { currentOwner } from '@/lib/owner';

function toProfile(row: UserProfileRow) {
  return {
    id: row.id,
    displayName: row.display_name,
    heightCm: row.height_cm,
    weightKg: row.weight_kg,
    build: row.build,
    fitPrefs: row.fit_prefs,
    consentAt: row.consent_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export const GET = withOwner(async function GET() {
  try {
    const db = getDb();
    const owner = currentOwner();
    const profile = db.prepare('SELECT * FROM user_profile WHERE owner_id = ? ORDER BY id LIMIT 1').get(owner) as UserProfileRow | undefined;

    let referenceImage: { id: number; imageUrl: string; createdAt: string } | null = null;
    if (profile) {
      const ref = db
        .prepare('SELECT * FROM reference_image WHERE profile_id = ? AND active = 1 AND owner_id = ? ORDER BY id DESC LIMIT 1')
        .get(profile.id, owner) as { id: number; path: string; created_at: string } | undefined;
      if (ref) {
        referenceImage = { id: ref.id, imageUrl: fileUrl('uploads', ref.path), createdAt: ref.created_at };
      }
    }

    return NextResponse.json({ profile: profile ? toProfile(profile) : null, referenceImage });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
});

export const PUT = withOwner(async function PUT(req: NextRequest) {
  try {
    const db = getDb();
    const owner = currentOwner();
    const body: Record<string, unknown> = await req.json();

    const existing = db.prepare('SELECT id FROM user_profile WHERE owner_id = ? ORDER BY id LIMIT 1').get(owner) as { id: number } | undefined;

    if (existing) {
      const sets: string[] = [];
      const vals: (string | number | null)[] = [];

      const fields: [string, unknown][] = [
        ['display_name', body.displayName],
        ['height_cm', body.heightCm],
        ['weight_kg', body.weightKg],
        ['build', body.build],
        ['fit_prefs', body.fitPrefs],
      ];
      for (const [col, v] of fields) {
        if (v !== undefined) {
          sets.push(`${col} = ?`);
          if (typeof v === 'number') {
            vals.push(v);
          } else {
            vals.push(String(v));
          }
        }
      }
      if (body.consent === true) {
        sets.push("consent_at = datetime('now')");
      }
      sets.push("updated_at = datetime('now')");
      vals.push(existing.id, owner);

      db.prepare(`UPDATE user_profile SET ${sets.join(', ')} WHERE id = ? AND owner_id = ?`).run(...vals);
    } else {
      const info = db
        .prepare(
          `INSERT INTO user_profile (display_name, height_cm, weight_kg, build, fit_prefs, consent_at, owner_id)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          typeof body.displayName === 'string' ? body.displayName : '',
          typeof body.heightCm === 'number' ? body.heightCm : null,
          typeof body.weightKg === 'number' ? body.weightKg : null,
          typeof body.build === 'string' ? body.build : '',
          typeof body.fitPrefs === 'string' ? body.fitPrefs : '',
          body.consent === true ? new Date().toISOString() : null,
          owner
        );
      const profileRow = db.prepare('SELECT * FROM user_profile WHERE id = ? AND owner_id = ?').get(info.lastInsertRowid, owner) as UserProfileRow;
      return NextResponse.json({ profile: toProfile(profileRow) });
    }

    const profile = db.prepare('SELECT * FROM user_profile WHERE id = ? AND owner_id = ?').get(existing.id, owner) as UserProfileRow;
    return NextResponse.json({ profile: toProfile(profile) });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
});