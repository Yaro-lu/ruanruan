import {mkdirSync,readFileSync,writeFileSync,statSync} from 'node:fs';
import {isAbsolute,resolve} from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { FactInput, FactWriteResult, MemoryScope, StoredMemoryFact } from './memory-fact-store.js';
import { assertRevisions, commitRevision, fingerprint, head, scopeOf, slotOf, type RevisionAccess, type RevisionAction } from './memory-revisions.js';

// Passed by the host after resolving the actual sender. Never parse this from a tool result.
export type RevisionSettings = {
  readOnly?:boolean;
  // Host snapshot. Only later evidence and rows can participate in mutations.
  forward?:{since:number;through:number;documents:number;facts:number;events:number};
  binding?:{account:string;directory:string};
  attributes: ReadonlyArray<{key:string;names:string[];single:boolean}> };
export type RevisionPolicy = RevisionSettings & { scope:MemoryScope; actor:string; maintenanceReset?:true };
export type FactChange = {
  action:Exclude<RevisionAction,'forget'>; expected:number; item?:number;
  targetId?:string; otherId?:string; legacy?:boolean;
};
type Row=Record<string,any>;
type FactIO={
  write:(input:FactInput,distinct:boolean)=>FactWriteResult;
  read:(row:Row)=>StoredMemoryFact;
  bump:()=>number;
};
export function attributeOf(policy:RevisionPolicy,name:string) {
  const matches=policy.attributes.filter(a=>a.names.includes(name)||a.key===name);
  if(matches.length>1 || !name.trim() || name!==name.normalize('NFKC').trim())throw Error('Invalid attribute mapping');
  const m=matches[0];
  const names=m?[...new Set([...m.names,m.key])]:[name];
  if(!names.every(s=>s && s===s.normalize('NFKC').trim() && s.length<=160 &&
    !policy.attributes.some(a=>a!==m && (a.key===s || a.names.includes(s)))))throw Error('Overlapping attribute mapping');
  return {key:m?.key??name,single:m?.single??false,names};
}
export function boundScope(policy:RevisionPolicy,scope:MemoryScope) {
  const s=scopeOf(scope);
  if(s!==scopeOf(policy.scope))throw Error('Revision scope mismatch');
  return s;
}
const iso=(time:string)=>new Date(time).toISOString();
function sqlList(names:string[]){return names.map(()=>'?').join(',');}
function register(db:DatabaseSync,scope:string,m:ReturnType<typeof attributeOf>){
  for(const name of m.names){
    const size=m.single?'one':'many';
    db.prepare('INSERT OR IGNORE INTO rr_attributes VALUES(?,?,?,?,1)').run(scope,name,m.key,size);
    const old=db.prepare('SELECT * FROM rr_attributes WHERE scope=? AND original=?').get(scope,name);
    if(old?.stable_key!==m.key || old.cardinality!==size)throw Error('Attribute mapping changed');
  }
}
// Reserve negative pending versions for accepted corrections that have
// not committed yet. They contain no user text. Positive versions remain
// exclusively owned by committed revisions. Only the same source may finish.
function correctionToken(f:FactInput){
  return -(1+parseInt(fingerprint([f.source.speakerId,f.source.messageId,f.supersedes]).slice(0,12),16));
}
function checkBoundary(db:DatabaseSync,policy:RevisionPolicy,f:FactInput){
  const cut=policy.forward;
  if(!cut)return;
  const names=attributeOf(policy,f.attribute).names;
  if(!(Date.parse(f.source.at)>cut.since) ||
    db.prepare(`SELECT 1 FROM facts WHERE rowid<=? AND scope_key=? AND subject_id=?
      AND attribute IN (${sqlList(names)}) LIMIT 1`).get(cut.facts,boundScope(policy,f.scope),f.subjectId,...names))
    throw Error('Historical fact is read-only');
}
export function stageCorrection(db:DatabaseSync,policy:RevisionPolicy,f:FactInput){
  checkBoundary(db,policy,f);
  assertRevisions(db,'facts');
  const scope=boundScope(policy,f.scope);
  if(!f.supersedes||f.changeKind!=='correction'||(f.assertion??'fact')!=='fact'||
    f.subjectId!==policy.actor||f.source.speakerId!==policy.actor||!f.source.messageId.trim()||
    !f.source.quote.trim()||!f.value.trim())throw Error('Invalid correction source');
  const mapping=attributeOf(policy,f.attribute),target=slotOf(policy.actor,mapping.key);
  const row=db.prepare(`SELECT attribute,revision FROM facts WHERE id=? AND subject_id=? AND scope_key=?
    AND status IN ('active','superseded') AND assertion='fact'`).get(f.supersedes,policy.actor,scope);
  if(!row||!mapping.names.includes(String(row.attribute))||
    (f.expectedRevision!==undefined&&f.expectedRevision!==row.revision))throw Error('Invalid correction target');
  const pending=db.prepare('SELECT version FROM rr_pending WHERE scope=? AND target=? AND version<0 AND resolved IS NULL')
    .get(scope,target);
  const version=correctionToken(f);
  if(pending && pending.version!==version)throw Error('Correction already pending');
  db.prepare("INSERT OR IGNORE INTO rr_pending VALUES(?,?,?,'conflict',NULL)").run(scope,target,version);
}
export function changeFact(db:DatabaseSync,policy:RevisionPolicy,f:FactInput,change:FactChange|undefined,io:FactIO):FactWriteResult {
  assertRevisions(db,'facts');
  checkBoundary(db,policy,f);
  const scope=boundScope(policy,f.scope), actor=policy.actor,subject=f.subjectId;
  if(!actor || actor!==f.source.speakerId || !f.source.quote.trim() || !f.source.messageId.trim())
    throw Error('Expected authenticated source');
  const mapping=attributeOf(policy,f.attribute),key=mapping.key,target=slotOf(subject,key);
  if(db.prepare('SELECT 1 FROM rr_barriers WHERE scope=? AND target=?').get(scope,target))return {action:'suppressed'};
  // Do not let a delayed extractor give the same forgotten source a different field name.
  if(db.prepare(`SELECT 1 FROM fact_sources s JOIN facts f ON f.id=s.fact_id WHERE f.scope_key=?
    AND f.status='forgotten' AND s.message_id=? AND s.speaker_id=? LIMIT 1`)
    .get(scope,f.source.messageId,actor))return {action:'suppressed'};
  const intentLock=db.prepare('SELECT version FROM rr_pending WHERE scope=? AND target=? AND version<0 AND resolved IS NULL')
    .get(scope,target);
  if(intentLock && (f.changeKind!=='correction'||!f.supersedes||intentLock.version!==correctionToken(f)||
     (change?.action??'write')!=='write'||(f.assertion??'fact')!=='fact'||actor!==subject))
    throw Error('Pending correction requires realignment');
  const isReport=actor!==subject, legacy=change?.legacy===true;
  const assertion=isReport?'reported':legacy?'uncertain':f.assertion??'fact';
  const action=change?.action??(assertion==='uncertain'||assertion==='reported'?'shelve':'write');
  if((isReport||legacy||assertion==='reported'||assertion==='uncertain') && action!=='shelve')throw Error('Report cannot replace a fact');
  if(!['write','verify','combine','shelve','withdraw','expire','retain'].includes(action))throw Error('Invalid fact action');
  const expected=change?.expected??head(db,scope,target);
  const access:RevisionAccess={actor,subject,scope:f.scope,authority:isReport?'report':'self'};
  const start=iso(f.validFrom??f.source.at),end=f.validTo?iso(f.validTo):undefined;
  const targetId=change?.targetId??f.supersedes;
  const source=f.source.messageId;
  const intent={subject,scope:f.scope,actor,key,source,action,item:change?.item,expected,
    reason:legacy||isReport?'legacy' as const:action==='shelve'?'conflict' as const:f.changeKind==='correction'?'corrected' as const:'asserted' as const};
  const payload=[f.value,assertion,start,end,targetId,change?.otherId,f.source.quote,f.legacyId,f.changeKind];
  const record=(id:string)=>db.prepare('SELECT * FROM facts WHERE id=? AND scope_key=? AND subject_id=?').get(id,scope,subject);
  const read=(id:string)=>io.read(record(id)!);
  const output=commitRevision(db,'facts',access,intent,payload,({version})=>{
    register(db,scope,mapping);
    const params=[scope,subject,...mapping.names];
    const where=`scope_key=? AND subject_id=? AND attribute IN (${sqlList(mapping.names)})`;
    if(db.prepare('SELECT 1 FROM fact_tombstones WHERE '+where).get(...params))throw Error('Forgotten attribute');
    const rows:Row[]=db.prepare(`SELECT * FROM facts WHERE ${where} AND status IN ('active','superseded')
        ORDER BY valid_from,id`).all(...params);
    const orig=targetId?rows.find(row=>row.id===targetId):undefined;
    if(targetId && (!orig || orig.assertion!==assertion || (f.expectedRevision!==undefined && orig.revision!==f.expectedRevision)))
      throw Error('Invalid fact target or version');
    if(f.expectedRevision!==undefined && !orig)throw Error('Missing fact target');
    const select=(id:string):FactWriteResult=>({action:'merged',fact:read(id)});
    const sourceKnown=(id:string)=>db.prepare('SELECT 1 FROM fact_sources WHERE fact_id=? AND message_id=?').get(id,source);
    const pending=()=>db.prepare('UPDATE rr_pending SET resolved=? WHERE scope=? AND target=? AND resolved IS NULL')
      .run(version,scope,target);
    if(action==='shelve'){
      const kind=legacy?'legacy':isReport||assertion==='reported'?'reported':'conflict';
      db.prepare('INSERT INTO rr_pending VALUES(?,?,?,?,NULL)').run(scope,target,version,kind);
      return io.write({...f,assertion:kind==='reported'?'reported':'uncertain',supersedes:undefined,stable:false},true);
    }
    if(action==='write'){
      let from=start,to=end;
      const temporal=mapping.single && assertion==='fact';
      const certain=rows.filter(x=>x.assertion==='fact');
      const correction=orig && f.changeKind==='correction';
      if(f.changeKind==='correction'&&!orig)throw Error('Correction requires its original');
      if(correction) {
        from=f.validFrom?start:orig.valid_from;
        to=end??orig.valid_to??undefined;
      }
      const usable=certain.filter(x=>!correction||x.id!==orig.id);
      const active=usable.filter(x=>x.valid_from<=from && (!x.valid_to || x.valid_to>from));
      if(temporal && active.length>1)throw Error('Conflicting legacy facts require review');
      const previous=temporal?active[0]:correction?undefined:orig;
      if(!correction && orig && previous?.id!==orig.id)throw Error('Wrong predecessor');
      if(previous && from<previous.valid_from)throw Error('Invalid history replacement');
      const next=temporal?usable.find(x=>x.valid_from>from):undefined;
      if(temporal && next && (!to || to>next.valid_from))to=next.valid_from;
      if(temporal && previous?.valid_to && (!to || to>previous.valid_to))to=previous.valid_to;
      if(previous && previous.valid_from===from && (previous.value!==f.value || (to && to!==previous.valid_to)))throw Error('Simultaneous conflict requires review');
      if(previous && previous.value===f.value && (!to || to===previous.valid_to)){
        if(sourceKnown(previous.id))throw Error('Repeated fact source');
        db.prepare('INSERT INTO fact_sources VALUES(?,?,?,?,?,?)').run(previous.id,
          fingerprint([source,actor,f.source.quote]),source,actor,iso(f.source.at),f.source.quote);
        db.prepare('UPDATE facts SET revision=? WHERE id=?').run(io.bump(),previous.id);
        pending();
        return select(previous.id);
      }
      if(correction && previous)throw Error('Correction overlaps existing interval');
      const value=io.write({...f,validFrom:from,validTo:to,supersedes:undefined,assertion,
        expectedRevision:undefined},temporal||!!orig);
      if(!value.fact || value.action==='duplicate')throw Error('Fact source not independent');
      const entry=value.fact;
      const old=correction?orig:previous;
      if(old) {
        db.prepare('UPDATE facts SET status=?,valid_to=?,superseded_by=?,revision=? WHERE id=?')
          .run(correction?'retracted':'superseded',correction?old.valid_to:from,entry.id,entry.revision,old.id);
        db.prepare('UPDATE fact_lifecycle SET recorded_until=? WHERE fact_id=?').run(iso(f.source.at),old.id);
        db.prepare('UPDATE facts SET supersedes=? WHERE id=?').run(old.id,entry.id);
      }
      if(next) {
        db.prepare("UPDATE facts SET status='superseded',superseded_by=? WHERE id=?").run(next.id,entry.id);
        db.prepare('UPDATE facts SET supersedes=? WHERE id=?').run(entry.id,next.id);
      }
      if(assertion==='fact' && !next && !to)pending();
      return {action:value.action,fact:read(entry.id)};
    }
    if(!orig)throw Error('Expected fact to revise');
    const revision=io.bump();
    if(action==='verify'){
      if(orig.value!==f.value || sourceKnown(orig.id) || orig.valid_from>start || (orig.valid_to && orig.valid_to<=start))
        throw Error('Verification needs independent evidence of the same value');
      db.prepare('INSERT INTO fact_sources VALUES(?,?,?,?,?,?)').run(orig.id,
        fingerprint([source,actor,f.source.quote]),source,actor,iso(f.source.at),f.source.quote);
      pending();
    } else if(action==='combine'){
      const other=rows.find(x=>x.id===change?.otherId);
      if(!other || other.id===orig.id || other.value!==orig.value || other.assertion!==orig.assertion ||
          other.valid_from!==orig.valid_from || other.valid_to!==orig.valid_to || orig.value!==f.value)
        throw Error('Incompatible facts');
      db.prepare(`INSERT OR IGNORE INTO fact_sources SELECT ?,source_key,message_id,speaker_id,at,quote
        FROM fact_sources WHERE fact_id=? AND message_id NOT IN (SELECT message_id FROM fact_sources WHERE fact_id=?)`)
        .run(orig.id,other.id,orig.id);
      db.prepare(`INSERT OR IGNORE INTO fact_legacy SELECT scope_key,legacy_id,? FROM fact_legacy WHERE fact_id=?`).run(orig.id,other.id);
      db.prepare("UPDATE facts SET status='retracted',superseded_by=?,revision=? WHERE id=?").run(orig.id,revision,other.id);
    } else if(action==='withdraw'){
      db.prepare("UPDATE facts SET status='retracted' WHERE id=?").run(orig.id);
    } else if(action==='expire'){
      if(!end || end<=orig.valid_from || (orig.valid_to && end>orig.valid_to))throw Error('Invalid expiry');
      db.prepare('UPDATE facts SET valid_to=? WHERE id=?').run(end,orig.id);
      db.prepare('UPDATE fact_lifecycle SET recorded_until=? WHERE fact_id=?').run(end,orig.id);
    } else if(action==='retain'){
      if(orig.valid_to && orig.valid_to<=start)throw Error('Expired fact cannot be retained');
      db.prepare("INSERT INTO fact_lifecycle(fact_id,importance) VALUES(?,1) ON CONFLICT(fact_id) DO UPDATE SET importance=1").run(orig.id);
    }
    db.prepare('UPDATE facts SET revision=? WHERE id=?').run(revision,orig.id);
    return select(orig.id);
  });
  if(!output.duplicate)return output.result;
  // Replaying an old action must not republish the historical payload into a note.
  const known=db.prepare(`SELECT f.* FROM facts f JOIN fact_sources s ON s.fact_id=f.id
    WHERE f.scope_key=? AND f.subject_id=? AND s.message_id=? AND s.speaker_id=? AND f.status='active'
      AND f.attribute IN (${sqlList(mapping.names)}) AND f.value=? AND f.assertion=? LIMIT 1`)
    .get(scope,subject,source,actor,...mapping.names,f.value,assertion);
  return known?{action:'duplicate',fact:io.read(known)}:{action:'suppressed'};
}

export function visibleFact(db:DatabaseSync,policy:RevisionPolicy,row:StoredMemoryFact,at?:string,history=false) {
  const scope=boundScope(policy,row.scope);
  if(row.status==='retracted'||row.status==='forgotten'||row.assertion==='uncertain'||row.assertion==='reported')return false;
  const key=attributeOf(policy,row.attribute).key, target=slotOf(row.subjectId,key);
  if(db.prepare('SELECT 1 FROM rr_barriers WHERE scope=? AND target=?').get(scope,target))return false;
  if(db.prepare("SELECT 1 FROM rr_pending WHERE scope=? AND target=? AND kind='conflict' AND resolved IS NULL").get(scope,target))return false;
  if(history && !at)return true;
  const when=iso(at??new Date().toISOString());
  return (!row.validTo || row.validTo>when) && (row.assertion==='plan'||row.validFrom<=when);
}


// Pin once at the controlled activation boundary. An absent rollout setting
// must not silently drop a protected account onto the pre-revision reader.
function pinPath(account:string,directory:string) {
  return resolve(directory,'memory','revision-guards',fingerprint(account)+'.json');
}
function validPin(file:string,digest:string){
  const pin=JSON.parse(readFileSync(file,'utf8'));
  return pin?.version===1 && pin.digest===digest;
}
function profileDigest(account:string,directory:string,settings:RevisionSettings) {
  return fingerprint([account,resolve(directory),settings.attributes.map(a=>[a.key,a.names,a.single]),
    ...(settings.forward?[settings.forward.since,settings.forward.through,settings.forward.documents,settings.forward.facts,settings.forward.events]:[])]);
}
export function pinRevisionProfile(account:string,directory:string) {
  const settings=revisionSettings(account,directory);
  if(!settings)throw Error('No revision profile to pin');
  const file=pinPath(account,directory);
  const digest=profileDigest(account,directory,settings);
  mkdirSync(resolve(directory,'memory','revision-guards'),{recursive:true,mode:0o700});
  try{writeFileSync(file,JSON.stringify({version:1,digest}),{flag:'wx',mode:0o600,flush:true});}
  catch(err){
    if((err as NodeJS.ErrnoException).code!=='EEXIST'||!validPin(file,digest))throw err;
  }
}

export function requireRevisionWriter(settings?:RevisionSettings) {
  if(settings?.readOnly)throw Error('Memory revisions read-only');
  if(settings?.binding){
    const {account,directory}=settings.binding;
    const current=revisionSettings(account,directory);
    if(!current||current.readOnly||profileDigest(account,directory,current)!==profileDigest(account,directory,settings))
      throw Error('Memory writer configuration changed');
  }
}

// An explicit per-account manifest pins the data root. Missing or invalid
// configured manifests are errors, never a fallback to the legacy writer.
export function revisionSettings(account:string,directory:string):RevisionSettings|undefined {
  const path=process.env.WCB_MEMORY_REVISIONS_FILE;
  const pin=pinPath(account,directory);
  const pinned=statSync(pin,{throwIfNoEntry:false})!==undefined;
  if(!path){
    if(pinned)throw Error('Protected memory needs a revision profile');
    return;
  }
  if(!isAbsolute(path))throw Error('Expected absolute revision manifest path');
  const data=JSON.parse(readFileSync(path,'utf8'));
  if(data?.version!==1 || !Array.isArray(data.rules))throw Error('Invalid revision manifest');
  const matches=data.rules.filter((rule:any)=>rule?.account===account && rule.directory===resolve(directory));
  if(!matches.length){
    if(pinned)throw Error('Protected memory needs a revision profile');
    return;
  }
  if(matches.length!==1 || (matches[0].readOnly!==undefined && typeof matches[0].readOnly!=='boolean') || !Array.isArray(matches[0].attributes) ||
      matches[0].attributes.some((x:any)=>!x || typeof x.key!=='string' || typeof x.single!=='boolean' ||
        !Array.isArray(x.names) || x.names.some((n:unknown)=>typeof n!=='string')))throw Error('Invalid revision profile');
  const forward=matches[0].forward;
  if(forward!==undefined && (!forward || forward.since<=0 ||
      !['since','through','documents','facts','events'].every(k=>Number.isSafeInteger(forward[k])&&forward[k]>=0)))
    throw Error('Invalid memory activation boundary');
  const settings:RevisionSettings={attributes:matches[0].attributes,...(forward?{forward}:{}),binding:{account,directory:resolve(directory)},
    ...(matches[0].readOnly?{readOnly:true}:{})};
  if(pinned && !validPin(pin,profileDigest(account,directory,settings)))
    throw Error('Protected memory profile mismatch');
  return settings;
}

// A room-only incremental rollout grants no authority over character appearance.
export function appearanceSettings(account:string,directory:string) {
  const settings=revisionSettings(account,directory);
  return settings?.forward ? undefined : settings;
}
