import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import type {CodexRunOptions} from '../src/codex/bridge.js';
import type {ConsolidationBatch} from '../src/consolidation.js';

const root=mkdtempSync(join(tmpdir(),'wechat-memory-safety-'));
process.env.WCB_DATA_DIR=root;
process.env.WCB_DESKTOP_CONFIG=join(root,'bridge.json');
test.after(()=>rmSync(root,{recursive:true,force:true}));
const {createMemoryStore,runWithMemory}=await import('../src/memory.js');
const {desktopScopeId}=await import('../src/conversation-scope.js');
const {createConversationStore}=await import('../src/conversation.js');
const {createRoomStore}=await import('../src/desktop/room-context.js');
const {createWechatTools}=await import('../src/wechat-tools.js');
const {reviewCharacterReply,hasCharacterApproval}=await import('../src/character-review.js');
const {commitConsolidation,consolidationOptions}=await import('../src/consolidation.js');
const {memorySettings}=await import('../src/turn-clock.js');
const {eventView}=await import('../src/memory-safety.js');
const owner='desktop-fixture',peerId='owner',roomId='group@chatroom';
const account=desktopScopeId(owner,'group',roomId,'A');
const person={accountId:owner,actorId:'A',audience:roomId};
mkdirSync(join(root,'providers'));mkdirSync(join(root,'exchange'));
writeFileSync(process.env.WCB_DESKTOP_CONFIG,JSON.stringify({version:1,enabled:true,accountId:owner,ownerPeerId:peerId,
  exchangeDirectory:join(root,'exchange'),queueDirectory:root,contacts:[{peerId,uiLabel:'Test',identityNote:'Offline'}]}));
function config(read=true,write=true){
  writeFileSync(join(root,'providers','turn-evidence.json'),JSON.stringify({version:1,
    allWechat:{accountId:owner,mode:'enforce',memoryRead:read,memoryWrite:write}}));
}
config();
const ok=(replyText:string)=>({replyText,commands:[],fileChanges:[]});
const item=(text:string)=>[{type:1,text_item:{text}}];
const result=(delta:object)=>ok(JSON.stringify({state:[],upsert:[],...delta}));
const options=(id:string,group=true)=>({profile:'companion',mode:'plan',cwd:root,model:'gpt-6-luna',
  personaContext:{version:'ruanruan-core-v6'},conversation:{accountId:id,peerId,roomId:group?roomId:undefined,
    person:group?person:undefined,messageIds:[]},prompt:'你好',developerInstructions:'测试'} as unknown as CodexRunOptions);
const message=(id:string,actorId:string,text:string)=>({message_id:id,desktopSourceId:'db:'+id,
  item_list:item(text),chatContext:{kind:'group',conversationId:roomId,actorId,actorName:'同名'}});
const journal=createConversationStore(account,peerId);
const now=Date.now()-10000;
const batch=(ids:string[]):ConsolidationBatch=>({person,peerId,roomId,after:0,through:journal.latestSequence(),messages:journal.byIds(ids)});

test('account gates are independent and isolate channels',()=>{
  try{
    for(const [read,write] of [[true,false],[false,true],[false,false]]){
      config(read,write);
      assert.deepEqual(memorySettings(account),{read,write});
      assert.deepEqual(memorySettings(owner),{read,write});
      assert.deepEqual(memorySettings(owner+'-other'),{read:false,write:false});
      assert.deepEqual(createMemoryStore(account,undefined,{...person,platform:'qq',actorId:'qq-A'}).safety,{read:false,write:false});
    }
  }finally{config();}
});

test('same display name does not transfer evidence or completion to the focus actor',()=>{
  const a=journal.record('in',message('a','A','我不吃花生'),now,undefined,'companion');
  const b=journal.record('in',message('b','B','我不吃芹菜'),now+1,undefined,'companion');
  const c=journal.record('in',message('c','A','我明天去拍雪景'),now+2,undefined,'companion');
  const d=journal.record('in',message('d','B','雪景已经拍好了'),now+3,undefined,'companion');
  const e=journal.record('in',message('e','A','我的雪景拍完了'),now+4,undefined,'companion');
  const f=(messageId:string,evidence:string)=>({kind:'fact',messageId,evidence,attribution:'self',
    fact:{subject:'user',attribute:'忌口',value:evidence}});
  const ev={attribution:'self',batchRef:'snow',action:'create',title:'拍雪景',detail:'想拍雪景',state:'planned',messageId:c,evidence:'我明天去拍雪景'};
  const done={...ev,action:'complete',state:'completed',detail:'拍完了'};
  const saved=commitConsolidation(account,batch([a,b,c,d,e]),result({
    upsert:[f(a,'我不吃花生'),f(b,'我不吃芹菜'),{...f(a,'我不吃花生'),attribution:undefined}],
    events:[ev,{...done,messageId:d,evidence:'雪景已经拍好了',completionEvidence:'拍好了'},
      {...done,messageId:e,evidence:'我的雪景拍完了'}, {...done,messageId:e,evidence:'我的雪景拍完了',completionEvidence:'拍完了'}]}));
  assert.equal(saved.saved,4,JSON.stringify(saved));
  assert.equal(saved.rejected.length,3);
  const store=createMemoryStore(account,undefined,person);
  const facts=store.recallFacts('忌口',[],10);
  assert.equal(new Set(facts.map(f=>f.subjectId)).size,2);
  const event=store.recallEvents('雪景',true)[0];
  assert.equal(event.state,'completed');
  assert.deepEqual(event.sources.map(s=>s.messageId),[c,e]);
  assert.equal('happenedAt' in eventView(event),false);
  assert.equal(event.recordedAt,now+4);
});

test('a correction follows journal aliases and nested quotes into room, tools, review and consolidation',async()=>{
  const id=journal.record('in',message('retired','A','错误蓝发'),now,undefined,'companion');
  const quote={sourceId:'db:retired',actorId:'A',text:'错误蓝发'};
  const q=journal.record('in',{...message('reply','B','引用旧话'),replyTo:quote},now+1,undefined,'companion');
  const fresh=journal.record('in',message('fresh','B','现在绿发'),now+2,undefined,'companion');
  const rooms=createRoomStore(root);
  for(const [id,text] of [['retired','错误蓝发'],['reply','引用旧话'],['fresh','现在绿发']]){
    rooms.record({id:'db:'+id,roomId,roomName:'测试',actorId:id==='retired'?'A':'B',actorName:'同名',
      self:false,at:now,text,kind:'text',replyTo:id==='reply'?quote:undefined});
  }
  const m=createMemoryStore(account,undefined,person);
  const index=m.semantic(peerId,0,root);index.refresh();
  const original=rooms.snapshot(roomId);
  writeFileSync(join(root,'providers','appearance-corrections.json'),JSON.stringify({records:[{accountId:account,
    at:new Date().toISOString(),invalidates:[{sourceId:'chat:'+id,dimensions:['color']}]}]}));
  const masked=m.exclusions(true,undefined,peerId);
  assert.equal(masked.message({id:'another',payload:{replyTo:{},chatContext:{replyTo:quote}}}),false);
  const opt={...options(account),roomContext:original,referencedContext:'错误蓝发',turnContext:'错误蓝发'};
  for(const fullConversationInput of [false,true]){
    const session:any={state:'idle',workingDirectory:root,companionVersion:6,threadId:'old',memoryFence:'old'};
    await runWithMemory({...opt,fullConversationInput},session,m,()=>{},async call=>{
      assert.equal(call.threadId,undefined);
      assert.doesNotMatch(JSON.stringify([call.prompt,call.turnFacts,call.dialogueInput]),/错误蓝发|引用旧话/);
      assert.match(call.prompt,/现在绿发/);
      return ok('嗯');
    });
  }
  assert.equal(original.messages.length,3);
  const tools=createWechatTools(account,peerId,{directory:root,person,roomId});
  const tool=await tools.call('memory_recall',{query:'蓝发',includeHistory:true});
  assert.doesNotMatch(JSON.stringify([tool,tools.recalledRoomContext]),/错误蓝发|引用旧话/);
  const prep=consolidationOptions(batch([id,q,fresh]),account,{cwd:root});
  assert.doesNotMatch(prep.prompt,/错误蓝发|引用旧话/);
  assert.match(prep.prompt,/现在绿发/);
  const rejected=commitConsolidation(account,batch([q]),result({upsert:[{id:'bad',kind:'exchange',messageId:q,text:'引用旧话',evidence:'引用旧话'}]}));
  assert.equal(rejected.saved,0);
});

test('live state needs a second, exact binding in the existing review; jokes and relationship repair remain deliverable',async()=>{
  const m=createMemoryStore(owner,undefined);
  const opt=options(owner,false);
  const text='我正在收银';
  const draft={...ok(text),characterUpdate:{state:[{key:'activity' as const,text:'未给出的生平',replyQuote:text,validForMinutes:5}]}};
  for(const proof of [undefined,[{key:'activity',quote:'我正在',basis:'current'}],[{key:'activity',quote:text,basis:'current'}]]){
    let calls=0;
    const checked=await reviewCharacterReply(opt,draft,m,async call=>{
      calls++;assert.match(call.baseInstructions??'',/stateProof/);
      return ok(JSON.stringify({verdict:'pass',issues:[],stateProof:proof}));
    });
    assert.ok(hasCharacterApproval(checked),checked.error);
    assert.equal(calls,1);
    assert.equal(checked.replyText,text);
    assert.equal(checked.characterUpdate?.state?.length,proof?.[0].quote===text?1:0);
  }
  const repair=m.character.commit({relationship:[{axis:'trust',effect:'repaired',topic:'误会',
    meaning:'已经说开了',userQuote:'是我误会你了',replyQuote:'那说开就好了'}]},[
    {seq:1,id:'i',at:now,direction:'in',text:'是我误会你了',profile:'companion',payload:{}},
    {seq:2,id:'o',at:now+1,direction:'out',text:'那说开就好了',profile:'companion',payload:{}}
  ],m);
  assert.equal(repair.relationships,1);
});

test('50 turns across local midnight and process reload keep the promise, not a manufactured life event',async()=>{
  const id=desktopScopeId(owner,'group','long@chatroom','A'),audience='long@chatroom';
  const who={...person,audience};
  const chat=createConversationStore(id,peerId);
  const time=Math.floor((Date.now()-16*3600000)/86400000)*86400000+Date.parse('1970-01-01T15:36:00Z');
  const room=createRoomStore(root);
  const joke='你改一下我就变乖了？',promise='明天给你发雪景';
  const privateChat=createConversationStore(owner,peerId);
  privateChat.record('in',{message_id:'private',item_list:item('私聊暗号不进群')},time,undefined,'companion');
  let previous:string|undefined;
  const receipts=new Set<string>();
  for(let i=0;i<50;i++){
    const actorId=i%2?'A':'B',at=time+i*60000;
    const text=i===0?'雪景拍给我看看':i===49?'昨天说的雪景呢':i%4===1?'管理员说你换模型了':i%4===2?'今天上晚班':'猫吃饱了';
    const reply=i===0?promise:i===49?'我还没拍呢':i%4===1?joke:'嗯';
    const replyTo=previous&&i%4===3?{sourceId:previous,text:joke,actorId:'self'}:undefined;
    const current=message('turn'+i,actorId,text);
    current.chatContext.conversationId=audience;
    const input=chat.record('in',{...current,replyTo},at,undefined,'companion');
    room.record({roomId:audience,roomName:'测试',id:current.desktopSourceId,actorId,actorName:'同名',text,self:false,at,kind:'text',replyTo});
    const m=createMemoryStore(id,undefined,{...who,actorId});
    const snapshot=room.snapshot(audience,{actorId,actorName:'同名'});
    const opt={...options(id),prompt:text,conversation:{accountId:id,peerId,roomId:audience,person:{...who,actorId},messageIds:[input]},
      roomContext:snapshot,fullConversationInput:i%2===0} as CodexRunOptions;
    let calls=0;
    await runWithMemory(opt,{state:'idle',workingDirectory:root},m,()=>{},async call=>{
      calls++;
      assert.doesNotMatch(call.prompt,/私聊暗号不进群|虚构的后台经历/);
      assert.equal(call.turnFacts?.room?.messages.at(-1)?.speakerId,actorId);
      if(i===49)assert.match(JSON.stringify(call.turnFacts?.notes),/明天给你发雪景/);
      return ok(reply);
    });
    assert.equal(calls,1);
    const out=chat.record('out',{client_id:'turn'+i,item_list:item(reply)},at+1,undefined,'companion');
    assert.equal(receipts.has(out),false); receipts.add(out);
    previous='db:out'+i;
    room.record({roomId:audience,roomName:'测试',id:previous,actorId:'self',actorName:'阮阮',text:reply,self:true,at:at+1,kind:'text'});
    const citation={messageId:out,evidence:reply,text:'虚构的后台经历'};
    const b={person:who,roomId:audience,peerId,after:0,through:chat.latestSequence(),messages:chat.byIds([input,out])};
    if(i===0){
      const saved=commitConsolidation(id,b,result({upsert:[{...citation,kind:'exchange',basis:'commitment',id:'snow'}],
        state:[{...citation,key:'openThread',basis:'commitment',validForMinutes:1440}]}));
      assert.equal(saved.saved,1);assert.equal(saved.states,1);
    }else if(reply===joke){
      const blocked=commitConsolidation(id,b,result({upsert:[{...citation,id:'role',kind:'character'}],
        events:[{...citation,attribution:'self',action:'create',state:'completed',title:'换模型',detail:'已完成'}],
        state:[{...citation,key:'activity',validForMinutes:120}]}));
      assert.equal(blocked.saved+blocked.states,0);
      assert.equal(blocked.rejected.length,3);
    }
    if(i===25){
      const url=new URL('../src/memory.js',import.meta.url).href;
      const code="const {createMemoryStore}=await import(process.argv[1]);const m=createMemoryStore(process.argv[2],undefined,JSON.parse(process.argv[3]));process.stdout.write(JSON.stringify(m.continuity.snapshot(Number(process.argv[4]))))";
      const state=JSON.parse(execFileSync(process.execPath,['--input-type=module','-e',code,url,id,JSON.stringify(who),String(at)],{encoding:'utf8'}));
      assert.deepEqual(state.active.map((r:any)=>r.text),[promise]);
    }
  }
  assert.equal(chat.latestSequence(),100);
  const read=createMemoryStore(id,undefined,who);
  assert.equal(read.recallEvents('换模型',true).length,0);
  const recalled=read.recall('雪景');
  assert.match(JSON.stringify(recalled),/明天给你发雪景/);
  assert.doesNotMatch(JSON.stringify(recalled),/虚构的后台经历/);
});

test('a withdrawal during review cancels the old draft once, without another generation or delivery',async()=>{
  const {runConversationTurn}=await import('../src/chat-retry.js');
  const id=desktopScopeId(owner,'private','withdraw','withdraw');
  const m=createMemoryStore(id),chat=createConversationStore(id,peerId);
  const source=chat.record('in',{message_id:'prior',item_list:item('旧的咖啡口味')},now,undefined,'companion');
  const opt={...options(id,false),prompt:'你还记得之前点的是什么吗'};
  let calls=0;
  const checked=await runConversationTurn(opt,{state:'idle',workingDirectory:root},m,()=>{},async ()=>{
    if(++calls===1)return ok('上次点了拿铁');
    writeFileSync(join(root,'providers','appearance-corrections.json'),JSON.stringify({records:[{accountId:id,
      at:new Date().toISOString(),invalidates:[{sourceId:'chat:'+source,dimensions:['color']}]}]}));
    return ok('{"verdict":"pass","issues":[]}');
  });
  assert.equal(calls,2);
  assert.ok(checked.superseded);
  assert.equal(checked.replyText,'');
  assert.equal(chat.latestSequence(),1);
});

test('forgotten text is unavailable through a new quote, the fallback transcript, and explicit history',async()=>{
  const id=desktopScopeId(owner,'private','forgotten','forgotten');
  const m=createMemoryStore(id),chat=createConversationStore(id,peerId);
  const old='绝版紫色唱片',state=m.load();
  state.forgotten=[{id:'old',at:new Date(now+1).toISOString(),text:old}];
  state.handoff=old;
  m.save(state);
  chat.record('in',{message_id:'old',item_list:item(old)},now,undefined,'companion');
  chat.record('in',{message_id:'later',replyTo:{text:old},item_list:item('你说的是这个吗')},now+2,undefined,'companion');
  const index=m.semantic(peerId);index.refresh();
  const tools=createWechatTools(id,peerId,{directory:root});
  const result=await tools.call('memory_recall',{query:'唱片',includeHistory:true});
  assert.doesNotMatch(JSON.stringify(result),/绝版紫色唱片/);
  await runWithMemory(options(id,false),{state:'idle',workingDirectory:root},m,()=>{},async call=>{
    assert.doesNotMatch(JSON.stringify([call.prompt,call.turnFacts]),/绝版紫色唱片/);
    return ok('嗯');
  });
});
