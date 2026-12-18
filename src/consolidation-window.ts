import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { DATA_DIR } from './constants.js';
import type { FactInput } from './memory-fact-store.js';

// Host-only limits. Never accept boundaries, identifiers or actor mappings
// from the extractor. Keep existing revision profiles independently enforced.
export interface Window { since: number; facts: number; events: number }
export function consolidationWindow(enabled: boolean, root = DATA_DIR): Window | undefined {
  if (!enabled) return;
  let raw: string;
  try { raw = readFileSync(join(root,'providers','consolidation-window.json'),'utf8'); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return; throw e; }
  const w = JSON.parse(raw);
  if (w?.version !== 1 || ![w.since,w.facts,w.events].every(n => Number.isSafeInteger(n) && n >= 0) || !w.since)
    throw Error('Invalid consolidation window');
  return { since:w.since, facts:w.facts, events:w.events };
}

export class AmbiguousChange extends Error {}
export class ReplayedSource extends Error {}

// Called inside the writer transaction. Search results supplied to the model
// are ranked and truncated and cannot establish absence of an earlier value.
export function checkSlot(db: DatabaseSync, f: FactInput, key: string, names: string[], window: Window) {
  const where = 'scope_key=? AND subject_id=? AND attribute IN (' + names.map(()=>'?').join(',') + ')';
  const args = [key,f.subjectId,...names];
  if (!(Date.parse(f.source.at) > window.since) ||
      db.prepare('SELECT 1 FROM facts WHERE '+where+' AND rowid<=? LIMIT 1').get(...args,window.facts))
    throw Error('Historical fact is read-only');
  if (db.prepare('SELECT 1 FROM facts WHERE '+where+' AND EXISTS (SELECT 1 FROM fact_sources WHERE fact_id=facts.id AND message_id=? AND speaker_id=?) LIMIT 1')
    .get(...args,f.source.messageId,f.source.speakerId!)) throw new ReplayedSource();
  if (db.prepare('SELECT 1 FROM facts WHERE '+where+
    " AND status='active' AND assertion=? AND value=? AND EXISTS (SELECT 1 FROM fact_sources WHERE fact_id=facts.id AND speaker_id=? AND quote=?) LIMIT 1")
    .get(...args,f.assertion??'fact',f.value.trim(),f.source.speakerId!,f.source.quote.trim())) throw new ReplayedSource();
  const assertion = f.assertion ?? 'fact';
  if (assertion !== 'fact') return;
  const at = new Date(f.validFrom ?? f.source.at).toISOString();
  const rows = db.prepare('SELECT id,value,revision,valid_from,valid_to FROM facts WHERE '+where+
    " AND status='active' AND assertion='fact' AND (valid_to IS NULL OR valid_to>?) LIMIT 3").all(...args,at);
  const old = rows[0];
  if (rows.length > 1) throw new AmbiguousChange('Several active values');
  if (f.supersedes) {
    if (!old || old.id !== f.supersedes || old.revision !== f.expectedRevision)
      throw Error('Fact revision changed; realign candidates');
    if (!f.changeKind || old.value === f.value.trim() || String(old.valid_from) > at)
      throw new AmbiguousChange('Replacement needs explicit evidence');
  } else if (old && (old.value !== f.value.trim() ||
      (old.valid_to ?? undefined) !== (f.validTo ? new Date(f.validTo).toISOString() : undefined) ||
      String(old.valid_from) > at)) {
    throw new AmbiguousChange('Incompatible current value');
  }
}
