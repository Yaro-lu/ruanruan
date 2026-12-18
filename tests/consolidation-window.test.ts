import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ConsolidationBatch } from '../src/consolidation.js';

const root=mkdtempSync(join(tmpdir(),'rr-incremental-'));
process.env.WCB_DATA_DIR=root;
test.after(()=>rmSync(root,{recursive:true,force:true}));
const {createConversationStore}=await import('../src/conversation.js');
const {createMemoryStore}=await import('../src/memory.js');
const {pendingConsolidation,consolidationOptions,commitConsolidation}=await import('../src/consolidation.js');
const {idleChecks,checkChanges,waiting,trackChange}=await import('../src/consolidation-watch.js');
const {consolidationWindow}=await import('../src/consolidation-window.js');
const owner='desktop', day=86400000, at=Date.now()-100000;
function fixture(group=false) {
  const directory=mkdtempSync(join(root,'case-')),peer=group?'room@chatroom':'friend';
  mkdirSync(join(directory,'providers'));
  writeFileSync(join(directory,'providers','turn-evidence.json'),JSON.stringify({
    version:1,allWechat:{accountId:owner,mode:'enforce',memoryRead:true,memoryWrite:true}}));
  const enable=(facts=0,events=0,since=at-1)=>writeFileSync(join(directory,'providers','consolidation-window.json'),
    JSON.stringify({version:1,since,facts,events}));
  enable();
  const person=group?{accountId:owner,actorId:'a',audience:peer}:undefined;
  const memory=createMemoryStore(owner,directory,person),scope=memory.factContext.scope;
  const journal=createConversationStore(owner,peer,directory);
  let n=0;
  function send(text:string,actorId='a') {
    const id=journal.record('in',{message_id:String(++n),item_list:[{type:1,text_item:{text}}],
      ...(group?{chatContext:{kind:'group',conversationId:peer,actorId,actorName:'同名'}}:{})},at+n*100,undefined,'companion');
    return {messageId:id,evidence:text,attribution:'self'};
  }
  function page() {
    const batch=pendingConsolidation(owner,peer,0,at+50000,{person,directory})!;
    batch.trigger='priority';
    const opt=consolidationOptions(batch,owner,{cwd:directory});
    return {batch,data:JSON.parse(opt.prompt.split('\n').at(-1)!),opt};
  }
  function commit(upsert:any[]=[],events:any[]=[],batch:ConsolidationBatch=page().batch) {
    return commitConsolidation(owner,batch,{replyText:JSON.stringify({upsert,events,state:[]}),commands:[],fileChanges:[]});
  }
  const facts=()=>memory.factContext.store.search({scope});
  const events=()=>memory.events.candidates(scope,'',{history:true});
  const check=(now=Date.now())=>checkChanges(memory,peer,now,at-1);
  return {memory,directory,peer,scope,send,page,commit,facts,events,enable,check};
}
const fact=(source:any,value:string,other={})=>({...source,kind:'fact',
  fact:{subject:'user',attribute:'常住地',value,...other}});
const plan=(source:any,title='搬家')=>({...source,action:'create',title,detail:source.evidence,state:'planned'});

test('actor-scoped conflict waits across reload and new direct evidence resolves it',()=>{
  const f=fixture(true);
  assert.equal(f.commit([fact(f.send('我常住南京'),'南京')]).saved,1);
  const before=f.facts()[0];
  const conflict=f.send('我常住杭州');
  const b=f.page().batch;
  const change=f.commit([fact(conflict,'杭州')],[],b);
  assert.equal(change.saved,0);
  assert.equal(change.deferred,1);
  assert.equal(f.commit([fact(conflict,'杭州')],[],b).deferred,1);
  assert.deepEqual(f.facts().map(x=>x.value),['南京']);
  assert.equal(f.check(at+8*day)?.counts.unresolved,1);
  f.send('我也常住南京','b');
  const other=f.page();
  assert.equal(other.data.pending,undefined);
  f.commit([],[],other.batch);
  const confirmation=f.send('我已经从南京搬到杭州常住了');
  const {batch,data}=f.page();
  assert.equal(data.pending.length,1);
  assert.equal(data.existing[0].id,before.id);
  const result=f.commit([{...fact(confirmation,'杭州',{supersedes:before.id,expectedRevision:before.revision,
    changeKind:'update'}),resolves:data.pending[0].id}],[],batch);
  assert.equal(result.saved,1,JSON.stringify(result));
  assert.equal(waiting(f.memory.dir,[before.subjectId],at-1).length,0);
  assert.equal(f.facts()[0].value,'杭州');
  assert.equal(f.memory.factContext.store.get(before.id,{scope:f.scope})?.status,'superseded');
});

test('new evidence confirms the same value once and replay cannot raise strength',()=>{
  const f=fixture();
  f.commit([fact(f.send('我常住南京'),'南京')]);
  const item={...fact(f.send('对啊我现在常住南京'),'南京'),action:'verify'};
  const {batch}=f.page();
  assert.equal(f.commit([item],[],batch).saved,1);
  assert.equal(f.commit([item],[],batch).saved,0);
  assert.equal(f.facts().length,1);
  assert.equal(f.facts()[0].evidenceCount,2);
  assert.equal(f.commit([{...fact(f.send('我还是住南京'),'南京'),action:'retain'}]).saved,0);
  assert.equal(f.facts()[0].evidenceCount,2);
});

test('same-batch correction retracts the earlier value without erasing raw evidence',()=>{
  const f=fixture();
  const first=f.send('我常住南京'),next=f.send('说错啦，我住杭州');
  const items=[{...fact(first,'南京'),batchRef:'home'},{...fact(next,'杭州',{changeKind:'correction'}),batchRef:'home'}];
  const saved=f.commit(items);
  assert.equal(saved.saved,2,JSON.stringify(saved));
  assert.equal(f.facts()[0].value,'杭州');
  assert.equal(f.memory.exclusions().hidden(first.messageId),true);
  assert.equal(createConversationStore(owner,f.peer,f.directory).byIds([first.messageId])[0].text,first.evidence);
});

test('a fact and a plan progress together only with explicit completion evidence',()=>{
  const f=fixture();
  f.commit([fact(f.send('我常住南京'),'南京')],[plan(f.send('下周计划搬家'))]);
  const original=f.events()[0],prior=f.facts()[0];
  const source=f.send('我已经搬到杭州了');
  const page=f.page();
  assert.equal(page.data.candidateEvents[0].id,original.id);
  const complete={...source,action:'complete',state:'completed',detail:source.evidence,
    eventId:original.id,expectedRevision:original.revision,completionEvidence:source.evidence};
  const result=f.commit([fact(source,'杭州',{supersedes:prior.id,expectedRevision:prior.revision,changeKind:'update'})],
    [complete],page.batch);
  assert.equal(result.saved,2,JSON.stringify(result));
  assert.equal(f.events()[0].state,'completed');
  assert.equal(f.facts()[0].value,'杭州');
  assert.equal(f.commit([], [complete],page.batch).saved,0);
  assert.equal(f.events()[0].reinforcementCount,2);
});

test('an anticipated result or an overdue plan is never marked completed',()=>{
  const f=fixture();
  f.commit([], [plan(f.send('今天搬家'))]);
  const e=f.events()[0], source=f.send('计划明天就搬好了');
  assert.equal(f.commit([],[{...source,action:'complete',eventId:e.id,expectedRevision:e.revision,
    completionEvidence:source.evidence}]).saved,0);
  assert.equal(f.check(at+2*day)?.counts.expired,1);
  assert.equal(f.events()[0].state,'planned');
  assert.equal(f.check(at+2*day+100)?.checked,0);
});

test('pre-activation facts, notes, events and versions remain byte-equivalent',()=>{
  const f=fixture();
  f.commit([fact(f.send('我常住南京'),'南京')],[plan(f.send('我准备搬家'))]);
  const e=f.events()[0],prior=f.facts()[0];
  const notes=()=>readFileSync(join(f.memory.dir,'memory.json'),'utf8');
  const before=notes();
  f.enable(1,1,at+250);
  const source=f.send('我搬到杭州了');
  const {batch,data}=f.page();
  assert.equal(data.existing,undefined);
  assert.equal(data.candidateEvents,undefined);
  batch.candidateFacts=[prior];batch.candidateEvents=[e];
  const res=f.commit([fact(source,'杭州',{changeKind:'update',supersedes:prior.id,expectedRevision:prior.revision})],
    [{...source,action:'complete',eventId:e.id,expectedRevision:e.revision,completionEvidence:source.evidence}],batch);
  assert.equal(res.saved,0);
  assert.equal(res.rejected.length,2);
  assert.equal(notes(),before);
  assert.deepEqual(f.events(),[e]);
  assert.equal(f.facts()[0].revision,prior.revision);
});

test('stale targets, invented references and an ambiguous third-party report do not overwrite',()=>{
  const f=fixture(true);
  f.commit([fact(f.send('我住南京'),'南京')]);
  const prev=f.facts()[0];
  const source=f.send('听说他搬杭州了','b');
  const report=fact({...source,attribution:'other'},'杭州',{subject:'那个人',assertion:'reported'});
  assert.equal(f.commit([report]).deferred,1);
  const change=f.send('我搬杭州了');
  const stale=fact(change,'杭州',{supersedes:prev.id,expectedRevision:prev.revision+1,changeKind:'update'});
  const result=f.commit([stale,{...fact(change,'杭州'),resolves:'invented'}]);
  assert.equal(result.rejected.length,2);
  assert.equal(f.facts().length,1);
  assert.equal(f.facts()[0].value,'南京');
});

test('weekly validation and daily revision checks are bounded, durable and local',()=>{
  const f=fixture(),now=Date.now();
  assert.equal(idleChecks(f.memory,f.peer,now,f.directory),undefined);
  f.commit([],[plan(f.send('明天搬家'))]);
  const e=f.events()[0];
  for(let i=1;i<=19;i++)trackChange(f.memory.dir,{...e,id:'fake'+i});
  const first=f.check(now)!;
  assert.ok(first.checked<=16 && first.more);
  assert.ok(first.counts.duplicate);
  const second=f.check(now+1000)!;
  assert.ok(second.checked>0);
  assert.equal(f.events()[0].revision,1);
  assert.equal(existsSync(join(f.memory.dir,'consolidation-watch.sqlite3')),true);
});

test('summary and semantic dependencies flagged without repairing or calling a model',()=>{
  const f=fixture();
  f.commit([],[plan(f.send('明天搬家')),plan(f.send('明天去买水果'),'买水果')]);
  const ev=f.events(),e=ev[0];
  f.memory.events.saveSummaries(f.scope,{signature:'s',events:ev},[{text:'两个计划',eventIds:ev.map(r=>r.id)}]);
  const index=f.memory.semantic(f.peer).path;
  const db=new DatabaseSync(index);
  db.exec('CREATE TABLE IF NOT EXISTS documents(id TEXT PRIMARY KEY,value TEXT)');
  db.prepare('INSERT INTO documents VALUES(?,?)').run('event:'+e.id,JSON.stringify({revision:'1'}));
  db.close();
  const source=f.send('明天的计划取消');
  assert.equal(f.commit([],[{...source,action:'cancel',eventId:e.id,expectedRevision:e.revision}]).saved,1);
  const result=f.check()!;
  assert.equal(result.counts.summary,1);
  assert.equal(result.counts.index,1);
  assert.equal(f.memory.events.summaries(f.scope).length,0);
});

test('missing feature flag leaves other accounts alone and invalid bounds fail closed',()=>{
  const f=fixture();
  assert.equal(consolidationWindow(false,f.directory),undefined);
  f.enable(-1,0);
  assert.throws(()=>consolidationWindow(true,f.directory));
});

test('pending event clarification reuses the plan and independent evidence, not a second plan',()=>{
  const f=fixture();
  f.commit([],[plan(f.send('准备周五搬家'))]);
  const e=f.events()[0];
  assert.equal(f.commit([],[{...f.send('改周六'),action:'defer'}]).deferred,1);
  const source=f.send('我是说搬家改周六');
  const {batch,data}=f.page();
  assert.equal(data.pending[0].kind,'event');
  const change={...source,action:'change',eventId:e.id,expectedRevision:e.revision,resolves:data.pending[0].id,
    state:'planned',detail:source.evidence};
  assert.equal(f.commit([],[change],batch).saved,1);
  assert.equal(f.events().length,1);
  assert.equal(f.events()[0].revision,2);
  assert.equal(f.check(at+10*day)?.counts.unresolved,undefined);
});

test('active forward policy and window both apply in a protected room',()=>{
  const f=fixture(true);
  const settings={attributes:[{key:'home',names:['常住地','居住地'],single:true}],
    forward:{since:at-1000,through:0,documents:0,events:0,facts:0}};
  const m=createMemoryStore(owner,f.directory,f.memory.person,'companion',settings);
  m.factContext.store.migrateRevisions();
  m.events.migrateRevisions();
  const source=f.send('我目前常住南京');
  const first=f.page().batch; first.revisions=settings;
  assert.equal(f.commit([fact(source,'南京')],[],first).saved,1);
  const updated=f.send('我居住地是杭州');
  const batch=f.page().batch; batch.revisions=settings;
  const result=f.commit([fact(updated,'杭州',{attribute:'居住地'})],[],batch);
  assert.equal(result.deferred,1,JSON.stringify(result));
  assert.equal(f.facts()[0].value,'南京');
});

test('legacy retries stay untouched and new confirmations do not amplify exact repeats',async()=>{
  const f=fixture();
  const {consolidationRetries}=await import('../src/consolidation-retry.js');
  const retries=consolidationRetries(f.memory.dir,f.peer);
  const ref=retries.reject('upsert',{messageId:'historical'},'test',true);
  f.enable(0,0,Date.now()+10);
  assert.equal(pendingConsolidation(owner,f.peer,0,Date.now(),{directory:f.directory}),undefined);
  assert.equal(retries.pending()[0].id,ref);
  f.enable();
  f.commit([fact(f.send('我常住南京'),'南京')]);
  assert.equal(f.commit([fact(f.send('我常住南京'),'南京')]).saved,0);
  assert.equal(f.facts()[0].evidenceCount,1);
  assert.equal(retries.pending()[0].id,ref);
});

test('a new unrelated slot can be saved without replacing a protected projection',()=>{
  const f=fixture();
  f.commit([fact(f.send('我常住南京'),'南京')]);
  const before=f.memory.load().notes;
  f.enable(1,0,at+150);
  const source=f.send('我喜欢梨');
  assert.equal(f.commit([fact(source,'梨',{attribute:'爱吃水果'})]).saved,1);
  assert.deepEqual(f.memory.load().notes.slice(0,1),before);
});

test('no pending evidence crosses withdrawal or model I/O boundaries',()=>{
  const f=fixture();
  const src=f.send('我可能要搬到杭州');
  f.commit([{...fact(src,'杭州'),action:'defer'}]);
  const source=f.send('已经搬到杭州了');
  const {batch,data}=f.page();
  const j=createConversationStore(owner,f.peer,f.directory);
  j.setProfile([src.messageId],'work');
  const reply=f.commit([{...fact(source,'杭州'),resolves:data.pending[0].id}],[],batch);
  assert.equal(reply.saved,0);
  assert.equal(f.facts().length,0);
});

test('newly excluded messages cannot be committed by a delayed job',()=>{
  const f=fixture();
  const src=f.send('我常住南京'), {batch}=f.page();
  createConversationStore(owner,f.peer,f.directory).setProfile([src.messageId],'work');
  assert.equal(f.commit([fact(src,'南京')],[],batch).saved,0);
  assert.equal(f.facts().length,0);
});
