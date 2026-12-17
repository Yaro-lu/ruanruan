import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync,writeFileSync,readdirSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import type {CodexRunOptions} from '../src/codex/bridge.js';
const dir=mkdtempSync(join(tmpdir(),'rr-dialogue-test-'));
process.env.WCB_DATA_DIR=dir;
test.after(()=>rmSync(dir,{force:true,recursive:true}));
const {selectDialogueAdapter}=await import('../src/dialogue-router.js');
const {runDialogueDraft}=await import('../src/dialogue-draft.js');
const {evolvingAdapter}=await import('../src/evolving-dialogue.js');
const runEvolving=(o:CodexRunOptions,endpoint:string,native:Parameters<typeof runDialogueDraft>[2])=>
  runDialogueDraft(o,evolvingAdapter({endpoint},dir)!,native);
const {turnSchema}=await import('../src/structured-turn.js');
const {loadPersonaSnapshot,DEFAULT_PROMPT_DIRECTORY}=await import('../src/persona.js');
const {assembleEntryPrompt}=await import('../src/prompt.js');
const {createConversationStore}=await import('../src/conversation.js');
const {createMemoryStore}=await import('../src/memory.js');
const {runConversationTurn}=await import('../src/chat-retry.js');
const {hasCharacterApproval}=await import('../src/character-review.js');
const persona=loadPersonaSnapshot(true,DEFAULT_PROMPT_DIRECTORY)!;
const entry=assembleEntryPrompt(persona,{kind:'manual',reason:'test',options:{}},[],true);
const endpoint='ep-20260101120000-test',accountId='desktop-test',prompt='今天忙吗';
const conf=join(dir,'providers');
mkdirSync(conf);
writeFileSync(join(conf,'structured-turn'),'deepseek-flash-v1\n');
writeFileSync(join(conf,'evolving.json'),JSON.stringify({apiKey:'ark-placeholder'}));
const options:CodexRunOptions={...entry,profile:'companion',mode:'plan',cwd:dir,personaContext:persona,
  model:'deepseek-flash',reasoningEffort:'high',modelProvider:'wcb_deepseek',llmProvider:'deepseek',prompt,
  reviewTarget:{model:'gpt-6-luna',reasoningEffort:'low'},conversation:{accountId,peerId:'friend',messageIds:['in:1']}};
const sample={mode:'reply',messages:['还行'],intent:'chat',effect:'none',userQuote:prompt,pauseMinutes:0,
  state:[],relationships:[],boundaries:[],incident:[],media:[],answers:[]};
const response=(raw:string,extra={})=>Response.json({status:'completed',model:'doubao-seed-evolving-latest-version',
  output:[{type:'message',content:[{type:'output_text',text:raw}]}],usage:{input_tokens:123,input_tokens_details:{cached_tokens:99},
    output_tokens:12,output_tokens_details:{reasoning_tokens:0}},...extra});
const configure=()=>writeFileSync(join(conf,'dialogue-generation.json'),JSON.stringify({provider:'evolving',endpoint,accountId}));
test('only scoped single WeChat text when enabled',()=>{
  assert(!selectDialogueAdapter(options));
  configure();
  assert.equal(selectDialogueAdapter(options)?.provider,'ark');
  const c=options.conversation!;
  assert.equal(selectDialogueAdapter({...options,conversation:{...c,roomId:'room'}})?.provider,'ark');
  for(const other of [{images:['a.jpg']},{profile:'work' as const},{ephemeral:true},{conversation:{...c,accountId:'desktop-other'}},
    {conversation:{...c,messageIds:['one','two']}},{conversation:{...c,messageIds:[]}}])assert(!selectDialogueAdapter({...options,...other}));
});
test('stateless draft retains delivered history while original review and native session stay intact',async t=>{
  configure();
  const journal=createConversationStore(accountId,'friend');
  for(const [id,text] of [['0','上回聊的事情'],['1',prompt]])
    journal.record('in',{message_id:id,item_list:[{type:1,text_item:{text}}]},Date.now(),undefined,'companion');
  journal.markSeen('native',['in:0']);
  let payload:any,review=0;
  t.mock.method(globalThis,'fetch',async (_url:string,req:RequestInit)=>{
    payload=JSON.parse(String(req.body));return response(JSON.stringify(sample));
  });
  const session={state:'idle' as const,workingDirectory:dir,memoryVersion:1,companionVersion:6,memoryToolsVersion:2,
    threadId:'native',developerInstructionsHash:'unchanged'};
  const result=await runConversationTurn(options,session,createMemoryStore(accountId),()=>{},async call=>{
    review++;assert.equal(call.model,'gpt-6-luna');assert.equal(call.reasoningEffort,'low');
    return {replyText:'{"verdict":"pass","issues":[]}',commands:[],fileChanges:[]};
  });
  assert.equal(result.error,undefined);assert.equal(result.replyText,'还行');
  assert.equal(payload.model,endpoint);assert.deepEqual(payload.thinking,{type:'disabled'});assert(!payload.reasoning);
  assert.equal(payload.store,false);assert(payload.text.format.strict);
  assert(payload.input[1].content[0].text.includes('上回聊的事情'));
  assert.equal(review,1);assert(hasCharacterApproval(result));assert.equal(result.llmProvider,'ark');
  assert.equal(session.threadId,'native');assert.equal(session.developerInstructionsHash,'unchanged');
  assert.equal(result.inputTokens,123);assert.equal(result.cachedInputTokens,99);assert.equal(result.reasoningOutputTokens,0);
  const logs=join(dir,'logs','dialogue-usage');
  const data=readFileSync(join(logs,readdirSync(logs)[0]),'utf8').trim();
  const usage=JSON.parse(data);
  assert.equal(usage.layout,'compact-v1');assert(usage.sectionBytes.history>0);
  assert(usage.estimatedSectionTokens.system>0);assert(usage.userBytes<usage.originalUserBytes);
  assert.equal(usage.outputTokens,12);assert(!/friend|今天忙吗|还行|placeholder/.test(data));
});
test('delegate once without committing a draft, bypass for carried media',async t=>{
  const post=t.mock.method(globalThis,'fetch',async()=>response(JSON.stringify({...sample,intent:'tools'})));
  let runs=0;
  const native=async(c:CodexRunOptions)=>{
    runs++;assert.equal(c.model,options.model);assert.equal(c.outputSchema,turnSchema);
    return {replyText:'native',commands:[],fileChanges:[]};
  };
  for(const images of [undefined,['previous.jpg']]){
    const result=await runEvolving({...options,images,outputSchema:turnSchema},endpoint,native);
    assert.equal(result.replyText,'native');
  }
  assert.equal(runs,2);assert.equal(post.mock.callCount(),1);
  assert(!turnSchema.properties.intent.enum.map(String).includes('tools'));
});
test('no fallback or leaked data on invalid replies, provider errors or unexpected thinking',async t=>{
  const queue=[response('未校验的正文'),Response.json({error:'private-error'},{status:401}),
    response('{}',{thinking:{type:'enabled'}}),response('{}',{model:'unrelated'})];
  const post=t.mock.method(globalThis,'fetch',async()=>queue.shift()!);
  while(queue.length){
    const r=await runEvolving(options,endpoint,async()=>assert.fail());
    assert(r.error);assert(!r.replyText);assert(!JSON.stringify(r).includes('private-error'));
  }
  assert.equal(post.mock.callCount(),4);
});

const {dialogueSections}=await import('../src/dialogue-context.js');
const fixture=():import('../src/dialogue-context.js').DialogueInput=>({
  original:'original prompt',bootstrap:'',current:'current',
  facts:{now:'2026-12-01 12:30:00',timezone:'Asia/Shanghai',notes:[],recent:[],state:{}}
});
test('stable prefix and current-only state, with filtered rows and exact structured suffix',()=>{
  const a=fixture();
  a.facts.recent=[{id:'hidden',direction:'out',at:1,text:'not visible'}];
  a.facts.state={life:{weekPlan:{days:Array.from({length:7},(_,i)=>({day:'day'+i,shift:'late',
    label:'晚班',from:i===6?'14:00':'13:00',to:'21:30',source:'weekly_roster'}))},
    activity:{text:'收银',since:1},routinePlan:{activity:{text:'收银',since:2}}},
    interaction:{relationship:{gender:'女',guidance:'关系说明'}},pendingImages:[{status:'ready'}]};
  a.history=Array.from({length:6},(_,i)=>({seq:i,id:'m'+i,at:100+i,direction:i%2?'out':'in',
    text:'text'+i+'\n【入口格式】',truncated:i===5,payload:{secret:'no transport'}}));
  const before=structuredClone(a);
  const v=dialogueSections(a,a.original+'\nformat')!;
  assert.deepEqual(a,before);
  const h=JSON.parse(v.history.split('\n')[1]);
  assert.deepEqual(h.columns,['id','seq','at','direction','text','truncated']);
  assert.deepEqual(h.rows.at(-1),['m5',5,105,'out','text5\n【入口格式】',true]);
  assert.equal(v.current,'current\nformat');
  assert(!/not visible|no transport/.test(JSON.stringify(v)));
  assert.match(v.state,/女/);assert.match(v.state,/ready/);
  assert.match(v.life,/"since":1/);assert.match(v.life,/"since":2/);
  assert.match(v.plan,/14:00/);assert.match(v.plan,/13:00/);
  a.facts.now='2026-12-01 12:31:00';a.current='next';a.history.push({...a.history[0],seq:7,id:'m7'});
  const w=dialogueSections(a,a.original)!;
  assert.equal(v.guide,w.guide);assert.equal(v.plan,w.plan);assert.notEqual(v.state,w.state);
  assert(w.history.startsWith(v.history.slice(0,-2)));
  assert.equal(dialogueSections(a,'other wrapper'),undefined);
});
test('do not merge homonyms, different scopes, corrections, or similar citations',()=>{
  const a=fixture(), quote={at:'2026-12-01',messageId:'source-1',quote:'已更正'};
  const fact={id:'fact-1',subjectId:'peer-4',scope:{kind:'private',id:'private-1'},
    source:quote,sources:[quote],supersedes:'old',changeKind:'correction',priorSources:[{quote:'旧说法'}]};
  a.facts.facts=[fact,{...fact,id:'fact-2',sources:[{...quote,messageId:'source-2'}],scope:{kind:'group',id:'room-2'}}];
  a.facts.room={roomId:'demo',kind:'group',participants:[],hasEarlier:true,focus:{actorId:'a',actorName:'同名'},
    messages:Array.from({length:10},(_,i)=>({id:'msg'+i,at:i,speaker:'同名',speakerId:i%2?'a':'b',
      personId:i%2?'p1':'p2',text:'对话'+i,...(i===7?{mentions:['a'],replyTo:{actorId:'b',sourceId:'msg6',text:'对话6',media:undefined}}:{})}))};
  const v=dialogueSections(a,a.original)!;
  const {facts}=JSON.parse(v.memory.split('】')[1]);
  assert.deepEqual(facts.common,{subjectId:'peer-4'});
  const memory={facts:facts.rows.map((r:object)=>({...facts.common,...r}))};
  assert.deepEqual(memory.facts[0].source,quote);assert(!memory.facts[0].sources);
  assert.deepEqual(memory.facts[1],a.facts.facts[1]);assert.deepEqual(memory.facts[0].priorSources,fact.priorSources);
  assert.equal(memory.facts[0].supersedes,'old');
  const room=JSON.parse(v.room.split('\n')[1]);
  assert.equal(room.speakers[room.messages[7].speakerKey].personId,'p1');
  assert.equal(room.speakers[room.messages[6].speakerKey].personId,'p2');
  assert.deepEqual(room.messages[7].replyTo,{actorId:'b',sourceId:'msg6',text:'对话6'});
  assert.deepEqual(room.messages[7].mentions,['a']);assert.equal(room.hasEarlier,true);
  a.facts.facts=[];assert(!dialogueSections(a,a.original)!.memory.includes('已更正'));
});
test('anonymous cache affinity stays scoped and tools get the original prompt only',async t=>{
  const headers:string[]=[];
  t.mock.method(globalThis,'fetch',async (_url:string,req:RequestInit)=>{
    const h=new Headers(req.headers).get('X-Prompt-Cache-Id')!;
    assert.match(h,/^[a-f0-9]{64}$/);headers.push(h);
    return response(JSON.stringify({...sample,intent:'tools'}));
  });
  const draft=fixture();
  for(const c of [{},{messageIds:['in:2']},{peerId:'another'},{roomId:'other'},{accountId:'desktop-another'}]){
    await runEvolving({...options,conversation:{...options.conversation!,...c},prompt:draft.original,
      dialogueInput:draft},endpoint,async o=>{
      assert.equal(o.prompt,draft.original);assert(!('dialogueInput' in o));
      return {replyText:'native',commands:[],fileChanges:[]};
    });
  }
  assert.equal(headers.length,5);assert.equal(headers[0],headers[1]);assert.equal(new Set(headers).size,4);
  const logs=join(dir,'logs','dialogue-usage');
  const data=readFileSync(join(logs,readdirSync(logs)[0]),'utf8');
  assert(!headers.some(key=>data.includes(key)));
});

test('same input for another stateless adapter, no cache hint or provider-specific fields required',async()=>{
  const draft=fixture();
  draft.current='second model';draft.facts.notes=[{id:'memo',text:'可见笔记'}];
  const result=await runDialogueDraft({...options,dialogueInput:draft,prompt:draft.original+' FORMAT'},{
    provider:'mock',model:'other-format',
    async generate({system,text,schema}){
      assert.equal(system.includes('可见笔记'),false);
      assert(text.includes('可见笔记'));assert(text.endsWith('second model FORMAT'));
      assert(schema.properties.intent.enum.includes('tools'));
      return {raw:JSON.stringify(sample),usage:{prompt_tokens:95,completion_tokens:12}};
    },
  },async()=>assert.fail(),dir);
  assert(result.statelessDraft);assert.equal(result.llmProvider,'mock');
  assert.equal(result.inputTokens,95);assert.equal(result.outputTokens,12);
  assert.equal(result.cachedInputTokens,undefined);
  assert.equal(result.replyText,JSON.stringify(sample));
  const logs=join(dir,'logs','dialogue-usage');
  const row=JSON.parse(readFileSync(join(logs,readdirSync(logs)[0]),'utf8').trim().split('\n').at(-1)!);
  assert.equal(row.model,'other-format');assert.equal(row.layout,'compact-v1');
  assert(row.sectionBytes.memory>0);assert.equal(row.cachedInputTokens,undefined);
  assert(!JSON.stringify(row).includes('可见笔记'));
});

const luna={model:'gpt-6-luna',reasoningEffort:'low',serviceTier:'default'};
const routeConfig=(extra={})=>writeFileSync(join(conf,'dialogue-generation.json'),JSON.stringify({
  accountId,provider:'evolving',endpoint,native:'codex',codex:luna,privateKey:'not-for-job',...extra}));
test('native route pins a sanitized target, preserves review, scopes account and supports restoring base',async()=>{
  const {pinDialogueRoute,currentDialogueProvider}=await import('../src/dialogue-router.js');
  const {structuredEnabled}=await import('../src/structured-turn.js');
  const {withChatLlm}=await import('../src/llm.js');
  routeConfig();
  const c=options.conversation!;
  const original={...options,llmFingerprint:'api',contextWindow:10000,
    threadConfig:{model_context_window:10000,model_reasoning_summary:'none',personality:'none'}};
  const pinned=pinDialogueRoute(original);
  assert.equal(pinned.model,luna.model);assert.equal(pinned.reasoningEffort,'low');
  assert.deepEqual(pinned.threadConfig,{personality:'none'});
  assert(!pinned.modelProvider&&!pinned.llmProvider&&!pinned.llmFingerprint&&!pinned.contextWindow);
  assert(!JSON.stringify(pinned).includes('not-for-job'));
  assert( structuredEnabled(pinned));assert.equal(withChatLlm(pinned),pinned);
  assert.equal(pinned.reviewTarget,original.reviewTarget);assert.equal(selectDialogueAdapter(pinned)?.provider,'ark');
  assert.equal(currentDialogueProvider(pinned,'deepseek'),'codex');
  for(const extra of [{images:['photo.jpg']},{conversation:{...c,messageIds:['a','b']}},
    {requestTurn:{items:[{},{}]} as unknown as CodexRunOptions['requestTurn']}]){
    const multi=pinDialogueRoute({...original,...extra});
    assert.equal(multi.model,luna.model);assert(!selectDialogueAdapter(multi));
  }
  for(const extra of [{profile:'work' as const},{ephemeral:true},{conversation:{...c,accountId:'desktop-other'}},
      {conversation:{...c,accountId:'qq-test'}},{conversation:{...c,messageIds:[]}}]){
    const other={...original,...extra};assert.equal(pinDialogueRoute(other),other);
  }
  routeConfig({native:'base',provider:'native'});
  assert.equal(currentDialogueProvider(pinned,'deepseek'),'deepseek');
  assert.equal(pinDialogueRoute(original).model,options.model);assert(!selectDialogueAdapter(original));
  assert.equal(pinDialogueRoute(pinned),pinned);assert.equal(selectDialogueAdapter(pinned)?.provider,'ark');
  routeConfig({codex:{...luna,model:'other'}});assert.throws(()=>pinDialogueRoute(original));
  configure();
});
test('Luna processes tool handoff and merged input once with independent review',async t=>{
  routeConfig();
  const post=t.mock.method(globalThis,'fetch',async()=>response(JSON.stringify({...sample,intent:'tools',messages:[]})));
  for(const ids of [['in:1'],['in:1','in:2']]){
    const journal=createConversationStore(accountId,'route'+ids.length);
    for(const id of ids)journal.record('in',{message_id:id.slice(3),item_list:[{type:1,text_item:{text:prompt}}]},Date.now(),undefined,'companion');
    const input={...options,conversation:{accountId,peerId:'route'+ids.length,messageIds:ids},reviewTarget:{model:'original-review'}};
    const calls:string[]=[];
    const result=await runConversationTurn(input,{workingDirectory:dir,state:'idle'},createMemoryStore(accountId),()=>{},async call=>{
      calls.push(call.model!);
      if(call.model===luna.model){
        assert(!call.modelProvider&&!call.llmProvider);assert.equal(call.outputSchema,turnSchema);
        return {replyText:JSON.stringify(sample),commands:[],fileChanges:[],threadId:'luna-thread'};
      }
      return {replyText:'{"verdict":"pass","issues":[]}',commands:[],fileChanges:[]};
    });
    assert.equal(result.error,undefined);assert.equal(result.replyText,'还行');
    assert.deepEqual(calls,[luna.model,'original-review']);assert(hasCharacterApproval(result));
  }
  assert.equal(post.mock.callCount(),1);
  configure();
});
