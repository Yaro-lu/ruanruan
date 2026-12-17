import {currentMemory,type MemoryBinding} from '../memory-delivery.js';
import {planChatReply} from '../utils/chat-reply.js';
import {extractCatalogReply} from '../media-catalog.js';
import {extractReplyImages} from '../codex/images.js';
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import type {DesktopDelivery} from './store.js';
import type {DesktopConfig} from './config.js';
import {covered,digest,locate,recordOutcome,transaction,type DialogueScope,type RequestItem,type RequestTurn} from './request-ledger.js';

type Kind='text'|'image'|'video';
type Binding={memory?:MemoryBinding;scope:DialogueScope; draft:string; approval:string; fingerprint:string; mention:string|null;
  deps:RequestItem[]; covers:string[]; kind:Kind; context:string};
const prefix='wcc-rr-';
const isTracked=(key:string)=>key.startsWith(prefix);
function init(db:DatabaseSync){
  db.exec(`CREATE TABLE IF NOT EXISTS rr_parts(
    client TEXT PRIMARY KEY, draft TEXT NOT NULL, binding TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS rr_part_requests(
    client TEXT NOT NULL, request TEXT NOT NULL, revision INTEGER NOT NULL, covered INTEGER NOT NULL,
    PRIMARY KEY(client,request));
    CREATE INDEX IF NOT EXISTS rr_coverage ON rr_part_requests(request,revision,covered);`);
}

function current(db:DatabaseSync,scope:DialogueScope,items:RequestItem[],allowConfirmed=false){
  return items.length>0&&items.every(item=>{
    const r=locate(db,scope,item.requestId);
    return r?.revision===item.revision&&!['withdrawn','unknown','quiet'].includes(String(r.outcome))
      &&(allowConfirmed||r.outcome!=='confirmed');
  });
}
export function staleRequests(turn:RequestTurn) {
  if(turn.memory&&!currentMemory(turn.memory))return true;
  if(!turn.items.length)return false;
  const db=new DatabaseSync(turn.scope.database,{readOnly:true});
  try {
    db.exec('PRAGMA busy_timeout=500; BEGIN');
    return !current(db,turn.scope,turn.items);
  } finally { db.close(); }
}

export function partKey(draft:string,kind:Kind,n:number) {
  return prefix+digest(JSON.stringify([draft,kind,n])).slice(0,40);
}

function bind(db:DatabaseSync,key:string,value:Binding) {
  const serialized=JSON.stringify(value);
  const prior=db.prepare('SELECT binding FROM rr_parts WHERE client=?').get(key);
  if(prior){
    if(prior.binding!==serialized)throw Error('Immutable reply binding changed');
    return;
  }
  if(!current(db,value.scope,value.deps))throw Error('Request version unavailable');
  db.prepare('INSERT INTO rr_parts VALUES(?,?,?)').run(key,value.draft,serialized);
  for(const ref of value.deps)
    db.prepare('INSERT INTO rr_part_requests VALUES(?,?,?,?)').run(key,ref.requestId,ref.revision,Number(value.covers.includes(ref.requestId)));
}

export function prepareDelivery(turn:RequestTurn,draft:string,params:{
  approval?:string; raw:string; texts:string[]; answers?:unknown; context:string; mention?:string;
  images?:string[]; videos?:string[];
}) {
  const {approval,raw,texts,context}=params;
  if(turn.memory&&!currentMemory(turn.memory))throw Error('Memory changed before delivery');
  const scope=turn.scope;
  if(!approval||approval!==digest(raw)||!draft||!turn.items.length||
     (params.mention!==undefined&&params.mention!==scope.actor)||
     !turn.sources.some(seq=>context==='desktop:'+seq))throw Error('Unverified request delivery');
  const finalText=extractReplyImages(extractCatalogReply(raw,[]).text,'.').text;
  if(JSON.stringify(planChatReply(finalText,true).messages)!==JSON.stringify(texts))throw Error('Unapproved text plan');
  const parts=covered(turn,params.answers,texts,approval,raw);
  const textKeys=transaction(scope,db=>{
    init(db);
    return texts.map((text,i)=>{
      const key=partKey(draft,'text',i);
      const refs=parts[i]?.refs.map(ref=>ref.item)??[];
      bind(db,key,{memory:turn.memory,scope,draft,approval,kind:'text',context,mention:params.mention??null,
        fingerprint:digest(JSON.stringify([scope.peer,'text',text,null])),
        deps:refs.length?refs:turn.items,covers:refs.map(r=>r.requestId)});
      return key;
    });
  });
  function media(kind:Exclude<Kind,'text'>,path:string,index:number){
    if((kind==='image'?params.images:params.videos)?.[index]!==path)throw Error('Unapproved attachment');
    const key=partKey(draft,kind,index);
    // Hash outside the authorization transaction. enqueue checks the same bytes.
    if(turn.memory&&!currentMemory(turn.memory))throw Error('Memory changed before attachment');
    const hash=createHash('sha256').update(readFileSync(path)).digest('hex');
    const fingerprint=digest(JSON.stringify([scope.peer,kind,null,hash]));
    transaction(scope,db=>bind(db,key,{memory:turn.memory,scope,draft,approval:approval!,kind,context,mention:null,
      fingerprint,deps:turn.items,covers:[]}));
    return key;
  }
  const sentKeys=new Set(textKeys);
  for(const kind of ['image','video'] as const){
    (kind==='image'?params.images:params.videos)?.forEach((_,i)=>sentKeys.add(partKey(draft,kind,i)));
  }
  return {textKeys,media,journalIds:[...sentKeys].map(key=>'out:'+key)};
}

// Read remote source versions before acquiring the channel write lock.
// The subsequent channel transaction requires the same immutable binding.
export function preflightMemory(db:DatabaseSync,client:string) {
  if(!isTracked(client) || !db.prepare("SELECT 1 FROM sqlite_master WHERE name='rr_parts'").get())return;
  const row=db.prepare('SELECT binding FROM rr_parts WHERE client=?').get(client.replace(/-mention$/u,''));
  if(!row)return;
  const b:Binding=JSON.parse(String(row.binding));
  if(b.memory && currentMemory(b.memory))return digest(String(row.binding));
}

// Runs under the existing queue transaction. The recorded destination, version,
// approved payload and outgoing identity must agree even after a restart.
export function requestAuthorization(db:DatabaseSync,config:DesktopConfig,d:DesktopDelivery,fingerprint:string,proof?:string) {
  if(!isTracked(d.clientId))return undefined;
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE name='rr_parts'").get())return false;
  const notify=d.clientId.endsWith('-mention');
  const client=notify?d.clientId.slice(0,-8):d.clientId;
  const row=db.prepare('SELECT binding FROM rr_parts WHERE client=?').get(client);
  if(!row)return false;
  const b:Binding=JSON.parse(String(row.binding)),s=b.scope;
  if(b.memory&&proof!==digest(String(row.binding)))return false;
  const target=config.contacts.find(c=>c.peerId===d.peerId);
  if(d.accountId!==s.accountId||config.accountId!==s.accountId||s.self!==config.database?.selfUsername||
     d.peerId!==s.peer||d.context!==b.context||target?.username!==s.conversationId||
     (target.kind??'private')!==s.kind||d.profile!=='companion'||!b.approval)return false;
  if(notify){
    if(d.kind!=='text'||d.text!==''||d.mention?.username!==s.actor||b.kind==='text'||
      !db.prepare("SELECT 1 FROM outgoing WHERE account=? AND client=? AND status='sent' AND evidence IS NOT NULL").get(s.accountId,client))return false;
  }else if(b.kind!==d.kind||b.mention!==(d.mention?.username??null)||b.fingerprint!==fingerprint||
    (d.kind==='text'&&digest(JSON.stringify([d.peerId,d.kind,d.text,null]))!==fingerprint))return false;
  if(!current(db,s,b.deps,true))return false;
  for(const item of b.deps){
    // An earlier part of this draft may be confirmed. A different attempt
    // must not overlap confirmed or unresolved work.
    const overlap=db.prepare(`SELECT 1 FROM rr_part_requests r JOIN rr_parts p USING(client)
      JOIN outgoing o ON o.client=p.client AND o.account=?
      WHERE r.request=? AND r.revision=? AND p.draft<>? AND o.status IN ('ready','uncertain','sent') LIMIT 1`)
      .get(s.accountId,item.requestId,item.revision,b.draft);
    if(overlap)return false;
  }
  return true;
}

// Paid for only on transitions of tracked deliveries. Evidence and state are
// committed in the same channel database transaction, including reconciliation.
export function settlePart(db:DatabaseSync,client:string){
  if(!isTracked(client)||client.endsWith('-mention')||
     !db.prepare("SELECT 1 FROM sqlite_master WHERE name='rr_parts'").get())return;
  const row=db.prepare('SELECT binding FROM rr_parts WHERE client=?').get(client);
  if(!row)return;
  const b:Binding=JSON.parse(String(row.binding));
  for(const item of b.deps){
    const current=locate(db,b.scope,item.requestId);
    if(!current||current.revision!==item.revision||['confirmed','withdrawn'].includes(String(current.outcome)))continue;
    const parts=db.prepare(`SELECT r.covered,o.status,o.evidence FROM rr_part_requests r JOIN rr_parts p USING(client)
      LEFT JOIN outgoing o ON o.client=p.client AND o.account=?
      WHERE p.draft=? AND r.request=? AND r.revision=?`).all(b.scope.accountId,b.draft,item.requestId,item.revision);
    const coverage=parts.filter(p=>p.covered);
    if(parts.some(p=>p.status==='uncertain'))recordOutcome(db,item,'unknown',client);
    else if(coverage.length&&coverage.every(p=>p.status==='sent'&&p.evidence))
      recordOutcome(db,item,'confirmed',client);
    else if(parts.some(p=>p.status==='cancelled'||p.status==='rejected'))recordOutcome(db,item,'failed',client);
    else if(current.outcome==='unknown')recordOutcome(db,item,'answered',client);
  }
}

export function quoteSourceSeq(db:DatabaseSync,d:DesktopDelivery,tracked:boolean):number {
  const seq=Number(/^desktop:(\d+)$/.exec(d.context)?.[1]);
  if(!Number.isSafeInteger(seq)||seq<1)throw Error('Missing quote context');
  if(!tracked)return seq;
  const row=db.prepare('SELECT binding FROM rr_parts WHERE client=?').get(d.clientId);
  if(!row)throw Error('Missing quote binding');
  const b:Binding=JSON.parse(String(row.binding));
  const sources=new Set(b.deps.map(item=>item.seq));
  if(sources.size!==1||!sources.has(seq))throw Error('Multiple or unrelated quote sources');
  return seq;
}
