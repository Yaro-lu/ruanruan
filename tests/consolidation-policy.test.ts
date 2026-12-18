import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ConversationMessage } from '../src/conversation.js';
import type { ConsolidationBatch } from '../src/consolidation.js';
import type { MemoryEvent } from '../src/memory-events.js';
import type { StoredMemoryFact } from '../src/memory-fact-store.js';
import { scheduleBatch, relevantContext, MAX_WAIT_MS } from '../src/consolidation-policy.js';

const root = mkdtempSync(join(tmpdir(), 'memory-batch-'));
process.env.WCB_DATA_DIR = root;
test.after(() => rmSync(root, {recursive:true, force:true}));
const {createConversationStore} = await import('../src/conversation.js');
const {createMemoryStore} = await import('../src/memory.js');
const {pendingConsolidation, consolidationOptions, commitConsolidation, CONSOLIDATION_INTERVAL_MS} = await import('../src/consolidation.js');
const owner = 'desktop-policy';
mkdirSync(join(root, 'providers'));
writeFileSync(join(root, 'providers/turn-evidence.json'), JSON.stringify({
  version:1, allWechat:{accountId:owner, mode:'enforce', memoryRead:true, memoryWrite:true}
}));
const at = Date.parse('2026-01-03T10:10:00+08:00');
const row = (text: string, seq = 1): ConversationMessage => ({
  seq, text, at:at+seq-1, id:'in:'+seq, direction:'in', profile:'companion', payload:{}
});
const batch = (...messages: ConversationMessage[]): ConsolidationBatch => ({messages, after:0, through:messages.length});
const msg = (id:string,text:string) => ({message_id:id,item_list:[{type:1,text_item:{text}}]});
const empty = {replyText:'{"upsert":[],"state":[],"events":[]}', commands:[], fileChanges:[]};

test('12 rows, oldest timestamp and volume independently trigger without dropping a row', () => {
  const rows = Array.from({length:12},(_,i)=>row('普通闲聊',i+1));
  const short = batch(...rows.slice(0,11).reverse());
  assert.equal(scheduleBatch(short,at+100)?.wait,MAX_WAIT_MS-100);
  assert.equal(scheduleBatch(short,at+MAX_WAIT_MS-1)?.wait,1);
  assert.equal(scheduleBatch(short,at+MAX_WAIT_MS)?.reason,'deadline');
  assert.equal(scheduleBatch(batch(...rows),at+100)?.reason,'size');
  assert.equal(scheduleBatch(batch(row('很长'.repeat(3000))),at+1)?.reason,'volume');
  assert.equal(scheduleBatch(batch(row('普通')),at-1)?.reason,'deadline');
  assert.equal(short.messages.length,11);
});

test('corrections, restrictions, changes and delivered commitments expedite the whole page', () => {
  for(const text of ['刚才我说错了','价格改成35','我对虾过敏','周五取消','明天的事改周六','我搬家了','我明天发给你']) {
    const b = batch(row('哈哈'),row(text,2));
    assert.equal(scheduleBatch(b,at+10)?.reason,'priority',text);
    assert.equal(b.messages.length,2);
  }
  assert.equal(scheduleBatch(batch({...row('我给你发照片'),direction:'out'}),at+10)?.reason,'priority');
});

test('retry, summary and explicit historical work bypass scheduling', () => {
  const b = batch(row('普通'));
  assert.equal(scheduleBatch({...b,retry:[]},at),undefined);
  assert.equal(scheduleBatch({...b,backfill:{target:1,requestedAfter:0}},at),undefined);
  assert.equal(scheduleBatch({...b,summary:{signature:'s',events:[]}},at),undefined);
});

test('waiting leaves the live cursor alone, reopens the same journal and respects the cooldown', () => {
  const id = 'restart', peer = 'dm';
  const j=createConversationStore(id,peer);
  j.record('in',msg('1','哈喽'),at,undefined,'companion');
  const initial = pendingConsolidation(id,peer,0,at+45000)!;
  assert.equal(scheduleBatch(initial,at+45000)?.wait,MAX_WAIT_MS-45000);
  assert.equal(createMemoryStore(id).continuity.meta().through,0);
  assert.equal(createMemoryStore(id).continuity.meta().attempted,undefined);
  createConversationStore(id,peer).record('in',msg('2','刚才说错了'),at+50000,undefined,'companion');
  const next=pendingConsolidation(id,peer,0,at+95000)!;
  assert.equal(scheduleBatch(next,at+95000)?.reason,'priority');
  assert.deepEqual(next.messages.map(m=>m.seq),[1,2]);
  createMemoryStore(id).continuity.attempted(at+95000);
  assert.equal(pendingConsolidation(id,peer,0,at+95001),undefined);
  const retried=pendingConsolidation(id,peer,0,at+95000+CONSOLIDATION_INTERVAL_MS)!;
  assert.deepEqual(retried.messages,next.messages);
  commitConsolidation(id,retried,empty);
  assert.equal(createMemoryStore(id).continuity.meta().through,2);
});

test('relevance keeps plans, stable restrictions, quotes and ambiguous amendments', () => {
  const f = {attribute:'水果',value:'西瓜',sources:[],topics:[]} as unknown as StoredMemoryFact;
  const e = {title:'生日',detail:'火锅',state:'completed',sources:[{messageId:'old'}]} as MemoryEvent;
  const c = relevantContext([row('天气晴朗')],false);
  assert.equal(c.event(e),false);
  assert.equal(c.fact(f),false);
  assert.equal(c.event({...e,state:'planned'}),true);
  assert.equal(c.event({...e,state:'ongoing'}),true);
  assert.equal(c.fact({...f,stable:true}),true);
  assert.equal(relevantContext([row('火锅')],false).event(e),true);
  assert.equal(relevantContext([row('我想吃西瓜')],false).fact(f),true);
  assert.equal(relevantContext([row('明天的事改周六')],true).event(e),true);
  assert.equal(relevantContext([row('上次那件事')],false).event(e),true);
  assert.equal(relevantContext([{...row('嗯'),payload:{replyTo:{sourceId:'old'}}}],false).event(e),true);
});

test('fixed prefix, shorter group payload, local dates, source IDs and evidence checks survive batching', () => {
  const peer='group@chatroom', person={accountId:owner,actorId:'a',audience:peer};
  const journal = createConversationStore(owner,peer);
  const ids = Array.from({length:12},(_,i)=>journal.record('in',{...msg(String(i),i===0?'我对虾过敏':'普通聊天'+i),
    chatContext:{kind:'group',actorName:'同名',actorId:i%2?'b':'a',conversationId:peer,conversationName:'同名测试群'}},
    at+i,undefined,'companion'));
  const b = pendingConsolidation(owner,peer,0,at+50000,{person})!;
  const full = consolidationOptions(b,owner,{cwd:root});
  b.trigger='priority';
  const compact = consolidationOptions(b,owner,{cwd:root});
  assert.equal(compact.model,'gpt-6-luna');
  assert.equal(compact.reasoningEffort,'low');
  assert.equal(compact.serviceTier,'default');
  assert.ok(Buffer.byteLength(compact.prompt)<Buffer.byteLength(full.prompt));
  const data=JSON.parse(compact.prompt.split('\n').at(-1)!);
  assert.equal(Object.keys(data).at(-1),'now');
  assert.equal(data.messages[0].at,'2026-01-03 10:10');
  assert.deepEqual(data.messages.map((m:any)=>m.id),ids);
  assert.equal(data.messages[0].speaker.actorId,'a');
  assert.equal(data.messages[1].speaker.actorId,'b');
  const another=consolidationOptions({...b,messages:[b.messages[1]],trigger:'deadline'},owner,{cwd:root});
  assert.equal(another.prompt.split('\n').slice(0,-1).join('\n'),compact.prompt.split('\n').slice(0,-1).join('\n'));
  const outcome=commitConsolidation(owner,b,{...empty,replyText:JSON.stringify({upsert:[
    {kind:'fact',messageId:ids[0],attribution:'self',evidence:'我对虾过敏',fact:{subject:'user',attribute:'过敏:虾',value:'虾过敏',stable:true}},
    {kind:'fact',messageId:ids[1],attribution:'self',evidence:'我对虾过敏',fact:{subject:'user',attribute:'过敏:虾',value:'虾过敏'}}
  ],state:[]})});
  assert.equal(outcome.saved,1);
  assert.equal(outcome.rejected.length,1);
});

test('merged private batches keep revision evidence for an early correction and a later plan change', () => {
  const id='dm-correction', peer='new', journal=createConversationStore(id, peer);
  const origin=journal.record('in',msg('1','我常住南京'),at,undefined,'companion');
  const plan=journal.record('in',msg('2','周六准备去动物园'),at+1,undefined,'companion');
  const first=pendingConsolidation(id,peer,0,at+50000)!;
  first.trigger='deadline';
  consolidationOptions(first,id,{cwd:root});
  const saved=commitConsolidation(id,first,{...empty,replyText:JSON.stringify({
    upsert:[{kind:'fact',messageId:origin,evidence:'我常住南京',fact:{subject:'user',attribute:'常住地',value:'南京'}}],
    state:[],events:[{messageId:plan,evidence:'周六准备去动物园',action:'create',title:'动物园',detail:'周六准备去动物园',state:'planned'}]
  })});
  assert.equal(saved.saved,2);
  journal.record('in',msg('3','上次说错了，我常住杭州，不是南京'),at+5,undefined,'companion');
  for(let i=4;i<15;i++) journal.record('in',msg(String(i),'嗯好呀'),at+i,undefined,'companion');
  journal.record('in',msg('15','那事改周日'),at+15,undefined,'companion');
  const page=pendingConsolidation(id,peer,0,at+100000)!;
  page.trigger=scheduleBatch(page,at+100000)?.reason;
  const prompt=consolidationOptions(page,id,{cwd:root}).prompt;
  const parsed=JSON.parse(prompt.split('\n').at(-1)!);
  assert.equal(parsed.messages.length,13);
  assert.equal(parsed.existing.length,1);
  assert.equal(parsed.existing[0].source.messageId,origin);
  assert.equal(parsed.candidateEvents[0].sources[0].messageId,plan);
  assert.equal(page.candidateFacts?.[0].revision,parsed.existing[0].revision);
});
