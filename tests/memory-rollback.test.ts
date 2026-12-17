import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {backup,DatabaseSync} from 'node:sqlite';
import {copyFileSync,mkdtempSync,rmSync,writeFileSync,existsSync,readdirSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createMemoryStore} from '../src/memory.js';
import {pinRevisionProfile,revisionSettings} from '../src/memory-changes.js';
import {createRevisionQueue} from '../src/memory-sync.js';

function setup(t:TestContext){
  const dir=mkdtempSync(join(tmpdir(),'rr-rollback-')),account='isolated';
  const previous=process.env.WCB_MEMORY_REVISIONS_FILE;
  const file=join(dir,'rules.json');
  process.env.WCB_MEMORY_REVISIONS_FILE=file;
  t.after(()=>{
    if(previous===undefined)delete process.env.WCB_MEMORY_REVISIONS_FILE;
    else process.env.WCB_MEMORY_REVISIONS_FILE=previous;
    rmSync(dir,{recursive:true,force:true});
  });
  const profile={account,directory:dir,attributes:[
    {key:'color',names:['发色','颜色'],single:true},{key:'style',names:['发型'],single:true}]};
  const set=(...rules:unknown[])=>writeFileSync(file,JSON.stringify({version:1,rules}));
  const open=()=>createMemoryStore(account,dir);
  set(profile);
  const live=open(),{scope,ownSubject:actor,store}=live.factContext;
  store.migrateRevisions();live.events.migrateRevisions();
  pinRevisionProfile(account,dir);
  const query={persona:'ruanruan' as const,scope,subject:actor,query:'',purpose:'current' as const};
  const input=(attribute:string,value:string,day:number)=>({scope,subjectId:actor,attribute,value,
    source:{messageId:'m'+day,speakerId:actor,quote:value,at:new Date(Date.UTC(2026,0,day)).toISOString()}});
  return {dir,account,set,profile,live,scope,actor,store,open,query,input};
}

test('T14/T16 a pinned scope never falls through to the old reader when the rollout file is lost or altered',t=>{
  const {account,dir,set,profile,open}=setup(t);
  pinRevisionProfile(account,dir);
  set();
  assert.throws(open,/Protected memory/);
  assert.equal(revisionSettings('other',dir),undefined);
  set({...profile,attributes:[]});
  assert.throws(open,/profile mismatch/);
  set({...profile,readOnly:'false'});
  assert.throws(open,/Invalid revision profile/);
  delete process.env.WCB_MEMORY_REVISIONS_FILE;
  assert.throws(open,/Protected memory/);
});

test('T14/T16 a frozen profile blocks writes, existing handles, legacy import and consumer progress',async t=>{
  const {set,profile,live,scope,actor,store,open,query,input}=setup(t);
  store.upsert(input('颜色','test-visible',1));
  store.upsert(input('发型','test-erased',2));
  store.forget({scope,subjectIds:[actor],attributes:['发型']});
  const queue=createRevisionQueue(store.path,'facts',scope);
  const before=queue.status().pending;
  assert.ok(before>0);
  set({...profile,readOnly:true});
  const frozen=open();
  assert.equal(frozen.view!.snapshot().allows('m2'),false);
  assert.deepEqual(frozen.view!.lookup(query).facts.map(x=>x.value),['test-visible']);
  assert.throws(()=>store.upsert(input('发色','blocked',3)),/configuration changed/);
  assert.throws(()=>frozen.factContext.store.forget({scope,attributes:['发色']}),/read-only/);
  assert.throws(()=>frozen.events.migrateRevisions(),/read-only/);
  assert.throws(()=>frozen.remember('test','blocked','m3'),/read-only/);
  assert.throws(()=>frozen.save(frozen.load()),/read-only/);
  frozen.importFacts();
  assert.equal(existsSync(join(frozen.dir,'fact-import.json')),false);
  await assert.rejects(()=>frozen.semantic('peer').reconcile!(new AbortController().signal,undefined,()=>{}),/read-only/);
  assert.equal(queue.status().pending,before);
  set(profile);
  assert.equal(live.view!.snapshot().allows('m2'),false);
  assert.throws(()=>frozen.factContext.store.upsert(input('颜色','held',3)),/read-only/);
  store.upsert(input('发色','resumed',3));
  assert.deepEqual(open().view!.lookup(query).facts.map(x=>x.value),['resumed']);
});

test('T13/T14/T16 recover only in isolation, with the latest erasure before corrections and reads',async t=>{
  const {dir,store,input,scope,actor,query,set,profile,open}=setup(t);
  const target=store.upsert(input('发色','wrong',1)).fact!;
  const obsolete=input('发型','must-not-return',2);
  store.upsert(obsolete);
  const snapshot=join(dir,'before.sqlite3');
  const db=new DatabaseSync(store.path,{readOnly:true});
  try{await backup(db,snapshot);}finally{db.close();}
  const correct={...input('颜色','correct',3),supersedes:target.id,changeKind:'correction' as const,expectedRevision:target.revision};
  const erase={scope,subjectIds:[actor],attributes:['发型'],eventId:'redact',recordedAt:'2026-01-04T00:00:00.000Z'};
  store.upsert(correct);
  store.forget(erase);
  // Remove the configuration during restore. No reader may see the older snapshot.
  set();
  for(const suffix of ['-wal','-shm'])rmSync(store.path+suffix,{force:true});
  copyFileSync(snapshot,store.path);
  assert.throws(open,/Protected memory/);
  set(profile);
  const restore=open().factContext.store;
  restore.forget(erase);
  restore.upsert(correct);
  assert.equal(restore.upsert(obsolete).action,'suppressed');
  set({...profile,readOnly:true});
  const view=open().view!;
  const now=view.lookup(query);
  assert.deepEqual(now.facts.map(f=>f.value),['correct']);
  assert.equal(view.snapshot().allows('m2'),false);
  assert.doesNotMatch(JSON.stringify(view.lookup({...query,purpose:'history',at:'2026-01-02T09:00:00Z'})),/must-not-return|wrong/);
  const check=new DatabaseSync(store.path,{readOnly:true});
  try{
    assert.equal(check.prepare('PRAGMA quick_check').get()?.quick_check,'ok');
    assert.deepEqual(check.prepare('PRAGMA foreign_key_check').all(),[]);
  }finally{check.close();}
});

test('T10/T13 a relevant alias below the newest 128 unrelated records stays accessible',t=>{
  const {store,input,query,live,actor,scope}=setup(t);
  store.upsert(input('颜色','evidence',1));
  for(let i=2;i<=132;i++)store.upsert(input('维度'+i,'filler',i));
  const result=live.view!.lookup({...query,query:'发色'});
  assert.deepEqual(result.facts.map(row=>row.value),['evidence']);
  store.upsert({...input('发色','pending',133),assertion:'uncertain'});
  assert.equal(live.view!.lookup({...query,query:'颜色'}).facts.length,0);
  store.forget({scope,subjectIds:[actor],attributes:['发色']});
  assert.equal(live.view!.lookup({...query,query:'颜色'}).facts.length,0);
});

test('T12/T13 a historical snapshot never exposes a source that was only supplied later',t=>{
  const {store,input,query,live}=setup(t);
  const at='2026-01-02T09:00:00.000Z';
  store.upsert({...input('颜色','later-source',6),validFrom:'2026-01-01T00:00:00.000Z'});
  const result=live.view!.lookup({...query,purpose:'history',at});
  assert.doesNotMatch(JSON.stringify(result),/m6|later-source/);
  assert.equal(live.view!.lookup(query).facts[0].value,'later-source');
});

test('T16 the restore guard survives the managed JSON backup and rejects corruption',t=>{
  const {dir,open}=setup(t);
  const folder=join(dir,'memory','revision-guards'),names=readdirSync(folder);
  assert.equal(names.length,1);
  assert.match(names[0],/^[0-9a-f]{64}\.json$/);
  const file=join(folder,names[0]);
  const value=JSON.parse(readFileSync(file,'utf8'));
  assert.deepEqual(Object.keys(value).sort(),['digest','version']);
  writeFileSync(file,JSON.stringify(value,null,2)+'\n');
  assert.ok(open().view);
  writeFileSync(file,JSON.stringify({...value,digest:'wrong'}));
  assert.throws(open,/profile mismatch/);
});
