import { createHash } from 'node:crypto';
import { redactForgotten } from './memory-recall.js';
import type { ForgottenFact } from './memory-facts.js';

export interface RecalledMemoryEvidence {
  query: string;
  scope: { accountId: string; peerId: string; roomId?: string };
  result: Record<string, unknown>;
}

// Recheck live tombstones before handing old evidence to another stage. Keep
// identity/provenance fields intact and respect each source's original time.
export function redactedRecall<T>(value: T, forgotten: ForgottenFact[], at = 0, key = ''): T {
  if (!forgotten.length || key === 'scope' || /^(?:id|.*Id|.*Ids|provenance|status|kind|direction|assertion)$/u.test(key)) return value;
  if (typeof value === 'string') return redactForgotten(value,forgotten,at) as T;
  if (Array.isArray(value)) return value.map(row=>redactedRecall(row,forgotten,at,key)) as T;
  if (!value || typeof value !== 'object') return value;
  const row=value as Record<string,any>;
  const time=[row.sourceAt,row.source?.at,row.at,row.recordedAt,row.updatedAt]
    .map(time=>typeof time==='number'?time:typeof time==='string'?Date.parse(time):NaN).find(Number.isFinite)??at;
  return Object.fromEntries(Object.entries(row).map(([name,item])=>[name,redactedRecall(item,forgotten,time,name)])) as T;
}

// Use the existing recall prompt budget. Remove whole sources, never cut JSON,
// quotes or source IDs. The caller and the reviewer receive this same selection.
export const RECALL_RESULT_LIMIT = 9000;
const RECALL_TURN_LIMIT = 18000;
export function boundedRecall<T extends Record<string, any>>(material: T, limit = RECALL_RESULT_LIMIT): T {
  const result = structuredClone(material);
  // Exact speech survives bulky derived material on a history lookup.
  // Keep the journal's search ranking and leave the current-facts path alone.
  const history=result.purpose==='history'&&Array.isArray(result.messages)&&result.messages.some((r:any)=>r.speechUse);
  const lists = [result.history, result.handoff, result.ownLife, result.notes,
    result.publicContext?.rooms, history?undefined:result.messages, result.roomHistory?.messages,
    result.semantic?.hits, result.recalled, result.events, result.facts, history?result.messages:undefined].filter(Array.isArray) as unknown[][];
  for (const list of lists) {
    while (list.length && JSON.stringify(result).length > limit) { list.pop(); Object.assign(result, { truncated:true }); }
  }
  if (JSON.stringify(result).length > limit) {
    return { status: 'recall_budget_reached', truncated: true } as unknown as T;
  }
  return result;
}

export function createRecallEvidence(scope: RecalledMemoryEvidence['scope']) {
  const records: RecalledMemoryEvidence[] = [];
  const seen = new Map<string, Record<string, unknown>>();
  let version:string|undefined;
  return {
    records,
    align(next:string) {
      if(version!==next){records.length=0;seen.clear();version=next;}
    },
    capture<T extends Record<string, any>>(query: string, material: T): T {
      const signature = createHash('sha256').update(JSON.stringify(material)).digest('hex');
      const cached = seen.get(signature);
      if (cached) return cached as T;
      const existing = JSON.stringify(records).length;
      const available = RECALL_TURN_LIMIT - existing - JSON.stringify({ query, scope, result: {} }).length - 100;
      if (available < 80) return { status:'recall_budget_reached',truncated:true } as unknown as T;
      const result = boundedRecall(material, Math.max(0, Math.min(RECALL_RESULT_LIMIT,
        available)));
      records.push({ query, scope: { ...scope }, result }); seen.set(signature,result);
      return result;
    },
    clear() { records.length = 0; seen.clear(); },
  };
}
