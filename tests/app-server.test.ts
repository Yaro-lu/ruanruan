import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAppServerCodex } from '../src/codex/app-server.js';
import { createConversationStore } from '../src/conversation.js';
import { memoryDirectory } from '../src/memory.js';
import { randomUUID } from 'node:crypto';

async function fixture(t: any, handle: (value: any, send: (value: unknown) => void, socket: any) => void, sections = true) {
  const root = mkdtempSync(join(tmpdir(), 'wcb-appserver-'));
  const path = join(root, 'runtime.sock');
  const sockets = new Set<any>();
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    const send = (value: unknown) => socket.write(JSON.stringify(value) + '\n');
    createInterface({ input: socket }).on('line', line => {
      const value = JSON.parse(line);
      if (sections && value.method === 'threadSection/list') send({ id: value.id,
        result: { data: [{ id: 'character-section', name: '阮阮' }], nextCursor: null } });
      if (sections && value.method === 'thread/section/move') send({ id: value.id, result: {} });
      handle(value, send, socket);
    });
  });
  await new Promise<void>(resolve => server.listen(path, resolve));
  t.after(() => { for (const socket of sockets) socket.destroy(); server.close(); rmSync(root, { recursive: true, force: true }); });
  return path;
}
const response = (send: (value: unknown) => void, value: any, result: any) => send({ id: value.id, result });
const notification = (send: (value: unknown) => void, method: string, params: any) => send({ method, params });

test('native image completion exposes saved-path provenance without retaining inline bitmap data',async t=>{
 const events:any[]=[];
 const path=await fixture(t,(value,send)=>{
  if(value.method==='initialize')response(send,value,{});
  if(value.method==='thread/start')response(send,value,{thread:{id:'image-thread',ephemeral:true}});
  if(value.method==='turn/start'){
   response(send,value,{turn:{id:'image-turn'}});
   notification(send,'item/completed',{threadId:'image-thread',turnId:'image-turn',item:{type:'imageGeneration',id:'native-image',
    savedPath:'/generated/image.png',result:'large-base64-bitmap',inputImages:[{path:'/history.jpg',sha256:'abc'}],generationId:'image-1'}});
   notification(send,'turn/completed',{threadId:'image-thread',turn:{id:'image-turn',status:'completed'}});
  }
 });
 const result=await runAppServerCodex({profile:'consolidation',ephemeral:true,cwd:'/tmp',mode:'plan',prompt:'image',timeoutMs:2000,onEvent:e=>events.push(e)},path);
 assert.equal(result.error,undefined);
 const image=events.find(e=>e.item?.type==='image_generation');assert.equal(image.item.savedPath,'/generated/image.png');
 assert.deepEqual(image.item.inputImages,[{path:'/history.jpg',sha256:'abc'}]);assert.equal(image.item.result,undefined);
});

function enableNativeSections(t: import('node:test').TestContext) {
  const previous = process.env.WCB_THREAD_SECTIONS;
  process.env.WCB_THREAD_SECTIONS = '1';
  t.after(() => {
    if (previous === undefined) delete process.env.WCB_THREAD_SECTIONS;
    else process.env.WCB_THREAD_SECTIONS = previous;
  });
}

test('formal character creation, resume and reset use native grouping; temporary and work calls do not', async t => {
  enableNativeSections(t);
  for (const [profile, ephemeral, threadId] of [
    ['companion', false, undefined], ['companion', false, 'existing'], ['companion', false, undefined],
    ['companion', true, undefined], ['consolidation', true, undefined], ['work', false, undefined],
  ] as const) {
    const calls: any[] = [];
    let disconnected: Promise<unknown> | undefined;
    const id = threadId ?? 'new-character';
    const path = await fixture(t, (value, send, socket) => {
      calls.push(value);
      if (value.method === 'initialize') { disconnected = once(socket, 'end'); response(send, value, {}); }
      if (['thread/start', 'thread/resume'].includes(value.method)) response(send, value, { thread: { id, ephemeral } });
      if (value.method === 'turn/start') {
        response(send, value, { turn: { id: 'turn' } });
        notification(send, 'turn/completed', { threadId: id, turn: { id: 'turn', status: 'completed' } });
      }
    });
    const result = await runAppServerCodex({ profile, ephemeral, threadId, cwd: '/tmp', mode: 'plan', prompt: 'offline',
      conversation: { accountId: 'section-test', peerId: 'owner' }, timeoutMs: 2000 }, path);
    assert.equal(result.error, undefined);
    await disconnected;
    const moves = calls.filter(call => call.method === 'thread/section/move');
    assert.equal(moves.length, profile === 'companion' && !ephemeral ? 1 : 0);
    if (moves.length) assert.deepEqual(moves[0].params, { threadId: id, sectionId: 'character-section' });
    assert.equal(calls.filter(call => call.method === 'turn/start').length, 1);
    assert.equal(calls.filter(call => call.method === 'thread/start').length, threadId ? 0 : 1);
  }
});

test('temporary native grouping failure preserves the original character thread and one reply', async t => {
  enableNativeSections(t);
  const calls: string[] = [];
  let disconnected: Promise<unknown> | undefined;
  const path = await fixture(t, (value, send, socket) => {
    calls.push(value.method);
    if (value.method === 'initialize') { disconnected = once(socket, 'end'); response(send, value, {}); }
    if (value.method === 'thread/resume') response(send, value, { thread: { id: 'retained', ephemeral: false } });
    if (value.method === 'threadSection/list') send({ id: value.id, error: { message: 'metadata temporarily unavailable' } });
    if (value.method === 'turn/start') {
      response(send, value, { turn: { id: 'turn' } });
      notification(send, 'turn/completed', { threadId: 'retained', turn: { id: 'turn', status: 'completed' } });
    }
  }, false);
  const result = await runAppServerCodex({ profile: 'companion', threadId: 'retained', cwd: '/tmp', mode: 'plan', prompt: 'offline',
    conversation: { accountId: 'section-test', peerId: 'owner' }, timeoutMs: 2000 }, path);
  assert.equal(result.error, undefined); assert.equal(result.threadId, 'retained');
  await disconnected;
  assert.equal(calls.filter(method => method === 'turn/start').length, 1);
  assert.equal(calls.includes('thread/start'), false);
});

test('an unresponsive section index cannot consume the reply deadline', async t => {
  let turns = 0;
  let disconnected: Promise<unknown> | undefined;
  const path = await fixture(t, (value, send, socket) => {
    if (value.method === 'initialize') { disconnected = once(socket, 'end'); response(send, value, {}); }
    if (value.method === 'thread/resume') response(send, value, { thread: { id: 'retained', ephemeral: false } });
    if (value.method === 'turn/start') {
      turns++; response(send, value, { turn: { id: 'turn' } });
      notification(send, 'turn/completed', { threadId: 'retained', turn: { id: 'turn', status: 'completed' } });
    }
  }, false);
  const result = await runAppServerCodex({ profile: 'companion', threadId: 'retained', cwd: '/tmp', mode: 'plan', prompt: 'offline',
    conversation: { accountId: 'section-test', peerId: 'owner' }, timeoutMs: 3000 }, path);
  assert.equal(result.error, undefined); assert.equal(result.threadId, 'retained'); assert.equal(turns, 1);
  await disconnected;
  assert.ok(result.timing!.elapsedMs < 2500);
});

test('background output schema reaches the native turn unchanged',async t=>{
  const schema={type:'object',properties:{review:{type:'null'}},required:['review'],additionalProperties:false};
  let checked=false;
  const path=await fixture(t,(value,send)=>{
    if(value.method==='initialize')response(send,value,{});
    if(value.method==='thread/start'){
      assert.equal(value.params.ephemeral,true);response(send,value,{thread:{id:'scene-test'}});
    }
    if(value.method==='turn/start'){
      assert.deepEqual(value.params.outputSchema,schema);checked=true;
      response(send,value,{turn:{id:'scene-turn'}});
      notification(send,'item/completed',{threadId:'scene-test',turnId:'scene-turn',item:{type:'agentMessage',text:'{"review":null}',phase:'final_answer'}});
      notification(send,'turn/completed',{threadId:'scene-test',turn:{id:'scene-turn',status:'completed'}});
    }
  });
  const result=await runAppServerCodex({cwd:'/tmp',mode:'plan',profile:'consolidation',ephemeral:true,
    model:'gpt-6-luna',reasoningEffort:'low',prompt:'offline',outputSchema:schema,timeoutMs:2000},path);
  assert.ok(checked);assert.equal(result.error,undefined);assert.equal(result.replyText,'{"review":null}');
});

test('none reaches turn/start unchanged for new and resumed API-backed turns',async t=>{
  for(const resume of [false,true]) {
    let sent=false;
    const path=await fixture(t,(value,send)=>{
      if(value.method==='initialize')response(send,value,{});
      if(value.method===(resume?'thread/resume':'thread/start')) {
        assert.equal(value.params.model,'gpt-6-sol');assert.equal(value.params.modelProvider,'wcb_openai');
        response(send,value,{thread:{id:'none-thread'}});
      }
      if(value.method==='turn/start') {
        sent=true;assert.equal(value.params.effort,'none');assert.equal(value.params.model,'gpt-6-sol');
        response(send,value,{turn:{id:'none-turn'}});
        notification(send,'item/completed',{threadId:'none-thread',turnId:'none-turn',item:{type:'agentMessage',text:'ok',phase:'final_answer'}});
        notification(send,'turn/completed',{threadId:'none-thread',turn:{id:'none-turn',status:'completed'}});
      }
    });
    const result=await runAppServerCodex({cwd:'/tmp',mode:'plan',profile:'consolidation',ephemeral:true,
      model:'gpt-6-sol',modelProvider:'wcb_openai',reasoningEffort:'none',serviceTier:'default',
      threadId:resume?'none-thread':undefined,prompt:'offline',timeoutMs:2000},path);
    assert.ok(sent);assert.equal(result.error,undefined);assert.equal(result.replyText,'ok');assert.equal(result.toolCalls,0);
  }
});

test('optional text delta callback streams only the active native turn',async t=>{
  const deltas:string[]=[];
  const path=await fixture(t,(value,send)=>{
    if(value.method==='initialize')response(send,value,{});
    if(value.method==='thread/start')response(send,value,{thread:{id:'delta-thread'}});
    if(value.method==='turn/start'){
      response(send,value,{turn:{id:'delta-turn'}});
      notification(send,'item/agentMessage/delta',{threadId:'other-thread',turnId:'delta-turn',delta:'不属于本线程'});
      notification(send,'item/agentMessage/delta',{threadId:'delta-thread',turnId:'other-turn',delta:'不属于本轮'});
      notification(send,'item/agentMessage/delta',{threadId:'delta-thread',turnId:'delta-turn',delta:'第一句'});
      notification(send,'item/completed',{threadId:'delta-thread',turnId:'delta-turn',item:{type:'agentMessage',text:'第一句',phase:'final_answer'}});
      notification(send,'turn/completed',{threadId:'delta-thread',turn:{id:'delta-turn',status:'completed'}});
    }
  });
  const result=await runAppServerCodex({cwd:'/tmp',mode:'plan',profile:'consolidation',ephemeral:true,prompt:'测试',
    timeoutMs:2000,onTextDelta:text=>deltas.push(text)},path);
  assert.equal(result.error,undefined);assert.equal(result.replyText,'第一句');assert.deepEqual(deltas,['第一句']);
});

test('native usage counts successive requests once and preserves raw cache facts',async t=>{
  const path=await fixture(t,(value,send)=>{
    if(value.method==='initialize')response(send,value,{});
    if(value.method==='thread/resume')response(send,value,{thread:{id:'usage-thread'}});
    if(value.method==='turn/start'){
      response(send,value,{turn:{id:'usage-turn'}});
      const p={threadId:'usage-thread',turnId:'usage-turn'};
      const first={total:{inputTokens:1000},last:{inputTokens:100,cachedInputTokens:80,outputTokens:10}};
      notification(send,'thread/tokenUsage/updated',{...p,tokenUsage:first});
      notification(send,'thread/tokenUsage/updated',{...p,tokenUsage:first});
      notification(send,'thread/tokenUsage/updated',{...p,tokenUsage:{total:{inputTokens:1200},last:{inputTokens:200,cachedInputTokens:150,outputTokens:20}}});
      notification(send,'item/completed',{...p,item:{type:'agentMessage',text:'ok',phase:'final_answer'}});
      notification(send,'turn/completed',{threadId:p.threadId,turn:{id:p.turnId,status:'completed'}});
    }
  });
  const result=await runAppServerCodex({threadId:'usage-thread',cwd:'/tmp',mode:'plan',prompt:'test',timeoutMs:2000},path);
  assert.equal(result.inputTokens,300);assert.equal(result.cachedInputTokens,230);assert.equal(result.outputTokens,30);
  assert.equal(result.cacheWriteInputTokens,undefined);assert.equal(result.usageDetails?.observedCalls,2);
  assert.equal(result.usageDetails?.raw.length,2);assert.equal(result.contextTokens,200);
});

test('resuming a named conversation changes only a generic title and never starts another thread',async t=>{
  for(const name of ['微信 · 阮阮','微信 · 阮阮 · 群聊：钓鱼群','用户自定标题']) {
    const calls:any[]=[];
    let disconnected: Promise<unknown> | undefined;
    const path=await fixture(t,(value,send,socket)=>{
      calls.push(value);
      if(value.method==='initialize'){disconnected=once(socket,'end');response(send,value,{});}
      if(value.method==='thread/resume')response(send,value,{thread:{id:'same',name}});
      if(value.method==='turn/start') {
        response(send,value,{turn:{id:'turn'}});
        notification(send,'item/completed',{threadId:'same',turnId:'turn',item:{type:'agentMessage',text:'好',phase:'final_answer'}});
        notification(send,'turn/completed',{threadId:'same',turn:{id:'turn',status:'completed'}});
      }
    });
    const result=await runAppServerCodex({profile:'companion',threadId:'same',cwd:'/tmp',mode:'plan',prompt:'你好',timeoutMs:2000,
      conversation:{accountId:'title-test',peerId:'room',roomId:'g@chatroom',label:'钓鱼群'}},path);
    assert.equal(result.threadId,'same');assert.equal(result.error,undefined);
    await disconnected;
    assert.equal(calls.filter(c=>c.method==='turn/start').length,1);
    assert.equal(calls.some(c=>c.method==='thread/start'),false);
    assert.equal(calls.filter(c=>c.method==='thread/name/set').length,name==='微信 · 阮阮'?1:0);
  }
});

test('production replies finish once even when naming never acknowledges, and background threads stay ephemeral', async t => {
  for (const profile of ['consolidation', 'companion', 'work'] as const) {
    for (const ephemeral of [undefined, true]) {
      const calls: any[] = [];
      let disconnected: Promise<unknown> | undefined;
      const path = await fixture(t, (value, send, socket) => {
        calls.push(value);
        if (value.method === 'initialize') {
          disconnected=once(socket,'end');
          response(send, value, {});
        }
        if (value.method === 'thread/start') response(send, value, { thread: { id: 'policy-thread' } });
        if (value.method === 'turn/start') {
          assert.ok(!calls.some(c => c.method === 'thread/name/set'));
          response(send, value, { turn: { id: 'policy-turn' } });
          notification(send, 'item/completed', { threadId: 'policy-thread', turnId: 'policy-turn',
            item: { type: 'agentMessage', text: '完成', phase: 'final_answer' } });
          notification(send, 'turn/completed', { threadId: 'policy-thread', turn: { id: 'policy-turn', status: 'completed' } });
        }
      });
      const result = await runAppServerCodex({ profile, ephemeral, cwd: '/tmp', mode: 'plan', prompt: '测试',
        conversation: { accountId: 'thread-policy-test', peerId: 'owner' }, timeoutMs: 2000 }, path);
      assert.equal(result.error, undefined);
      assert.equal(result.replyText, '完成');
      await disconnected;
      assert.equal(calls.filter(c => c.method === 'turn/start').length,1);
      const expectedEphemeral = ephemeral ?? profile === 'consolidation';
      assert.equal(calls.find(call => call.method === 'thread/start').params.ephemeral, expectedEphemeral);
      const title = calls.find(call => call.method === 'thread/name/set');
      if (expectedEphemeral) assert.equal(title, undefined);
      else assert.equal(title.params.name, profile === 'companion' ? '微信 · 阮阮 · 私聊：owner' : '微信 · 助手');
    }
  }
});

test('assistant and character presets reach new and resumed RPC calls with their own tier and permissions', async t => {
  const { CHAT_MODE_SETTINGS } = await import('../src/commands/router.js');
  for (const [profile, target] of Object.entries(CHAT_MODE_SETTINGS)) {
    for (const resume of [false, true]) {
      let loaded = false;
      const path = await fixture(t, (value, send) => {
        if (value.method === 'initialize') response(send, value, {});
        if (value.method === (resume ? 'thread/resume' : 'thread/start')) {
          assert.equal(value.params.model, target.model);
          assert.equal(value.params.serviceTier, profile === 'assistant' ? 'default' : 'priority');
          assert.equal(value.params.sandbox, profile === 'assistant' ? 'danger-full-access' : 'read-only');
          assert.equal(value.params.approvalPolicy, 'never');
          loaded = true; response(send, value, { thread: { id: 'preset-thread' } });
        }
        if (value.method === 'turn/start') {
          assert.equal(value.params.model, target.model);
          assert.equal(value.params.effort, target.reasoningEffort);
          assert.equal(value.params.serviceTier, profile === 'assistant' ? 'default' : 'priority');
          response(send, value, { turn: { id: 'preset-turn' } });
          notification(send, 'item/completed', { threadId: 'preset-thread', turnId: 'preset-turn',
            item: { type: 'agentMessage', text: '好', phase: 'final_answer' } });
          notification(send, 'turn/completed', { threadId: 'preset-thread', turn: { id: 'preset-turn', status: 'completed' } });
        }
      });
      const result = await runAppServerCodex({ ...target, prompt: '配置检查', cwd: '/tmp',
        profile: profile === 'assistant' ? 'work' : 'companion', threadId: resume ? 'preset-thread' : undefined, timeoutMs: 2000 }, path);
      assert.ok(loaded); assert.equal(result.error, undefined); assert.equal(result.replyText, '好');
    }
  }
});

test('custom suppliers are selected explicitly on both new and resumed native threads', async t => {
  for (const resume of [false, true]) {
    let selected = false;
    const path = await fixture(t, (value, send) => {
      if (value.method === 'initialize') response(send, value, {});
      if (value.method === (resume ? 'thread/resume' : 'thread/start')) {
        assert.equal(value.params.modelProvider, 'wcb_deepseek');
        assert.equal(value.params.model, 'deepseek-flash');
        selected = true; response(send, value, { thread: { id: 'supplier-thread' } });
      }
      if (value.method === 'turn/start') {
        assert.equal(value.params.serviceTier, 'default');
        response(send, value, { turn: { id: 'supplier-turn' } });
        notification(send, 'item/completed', { threadId: 'supplier-thread', turnId: 'supplier-turn',
          item: { type: 'agentMessage', text: '好', phase: 'final_answer' } });
        notification(send, 'turn/completed', { threadId: 'supplier-thread', turn: { id: 'supplier-turn', status: 'completed' } });
      }
    });
    const result = await runAppServerCodex({ prompt: '你好', cwd: '/tmp', mode: 'plan',
      modelProvider: 'wcb_deepseek', model: 'deepseek-flash', serviceTier: 'default',
      threadId: resume ? 'supplier-thread' : undefined, timeoutMs: 2000 }, path);
    assert.ok(selected); assert.equal(result.error, undefined); assert.equal(result.replyText, '好');
  }
});

test('chat profile overrides native base instructions and steers into the same active turn', async t => {
  let offered = false, starts = 0;
  const acknowledged: string[] = [];
  const path = await fixture(t, (value, send) => {
    if (value.method === 'initialize') response(send, value, {});
    if (value.method === 'thread/start') {
      assert.equal(value.params.baseInstructions, '微信专用');
      assert.equal(value.params.config['features.shell_tool'], false);
      response(send, value, { thread: { id: 'chat' } });
    }
    if (value.method === 'turn/start') { starts++; response(send, value, { turn: { id: 'turn-1' } }); }
    if (value.method === 'turn/steer') {
      assert.equal(value.params.expectedTurnId, 'turn-1');
      assert.match(value.params.input[0].text, /我说的是明天/);
      assert.match(value.params.input[0].text, /"speaker":"对方"/);
      assert.match(value.params.input[0].text, /按本轮生成提示词/);
      response(send, value, { turnId: 'turn-1' });
      setTimeout(() => {
        notification(send, 'item/completed', { threadId: 'chat', turnId: 'turn-1', item: { type: 'agentMessage', text: '明天啊，行', phase: 'final_answer' } });
        notification(send, 'turn/completed', { threadId: 'chat', turn: { id: 'turn-1', status: 'completed' } });
      }, 5);
    }
  });
  const result = await runAppServerCodex({ prompt: '晚上聊', cwd: '/tmp', mode: 'plan', profile: 'companion',
    baseInstructions: '微信专用', threadConfig: { 'features.shell_tool': false }, timeoutMs: 2000,
    nextInput: () => { if (offered) return; offered = true; return { text: '我说的是明天', ids: ['in:2'] }; },
    onInputAccepted: ids => acknowledged.push(...ids) }, path);
  assert.equal(result.error, undefined);
  assert.equal(result.replyText, '明天啊，行');
  assert.equal(starts, 1);
  assert.deepEqual(acknowledged, ['in:2']);
  assert.deepEqual(result.acceptedInputIds, ['in:2']);
});

test('WeChat-only dynamic tools complete through the native protocol and remain bound to the active thread', async t => {
  const accountId = `dynamic-test-${randomUUID()}`;
  const store = createConversationStore(accountId, 'owner');
  t.after(() => { rmSync(store.path, { force: true }); rmSync(memoryDirectory(accountId), { force: true, recursive: true }); });
  store.record('out', { client_id: 'news', item_list: [{ type: 1, text_item: { text: '城市数字化标准体系文件发布' } }] }, Date.now(), undefined, 'companion');
  let registered = false, completed = false;
  const path = await fixture(t, (value, send) => {
    if (value.method === 'initialize') response(send, value, {});
    if (value.method === 'thread/start') {
      registered = value.params.dynamicTools.some((tool: any) => tool.name === 'character_scene')
        && value.params.dynamicTools.some((tool: any) => tool.name === 'memory_recall');
      response(send, value, { thread: { id: 'wechat-native' } });
    }
    if (value.method === 'turn/start') {
      response(send, value, { turn: { id: 'turn-native' } });
      send({ id: 'tool-1', method: 'item/tool/call', params: { threadId: 'wechat-native', turnId: 'turn-native',
        callId: 'call-1', tool: 'memory_recall', arguments: { query: '城市数字化' } } });
    }
    if (value.id === 'tool-1' && value.result) {
      assert.equal(value.result.success, true);
      assert.match(value.result.contentItems[0].text, /城市数字化标准体系文件发布/);
      completed = true;
      notification(send, 'item/completed', { threadId: 'wechat-native', turnId: 'turn-native', item: { type: 'agentMessage', text: '接上刚才的新闻', phase: 'final_answer' } });
      notification(send, 'turn/completed', { threadId: 'wechat-native', turn: { id: 'turn-native', status: 'completed' } });
    }
  });
  const result = await runAppServerCodex({ prompt: '刚才那条呢', cwd: '/tmp', mode: 'plan',
    conversation: { accountId, peerId: 'owner' }, timeoutMs: 2000 }, path);
  assert.equal(result.error, undefined);
  assert.equal(result.replyText, '接上刚才的新闻');
  assert.equal(result.toolCalls, 1);
  assert.ok(registered && completed);
  assert.equal(result.recalledMemory?.[0].scope.peerId,'owner');
  assert.match(JSON.stringify(result.recalledMemory?.[0].result),/城市数字化标准体系文件发布/);
});

test('runtime completion returns without process shutdown and preserves final text, files, usage and settings', async t => {
  const calls: any[] = [];
  const path = await fixture(t, (value, send) => {
    if (!value.method || value.method === 'initialized') return;
    calls.push(value);
    if (value.method === 'initialize') response(send, value, {});
    if (value.method === 'thread/resume') response(send, value, { thread: { id: 'same-thread', status: { type: 'idle' } } });
    if (value.method !== 'turn/start') return;
    response(send, value, { turn: { id: 'turn-1' } });
    const p = { threadId: 'same-thread', turnId: 'turn-1' };
    notification(send, 'item/completed', { ...p, item: { type: 'agentMessage', text: '正在处理', phase: 'commentary' } });
    notification(send, 'item/completed', { ...p, item: { type: 'commandExecution', command: 'pwd', exitCode: 0, status: 'completed' } });
    notification(send, 'item/completed', { ...p, item: { type: 'fileChange', changes: [{ path: '/tmp/example', kind: { type: 'add' } }] } });
    notification(send, 'item/agentMessage/delta', { ...p, delta: '完成' });
    notification(send, 'item/completed', { ...p, item: { type: 'agentMessage', text: '完成', phase: 'final_answer' } });
    notification(send, 'thread/tokenUsage/updated', { ...p, tokenUsage: { total: { inputTokens: 900000 }, last: { inputTokens: 12000, cachedInputTokens: 11000 } } });
    notification(send, 'turn/completed', { threadId: p.threadId, turn: { id: p.turnId, status: 'completed' } });
  });
  const r = await runAppServerCodex({ prompt: '当前用户消息', threadId: 'same-thread', cwd: '/tmp', mode: 'plan',
    model: 'gpt-6.1-terra', serviceTier: 'fast', reasoningEffort: 'medium', images: ['/tmp/input.png'],
    developerInstructions: '固定人格', injectDeveloperInstructionsOnResume: false, contextWindow: 100000, timeoutMs: 2000 }, path);
  assert.equal(r.error, undefined);
  assert.equal(r.threadId, 'same-thread');
  assert.equal(r.replyText, '完成');
  assert.equal(r.inputTokens, 12000);
  assert.equal(r.cachedInputTokens, 11000);
  assert.deepEqual(r.commands, [{ command: 'pwd', exitCode: 0, status: 'completed' }]);
  assert.deepEqual(r.fileChanges, [{ path: '/tmp/example', kind: 'add' }]);
  assert.equal(r.timing?.transport, 'app-server');
  assert.ok(r.timing!.elapsedMs < 1000);
  const resume = calls.find(x => x.method === 'thread/resume').params;
  assert.equal(resume.sandbox, 'read-only');
  assert.equal(resume.approvalPolicy, 'never');
  assert.equal(resume.excludeTurns, true);
  assert.equal(resume.config.model_auto_compact_token_limit, 70000);
  const start = calls.find(x => x.method === 'turn/start').params;
  assert.equal(start.model, 'gpt-6.1-terra');
  assert.equal(start.serviceTier, 'priority');
  assert.equal(start.effort, 'medium');
  assert.equal(start.input[0].text, '当前用户消息');
  assert.deepEqual(start.input[1], { type: 'localImage', path: '/tmp/input.png' });
});

test('abort interrupts the exact active turn, waits for settlement and never starts a replacement', async t => {
  const controller = new AbortController();
  let starts = 0, interrupts = 0;
  const path = await fixture(t, (value, send) => {
    if (value.method === 'initialize') response(send, value, {});
    if (value.method === 'thread/start') response(send, value, { thread: { id: 'new-thread' } });
    if (value.method === 'turn/start') {
      starts++; response(send, value, { turn: { id: 'exact-turn' } });
      setTimeout(() => controller.abort(), 10);
    }
    if (value.method === 'turn/interrupt') {
      interrupts++; assert.equal(value.params.threadId, 'new-thread'); assert.equal(value.params.turnId, 'exact-turn');
      response(send, value, {});
      notification(send, 'turn/completed', { threadId: 'new-thread', turn: { id: 'exact-turn', status: 'interrupted' } });
    }
  });
  const r = await runAppServerCodex({ prompt: '任务', cwd: '/tmp', mode: 'workspace', signal: controller.signal }, path);
  assert.match(r.error!, /任务已停止/);
  assert.doesNotMatch(r.error!, /超时/);
  assert.equal(starts, 1); assert.equal(interrupts, 1);
});

test('deadline cancellation remains a timeout when the native turn settles as interrupted', async t => {
  for (const error of [undefined, { message: 'native turn cancelled' }]) {
    let starts = 0, interrupts = 0;
    const path = await fixture(t, (value, send) => {
      if (value.method === 'initialize') response(send, value, {});
      if (value.method === 'thread/start') response(send, value, { thread: { id: 'review-thread', ephemeral: true } });
      if (value.method === 'turn/start') {
        starts++; response(send, value, { turn: { id: 'review-turn' } });
      }
      if (value.method === 'turn/interrupt') {
        interrupts++;
        assert.deepEqual(value.params, { threadId: 'review-thread', turnId: 'review-turn' });
        response(send, value, {});
        notification(send, 'turn/completed', { threadId: 'review-thread',
          turn: { id: 'review-turn', status: 'interrupted', error } });
      }
    });
    const result = await runAppServerCodex({ prompt: 'offline review', cwd: '/tmp', mode: 'plan',
      profile: 'consolidation', ephemeral: true, timeoutMs: 200 }, path);
    assert.equal(result.error, 'Codex 调用超时；原任务未自动重跑。');
    assert.equal(starts, 1); assert.equal(interrupts, 1);
  }
});

test('a deadline before native turn submission is still a timeout rather than a manual stop', async t => {
  let starts = 0;
  const path = await fixture(t, value => { if (value.method === 'turn/start') starts++; });
  const result = await runAppServerCodex({ prompt: 'offline review', cwd: '/tmp', mode: 'plan',
    profile: 'consolidation', ephemeral: true, timeoutMs: 100 }, path);
  assert.equal(result.error, 'Codex 调用超时；原任务未自动重跑。');
  assert.equal(starts, 0);
});

test('an idle work turn is interrupted while an active command has a longer progress window', async t => {
  for (const activeCommand of [false, true]) {
    let interrupts = 0;
    const ids = { threadId: 'work-thread', turnId: 'work-turn' };
    const path = await fixture(t, (value, send) => {
      if (value.method === 'initialize') {
        assert.equal(value.params.clientInfo.name, 'wechat_codex_bounded');
        response(send, value, {});
      }
      if (value.method === 'thread/start') response(send, value, { thread: { id: ids.threadId } });
      if (value.method === 'turn/start') {
        response(send, value, { turn: { id: ids.turnId } });
        notification(send, 'turn/started', { ...ids, turn: { id: ids.turnId } });
        if (activeCommand) {
          const item = { type: 'commandExecution', id: 'cmd' };
          notification(send, 'item/started', { ...ids, item });
          setTimeout(() => {
            notification(send, 'item/completed', { ...ids, item: { ...item, exitCode: 0 } });
            notification(send, 'turn/completed', { ...ids, turn: { id: ids.turnId, status: 'completed' } });
          }, 150);
        }
      }
      if (value.method === 'turn/interrupt') {
        interrupts++;
        assert.deepEqual(value.params, ids);
        response(send, value, {});
        notification(send, 'turn/completed', { ...ids, turn: { id: ids.turnId, status: 'interrupted' } });
      }
    });
    const result = await runAppServerCodex({ prompt: '任务', cwd: '/tmp', mode: 'workspace', profile: 'work', idleTimeoutMs: 100 }, path);
    assert.equal(interrupts, activeCommand ? 0 : 1);
    assert.equal(result.stalled, activeCommand ? undefined : true);
    if (activeCommand) assert.equal(result.error, undefined);
    else assert.match(result.error!, /长时间没有进展/);
  }
});

test('disconnect and an already-active thread never replay user input', async t => {
  for (const active of [false, true]) {
    let starts = 0;
    const path = await fixture(t, (value, send, socket) => {
      if (value.method === 'initialize') response(send, value, {});
      if (value.method === 'thread/resume') response(send, value, { thread: { id: 'old', status: { type: active ? 'active' : 'idle' } } });
      if (value.method === 'turn/start') { starts++; socket.destroy(); }
    });
    const r = await runAppServerCodex({ prompt: '继续', threadId: 'old', cwd: '/tmp', mode: 'danger' }, path);
    assert.match(r.error!, active ? /已有运行中的任务/ : /连接中断/);
    assert.equal(starts, active ? 0 : 1);
  }
});

test('failed turns cannot return partial text as successful execution', async t => {
  const path = await fixture(t, (value, send) => {
    if (value.method === 'initialize') response(send, value, {});
    if (value.method === 'thread/start') response(send, value, { thread: { id: 'new' } });
    if (value.method === 'turn/start') {
      response(send, value, { turn: { id: 'failed-turn' } });
      notification(send, 'item/completed', { threadId: 'new', turnId: 'failed-turn', item: { type: 'agentMessage', text: '部分结果', phase: 'final_answer' } });
      notification(send, 'turn/completed', { threadId: 'new', turn: { id: 'failed-turn', status: 'failed', error: { message: '连接失败' } } });
    }
  });
  const r = await runAppServerCodex({ prompt: '任务', cwd: '/tmp', mode: 'plan' }, path);
  assert.equal(r.error, '连接失败');
});

test('idle compaction adds no user turn and new input can interrupt its exact turn', async t => {
  const controller = new AbortController();
  let compacted = 0, started = 0;
  const path = await fixture(t, (value, send) => {
    if (value.method === 'initialize') response(send, value, {});
    if (value.method === 'thread/resume') response(send, value, { thread: { id: 'same' } });
    if (value.method === 'turn/start') started++;
    if (value.method === 'thread/compact/start') {
      compacted++; response(send, value, {});
      notification(send, 'turn/started', { threadId: 'same', turn: { id: 'compact-1' } });
      setTimeout(() => controller.abort(), 10);
    }
    if (value.method === 'turn/interrupt') {
      assert.equal(value.params.turnId, 'compact-1'); response(send, value, {});
      notification(send, 'turn/completed', { threadId: 'same', turn: { id: 'compact-1', status: 'interrupted' } });
    }
  });
  const r = await runAppServerCodex({ threadId: 'same', prompt: '', cwd: '/tmp', mode: 'plan', signal: controller.signal }, path, 'compact');
  assert.match(r.error!, /任务已停止/);
  assert.equal(compacted, 1); assert.equal(started, 0);
});

test('missing relay returns a controlled failure without crashing or starting a turn', async () => {
  const result = await runAppServerCodex({
    profile: 'consolidation', ephemeral: true, cwd: tmpdir(), mode: 'plan', prompt: 'test', timeoutMs: 2000,
  }, join(tmpdir(), randomUUID(), 'absent.sock'));
  assert.match(result.error ?? '', /本地运行时连接失败.*ENOENT/);
  assert.equal(result.replyText, '');
  assert.equal(result.threadId, undefined);
});

test('a missing completion requires exact relay confirmation, never another turn', {timeout:11000},async t=>{
  let starts=0,checks=0;
  const path=await fixture(t,(value,send)=>{
    if(value.method==='initialize')response(send,value,{});
    if(value.method==='thread/start')response(send,value,{thread:{id:'offline',ephemeral:false}});
    if(value.method==='turn/start'){
      starts++;
      response(send,value,{turn:{id:'only'}});
      notification(send,'item/completed',{threadId:'offline',turnId:'only',
        item:{id:'m',type:'agentMessage',phase:'final_answer',text:'checked'}});
      notification(send,'turn/completed',{threadId:'offline',turn:{id:'other',status:'completed'}});
    }
    if(value.method==='wechat/confirmFinal'){
      checks++;
      assert.deepEqual(value.params,{threadId:'offline',turnId:'only',itemId:'m',text:'checked'});
      response(send,value,{confirmed:true});
    }
  });
  const r=await runAppServerCodex({cwd:'/tmp',profile:'companion',mode:'plan',prompt:'offline',ephemeral:false,timeoutMs:9000},path);
  assert.equal(starts,1);assert.equal(checks,1);assert.equal(r.error,undefined);assert.equal(r.replyText,'checked');
});
