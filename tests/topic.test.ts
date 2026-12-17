import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runReplyDecision, replyDecisionInput} from '../src/reply-decision.js';
import type {CodexRunOptions} from '../src/codex/bridge.js';

const root = mkdtempSync(join(tmpdir(), 'reply-decision-'));
mkdirSync(join(root, 'providers'));
writeFileSync(join(root, 'providers/llm.json'), JSON.stringify({active: 'codex', providers: {
  openai: {baseUrl: 'https://api.openai.com/v1', model: 'gpt-6-sol', reasoningEffort: 'low'},
}}));
writeFileSync(join(root, 'providers/openai.json'), JSON.stringify({apiKey: 'offline-secret'}));
test.after(() => rmSync(root, {recursive: true, force: true}));
import {activeConversationDecision} from '../src/reply-decision.js';
import {topicWindow,assessTopic,linkedContext,topicProperties} from '../src/topic.js';
import type {ConversationMessage} from '../src/conversation.js';
const now=Date.now(), actor='real_actor', room='real_room',self='real_assistant';
function input(delay:number) {
  const at=now-delay*1000;
  const options:CodexRunOptions={
    cwd:root,mode:'plan',profile:'companion',prompt:'最新一句',turnContext:'NEVER_IN_DECISION',
    replyDecisionTarget:{provider:'openai',model:'test',reasoningEffort:'none',serviceTier:'default'},
    conversation:{accountId:'test',peerId:'peer',roomId:room,messageIds:['in:2']},
    requestTurn:{sources:[2],items:[],scope:{kind:'group',requests:true,topic:true,accountId:'test',
      conversationId:room,actor,peer:'peer',database:'/never_open',self}},
    roomContext:{kind:'group',roomId:room,participants:[],hasEarlier:false,
      focus:{actorId:actor,actorName:'昵称',participation:'ambient'},
      messages:[{id:'event1',at:at-1,text:'刚买的',speaker:'名字',speakerId:self,personId:undefined},
        {id:'event2',at,text:'你在哪里买的',speaker:'昵称',speakerId:actor,personId:undefined}]}
  };
  const rows:ConversationMessage[]=[{seq:4,id:'in:2',direction:'in',at,profile:'companion',text:'你在哪里买的',
    payload:{roomEventId:'event2',chatContext:{actorId:actor,conversationId:room,kind:'group'}}}];
  return {options,rows};
}
const open={route:'open_topic',refs:[]};
const follow={route:'follow_up:1',refs:[]};
for(const delay of [20,180,1680])test('T04/T05 continued question, new context and open topic at '+delay+' seconds',()=>{
  const {options,rows}=input(delay);
  let w=topicWindow(options,rows,now)!;
  assert.ok(assessTopic(follow,w).shouldReply);
  assert.equal(assessTopic(open,w).shouldReply,delay<300);
  assert.ok(linkedContext(options,rows,now,assessTopic(follow,w).link)?.includes('刚买的'));
  options.roomContext!.messages.push({id:'new',at:now,speaker:'新人',speakerId:'stranger',personId:undefined,text:'转场了'});
  w=topicWindow(options,rows,now)!;
  assert.equal(assessTopic(open,w).link.suppressed,'newer_context');
  assert.throws(()=>assessTopic(follow,w));
  assert.equal(assessTopic({route:'closing',refs:[]},w).shouldReply,false);
});
test('T01 native interaction bypasses an additional decision even when delayed',()=>{
  const {options,rows}=input(1680);
  options.roomContext!.focus!.participation='direct';
  assert.equal(activeConversationDecision(options,rows,now),undefined);
  options.requestTurn!.items.push({requestId:'id',revision:1,unit:1,seq:2,inputIds:['in:2'],direct:true,state:'open'});
  assert.equal(activeConversationDecision(options,rows,now)?.bypassed,true);
});
test('T01 other target cannot be promoted by a claimed direct decision',()=>{
  const {options,rows}=input(20);
  Object.assign(rows[0].payload as object,{mentions:['notself'],replyTo:{actorId:self}});
  const w=topicWindow(options,rows,now)!;
  assert.equal(assessTopic(follow,w).link.suppressed,'other_target');
  assert.throws(()=>assessTopic({...follow,actorId:'forged'},w));
  options.roomContext!.roomId='wrong';
  assert.throws(()=>topicWindow(options,rows,now));
});
test('T08 API accepts only route and context refs, bounds output references and omits raw identities',async()=>{
  const {options,rows}=input(20);
  for(const value of [follow,{...follow,refs:[0,99]},{...follow,route:'follow_up:0'},{...follow,target:'others'},{...open,should_reply:false},{}]){
    let calls=0;
    const report=await runReplyDecision(options,rows,root,(async(_url:string,init:any)=>{
      calls++;
      const body=JSON.parse(init.body);
      assert.deepEqual(body.text.format.schema.required,['route','refs']);
      assert.equal(body.text.format.strict,true);
      assert.doesNotMatch(body.input[0].content,/real_|NEVER_IN_DECISION|never_open|昵称/);
      return new Response(JSON.stringify({status:'completed',output:[{type:'message',content:[{type:'output_text',text:JSON.stringify(value)}]}]}));
    }) as any);
    assert.equal(calls,1);
    assert.equal(report.status,value===follow?'decided':'failed');
  }
});
test('T08 isolated Codex uses the same contract and rejects malformed results or timeout',async()=>{
  const {options,rows}=input(20);
  options.replyDecisionTarget!.provider='codex';
  for(const result of ['ok','bad','timeout']){
    let seen=false;
    const r=await runReplyDecision(options,rows,root,undefined,async call=>{
      seen=!!call.ephemeral&&call.timeoutMs===15000&&call.baseInstructions!.includes('refs')&&!call.threadId;
      if(result==='timeout')throw Error('simulated timeout');
      return {replyText:result==='bad'?'{}':JSON.stringify(follow),commands:[],fileChanges:[]};
    });
    assert.ok(seen);
    assert.equal(r.status,result==='ok'?'decided':'failed');
  }
});

test('pilot routes the public topic once, without turning participation into a mandate',async()=>{
  const {options,rows}=input(20);
  options.requestTurn!.scope.adaptive=true;
  options.replyDecisionTarget!.provider='codex';
  let calls=0;
  const response=await runReplyDecision(options,rows,root,undefined,async call=>{
    calls++;
    assert.ok(call.ephemeral && call.baseInstructions?.includes('话题归属'));
    return {replyText:JSON.stringify(open),commands:[],fileChanges:[]};
  });
  assert.equal(calls,1);
  assert.ok(response.shouldReply);
  assert.match(linkedContext(options,rows,response.at,response.link!)!,/兴趣/);
  assert.match(linkedContext(options,rows,now,assessTopic(follow,topicWindow(options,rows,now)!).link)!,/接你的话/);
});

test('Codex and API constrain the same public refs and classify errors without leaking output',async()=>{
  const {options,rows}=input(20);
  let apiSchema:any;
  await runReplyDecision(options,rows,root,(async(_url:string,init:any)=>{
    apiSchema=JSON.parse(init.body).text.format.schema;
    return new Response('',{status:503});
  }) as any);
  options.replyDecisionTarget!.provider='codex';
  for(const [replyText,error,expected] of [
    ['','',/结果为空/],['PRIVATE_TEXT','',/JSON/],['','PRIVATE_TEXT timeout',/超时/],
    ['','PRIVATE_TEXT',/未完成/],[JSON.stringify({...follow,refs:[0,999]}),'',/引用/],
    [JSON.stringify({...follow,target:'room'}),'',/话题/],
  ] as const){
    let calls=0;
    const r=await runReplyDecision(options,rows,root,undefined,async call=>{
      calls++;
      assert.deepEqual(call.outputSchema,apiSchema);
      assert.equal(apiSchema.additionalProperties,false);
      assert.deepEqual(apiSchema.properties.refs.items.enum,[0,...JSON.parse(call.prompt).recent.map((i:any)=>i.ref)]);
      return {replyText,error,commands:[],fileChanges:[]};
    });
    assert.equal(calls,1);
    assert.equal(r.status,'failed');
    assert.equal(r.shouldReply,undefined);
    assert.match(r.error!,expected);
    assert.doesNotMatch(JSON.stringify(r),/PRIVATE_TEXT/);
  }
});

test('the six classifications derive consistent verdicts without generated flags',()=>{
  const {options,rows}=input(10);
  const w=topicWindow(options,rows,now)!;
  for(const [route,target,basis,shouldReply] of [
    ['direct','self','address',true],['open_topic','room','topic',true],['follow_up:1','self','response',true],
    ['side_chat','others','turn_change',false],['closing','none','ending',false],['no_content','none','empty',false]
  ] as const){
    const decision=assessTopic({route,refs:[]},w);
    assert.equal(decision.reason,route.split(':')[0]);
    assert.equal(decision.shouldReply,shouldReply);
    const followUp=route.startsWith('follow_up:');
    assert.deepEqual(decision.link,{target,basis,continuation:followUp,refs:followUp?[0,1]:[0]});
  }
  for(const field of ['should_reply','reason','basis','target','continuation','actorId'])
    assert.throws(()=>assessTopic({...open,[field]:true},w),/字段结构/);
  for(const refs of [[-1],['1'],[1.1],[null],[0,1,2,3,4,5],false,null])
    assert.throws(()=>assessTopic({...open,refs},w),/上下文引用/);
  assert.deepEqual(assessTopic({...follow,refs:[1,0,1]},w),assessTopic(follow,w));
});

test('empty history and messages from others never offer a fabricated follow-up',()=>{
  const {options,rows}=input(60);
  const messages=options.roomContext!.messages;
  messages[0].speakerId='someone_else';
  for(const empty of [false,true]){
    if(empty)messages.shift();
    const w=topicWindow(options,rows,now)!;
    const schema=topicProperties(w);
    assert.deepEqual(schema.refs.items.enum,empty?[0]:[0,1]);
    assert(!schema.route.enum.some(r=>r.startsWith('follow_up')));
    assert.throws(()=>assessTopic(follow,w),/追问引用/);
    assert(assessTopic({route:'direct',refs:[]},w).shouldReply);
  }
});

test('later self messages cannot prove a follow-up or be injected as previous evidence',()=>{
  const {options,rows}=input(15);
  const messages=options.roomContext!.messages;
  messages.push({...messages[0],id:'late',at:now,text:'后来的内容'});
  const w=topicWindow(options,rows,now)!;
  assert.deepEqual(topicProperties(w).refs.items.enum,[0,2]);
  assert.throws(()=>assessTopic(follow,w),/追问引用/);
  assert.throws(()=>assessTopic({...open,refs:[1]},w),/上下文引用/);
  const result=assessTopic({route:'follow_up:2',refs:[]},w);
  assert.equal(result.shouldReply,true);
  assert.doesNotMatch(linkedContext(options,rows,now,result.link)!,/后来的内容/);
});

test('every schema-permitted route and duplicate reference combination stays bounded',()=>{
  const {options,rows}=input(95);
  const messages=options.roomContext!.messages;
  for(let i=0;i<10;i++)messages.unshift({...messages[0],id:'older'+i,at:now-120000-i,
    speakerId:i%2?self:'other',text:'公开上下文'});
  const w=topicWindow(options,rows,now)!;
  const {route,refs}=topicProperties(w);
  for(const code of route.enum)for(const n of refs.items.enum){
    for(const related of [[],[n],[0,n,n],[2,3,4,5,6]]){
      const decision=assessTopic({route:code,refs:related},w);
      const selected=decision.link.refs;
      assert.equal(selected[0],0);
      assert.equal(selected.length,new Set(selected).size);
      assert(selected.length<=6);
      if(code.startsWith('follow_up:'))assert.equal(selected[1],Number(code.split(':')[1]));
      assert.doesNotThrow(()=>linkedContext(options,rows,now,decision.link));
    }
  }
});

test('failures identify the contract violation without leaking the returned value',async()=>{
  const {options,rows}=input(10);
  options.replyDecisionTarget!.provider='codex';
  for(const [value,code] of [[{route:'SECRET',refs:[]},'分类无效'],
    [{route:'follow_up:SECRET',refs:[]},'追问引用无效'],[{...open,refs:['SECRET']},'上下文引用无效'],
    [{...open,target:'SECRET'},'字段结构无效']] as const){
    const r=await runReplyDecision(options,rows,root,undefined,async()=>({
      replyText:JSON.stringify(value),commands:[],fileChanges:[]
    }));
    assert.equal(r.status,'failed');
    assert.equal(r.error,'接话判断话题'+code);
    assert.doesNotMatch(JSON.stringify(r),/SECRET/);
  }
});
