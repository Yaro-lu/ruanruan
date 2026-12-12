import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createMemoryIndexQueue, memoryIndexChanges } from '../src/memory-index-queue.js';

const root = mkdtempSync(join(tmpdir(), 'idle-index-'));
process.env.WCB_DATA_DIR = root;
delete process.env.WCB_EMBEDDINGS_CONFIG;
const { createConversationStore } = await import('../src/conversation.js');
const { createIdentityStore } = await import('../src/identity.js');
const { createMemoryStore } = await import('../src/memory.js');
test.after(() => rmSync(root, {recursive: true, force: true}));

function fixture(t: TestContext, opts: Partial<Parameters<typeof createMemoryIndexQueue>[0]> = {}) {
  t.mock.timers.enable({apis:['setTimeout', 'Date'], now: 1700000000000});
  const runs: string[] = [], retry: number[] = [];
  const queue = createMemoryIndexQueue({
    busy: () => false, blocked: () => false,
    run: async id => { runs.push(id); return 'done'; },
    failed: delay => retry.push(delay), ...opts,
  });
  t.after(() => queue.stop());
  return { queue, runs, retry, async tick(ms:number) {
    t.mock.timers.tick(ms);
    await new Promise<void>(resolve => setImmediate(resolve));
  }};
}

test('startup catch-up is staggered, idle accounts sleep, a burst has a fixed deadline', async t => {
  const {queue,runs,tick} = fixture(t);
  queue.register('a'); queue.register('a'); queue.register('b');
  await tick(30_000); assert.deepEqual(runs,['a']);
  await tick(2_000); assert.deepEqual(runs,['a','b']);
  await tick(300_000); assert.equal(runs.length,2);
  queue.changed('unknown'); queue.changed('a');
  await tick(25_000); queue.changed('a');
  await tick(5_000); assert.deepEqual(runs,['a','b','a']);
  await tick(30*60_000); await tick(2_000);
  assert.deepEqual(runs,['a','b','a','b','a']);
  queue.stop(); await tick(3600_000); assert.equal(runs.length,5);
});

test('foreground work pauses all indexing and a blocked account does not block another', async t => {
  let busy = true;
  const {queue,runs,tick} = fixture(t,{busy:()=>busy,blocked:id=>id==='blocked'});
  queue.register('blocked');queue.register('free');
  await tick(31_000); assert.equal(runs.length,0);
  busy = false; await tick(2000); assert.deepEqual(runs,['free']);
});

test('interruption retains work, concurrent changes during a live request are not lost', async t => {
  let started = 0, finish!: () => void;
  const {queue,tick,retry} = fixture(t,{run:async (_, signal)=>{
    started++;
    await new Promise<void>((resolve,reject)=>{
      signal.addEventListener('abort',()=>reject(Error('yielded')), {once:true});
      finish = resolve;
    });
    return 'done';
  }});
  queue.register('a'); await tick(30_000); assert.ok(queue.running);
  queue.interrupt(); await tick(1); assert.ok(!queue.running); assert.deepEqual(retry,[]);
  await tick(30_000); assert.equal(started,2); queue.changed('a');
  await tick(31_000); assert.equal(started,2); finish(); await tick(1);
  await tick(2000); assert.equal(started,3); finish(); await tick(1);
});

test('provider backoff survives new changes, then a full batch schedules continuation', async t => {
  let count = 0;
  const {queue,tick,retry} = fixture(t,{run:async ()=>{
    count++; if(count<=2) throw Error('temporarily unavailable');
    return count===3?'more':'done';
  }});
  queue.register('a');await tick(30_000);await tick(30_000);
  assert.deepEqual(retry,[30_000,60_000]);queue.changed('a');
  await tick(30_000); assert.equal(count,2);
  await tick(30_000); await tick(30_000); assert.equal(count,4);
  await tick(300_000);assert.equal(count,4);
});

test('only new journal data, actual profile changes and memory writes signal the bridge', async t => {
  const {queue,runs,tick} = fixture(t);
  const journal=createConversationStore('a','p');
  queue.register('a'); await tick(30_000);
  const message={message_id:'one',text:'fixture'};
  const id=journal.record('in',message,1700000000000,undefined,'companion');
  await tick(30_000); assert.equal(runs.length,2);
  journal.record('in',message,1700000000000,undefined,'companion');
  journal.setProfile([id],'companion');
  await tick(31_000); assert.equal(runs.length,2);
  journal.setProfile([id],'work'); await tick(30_000); assert.equal(runs.length,3);
  journal.record('out',{message_id:'two',text:'fixture'},Date.now(),undefined,'companion');
  await tick(30_000);assert.equal(runs.length,4);
  const store=createMemoryStore('a');
  store.save(store.load()); await tick(30_000);assert.equal(runs.length,5);
  queue.stop(); assert.equal(memoryIndexChanges.listenerCount('changed'),0);
});

test('idle refresh leaves identity timestamps and the SQLite conversation cursor unchanged', t => {
  const person={accountId:'desk',actorId:'member',audience:'private'};
  const key={platform:'wechat' as const,channelAccountId:'desk',actorId:person.actorId};
  const identities=createIdentityStore(root);
  identities.observe(key);
  const journal=createConversationStore('idle','member');
  journal.record('in',{message_id:'a',item_list:[{text_item:{text:'hello'}}]},Date.now(),undefined,'companion');
  const open=()=>createMemoryStore('idle',undefined,person).semantic('member');
  const first=open(); first.refresh();
  const people=new DatabaseSync(join(root,'identities.sqlite3'));
  const db=new DatabaseSync(first.path,{readOnly:true});
  t.after(()=>{people.close();db.close();});
  people.exec('UPDATE identity_aliases SET last_seen=1');
  const version=(conn:DatabaseSync)=>conn.prepare('PRAGMA data_version').get()!.data_version;
  const before=[version(people),version(db)];
  for(let i=0;i<3;i++)assert.equal(open().refresh().read,0);
  assert.deepEqual([version(people),version(db)],before);
  assert.equal(people.prepare('SELECT last_seen FROM identity_aliases').get()!.last_seen,1);
  identities.observe(key);
  assert.notEqual(version(people),before[0]);
  journal.record('out',{client_id:'b',item_list:[{text_item:{text:'response'}}]},Date.now(),undefined,'companion');
  assert.equal(open().refresh().read,1);
  assert.notEqual(version(db),before[1]);
});

test('restart recovers a missed journal event, drains batches and never encodes an unchanged document twice', async t => {
  const id='restart', peer='chat', journal=createConversationStore(id,peer);
  const cfg={baseUrl:'http://127.0.0.1',model:'fixture',dimensions:3,apiKey:'fixture',queryTimeoutMs:300,indexBatchSize:1};
  const index=()=>createMemoryStore(id).semantic(peer);
  const encodes:string[]=[];
  t.mock.method(globalThis,'fetch',async (_url:unknown,req:RequestInit)=>{
    const {input}=JSON.parse(String(req.body));
    encodes.push(...input);
    return new Response(JSON.stringify({data:input.map((_:string,index:number)=>({index,embedding:[1,0,0]}))}));
  });
  for(let i=0;i<2;i++)journal.record('in',{message_id:String(i),item_list:[{text_item:{text:'消息'+i}}]},
    1700000000000+i*3600000,undefined,'companion');
  const {queue,tick,retry}=fixture(t,{run:async (_id,signal)=>{
    const result=await index().index(cfg,signal);
    return result.indexed===1?'more':'done';
  }});
  queue.register(id);
  await tick(30_000);await tick(30_000);await tick(30_000);
  assert.deepEqual(retry,[]);
  assert.equal(encodes.length,2);assert.equal(index().stats(cfg).indexed,2);
  await tick(30*60_000);
  assert.equal(encodes.length,2);
  journal.record('out',{client_id:'fresh',item_list:[{text_item:{text:'新的回答'}}]},Date.now(),undefined,'companion');
  await tick(30_000);
  assert.equal(encodes.length,3);assert.match(encodes[2],/新的回答/);
  assert.deepEqual(retry,[]);
});
