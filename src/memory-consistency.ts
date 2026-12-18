import {createHash} from 'node:crypto';
import {dayTag,observationEnd} from './memory-observations.js';
import {readCorrections} from './memory-read-corrections.js';
import { existsSync,readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { conversationPath } from './conversation.js';
import { fingerprint,scopeOf } from './memory-revisions.js';
import type { MemoryScope } from './memory-fact-store.js';
import { planEnd,expiredEvent } from './memory-selection.js';

export interface SnapshotScope {
  directory:string; account:string; scope:MemoryScope;
  notesDir:string; peer?:string; journalDirectory?:string;
}
function read<T>(file:string,run:(db:DatabaseSync)=>T,empty:T):T {
  if(!existsSync(file))return empty;
  const db=new DatabaseSync(file,{readOnly:true});
  try {
    db.exec('PRAGMA busy_timeout=60; PRAGMA query_only=ON; BEGIN');
    return run(db);
  } finally {db.close();}
}
// A retired journal may predate revision triggers. Never migrate it on a
// read or treat every legacy snapshot as revision zero.
function hasTable(db:DatabaseSync,name:string){
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}
function journalRevision(db:DatabaseSync):number|string {
  if(hasTable(db,'source_meta')){
    const value=db.prepare("SELECT value FROM source_meta WHERE key='revision'").get()?.value;
    if(typeof value!=='number'||!Number.isSafeInteger(value)||value<0)throw Error('Invalid journal revision');
    return value;
  }
  const digest=createHash('sha256');
  for(const row of db.prepare('SELECT seq,id,at,direction,text,payload FROM messages ORDER BY seq').iterate())
    digest.update(JSON.stringify(row));
  if(hasTable(db,'contexts')){
    for(const row of db.prepare('SELECT message_id,profile FROM contexts ORDER BY message_id').iterate())
      digest.update(JSON.stringify(row));
  }
  return 'legacy:'+digest.digest('hex');
}
function json(file:string) {
  try {return JSON.parse(readFileSync(file,'utf8'));}
  catch(e) {if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
}

// Scope-local immutable stamps. No journal text or vector contents in the
// binding. New chat messages are handled by the request ledger independently.
// The clock contributes validity transitions only, never the time of day.
export function memorySnapshot(s:SnapshotScope,now=Date.now()) {
  const scope=scopeOf(s.scope), parts=new Map<string,string>(), invalid:unknown[]=[];
  const put=(id:string,value:unknown)=>parts.set(id,fingerprint(value));
  const state=json(join(s.notesDir,'memory.json'));
  for(const note of state?.notes??[]) {
    const expired=!!note.expiresAt && Date.parse(note.expiresAt)<=now;
    put('note:'+note.id,[note,expired]);
    if(expired)invalid.push(['note',note.id]);
  }
  const journal=s.peer ? read(conversationPath(s.account,s.peer,s.journalDirectory??s.directory),
    journalRevision,0):0;
  const corrections=json(join(s.directory,'providers','appearance-corrections.json'))?.records
    ?.filter((v:any)=>(v.accountId===s.account || v.accountId==='character:ruanruan') && Date.parse(v.at)<=now);
  read(join(s.directory,'memory-facts.sqlite3'),db=>{
    for(const f of db.prepare(`SELECT id,revision,valid_from,valid_to,status,assertion,stable,attribute,
        CASE WHEN assertion='plan' AND valid_to IS NULL THEN
          (SELECT json_array(quote,at) FROM fact_sources WHERE fact_id=f.id ORDER BY at DESC,source_key LIMIT 1)
        END AS plan,
        CASE WHEN assertion='fact' AND stable=0 AND instr(topics_json,?)>0 THEN
          (SELECT MAX(at) FROM fact_sources WHERE fact_id=f.id)
        END AS daily FROM facts f WHERE scope_key=? ORDER BY id`).all(dayTag,scope)) {
      const [quote,at]=f.plan?JSON.parse(String(f.plan)):[];
      const end=f.valid_to?Date.parse(String(f.valid_to)):quote?planEnd(quote,at,!!f.stable,String(f.valid_from),String(f.attribute)):undefined;
      const expired=(end!==undefined && end<=now)||(!!f.daily&&observationEnd(Date.parse(String(f.daily)))<=now);
      const future=f.assertion!=='plan' && Date.parse(String(f.valid_from))>now;
      put('fact:'+f.id,[f.revision,f.status,expired,future]);
      if(expired || f.status!=='active')invalid.push(['fact',f.id,f.status,expired]);
    }
  },undefined);
  read(join(s.directory,'memory-events.sqlite3'),db=>{
    for(const e of db.prepare(`SELECT id,revision,forgotten,
       CASE WHEN state='planned' AND forgotten=0 THEN value END AS plan
       FROM events WHERE scope=? ORDER BY id`).all(scope)) {
      const expired=!!e.plan && expiredEvent(JSON.parse(String(e.plan)),now);
      put('event:'+e.id,[e.revision,e.forgotten,expired]);
      if(expired || e.forgotten || Number(e.revision)>1)invalid.push(['event',e.id,e.revision,e.forgotten,expired]);
    }
    for(const row of db.prepare('SELECT id,value FROM event_summaries WHERE scope=? ORDER BY id').all(scope)){
      const summary=JSON.parse(String(row.value));
      put('summary:'+row.id,[summary,summary.events.map((r:{id:string})=>parts.get('event:'+r.id))]);
    }
  },undefined);
  const overlay=readCorrections(s.directory,s.scope,s.account,now);
  if(overlay.stamp.length)invalid.push(['readCorrections',overlay.stamp]);
  const fence=fingerprint([scope,journal,corrections,state?.forgotten??[],invalid]);
  const version=fingerprint([fence,[...parts]]);
  return {fence,version,select:(keys:string[],complete:boolean)=>complete?version:
    fingerprint([fence,keys.map(id=>[id,parts.get(id)])])};
}

// Validate only the citations present in a bounded result, never scan chat
// history. Foreign public scopes use their own audience and source guards.
type Cited = {source?:{messageId:string};sources?:{messageId:string}[];scope?:MemoryScope};
export function journalFilter(s:SnapshotScope,rows:Cited[]) {
  const refs=(v:Cited)=>v.scope && (v.scope.id!==s.scope.id || v.scope.kind!==s.scope.kind)
    ? [] : (v.sources??(v.source?[v.source]:[])).map(r=>r.messageId);
  const ids=[...new Set(rows.flatMap(refs).filter(id=>id?.startsWith('in:') || id?.startsWith('out:')))];
  if(!s.peer || !ids.length)return ()=>true;
  const blocked=read(conversationPath(s.account,s.peer,s.journalDirectory??s.directory),db=>{
    if(!hasTable(db,'contexts'))return new Set(ids);
    const q=db.prepare(`SELECT c.profile,json_extract(m.payload,'$.memoryPolicy.excludeFromLongTerm') AS excluded
      FROM messages m LEFT JOIN contexts c ON c.message_id=m.id WHERE m.id=?`);
    return new Set(ids.filter(id=>{
      const row=q.get(id);
      return row ? row.profile!=='companion'||!!row.excluded : id.startsWith('in:');
    }));
  },new Set<string>());
  return (row:Cited)=>refs(row).every(id=>!blocked.has(id));
}
