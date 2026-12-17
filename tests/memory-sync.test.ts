import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createMemoryStore} from '../src/memory.js';
import {createMemoryFactStore} from '../src/memory-fact-store.js';
import {createMemoryEventStore} from '../src/memory-events.js';
import {createRevisionQueue,drainChanges} from '../src/memory-sync.js';
import {reconcileChanges} from '../src/memory-index-queue.js';

const scope={kind:'private' as const,id:'a'},actor='person';
const settings={attributes:[{key:'color',names:['hair'],single:true}]};
const policy={scope,actor,...settings};
const signal=new AbortController().signal;
const ok=async()=> 'done' as const;
const unexpected=()=>assert.fail('unexpected alert');
function setup(t:any) {
  const dir=mkdtempSync(join(tmpdir(),'rr-queue-')),facts=createMemoryFactStore(dir,policy),events=createMemoryEventStore(dir,policy);
  facts.migrateRevisions();events.migrateRevisions();
  let now=Date.now();
  const reopen=()=>createRevisionQueue(facts.path,'facts',scope,()=>now);
  const q=reopen(),eq=createRevisionQueue(events.path,'events',scope,()=>now);
  const db=new DatabaseSync(facts.path);
  t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
  const write=(day:number)=>facts.upsert({scope,subjectId:actor,attribute:'hair',value:String(day),
    source:{messageId:'m'+day,speakerId:actor,at:new Date(Date.UTC(2026,0,day)).toISOString(),quote:'v'+day}});
  return {dir,facts,events,write,q,eq,db,reopen,tick:(ms:number)=>{now=Math.max(Date.now(),now)+ms;}};
}
test('T16 no notification, claim lost at exit, token expiry, stale receipt and version recovery',async t=>{
  const {db,reopen,write,tick}=setup(t);
  write(1);
  const claim=reopen().claim('index')!;
  assert.equal(reopen().claim('index'),undefined);
  tick(91_000);
  const renewed=reopen().claim('index')!;
  assert.notEqual(claim.lease,renewed.lease);
  assert.equal(reopen().finish(claim,'done'),'stale');
  write(2);
  assert.equal(reopen().current(renewed),false);
  assert.equal(reopen().finish(renewed,'done'),'stale');
  assert.equal((await reconcileChanges([reopen()],signal,ok,unexpected)).advanced,4);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM rr_watermarks WHERE version=2').get()?.n,4);
  assert.equal(db.prepare('SELECT count(*) n FROM rr_outbox WHERE done IS NULL').get()?.n,0);
  assert.equal((await reconcileChanges([reopen()],signal,ok,unexpected)).advanced,0);
});
test('T13/T14 revocation wins across consumers while an older index job is in flight',async t=>{
  const {db,q,write,facts}=setup(t);
  write(1);
  const order:string[]=[];
  await drainChanges([q],signal,async (job,current)=>{
    order.push([job.version,job.consumer].join('/'));
    if(job.consumer==='index' && job.version===1){
      facts.forget({scope,subjectIds:[actor],attributes:['hair']});
      assert.equal(current(),false);
    }
    return 'done';
  },unexpected);
  assert.deepEqual(order.slice(4),['2/context','2/asset','2/summary','2/index']);
  assert.equal(db.prepare('SELECT applied FROM rr_barriers').get()?.applied,2);
  assert.equal(q.status().pending,0);
  assert.equal(facts.search({scope}).length,0);
});
test('T16/T17 one consumer offline, independent watermarks, bounded retries and explicit recovery',async t=>{
  const {q,db,tick,write,eq,events}=setup(t);
  write(1);
  events.apply(scope,{participants:[actor],title:'a',detail:'b',action:'create',reinforce:false,
    source:{messageId:'m',at:'2026-01-01T00:00:00Z',quote:'event',speakerId:actor}});
  let alerts=0,attempts=0;
  for(let i=0;i<5;i++){
    await drainChanges([q,eq],signal,async job=>{
      if(job.domain==='facts'&&job.consumer==='index'){attempts++;throw Error('offline');}
      return 'done';
    },()=>alerts++);
    assert.equal(q.status().pending,1);
    assert.equal(eq.status().pending,0);
    assert.equal(q.peek('index'),undefined);
    tick(31_000*2**i);
  }
  assert.equal(attempts,5);assert.equal(alerts,1);
  assert.equal(q.status().blocked,1);assert.ok(q.status().oldestMs>900_000);
  assert.equal(db.prepare('SELECT count(*) n FROM rr_watermarks').get()?.n,3);
  assert.equal(q.retry(Number(db.prepare('SELECT seq FROM rr_outbox WHERE blocked=1').get()?.seq)),true);
  assert.equal((await drainChanges([q],signal,ok,unexpected)).pending,0);
});
test('T17 cancellation, DB contention and 30-minute no-change reconciliation preserve progress',async t=>{
  const {q,db,write,tick}=setup(t);
  write(1);
  db.exec('BEGIN IMMEDIATE');
  try {assert.throws(()=>q.claim('index'),/locked/);}finally{db.exec('ROLLBACK');}
  const controller=new AbortController();
  await drainChanges([q],controller.signal,async()=>{controller.abort();return 'done';},unexpected);
  assert.equal(q.status().pending,4);
  assert.equal(db.prepare('SELECT SUM(attempts) n FROM rr_outbox').get()?.n,0);
  tick(30*60_000);
  await reconcileChanges([q],signal,ok,unexpected);
  const before=db.prepare('PRAGMA data_version').get();
  tick(30*60_000);
  assert.equal((await reconcileChanges([q],signal,ok,unexpected)).more,false);
  assert.deepEqual(db.prepare('PRAGMA data_version').get(),before);
});
test('T16 manifest opt-in drives actual semantic refresh and deletes erased documents',async t=>{
  const {dir}=setup(t),path=join(dir,'rules.json');
  const before=process.env.WCB_MEMORY_REVISIONS_FILE;
  t.after(()=>{if(before===undefined)delete process.env.WCB_MEMORY_REVISIONS_FILE;else process.env.WCB_MEMORY_REVISIONS_FILE=before;});
  writeFileSync(path,JSON.stringify({version:1,rules:[{account:'a',directory:dir,...settings}]}));
  process.env.WCB_MEMORY_REVISIONS_FILE=path;
  const memory=createMemoryStore('a',dir);
  assert.equal(createMemoryStore('b',dir).factContext.policy,undefined);
  const index=memory.semantic('local',0,dir);
  const who=memory.factContext.ownSubject;
  memory.factContext.store.upsert({scope,subjectId:who,attribute:'hair',value:'violet',
    source:{messageId:'i',speakerId:who,at:new Date().toISOString(),quote:'violet'}});
  assert.equal((await index.reconcile!(signal,undefined,unexpected)).advanced,4);
  const count=()=>{
    const d=new DatabaseSync(index.path,{readOnly:true});
    try{return d.prepare("SELECT count(*) n FROM documents WHERE id LIKE 'fact:%'").get()?.n;}
    finally{d.close();}
  };
  assert.equal(count(),1);
  memory.factContext.store.forget({scope,subjectIds:[who],attributes:['hair']});
  assert.equal((await index.reconcile!(signal,undefined,unexpected)).advanced,4);
  assert.equal(count(),0);
});
