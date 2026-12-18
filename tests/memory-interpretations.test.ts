import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {MemoryEvent} from '../src/memory-events.js';
import type {ConversationMessage} from '../src/conversation.js';

const root=mkdtempSync(join(tmpdir(),'memory-projection-'));
process.env.WCB_DATA_DIR=root;
test.after(()=>rmSync(root,{recursive:true,force:true}));
const {createMemoryStore}=await import('../src/memory.js');
const {createConversationStore}=await import('../src/conversation.js');
const {desktopScopeId}=await import('../src/conversation-scope.js');
const {planEnd}=await import('../src/memory-selection.js');
const {requireCompletion,requireCompletionContext}=await import('../src/memory-safety.js');
const {factAuthority}=await import('../src/memory-authority.js');
const {combineObservations,focusFor,observe,dayTag,observationEnd}=await import('../src/memory-observations.js');
const {createWechatTools}=await import('../src/wechat-tools.js');
const {commitConsolidation}=await import('../src/consolidation.js');
const {currentMemory}=await import('../src/memory-delivery.js');
const owner='test-owner',room='test@chatroom',account=desktopScopeId(owner,'group',room,'A'),peer='room';
const person={accountId:owner,actorId:'A',audience:room};
const providers=join(root,'providers');
mkdirSync(providers);
writeFileSync(join(providers,'turn-evidence.json'),JSON.stringify({version:1,
  allWechat:{accountId:owner,mode:'enforce',memoryRead:true,memoryWrite:true}}));
const file=join(providers,'memory-interpretations.json');
const save=(...rules:unknown[])=>writeFileSync(file,JSON.stringify({version:1,rules}));
const m=createMemoryStore(account,undefined,person),j=createConversationStore(account,peer);
const {scope,ownSubject:speaker,store}=m.factContext;
const now=Date.now(),day=86400000;
function msg(id:string,text:string,at:number,actorId='A',exclude=false){
  const message=j.record('in',{message_id:id,desktopSourceId:'db:'+id,item_list:[{type:1,text_item:{text}}],
    memoryPolicy:{excludeFromLongTerm:exclude},chatContext:{kind:'group',conversationId:room,actorId,
      person:{id:speaker,name:'同名'}}},at,undefined,'companion');
  const source={messageId:message,at:new Date(at).toISOString(),quote:text,speakerId:speaker};
  return {source,proof:{message,at,sha256:createHash('sha256').update(text).digest('hex')}};
}
test('one-off recall expires after seven days, long goals, repeats and schedules remain',()=>{
  const at='2026-12-11T10:30:00+08:00',t=Date.parse(at);
  assert.equal(planEnd('想去整理书架',at),t+7*day);
  assert.equal(planEnd('下周去整理书架',at),Date.parse('2026-12-21T00:00:00+08:00'));
  for(const q of ['我将来想开一家店','每周跑步','明年去云南','下个月出差','长期学吉他'])
    assert.equal(planEnd(q,at),undefined);
  assert.equal(planEnd('想去旅行',at,true),undefined);
  assert.equal(planEnd('去旅行',at,false,new Date(t+12*day).toISOString()),undefined);
});
test('verified local mapping and time can be revoked independently without changing the stored row',()=>{
  const a=msg('a','写了一个笔记插件',now-day);
  const f=store.upsert({scope,subjectId:'local_123456789012345678901234',subjectName:'person_A',source:a.source,
    attribute:'工作',value:'制作笔记插件',validFrom:new Date(now-day+3600000).toISOString()}).fact!;
  const rule={account,peer,scope,source:a.proof,subject:f.subjectId,speaker,target:f.id,revision:f.revision};
  const identity={...rule,id:'actor',kind:'identity'},time={...rule,id:'clock',kind:'time'};
  save(identity,time);
  const version=m.consistency(peer)!.version;
  assert.equal(m.selectFacts([f])[0].subjectId,speaker);
  assert.equal(m.projectFacts([f])[0].validFrom,a.source.at);
  save({...identity,enabled:false},time);
  assert.notEqual(m.consistency(peer)!.version,version);
  assert.equal(m.projectFacts([f])[0].subjectId,f.subjectId);
  assert.equal(m.projectFacts([f])[0].validFrom,a.source.at);
  save(identity);
  assert.equal(m.projectFacts([f])[0].validFrom,f.validFrom);
  assert.equal(m.projectFacts([{...f,revision:f.revision+1}])[0].subjectId,f.subjectId);
  assert.equal(m.projectFacts([{...f,subjectName:'person_B'}])[0].subjectId,f.subjectId);
  assert.equal(m.projectFacts([{...f,scope:{kind:'group',id:'elsewhere'}}])[0].subjectId,f.subjectId);
  assert.equal(store.get(f.id,{scope})!.subjectId,f.subjectId);
  save({...identity,source:{...a.proof,sha256:'0'.repeat(64)}});
  assert.equal(m.projectFacts([f])[0].subjectId,f.subjectId);
});
test('a compound claim separates fact from speculation and an outdated plan stays historical',()=>{
  const a=msg('b','车有了，今天应该能上牌',now-10*day);
  const f=store.upsert({scope,subjectId:speaker,attribute:'驾车',value:'买车并上牌',source:a.source}).fact!;
  save({id:'parts',kind:'split',scope,account,peer,subject:speaker,speaker,source:a.proof,target:f.id,
    revision:f.revision,value:'有车',possibility:'上牌未确认'});
  assert.deepEqual(m.projectFacts([f],undefined,true).map(x=>x.assertion),['fact','uncertain']);
  assert.deepEqual(m.selectFacts([f]).map(x=>x.value),['有车']);
  const b=msg('c','打算清理仓库',now-8*day);
  const plan=store.upsert({scope,subjectId:speaker,attribute:'计划',value:'清理仓库',source:b.source,assertion:'plan'}).fact!;
  assert.deepEqual(m.selectFacts([plan]),[]);
  assert.equal(m.projectFacts([plan],undefined,true)[0].assertion,'plan');
});
test('announcements are dated, independently reversible, and require eligible evidence by the same account',()=>{
  const a=msg('d','准备发布插件',now-20000),b=msg('e','插件发布了',now-10000);
  const e=m.events.apply(scope,{action:'create',participants:[speaker],title:'插件',detail:'计划发布',state:'planned',
    source:a.source,reinforce:true});
  const rule={id:'done',kind:'complete',account,peer,scope,subject:speaker,speaker,source:a.proof,
    target:e.id,revision:e.revision,value:'本人宣布插件发布',evidence:[b.proof]};
  save(rule);
  assert.equal(m.corrections(scope,now-15000).edits.event(e).state,'planned');
  assert.equal(m.corrections().edits.event(e).state,'completed');
  assert.equal(m.events.get(e.id,scope)?.state,'planned');
  for(const other of [msg('f','插件发布了',now-9000,'B'),msg('g','插件发布了',now-8000,'A',true)]){
    save({...rule,evidence:[other.proof]});
    assert.equal(m.corrections().edits.event(e).state,'planned');
  }
  const update={...rule,kind:'progress'};
  save(update,{...update,id:'second',value:'附加说明',evidence:[msg('h','附加说明',now-5000).proof]});
  assert.equal(m.corrections().edits.event(e).progress?.length,2);
  save(update);
  const shown=m.corrections().edits.event(e);
  assert.equal(shown.progress?.length,1);
  assert.equal(shown.state,'planned');
});
test('automatic completion needs the same project or a verified native reply, plus affirmative evidence',()=>{
  const quote='准备合并 Alpha 项目';
  const prior={participants:[speaker],sources:[{messageId:'in:q',quote,at:new Date(now-day).toISOString(),speakerId:speaker}]} as MemoryEvent;
  const reply=(text:string,id?:string)=>({direction:'in',at:now,text,payload:id?{replyTo:{sourceId:id}}:{}} as ConversationMessage);
  const match=(s:string,id?:string)=>requireCompletionContext(prior,reply(s,id),speaker,s,
    [{id:'in:q',text:quote,payload:{desktopSourceId:'db:q'}} as ConversationMessage]);
  assert.throws(()=>match('Beta 项目合并了'));
  assert.throws(()=>match('Beta 项目合并了','db:q'));
  assert.throws(()=>match('Alpha 项目上线了'));
  assert.throws(()=>match('已经合并进去了'));
  assert.throws(()=>match('已经合并进去了','db:x'));
  match('已经合并进去了','db:q');
  match('Alpha 项目合并了');
  for(const text of ['合并失败了','没有合并进去','已经开始合并了','明天就合并完了'])
    assert.throws(()=>requireCompletion(reply(text),{action:'complete',attribution:'self',completionEvidence:text,evidence:text}));
});

const observations=join(providers,'memory-observations.json');
const writeRules=(...rules:unknown[])=>writeFileSync(observations,JSON.stringify({version:1,rules}));
function observation(id:string,text:string,at:number,episode:string,mode='moment'){
  const a=msg(id,text,at);
  const f=store.upsert({scope,subjectId:speaker,attribute:'研习记录',value:text,source:a.source,stable:false}).fact!;
  const rule={id,kind:'observation',scope,account,peer,target:f.id,subject:speaker,speaker,revision:f.revision,
    source:a.proof,value:text,info:{mode,anchors:['陶艺'],episode}};
  return {f,rule};
}
test('observations leave automatic recall, indexed chunks and notes but remain traceable as history',async()=>{
  const {f,rule}=observation('clay','在陶艺班拉坯',now-5*day,'pottery');
  writeRules(rule);
  await m.semantic(peer).refresh();
  const tool=createWechatTools(account,peer,{person});
  const current=await tool.call('memory_recall',{query:'陶艺',includeHistory:false}) as any;
  assert(!JSON.stringify(current).includes('在陶艺班拉坯'));
  const history=await tool.call('memory_recall',{query:'陶艺',includeHistory:true}) as any;
  assert.equal(history.facts.find((x:any)=>x.id===f.id).authority.use,'history');
  assert.equal(store.get(f.id,{scope})?.value,'在陶艺班拉坯');
  assert(m.exclusions(false,undefined,peer).message(j.byIds([f.source.messageId])[0]));
  assert(!m.exclusions(false,undefined,peer).rawAllowed({id:'db:clay'}));
  assert(!m.exclusions(false,undefined,peer).note({id:'old',updatedAt:f.source.at,source:f.source}));
  assert(m.exclusions(true,undefined,peer).rawAllowed({id:'db:clay'}));
  assert(m.exclusions(false,undefined,peer,undefined,undefined,true).rawAllowed({id:f.source.messageId}));
  writeRules({...rule,revision:f.revision+1});
  assert(m.exclusions(false,undefined,peer).rawAllowed({id:'db:clay'}));
  assert.equal(m.selectFacts([f]).length,1);
});
test('episode projection retains both dependencies, individual undo invalidates a pending delivery',async()=>{
  const a=observation('one','烘焙比赛做了面包',now-day,'bread');
  const b=observation('two','烘焙比赛完成了装饰',now-5000,'bread');
  writeRules(a.rule,b.rule);
  const tool=createWechatTools(account,peer,{person});
  const result=await tool.call('memory_recall',{query:'面包',includeHistory:true}) as any;
  const episode=result.facts.find((f:any)=>f.mergedIds?.includes(a.f.id));
  assert.equal(episode.sources.length,2);
  assert.equal(episode.authority.use,'history');
  const binding=m.deliveryEvidence({facts:[episode],notes:[]} as any,false,peer)!;
  assert(currentMemory(binding));
  for(const f of [a.f,b.f])assert(binding.dependencies.includes('fact:'+f.id));
  writeRules(a.rule,{...b.rule,enabled:false});
  assert(!currentMemory(binding));
  assert.deepEqual(m.selectFacts([a.f,b.f]).map(x=>x.id),[b.f.id]);
  assert.equal(store.get(a.f.id,{scope})?.revision,a.f.revision);
});
test('grouping requires same audience, person, episode, mode and affirmative attribution',()=>{
  const {f}=observation('island','岛上散步',now-6000,'trip');
  const first=observe(f,{mode:'moment',episode:'walk',anchors:[]});
  const second={...first,id:'second'};
  assert.equal(combineObservations([first,second]).length,1);
  for(const other of [{...second,subjectId:'other'},{...second,scope:{...scope,id:'other'}},
    {...second,assertion:'reported' as const},{...second,observation:{...first.observation!,episode:'other'}},
    {...second,observation:{...first.observation!,mode:'scene' as const}}]){
    assert.equal(combineObservations([first,other]).length,2);
  }
});
test('local midnight changes the daily view and its lease, without changing the source or a durable fact',()=>{
  const {f,rule}=observation('prices','咖啡豆报八十',now-3*day,'coffee','day');
  writeRules(rule);
  const shown=m.projectFacts([f])[0];
  const end=observationEnd(Date.parse(f.source.at));
  assert.equal(new Date(end).getUTCHours(),16);
  assert.equal(factAuthority(shown,end-1).use,'fact');
  assert.equal(factAuthority(shown,end).use,'history');
  assert(!store.get(f.id,{scope})?.validTo);
  assert.equal(observe({...f,stable:true,topics:[dayTag]}).validTo,undefined);
  assert.equal(observe({...f,assertion:'plan',topics:[dayTag]}).validTo,undefined);
});
test('specific group queries distinguish place, topic, project and unrelated plans',()=>{
  assert(!focusFor('北山湖水深').relevant('南山湖水深两米'));
  assert(focusFor('北山湖水深').relevant('北山湖水深两米'));
  assert(!focusFor('产品设计稿').relevant('这款产品很轻'));
  assert(!focusFor('Axle 进度').relevant('Cloud 进度正常'));
  assert(!focusFor('游戏材料价格').relevant('游戏货币价格'));
  const {f}=observation('meet','约队友去比赛',now-2000,'match');
  assert(!focusFor('游戏材料价格').fact({...f,assertion:'plan'}));
  assert(focusFor('比赛').fact({...f,assertion:'plan'}));
  assert(focusFor('游戏材料价格').fact({...f,stable:true}));
  assert(focusFor('游戏材料价格').fact({...f,scope:{kind:'private',id:'private'}}));
});
test('new consolidation output retains moment and daily hints across reopening, daily repeats stay separate',()=>{
  writeRules();
  const a=msg('kiln','窑炉刚开始预热',now-day),b=msg('pot','陶土单价五元',now-3*day);
  const messages=j.byIds([a.source.messageId,b.source.messageId]);
  const upsert=messages.map(x=>({kind:'fact',attribution:'self',messageId:x.id,evidence:x.text,
    fact:{subject:'user',attribute:x.id===a.source.messageId?'窑炉状态':'陶土单价',value:x.text,
      temporal:x.id===a.source.messageId?'moment':'day'}}));
  const result=commitConsolidation(account,{person,peerId:peer,roomId:room,after:0,through:j.latestSequence(),messages},
    {replyText:JSON.stringify({upsert,state:[],events:[]}),commands:[],fileChanges:[]});
  assert.equal(result.saved,2);
  const reopened=createMemoryStore(account,undefined,person);
  const old=reopened.factContext.store.search({scope,query:'陶土单价'}).find(x=>x.attribute==='陶土单价')!;
  assert.equal(reopened.projectFacts([old])[0].observation?.mode,'day');
  assert(!reopened.recallFacts('窑炉状态').some(x=>x.attribute==='窑炉状态'));
  assert(!reopened.selectFacts([old]).length);
  const newer=store.upsert({scope,subjectId:speaker,attribute:old.attribute,value:old.value,topics:[dayTag],
    source:msg('repeat',old.value,now-5000).source}).fact!;
  assert.notEqual(old.id,newer.id);
});

const speechFile=join(providers,'memory-speech.json');
const saveSpeech=(...rules:unknown[])=>writeFileSync(speechFile,JSON.stringify({version:1,rules}));
const hashText=(s:string)=>createHash('sha256').update(s).digest('hex');
function spoken(key:string,text:string,use:'archive'|'context'|'occasion'){
  const at=now-50000;
  const id=use==='occasion'?msg(key,text,at).proof.message:j.record('out',{client_id:key,to_user_id:peer,
    item_list:[{type:1,text_item:{text}}],desktop_receipt:{database:{conversationUsername:room,sourceHash:hashText('confirmed:'+key)}}},at,undefined,'companion');
  const row=j.byIds([id])[0];
  return {row,rule:{id:key,scope,account,peer,message:id,at,sha256:hashText(text),payloadHash:hashText(JSON.stringify(row.payload)),use}};
}

test('spoken history keeps adjacent discussion, aliases and independent undo without changing the raw journal',async()=>{
  const a=spoken('example-a','石榴项目会让我变得外向吗','archive');
  const b=spoken('example-b','石榴项目排到哪天','context');
  const c=spoken('example-c','石榴园那天我只能下午去','occasion');
  const neighbor=msg('neighbor','石榴项目用哪个平台',now-49000);
  const original=m.exclusions(false,undefined,peer);
  saveSpeech(a.rule,b.rule,c.rule);
  const current=m.exclusions(false,undefined,peer),past=m.exclusions(true,undefined,peer);
  const writing=m.exclusions(true,undefined,peer,undefined,undefined,true);
  for(const {row,rule} of [a,b,c]){
    assert.equal(past.overlay?.speech.use(row.id),rule.use);
    assert(past.message(row));assert(!writing.message(row));
    assert.equal(current.message(row),rule.use==='context');
  }
  assert(current.message(j.byIds([neighbor.source.messageId])[0]));
  assert.equal(current.restricted,original.restricted);
  assert(current.message({id:'new-reply',text:'当时是怎么说的',replyTo:{sourceId:'confirmed:example-a'}}));
  assert(!current.message({id:'confirmed:example-a',text:a.row.text}));
  assert(current.hidden('confirmed:example-a'));assert(current.hidden('db:example-c'));
  assert(!current.hidden('confirmed:example-b'));
  await m.semantic(peer).refresh();
  const tool=createWechatTools(account,peer,{person,turnClock:'2026-12-18 14:00:00'});
  const result=await tool.call('memory_recall',{query:'石榴',includeHistory:false}) as any;
  assert(!JSON.stringify(result).includes(a.row.text));assert(!JSON.stringify(result).includes(c.row.text));
  assert(result.messages.some((r:any)=>r.speechUse==='context'&&r.text===b.row.text));
  assert(result.semantic.hits.flatMap((h:any)=>h.lines??[]).some((x:any)=>x.speechUse==='context'));
  const hist=await tool.call('memory_recall',{query:'石榴',includeHistory:true}) as any;
  assert(hist.messages.some((r:any)=>r.speechUse==='archive'&&r.text===a.row.text));
  const version=m.consistency(peer)!.version;
  saveSpeech({...a.rule,enabled:false},b.rule,c.rule);
  assert.notEqual(m.consistency(peer)!.version,version);
  assert(m.exclusions(false,undefined,peer).message(a.row));
  assert(!m.exclusions(false,undefined,peer).message(c.row));
  saveSpeech(a.rule,b.rule,c.rule);
  assert.equal(m.consistency(peer)!.version,version);
  assert.deepEqual(j.byIds([a.row.id])[0],a.row);
  saveSpeech();
});

test('speech bindings require the exact room, sender proof, timestamp, text and profile',()=>{
  const {rule,row}=spoken('binding','可能是在开玩笑','archive');
  for(const mismatch of [{account:'elsewhere'},{scope:{...scope,id:'elsewhere'}},{peer:'other'},
    {payloadHash:hashText('other')},{sha256:hashText('edit')},{at:rule.at-1}]){
    saveSpeech({...rule,...mismatch});
    assert(m.exclusions(false,undefined,peer).message(row));
  }
  saveSpeech(rule);
  j.setProfile([row.id],'work');
  assert.equal(m.corrections().speech.active.length,0);
  saveSpeech();
});
