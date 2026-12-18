import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { createMemoryStore } from './memory.js';
import type { MemoryEvent } from './memory-events.js';
import type { StoredMemoryFact } from './memory-fact-store.js';
import { expiredEvent, dayEnd } from './memory-selection.js';
import { consolidationWindow } from './consolidation-window.js';
import { logger } from './logger.js';

const day = 86400000;
const hash = (s:string) => createHash('sha256').update(s).digest('hex');
const path = (dir:string) => join(dir,'consolidation-watch.sqlite3');
type Memory = ReturnType<typeof createMemoryStore>;
type Change = MemoryEvent | StoredMemoryFact;
type Wait = { id:string; message:string; slot:string; actor:string; at:number; kind:string };
const slot = (actor:string, field:string) => hash(JSON.stringify([actor,field.normalize('NFKC').trim()]));

// Local work list only. No extracted text, model output, or copy of a forgotten
// statement. A pending reference must be re-opened through the journal mask.
function use<T>(dir:string, fn:(db:DatabaseSync)=>T) {
  const db = new DatabaseSync(path(dir));
  try {
    db.exec(`PRAGMA busy_timeout=100;
      CREATE TABLE IF NOT EXISTS pending(id TEXT PRIMARY KEY,message TEXT,slot TEXT,actor TEXT,at INTEGER,kind TEXT,weekly INTEGER);
      CREATE INDEX IF NOT EXISTS pending_actor ON pending(actor,at);
      CREATE INDEX IF NOT EXISTS pending_age ON pending(weekly);
      CREATE TABLE IF NOT EXISTS work(id TEXT PRIMARY KEY,revision INTEGER,signature TEXT,daily INTEGER,weekly INTEGER,flags TEXT);
      CREATE INDEX IF NOT EXISTS work_due ON work(daily);
      CREATE INDEX IF NOT EXISTS work_signature ON work(signature);
      CREATE TABLE IF NOT EXISTS links(id TEXT,source TEXT,PRIMARY KEY(id,source));
      CREATE INDEX IF NOT EXISTS links_source ON links(source);
      BEGIN IMMEDIATE;`);
    const result=fn(db);
    db.exec('COMMIT');
    return result;
  } finally { db.close(); }
}

export function deferChange(dir:string, actor:string, field:string, message:string, at:number, kind:'event'|'fact') {
  const key=slot(actor,field), id=hash(JSON.stringify([kind,key,message])).slice(0,24);
  use(dir,db=>db.prepare('INSERT OR IGNORE INTO pending VALUES(?,?,?,?,?,?,?)').run(id,message,key,hash(actor),at,kind,at+7*day));
  return id;
}

export function waiting(dir:string, actors:string[], since:number) {
  if (!existsSync(path(dir)) || !actors.length) return [];
  const keys=[...new Set(actors.map(hash))];
  return use(dir,db=>db.prepare('SELECT * FROM pending WHERE actor IN ('+keys.map(()=>'?').join(',')+
    ') AND at>? ORDER BY at DESC LIMIT 4').all(...keys,since) as Wait[]);
}

export function matchesWait(w:Wait, actor:string, field:string, kind:string, at:number) {
  return w.kind===kind && w.actor===hash(actor) && w.slot===slot(actor,field) && w.at<at;
}

export function trackChange(dir:string, row:Change, resolves?:string) {
  const fact='attribute' in row;
  const key=(fact?'fact:':'event:')+row.id;
  const signature=hash(JSON.stringify(fact?[row.subjectId,row.attribute,row.value,row.assertion]:
    [row.participants,row.title,row.scheduledAt,row.state]));
  use(dir,db=>{
    // Wake only siblings sharing an original source. A link is a review hint,
    // never authority to complete a plan or rewrite the other record.
    if(fact && row.supersedes) db.prepare("UPDATE work SET daily=0 WHERE id=?").run('fact:'+row.supersedes);
    db.prepare(`INSERT INTO work VALUES(?,?,?,0,0,'[]') ON CONFLICT(id) DO UPDATE SET
      revision=excluded.revision,signature=excluded.signature,daily=0,weekly=0`).run(key,row.revision,signature);
    for(const source of row.sources) {
      const ref=hash(JSON.stringify([source.speakerId,source.messageId]));
      db.prepare('INSERT OR IGNORE INTO links VALUES(?,?)').run(key,ref);
      db.prepare('UPDATE work SET daily=0 WHERE id IN (SELECT id FROM links WHERE source=?)').run(ref);
    }
    if(resolves) db.prepare('DELETE FROM pending WHERE id=?').run(resolves);
  });
}

function open(path:string) {
  return existsSync(path) ? new DatabaseSync(path,{readOnly:true}) : undefined;
}

// Run only on an idle tick. Due times persist across restarts. No writes to
// authoritative stores, no index refresh and no polling the chat transcript.
export function checkChanges(memory:Memory, peer:string, now:number, since:number) {
  const dir=memory.dir;
  if(!existsSync(path(dir))) return;
  const scope=memory.factContext.scope, scopeKey=JSON.stringify([scope.kind,scope.id]);
  return use(dir,db=>{
    const due=db.prepare('SELECT * FROM work WHERE daily<=? ORDER BY daily,rowid LIMIT 16').all(now);
    const outstanding=db.prepare('SELECT id FROM pending WHERE weekly<=? ORDER BY weekly LIMIT 16').all(now);
    for(const row of outstanding)db.prepare('UPDATE pending SET weekly=? WHERE id=?').run(now+7*day,row.id!);
    const counts:Record<string,number>={};
    const count=(flag:string)=>{counts[flag]=(counts[flag]??0)+1;};
    if(outstanding.length) counts.unresolved=Math.min(16,outstanding.length);
    let index:DatabaseSync|undefined, events:DatabaseSync|undefined;
    const start=performance.now();
    let checked=0;
    let summaries: {at:number;events:{id:string;revision:number}[]}[]|undefined;
    try {
      if(due.length) {
        index=open(join(dir,'semantic-'+hash(peer).slice(0,16)+'.sqlite3'));
        events=open(memory.events.path);
      }
      for(const item of due) {
        if(checked && performance.now()-start>25) break;
        checked++;
        const doc=String(item.id), [kind,id]=doc.split(':');
        const row=kind==='fact' ? memory.factContext.store.get(id,{scope}) : memory.events.get(id,scope);
        const flags=new Set<string>();
        const weekly=Number(item.weekly)<=now;
        if(!weekly) for(const f of JSON.parse(String(item.flags)))
          if(['duplicate','reinforcement'].includes(f)) flags.add(f);
        if(!row || row.revision!==item.revision) flags.add('version');
        if(row && 'attribute' in row) {
          const until=row.validTo ? Date.parse(row.validTo) :
            row.assertion==='plan' ? dayEnd(row.source.quote,row.source.at) : undefined;
          if(until!==undefined && until<=now) flags.add('expired');
        } else if(row && expiredEvent(row,now)) flags.add('expired');
        const indexed=index?.prepare('SELECT value FROM documents WHERE id=?').get(doc);
        if(indexed && (!row || String(row.revision)!==JSON.parse(String(indexed.value)).revision ||
            flags.has('expired'))) flags.add('index');
        if(kind==='event' && events) {
          summaries??=events.prepare('SELECT value FROM event_summaries WHERE scope=? ORDER BY rowid DESC LIMIT 24')
            .all(scopeKey).map(s=>JSON.parse(String(s.value)));
          if(summaries.some(s=>s.at>since && s.events.some(r=>r.id===id && r.revision!==row?.revision)))
            flags.add('summary');
        }
        if(weekly && row) {
          if(db.prepare('SELECT 1 FROM work WHERE signature=? AND id<>? LIMIT 1').get(item.signature!,doc))
            flags.add('duplicate');
          const unique=new Set(row.sources.map(s=>s.messageId)).size;
          const strength='attribute' in row?row.evidenceCount:row.reinforcementCount;
          if(unique<row.sources.length || (row.sources.length<8 && strength>unique)) flags.add('reinforcement');
        }
        if((flags.has('version') || (row && 'status' in row && row.status==='retracted')) && db.prepare('SELECT 1 FROM links a JOIN links b USING(source) WHERE a.id=? AND b.id<>a.id LIMIT 1').get(doc))
          flags.add('related');
        for(const f of flags) count(f);
        if(!row && !indexed && !flags.has('summary')) {
          db.prepare('DELETE FROM links WHERE id=?').run(doc);
          db.prepare('DELETE FROM work WHERE id=?').run(doc);
        } else {
          db.prepare('UPDATE work SET daily=?,weekly=?,flags=? WHERE id=?')
            .run(now+day,weekly?now+7*day:Number(item.weekly),JSON.stringify([...flags]),doc);
        }
      }
    } finally { events?.close(); index?.close(); }
    return {checked,counts,more:checked<due.length || due.length===16 || outstanding.length===16};
  });
}

export function idleChecks(memory:Memory, peer:string, now:number, root?:string) {
  if(!memory.safety.write || memory.factContext.policy?.readOnly) return;
  try {
    const window=consolidationWindow(true,root);
    if(!window || !existsSync(path(memory.dir))) return;
    const result=checkChanges(memory,peer,now,window.since);
    if(result?.checked || result?.counts.unresolved) logger.info('Memory consistency checks', result);
    return result?.more ? 60000 : day;
  } catch(error) {
    logger.warn('Memory consistency checks delayed',{error:String(error)});
    return 3600000;
  }
}
