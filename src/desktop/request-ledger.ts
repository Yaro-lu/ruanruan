import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {join,isAbsolute} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import type {ChannelAccount,ChatContext,IncomingMessage} from '../wechat/channel.js';
import type {RequestSnapshot} from '../turn-context.js';
import {loadDesktopConfig,type DesktopConfig} from './config.js';

export interface DialogueRule {
  accountId:string; kind:ChatContext['kind']; conversationId:string;
  requests:true; topic?:boolean; evidence?:boolean; adaptive?:boolean;
}
export interface DialogueScope extends DialogueRule {
  peer:string; actor:string; database:string; self:string;
}
export interface RequestItem extends RequestSnapshot { seq:number; unit:number; direct:boolean }
export interface RequestTurn {memory?:import('../memory-delivery.js').MemoryBinding;scope:DialogueScope; items:RequestItem[]; sources:number[]}
type Outcome = 'read'|'open'|'quiet'|'failed'|'superseded'|'stopped'|'withdrawn'|'answered'|'declined'|'confirmed'|'unknown';
export interface Answer {request:number; parts:number[]; disposition:'answer'|'decline'}
export const digest = (s:string)=>createHash('sha256').update(s).digest('hex');

export function selectDialogue(account:ChannelAccount, chat:ChatContext|undefined, config:DesktopConfig, policy:unknown):DialogueScope|undefined {
  const person=account.person, self=config.database?.selfUsername;
  if(!chat||!chat.actorId||!chat.conversationId||!person||!self||chat.actorId===self||
    account.entryRole!=='character'||account.transport!=='desktop'||!config.enabled||
    (person.platform&&person.platform!=='wechat')||person.accountId!==config.accountId||
    person.actorId!==chat.actorId||person.audience!==(chat.kind==='private'?'private':chat.conversationId)||
    (chat.kind==='private'&&chat.actorId!==chat.conversationId)||
    !config.contacts.some(c=>c.peerId===account.userId&&c.username===chat.conversationId&&(c.kind??'private')===chat.kind))return;
  const p=policy as {version:number;rules:DialogueRule[]};
  if(p?.version!==1||!Array.isArray(p.rules)||!p.rules.every(r=>r&&r.requests===true&&
    typeof r.accountId==='string'&&typeof r.conversationId==='string'&&['private','group'].includes(r.kind)&&
    [r.topic,r.evidence,r.adaptive].every(f=>f===undefined||typeof f==='boolean')))return;
  const match=p.rules.filter(r=>r.accountId===config.accountId&&r.kind===chat.kind&&r.conversationId===chat.conversationId);
  if(match.length!==1)return;
  return {accountId:person.accountId,kind:chat.kind,conversationId:chat.conversationId,
    requests:true,topic:match[0].topic,evidence:match[0].evidence,
    ...(match[0].adaptive && match[0].topic && chat.kind==='group' ? {adaptive:true} : {}),
    actor:chat.actorId,peer:account.userId,self,database:join(config.queueDirectory,'channel.sqlite3')};
}

// Only the host selects an active rule. Observation flags cannot turn this on.
export function dialogueScope(account:ChannelAccount,chat?:ChatContext) {
  const path=process.env.WCB_DIALOGUE_POLICY_FILE;
  if(!path||!isAbsolute(path)||account.transport!=='desktop'||account.entryRole!=='character')return;
  try{return selectDialogue(account,chat,loadDesktopConfig(),JSON.parse(readFileSync(path,'utf8')));}
  catch{return;}
}

function schema(db:DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS rr_requests(
    id TEXT PRIMARY KEY, account TEXT NOT NULL, peer TEXT NOT NULL, room TEXT NOT NULL, actor TEXT NOT NULL,
    seq INTEGER NOT NULL, unit INTEGER NOT NULL, direct INTEGER NOT NULL, revision INTEGER NOT NULL,
    sources TEXT NOT NULL, outcome TEXT NOT NULL, changed INTEGER NOT NULL,
    UNIQUE(account,peer,room,actor,seq,unit));
    CREATE TABLE IF NOT EXISTS rr_request_log(
    request TEXT NOT NULL, revision INTEGER NOT NULL, cause TEXT NOT NULL, outcome TEXT NOT NULL, at INTEGER NOT NULL,
    PRIMARY KEY(request,revision,cause,outcome));`);
}

export function transaction<T>(scope:DialogueScope,fn:(db:DatabaseSync)=>T) {
  const db=new DatabaseSync(scope.database);
  try {
    db.exec('PRAGMA busy_timeout=1500; BEGIN IMMEDIATE');
    schema(db);
    const result=fn(db);
    db.exec('COMMIT');
    return result;
  } finally { db.close(); }
}

export function locate(db:DatabaseSync,s:DialogueScope,id:string) {
  return db.prepare('SELECT * FROM rr_requests WHERE id=? AND account=? AND peer=? AND room=? AND actor=?')
    .get(id,s.accountId,s.peer,s.conversationId,s.actor);
}

export function recordOutcome(db:DatabaseSync,item:RequestItem,outcome:Outcome,cause:string) {
  const now=Date.now();
  if(db.prepare('INSERT OR IGNORE INTO rr_request_log VALUES(?,?,?,?,?)')
    .run(item.requestId,item.revision,cause,outcome,now).changes) {
    db.prepare("UPDATE rr_requests SET outcome=?,changed=? WHERE id=? AND revision=? AND outcome NOT IN ('confirmed','withdrawn')")
      .run(outcome,now,item.requestId,item.revision);
  }
}

function itemOf(r:Record<string,unknown>):RequestItem {
  const state=String(r.outcome);
  return {requestId:String(r.id),revision:Number(r.revision),inputIds:JSON.parse(String(r.sources)),
    seq:Number(r.seq),unit:Number(r.unit),direct:!!r.direct,
    state:state==='quiet'?'silent':(['failed','stopped','superseded'].includes(state)?'open':state) as RequestItem['state']};
}

export function incoming(db:DatabaseSync,s:DialogueScope,seq:number) {
  const row=db.prepare('SELECT payload FROM incoming WHERE seq=? AND account=? AND peer=?').get(seq,s.accountId,s.peer);
  const m:IncomingMessage=row&&JSON.parse(String(row.payload));
  const c=m?.chatContext;
  if(!m||m.contextOnly||m.message_id!==seq||c?.kind!==s.kind||c.actorId!==s.actor||c.conversationId!==s.conversationId||
    m.from_user_id!==s.peer||m.to_user_id!==s.accountId)throw Error('Invalid dialogue source');
  return m;
}

export function directed(s:DialogueScope,m:IncomingMessage) {
  return s.kind==='private'||(m.mentions?.length?m.mentions.includes(s.self):m.replyTo?.actorId===s.self);
}

// Several questions can occur in one message. Never infer identity, correction
// or withdrawal from prose. Uncertain associations stay independently open.
function units(m:IncomingMessage) {
  const text=m.item_list?.map(item=>item.text_item?.text??'').join('')??'';
  return Math.min(12,Math.max(1,text.split(/(?<=[?？])(?=[^?？])/u).filter(v=>v.trim()).length));
}

// A verified reply to the speaker's own pending input gives a dependency,
// not a withdrawal. Preserve both originals. Never amend another speaker,
// a completed request, or a part already handed to the desktop.
function linkedInputs(db:DatabaseSync,s:DialogueScope,m:IncomingMessage,seq:number) {
  const ref=m.replyTo;
  if(!ref||ref.actorId!==s.actor||(!ref.sourceId&&!ref.serverId))return [];
  const matches=db.prepare(`SELECT seq FROM incoming WHERE account=? AND peer=? AND seq<?
    AND json_extract(payload,'$.chatContext.actorId')=?
    AND (source=? OR json_extract(evidence,'$.database.serverId')=?) LIMIT 2`)
    .all(s.accountId,s.peer,seq,s.actor,ref.sourceId??null,ref.serverId??null);
  if(matches.length!==1)return [];
  const rows=db.prepare(`SELECT * FROM rr_requests WHERE account=? AND peer=? AND room=? AND actor=? AND seq=?
    AND outcome IN ('open','read','failed','stopped','superseded','answered','declined') ORDER BY unit`)
    .all(s.accountId,s.peer,s.conversationId,s.actor,matches[0].seq);
  const out:RequestItem[]=[];
  for(const row of rows){
    const item=itemOf(row);
    const input='in:'+seq;
    if(!item.inputIds.includes(input)){
      if(db.prepare("SELECT 1 FROM sqlite_master WHERE name='rr_parts'").get()&&
        db.prepare(`SELECT 1 FROM rr_part_requests r JOIN outgoing o USING(client)
          WHERE r.request=? AND r.revision=? AND o.account=? AND o.status IN ('ready','uncertain','sent')`)
        .get(item.requestId,item.revision,s.accountId))continue;
      item.inputIds=[...item.inputIds,input];
      item.revision++;
      db.prepare('UPDATE rr_requests SET sources=?,revision=? WHERE id=?').run(JSON.stringify(item.inputIds),item.revision,item.requestId);
      recordOutcome(db,item,'open','reference:'+seq);
      item.state='open';
    }
    out.push(item);
  }
  return out;
}

export function beginRequests(scope:DialogueScope,ids:readonly string[],admitAmbient=false):RequestTurn {
  return transaction(scope,db=>{
    const items:RequestItem[]=[],sources:number[]=[];
    for(const input of new Set(ids)){
      if(!/^in:[1-9][0-9]*$/u.test(input))throw Error('Invalid journal input');
      const seq=Number(input.slice(3));
      if(!Number.isSafeInteger(seq))throw Error('Invalid journal sequence');
      const message=incoming(db,scope,seq);
      sources.push(seq);
      const direct=directed(scope,message);
      if(!direct&&!admitAmbient)continue;
      for(const related of linkedInputs(db,scope,message,seq)){
        const i=items.findIndex(item=>item.requestId===related.requestId);
        if(i<0)items.push(related);else items[i]=related;
      }
      for(let unit=1;unit<=units(message);unit++){
        const key=[scope.accountId,scope.peer,scope.conversationId,scope.actor,seq,unit] as const;
        const id=digest(JSON.stringify(key));
        const created=db.prepare("INSERT OR IGNORE INTO rr_requests VALUES(?,?,?,?,?,?,?,?,1,?,'open',?)")
          .run(id,...key,Number(direct),JSON.stringify([input]),Date.now());
        const row=locate(db,scope,id);
        if(!row)throw Error('Request identity mismatch');
        const item=itemOf(row);
        if(created.changes)recordOutcome(db,item,'open','incoming');
        if(['open','read'].includes(item.state))items.push(item);
      }
    }
    return {scope,items,sources};
  });
}

// Called only with verified transport/operator evidence. The desktop reader
// currently provides no authenticated withdrawal event. Do not parse a notice.
export function revise(scope:DialogueScope,item:RequestItem,
  action:{kind:'withdraw';event:string}|{kind:'correction'|'supplement';event:string;seq:number}) {
  return transaction(scope,db=>{
    const row=locate(db,scope,item.requestId);
    if(!action.event||!row||row.revision!==item.revision||['confirmed','withdrawn','unknown'].includes(String(row.outcome)))return false;
    const inputs=itemOf(row).inputIds.slice();
    if(action.kind!=='withdraw'){
      incoming(db,scope,action.seq);
      if(inputs.includes('in:'+action.seq))return false;
      inputs.push('in:'+action.seq);
    }
    const cause=digest(JSON.stringify([action.kind,action.event]));
    if(db.prepare('SELECT 1 FROM rr_request_log WHERE request=? AND cause=?').get(item.requestId,cause))return false;
    db.prepare('UPDATE rr_requests SET revision=revision+1,sources=? WHERE id=?').run(JSON.stringify(inputs),item.requestId);
    recordOutcome(db,{...item,revision:item.revision+1},action.kind==='withdraw'?'withdrawn':'open',cause);
    return true;
  });
}

export function markTurn(turn:RequestTurn,attempt:string,outcome:Outcome) {
  if(!turn.items.length)return;
  transaction(turn.scope,db=>{
    for(const item of turn.items){
      const row=locate(db,turn.scope,item.requestId);
      if(row?.revision===item.revision&&['open','read'].includes(itemOf(row).state))recordOutcome(db,item,outcome,attempt);
    }
  });
}

export function requestPrompt(turn?:RequestTurn) {
  if(!turn?.items.length)return '';
  const map=turn.items.map((r,i)=>({request:i+1,message:turn.sources.includes(r.seq)?turn.sources.indexOf(r.seq)+1:'quoted',unit:r.unit}));
  return '\n【本轮问题编号】'+JSON.stringify(map)+
    '\nmessage 按本轮原消息顺序，quoted 指引用中的待答原问，unit 按消息中问号分隔的顺序。接续 JSON 可加入 answers 数组。'+
    '每项如 {"request":1,"parts":[1],"disposition":"answer"}。parts 为真正回答该项的正文气泡序号，从 1 开始。'+
    '同一气泡可回答多项，明确拒绝用 decline。没答、无正文或不能确认则省略该项。编号仅用于内部接续，正文不要出现。';
}

export function verifiedAnswers(value:unknown,turn:RequestTurn,parts:number):Answer[]{
  if(!Array.isArray(value)||value.length>turn.items.length)return [];
  const seen=new Set<number>();
  for(const a of value){
    if(!a||Object.keys(a).sort().join()!=='disposition,parts,request'||!Number.isSafeInteger(a.request)||
      !turn.items[a.request-1]||seen.has(a.request)||!['answer','decline'].includes(a.disposition)||
      !Array.isArray(a.parts)||!a.parts.length||a.parts.length>parts||new Set(a.parts).size!==a.parts.length||
      !a.parts.every((n:unknown)=>typeof n==='number'&&Number.isSafeInteger(n)&&n>=1&&n<=parts))return [];
    seen.add(a.request);
  }
  return value;
}

export function readRequests(s:DialogueScope) {
  return transaction(s,db=>db.prepare('SELECT * FROM rr_requests WHERE account=? AND peer=? AND room=? AND actor=? ORDER BY seq,unit')
    .all(s.accountId,s.peer,s.conversationId,s.actor).map(r=>({...itemOf(r),outcome:String(r.outcome)})));
}

// Coverage is part of the hidden metadata of the existing generation. It cannot
// authorize sending or alter the user-facing text. A rewrite drops old coverage.
export function covered(turn:RequestTurn,answers:unknown,texts:string[],approvedHash?:string,raw?:string) {
  if(!raw||!approvedHash||digest(raw)!==approvedHash)return [];
  const checked=verifiedAnswers(answers,turn,texts.length);
  return texts.map((text,i)=>({hash:digest(text),refs:checked.filter(a=>a.parts.includes(i+1))
    .map(a=>({item:turn.items[a.request-1],disposition:a.disposition}))}));
}

export function acknowledgeDraft(turn:RequestTurn,attempt:string,answers:unknown,texts:string[],approvedHash?:string,raw?:string) {
  const parts=covered(turn,answers,texts,approvedHash,raw);
  if(!parts.some(p=>p.refs.length))return;
  transaction(turn.scope,db=>{
    for(const {refs} of parts)for(const {item,disposition} of refs){
      const row=locate(db,turn.scope,item.requestId);
      if(row?.revision===item.revision&&['open','read'].includes(itemOf(row).state))
        recordOutcome(db,item,disposition==='decline'?'declined':'answered',attempt);
    }
  });
}
