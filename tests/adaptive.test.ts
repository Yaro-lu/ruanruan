import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createRoomStore,ROOM_ACTIVE_MS,ROOM_STANDBY_MS,type RoomEvent} from '../src/desktop/room-context.js';
import {parseCharacterReply,CHARACTER_STATE_MARKER} from '../src/character-turn.js';
import {sleepStatus,roomAvailability} from '../src/sleep-policy.js';

const now=Date.parse('2026-12-13T11:00:00+08:00');
const free={occupied:false}, busy={occupied:true};
function fixture(t:TestContext) {
  const dir=mkdtempSync(join(tmpdir(),'adaptive-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const store=createRoomStore(dir);
  function add(n:number,changes:Partial<RoomEvent>={}) {
    const e:RoomEvent={id:'e'+n,roomId:'g@chatroom',roomName:'群',actorId:'a',actorName:'甲',
      self:false,at:now+n,text:'消息',kind:'text',...changes};
    store.record(e);
    return e;
  }
  return {add,store,reopen:()=>createRoomStore(dir)};
}

test('pilot coalesces a busy room, survives restart, and rate limits the next batch',t=>{
  const {store,add,reopen}=fixture(t);
  let last=add(0);
  store.consider(last,false,now,false,true,free);
  for(let i=1;i<60;i++){
    last=add(i*1000,{actorId:String(i)});
    store.consider(last,false,last.at,false,true,free);
  }
  const next=reopen();
  assert.deepEqual(next.due(now+59999),[]);
  assert.deepEqual(next.due(now+60000),[{roomId:last.roomId,eventId:last.id}]);
  assert.equal(next.consider(last,false,now+60000,true,true,free),'ambient');
  assert.equal(next.consider(last,false,now+60001,true,true,free),undefined);
  next.consider(add(61000),false,now+61000,false,true,free);
  assert.deepEqual(next.due(now+179999),[]);
  assert.equal(next.due(now+180000).length,1);
});
test('native direct preempts public chatter and a verified reply keeps the room active',t=>{
  const {store,add}=fixture(t);
  const e=add(0);
  store.consider(e,false,now,false,true,busy);
  const direct=add(500,{mentions:['self']});
  assert.equal(store.consider(direct,true,direct.at,false,true,busy),'direct');
  assert.deepEqual(store.due(now+100000),[]);
  add(1000,{self:true,actorId:'self',baseline:false});
  const b=add(2000,{actorId:'b'});
  store.consider(b,false,b.at,false,true,busy);
  assert.equal(store.due(b.at+14999).length,0);
  assert.equal(store.consider(b,false,b.at+15000,true,true,busy),'ambient');
  const more=add(ROOM_ACTIVE_MS+2000,{actorId:'b'});
  store.consider(more,false,more.at,false,true,free);
  assert.equal(store.due(more.at+29999).length,0);
  assert.equal(store.due(more.at+30000)[0]?.eventId,more.id);
});
test('addressed elsewhere, baselines and stale public checks stay silent. Delayed native quotes pass',t=>{
  const {store,add}=fixture(t);
  const e=add(0);
  store.consider(e,false,now,false,true,free);
  for(const other of [add(1,{mentions:['other']}),add(2,{replyTo:{actorId:'other'}}),add(3,{baseline:true})])
    assert.equal(store.consider(other,false,other.at,false,true,free),undefined);
  assert.equal(store.due(now+60000)[0]?.eventId,e.id);
  assert.equal(store.consider(e,false,now+ROOM_ACTIVE_MS,true,true,free),undefined);
  assert.equal(store.due(now+ROOM_STANDBY_MS).length,0);
  assert.equal(store.consider(add(4,{replyTo:{actorId:'self'}}),true,now+ROOM_ACTIVE_MS,false,true,free),'direct');
});
test('coarse busy state changes only passive checks, sleep clears pending work',t=>{
  const {store,add}=fixture(t);
  const activity={text:'',source:'simulated_routine',until:now+600000,energyMode:'work'};
  assert.ok(!('occupied' in sleepStatus(now,{activity})));
  assert.ok(roomAvailability(now,{activity}).occupied);
  assert.ok(!roomAvailability(activity.until,{activity}).occupied);
  assert.ok(roomAvailability(now,{activity:{...activity,energyMode:'leisure'},resources:{energy:-12}}).occupied);
  store.consider(add(0),false,now,false,true,busy);
  assert.deepEqual(store.due(now+89999),[]);
  assert.equal(store.due(now+90000).length,1);
  store.suspend();
  assert.deepEqual(store.due(now+ROOM_STANDBY_MS),[]);
});
test('switching out of the pilot cannot inherit the early wakeup',t=>{
  const {store,add}=fixture(t);
  const e=add(0);
  store.consider(e,false,now,false,true,free);
  assert.equal(store.consider(e,false,now+60000,true,true),undefined);
  assert.equal(store.due(now+61000).length,0);
  assert.equal(store.consider(e,false,now+60000+ROOM_STANDBY_MS,true,true),'ambient');
});
test('recover only a complete neutral quiet object with a single known footer',()=>{
  const social={mode:'quiet',intent:'chat',effect:'none',userQuote:'群里刚说的',minutes:20};
  const wrap=(body:unknown)=>CHARACTER_STATE_MARKER+'\n'+JSON.stringify(body)+'\n<<<RUANRUAN_END>>>';
  const good=wrap({social});
  for(const raw of [good,good.replace('RUANRUAN_END','RUANRUAN_STATE')]){
    assert.equal(parseCharacterReply(raw,true).update,undefined);
    assert.deepEqual(parseCharacterReply(raw,true,true).update,{social});
  }
  for(const raw of [good+'\nmore',good+'\n<<<RUANRUAN_END>>>','有正文'+good,wrap({social,state:[]}),
    wrap({social,answers:[{}]}),wrap({social:{...social,mode:'pause'}}),wrap({social:{...social,effect:'bonding'}}),
    wrap({social:{...social,extra:'foo'}})])assert.equal(parseCharacterReply(raw,true,true).update,undefined);
});
