import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {CodexRunOptions,CodexRunResult} from '../src/codex/bridge.js';
import type {CharacterTurnFacts} from '../src/turn-context.js';
import type {RoomSnapshot} from '../src/desktop/room-context.js';

const root=mkdtempSync(join(tmpdir(),'turn-clock-'));
process.env.WCB_DATA_DIR=root;
test.after(()=>rmSync(root,{recursive:true,force:true}));
const {calendar,chatView,dayLabel,localStamp,timeMode,localView}=await import('../src/turn-clock.js');
const {dialogueSections}=await import('../src/dialogue-context.js');
const {characterContextPrompt}=await import('../src/turn-context.js');
const {chatDocuments}=await import('../src/semantic-memory.js');
const {reviewTimeView}=await import('../src/review-evidence.js');
const {reviewCharacterReply,hasCharacterApproval}=await import('../src/character-review.js');
const {factualDecision}=await import('../src/fact-review.js');
const {createMemoryStore}=await import('../src/memory.js');
const {createConversationStore}=await import('../src/conversation.js');
const {canSkipFactReview}=await import('../src/simple-reply.js');
const {createWechatTools}=await import('../src/wechat-tools.js');
const now='2026-11-25 10:46:00', at=Date.parse('2026-11-25T00:27:31Z');
const roomId='test@chatroom';
const room={kind:'group',roomId,messages:[{id:'x',at,text:'小店开门了',speaker:'甲',speakerId:'a'}],
  participants:[],hasEarlier:false} as unknown as RoomSnapshot;
const base:CharacterTurnFacts={now,timezone:'Asia/Shanghai',timeMode:'enforce',room,recent:[],state:{},notes:[]};
const conf=join(root,'providers','turn-evidence.json');
mkdirSync(join(root,'providers'),{recursive:true});
const ok=(replyText:string):CodexRunResult=>({replyText,commands:[],fileChanges:[]});

test('switches match exact account and group or private peer, disabled by default',()=>{
  const rule={accountId:'a',roomId,mode:'enforce'};
  assert.equal(timeMode('a',roomId),undefined);
  for(const rules of [[rule,rule],[{...rule,mode:'wrong'}],[{...rule,peerId:'p'}]]){
    writeFileSync(conf,JSON.stringify({version:1,rules}));assert.equal(timeMode('a',roomId),undefined);
  }
  writeFileSync(conf,JSON.stringify({version:1,rules:[rule,{accountId:'a',peerId:'p',mode:'time'}]}));
  assert.equal(timeMode('b',roomId),undefined);
  assert.equal(timeMode('a','other','p'),undefined);
  assert.equal(timeMode('a',roomId,'p'),'enforce');
  assert.equal(timeMode('a',undefined,'p'),'time');
});

test('account-wide enforcement includes new desktop groups and private chats, never similar accounts',async()=>{
  const {desktopScopeId}=await import('../src/conversation-scope.js');
  const accountId='desktop-a',allWechat={accountId,mode:'enforce'};
  const group=desktopScopeId(accountId,'group',roomId,'member');
  const peer=desktopScopeId(accountId,'private','contact','contact');
  writeFileSync(conf,JSON.stringify({version:1,allWechat}));
  assert.equal(timeMode(accountId,undefined,'owner'),'enforce');
  assert.equal(timeMode(group,roomId),'enforce');
  assert.equal(timeMode(peer,undefined,'contact'),'enforce');
  assert.equal(timeMode(group),undefined);
  for(const id of ['desktop-ab',group+'a',group.slice(0,-1),accountId+'-chat-'+'z'.repeat(24),
    desktopScopeId('desktop-ab','group',roomId,'member')])assert.equal(timeMode(id,roomId),undefined);
  for(const cfg of [{allWechat,rules:[]},{allWechat:{accountId}},{allWechat:null}]){
    writeFileSync(conf,JSON.stringify({version:1,...cfg}));
    assert.equal(timeMode(group,roomId),undefined);
  }
});

test('calendar uses local midnight and Monday, not elapsed multiples of 24 hours',()=>{
  assert.equal(localStamp(at),'2026-11-25 08:27');
  assert.equal(dayLabel(at,now),'今天');
  assert.equal(dayLabel('2026-12-31T15:55:00Z','2027-01-01 00:05:00'),'昨天');
  assert.equal(dayLabel('2026-12-31T16:05:00Z','2027-01-01 00:05:00'),'今天');
  assert.equal(dayLabel('2026-11-13T08:14:00Z','2026-11-21 17:37:00'),'8天前');
  assert.equal(calendar('2026-11-22 21:00:00')?.monday,'2026-11-16');
  assert.equal(calendar('2026-11-23 00:01:00')?.monday,'2026-11-23');
  assert.equal(dayLabel('上回',now),undefined);
  assert.equal(localStamp(null),undefined);
  assert.equal(localView({text:'2026-12-31T16:00:00Z'}).text,'2026-12-31T16:00:00Z');
});

test('compact and native input label each line of a chunk without changing hashes, literals or the cache prefix',()=>{
  const rows=[0,1].map(i=>({id:String(i),seq:i,at:Date.parse('2026-12-31T15:55:00Z')+i*600000,
    direction:'in' as const,profile:'companion' as const,payload:{hidden:'never'},text:'正文\n2022-01-01T00:00:00Z 仍是正文'}));
  const lines:import('../src/turn-clock.js').ChatLine[]=[];
  const docs=chatDocuments(rows,[],lines);
  assert.equal(docs.length,1);assert.deepEqual(docs,chatDocuments(rows));
  const data={...base,recalled:chatView(docs,new Map([[docs[0].id,lines]]))};
  const before=JSON.stringify(data);
  const compact=(time:string)=>dialogueSections({facts:{...data,now:time},original:'x',current:'x',bootstrap:''},'x')!;
  const a=compact(now),b=compact('2026-11-26 00:01:00');
  assert.equal(a.room,b.room);assert.notEqual(a.state,b.state);
  assert.match(a.room,/11-25 08:27/);
  for(const text of [a.memory,characterContextPrompt(data)]){
    assert.match(text,/12-31 23:55/);assert.match(text,/01-01 00:05/);
    assert.match(text,/2022-01-01T00:00:00Z/);assert.doesNotMatch(text,/never/);
  }
  assert.equal(JSON.stringify(data),before);
  assert.equal(room.messages[0].at,at);
});

test('current scope only, reported facts, expired plans, unrelated rooms and opaque material are never promoted',()=>{
  const scope={kind:'group' as const,id:'group'};
  const fact={scope,subjectId:'a',value:'南京',source:{messageId:'x',speakerId:'a'},validFrom:'2026-10-10T00:00:00Z',assertion:'fact',status:'active'};
  const event={scope,state:'planned',scheduledAt:'2026-10-10T00:00:00Z',sources:[fact.source]};
  const input={facts:{room:{...room,roomId:'other'},facts:[fact,{...fact,assertion:'reported'},
    {...fact,status:'retracted'},{...fact,validTo:fact.validFrom},{...fact,scope:{kind:'private',id:'p'}}],
    events:[event,{...event,state:'ongoing'}],notes:[{text:'私人'}],recalled:[{text:'旧话'}]}};
  const v=reviewTimeView(input,'enforce',now,scope,roomId);
  assert.deepEqual(v.evidence.map(v=>v.kind),['fact','event']);
  assert.equal(v.context.facts.facts.length,4);assert.equal(input.facts.facts.length,5);
  assert.equal(reviewTimeView(input,'time',now,scope,roomId).evidence.length,0);
});

test('a bare context pointer fails while an exact local date citation works; no container, partial label, fabricated or ID citations',()=>{
  const {evidence}=reviewTimeView({facts:{room}},'enforce',now,{kind:'group',id:'g'},roomId);
  const check=(source:string,fact:string)=>factualDecision({verdict:'revise',issues:['日期错误'],
    conflicts:[{quote:'昨天',source,fact}]},'昨天开的',{evidence}).verdict;
  for(const [path,value] of [['/context/facts/room/messages/0/at',String(at)],['/evidence','今天'],
    ['/evidence/0','今天'],['/evidence/0/day','天'],['/evidence/0/day','明天'],['/evidence/0/speakerId','a']])
    assert.equal(check(path,value),'pass');
  assert.equal(check('/evidence/0/day','今天'),'revise');
  assert.equal(check('/evidence/0/speaker','甲'),'revise');
});

for(const mode of ['time','observe','enforce'] as const)test('review + repair + recheck / '+mode,async()=>{
  const memory=createMemoryStore(mode);
  const events:any[]=[];
  const options={profile:'companion',mode:'plan',cwd:root,model:'gpt-6-luna',personaContext:{version:'ruanruan-core-v6'},
    conversation:{accountId:mode,peerId:'p',roomId,messageIds:[]},prompt:'开门了吗',developerInstructions:'测试',
    turnFacts:{...base,timeMode:mode},onEvent:(e:any)=>events.push(e)} as unknown as CodexRunOptions;
  const payloads:any[]=[];
  const result=await reviewCharacterReply(options,ok('昨天你说开门了'),memory,async call=>{
    const edit=call.baseInstructions?.includes('你在编辑');
    const payload=JSON.parse(edit?call.prompt:call.prompt.split('\n')[1]);payloads.push(payload);
    if(edit)return ok('今天你说开门了');
    return ok(JSON.stringify(payloads.length===1?
      {verdict:'revise',issues:['时间矛盾'],conflicts:[{quote:'昨天',source:'/evidence/0/day',fact:'今天'}]}:
      {verdict:'pass',issues:[]}));
  });
  assert.equal(result.error,undefined);assert.ok(hasCharacterApproval(result));
  assert.equal(payloads.length,mode==='enforce'?3:1);
  const log=events.find(e=>e.type==='chat.evidence_decision');
  assert.equal(log.proposed,mode==='time'?'pass':'revise');
  assert.equal(log.selected,mode==='enforce'?'revise':'pass');
  assert.doesNotMatch(JSON.stringify(log),/开门/);
  if(mode==='enforce'){
    assert.equal(result.replyText,'今天你说开门了');
    for(const p of payloads){
      assert.equal(p.factBasis.evidence[0].day,'今天');assert.equal(p.context.facts.room.messages.length,0);
      assert.equal(p.factBasis.evidence[0].at,'2026-11-25 08:27');
    }
  }
  assert.equal(canSkipFactReview(options,{...ok('昨天开门了'),toolCalls:0},['你好']),false);
});

test('private journal view and explicit tools keep raw timestamps for storage',async()=>{
  const journal=createConversationStore('a','p');
  const stamp=Date.now()-1000;
  journal.record('in',{message_id:'1',item_list:[{type:1,text_item:{text:'冬天的窗台花盆'}}]},stamp,undefined,'companion');
  const past=journal.prepare(undefined,[],0,[],'companion',undefined,true);
  assert.equal(past.rows[0].at,stamp);assert.ok(past.text.includes(localStamp(stamp)!));
  const tools=createWechatTools('a','p',{turnClock:now,directory:root});
  const value=await tools.call('memory_recall',{query:'窗台花盆'});
  assert.ok(JSON.stringify(value).includes(localStamp(stamp)!));
  assert.ok(JSON.stringify(tools.recalledMemory).includes(String(stamp)));
});

test('real host assembly shares one clock for both draft paths; another group stays on baseline',async()=>{
  const {runWithMemory}=await import('../src/memory.js');
  process.env.WCB_DESKTOP_CONFIG=join(root,'bridge.json');
  mkdirSync(join(root,'exchange'),{recursive:true});
  writeFileSync(process.env.WCB_DESKTOP_CONFIG,JSON.stringify({version:1,enabled:true,accountId:'desktop-fixture',
    ownerPeerId:'owner',exchangeDirectory:join(root,'exchange'),queueDirectory:join(root,'queue'),
    contacts:[{peerId:'owner',uiLabel:'Test',identityNote:'Offline fixture'}]}));
  writeFileSync(conf,JSON.stringify({version:1,rules:[{accountId:'a',roomId,mode:'enforce'}]}));
  for(const [id,full] of [[roomId,true],[roomId,false],['other@chatroom',false]] as const){
    let seen=false;
    const opt={profile:'companion',mode:'plan',cwd:root,model:'gpt-6-luna',personaContext:{version:'ruanruan-core-v6'},
      conversation:{accountId:'a',roomId:id,peerId:'p',messageIds:['in:1']},prompt:'你好',developerInstructions:'测试',
      fullConversationInput:full,roomContext:{...room,roomId:id}} as unknown as CodexRunOptions;
    await runWithMemory(opt,{state:'idle',workingDirectory:root},createMemoryStore('a'),()=>{},async call=>{
      const active=id===roomId;
      assert.equal(call.turnFacts?.timeMode,active?'enforce':undefined);
      assert.equal(call.developerInstructions?.includes('即使直接追问'),active);
      assert.equal(call.prompt.includes('2026-11-25 08:27'),active);
      assert.equal(call.prompt.includes(String(at)),!active);
      assert.equal(call.turnFacts?.room?.messages[0].at,at);
      if(full){
        const s=dialogueSections(call.dialogueInput!,call.prompt)!;
        assert.match(s.room,/2026-11-25 08:27/);
        assert.ok(s.state.includes(call.turnFacts!.now));
      }
      seen=true;return ok('好');
    });
    assert.ok(seen);
  }
});

test('account-wide host assembly enables private and group turns and leaves other accounts alone',async()=>{
  const {runWithMemory}=await import('../src/memory.js');
  const {desktopScopeId}=await import('../src/conversation-scope.js');
  const owner='desktop-fixture';
  writeFileSync(conf,JSON.stringify({version:1,allWechat:{accountId:owner,mode:'enforce'}}));
  for(const [accountId,id,enabled] of [[owner,undefined,true],[desktopScopeId(owner,'private','p','p'),undefined,true],
    [desktopScopeId(owner,'group',roomId,'p'),roomId,true],['desktop-other',roomId,false]] as const){
    let seen=false;
    const opt={profile:'companion',mode:'plan',cwd:root,model:'gpt-6-luna',personaContext:{version:'ruanruan-core-v6'},
      conversation:{accountId,roomId:id,peerId:'p',messageIds:['in:1']},prompt:'你好',developerInstructions:'测试',
      fullConversationInput:true,roomContext:id?room:undefined} as unknown as CodexRunOptions;
    await runWithMemory(opt,{state:'idle',workingDirectory:root},createMemoryStore(accountId),()=>{},async call=>{
      assert.equal(call.turnFacts?.timeMode,enabled?'enforce':undefined);
      seen=true;return ok('好');
    });
    assert.ok(seen);
  }
});

test('one source with two speakers keeps both clock anchors for automatic and explicit recall',()=>{
  const lines=[{speakerName:'甲',direction:'in',at:at-8*86400000,text:'八点以后才能到'},
    {speakerName:'乙',direction:'in',at,text:'五点到了'}];
  const hit={kind:'exchange',provenance:'actual_wechat_exchange',lines};
  for(const input of [{facts:{recalled:[hit]}},{recalledMemory:[{scope:{roomId},result:{semantic:{hits:[hit]}}}]}]){
    const result=reviewTimeView(input,'enforce',now,{kind:'group',id:'g'},roomId);
    assert.deepEqual(result.evidence.map(x=>[x.speakerName,x.day]),[['甲','8天前'],['乙','今天']]);
    assert.doesNotMatch(JSON.stringify(result.context),/八点以后/);
  }
});

test('forget during the turn cannot revive prior citation paths, media or message text',async()=>{
  const {runConversationTurn}=await import('../src/chat-retry.js');
  const opts={profile:'companion',mode:'plan',cwd:root,model:'gpt-6-luna',personaContext:{version:'ruanruan-core-v6'},
    conversation:{accountId:'a',roomId,peerId:'p',messageIds:['in:1']},prompt:'你好',developerInstructions:'测试',
    roomContext:room} as unknown as CodexRunOptions;
  let checks=0;
  const result=await runConversationTurn(opts,{state:'idle',workingDirectory:root},createMemoryStore('a'),()=>{},async call=>{
    if(call.profile==='companion')return {...ok('我知道了'),memoryForgotten:true};
    assert.doesNotMatch(call.prompt,/小店开门了/);
    checks++;return ok('{"verdict":"pass","issues":[]}');
  });
  assert.equal(result.error,undefined);assert.equal(checks,1);
});

test('an in-turn correction invalidates the automatic and explicit pre-write snapshot for review',async()=>{
  const memory=createMemoryStore('correction');
  const options={profile:'companion',mode:'plan',cwd:root,model:'gpt-6-luna',personaContext:{version:'ruanruan-core-v6'},
    conversation:{accountId:'correction',peerId:'p',roomId,messageIds:[]},prompt:'改一下',developerInstructions:'测试',
    turnFacts:{...base,facts:[{value:'旧资料'}],events:[{title:'旧资料'}],recalled:[{text:'旧资料'}]}} as unknown as CodexRunOptions;
  const draft={...ok('好的，改了'),memoryChanged:true,recalledMemory:[{query:'q',scope:{accountId:'correction',peerId:'p',roomId},result:{text:'旧资料'}}]};
  let count=0;
  const result=await reviewCharacterReply(options,draft,memory,async call=>{
    count++;assert.doesNotMatch(call.prompt,/旧资料/);return ok('{"verdict":"pass","issues":[]}');
  });
  assert.equal(result.error,undefined);assert.equal(count,1);
});

test('normal joke and unauthorised metadata pointer cannot force repair',async()=>{
  const memory=createMemoryStore('joke');
  const options={profile:'companion',mode:'plan',cwd:root,model:'gpt-6-luna',personaContext:{version:'ruanruan-core-v6'},
    conversation:{accountId:'joke',peerId:'p',roomId,messageIds:[]},prompt:'换个模型吧',developerInstructions:'测试',
    turnFacts:base} as unknown as CodexRunOptions;
  const draft=ok('那我能变乖吗');
  let count=0;
  const result=await reviewCharacterReply(options,draft,memory,async()=>{
    count++;return ok(JSON.stringify({verdict:'revise',issues:['玩笑'],conflicts:[{quote:'变乖',source:'/cal/today',fact:'2026-11-25'}]}));
  });
  assert.equal(result.error,undefined);assert.equal(result.replyText,draft.replyText);assert.equal(count,1);
});

test('the group reviewer keeps old replies and scoped context out of its factual evidence',()=>{
  const lines=[{direction:'out',at,text:'上回随口接的话'},
    {direction:'in',at,text:'那天才有时间',speechUse:'occasion'},{direction:'in',at,text:'门口有台电脑'}];
  const recalled=[{kind:'exchange',provenance:'actual_wechat_exchange',lines}];
  const input={facts:{recalled,room:{roomId,messages:[{...room.messages[0],speechUse:'context'}]}}};
  const v=reviewTimeView(input,'enforce',now,{kind:'group',id:'g'},roomId,true);
  assert.deepEqual(v.evidence.map(e=>e.text),['门口有台电脑']);
  assert.deepEqual(v.context.facts.recalled[0].lines.map((x:any)=>x.text),lines.slice(0,2).map(x=>x.text));
  assert.equal(v.context.facts.room.messages.length,1);
  assert.equal(lines.length,3);
});

test('an explicit history lookup retains the matched utterance within its existing budget',async()=>{
  const {boundedRecall}=await import('../src/memory-evidence.js');
  const messages=[{text:'当天那句原话',speechUse:'occasion'}],facts=[{value:'资料'.repeat(65)}];
  const result=boundedRecall({purpose:'history',messages,facts},215);
  assert.deepEqual(result.messages,messages);assert.deepEqual(result.facts,[]);
  assert(JSON.stringify(result).length<=215);
  assert.deepEqual(boundedRecall({purpose:'current',messages,facts},215).messages,[]);
});
