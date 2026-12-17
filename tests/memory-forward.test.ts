import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createMemoryStore} from '../src/memory.js';
import {createSemanticMemory} from '../src/semantic-memory.js';
import {appearanceSettings,revisionSettings,pinRevisionProfile} from '../src/memory-changes.js';

const day=(n:number)=>new Date(Date.UTC(2025,0,n)).toISOString();
const forward={since:Date.parse(day(3)),through:4,documents:1,facts:1,events:1};
const profile={attributes:[{key:'color',names:['颜色','发色'],single:true}],forward};
function setup(t:any){
  const dir=mkdtempSync(join(tmpdir(),'rr-forward-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const person={actorId:'a',accountId:'base',audience:'room@chatroom'};
  const old=createMemoryStore('room',dir,person);
  const {scope,ownSubject:actor}=old.factContext;
  const source=(n:number)=>({speakerId:actor,messageId:'s'+n,at:day(n),quote:'original'});
  const input=(n:number,attribute:string)=>({scope,subjectId:actor,attribute,value:'v'+n,source:source(n)});
  const prior=old.factContext.store.upsert(input(1,'颜色')).fact!;
  const event=old.events.apply(scope,{reinforce:false,action:'create',title:'trip',detail:'park',state:'planned',participants:[actor],source:source(1)});
  const fresh=createMemoryStore('room',dir,person,'companion',profile);
  const store=fresh.factContext.store;
  store.migrateRevisions(); fresh.events.migrateRevisions();
  return {dir,person,actor,scope,source,input,prior,event,fresh,store};
}
test('incremental profile protects old attributes, evidence, events and allows new revisions',t=>{
  const {actor,scope,source,input,prior,event,fresh,store}=setup(t);
  assert.throws(()=>store.upsert(input(4,'发色')),/Historical/);
  assert.throws(()=>store.upsert(input(3,'new')),/Historical/);
  assert.throws(()=>store.reserveCorrection({...input(4,'颜色'),changeKind:'correction',supersedes:prior.id}),/Historical/);
  assert.throws(()=>store.forget({scope,ids:[prior.id]}),/Historical/);
  assert.throws(()=>fresh.events.apply(scope,{reinforce:false,action:'complete',eventId:event.id,expectedRevision:1,participants:[actor],source:source(5)}),/Historical/);
  assert.throws(()=>fresh.events.forget(event.id,scope),/Historical/);
  assert.equal(fresh.events.get(event.id,scope)?.revision,1);
  assert.equal(store.search({scope})[0].value,'v1');
  const fact=store.upsert(input(4,'new')).fact!;
  assert.equal(store.upsert({...input(5,'new'),supersedes:fact.id,changeKind:'correction'}).fact!.value,'v5');
  const e=fresh.events.apply(scope,{reinforce:false,action:'create',title:'trip',detail:'park',state:'planned',participants:[actor],source:source(6)});
  assert.equal(fresh.events.apply(scope,{reinforce:false,action:'complete',eventId:e.id,expectedRevision:1,participants:[actor],source:source(7)}).state,'completed');
});
test('switching group speakers alone leaves the shared exclusion fence stable',t=>{
  const {dir,person,fresh}=setup(t);
  const other=createMemoryStore('room',dir,{...person,actorId:'b'},'companion',profile);
  assert.notEqual(other.factContext.ownSubject,fresh.factContext.ownSubject);
  assert.equal(other.view!.snapshot().fence,fresh.view!.snapshot().fence);
});
test('pinned forward window cannot be widened or discarded',t=>{
  const {dir}=setup(t);
  const path=join(dir,'profile.json');
  const save=(v:object)=>writeFileSync(path,JSON.stringify({version:1,rules:[{account:'room',directory:dir,...v}]}));
  const old=process.env.WCB_MEMORY_REVISIONS_FILE;
  t.after(()=>{if(old)process.env.WCB_MEMORY_REVISIONS_FILE=old;else delete process.env.WCB_MEMORY_REVISIONS_FILE;});
  process.env.WCB_MEMORY_REVISIONS_FILE=path;
  save(profile);pinRevisionProfile('room',dir);
  assert.equal(appearanceSettings('room',dir),undefined);
  save({...profile,readOnly:true});assert.ok(revisionSettings('room',dir)?.readOnly);
  save({...profile,forward:{...forward,since:1}});assert.throws(()=>revisionSettings('room',dir));
  save({...profile,forward:undefined});assert.throws(()=>revisionSettings('room',dir));
});
test('old semantic rows survive reconciliation in the incremental profile',t=>{
  const {dir}=setup(t);
  const index=createSemanticMemory(dir,'room');
  const doc={id:'fact:a',kind:'fact',provenance:'fact',text:'old',at:1,sourceIds:['s']};
  index.sync([doc]);
  const db=new DatabaseSync(index.path,{readOnly:true});t.after(()=>db.close());
  const prior=db.prepare('select * from documents where rowid=1').get();
  assert.ok(prior);
  const next=createSemanticMemory(dir,'room',1);
  next.sync([{...doc,id:'fact:b'}]);
  assert.deepEqual(db.prepare('select * from documents where rowid=1').get(),prior);
  assert.equal(db.prepare('select count(*) n from documents').get()!.n,2);
});
