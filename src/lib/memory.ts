import { getDb } from './db';
import { currentOwner } from './owner';

export interface MemoryTurn {
  id: number;
  conversation: string;
  role: 'user' | 'assistant';
  content: string;
  created_at: string;
}

const DEFAULT_MEMORY_LIMIT = 200;

// Keep the most recent N rows per conversation. The cap is read per append so
// an operator can change AGENT_MEMORY_LIMIT without a rebuild; bad values fall
// back to the default instead of disabling retention.
function memoryLimit(): number {
  const raw = process.env.AGENT_MEMORY_LIMIT;
  const parsed = raw === undefined ? NaN : Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_MEMORY_LIMIT;
  return Math.min(Math.floor(parsed), 10_000);
}

export function appendMemory(conversation: string, role: MemoryTurn['role'], content: string): void {
  const db = getDb();
  const limit = memoryLimit();
  // Insert and prune in one transaction: the old append-only behaviour let
  // agent_memory grow for the life of the install. Keeping the newest `limit`
  // rows is the retention policy; the read path already asks for 12.
  db.transaction(() => {
    db.prepare('INSERT INTO agent_memory (conversation, role, content, owner_id) VALUES (?, ?, ?, ?)').run(conversation, role, content, currentOwner());
    db.prepare(
      `DELETE FROM agent_memory
        WHERE conversation = ?
          AND owner_id = ?
          AND id NOT IN (
            SELECT id FROM agent_memory WHERE conversation = ? AND owner_id = ? ORDER BY id DESC LIMIT ?
          )`
    ).run(conversation, currentOwner(), conversation, currentOwner(), limit);
  })();
}

// Newest-last, capped at `limit` most recent turns.
export function loadMemory(conversation: string, limit = 12): MemoryTurn[] {
  const db = getDb();
  const rows = db
    .prepare('SELECT * FROM agent_memory WHERE conversation = ? AND owner_id = ? ORDER BY id DESC LIMIT ?')
    .all(conversation, currentOwner(), limit) as MemoryTurn[];
  return rows.reverse();
}

export function clearMemory(conversation: string): void {
  getDb().prepare('DELETE FROM agent_memory WHERE conversation = ? AND owner_id = ?').run(conversation, currentOwner());
}

export function listConversations(limit = 20): Array<{ conversation: string; last: string; turns: number }> {
  const db = getDb();
  return db
    .prepare(
      `SELECT conversation, MAX(created_at) AS last, COUNT(*) AS turns
       FROM agent_memory WHERE owner_id = ? GROUP BY conversation ORDER BY last DESC LIMIT ?`
    )
    .all(currentOwner(), limit) as Array<{ conversation: string; last: string; turns: number }>;
}