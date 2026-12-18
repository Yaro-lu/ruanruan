import { ReplayedSource, type Window } from './consolidation-window.js';
import { requireRevisionWriter, boundScope, type RevisionPolicy } from './memory-changes.js';
import { migrateRevisions, commitRevision, head, slotOf, fingerprint } from './memory-revisions.js';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, openSync, closeSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import type { MemoryScope, FactSource } from './memory-fact-store.js';
import type { MemoryDocument } from './semantic-memory.js';
import { memorySearchTerms, memoryFtsQuery } from './memory-tokenizer.js';
import { memoryStrength } from './memory-retention.js';

export type EventState = 'planned' | 'ongoing' | 'completed' | 'cancelled' | 'uncertain';
export type EventAction = 'create' | 'change' | 'correction' | 'cancel' | 'complete' | 'reinforce';
export interface MemoryEvent {
  id: string; scope: MemoryScope; revision: number; title: string; detail: string;
  /** Derived, independently sourced announcements. Never accepted from EventInput. */
  progress?:{detail:string;announcedAt:string;messageId:string}[];
  participants: string[]; state: EventState; happenedAt: string; scheduledAt?: string;
  cause?: string; change: EventAction; importance: number; reinforcementCount: number;
  lastReinforcedAt: number; sources: FactSource[]; recordedAt: number;
}
export interface EventInput {
  action: EventAction; eventId?: string; expectedRevision?: number;
  title?: string; detail?: string; state?: EventState; happenedAt?: string; scheduledAt?: string;
  cause?: string; importance?: number; participants: string[]; source: FactSource;
  reinforce: boolean;
}
export interface EventSummary {
  id: string; text: string; events: { id: string; revision: number }[]; at: number;
}
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function key(scope: MemoryScope) {
  if (!scope?.id || !['private', 'group', 'work'].includes(scope.kind)) throw Error('Memory event requires a visibility scope');
  return JSON.stringify([scope.kind, scope.id]);
}
function text(value: unknown, name: string, max: number) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw Error(`Invalid event ${name}`);
  return value.trim();
}
function date(value: string) {
  if (!Number.isFinite(Date.parse(value))) throw Error('Invalid event date');
  return new Date(value).toISOString();
}
const placeholders = (rows: unknown[]) => rows.map(() => '?').join(',');

// Events are authoritative, source-backed records. The vector index and the
// cross-event summaries below are replaceable projections of these revisions.
export function createMemoryEventStore(directory: string, policy?:RevisionPolicy) {
  const path = join(directory, 'memory-events.sqlite3');
  function use<T>(write: boolean, absent: T, fn: (db: DatabaseSync) => T): T {
    if (!write && !existsSync(path)) return absent;
    if (write) {
      requireRevisionWriter(policy);
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      try { closeSync(openSync(path, 'wx', 0o600)); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
    }
    const db = new DatabaseSync(path, { readOnly: !write });
    try {
      db.exec(`PRAGMA busy_timeout=${write ? 1000 : 100}`);
      if (write) db.exec(`PRAGMA journal_mode=WAL;
        CREATE TABLE IF NOT EXISTS events(id TEXT PRIMARY KEY,scope TEXT NOT NULL,revision INTEGER NOT NULL,
          state TEXT NOT NULL,at INTEGER NOT NULL,value TEXT NOT NULL,terms TEXT NOT NULL,forgotten INTEGER NOT NULL DEFAULT 0);
        CREATE INDEX IF NOT EXISTS events_scope ON events(scope,forgotten,state,at);
        CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(id UNINDEXED,scope UNINDEXED,terms);
        CREATE TABLE IF NOT EXISTS event_versions(id TEXT NOT NULL,revision INTEGER NOT NULL,value TEXT NOT NULL,PRIMARY KEY(id,revision));
        CREATE TABLE IF NOT EXISTS event_sources(id TEXT NOT NULL,source_key TEXT NOT NULL,message_id TEXT NOT NULL,PRIMARY KEY(id,source_key));
        CREATE TABLE IF NOT EXISTS event_summaries(id TEXT PRIMARY KEY,scope TEXT NOT NULL,value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS summary_jobs(scope TEXT PRIMARY KEY,signature TEXT NOT NULL,at INTEGER NOT NULL);`);
      return fn(db);
    } finally { db.close(); }
  }
  function transaction<T>(db: DatabaseSync, fn: () => T) {
    db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); db.exec('COMMIT'); return result; }
    catch (e) { db.exec('ROLLBACK'); throw e; }
  }
  function get(id: string, scope: MemoryScope): MemoryEvent | undefined {
    return use(false, undefined, db => {
      const row = db.prepare('SELECT value FROM events WHERE id=? AND scope=? AND forgotten=0').get(id, key(scope));
      return row ? JSON.parse(String(row.value)) : undefined;
    });
  }
  function apply(scope: MemoryScope, input: EventInput, window?: Window): MemoryEvent {
    return use(true, undefined as never, db => transaction(db, () => {
      const scopeKey = key(scope), source = { ...input.source, at: date(input.source.at),
        messageId: text(input.source.messageId, 'source ID', 500), quote: text(input.source.quote, 'evidence', 1000) };
      if (!['create', 'change', 'correction', 'cancel', 'complete', 'reinforce'].includes(input.action)) throw Error('Invalid event action');
      const id = input.action === 'create' ? `ev_${digest([scopeKey, source.messageId, source.quote]).slice(0, 32)}` : text(input.eventId, 'ID', 80);
      const row = db.prepare('SELECT value,forgotten FROM events WHERE id=? AND scope=?').get(id, scopeKey);
      if (window && (!(Date.parse(source.at)>window.since) ||
          db.prepare('SELECT 1 FROM events WHERE id=? AND rowid<=?').get(id,window.events)))
        throw Error('Historical event is read-only');
      if(policy?.forward && (!(Date.parse(source.at)>policy.forward.since) ||
          db.prepare('SELECT 1 FROM events WHERE id=? AND rowid<=?').get(id,policy.forward.events)))
        throw Error('Historical event is read-only');
      if (row?.forgotten) throw Error('Forgotten event cannot be reimported');
      const previous: MemoryEvent | undefined = row ? JSON.parse(String(row.value)) : undefined;
      const sourceKey = digest([source.messageId, source.speakerId ?? '']);
      // Retrying the same delivered evidence must not increase strength, create
      // another event, or repeatedly apply an already committed transition.
      if(policy){
        boundScope(policy,scope);
        if(db.prepare(`SELECT 1 FROM event_sources s JOIN events e ON e.id=s.id WHERE e.scope=?
            AND e.forgotten=1 AND s.message_id=? LIMIT 1`).get(scopeKey,source.messageId))
          throw Error('Forgotten event source');
        if(source.speakerId!==policy.actor || !input.participants.includes(policy.actor) ||
            (previous && !previous.participants.includes(policy.actor)))throw Error('Invalid event authority');
      }
      if (previous && db.prepare('SELECT 1 FROM event_sources WHERE id=? AND source_key=?').get(id, sourceKey)) {
        if (window) throw new ReplayedSource();
        return previous;
      }
      if (input.action !== 'create' && (!previous || previous.revision !== input.expectedRevision)) throw Error('Event revision changed; realign candidates');
      if (previous && !input.participants.some(person => previous.participants.includes(person))) throw Error('Event update has no matching participant');
      const participants = previous?.participants ?? [...new Set(input.participants)];
      if (!participants.length || participants.length > 12) throw Error('Event participants require actual source identities');
      if (previous && Date.parse(source.at) < previous.recordedAt) throw Error('Older evidence cannot replace the current event');
      if (previous && ['completed', 'cancelled'].includes(previous.state)
        && input.action !== 'correction' && input.action !== 'reinforce')
        throw Error('Closed event requires explicit correction');
      if (previous && input.action === 'reinforce' && (
        (input.state !== undefined && input.state !== previous.state)
        || (input.importance !== undefined && input.importance !== previous.importance)
        || (input.detail !== undefined && input.detail !== previous.detail)
        || (input.title !== undefined && input.title !== previous.title)
        || (input.scheduledAt && date(input.scheduledAt) !== previous.scheduledAt)
        || (input.happenedAt && date(input.happenedAt) !== previous.happenedAt)
        || (input.cause !== undefined && input.cause !== previous.cause)))
        throw Error('Reinforcement cannot rewrite an event');
      const state = input.action === 'cancel' ? 'cancelled' : input.action === 'complete' ? 'completed'
        : input.action === 'reinforce' ? previous!.state : input.state ?? previous?.state ?? 'uncertain';
      if (!['planned', 'ongoing', 'completed', 'cancelled', 'uncertain'].includes(state)) throw Error('Invalid event state');
      const importance = input.importance ?? previous?.importance ?? 0.5;
      if (!Number.isFinite(importance) || importance < 0 || importance > 1) throw Error('Invalid event importance');
      const event: MemoryEvent = { id, scope, revision: (previous?.revision ?? 0) + 1,
        title: text(input.title ?? previous?.title, 'title', 100), detail: text(input.detail ?? previous?.detail, 'detail', 700),
        participants, state, happenedAt: date(input.happenedAt ?? previous?.happenedAt ?? source.at),
        scheduledAt: input.scheduledAt ? date(input.scheduledAt) : previous?.scheduledAt,
        cause: input.cause === undefined ? previous?.cause : text(input.cause, 'cause', 240),
        change: input.action, importance,
        reinforcementCount: (previous?.reinforcementCount ?? 0) + Number(input.reinforce),
        lastReinforcedAt: input.reinforce ? Date.parse(source.at) : previous?.lastReinforcedAt ?? Date.parse(source.at),
        recordedAt: Date.parse(source.at), sources: [...(input.action==='correction'?[]:previous?.sources ?? []), source].slice(-8) };
      if(policy) {
        boundScope(policy,scope);
        const actor=policy.actor;
        if(!actor || actor!==source.speakerId || participants.length!==1 || participants[0]!==actor)
          throw Error('Invalid event authority');
        const result=commitRevision(db,'events',{scope,actor,subject:actor,authority:'self'},
          {scope,actor,subject:actor,key:id,action:input.action==='reinforce'?'verify':'write',reason:input.action==='correction'?'corrected':'asserted',
            source:source.messageId,expected:head(db,scopeKey,slotOf(actor,id))},
          [source.quote,input.action,event.state,event.title,event.detail],()=>null);
        if(result.duplicate)throw Error('Missing original event');
      }
      const value = JSON.stringify(event), terms = memorySearchTerms([event.title, event.detail, event.cause ?? '', ...event.sources.map(s => s.quote)].join(' ')).join(' ');
      db.prepare(`INSERT INTO events VALUES(?,?,?,?,?,?,?,0) ON CONFLICT(id) DO UPDATE SET
        revision=excluded.revision,state=excluded.state,at=excluded.at,value=excluded.value,terms=excluded.terms`)
        .run(id, scopeKey, event.revision, state, event.recordedAt, value, terms);
      db.prepare('INSERT INTO event_versions VALUES(?,?,?)').run(id, event.revision, value);
      db.prepare('INSERT INTO event_sources VALUES(?,?,?)').run(id, sourceKey, source.messageId);
      db.prepare('DELETE FROM events_fts WHERE id=?').run(id);
      db.prepare('INSERT INTO events_fts VALUES(?,?,?)').run(id, scopeKey, terms);
      return JSON.parse(value) as MemoryEvent;
    }));
  }
  function candidates(scope: MemoryScope, query: string, options: { limit?: number; participants?: string[]; history?: boolean } = {}) {
    return use(false, [] as MemoryEvent[], db => {
      const scopeKey = key(scope), match = memoryFtsQuery(query);
      const lexical = match ? db.prepare(`SELECT e.value FROM events_fts f JOIN events e ON e.id=f.id
        WHERE events_fts MATCH ? AND e.scope=? AND e.forgotten=0 ORDER BY bm25(events_fts) LIMIT 24`).all(match, scopeKey) : [];
      // Pending/recent candidates are always supplied, including when "明天的事
      // 改周六" shares no nouns with a plan made days earlier.
      const recent = db.prepare(`SELECT value FROM events WHERE scope=? AND forgotten=0
        ORDER BY CASE WHEN state IN ('planned','ongoing') THEN 0 ELSE 1 END,at DESC LIMIT 24`).all(scopeKey);
      const rows = [...new Map([...lexical, ...recent].map(row => {
        const event = JSON.parse(String(row.value)) as MemoryEvent; return [event.id, event] as const;
      })).values()];
      return rows.filter(event => !options.participants?.length || event.participants.some(id => options.participants!.includes(id)))
        .filter(event => options.history || event.state === 'planned' || event.state === 'ongoing' || memoryStrength(eventDocument(event)) >= 0.08)
        .slice(0, Math.max(1, Math.min(24, options.limit ?? 12)));
    });
  }
  function history(id: string, scope: MemoryScope) {
    return use(false, [] as MemoryEvent[], db => db.prepare(`SELECT v.value FROM event_versions v JOIN events e ON e.id=v.id
      WHERE v.id=? AND e.scope=? AND e.forgotten=0 ORDER BY v.revision DESC LIMIT 12`).all(id, key(scope))
      .map(row => JSON.parse(String(row.value)) as MemoryEvent));
  }
  // Ordinary recall cannot use a discarded version as historical truth.
  // The unfiltered history API stays available to the local audit tools.
  function timeline(id: string, scope: MemoryScope) {
    const rows = history(id, scope);
    const correction = rows.findIndex(v => v.change === 'correction');
    return correction < 0 ? rows : rows.slice(0, correction + 1);
  }
  function forget(id: string, scope: MemoryScope) {
    return use(true, false, db => transaction(db, () => {
      if(policy) {
        if(policy.forward && db.prepare('SELECT 1 FROM events WHERE id=? AND rowid<=?').get(id,policy.forward.events))
          throw Error('Historical event is read-only');
        const s=boundScope(policy,scope),actor=policy.maintenanceReset?'maintenance:reset':policy.actor;
        const row=db.prepare('SELECT value FROM events WHERE id=? AND scope=? AND forgotten=0').get(id,s);
        if(!row)return false;
        const event=JSON.parse(String(row.value)) as MemoryEvent;
        if(!policy.maintenanceReset && (event.participants.length!==1||event.participants[0]!==actor))
          throw Error('Cannot forget another event');
        if(!event.participants.length)throw Error('Missing event owner');
        for(const subject of new Set(event.participants)){
          commitRevision(db,'events',{scope,actor,subject,authority:policy.maintenanceReset?'curator':'self'},
            {scope,actor,subject,key:id,action:'forget',reason:'requested',source:fingerprint(['forget',id]),
             expected:head(db,s,slotOf(subject,id))},null,()=>null);
        }
      }
      const changed = db.prepare("UPDATE events SET forgotten=1,revision=revision+1,value='{}',terms='' WHERE id=? AND scope=? AND forgotten=0").run(id, key(scope)).changes;
      if (!changed) return false;
      db.prepare('DELETE FROM events_fts WHERE id=?').run(id);
      db.prepare("UPDATE event_versions SET value='{}' WHERE id=?").run(id);
      // Summary reads also check revisions, so a concurrent query cannot see
      // the old claim even before this optional physical cleanup finishes.
      for (const row of db.prepare('SELECT id,value FROM event_summaries WHERE scope=?').all(key(scope))) {
        const summary = JSON.parse(String(row.value)) as EventSummary;
        if (summary.events.some(ref => ref.id === id)) db.prepare('DELETE FROM event_summaries WHERE id=?').run(row.id);
      }
      return true;
    }));
  }
  function forgetScope(scope: MemoryScope, participant?: string) {
    const ids = use(false, [] as string[], db => db.prepare('SELECT id,value FROM events WHERE scope=? AND forgotten=0').all(key(scope))
      .filter(row => !participant || (JSON.parse(String(row.value)) as MemoryEvent).participants.includes(participant)).map(row => String(row.id)));
    return ids.reduce((count, id) => count + Number(forget(id, scope)), 0);
  }
  function forgetSources(scope: MemoryScope, messageIds: string[]) {
    if (!messageIds.length) return 0;
    const ids = use(false, [] as string[], db => db.prepare(`SELECT DISTINCT e.id FROM events e JOIN event_sources s ON s.id=e.id
      WHERE e.scope=? AND e.forgotten=0 AND s.message_id IN (${placeholders(messageIds)})`).all(key(scope), ...messageIds).map(row => String(row.id)));
    return ids.reduce((count, id) => count + Number(forget(id, scope)), 0);
  }
  function summaries(scope: MemoryScope): EventSummary[] {
    return use(false, [] as EventSummary[], db => db.prepare('SELECT value FROM event_summaries WHERE scope=? ORDER BY rowid DESC LIMIT 24')
      .all(key(scope)).flatMap(row => {
        const summary = JSON.parse(String(row.value)) as EventSummary;
        const valid = summary.events.every(ref => {
          const event = db.prepare('SELECT revision,forgotten FROM events WHERE id=? AND scope=?').get(ref.id, key(scope));
          return event && !event.forgotten && Number(event.revision) === ref.revision;
        });
        return valid ? [summary] : [];
      }));
  }
  function invalidateSummaries(scope:MemoryScope) {
    if(policy?.forward)return 0;
    if(!policy)throw Error('Memory revisions disabled');
    const s=boundScope(policy,scope);
    return use(true,0,db=>transaction(db,()=>{
      const stale=db.prepare('SELECT id,value FROM event_summaries WHERE scope=?').all(s).filter(row=>{
        const summary=JSON.parse(String(row.value)) as EventSummary;
        return summary.events.some(ref=>!db.prepare('SELECT 1 FROM events WHERE scope=? AND id=? AND revision=? AND forgotten=0')
          .get(s,ref.id,ref.revision));
      });
      for(const row of stale)db.prepare('DELETE FROM event_summaries WHERE scope=? AND id=?').run(s,row.id);
      if(stale.length)db.prepare('DELETE FROM summary_jobs WHERE scope=?').run(s);
      return stale.length;
    }));
  }
  function summaryBatch(scope: MemoryScope, now = Date.now(), window?: Window) {
    if(policy?.forward)return;
    const events = candidates(scope, '', { limit: 12, history: true }).filter(event => event.state !== 'uncertain'
      && (!window || event.sources.every(s=>Date.parse(s.at)>window.since))).map(event => {
      const original = use(false, undefined as MemoryEvent | undefined, db => {
        const row = db.prepare('SELECT value FROM event_versions WHERE id=? ORDER BY revision LIMIT 1').get(event.id);
        return row ? JSON.parse(String(row.value)) as MemoryEvent : undefined;
      });
      return !policy && !window && original?.sources?.[0] ? { ...event, sources: [...new Map([original.sources[0], ...event.sources].map(source => [source.messageId, source])).values()] } : event;
    });
    if (events.length < 3) return;
    const signature = digest(events.map(e => [e.id, e.revision]));
    const last = use(false, undefined, db => db.prepare('SELECT signature,at FROM summary_jobs WHERE scope=?').get(key(scope)));
    if (last && (last.signature === signature || now - Number(last.at) < 86400000)) return;
    return { signature, events };
  }
  function saveSummaries(scope: MemoryScope, batch: { signature: string; events: MemoryEvent[] }, claims: { text: string; eventIds: string[] }[]) {
    if(policy?.forward)return 0;
    if (!Array.isArray(claims) || claims.length > 3) throw Error('Invalid cross-event summary');
    return use(true, 0, db => transaction(db, () => {
      const accepted = claims.map(claim => {
        const references = [...new Set(claim.eventIds)];
        if (references.length < 2 || references.length > 8) throw Error('Summary needs two to eight original events');
        const refs = references.map(id => {
          const original = batch.events.find(e => e.id === id), current = db.prepare('SELECT revision,forgotten FROM events WHERE id=? AND scope=?').get(id, key(scope));
          if (!original || !current || current.forgotten || Number(current.revision) !== original.revision) throw Error('Summary sources changed');
          return { id, revision: original.revision };
        });
        return { id: `sum_${digest([key(scope), references.sort()]).slice(0, 32)}`, text: text(claim.text, 'summary', 500), events: refs, at: Date.now() };
      });
      for (const summary of accepted) db.prepare('INSERT OR REPLACE INTO event_summaries VALUES(?,?,?)').run(summary.id, key(scope), JSON.stringify(summary));
      db.prepare('INSERT OR REPLACE INTO summary_jobs VALUES(?,?,?)').run(key(scope), batch.signature, Date.now());
      return accepted.length;
    }));
  }
  // A correction starts a fresh evidence chain. Withdraw the preceding
  // citations from free-text recall without modifying the journal or history.
  function forgottenSources(scope:MemoryScope) {
    return use(false,[] as string[],db=>db.prepare('SELECT DISTINCT message_id FROM event_sources JOIN events USING(id) WHERE scope=? AND forgotten=1')
      .all(key(scope)).map(r=>String(r.message_id)));
  }
  function correctionSources(scope: MemoryScope) {
    return use(false, [] as string[], db => db.prepare(`SELECT DISTINCT s.message_id FROM events e
      JOIN event_sources s ON s.id=e.id WHERE e.scope=? AND e.forgotten=0 AND e.revision>1
      AND NOT EXISTS (SELECT 1 FROM json_each(e.value,'$.sources') c WHERE json_extract(c.value,'$.messageId')=s.message_id)
      AND EXISTS (SELECT 1 FROM event_versions v WHERE v.id=e.id AND json_extract(v.value,'$.change')='correction'
        AND EXISTS (SELECT 1 FROM event_versions old, json_each(old.value,'$.sources') item
          WHERE old.id=e.id AND old.revision<v.revision AND json_extract(item.value,'$.messageId')=s.message_id))`)
      .all(key(scope)).map(r => String(r.message_id)));
  }
  function related(scope: MemoryScope, ids: string[]) {
    if (!ids.length) return [];
    return use(false, [] as MemoryEvent[], db => db.prepare(`SELECT e.value FROM events e
      WHERE e.scope=? AND e.forgotten=0 AND EXISTS (SELECT 1 FROM event_sources s
        WHERE e.id=s.id AND s.message_id IN (${placeholders(ids)}))`)
      .all(key(scope), ...ids).map(r => JSON.parse(String(r.value)) as MemoryEvent));
  }
  function documents(scope: MemoryScope) {
    const events = use(false, [] as MemoryEvent[], db => db.prepare('SELECT value FROM events WHERE scope=? AND forgotten=0 ORDER BY at DESC LIMIT 2000').all(key(scope))
      .map(row => JSON.parse(String(row.value)) as MemoryEvent));
    return [...events.map(eventDocument), ...summaries(scope).map(summary => summaryDocument(summary, events))];
  }
  return { path, timeline, related, correctionSources, forgottenSources, migrateRevisions:()=>use(true,undefined,db=>migrateRevisions(db,'events')), get, apply, candidates, history, forget, forgetScope, forgetSources, summaries, invalidateSummaries, summaryBatch, saveSummaries, documents };
}

export function eventDocument(event: MemoryEvent): MemoryDocument {
  const pending = ['planned', 'ongoing'].includes(event.state)
    && (!event.scheduledAt || Date.now() - Date.parse(event.scheduledAt) < 14 * 86400000);
  return { id: `event:${event.id}`, kind: 'event', text: JSON.stringify({ title: event.title, detail: event.detail,
    participants: event.participants, state: event.state, happenedAt: event.happenedAt,
    scheduledAt: event.scheduledAt, cause: event.cause, change: event.change, progress:event.progress }),
    at: event.recordedAt, sourceIds: event.sources.map(s => s.messageId), provenance: 'sourced_event',
    revision: String(event.revision), importance: event.importance, reinforcementCount: event.reinforcementCount,
    lastReinforcedAt: event.lastReinforcedAt, protected: pending };
}
export function summaryDocument(summary: EventSummary, events: MemoryEvent[]): MemoryDocument {
  return { id: `summary:${summary.id}`, kind: 'summary', text: summary.text, at: summary.at,
    sourceIds: [...new Set(events.filter(e => summary.events.some(ref => ref.id === e.id)).flatMap(e => e.sources.map(s => s.messageId)))],
    provenance: 'derived_from_source_events', revision: digest(summary.events), importance: 0.8 };
}
