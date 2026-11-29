import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { fileUrl } from '@/lib/storage';
import type { UserProfileRow } from '@/lib/types';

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

export async function GET() {
  try {
    const db = getDb();
    const profile = db.prepare('SELECT * FROM user_profile ORDER BY id LIMIT 1').get() as UserProfileRow | undefined;

    let referenceImage: { id: number; imageUrl: string; createdAt: string } | null = null;
    if (profile) {
      const ref = db
        .prepare('SELECT * FROM reference_image WHERE profile_id = ? AND active = 1 ORDER BY id DESC LIMIT 1')
        .get(profile.id) as { id: number; path: string; created_at: string } | undefined;
      if (ref) {
        referenceImage = { id: ref.id, imageUrl: fileUrl('uploads', ref.path), createdAt: ref.created_at };
      }
    }

    return NextResponse.json({ profile: profile ? toProfile(profile) : null, referenceImage });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}

export async function PUT(req: NextRequest) {
  try {
    const db = getDb();
    const body: Record<string, unknown> = await req.json();

    const existing = db.prepare('SELECT id FROM user_profile ORDER BY id LIMIT 1').get() as { id: number } | undefined;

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
      vals.push(existing.id);

      db.prepare(`UPDATE user_profile SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
    } else {
      const info = db
        .prepare(
          `INSERT INTO user_profile (display_name, height_cm, weight_kg, build, fit_prefs, consent_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(
          typeof body.displayName === 'string' ? body.displayName : '',
          typeof body.heightCm === 'number' ? body.heightCm : null,
          typeof body.weightKg === 'number' ? body.weightKg : null,
          typeof body.build === 'string' ? body.build : '',
          typeof body.fitPrefs === 'string' ? body.fitPrefs : '',
          body.consent === true ? new Date().toISOString() : null
        );
      const profileRow = db.prepare('SELECT * FROM user_profile WHERE id = ?').get(info.lastInsertRowid) as UserProfileRow;
      return NextResponse.json({ profile: toProfile(profileRow) });
    }

    const profile = db.prepare('SELECT * FROM user_profile WHERE id = ?').get(existing.id) as UserProfileRow;
    return NextResponse.json({ profile: toProfile(profile) });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}