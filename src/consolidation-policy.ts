import type { ConsolidationBatch } from './consolidation.js';
import type { ConversationMessage } from './conversation.js';
import type { MemoryEvent } from './memory-events.js';
import type { StoredMemoryFact } from './memory-fact-store.js';
import { memorySearchTerms } from './memory-tokenizer.js';

export const BATCH_SIZE = 12;
export const MAX_WAIT_MS = 30 * 60_000;

// Hints can only expedite a batch. They never filter messages, establish
// attribution or authorize a change. Unrecognised wording still ages out.
const corrections = /[说记写打弄搞]错|纠正|更正|口误|笔误|别再叫|以后叫|不是.{1,32}(是|才对)|记住|别忘|忘掉|别记/u;
const changes = /过敏|搬到|搬家|搬走|现在住|离职|辞职|入职|换工作|分手|复合|结婚|染了|剪了/u;
const plans = /改[成为到期周下明后]|取消|推迟|延期|提前到|不去了|答应|约好|说定|一言为定|(?:明天|后天|今晚|下周|周[一二三四五六日天]|回头|等我|一会).{0,24}(?:给|见|发|去|来|还|接|找)|(?:已经|刚刚?).{0,15}(?:完成|办好|搞定|到了|回来了)/u;
export function expedited(row: ConversationMessage) {
  return corrections.test(row.text) || changes.test(row.text) || plans.test(row.text)
    || (row.direction === 'out' && /我会|我保证|我到时候|我(?:再|就)?给你(?:发|拍|看|带|找)/u.test(row.text));
}

export type BatchReason = 'priority' | 'size' | 'deadline' | 'volume';
export function scheduleBatch(batch: ConsolidationBatch, now: number) {
  const rows = batch.messages;
  if (!rows.length || batch.backfill || batch.retry || batch.summary) return;
  const oldest = Math.min(...rows.map(row => row.at));
  const ageMs = now - oldest;
  // A broken future timestamp must not postpone the whole journal indefinitely.
  const reason: BatchReason | undefined = rows.some(expedited) ? 'priority'
    : rows.length >= BATCH_SIZE ? 'size'
    : rows.reduce((n, row) => n + row.text.length, 0) >= 6000 ? 'volume'
    : !Number.isFinite(ageMs) || ageMs < 0 || ageMs >= MAX_WAIT_MS ? 'deadline' : undefined;
  return reason ? { reason, wait: 0 } : { wait: MAX_WAIT_MS - ageMs };
}

// Only prune unrelated background candidates. New source messages, unresolved
// entries and pending plans keep their original evidence, even without overlap.
export function relevantContext(messages: ConversationMessage[], unresolved: boolean) {
  const text = messages.map(row => row.text.slice(0, 3000)).join('\n');
  const broad = unresolved || messages.some(expedited) ||
    /上次|之前|原来|后来|那个|那件|那事|这件|上回|还是|改了|不对|其实|搞定|完了|还记得|已经|没了|不再|算了/u.test(text);
  const terms = new Set(broad ? [] : memorySearchTerms(text).filter(t => t.length >= 2));
  const overlaps = (s: string) => memorySearchTerms(s).some(term => terms.has(term));
  const refs = new Set(messages.map(m => (m.payload as any)?.replyTo?.sourceId).filter(Boolean));
  return {
    event: (e: MemoryEvent) => broad || e.state === 'planned' || e.state === 'ongoing'
      || e.sources.some(s => refs.has(s.messageId)) || overlaps(e.title + '\n' + e.detail),
    fact: (f: StoredMemoryFact) => broad || f.stable || f.assertion === 'plan'
      || f.sources.some(s => refs.has(s.messageId))
      || overlaps([f.attribute, f.value, ...f.topics].join('\n'))
  };
}
