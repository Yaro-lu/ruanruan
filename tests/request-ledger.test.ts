import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createDesktopStore} from '../src/desktop/store.js';
import type {DesktopConfig} from '../src/desktop/config.js';
import {databaseSourceId} from '../src/desktop/database-proof.js';
import {parseCharacterReply,CHARACTER_STATE_MARKER} from '../src/character-turn.js';
import {selectDialogue,beginRequests,readRequests,markTurn,revise,digest,covered,acknowledgeDraft,
  verifiedAnswers,requestPrompt} from '../src/desktop/request-ledger.js';

function fixture(t:TestContext){
  const root=mkdtempSync(join(tmpdir(),'request-test-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const accountId='test',self='wxid_self',actor='alice',room='123@chatroom';
  const config:DesktopConfig={version:1,enabled:true,multiUser:true,accountId,ownerPeerId:'owner',exchangeDirectory:root,queueDirectory:root,
    database:{accountDirectory:'wxid_self_abcd',selfUsername:self,ownerUsername:'wxid_owner'},
    contacts:[{peerId:'room',uiLabel:'群',identityNote:'test-room',username:room,kind:'group',
      members:[{username:actor,name:'同名'},{username:'bob',name:'同名'}]},
      {peerId:'owner',username:'wxid_owner',uiLabel:'管理者',identityNote:'test'}]};
  const store=createDesktopStore(config);
  const chat={kind:'group' as const,conversationId:room,conversationName:'群',actorId:actor,actorName:'同名'};
  const account={accountId:'virtual',userId:'room',entryRole:'character' as const,transport:'desktop' as const,
    person:{accountId,actorId:actor,audience:room}};
  const policy={version:1,rules:[{accountId,kind:'group',conversationId:room,requests:true}]};
  const scope=selectDialogue(account,chat,config,policy)!;
  function add(n:number,text='有空吗',mentions:string[]=[self],sender=actor,reply?:string){
    const database={...config.database!,senderUsername:sender,shard:'message/message_0.db',conversationUsername:room,
      localId:n,serverId:String(n+100),createdAt:1700000000000+n,messageType:1,text,atUsernames:mentions};
    return 'in:'+store.incoming({peerId:'room',uiLabel:'群',sourceMessageId:databaseSourceId(database),
      database,text,...(reply?{replyTo:{actorId:reply,sourceId:'quoted'}}:{})}).seq;
  }
  return {config,scope,store,chat,account,policy,add};
}

test('T01 exact desktop persona/account/room is required',t=>{
  const {config,scope,chat,account,policy}=fixture(t);
  assert.ok(scope);
  for(const invalid of [null,{}, {...policy,rules:[...policy.rules,...policy.rules]},
    {...policy,rules:[{...policy.rules[0],conversationId:'external'}]}])
    assert.equal(selectDialogue(account,chat,config,invalid),undefined);
  assert.equal(selectDialogue({...account,entryRole:'control'},chat,config,policy),undefined);
  assert.equal(selectDialogue({...account,person:{...account.person,platform:'qq'}},chat,config,policy),undefined);
});

test('T01 native targeting only. public candidates wait for an actual decision',t=>{
  const {scope,add}=fixture(t);
  const ids=[add(1),add(2,'再问一次',[],'alice',scope.self),add(3,'@阮阮',[]),
    add(4,'示例小程序-阮阮',[]),add(5,'问别人',[],'alice','bob'),add(6,'引用她问别人',['bob'],'alice',scope.self)];
  const direct=beginRequests(scope,ids);
  assert.equal(direct.items.length,2);
  assert.ok(direct.items.every(x=>x.direct));
  const ambient=beginRequests(scope,[ids[2]],true);
  assert.equal(ambient.items[0].direct,false);
  assert.equal(readRequests(scope).length,3);
});

test('T02 same actor, two questions in one message, repeated ingestion and restart',t=>{
  const {scope,add}=fixture(t);
  const a=add(1,'几点？在哪？'),b=add(2,'周日可以吗');
  const turn=beginRequests(scope,[a,b,a]);
  assert.equal(turn.items.length,3);
  assert.deepEqual(turn,beginRequests(scope,[a,b]));
  assert.ok(!requestPrompt(turn).includes(scope.actor));
  markTurn(turn,'attempt','read');
  assert.deepEqual(readRequests(scope).map(r=>r.state),['read','read','read']);
  const answers=[{request:1,parts:[1],disposition:'answer'},{request:2,parts:[1,2],disposition:'answer'}];
  const parsed=parseCharacterReply('正文\n'+CHARACTER_STATE_MARKER+JSON.stringify({answers}),true);
  assert.deepEqual(parsed.update,{});
  assert.deepEqual(covered(turn,parsed.answers,['a','b'],digest('正文'),'正文').map(p=>p.refs.length),[2,1]);
  assert.deepEqual(covered(turn,answers,['a','b'],digest('原版'),'改过'),[]);
  acknowledgeDraft(turn,'attempt',answers,['a','b'],digest('正文'),'正文');
  assert.deepEqual(readRequests(scope).map(r=>r.outcome),['answered','answered','read']);
});

test('T02 same name, different actor/room or account cannot share a request',t=>{
  const {scope,add}=fixture(t);
  const alice=add(1),bob=add(2,'同名',[scope.self],'bob');
  for(const other of [{...scope,actor:'bob'},{...scope,conversationId:'other'},{...scope,accountId:'other'}]){
    assert.throws(()=>beginRequests(other,[alice]));
    assert.equal(readRequests(other).length,0);
  }
  assert.throws(()=>beginRequests(scope,[alice,bob]));
  assert.equal(readRequests(scope).length,0);
  assert.ok(beginRequests({...scope,actor:'bob'},[bob]).items.length);
});

test('T03 trusted correction and supplement retain source history, cancellation is version specific',t=>{
  const {scope,add}=fixture(t);
  const original=beginRequests(scope,[add(1),add(2)]);
  const [a,b]=original.items;
  const seq=Number(add(3).slice(3));
  const event={kind:'correction' as const,event:'first',seq};
  assert.ok(revise(scope,a,event));
  assert.equal(revise(scope,a,event),false);
  markTurn(original,'old','quiet');
  const [revised,quiet]=readRequests(scope);
  assert.equal(revised.state,'open');
  assert.deepEqual(revised.inputIds,['in:1','in:3']);
  assert.equal(quiet.requestId,b.requestId);
  assert.equal(quiet.state,'silent');
  assert.ok(revise(scope,revised,{kind:'supplement',seq:Number(add(4).slice(3)),event:'second'}));
  assert.equal(revise(scope,a,{kind:'withdraw',event:'stale'}),false);
  const item=readRequests(scope)[0];
  assert.equal(item.revision,3);
  assert.ok(revise(scope,item,{kind:'withdraw',event:'third'}));
  assert.equal(readRequests(scope)[0].state,'withdrawn');
  assert.deepEqual(beginRequests(scope,['in:1','in:2']).items,[]);
});

test('T07 pause closes transport; request outcome survives without creating any outbound task',t=>{
  const {scope,store,add}=fixture(t);
  const turn=beginRequests(scope,[add(1)]);
  markTurn(turn,'attempt','failed');
  store.pause('operator',undefined);
  assert.equal(store.takeIncoming(),undefined);
  assert.equal(readRequests(scope)[0].outcome,'failed');
  assert.equal(store.claimDelivery(),undefined);
});

test('T02 invalid answer references never close an item',t=>{
  const {scope,add}=fixture(t);
  const turn=beginRequests(scope,[add(1)]);
  const a={request:1,parts:[1],disposition:'answer'};
  for(const value of [null,[a,a],[{...a,request:2}],[{...a,parts:[0]}],[{...a,parts:[2]}],
    [{...a,actor:'bob'}],[{...a,parts:[1,1]}],[{...a,disposition:'withdraw'}]])assert.deepEqual(verifiedAnswers(value,turn,1),[]);
  assert.equal(readRequests(scope)[0].state,'open');
});

import {prepareDelivery,staleRequests} from '../src/desktop/request-delivery.js';
import {DatabaseSync} from 'node:sqlite';
import {writeFileSync} from 'node:fs';
import {hasUnconsumedChatInput} from '../src/jobs.js';

function issuing(t:TestContext){
  const f=fixture(t),{scope,add,store}=f;
  const turn=beginRequests(scope,[add(1)]);
  const texts=['好','就这样'],raw=texts.join('\n<<<RUANRUAN_BREAK>>>\n'),answers=[{request:1,parts:[1,2],disposition:'answer'}];
  const params={approval:digest(raw),raw,texts,answers,context:'desktop:1',mention:scope.actor};
  const draft='draft-1',guard=prepareDelivery(turn,draft,params);
  const input=(i:number)=>({peerId:scope.peer,clientId:guard.textKeys[i],kind:'text' as const,text:texts[i],
    profile:'companion' as const,context:params.context,mention:{username:scope.actor,name:'同名'}});
  function claim(i:number){
    const d=store.enqueue(input(i));
    const task=store.claimDelivery()!;
    assert.equal(d.id,task.id);
    return task;
  }
  function proof(i:number,task:ReturnType<typeof claim>){
    return {id:task.id,leaseId:task.leaseId!,status:'sent' as const,uiLabel:'群',
      database:{...f.config.database!,senderUsername:scope.self,shard:'message/message_0.db',conversationUsername:scope.conversationId,
      localId:50+i,serverId:String(88+i),createdAt:Date.now(),messageType:1,text:'@同名 '+texts[i],atUsernames:[scope.actor]}};
  }
  return {...f,turn,guard,params,claim,proof,input};
}

test('T03 unrelated later question from the same person does not invalidate a draft',t=>{
  const {scope,turn,claim,add,store}=issuing(t);
  const job:any={options:{profile:'companion',requestTurn:turn}};
  const task=claim(0);
  beginRequests(scope,[add(2,'还有件别的事')]);
  assert.equal(hasUnconsumedChatInput(job),false);
  assert.equal(staleRequests(turn),false);
  store.authorizeDelivery(task.id);
  assert.equal(store.getDelivery(task.id).status,'ready');
});

test('T03 verified native self-quote keeps both IDs and revises only the referenced request',t=>{
  const {scope,turn,claim,store,config,add}=issuing(t);
  const task=claim(0);
  const other=beginRequests(scope,[add(2)]);
  const database={...config.database!,senderUsername:scope.actor,shard:'message/message_0.db',
    conversationUsername:scope.conversationId,localId:3,serverId:'103',createdAt:Date.now(),messageType:1,
    text:'我说的是后天',atUsernames:[scope.self]};
  const {seq}=store.incoming({peerId:'room',uiLabel:'群',sourceMessageId:databaseSourceId(database),database,
    text:database.text,replyTo:{actorId:scope.actor,serverId:'101',text:'原问'}});
  const newTurn=beginRequests(scope,['in:'+seq]);
  assert.deepEqual(newTurn.items[0].inputIds,['in:1','in:3']);
  assert.equal(newTurn.items[0].revision,2);
  assert.deepEqual(newTurn,beginRequests(scope,['in:'+seq]));
  assert.ok(staleRequests(turn));
  assert.ok(!staleRequests(other));
  store.authorizeDelivery(task.id);
  assert.equal(store.getDelivery(task.id).status,'cancelled');
  assert.equal(readRequests(scope)[0].state,'open');
});

test('T03 stale at generation, review, enqueue and final authorization',t=>{
  const {turn,scope,store,input}=issuing(t);
  const job:any={options:{profile:'companion',requestTurn:turn}};
  const task=store.enqueue(input(0));
  assert.ok(revise(scope,turn.items[0],{event:'trusted',kind:'withdraw'}));
  assert.ok(hasUnconsumedChatInput(job));
  assert.ok(staleRequests(turn));
  assert.throws(()=>store.enqueue(input(1)));
  assert.equal(store.claimDelivery()?.id,task.id);
  store.authorizeDelivery(task.id,()=>assert.fail('stale request authorized'));
  assert.equal(store.getDelivery(task.id).status,'cancelled');
});

test('T06 two real transport receipts, process restart, replay and server ID deduplication',t=>{
  const {turn,scope,store,config,params,claim,input,proof,guard}=issuing(t);
  const first=claim(0);
  store.authorizeDelivery(first.id);
  const receipt=proof(0,first);
  store.receipt(receipt);
  assert.notEqual(readRequests(scope)[0].state,'confirmed');
  const resumed=createDesktopStore(config);
  assert.deepEqual(prepareDelivery(turn,'draft-1',params).textKeys,guard.textKeys);
  assert.equal(resumed.enqueue(input(0)).status,'sent');
  assert.equal(resumed.claimDelivery(),undefined);
  const second=claim(1);
  resumed.authorizeDelivery(second.id);
  const last=proof(1,second);
  assert.throws(()=>resumed.receipt({...last,database:{...last.database,serverId:receipt.database.serverId}}));
  resumed.receipt(last);
  assert.equal(readRequests(scope)[0].state,'confirmed');
  assert.equal(resumed.receipt(last).status,'sent');
  assert.equal(readRequests(scope)[0].state,'confirmed');
  assert.equal(resumed.enqueue(input(1)).status,'sent');
  assert.deepEqual(beginRequests(scope,['in:1']).items,[]);
});

test('T06 uncertain after authorization stays held until verified reconciliation',t=>{
  const {store,scope,turn,config,claim,input,proof,params}=issuing(t);
  const first=claim(0);store.authorizeDelivery(first.id);store.receipt(proof(0,first));
  const second=claim(1);store.authorizeDelivery(second.id);
  store.cancelUnsent(second.id,'simulated missing receipt');
  assert.equal(readRequests(scope)[0].state,'unknown');
  const resumed=createDesktopStore(config);
  assert.equal(resumed.enqueue(input(1)).status,'uncertain');
  assert.equal(resumed.claimDelivery(),undefined);
  assert.throws(()=>prepareDelivery(turn,'another',params));
  resumed.reconcileReceipt(proof(1,second));
  assert.equal(readRequests(scope)[0].state,'confirmed');
});

test('T06 version change after release never confirms the new version from an old receipt',t=>{
  const {claim,scope,turn,add,store,proof}=issuing(t);
  const first=claim(0);
  store.authorizeDelivery(first.id);
  const seq=Number(add(2).slice(3));
  assert.ok(revise(scope,turn.items[0],{kind:'correction',seq,event:'change'}));
  store.receipt(proof(0,first));
  assert.equal(readRequests(scope)[0].revision,2);
  assert.equal(readRequests(scope)[0].state,'open');
});

test('T15 forged recipient, reply, part and approval cannot be sent',t=>{
  const {turn,store,input,params,scope}=issuing(t);
  assert.throws(()=>prepareDelivery(turn,'tamper',{...params,raw:'changed'}));
  assert.throws(()=>prepareDelivery(turn,'tamper',{...params,texts:['unexpected']}));
  assert.throws(()=>store.enqueue({...input(0),mention:{username:'bob',name:'同名'}}));
  assert.throws(()=>store.enqueue({...input(0),text:'changed'}));
  assert.throws(()=>store.enqueue({...input(0),peerId:'owner'}));
  assert.throws(()=>store.enqueue({...input(0),clientId:'wcc-rr-unknown'}));
  const d=store.enqueue(input(0));store.claimDelivery();
  const db=new DatabaseSync(scope.database);
  db.prepare("UPDATE outgoing SET payload=json_set(payload,'$.text','changed') WHERE id=?").run(d.id);
  db.close();
  store.authorizeDelivery(d.id);
  assert.equal(store.getDelivery(d.id).status,'cancelled');
});

test('T06 media bytes are bound before enqueue. media and text confirmations are separate',t=>{
  const {scope,store,turn,params}=issuing(t);
  const path=join(scope.database,'..','image.jpg');
  writeFileSync(path,'fake-media');
  const g=prepareDelivery(turn,'album',{...params,images:[path]});
  const key=g.media('image',path,0);
  writeFileSync(path,'different');
  assert.throws(()=>store.enqueue({peerId:scope.peer,clientId:key,kind:'image',file:path,context:params.context,profile:'companion'}));
  assert.equal(store.claimDelivery(),undefined);
  assert.notEqual(readRequests(scope)[0].state,'confirmed');
});

test('T06 pause after release preserves ambiguity and forbids an automatic retry',t=>{
  const {scope,store,claim}=issuing(t);
  const part=claim(0);
  store.authorizeDelivery(part.id);
  store.pause('operator',undefined);
  assert.equal(store.getDelivery(part.id).status,'uncertain');
  assert.equal(readRequests(scope)[0].state,'unknown');
  assert.equal(store.claimDelivery(),undefined);
});

test('T03 an absent answer map cannot close a question even with a real receipt',t=>{
  const {scope,turn,store,params,proof,input}=issuing(t);
  const alternative=prepareDelivery(turn,'unmapped',{...params,answers:[]});
  store.enqueue({...input(0),clientId:alternative.textKeys[0]});
  const task=store.claimDelivery()!;
  store.authorizeDelivery(task.id);
  store.receipt(proof(0,task));
  assert.notEqual(readRequests(scope)[0].state,'confirmed');
});

import {createMemoryStore} from '../src/memory.js';
import {currentMemory} from '../src/memory-delivery.js';
import {visibleOrigin,lifeAudience,publicRoleFact} from '../src/memory-audience.js';

function withMemory(t:TestContext) {
  const f=fixture(t),dir=f.config.queueDirectory;
  const old=process.env.WCB_MEMORY_REVISIONS_FILE;
  t.after(()=>{if(old)process.env.WCB_MEMORY_REVISIONS_FILE=old;else delete process.env.WCB_MEMORY_REVISIONS_FILE;});
  const file=join(dir,'profile.json');
  writeFileSync(file,JSON.stringify({version:1,rules:[{directory:dir,account:'virtual',attributes:[
    {key:'color',names:['发色'],single:true}]}]}));
  process.env.WCB_MEMORY_REVISIONS_FILE=file;
  const memory=createMemoryStore('virtual',dir,f.account.person);
  memory.events.migrateRevisions();
  const {scope,ownSubject:actor,store}=memory.factContext;
  store.migrateRevisions();
  const write=(n:number,attribute='发色')=>store.upsert({scope,subjectId:actor,attribute,value:'test'+n,
    source:{messageId:'user'+n,at:new Date(Date.UTC(2026,0,n)).toISOString(),speakerId:actor,quote:'test'+n}}).fact!;
  const first=write(1);
  const binding=memory.deliveryEvidence({now:new Date().toISOString(),timezone:'Asia/Shanghai',state:{},notes:[],recent:[],facts:[first]})!;
  const request={...beginRequests(f.scope,[f.add(1)]),memory:binding};
  const guard=prepareDelivery(request,'memory-draft',{raw:'hello',texts:['hello'],approval:digest('hello'),context:'desktop:1',mention:f.scope.actor});
  const enqueue=()=>f.store.enqueue({peerId:f.scope.peer,clientId:guard.textKeys[0],kind:'text',text:'hello',
    profile:'companion',context:'desktop:1',mention:{username:f.scope.actor,name:'同名'}});
  return {...f,accountMemory:memory,binding,write,enqueue,request};
}
test('D01 T03 unrelated update allowed but same subject correction invalidates an already claimed draft',t=>{
  const {write,binding,store,enqueue,request}=withMemory(t);
  write(2,'零食');
  assert.equal(currentMemory(binding),true);
  const d=enqueue();
  assert.equal(store.claimDelivery()?.id,d.id);
  write(3);
  assert.equal(currentMemory(binding),false);
  assert.ok(staleRequests(request));
  store.authorizeDelivery(d.id,()=>assert.fail('stale draft'));
  assert.equal(store.getDelivery(d.id).status,'cancelled');
});
test('D01 T13 erasure before enqueue never releases an old binding',t=>{
  const {accountMemory,enqueue}=withMemory(t);
  const {store,scope,ownSubject}=accountMemory.factContext;
  store.forget({scope,subjectIds:[ownSubject],attributes:['发色']});
  assert.throws(enqueue,/changed/);
});
test('D01 T14 post-authorization change cannot turn a dispatched request into a fresh attempt',t=>{
  const {store,enqueue,write,binding}=withMemory(t);
  const d=enqueue();store.claimDelivery();store.authorizeDelivery(d.id);
  assert.equal(store.getDelivery(d.id).status,'ready');
  write(3);
  assert.equal(currentMemory(binding),false);
  assert.equal(enqueue().id,d.id);
  assert.equal(store.getDelivery(d.id).status,'ready');
});
test('D01 T15 life, proactive and public audiences never promote private plans or member names',()=>{
  const plan={originScope:'owner',originPlanId:'one'};
  const task=lifeAudience([plan]);
  assert.equal(visibleOrigin(plan,task),true);
  assert.equal(visibleOrigin(plan,{purpose:'public'}),false);
  assert.equal(visibleOrigin(plan,{purpose:'proactive',scope:'other'}),false);
  assert.equal(visibleOrigin({...plan,forgotten:true},task),false);
  assert.throws(()=>lifeAudience([plan,{...plan,originPlanId:'two'}]));
  const row={subjectId:'character:ruanruan_v1',assertion:'fact',status:'active'};
  assert.equal(publicRoleFact(row,'member'),false);
  assert.equal(publicRoleFact(row,'internal_role'),true);
  assert.equal(publicRoleFact({...row,assertion:'reported'},'internal_role'),false);
});

test('D01 T03 durable correction blocks stale context across restart until the authenticated write',t=>{
  const {accountMemory:m,binding,write,enqueue,account}=withMemory(t);
  const {store,ownSubject:actor,scope}=m.factContext;
  const original=store.search({scope})[0];
  const correction={scope,subjectId:actor,attribute:'发色',value:'actual',changeKind:'correction' as const,
    supersedes:original.id,expectedRevision:original.revision,
    source:{messageId:'revised',speakerId:actor,quote:'actual',at:'2026-02-10T00:00:00.000Z'}};
  assert.throws(()=>store.reserveCorrection({...correction,subjectId:'other'}));
  assert.ok(currentMemory(binding));
  store.reserveCorrection(correction);
  store.reserveCorrection(correction);
  const reopened=createMemoryStore('virtual',binding.directory,account.person);
  assert.equal(reopened.view!.snapshot().pending.length,1);
  assert.equal(currentMemory(binding),false);
  assert.throws(enqueue);
  assert.equal(store.search({scope}).length,0);
  assert.throws(()=>write(7),/Pending correction/);
  write(7,'零食');
  store.upsert(correction);
  assert.equal(m.view!.snapshot().pending.length,0);
  assert.deepEqual(store.search({scope}).map(x=>x.value).sort(),['actual','test7']);
  assert.equal(currentMemory(binding),false);
});

test('adaptive checks require opt-in on the exact topic-enabled room',t=>{
  const {account,chat,config,policy}=fixture(t);
  const choose=(p:object)=>selectDialogue(account,chat,config,{...policy,rules:[{...policy.rules[0],...p}]});
  assert.equal(choose({adaptive:true})?.adaptive,undefined);
  assert.equal(choose({adaptive:'yes',topic:true}),undefined);
  assert.equal(choose({adaptive:true,topic:true})?.adaptive,true);
  assert.equal(choose({adaptive:true,topic:true,conversationId:'elsewhere'}),undefined);
});

test('S4-C ordinary group cancels a claimed delivery after a correction without a revision manifest',t=>{
  const f=fixture(t),dir=f.config.queueDirectory;
  mkdirSync(join(dir,'providers'),{recursive:true});
  writeFileSync(join(dir,'providers','turn-evidence.json'),JSON.stringify({version:1,
    allWechat:{accountId:'virtual',mode:'enforce',memoryRead:true,memoryWrite:true}}));
  const memory=createMemoryStore('virtual',dir,f.account.person);
  const {scope,ownSubject:actor,store}=memory.factContext;
  const write=(n:number,value:string,supersedes?:string)=>store.upsert({scope,subjectId:actor,
    attribute:'常住地',value,supersedes,changeKind:supersedes?'correction':'update',
    source:{messageId:'sender'+n,at:new Date(Date.now()-10000+n).toISOString(),speakerId:actor,quote:value}}).fact!;
  const a=write(1,'南京');
  const binding=memory.deliveryEvidence({now:new Date().toISOString(),timezone:'Asia/Shanghai',
    state:{},notes:[],recent:[],facts:[a]},false,f.scope.peer)!;
  assert.ok(binding.local && !binding.local.revision);
  const req={...beginRequests(f.scope,[f.add(1)]),memory:binding};
  const guard=prepareDelivery(req,'ordinary-draft',{raw:'hello',texts:['hello'],approval:digest('hello'),
    context:'desktop:1',mention:f.scope.actor});
  const d=f.store.enqueue({peerId:f.scope.peer,clientId:guard.textKeys[0],kind:'text',text:'hello',
    profile:'companion',context:'desktop:1',mention:{username:f.scope.actor,name:'同名'}});
  assert.equal(f.store.claimDelivery()?.id,d.id);
  write(2,'杭州',a.id);
  assert.ok(staleRequests(req));
  f.store.authorizeDelivery(d.id,()=>assert.fail('stale dispatch'));
  assert.equal(f.store.getDelivery(d.id).status,'cancelled');
  assert.equal(f.store.claimDelivery(),undefined);
});
