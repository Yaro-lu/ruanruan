import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import type {StoredMemoryFact} from '../src/memory-fact-store.js';
import type {MemoryEvent} from '../src/memory-events.js';
import {eventAuthority,factAuthority,messageOrigin,usable} from '../src/memory-authority.js';

const root=mkdtempSync(join(tmpdir(),'rr-authority-'));
process.env.WCB_DATA_DIR=root;
test.after(()=>rmSync(root,{recursive:true,force:true}));
const {reviewTimeView}=await import('../src/review-evidence.js');
const {factualDecision}=await import('../src/fact-review.js');
const {createMemoryStore}=await import('../src/memory.js');
const {createWechatTools}=await import('../src/wechat-tools.js');
const {createConversationStore}=await import('../src/conversation.js');
const account='authority-fixture';
mkdirSync(join(root,'providers'));
writeFileSync(join(root,'providers/turn-evidence.json'),JSON.stringify({
  version:1,allWechat:{accountId:account,mode:'enforce',memoryRead:true,memoryWrite:true}
}));
const at='2026-01-03T15:50:00.000Z', now=Date.parse(at)+60000;
const scope={kind:'private',id:account} as const;
const source={messageId:'in:1',speakerId:'A',quote:'我住青山',at};
const fact:StoredMemoryFact={scope,id:'f',subjectId:'A',attribute:'常住地',value:'青山',sources:[source],source,
  assertion:'fact',status:'active',validFrom:at,recordedAt:at,revision:1,evidenceCount:1,topics:[],stable:false,strength:1,changeKind:'update'};
const event:MemoryEvent={id:'e',scope,revision:1,title:'看展',detail:'去看展',participants:['A'],
  state:'planned',sources:[{...source,quote:'今晚去看展'}],happenedAt:at,change:'create',recordedAt:Date.parse(at),importance:0.7,lastReinforcedAt:Date.parse(at),reinforcementCount:1};

test('importance, reinforcement and repeats do not make indirect claims firsthand',()=>{
  for(const assertion of ['reported','uncertain'] as const) {
    const a=factAuthority({...fact,assertion,importance:1,strength:1,stable:true,evidenceCount:999,sources:Array(8).fill(source)},now);
    assert.equal(a.origin,assertion);
    for(const action of ['automatic','review','summary'] as const)assert.equal(usable(a,action),false);
    assert.equal(usable(a,'history'),true);
  }
  assert.equal(usable(factAuthority({...fact,strength:0,importance:0},now),'review'),true);
});

test('one contradictory source cannot hide behind a valid primary citation, in private or a group',()=>{
  for (const kind of ['private','group'] as const) {
    const row={...fact,scope:{...scope,kind}};
    for(const bad of [{speakerId:'B'},{speakerId:''},{speakerId:'character:ruanruan'},{messageId:'out:3'},
      {messageId:''},{quote:'[图片]'},{at:'2027-01-01T00:00:00Z'},{at:'unknown'}]){
      const mixed={...row,sources:[source,{...source,...bad}]};
      const a=factAuthority(mixed,now);
      assert.equal(usable(a,'automatic'),false);
      assert.equal(usable(a,'review'),false);
      const view=reviewTimeView({facts:{facts:[row,mixed]}},'enforce','2026-01-03 23:51:00',row.scope,
        kind==='group'?'test@chatroom':undefined,true);
      assert.deepEqual(view.evidence.map(e=>e.value),['青山']);
    }
  }
});

test('a real change preserves the old interval, a retraction or erasure does not',()=>{
  const next='2026-01-04T00:00:00Z';
  const old={...fact,status:'superseded' as const,validTo:next};
  assert.equal(factAuthority(old,now).use,'fact');
  assert.equal(factAuthority(old,Date.parse(next)).use,'history');
  assert.equal(factAuthority({...fact,validFrom:next},now).use,'context');
  assert.equal(factAuthority({...fact,validTo:'bad'},now).use,'context');
  for(const status of ['forgotten','retracted'] as const)
    assert.equal(usable(factAuthority({...fact,status},now),'history'),false);
});

test('local midnight expires a plan without completing it, explicit history retains the source',()=>{
  const midnight=Date.parse('2026-01-03T16:00:00Z');
  const plan={...fact,source:event.sources[0],sources:event.sources,assertion:'plan' as const};
  assert.equal(factAuthority(plan,midnight-1).use,'plan');
  assert.equal(factAuthority(plan,midnight).use,'history');
  assert.equal(eventAuthority(event,midnight-1).use,'plan');
  const past=eventAuthority(event,midnight);
  assert.equal(usable(past,'automatic'),false);
  assert.equal(usable(past,'history'),true);
  assert.equal(event.state,'planned');
  assert.equal(eventAuthority({...event,scheduledAt:'2026-01-04T12:00:00Z'},midnight).use,'plan');
});

test('event source must belong to the participants, independent of the person asking',()=>{
  for(const speakerId of ['B','character:ruanruan','']){
    const invalid={...event,state:'completed' as const,sources:[source,{...source,speakerId}]};
    const a=eventAuthority(invalid,now);
    assert.equal(usable(a,'summary'),false);
    assert.equal(usable(a,'reviewEvent'),false);
    assert.equal(usable(a,'automatic'),false);
  }
  assert.equal(eventAuthority({...event,state:'uncertain'},now).use,'context');
  assert.equal(eventAuthority({...event,state:'cancelled'},now).use,'event');
});

test('a plan supports its scheduled time, not completion; message metadata cannot impersonate a fact',()=>{
  const scheduledAt='2026-01-04T07:00:00Z';
  const input={facts:{events:[{...event,scheduledAt}]}};
  const {evidence}=reviewTimeView(input,'enforce','2026-01-03 23:51:00',scope,undefined,true);
  const check=(key:string,value:string)=>factualDecision({verdict:'revise',issues:[],conflicts:[
    {quote:'昨天',source:'/evidence/0/'+key,fact:value}]},'昨天',{evidence}).verdict;
  assert.equal(check('scheduledAt','2026-01-04 15:00'),'revise');
  assert.equal(check('detail','去看展'),'pass');
  evidence[0].value='昨天';
  assert.equal(check('value','昨天'),'pass');
});

test('outgoing quotes support commitments, never appended receipt metadata',()=>{
  const row={direction:'out' as const,text:'明天给你发照片\n【已发送的图片】相册旧照'};
  assert.equal(messageOrigin(row,'明天给你发照片'),'speech');
  assert.equal(messageOrigin(row,'相册旧照'),'unverified');
  assert.equal(messageOrigin(row,'已经发了'),'unverified');
});

test('actual private recall, automatic selection and history agree on reported facts',async()=>{
  const store=createMemoryStore(account);
  const journal=createConversationStore(account,'peer');
  const text='听说他住在青山';
  const id=journal.record('in',{message_id:'shop',item_list:[{type:1,text_item:{text}}]},Date.parse(at),undefined,'companion');
  store.factContext.store.upsert({scope,subjectId:'B',attribute:'住址',value:'青山',assertion:'reported',
    source:{messageId:id,at,quote:text,speakerId:store.factContext.ownSubject}});
  assert.equal(store.recallFacts('青山').length,0);
  const tool=createWechatTools(account,'peer');
  const current:any=await tool.call('memory_recall',{query:'青山'});
  assert.equal(current.facts.length,0);
  const history:any=await tool.call('memory_recall',{query:'青山',includeHistory:true});
  assert.equal(history.facts[0].authority.origin,'reported');
  assert.equal(history.facts[0].authority.use,'context');
  assert.equal(history.messages[0].text,text);
  assert.equal(store.factContext.store.search({scope})[0].assertion,'reported');
});

function seedSpeech() {
  const store=createMemoryStore(account), state=store.load();
  state.notes=state.notes.filter(n=>n.id!=='exchange1');
  state.notes.push({id:'exchange1',kind:'character',text:'已经买下了帆船',updatedAt:at,
    source:{messageId:'out:old',at,speaker:'assistant',quote:'我也想买帆船'}});
  store.save(state);
  return store;
}

test('reading assistant notes uses the original quote without rewriting the saved note',()=>{
  const store=seedSpeech();
  const notes=store.recall('帆船');
  assert.equal(notes[0].kind,'exchange');
  assert.match(notes[0].text,/我也想买帆船/);
  assert.doesNotMatch(notes[0].text,/已经买下/);
  assert.equal(store.load().notes[0].text,'已经买下了帆船');
});

test('future completion, a missing event source or unknown person cannot prove a completed event',()=>{
  const done={...event,state:'completed' as const};
  assert.equal(eventAuthority({...done,happenedAt:'2027-01-01T00:00:00Z'},now).use,'context');
  assert.equal(eventAuthority({...done,sources:[]},now).use,'context');
  assert.equal(eventAuthority({...done,participants:[]},now).use,'context');
  assert.equal(eventAuthority(done,now).use,'event');
});

test('indexed legacy speech stays a quote; re-reading never overwrites stored text or identity',async()=>{
  const store=seedSpeech(), index=store.semantic('peer');
  const initial=store.load();
  index.refresh();
  const result=await index.search('帆船',{force:true});
  const speech=result.hits.find(r=>r.id==='note:exchange1');
  assert.ok(speech);
  assert.equal(speech.kind,'exchange');
  assert.equal(speech.provenance,'delivered_speech');
  assert.match(speech.text,/我也想买帆船/);
  assert.doesNotMatch(speech.text,/已经买下/);
  assert.deepEqual(store.load(),initial);
});

test('a leaked origin label cannot certify an imported event as a completed experience',async()=>{
  const store=createMemoryStore(account);
  const speech={messageId:'out:123',speakerId:'character:ruanruan',at,quote:'我昨天骑车去了北岛'};
  const claim=store.events.apply(scope,{action:'create',title:'北岛骑车',detail:'去北岛骑车',participants:[speech.speakerId],
    source:speech,state:'completed',reinforce:false});
  const index=store.semantic('peer');
  index.refresh();
  assert.ok(!store.recallEvents('北岛').some(e=>e.id===claim.id));
  assert.ok(!(await index.search('北岛骑车',{force:true})).hits.some(h=>h.id==='event:'+claim.id));
  const history=await index.search('北岛骑车',{force:true,historical:true});
  assert.equal(history.hits.find(h=>h.id==='event:'+claim.id)?.provenance,'historical_context_only');
  assert.equal(store.events.get(claim.id,scope)?.state,'completed');
});

test('repeating a draft or an unrelated source cannot replace a valid prior claim',()=>{
  const store=createMemoryStore(account);
  const original=store.load();
  const out={id:'out:99',at:now,direction:'out' as const,seq:99,profile:'companion' as const,text:'我去过北城',payload:{}};
  assert.throws(()=>store.applyDelivered([{id:'trip',kind:'character',messageId:out.id,text:out.text,evidence:out.text}],[out]));
  assert.throws(()=>store.rememberFacts([{subject:'user',attribute:'经历',evidence:out.text}],[out]));
  assert.deepEqual(store.load(),original);
});
