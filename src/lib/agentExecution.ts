import { AGENT_ACTIONS, isPaidAction } from './agentActions';

export type ActionStatus = 'completed' | 'accepted' | 'pending' | 'uncertain' | 'failed' | 'rejected' | 'skipped';

export interface AgentActionLike { type: string; [key: string]: unknown }

export interface ActionOutcome {
  operationId: string;
  actionId: string;
  actionType: string;
  status: ActionStatus;
  summary: string;
  retryable: boolean;
  errorCode?: string;
  jobId?: number;
  durationMs?: number;
}

export function validateActionShape(raw: unknown, allowVoiceOnly = true): { ok: boolean; action?: AgentActionLike; errorCode?: string; summary?: string } {
  if (!raw || typeof raw !== 'object') return { ok: false, errorCode: 'invalid_action', summary: 'Action must be an object.' };
  const candidate = raw as Record<string, unknown>;
  if (typeof candidate.type !== 'string') return { ok: false, errorCode: 'missing_action_type', summary: 'Action type is required.' };
  const spec = AGENT_ACTIONS.find((item) => item.type === candidate.type);
  if (!spec || (!allowVoiceOnly && spec.voiceOnly)) return { ok: false, errorCode: 'unknown_action', summary: `Unsupported action: ${candidate.type}.` };
  const allowed = new Set(['type', 'operationId', 'actionId', ...spec.params.map((param) => param.name)]);
  const unexpected = Object.keys(candidate).find((key) => !allowed.has(key));
  if (unexpected) return { ok: false, errorCode: 'unexpected_argument', summary: `Unexpected argument: ${unexpected}.` };
  const clean: AgentActionLike = { type: spec.type };
  for (const param of spec.params) {
    const value = candidate[param.name];
    if (value === undefined || value === null) {
      if (param.required) return { ok: false, errorCode: 'missing_argument', summary: `${param.name} is required.` };
      continue;
    }
    if (typeof value !== param.type) return { ok: false, errorCode: 'invalid_argument_type', summary: `${param.name} must be ${param.type}.` };
    if (param.type === 'number' && (!Number.isFinite(value) || !Number.isSafeInteger(value as number))) return { ok: false, errorCode: 'invalid_number', summary: `${param.name} must be a finite integer.` };
    if (param.enum && typeof value === 'string' && !param.enum.includes(value)) return { ok: false, errorCode: 'invalid_enum', summary: `${param.name} is not allowed.` };
    clean[param.name] = typeof value === 'string' ? value.slice(0, 500) : value;
  }
  return { ok: true, action: clean };
}

export function actionOutcome(action: AgentActionLike, operationId: string, actionId: string, status: ActionStatus, summary: string, extra: Partial<ActionOutcome> = {}): ActionOutcome {
  return { operationId, actionId, actionType: action.type, status, summary, retryable: false, ...extra };
}

export interface FitDraft { slots: Record<string, number>; garmentRefs: Record<string, string>; aesthetic: string; background: string }
export interface FitRequestSnapshot extends FitDraft { operationId: string; actionId: string; actionType: string; name: string }

export function snapshotFitRequest(draft: FitDraft, operationId: string, actionId: string, name: string, actionType = 'generate'): FitRequestSnapshot {
  return { operationId, actionId, actionType, name, slots: { ...draft.slots }, garmentRefs: { ...draft.garmentRefs }, aesthetic: draft.aesthetic, background: draft.background };
}

export function summarizeOutcomes(outcomes: ActionOutcome[]): string {
  if (!outcomes.length) return 'No app action was requested.';
  return outcomes.map((item) => `${item.actionType}: ${item.status} - ${item.summary}`).join('; ');
}

// ---- Spend guard -----------------------------------------------------------
// Every `generate` is a paid render, `makeVideo`/`generateBackground` are paid
// jobs, and `retagItem` is a paid vision call. A model that keeps emitting them
// used to run forever, so each turn/operation gets a hard, configurable budget.
const DEFAULT_MAX_PAID_ACTIONS = 3;
const PER_TYPE_CAPS: Record<string, number> = { makeVideo: 1, generateBackground: 1, retagItem: 2 };

export function paidActionBudget(): { total: number; perType: Record<string, number> } {
  const raw = Number(process.env.AGENT_MAX_PAID_ACTIONS_PER_TURN);
  const total = Number.isSafeInteger(raw) && raw > 0 ? raw : DEFAULT_MAX_PAID_ACTIONS;
  return { total, perType: PER_TYPE_CAPS };
}

export interface RefusedAction {
  type: string;
  errorCode: string;
  summary: string;
}

/** Drop paid actions past the per-turn budget and return a refusal the model
 *  can relay instead of silently running an unbounded batch. */
export function capPaidActions(actions: AgentActionLike[]): { actions: AgentActionLike[]; refused: RefusedAction[] } {
  const budget = paidActionBudget();
  const used = new Map<string, number>();
  let usedTotal = 0;
  const kept: AgentActionLike[] = [];
  const refused: RefusedAction[] = [];
  for (const action of actions) {
    if (!isPaidAction(action.type)) {
      kept.push(action);
      continue;
    }
    const typeUsed = used.get(action.type) ?? 0;
    const typeCap = budget.perType[action.type] ?? budget.total;
    if (usedTotal >= budget.total || typeUsed >= typeCap) {
      refused.push({
        type: action.type,
        errorCode: 'spend_cap',
        summary: `${action.type} was NOT run: this turn allows at most ${budget.total} paid action${budget.total === 1 ? '' : 's'} in total (and at most ${typeCap} for ${action.type}). Tell the user what was skipped and ask them to repeat the rest as a new request.`,
      });
      continue;
    }
    used.set(action.type, typeUsed + 1);
    usedTotal += 1;
    kept.push(action);
  }
  return { actions: kept, refused };
}
