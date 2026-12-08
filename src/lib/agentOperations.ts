import { getDb } from './db';
import { currentOwner } from './owner';

export type OperationStatus = 'accepted' | 'pending' | 'completed' | 'failed' | 'uncertain';

export function recordOperation(operationId: string, actionType: string, status: OperationStatus, result: Record<string, unknown> = {}, jobId?: number, error?: string): void {
  if (!operationId) return;
  getDb().prepare(
    `INSERT INTO agent_operation (operation_id, action_type, status, job_id, result_json, error, owner_id)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(operation_id) DO UPDATE SET
       status = CASE
         WHEN agent_operation.status = 'completed' THEN agent_operation.status
         WHEN agent_operation.status = 'failed' AND excluded.status IN ('accepted','pending') THEN agent_operation.status
         ELSE excluded.status
       END,
       job_id = COALESCE(agent_operation.job_id, excluded.job_id),
       result_json = excluded.result_json,
       error = excluded.error,
       updated_at = datetime('now')`,
  ).run(operationId, actionType, status, jobId ?? null, JSON.stringify(result), error ?? null, currentOwner());
}

export function getOperation(operationId: string): { operationId: string; actionType: string; status: OperationStatus; jobId: number | null; result: Record<string, unknown>; error: string | null } | null {
  const db = getDb();
  const row = db.prepare('SELECT * FROM agent_operation WHERE operation_id = ? AND owner_id = ?').get(operationId, currentOwner()) as
    | { operation_id: string; action_type: string; status: OperationStatus; job_id: number | null; result_json: string; error: string | null }
    | undefined;
  if (!row) return null;
  let result: Record<string, unknown> = {};
  try { result = JSON.parse(row.result_json) as Record<string, unknown>; } catch { result = {}; }
  let status = row.status;
  let error = row.error;
  if (row.job_id && (row.action_type === 'generate' || row.action_type === 'makeVideo')) {
    const table = row.action_type === 'generate' ? 'try_on_job' : 'video_job';
    const job = db.prepare(`SELECT status, error, updated_at < datetime('now','-3 minutes') AS stale FROM ${table} WHERE id = ? AND owner_id = ?`).get(row.job_id, currentOwner()) as { status: string; error: string | null; stale: number } | undefined;
    if (job) {
      if (job.stale && (job.status === 'queued' || job.status === 'running')) {
        error = 'interrupted by server restart';
        db.prepare(`UPDATE ${table} SET status = 'failed', error = ?, updated_at = datetime('now') WHERE id = ? AND status = ? AND owner_id = ?`).run(error, row.job_id, job.status, currentOwner());
        status = job.status === 'running' ? 'uncertain' : 'failed';
      } else {
        status = job.status === 'succeeded' ? 'completed' : job.status === 'failed' ? (row.status === 'uncertain' ? 'uncertain' : 'failed') : 'pending';
        error = job.error;
      }
      if (status !== row.status || error !== row.error) recordOperation(row.operation_id, row.action_type, status, result, row.job_id, error || undefined);
    }
  }
  return { operationId: row.operation_id, actionType: row.action_type, status, jobId: row.job_id, result, error };
}
