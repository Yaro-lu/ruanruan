import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createMemoryStore,runWithMemory} from '../src/memory.js';
import {createMemoryView} from '../src/memory-view.js';
import {createRecallEvidence} from '../src/memory-evidence.js';
import type {Session} from '../src/session.js';
import {createConversationStore} from '../src/conversation.js';
import {createWechatTools} from '../src/wechat-tools.js';
const settings={attributes:[{key:'hair.color',names:['发色','颜色'],single:true}]};
const day=(n:number)=>new Date(Date.UTC(2026,0,n)).toISOString();
function setup(t:any){
  const dir=mkdtempSync(join(tmpdir(),'rr-read-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const memory=createMemoryStore('reader',dir,undefined,'companion',settings);
  const {scope,ownSubject:actor,store,policy}=memory.factContext;
  store.migrateRevisions();memory.events.migrateRevisions();
  const view=memory.view!;
  const request={persona:'ruanruan' as const,scope,subject:actor,purpose:'current' as const,query:'发色'};
  const add=(n:number,value:string,id='m'+n)=>store.upsert({scope,subjectId:actor,
    attribute:'颜色',value,source:{speakerId:actor,messageId:id,at:day(n),quote:value}}).fact!;
  return {memory,dir,scope,actor,store,policy:policy!,view,request,add};
}
test('T10/T11 valid-time, recorded-time and audit reads have different authority',t=>{
  const {view,request,add,policy,store,memory}=setup(t);
  add(2,'green');add(4,'black');add(3,'purple');
  assert.deepEqual(view.lookup(request).facts.map(r=>r.value),['black']);
  assert.deepEqual(view.lookup({...request,purpose:'history',at:day(3)}).facts.map(r=>r.value),['purple']);
  assert.throws(()=>view.lookup({...request,purpose:'audit'}),/authorized/);
  const audit=createMemoryView(policy,store,memory.events,()=>[],true);
  const history=audit.lookup({...request,purpose:'audit'});
  assert.deepEqual(history.revisions.map(r=>r.version),[1,2,3]);
  assert.doesNotMatch(JSON.stringify(history),/green|black|purple/);
  assert.throws(()=>view.lookup({...request,subject:'other'}),/Unauthorized/);
  assert.throws(()=>view.lookup({...request,scope:{kind:'group',id:'reader'}}),/scope/);
  assert.throws(()=>view.lookup({...request,persona:'other' as any}),/Unauthorized/);
  assert.throws(()=>view.lookup({...request,purpose:'history'}),/instant/);
});
test('T12/T13 unresolved dimension suppressed across the raw source, facts and note views',t=>{
  const {store,memory,scope,actor,request,view,add}=setup(t);
  add(1,'green');
  store.upsert({scope,subjectId:actor,attribute:'发色',value:'black',assertion:'uncertain',
    source:{speakerId:actor,messageId:'b',at:day(3),quote:'maybe'}});
  const answer=view.lookup(request);
  assert.equal(answer.facts.length,0);
  assert.equal(answer.pending.length,1);
  assert.equal(view.snapshot().allows('m1'),false);
  assert.equal(view.snapshot().message({id:'x',at:1,text:'hello',replyTo:{sourceId:'m1'}}),false);
  assert.equal(memory.recallFacts('发色').length,0);
  assert.equal(memory.recall('green').length,0);
  add(4,'silver');
  assert.equal(view.lookup(request).facts[0].value,'silver');
});
test('T13/T14 unrefreshed index, old quotation and dormant consumers fail closed after erasure',async t=>{
  const {dir,store,scope,memory,actor,add,view}=setup(t);
  const journal=createConversationStore('reader','peer',dir);
  const text='turquoise';
  const id=journal.record('in',{message_id:'m',item_list:[{type:1,text_item:{text}}]},Date.now(),undefined,'companion');
  add(1,text,id);
  const index=memory.semantic('peer',0,dir);
  index.refresh();
  const before=await index.search(text,{force:true});
  assert.ok(before.hits.length);
  store.forget({scope,attributes:['发色'],subjectIds:[actor]});
  const after=await index.search(text,{force:true});
  assert.doesNotMatch(JSON.stringify(after.hits),/turquoise/);
  assert.equal(view.snapshot().allows(id),false);
  assert.doesNotMatch(JSON.stringify(journal.prepare(undefined,[],0,[],'companion',view.snapshot().message)),/turquoise/);
  assert.equal(memory.recall('turquoise').length,0);
  const db=new DatabaseSync(store.path,{readOnly:true});
  try{assert.ok(Number(db.prepare('SELECT COUNT(*) n FROM rr_outbox WHERE done IS NULL').get()?.n)>0);}
  finally{db.close();}
});
test('T13/T15 recall tool rechecks current version without embeddings and limits history to target time',async t=>{
  const {dir,add,store,actor,scope}=setup(t);
  const rules=join(dir,'rules.json'),previous=process.env.WCB_MEMORY_REVISIONS_FILE;
  process.env.WCB_MEMORY_REVISIONS_FILE=rules;
  t.after(()=>{if(previous)process.env.WCB_MEMORY_REVISIONS_FILE=previous;else delete process.env.WCB_MEMORY_REVISIONS_FILE;});
  writeFileSync(rules,JSON.stringify({version:1,rules:[{account:'reader',directory:dir,...settings}]}));
  const tools=createWechatTools('reader','peer',{directory:dir,memoryRoot:dir});
  add(1,'green');add(3,'black');
  const past=await tools.call('memory_recall',{query:'发色',at:day(2)});
  assert.match(JSON.stringify(past),/green/);assert.doesNotMatch(JSON.stringify(past),/black/);
  store.forget({scope,subjectIds:[actor],attributes:['发色']});
  const now=await tools.call('memory_recall',{query:'发色'});
  assert.doesNotMatch(JSON.stringify([now,tools.recalledMemory]),/green|black/);
});
test('T13/T14 a clean thread replaces stale compressed state once, ordinary follow-up resumes',async t=>{
  const {memory,add,store,scope,actor}=setup(t);
  const session:Session={workingDirectory:'/tmp',state:'processing',threadId:'untrusted-old',memoryVersion:1};
  const ids:(string|undefined)[]=[];
  const turn=()=>runWithMemory({profile:'companion',mode:'plan',prompt:'发色',cwd:'/tmp'},session,memory,()=>{},async options=>{
    ids.push(options.threadId);
    if(ids.length===3)assert.doesNotMatch(JSON.stringify(options.turnFacts),/turquoise/);
    return {replyText:'ok',commands:[],fileChanges:[],threadId:options.threadId??'fake-'+ids.length,
      ...(ids.length===2?{compactions:1}:{})};
  });
  add(1,'turquoise');
  await turn();await turn();
  store.forget({scope,subjectIds:[actor],attributes:['发色']});
  await turn();await turn();
  assert.deepEqual(ids,[undefined,'fake-1',undefined,'fake-3']);
});
test('T13 stale evidence collections are discarded when the version changes',()=>{
  const evidence=createRecallEvidence({accountId:'a',peerId:'p'});
  evidence.align('one');evidence.capture('q',{messages:[{text:'old'}]});
  evidence.align('two');
  assert.equal(evidence.records.length,0);
});

test('T13 late vector and lexical candidates cannot override exact source after a concurrent change',async t=>{
  const {memory,dir,add}=setup(t);
  add(1,'turquoise');
  const index=memory.semantic('peer',0,dir), original=globalThis.fetch;
  t.after(()=>{globalThis.fetch=original;});
  const cfg={apiKey:'offline-only',baseUrl:'https://fixture.invalid/v1',model:'offline-vector',dimensions:3,queryTimeoutMs:500};
  const answer=(n:number)=>new Response(JSON.stringify({data:Array.from({length:n},(_,index)=>({index,embedding:[1,0,0]}))}));
  globalThis.fetch=async(_url,opts)=>answer(JSON.parse(String(opts?.body)).input.length);
  assert.ok((await index.index(cfg)).indexed>0);
  let queried=0;
  globalThis.fetch=async()=>{queried++;add(3,'chestnut');return answer(1);};
  const result=await index.search('turquoise',{config:cfg,force:true});
  assert.equal(queried,1);
  assert.doesNotMatch(JSON.stringify(result.hits),/turquoise/);
  assert.deepEqual(memory.recallFacts('发色').map(f=>f.value),['chestnut']);
  globalThis.fetch=async()=>{throw Error('offline');};
  assert.doesNotMatch(JSON.stringify((await index.search('颜色',{config:cfg,force:true})).hits),/turquoise/);
  assert.deepEqual(memory.recallFacts('发色').map(f=>f.value),['chestnut']);
});
test('T12 time-qualified event reads use the applicable version, erase invalidates all time slices',t=>{
  const {memory,scope,actor,view,request}=setup(t);
  const event=memory.events.apply(scope,{action:'create',title:'outing',detail:'park',participants:[actor],state:'planned',
    source:{at:day(1),messageId:'e1',speakerId:actor,quote:'park'},reinforce:false});
  memory.events.apply(scope,{action:'change',eventId:event.id,expectedRevision:1,participants:[actor],detail:'lake',
    source:{at:day(3),messageId:'e2',speakerId:actor,quote:'lake'},reinforce:false});
  const at=(n:number)=>view.lookup({...request,query:'outing',purpose:'history',at:day(n)}).events;
  assert.equal(at(2)[0].detail,'park');assert.equal(at(4)[0].detail,'lake');
  memory.events.forget(event.id,scope);
  assert.deepEqual(at(2),[]);assert.deepEqual(at(4),[]);
});

test('facts-only ranking checks changes during lookup and never caches results across turns',t=>{
  const {memory,store,view,scope,actor,add,request}=setup(t);
  add(1,'green');
  const candidates=t.mock.method(memory.events,'candidates');
  assert.deepEqual(memory.recallFacts('颜色').map(x=>x.value),['green']);
  assert.equal(candidates.mock.callCount(),0);
  view.lookup(request);
  assert.equal(candidates.mock.callCount(),1);
  const original=store.contextRows;
  store.contextRows=(...args)=>{
    const stale=original(...args);
    store.contextRows=original;
    store.forget({scope,subjectIds:[actor],attributes:['颜色']});
    return stale;
  };
  assert.throws(()=>memory.recallFacts('颜色'),/changed during read/);
  assert.deepEqual(memory.recallFacts('颜色'),[]);
  assert.equal(view.snapshot().allows('m1'),false);
});
