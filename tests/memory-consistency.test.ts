import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {CharacterTurnFacts} from '../src/turn-context.js';
import type {MemoryEvent} from '../src/memory-events.js';

const root=mkdtempSync(join(tmpdir(),'rr-coherent-'));
process.env.WCB_DATA_DIR=root;
test.after(()=>rmSync(root,{recursive:true,force:true}));
const {createMemoryStore}=await import('../src/memory.js');
const {createConversationStore}=await import('../src/conversation.js');
const {currentMemory,withMemoryCheck,checkPendingMemory}=await import('../src/memory-delivery.js');
const {memorySnapshot}=await import('../src/memory-consistency.js');
const {reviewTimeView}=await import('../src/review-evidence.js');
const {createWechatTools}=await import('../src/wechat-tools.js');
const {selectMemoryWindow}=await import('../src/memory-window.js');
const {desktopScopeId}=await import('../src/conversation-scope.js');
const base='test', peer='friend';
mkdirSync(join(root,'providers'));
writeFileSync(join(root,'providers','turn-evidence.json'),JSON.stringify({
  version:1,allWechat:{accountId:base,mode:'enforce',memoryRead:true,memoryWrite:true}}));
let n=0;
function fixture(){
  const account=desktopScopeId(base,'private',String(++n),String(n));
  const m=createMemoryStore(account),j=createConversationStore(account,peer);
  const {scope,ownSubject:actor,store}=m.factContext;
  let i=0;
  const start=Date.now()-120000;
  function send(text:string) {
    const at=start+(++i)*1000;
    const id=j.record('in',{message_id:String(i),item_list:[{type:1,text_item:{text}}]},at,undefined,'companion');
    return {messageId:id,quote:text,at:new Date(at).toISOString(),speakerId:actor};
  }
  const turn=(data={})=>({notes:[],recent:[],state:{},now:new Date().toISOString(),timezone:'Asia/Shanghai',...data} as CharacterTurnFacts);
  const fact=(value:string,attribute='常住地',extra={})=>store.upsert({
    scope,subjectId:actor,attribute,value,source:send('我'+attribute+'是'+value),...extra}).fact!;
  const plan=(title:string)=>m.events.apply(scope,{action:'create',state:'planned',title,detail:title,
    participants:[actor],source:send(title),reinforce:true});
  const cancel=(e:MemoryEvent)=>m.events.apply(scope,{action:'cancel',eventId:e.id,expectedRevision:e.revision,
    participants:[actor],detail:'取消了',source:send('取消了'),reinforce:true});
  const stamp=(at:number)=>memorySnapshot({account,directory:root,scope,peer,notesDir:m.dir},at);
  return {m,j,actor,scope,account,send,turn,fact,plan,cancel,stamp};
}

test('normal scope binding survives serialization, new messages and unrelated additions, stops on correction',()=>{
  const f=fixture(),a=f.fact('杭州');
  const binding=JSON.parse(JSON.stringify(f.m.deliveryEvidence(f.turn({facts:[a]}),false,peer)));
  assert.ok(currentMemory(binding));
  assert.doesNotMatch(JSON.stringify(binding),/杭州|常住地/);
  f.send('新增对话'); f.fact('梨','喜欢吃');
  assert.ok(currentMemory(binding));
  f.fact('宁波','常住地',{supersedes:a.id,changeKind:'correction',expectedRevision:a.revision});
  assert.equal(currentMemory(binding),false);
  assert.ok(currentMemory(f.m.deliveryEvidence(f.turn(),true,peer)!));
});

test('changes in another scope cannot invalidate this audience, older source withdrawal can',()=>{
  const f=fixture(),a=f.fact('南宁');
  const binding=f.m.deliveryEvidence(f.turn(),true,peer)!;
  fixture().fact('福州');
  assert.equal(currentMemory(binding),true);
  f.j.setProfile([a.source.messageId],'work');
  assert.equal(currentMemory(binding),false);
});

test('same chunk keeps unrelated lines during reclassification and invalidates its cached lease',async()=>{
  const f=fixture();
  const old=f.send('小熊猫要吃竹子');
  const other=f.send('小熊猫去爬树');
  const index=f.m.semantic(peer);index.refresh();
  const recall=async()=> (await index.search('小熊猫',{force:true})).hits.find(h=>h.id.startsWith('chat:'))!;
  const first=await recall();
  assert.deepEqual(first.sourceIds,[old.messageId,other.messageId]);
  const prev=selectMemoryWindow({recalled:[first]},undefined,'session',1,1);
  f.j.setProfile([old.messageId],'work');
  const second=await recall();
  assert.equal(second.id,first.id);
  assert.deepEqual(second.sourceIds,[other.messageId]);
  assert.match(second.text,/爬树/);assert.doesNotMatch(second.text,/竹子/);
  const renewed=selectMemoryWindow({recalled:[second]},{threadId:'session',epoch:1,entries:prev.entries},'session',1,2);
  assert.equal(renewed.selected.recalled?.length,1);
});

test('late fact correction and plan progress invalidate stale vectors without rebuilding',async()=>{
  const f=fixture(),a=f.fact('海棠镇'),p=f.plan('海棠镇看花');
  const index=f.m.semantic(peer);index.refresh();
  const recall=async()=> (await index.search('海棠镇',{force:true})).hits;
  assert.ok((await recall()).some(r=>r.id==='event:'+p.id));
  f.cancel(p);
  f.fact('南湖','常住地',{supersedes:a.id,changeKind:'correction'});
  const hits=await recall();
  assert.ok(!hits.some(r=>r.id==='event:'+p.id || r.id==='fact:'+a.id));
  assert.ok(f.m.events.history(p.id,f.scope).length>0);
});

test('a summary depends on every event revision at retrieval and authorization',async()=>{
  const f=fixture(),a=f.plan('南湖露营'),b=f.plan('买帐篷');
  f.m.events.saveSummaries(f.scope,{signature:'s',events:[a,b]},[{eventIds:[a.id,b.id],text:'野餐踏青'}]);
  const index=f.m.semantic(peer);index.refresh();
  const recall=async()=> (await index.search('野餐踏青',{force:true})).hits;
  const summary=(await recall()).find(r=>r.id.startsWith('summary:'))!;
  assert.ok(summary);
  const binding=f.m.deliveryEvidence(f.turn({recalled:[summary]}),false,peer)!;
  assert.ok(currentMemory(binding));
  f.cancel(b);
  assert.equal(currentMemory(binding),false);
  assert.ok(!(await recall()).some(h=>h.id===summary.id));
  assert.ok(f.m.events.get(a.id,f.scope));
});

test('local midnight changes validity without a background write',()=>{
  const f=fixture();
  const at=Date.parse('2026-12-18T15:59:59Z');
  const quote='今天去看海';
  const e=f.m.events.apply(f.scope,{action:'create',title:quote,state:'planned',detail:quote,participants:[f.actor],
    source:{...f.send(quote),at:new Date(at).toISOString()},reinforce:true});
  assert.equal(f.stamp(at).version,f.stamp(at+999).version);
  assert.notEqual(f.stamp(at).fence,f.stamp(at+1000).fence);
  assert.equal(f.m.events.get(e.id,f.scope)?.state,'planned');
});

test('ordinary desktop authorization rechecks after an async queue wait, then restores caller scope',async()=>{
  const f=fixture(),p=f.plan('买橘子');
  const binding=f.m.deliveryEvidence(f.turn({events:[p]}),false,peer);
  await withMemoryCheck(binding,async()=>{
    checkPendingMemory();
    await Promise.resolve();
    f.cancel(p);
    assert.throws(checkPendingMemory,/Memory changed/);
  });
  assert.doesNotThrow(checkPendingMemory);
});

test('explicit history and report-only claims cannot be cited as current by review',()=>{
  const f=fixture(),a=f.fact('苏州');
  const tool=(purpose:string,record:unknown)=>({scope:{},result:{purpose,facts:[record]}});
  const view=reviewTimeView({recalledMemory:[tool('history',a),tool('current',{...a,assertion:'reported'}),
    tool('current',a)]},'enforce','2030-01-01 08:00',f.scope,undefined,true);
  assert.equal(view.evidence.length,1);
  assert.equal(view.evidence[0].value,'苏州');
});

test('explicit memory tool replaces prior review material after a correction',async()=>{
  const f=fixture(),a=f.fact('龙泉驿');
  const tools=createWechatTools(f.account,peer);
  await tools.call('memory_recall',{query:'龙泉驿'});
  assert.match(JSON.stringify(tools.recalledMemory),/龙泉驿/);
  f.fact('湖州','常住地',{supersedes:a.id,changeKind:'correction'});
  await tools.call('memory_recall',{query:'湖州'});
  assert.doesNotMatch(JSON.stringify(tools.recalledMemory),/龙泉驿/);
  assert.match(JSON.stringify(tools.recalledMemory),/湖州/);
});

test('reclassified source cannot come back through either structured recall or an explicit tool',async()=>{
  const f=fixture(), a=f.fact('灵隐镇');
  const select=()=>f.m.prepareTurn('灵隐镇',true,false,peer).data!.facts;
  assert.ok(select().some(row=>row.id===a.id));
  f.j.setProfile([a.source.messageId],'work');
  assert.ok(!select().some(row=>row.id===a.id));
  const tool=createWechatTools(f.account,peer);
  const current:any=await tool.call('memory_recall',{query:'灵隐镇'});
  assert.equal(current.facts.length,0);
  assert.equal(f.m.factContext.store.get(a.id,{scope:f.scope})?.value,'灵隐镇');
});

test('read-only legacy journal invalidates stale drafts without creating revision tables',async()=>{
  const {conversationPath}=await import('../src/conversation.js');
  const {DatabaseSync}=await import('node:sqlite');
  const {journalFilter}=await import('../src/memory-consistency.js');
  const dir=join(root,'legacy');
  mkdirSync(join(dir,'conversations'),{recursive:true});
  const account='legacy',s={directory:dir,account,peer,scope:{kind:'private' as const,id:account},notesDir:dir};
  const db=new DatabaseSync(conversationPath(account,peer,dir));
  try{
    db.exec("CREATE TABLE messages(seq,id,at,direction,text,payload);INSERT INTO messages VALUES(1,'in:1',1,'in','a','{}')");
    const version=()=>memorySnapshot(s).version;
    const a=version();
    const row={source:{messageId:'in:1'}};
    assert(!journalFilter(s,[row])(row));
    db.exec("UPDATE messages SET text='b'");
    const b=version();
    assert.notEqual(a,b);
    db.exec("CREATE TABLE contexts(message_id,profile); INSERT INTO contexts VALUES('in:1','companion')");
    assert.notEqual(b,version());assert(journalFilter(s,[row])(row));
    assert(!db.prepare("SELECT 1 FROM sqlite_master WHERE name='source_meta'").get());
    db.exec('CREATE TABLE source_meta(key,value)');
    assert.throws(version,/Invalid journal revision/);
  }finally{db.close();}
});
