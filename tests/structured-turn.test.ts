import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import type {CodexRunOptions,CodexRunResult} from '../src/codex/bridge.js';
const dir=mkdtempSync(join(tmpdir(),'rr-structured-test-'));
process.env.WCB_DATA_DIR=dir;
test.after(()=>rmSync(dir,{force:true,recursive:true}));
const {generateStructured,structuredEnabled,structuredInstructions,decodeStructuredTurn,turnSchema}=await import('../src/structured-turn.js');
const {loadPersonaSnapshot,DEFAULT_PROMPT_DIRECTORY,CHAT_BREAK}=await import('../src/persona.js');
const {assembleEntryPrompt}=await import('../src/prompt.js');
const {CHARACTER_STATE_MARKER,parseCharacterReply}=await import('../src/character-turn.js');
const {createConversationStore}=await import('../src/conversation.js');
const {createMemoryStore}=await import('../src/memory.js');
const {runConversationTurn}=await import('../src/chat-retry.js');
const {hasCharacterApproval}=await import('../src/character-review.js');
const persona=loadPersonaSnapshot(true,DEFAULT_PROMPT_DIRECTORY)!;
const entry=assembleEntryPrompt(persona,{kind:'manual',reason:'test',options:{}},[],true);
const prompt='颜色呢？平时怎么扎？';
const options:CodexRunOptions={...entry,profile:'companion',mode:'plan',cwd:dir,personaContext:persona,
  model:'deepseek-flash',reasoningEffort:'high',modelProvider:'wcb_deepseek',llmProvider:'deepseek',prompt,
  conversation:{accountId:'desktop-test',peerId:'friend',messageIds:['in:1']}};
const sample={mode:'reply',messages:['绿的','扎高马尾'],intent:'chat',effect:'none',userQuote:prompt,pauseMinutes:0,
  state:[],relationships:[],boundaries:[],incident:[],media:[],answers:[]};
const result=(replyText:string):CodexRunResult=>({replyText,commands:[],fileChanges:[]});
const wire=(props:object={})=>result(JSON.stringify({...sample,...props}));
const decode=(props:object={},extra:Partial<CodexRunResult>={},o=options)=>parseCharacterReply(
  decodeStructuredTurn({...wire(props),...extra},o,[prompt]),true);

test('opt in only the specified provider, V2 and foreground conversation',()=>{
  const conf=join(dir,'providers');mkdirSync(conf);
  assert(!structuredEnabled(options));
  writeFileSync(join(conf,'structured-turn'),'deepseek-flash-v1\n');
  assert(structuredEnabled(options));
  for(const mod of [{model:'other'},{llmProvider:'other'},{personaContext:undefined},{conversation:undefined},
    {outputSchema:{}},{profile:'work' as const},{profile:'consolidation' as const},
    {conversation:{...options.conversation!,accountId:'qq-test'}}])assert(!structuredEnabled({...options,...mod}));
});
test('portable structured opt-in requires the exact native provider and model',()=>{
  const path=join(dir,'providers','structured-turn');
  const other={...options,llmProvider:'provider-b',model:'model-b'};
  try{
    writeFileSync(path,JSON.stringify({version:1,provider:'provider-b',model:'model-b'}));
    assert(structuredEnabled(other));
    assert(!structuredEnabled(options));
    assert(!structuredEnabled({...other,model:'other'}));
    assert(!structuredEnabled({...other,llmProvider:'other'}));
    assert(!structuredEnabled({...other,profile:'work'}));
    writeFileSync(path,'{}');
    assert(!structuredEnabled(other));
  }finally{writeFileSync(path,'deepseek-flash-v1\n');}
});
test('keep personality core intact and replace old wire instructions in the generation copy',()=>{
  const s=structuredInstructions(entry.developerInstructions);
  assert(s.startsWith(persona.instructions.split('## 二、')[0]));
  for(const x of [CHARACTER_STATE_MARKER,CHAT_BREAK,'[[ASSET:'])assert(!s.includes(x),x);
  assert(entry.developerInstructions.includes(CHARACTER_STATE_MARKER));
});
test('part numbers and state use actual source bubbles',()=>{
  const requestTurn={items:[{},{}]} as NonNullable<CodexRunOptions['requestTurn']>;
  const answers=[{request:2,parts:[2],disposition:'answer'}];
  const r=decode({state:[{key:'activity',replyQuote:'扎高马尾',validForMinutes:3}],answers,
    boundaries:[{topic:'造型',meaning:'公开',scope:'topic',sharing:'open',part:2,userQuote:'颜色呢'}]},
    {},{...options,requestTurn});
  assert.deepEqual(r.answers,answers);
  assert.equal(r.update?.state?.[0].text,'扎高马尾');
  assert.equal(r.update?.stance?.replyQuote,'扎高马尾');
  assert.equal(r.reply,'绿的\n'+CHAT_BREAK+'\n扎高马尾');
});
test('proposal and asset IDs must match real tool results',()=>{
  const id='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const r=decode({media:[{kind:'generate',id}]},{imageRequests:[{id} as any]});
  assert.equal(r.update?.imageRequestId,id);
  assert.equal(decode({media:[{kind:'asset',id:'x'}]},{mediaCandidates:[{asset_id:'x'} as any]}).reply.split('\n').at(-1),'[[ASSET:x]]');
  assert.equal(decode({media:[{kind:'cancel',id}]},{},{...options,turnFacts:{state:{pendingImages:[{id}]}} as any}).update?.cancelImageTaskId,id);
});
test('repair and pause retain explicit evidence',()=>{
  const incident=[{topic:'误会',incidentId:'incident_001',repair:'completed',replyQuote:'没事了',refusalMessageId:'',refusalQuote:''}];
  const r=decode({mode:'pause',effect:'repair',pauseMinutes:5,incident,messages:['没事了']});
  assert.equal(r.update?.social?.minutes,5);
  assert.equal(r.update?.social?.repair,'completed');
  assert.equal(r.update?.social?.incidentId,'incident_001');
});
for(const [why,props] of Object.entries({
  'state without evidence':{state:[{key:'activity',validForMinutes:10,replyQuote:'吃午饭，准备出门'}]},
  'state with unrelated text':{state:[{key:'activity',validForMinutes:10,replyQuote:'绿的',text:'出门'}]},
  'invalid minutes':{state:[{key:'activity',validForMinutes:125,replyQuote:'绿的'}]},
  'no messages':{messages:[]},'fake asset':{media:[{kind:'asset',id:'abc'}]},
  'invalid image':{media:[{kind:'generate',id:'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'}]},
  'spoofed delimiter':{messages:[CHAT_BREAK]},'leaked protocol':{messages:['quiet']},
  'unasked':{answers:[{request:1,parts:[1],disposition:'answer'}]},
  'quiet with body':{mode:'quiet'},'unknown properties':{foo:1},'pause bounds':{mode:'pause',pauseMinutes:0},
  'bad shape':{messages:null},'raw media':{messages:['[[ASSET:x]]']},
}))test('reject '+why,()=>assert.throws(()=>decode(props)));

test('late accepted input, no retries and no model payload exposed on invalid output',async()=>{
  let calls=0;
  const good=await generateStructured(options,async c=>{
    assert.equal(c.outputSchema,turnSchema);
    return {...wire({userQuote:'补充'}),acceptedInputIds:['in:2']};
  },ids=>{assert.deepEqual(ids,['in:1','in:2']);return [prompt,'补充'];});
  assert.equal(parseCharacterReply(good.replyText).update?.social?.userQuote,'补充');
  const bad=await generateStructured(options,async()=>{calls++;return result('not JSON')},()=>[prompt]);
  assert(bad.error);assert.equal(bad.replyText,'');assert.equal(calls,1);
});

test('real chat pipeline uses schema only on generation, keeps GPT review and quiet path',async()=>{
  const journal=createConversationStore('desktop-test','friend');
  journal.record('in',{message_id:'1',item_list:[{type:1,text_item:{text:prompt}}]},Date.now(),undefined,'companion');
  for(const quiet of [true,false]){
    let review=0,generation=0;
    const draft=await runConversationTurn({...options,reviewTarget:{model:'gpt-6-luna',reasoningEffort:'low'}},
      {state:'idle',workingDirectory:dir,memoryVersion:1,companionVersion:6},createMemoryStore('desktop-test'),()=>{},async call=>{
        if(call.profile==='companion'){
          generation++;assert.equal(call.outputSchema,turnSchema);
          assert.equal(call.model,'deepseek-flash');assert.equal(call.reasoningEffort,'high');
          return wire(quiet?{messages:[],mode:'quiet'}:{});
        }
        review++;assert.equal(call.model,'gpt-6-luna');assert.notEqual(call.outputSchema,turnSchema);
        return result('{"verdict":"pass","issues":[]}');
      });
    assert.equal(generation,1);assert.equal(review,quiet?0:1);
    assert.equal(draft.error,undefined);assert(hasCharacterApproval(draft));
    assert.equal(draft.replyDisposition,quiet?'no_reply':undefined);
  }
});

test('resumed single plain line requires independent review, carries no state or actions',async()=>{
  const resumed={...options,threadId:'prior',reviewTarget:{model:'gpt-6-luna',reasoningEffort:'low' as const}};
  const raw={...result('你好'),toolCalls:0};
  const events:unknown[]=[];
  const draft=await generateStructured({...resumed,onEvent:e=>events.push(e)},async call=>{
    assert(call.prompt.includes('不沿用旧格式'));
    return raw;
  },()=>[prompt]);
  assert.equal(draft.structuredFallback,'plain');
  assert.equal(draft.replyText,'你好');
  assert.equal(draft.characterUpdate,undefined);
  assert.equal(draft.answerCoverage,undefined);
  assert.equal(events.length,1);
  const {canSkipFactReview}=await import('../src/simple-reply.js');
  assert(!canSkipFactReview(resumed,draft,['你好']));
  const {reviewCharacterReply}=await import('../src/character-review.js');
  let checks=0;
  const reviewed=await reviewCharacterReply(resumed,draft,createMemoryStore('desktop-test'),async call=>{
    checks++;assert.equal(call.model,'gpt-6-luna');
    return result('{"verdict":"pass","issues":[]}');
  });
  assert.equal(checks,1);
  assert(hasCharacterApproval(reviewed));
  assert(!hasCharacterApproval(draft));
});
test('never rescue protocol fragments, media, multiple inputs, new threads or tool executions',async()=>{
  const resumed={...options,threadId:'prior',reviewTarget:{model:'gpt-6-luna',reasoningEffort:'low' as const}};
  const raw={...result('这也能行吗'),toolCalls:0};
  for(const line of ['{"messages":["你好"]','你好\n你好','quiet','[[ASSET:abc]]','<<<RUANRUAN_STATE>>>','messages: 好','你好'.repeat(100)]){
    assert((await generateStructured(resumed,async()=>({...raw,replyText:line}),()=>[prompt])).error);
  }
  for(const mod of [{toolCalls:1},{acceptedInputIds:['in:2']},{memoryForgotten:true},{mediaCandidates:[{} as any]}]){
    assert((await generateStructured(resumed,async()=>({...raw,...mod}),()=>[prompt])).error);
  }
  for(const mod of [{threadId:undefined},{reviewTarget:undefined},{conversation:{...options.conversation!,messageIds:['1','2']}}]){
    assert((await generateStructured({...resumed,...mod},async()=>raw,()=>[prompt])).error);
  }
});

test('format recovery is an isolated, reviewed draft with no prior output or tool replay',async()=>{
  const o={...options,threadId:'prior',reviewTarget:{model:'gpt-6-luna'}};
  const raw={...result('{"bad_secret_fragment":'),toolCalls:0};
  for(const first of [raw,{...raw,statelessDraft:true,error:'invalid',draftFormatError:true}]){
    let calls=0;
    const draft=await generateStructured(o,async()=>first,()=>[prompt],async c=>{
      calls++;assert(c.ephemeral);assert(!c.threadId&&!c.conversation&&!c.nextInput);
      assert.equal(c.profile,'consolidation');assert(!c.prompt.includes('bad_secret_fragment'));
      assert.equal(c.outputSchema,turnSchema);return wire();
    });
    assert.equal(calls,1);assert.equal(draft.structuredFallback,'regenerated');
    assert(!draft.error);assert.equal(draft.threadId,undefined);
    assert(draft.replyText.includes('绿的'));
  }
  for(const mod of [{toolCalls:1},{memoryChanged:true},{acceptedInputIds:['2']},{error:'network'},{superseded:true}]){
    let called=false;
    await generateStructured(o,async()=>({...raw,...mod}),()=>[prompt],async()=>{called=true;return wire()});
    assert(!called);
  }
  for(const unsafe of [raw,wire({state:[{}]}),wire({answers:[{}]}),{...wire(),toolCalls:1}]){
    let calls=0;
    const rejected=await generateStructured(o,async()=>raw,()=>[prompt],async()=>{calls++;return unsafe});
    assert.equal(calls,1);assert(rejected.error);assert(!rejected.replyText);
  }
  let replaced=false;
  const stale=await generateStructured({...o,isSuperseded:()=>replaced},async()=>raw,()=>[prompt],async()=>{replaced=true;return wire()});
  assert(stale.error);assert(!stale.replyText);
});
