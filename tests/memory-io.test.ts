import test from 'node:test';
import assert from 'node:assert/strict';
import { createIndexPressure } from '../src/memory-io.js';
import { createMemoryIndexQueue } from '../src/memory-index-queue.js';

const sample=(at:number,active=0)=>({device:'disk',at,active,busyMs:at*0.8,weightedMs:at*2});

test('rotating disk pressure holds only ordinary batches, with bounded retry and no new timer',async t=>{
  t.mock.timers.enable({apis:['setTimeout','Date'],now:1700000000000});
  let probes=0, checks=0, runs=0;
  const held=createIndexPressure('/fixture',()=>{probes++;return sample(Date.now());});
  const queue=createMemoryIndexQueue({busy:()=>false,blocked:()=>false,failed:()=>assert.fail(),
    run:async id=>{
      checks++;
      if(held(id))return 'more';
      runs++;return 'done';
    }});
  t.after(()=>queue.stop());
  const tick=async(ms:number)=>{t.mock.timers.tick(ms);await new Promise<void>(resolve=>setImmediate(resolve));};
  await tick(1000);assert.equal(probes,1);
  queue.register('a');
  for(let i=0;i<4;i++){await tick(30000);assert.equal(runs,0);queue.changed('a');}
  await tick(30000);
  assert.deepEqual([checks,runs,probes],[5,1,6]);
  await tick(60000);
  assert.equal(probes,6);
});

test('pressure releases on idle, reset, device change and missing counters',()=>{
  let state:ReturnType<typeof sample>|undefined=sample(0);
  const held=createIndexPressure('/fixture',()=>state);
  state=sample(30000);assert.ok(held('a'));
  state={...sample(60000),weightedMs:61000};assert.ok(!held('a'));
  state=sample(90000);assert.ok(held('b'));
  state={...sample(120000),device:'new'};assert.ok(!held('b'));
  state=sample(150000);assert.ok(!held('b'));
  state={...sample(180000),busyMs:0};assert.ok(!held('a'));
  state=sample(600000,2);assert.ok(held('b'));
  state=undefined;assert.ok(!held('b'));
  assert.ok(!createIndexPressure('/fixture',()=>{throw Error('sysfs unavailable');})('b'));
});

test('disk deferrals are bounded separately per account and ignore a stale interval',()=>{
  let state=sample(0);
  const held=createIndexPressure('/fixture',()=>state);
  state=sample(120000);assert.ok(!held('a'));
  state=sample(150000);assert.ok(held('a'));
  state=sample(180000);assert.ok(held('b'));
  state=sample(210000);assert.ok(held('a'));
  state=sample(240000);assert.ok(held('b'));
  state=sample(270000);assert.ok(!held('a'));
  state=sample(270100,2);assert.ok(held('b'));
});
