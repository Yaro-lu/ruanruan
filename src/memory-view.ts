import type {readCorrections} from './memory-read-corrections.js';
import { DatabaseSync } from 'node:sqlite';
import { attributeOf, boundScope, type RevisionPolicy } from './memory-changes.js';
import { assertRevisions, fingerprint, slotOf, type RevisionDomain } from './memory-revisions.js';
import type { createMemoryFactStore, MemoryScope } from './memory-fact-store.js';
import type { createMemoryEventStore } from './memory-events.js';
import type { ForgottenFact } from './memory-facts.js';
import { redactForgotten } from './memory-recall.js';

type Facts=ReturnType<typeof createMemoryFactStore>;
type Events=ReturnType<typeof createMemoryEventStore>;
type Query={
  persona:'ruanruan'; scope:MemoryScope; subject:string; query:string; fields?:readonly string[];
  purpose:'current'|'history'|'audit'; at?:string;
};
function read<T>(path:string,domain:RevisionDomain,fn:(db:DatabaseSync)=>T):T{
  const db=new DatabaseSync(path,{readOnly:true});
  try{
    db.exec('PRAGMA query_only=ON;PRAGMA busy_timeout=75; BEGIN');
    assertRevisions(db,domain);
    return fn(db);
  }finally{db.close();}
}
function snapshot(db:DatabaseSync,scope:string) {
  const heads=db.prepare('SELECT target,version FROM rr_heads WHERE scope=? ORDER BY target').all(scope);
  const barriers=db.prepare('SELECT target,generation FROM rr_barriers WHERE scope=? ORDER BY target').all(scope);
  const pending=db.prepare("SELECT target,version,kind FROM rr_pending WHERE scope=? AND resolved IS NULL ORDER BY target,version").all(scope);
  return {heads,barriers,pending};
}

// Build a scoped exclusion set from authoritative rows, never a copy of chat
// text. A stale lexical/vector result must pass this check again after I/O.
export function createMemoryView(policy:RevisionPolicy,facts:Facts,events:Events,
    forgotten:()=>ForgottenFact[],allowAudit=false,
    rank?:(query:string,extra:MemoryScope[],limit:number,related:string[])=>ReturnType<Facts['search']>,
    corrections?:(scope:MemoryScope,at:number)=>ReturnType<typeof readCorrections>) {
  const scope=boundScope(policy,policy.scope);
  // Reuse only target hashes within this synchronous lookup. Read the
  // barriers, evidence, timestamps and revision heads afresh on each pass.
  function snapshotAt(at=Date.now(),targets=new Map<string,Map<string,string>>()) {
    const when=new Date(at).toISOString(),blocked=new Set<string>(),excluded=new Set<string>();
    const mask=forgotten();
    const overlay=corrections?.(policy.scope,at);
    // Only already-visible, exact targets can gain a corrected start time.
    const ids=overlay?.edits.targets.filter(id=>id.startsWith('mf_'))??[];
    const adjusted=new Map<string,ReturnType<Facts['search']>[number]>();
    if(ids.length&&overlay)for(const raw of facts.forView({scope:policy.scope,ids,includeHistory:true})){
      const f=overlay.fact(raw);
      if(f&&f!==raw&&f.status==='active'&&f.sources.every(s=>Date.parse(s.at)<=at))adjusted.set(raw.id,f);
    }
    const a=read(facts.path,'facts',db=>{
      const state=snapshot(db,scope);
      const pending=new Set(state.pending.filter(x=>x.kind==='conflict').map(x=>x.target));
      const barriers=new Set(state.barriers.map(x=>x.target));
      const rows=db.prepare(`SELECT f.id,subject_id,attribute,assertion,valid_from,valid_to,status,s.message_id
          FROM facts f LEFT JOIN fact_sources s ON s.fact_id=f.id WHERE f.scope_key=? ORDER BY f.id,s.message_id`).all(scope);
      for(const row of rows){
        const subject=String(row.subject_id), attribute=String(row.attribute);
        let fields=targets.get(subject);
        if(!fields)targets.set(subject,fields=new Map());
        let target=fields.get(attribute);
        if(!target)fields.set(attribute,target=slotOf(subject,attributeOf(policy,attribute).key));
        const mapped=adjusted.get(String(row.id));
        const effective=mapped&&mapped.subjectId!==subject
          ?slotOf(mapped.subjectId,attributeOf(policy,attribute).key):target;
        if(pending.has(effective)||barriers.has(effective)||row.status==='forgotten'||row.status==='retracted'||row.assertion==='uncertain'||row.assertion==='reported'||
          (row.assertion!=='plan' && (mapped?.validFrom??String(row.valid_from))>when)||
          (row.valid_to && String(row.valid_to)<=when)||pending.has(target)||barriers.has(target)){
          excluded.add('fact:'+String(row.id));
          if(row.message_id)blocked.add(String(row.message_id));
        }
      }
      return state;
    });
    const b=read(events.path,'events',db=>{
      const state=snapshot(db,scope);
      for(const row of db.prepare(`SELECT e.id,e.forgotten,s.message_id FROM events e
          JOIN event_sources s ON s.id=e.id WHERE e.scope=? ORDER BY e.id,s.message_id`).all(scope)){
        if(row.forgotten){
          blocked.add(String(row.message_id));
          excluded.add('event:'+String(row.id));
        }else if(blocked.has(String(row.message_id)))excluded.add('event:'+String(row.id));
      }
      return state;
    });
    // A group session is shared. The exclusion set above already covers every
    // participant. A speaker change alone must not retire the room's thread.
    const fence=fingerprint([scope,policy.scope.kind==='group'?null:policy.actor,policy.attributes,a.barriers,b.barriers,a.pending,
      [...blocked].sort(),[...excluded].sort(),mask.map(x=>[x.id,x.at,x.marker?.digest])]);
    const version=fingerprint([fence,a.heads,b.heads,...overlay?.stamp??[]]);
    const allows=(id:string)=>!blocked.has(id);
    const clean=(text:string,at=0)=>redactForgotten(text,mask,at)===text;
    const eligible=(doc:{id:string;sourceIds?:string[];text?:string;at?:number})=>
      !excluded.has(doc.id) && (doc.sourceIds??[]).every(allows) && (!doc.text||clean(doc.text,doc.at));
    const message=(row:{id:string;text:string;at:number;payload?:unknown;replyTo?:unknown})=>{
      const reply:any=row.replyTo??(row.payload as any)?.chatContext?.replyTo;
      return allows(row.id)&&clean(row.text,row.at)&&(!reply||
        ((!reply.sourceId||allows(reply.sourceId))&&(!reply.text||clean(reply.text))));
    };
    return {adjusted,fence,version,allows,eligible,clean,message,blocked,restricted:!!(blocked.size||mask.length||excluded.size),
      pending:a.pending};
  }

  function inspect(q:Query,ranking?:{limit:number;related:string[]}) {
    if(q.persona!=='ruanruan'||!q.subject||q.subject!==policy.actor||boundScope(policy,q.scope)!==scope ||
       !['current','history','audit'].includes(q.purpose))throw Error('Unauthorized memory view');
    if(q.purpose==='audit'&&!allowAudit)throw Error('Audit requires an authorized reader');
    if(q.purpose==='history'&&!q.at)throw Error('Historical view requires an instant');
    if(q.purpose==='current'&&q.at)throw Error('Current view does not accept an override');
    const at=q.at?Date.parse(q.at):Date.now(),instant=new Date(at).toISOString();
    const targets=new Map<string,Map<string,string>>();
    const before=snapshotAt(Date.now(),targets),filtered=q.purpose==='history'?snapshotAt(at,targets):before;
    // Ranked reads belong inside the same before/after revision check.
    const ranked=ranking&&rank?rank(q.query,[],ranking.limit,ranking.related):[];
    const subjectIds=[q.subject],scopeArg={scope:policy.scope,subjectIds};
    const rows=q.purpose==='audit'?[]:facts.forView({...scopeArg,at:instant,query:q.query,limit:128},q.fields);
    if(q.purpose!=='audit'&&filtered.adjusted.size){
      const ids=[...filtered.adjusted.values()].filter(f=>f.subjectId===q.subject&&!rows.some(x=>x.id===f.id)).map(f=>f.id);
      if(ids.length)rows.push(...facts.forView({scope:q.scope,ids,query:q.query,includeHistory:true},q.fields));
    }
    const values=rows.filter(f=>filtered.eligible({id:'fact:'+f.id,text:f.value,at:Date.parse(f.source.at)}));
    if(q.purpose==='history')for(const value of values){
      value.priorSources=value.priorSources?.filter(s=>Date.parse(s.at)<=at);
    }
    const records=ranking||q.purpose==='audit'?[]:events.candidates(q.scope,q.query,{history:q.purpose==='history',limit:24})
      .filter(e=>e.participants.includes(q.subject)).flatMap(latest=>{
        let event=latest;
        if(q.purpose==='history'){
          const versions=events.history(latest.id,q.scope);
          const cutoff=versions.find(v=>v.change==='correction')?.revision??0;
          const prior=versions.find(v=>v.revision>=cutoff&&v.recordedAt<=at);
          if(!prior)return [];
          event=prior;
        }
        if(event.recordedAt>at||!filtered.eligible({id:'event:'+event.id,sourceIds:event.sources.map(s=>s.messageId),
          text:event.detail,at:event.recordedAt}))return [];
        return [event];
      });
    const keys=new Set(policy.attributes.map(m=>slotOf(q.subject,m.key)));
    for(const f of rows)keys.add(slotOf(q.subject,attributeOf(policy,f.attribute).key));
    const revisions=q.purpose==='audit'?read(facts.path,'facts',db=>{
      for(const row of db.prepare('SELECT DISTINCT attribute FROM facts WHERE scope_key=? AND subject_id=?').all(scope,q.subject))
        keys.add(slotOf(q.subject,attributeOf(policy,String(row.attribute)).key));
      return db.prepare(`SELECT target,version,previous,action,source_ref,reason,recorded FROM rr_revisions
        WHERE scope=? AND recorded<=? ORDER BY recorded,rowid`).all(scope,at).filter(r=>keys.has(String(r.target)));
    }):[];
    const guard=snapshotAt(Date.now(),targets);
    if(guard.version!==before.version)throw Error('Memory changed during read');
    return {guard,ranked,data:{purpose:q.purpose,version:before.version,facts:values,events:records,revisions,
      pending:before.pending.filter(p=>keys.has(String(p.target))),
      sources:[...new Set([...values,...records].flatMap(row=>row.sources.map(s=>s.messageId)))]}};
  }
  function lookup(q:Query) { return inspect(q).data; }
  // The final verified snapshot also filters ranked results. No state escapes
  // to another request and no event bodies are loaded for a facts-only call.
  function rankCurrent(query:string,limit:number,related:string[]) {
    const {data,guard,ranked}=inspect({persona:'ruanruan',scope:policy.scope,
      subject:policy.actor,query,purpose:'current'},{limit,related});
    return [...new Map([...data.facts,...ranked].filter(f=>boundScope(policy,f.scope)===scope&&
      guard.eligible({id:'fact:'+f.id,text:f.value,at:Date.parse(f.source.at)}))
      .map(f=>[f.id,f])).values()].slice(0,limit);
  }
  return {snapshot:(at?:number)=>snapshotAt(at),lookup,rankCurrent};
}
