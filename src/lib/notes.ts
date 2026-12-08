import { getDb } from './db';
import { currentOwner } from './owner';

// Durable notes the agent keeps about the user: preferences, measurements,
// style opinions, dislikes — anything worth remembering across sessions. Fed
// into both the text agent and the voice agent on every turn.
export interface UserNote {
  id: number;
  content: string;
  created_at: string;
}

export function saveNote(content: string): UserNote {
  const db = getDb();
  const clean = content.trim().slice(0, 500);
  if (!clean) throw new Error('note content is required');
  // Avoid exact duplicates.
  const existing = db.prepare('SELECT * FROM user_note WHERE content = ? AND owner_id = ? LIMIT 1').get(clean, currentOwner()) as UserNote | undefined;
  if (existing) return existing;
  const info = db.prepare('INSERT INTO user_note (content, owner_id) VALUES (?, ?)').run(clean, currentOwner());
  return db.prepare('SELECT * FROM user_note WHERE id = ? AND owner_id = ?').get(info.lastInsertRowid, currentOwner()) as UserNote;
}

// Oldest-first so the list reads as an accumulating profile.
export function loadNotes(limit = 50): UserNote[] {
  return getDb().prepare('SELECT * FROM user_note WHERE owner_id = ? ORDER BY id ASC LIMIT ?').all(currentOwner(), limit) as UserNote[];
}

export function deleteNote(id: number): void {
  getDb().prepare('DELETE FROM user_note WHERE id = ? AND owner_id = ?').run(id, currentOwner());
}
