import {observe,observationEnd,type Observation} from './memory-observations.js';
import {createHash} from 'node:crypto';
import {existsSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {conversationPath} from './conversation.js';
import type {MemoryScope,StoredMemoryFact,FactSource} from './memory-fact-store.js';
import type {MemoryEvent} from './memory-events.js';

type Proof={message:string;at:number;sha256:string};
type Rule={
  id:string;enabled?:boolean;scope:MemoryScope;account:string;peer:string;
  target:string;revision:number;subject:string;speaker:string;source:Proof;
  evidence?:Proof[];reply?:Proof;until?:string;
} & (
  | {kind:'observation';info:Observation;value:string}
  | {kind:'identity';reported?:boolean;value?:string}
  | {kind:'time'}
  | {kind:'statement'|'split'|'clarify'|'tentative';value:string;possibility?:string}
  | {kind:'intent'|'progress'|'complete';value:string;title?:string}
);
const present=(s:unknown)=>typeof s==='string'&&!!s.trim();
const valid=(s:Proof)=>s?.message?.startsWith('in:')&&Number.isSafeInteger(s.at)&&/^[a-f0-9]{64}$/.test(s.sha256);
function load(directory:string,file='memory-interpretations.json'):Rule[]{
  let raw:string;
  try{raw=readFileSync(join(directory,'providers',file),'utf8');}
  catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return [];throw e;}
  const data=JSON.parse(raw),ids=new Set<string>();
  if(data.version!==1||!Array.isArray(data.rules))throw Error('Invalid memory interpretations');
  for(const r of data.rules as Rule[]){
    if(!r||r.scope?.kind!=='group'||![r.id,r.scope.id,r.account,r.peer,r.subject,r.speaker,r.target].every(present)||
      ids.has(r.id)||!Number.isSafeInteger(r.revision)||!valid(r.source)||
      (r.enabled!==undefined&&typeof r.enabled!=='boolean')||
      (r.evidence!==undefined&&(!Array.isArray(r.evidence)||!r.evidence.every(p=>valid(p)&&p.at>=r.source.at)))||
      (r.reply&&(!valid(r.reply)||r.reply.at>r.source.at))||
      (r.until!==undefined&&!(Date.parse(r.until)>r.source.at))||
      ((file==='memory-observations.json')!==(r.kind==='observation'))||
      (r.kind==='observation'&&(!['scene','day','moment'].includes(r.info?.mode)||r.speaker!==r.subject||
        !Array.isArray(r.info.anchors)||!r.info.anchors.every(present)||
        (r.info.episode!==undefined&&!present(r.info.episode))||
        (r.info.on!==undefined&&!/^\d{4}-\d{2}-\d{2}$/.test(r.info.on))))||
      !['observation','identity','time','statement','tentative','split','clarify','intent','progress','complete'].includes(r.kind)||
      (r.kind!=='identity'&&r.kind!=='time'&&!present(r.value))||
      (r.kind==='split'&&!present(r.possibility))||
      (['progress','complete'].includes(r.kind)&&!r.evidence?.length))throw Error('Invalid interpretation binding');
    ids.add(r.id);
  }
  return data.rules.filter((r:Rule)=>r.enabled!==false);
}

// Check a whole room in two read-only handles. The authority comes from
// transport identities. Display names never establish a link.
function verify(directory:string,rules:Rule[],now:number){
  if(!rules.length)return [];
  const first=rules[0],path=conversationPath(first.account,first.peer,directory);
  const people=join(directory,'identities.sqlite3');
  if(!existsSync(path)||!existsSync(people))return [];
  const [platform,channel,room]=JSON.parse(first.scope.id);
  const db=new DatabaseSync(path,{readOnly:true});
  try{
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=60; BEGIN');
    const get=db.prepare(`SELECT m.text,m.payload FROM messages m JOIN contexts c ON c.message_id=m.id
      WHERE m.id=? AND m.at=? AND m.direction='in' AND c.profile='companion'`);
    const ids=new DatabaseSync(people,{readOnly:true});
    try{
      ids.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=60; BEGIN');
      const who=ids.prepare('SELECT person FROM identity_accounts WHERE platform=? AND channel_account=? AND actor=?');
      function lookup(p:Proof,speaker?:string){
        if(p.at>now)return;
        const row=get.get(p.message,p.at);
        if(!row||createHash('sha256').update(String(row.text)).digest('hex')!==p.sha256)return;
        const data=JSON.parse(String(row.payload)),ctx=data?.chatContext;
        if(data?.memoryPolicy?.excludeFromLongTerm||ctx?.kind!=='group'||ctx.conversationId!==room||!ctx.actorId||
           !ctx.person?.id||ctx.person.id!==who.get(platform,channel,ctx.actorId)?.person||
           (speaker&&speaker!==ctx.person.id))return;
        const citation:FactSource={messageId:p.message,at:new Date(p.at).toISOString(),speakerId:ctx.person.id,quote:String(row.text)};
        return {data,ctx,citation};
      }
      return rules.flatMap(r=>{
        if(r.account!==first.account||r.peer!==first.peer)return [];
        const source=lookup(r.source,r.speaker);
        if(!source)return [];
        const additions:FactSource[]=[];
        for(const p of r.evidence??[]){
          const row=lookup(p,r.speaker);
          if(!row||row.ctx.actorId!==source.ctx.actorId)return [];
          additions.push(row.citation);
        }
        if(r.reply){
          const reply=lookup(r.reply);
          if(!reply?.data.desktopSourceId||reply.data.desktopSourceId!==source.data.replyTo?.sourceId)return [];
        }
        return [{rule:r,actor:String(source.ctx.actorId),name:String(source.ctx.person.name??''),additions}];
      });
    }finally{ids.close();}
  }finally{db.close();}
}

// A stale binding must neither rewrite a new version nor suppress its raw chat.
function bound(directory:string,scope:MemoryScope){
  const rules=load(directory,'memory-observations.json').filter(r=>r.scope.id===scope.id);
  const path=join(directory,'memory-facts.sqlite3');
  if(!rules.length||!existsSync(path))return [];
  const db=new DatabaseSync(path,{readOnly:true});
  try{
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=60; BEGIN');
    const check=db.prepare(`SELECT 1 FROM facts f JOIN fact_sources s ON s.fact_id=f.id
       WHERE f.scope_key=? AND f.status='active' AND f.id=? AND f.revision=? AND f.subject_id=?
       AND s.speaker_id=? AND s.message_id=? AND s.at=?`);
    return rules.filter(r=>check.get(JSON.stringify([scope.kind,scope.id]),r.target,r.revision,
      r.subject,r.speaker,r.source.message,new Date(r.source.at).toISOString()));
  }finally{db.close();}
}

export function interpretations(directory:string,scope:MemoryScope,account:string|undefined,now:number){
  const active=scope.kind!=='group'?[]:verify(directory,[...load(directory),...bound(directory,scope)].filter(r=>
    r.scope.id===scope.id&&(!account||account===r.account)),now);
  const matches=(r:Rule,row:StoredMemoryFact|MemoryEvent)=>row.id===r.target&&row.revision===r.revision&&
    row.scope.kind==='group'&&row.scope.id===scope.id&&row.sources.some(s=>s.messageId===r.source.message&&
      s.speakerId===r.speaker&&Date.parse(s.at)===r.source.at);
  function parts(raw:StoredMemoryFact,history=false){
    if(raw.status!=='active')return [raw];
    let f=observe(raw),extra:StoredMemoryFact|undefined;
    for(const {rule:r,actor,name} of active){
      if(!matches(r,raw)||raw.subjectId!==r.subject)continue;
      if(r.kind==='identity'&&raw.subjectId.startsWith('local_')&&
        [`person:${actor}`,`person_${actor}`].includes(raw.subjectName??'')){
        f={...f,subjectId:r.speaker,subjectName:name||undefined,value:r.value??f.value,
          assertion:r.reported?'reported':f.assertion};
      }
      if(r.kind==='observation'&&!f.observation)f=observe({...f,value:r.value},r.info);
      if(r.kind==='time')f={...f,validFrom:new Date(r.source.at).toISOString()};
      if(r.kind==='statement'||r.kind==='tentative'||r.kind==='split'||r.kind==='clarify'){
        f={...f,value:r.value,assertion:r.kind==='statement'?'uncertain':r.kind==='tentative'?'plan':'fact'};
        if(r.kind==='split'&&history)extra={...f,assertion:'uncertain',value:r.possibility!};
      }
      if(r.until&&(!f.validTo||Date.parse(f.validTo)>Date.parse(r.until)))f={...f,validTo:r.until};
    }
    return extra?[f,extra]:[f];
  }
  function event(raw:MemoryEvent){
    let e=raw;
    const updates:{detail:string;announcedAt:string;messageId:string}[]=[];
    for(const {rule:r,additions} of active){
      if(!matches(r,raw)||r.subject!==r.speaker||!raw.participants.includes(r.speaker))continue;
      if(r.kind!=='intent'&&r.kind!=='complete'&&r.kind!=='progress')continue;
      const latest=additions.at(-1);
      if(r.kind==='progress')updates.push({detail:r.value,announcedAt:latest!.at,messageId:latest!.messageId});
      else e={...e,title:r.title??e.title,detail:r.value,state:r.kind==='complete'?'completed':'uncertain',
        happenedAt:latest?.at??new Date(r.source.at).toISOString(),scheduledAt:undefined,
        change:r.kind==='complete'?'complete':raw.change};
      e={...e,sources:[...e.sources,...additions.filter(a=>!e.sources.some(s=>s.messageId===a.messageId))]};
    }
    // An announcement is not a state transition on an ambiguous promise.
    return updates.length?{...e,progress:updates}:e;
  }
  const expired=(r:Rule)=>r.kind==='observation'&&r.info.mode==='day'
    ?now>=observationEnd(r.source.at):!!r.until&&Date.parse(r.until)<=now;
  function companions(ids:string[]){
    const selected=new Set(ids);
    const groups=active.flatMap(({rule:r})=>r.kind==='observation'&&r.info.episode&&selected.has(r.target)
      ?[JSON.stringify([r.subject,r.info.episode])]:[]);
    return active.flatMap(({rule:r})=>r.kind==='observation'&&!selected.has(r.target)&&r.info.episode&&
      groups.includes(JSON.stringify([r.subject,r.info.episode]))?[r.target]:[]);
  }
  return {parts,event,companions,observationIds:active.filter(a=>a.rule.kind==='observation').map(a=>a.rule.source.message),extraIds:active.flatMap(a=>a.additions.map(s=>s.messageId)),
    targets:active.map(a=>a.rule.target),stamp:active.map(({rule:r})=>[r,expired(r)] as const)};
}
