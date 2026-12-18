import type { FactSource, StoredMemoryFact } from './memory-fact-store.js';
import type { MemoryEvent } from './memory-events.js';
import type { ConversationMessage } from './conversation.js';
import { planEnd, expiredEvent, placeholder } from './memory-selection.js';

// A read-time decision, after audience, deletion and revision checks. Never
// persist it or use it to re-admit a source removed by one of those checks.
// Rank, strength, importance and repetition deliberately have no vote here.
type Origin = 'firsthand' | 'reported' | 'uncertain' | 'speech' | 'unverified';
type Use = 'fact' | 'plan' | 'event' | 'context' | 'history' | 'blocked';
export type Authority = { origin: Origin; use: Use };
const present = (s: unknown): s is string => typeof s === 'string' && !!s.trim();
const character = (id: string) => id.startsWith('character:');

function evidenceOrigin(sources: FactSource[], participants: string[], now: number): Origin {
  if (!Array.isArray(sources) || !sources.length || !Array.isArray(participants) || !participants.length)
    return 'unverified';
  for (const s of sources) {
    if (!s || !present(s.messageId) || !present(s.speakerId) || !present(s.quote)
      || placeholder(s.quote) || !Number.isFinite(Date.parse(s.at)) || Date.parse(s.at) > now) return 'unverified';
    if (character(s.speakerId) || s.messageId.startsWith('out:')) return 'speech';
    if (s.speakerId.startsWith('local_') || !participants.includes(s.speakerId)) return 'reported';
  }
  return 'firsthand';
}

export function factAuthority(f: StoredMemoryFact, now = Date.now()): Authority {
  if (!Number.isFinite(now) || !['active','superseded'].includes(f.status))
    return {origin:'unverified',use:'blocked'};
  const sources = Array.isArray(f.sources) ? [f.source, ...f.sources] : [f.source];
  const source = evidenceOrigin(sources, [f.subjectId], now);
  const origin = f.assertion === 'reported' ? 'reported' : f.assertion === 'uncertain' ? 'uncertain' : source;
  if(f.observation?.mode==='moment')return {origin,use:'history'};
  const start = Date.parse(f.validFrom);
  const end = f.validTo == null ? undefined : Date.parse(f.validTo);
  if (!Number.isFinite(start) || (end !== undefined && (!Number.isFinite(end) || end <= start)))
    return {origin,use:'context'};
  // A scheduled change may already have a successor while the old value
  // remains valid. A correction (retracted) is never a past truth.
  if ((f.status === 'superseded' && end === undefined) || (end !== undefined && now >= end))
    return {origin,use:'history'};
  if (origin !== 'firsthand' || !present(f.value)) return {origin,use:'context'};
  if (f.assertion === 'plan') {
    const until = end ?? planEnd(f.source.quote,f.source.at,f.stable,f.validFrom,f.attribute);
    return {origin,use:until !== undefined && until <= now ? 'history' : 'plan'};
  }
  return {origin,use:f.assertion === 'fact' && start <= now ? 'fact' : 'context'};
}

export function eventAuthority(event: MemoryEvent, now = Date.now()): Authority {
  const source = evidenceOrigin(event.sources, event.participants, now);
  const origin = event.state === 'uncertain' ? 'uncertain' : source;
  if (!Number.isFinite(now) || origin !== 'firsthand' || !present(event.title) || !present(event.detail))
    return {origin,use:'context'};
  if (event.state === 'completed' && event.happenedAt && !(Date.parse(event.happenedAt) <= now))
    return {origin,use:'context'};
  if (event.state === 'planned') {
    if (event.scheduledAt != null && !Number.isFinite(Date.parse(event.scheduledAt))) return {origin,use:'context'};
    return {origin,use:expiredEvent(event,now) ? 'history' : 'plan'};
  }
  return {origin,use:['ongoing','completed','cancelled'].includes(event.state) ? 'event' : 'context'};
}

export function usable(a: Authority, purpose: 'automatic' | 'review' | 'history' | 'summary' | 'reviewEvent') {
  if (a.use === 'blocked') return false;
  if (purpose === 'history') return true;
  if (purpose === 'summary') return a.origin === 'firsthand' && a.use !== 'context';
  if (purpose === 'review') return a.use === 'fact';
  if (purpose === 'reviewEvent') return a.use === 'event' || a.use === 'plan';
  return a.use === 'fact' || a.use === 'event' || a.use === 'plan';
}

// A delivered outgoing message establishes its own words, not the real-world
// state described in them. Callers must also check scope and delivery policy.
export function messageOrigin(row: Pick<ConversationMessage,'direction'|'text'>, quote: string): Origin {
  if (!present(quote) || placeholder(quote) || !row.text.includes(quote)) return 'unverified';
  if (row.direction === 'in') return 'firsthand';
  return row.direction === 'out' && row.text.split('\n【已发送的')[0].includes(quote) ? 'speech' : 'unverified';
}
