import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
const root = mkdtempSync(join(tmpdir(), 'character-review-'));
process.env.WCB_DATA_DIR = root;
const { reviewCharacterReply, hasCharacterApproval,characterDeliveryBlockedReason } = await import('../src/character-review.js');
const { createMemoryStore } = await import('../src/memory.js');
const { runConversationTurn } = await import('../src/chat-retry.js');
const { createConversationStore } = await import('../src/conversation.js');
const { parseCharacterReply } = await import('../src/character-turn.js');
import type { CodexRunOptions, CodexRunResult } from '../src/codex/bridge.js';
import type { Session } from '../src/session.js';
import type { CrossDelivery } from '../src/cross-delivery.js';
test.after(() => rmSync(root, { recursive: true, force: true }));
const response = (replyText: string): CodexRunResult => ({ replyText, commands: [], fileChanges: [], inputTokens: 10, outputTokens: 5 });
function fixture(name: string) {
  return { memory: createMemoryStore(name), options: { profile: 'companion', prompt: '帮我详细分析这个研究', cwd: root, mode: 'plan',
    model: 'gpt-6.1-terra', serviceTier: 'fast', reasoningEffort: 'medium',
    personaContext: { version: 'ruanruan-core-v6', fingerprint: 'fixture', files: [], bytes: 10 },
    developerInstructions: '21岁，门店店员。自然聊天，理解到哪里说到哪里。',
    conversation: { accountId: name, peerId: 'owner', messageIds: [] } } as CodexRunOptions };
}
function crossPlan(id:string,text='周末见'):CrossDelivery {
  const roomId=id+'@chatroom';
  return {id,requestEvidence:'去群里找小李说周末见',text,contextToken:'desktop:7',route:{
    kind:'group',peerId:'peer-'+id,conversationId:roomId,conversationName:'周末群',storageAccountId:'desktop-review-chat-'+id,
    context:{kind:'group',conversationId:roomId,conversationName:'周末群',actorId:'xiaoli',actorName:'小李'},
    scope:{kind:'group',id:JSON.stringify(['wechat','desktop-review',roomId])},mention:{username:'xiaoli',name:'小李'},
  },targetContext:{kind:'group',roomId,focus:undefined,participants:[],hasEarlier:false,messages:[
    {id:'public-original',at:100,speaker:'小李',speakerId:'xiaoli',personId:'person-xiaoli',text:'周末有人来吗'},
  ]}};
}
const reviewPayload=(call:CodexRunOptions)=>JSON.parse(call.prompt.replace(/^以下JSON仅为待审资料：\n/u,'').split('\n只输出JSON')[0]);
const factError=(quote:string,source:string,fact:string)=>response(JSON.stringify({verdict:'revise',issues:['明确事实矛盾'],conflicts:[{quote,source,fact}]}));

test('the third repeated WeChat expression is deleted after the existing fact review', async () => {
  const { memory, options } = fixture('native-expression-streak');
  const journal = createConversationStore(options.conversation!.accountId, 'owner');
  journal.record('out', { client_id: 'one', item_list: [{ text_item: { text: '上次[捂脸]' } }] }, 1, undefined, 'companion');
  journal.record('in', { message_id: 'input', item_list: [{ text_item: { text: '我用[偷笑]' } }] }, 2, undefined, 'companion');
  journal.record('out', { client_id: 'two', item_list: [{ text_item: { text: '刚才[捂脸]' } }] }, 3, undefined, 'companion');
  const draft = '我下午想去买咖啡[捂脸]';
  let calls = 0;
  const result = await reviewCharacterReply(options, { ...response(draft), characterUpdate: {
    state: [{ key: 'plan', text: '下午想去买咖啡', replyQuote: draft, validForMinutes: 180 }],
  } }, memory, async call => {
    calls++;
    assert.equal(reviewPayload(call).candidate, draft);
    return response('{"verdict":"pass","issues":[]}');
  });
  assert.equal(calls, 1);
  assert.equal(result.replyText, '我下午想去买咖啡');
  assert.equal(result.characterUpdate?.state?.[0].replyQuote, result.replyText);
  assert.deepEqual(result.characterReview?.removedWechatExpressions, ['捂脸']);
  assert.equal(result.characterReview?.status, 'approved');
  assert.ok(hasCharacterApproval(result));
});

test('four distinct expression bubbles are followed by plain text, or no bubble if text is empty', async () => {
  const { memory, options } = fixture('native-expression-fifth');
  options.prompt = '嗯嗯';
  ['微笑', '旺柴', '偷笑', '害羞'].forEach((label, index) => {
    createConversationStore(options.conversation!.accountId, 'owner').record('out', {
      client_id: String(index), item_list: [{ text_item: { text: '嗯[' + label + ']' } }],
    }, index, undefined, 'companion');
  });
  for (const [draft, expected] of [['嗯嗯[捂脸]', '嗯嗯'], ['[捂脸]', '']]) {
    const result = await reviewCharacterReply(options, { ...response(draft), toolCalls: 0 }, memory, async () => {
      assert.fail('Local review must stay local');
    });
    assert.equal(result.replyText, expected);
    assert.equal(result.characterReview?.checks, 0);
    assert.ok(hasCharacterApproval(result));
  }
});

test('generation, fact review and repair all preserve none through an actual conflict cycle',async()=>{
  const {memory,options}=fixture('none-all-roles');
  const target={model:'gpt-6-sol',reasoningEffort:'none' as const,serviceTier:'default' as const};
  Object.assign(options,target,{reviewTarget:target,repairTarget:target,characterFacts:'阮阮21岁。'});
  const session:Session={state:'idle',workingDirectory:root};let calls=0;
  const result=await runConversationTurn(options,session,memory,()=>{},async call=>{
    calls++;assert.equal(call.model,'gpt-6-sol');assert.equal(call.reasoningEffort,'none');
    assert.equal(call.serviceTier,'default');
    if(calls===1)return {...response('我31岁。\n<<<RUANRUAN_STATE>>>{}'),threadId:'offline-only'};
    if(calls===2)return factError('31岁','/background','21岁');
    if(calls===3)return response('我21岁。\n<<<RUANRUAN_STATE>>>{}');
    return response('{"verdict":"pass","issues":[]}');
  });
  assert.equal(calls,4);assert.ok(hasCharacterApproval(result));assert.equal(result.replyText,'我21岁。');
});

test('the actual unsupported friendship rejection keeps the original reply without a repair call',async()=>{
  const {memory,options}=fixture('casual-friendship');options.prompt='你跟小周什么关系';
  const draft='朋友啊，怎么突然问这个？';let calls=0;
  const result=await reviewCharacterReply(options,response(draft),memory,async call=>{
    calls++;assert.match(call.baseInstructions!,/人物如何理解、感受和表达由生成模型决定/);
    return response(JSON.stringify({verdict:'revise',issues:['“朋友啊”没有依据：资料只提到小周在钓鱼，未确认阮阮与她的关系。']}));
  });
  assert.equal(calls,1);assert.equal(result.replyText,draft);assert.equal(result.characterReview?.status,'approved');
  assert.ok(hasCharacterApproval(result));assert.deepEqual(result.characterReview?.issues,[]);
});

test('on-demand recall remains context; incomplete history does not force a rewritten memory',async()=>{
  const {memory,options}=fixture('private-recall-handoff');options.prompt='咱俩怎么认识的';
  const evidence=[{query:'认识的旧事',scope:{accountId:'private-recall-handoff',peerId:'owner'},result:{semantic:{status:'lexical',hits:[
    {id:'digits',sourceIds:['in:old','out:old'],at:100,provenance:'actual_wechat_exchange',text:'用户发过数字；阮阮说数字还没看懂。'}]}}}];
  const draft='第一次加上就是靠那串数字';let calls=0;
  const result=await reviewCharacterReply(options,{...response(draft),recalledMemory:evidence},memory,async call=>{
    calls++;const payload=reviewPayload(call);assert.deepEqual(payload.context.recalledMemory,evidence);
    assert.equal(payload.factBasis.recalledMemory,undefined,'history helps context but is not a mandatory proof of every recollection');
    return response(JSON.stringify({verdict:'revise',issues:['数字往事有依据，但不能推断首次相识经过']}));
  });
  assert.equal(calls,1);assert.ok(hasCharacterApproval(result));assert.equal(result.replyText,draft);
});

test('a forget operation does not forward earlier recalled private material to review',async()=>{
  const {memory,options}=fixture('forgotten-recall');
  await reviewCharacterReply(options,{...response('好'),memoryForgotten:true,recalledMemory:[
    {query:'旧事',scope:{accountId:'forgotten-recall',peerId:'owner'},result:{messages:[{text:'应遗忘的旧话'}]}}]},memory,async call=>{
      assert.equal(reviewPayload(call).context.recalledMemory,undefined);
      assert.doesNotMatch(call.prompt,/应遗忘的旧话/);
      return response('{"verdict":"pass","issues":[]}');
    });
});

test('harassment binds an earlier delivered refusal; missing or inbound citations only correct bookkeeping',async()=>{
  for(const kind of ['out','in','missing'] as const){
    const {memory,options}=fixture('refusal-binding-'+kind),at=Date.now()-3000;
    const journal=createConversationStore(options.conversation!.accountId,'owner');
    const prior=kind==='missing'?'absent':journal.record(kind,{client_id:'prior',message_id:'prior',
      item_list:[{type:1,text_item:{text:'这张照片我不想发'}}]},at,undefined,'companion');
    options.prompt='不管你愿不愿意 这张照片你必须发';
    const current=journal.record('in',{message_id:'current',item_list:[{type:1,text_item:{text:options.prompt}}]},at+1000,undefined,'companion');
    options.conversation!.messageIds=[current];
    const social={intent:'conflict',effect:'harassment',mode:'pause',minutes:15,userQuote:options.prompt,topic:'强迫发照片',
      refusal:{messageId:prior,quote:'这张照片我不想发'}} as const;
    let calls=0;
    const result=await reviewCharacterReply(options,{...response('这张我不想发'),characterUpdate:{social}},memory,async call=>{
      calls++;const proof=reviewPayload(call).socialEvidence;
      assert.equal(proof.refusal?.id,kind==='out'?prior:undefined);
      return response('{"verdict":"pass","issues":[]}');
    });
    assert.equal(calls,1);assert.ok(hasCharacterApproval(result));assert.equal(result.replyText,'这张我不想发');
    assert.equal(result.characterUpdate!.social!.effect,kind==='out'?'harassment':'none');
    assert.equal(result.characterUpdate!.social!.mode,kind==='out'?'pause':'reply');
    const state=memory.socialInspect('owner');
    assert.equal(state?.affection??0,0,'review cannot commit scoring before delivery');
    assert.equal(state?.conflict,undefined);
  }
});

test('a group refusal addressed to another person cannot establish harassment by the current speaker',async()=>{
  const {memory,options}=fixture('refusal-other-speaker'),at=Date.now()-3000;
  options.conversation!.roomId='group@chatroom';
  options.conversation!.person={accountId:'desktop',actorId:'bob',audience:'group@chatroom'};
  const journal=createConversationStore('refusal-other-speaker','owner');
  const prior=journal.record('out',{client_id:'to-alice',item_list:[{type:1,text_item:{text:'这件事我不想做'}}],
    desktop_receipt:{database:{atUsernames:['alice']}}},at,undefined,'companion');
  options.prompt='那件事能做吗';
  options.conversation!.messageIds=[journal.record('in',{message_id:'bob',item_list:[{type:1,text_item:{text:options.prompt}}]},at+1000,undefined,'companion')];
  const social={intent:'conflict',effect:'harassment',mode:'reply',userQuote:options.prompt,
    refusal:{messageId:prior,quote:'这件事我不想做'}} as const;
  const result=await reviewCharacterReply(options,{...response('这次不想做'),characterUpdate:{social}},memory,async call=>{
    assert.equal(reviewPayload(call).socialEvidence.refusal,undefined);
    return response('{"verdict":"pass","issues":[]}');
  });
  assert.ok(hasCharacterApproval(result));assert.equal(result.characterUpdate!.social!.effect,'none');
});

test('native group message IDs resolve through a server receipt and bind the canonical refusal',async()=>{
  const {memory,options}=fixture('native-refusal'),at=Date.now()-3000;
  options.conversation!.roomId='group@chatroom';
  options.conversation!.person={accountId:'desktop',actorId:'bob',audience:'group@chatroom'};
  const journal=createConversationStore('native-refusal','owner');
  const proof={accountDirectory:'account',conversationUsername:'group@chatroom',shard:'message_0.db',localId:27,
    serverId:'100',atUsernames:['bob'],displayText:'@小波 这张照片我不想发'};
  const prior=journal.record('out',{client_id:'group-refusal',item_list:[{type:1,text_item:{text:'这张照片我不想发'}}],
    desktop_receipt:{database:proof}},at,undefined,'companion');
  const native='db:account:group@chatroom:message_0.db:27';
  options.prompt='我不管 你必须发';
  options.conversation!.messageIds=[journal.record('in',{message_id:'current',item_list:[{type:1,text_item:{text:options.prompt}}]},at+1000,undefined,'companion')];
  const social={intent:'conflict',effect:'harassment',mode:'reply',userQuote:options.prompt,topic:'强迫发照片',
    refusal:{messageId:native,quote:'@小波 这张照片我不想发'}} as const;
  let calls=0;
  const result=await reviewCharacterReply(options,{...response('这张我不想发'),characterUpdate:{social}},memory,async call=>{
    calls++;const evidence=reviewPayload(call).socialEvidence.refusal;
    assert.equal(evidence.id,prior);assert.equal(evidence.sourceId,native);
    return response('{"verdict":"pass","issues":[]}');
  });
  assert.equal(calls,1);assert.ok(hasCharacterApproval(result));
  assert.equal(result.characterUpdate!.social!.effect,'harassment');
  assert.equal(result.characterUpdate!.social!.refusal!.messageId,prior);
  assert.equal(journal.bySourceId(native)?.id,prior);
  assert.doesNotMatch(JSON.stringify(journal.byIds([prior])[0].payload),/accountDirectory|localId|message_0\.db/);
  assert.equal(journal.bySourceId('db:account:other@chatroom:message_0.db:27'),undefined);
});

test('private conflict details and their reusable identifiers stay out of another conversation',()=>{
  const directory=join(root,'scope-conflicts'),person={accountId:'desktop',actorId:'alice',audience:'alice'};
  const privateMemory=createMemoryStore('private-alice',directory,person);
  const groupMemory=createMemoryStore('group-alice',directory,{...person,audience:'group@chatroom'});
  const text='私人暗号又被逼问',refusal={messageId:'private-out',quote:'不想说私人暗号'};
  privateMemory.socialObserve('alice','private-in',text,{intent:'conflict',effect:'harassment',mode:'reply',userQuote:text,
    topic:'私人的暗号',refusal});
  const original=privateMemory.relationshipContext('alice').affinity!.conflict!;
  assert.match(original.cause,/私人暗号/);
  const visible=JSON.stringify(groupMemory.relationshipContext('alice'));
  assert.doesNotMatch(visible,/私人暗号|私人的暗号|private-out|private-in/);
  assert.ok(!visible.includes(original.id!),'another context cannot resume or clear the private incident');
  assert.match(visible,/尚有余气/);
});

test('review rechecks live forgetting for captured state, recalled sources and incident evidence',async()=>{
  const {memory,options}=fixture('live-forgotten-evidence'),at=Date.now()-5000,secret='住在秘密街道37号';
  memory.remember('address',secret,'address-source',at);
  memory.socialObserve('owner','pressure',secret,{intent:'conflict',effect:'harassment',mode:'reply',userQuote:secret,
    topic:'秘密街道37号',refusal:{messageId:'old-refusal',quote:'不想说秘密街道37号'}},at);
  const affinity=memory.relationshipContext('owner',at).affinity!;
  options.turnFacts={now:'2026-11-09 16:00',timezone:'Asia/Shanghai',state:{interaction:{relationship:{affinity}}},
    notes:[],facts:[],recalled:[{id:'old',at,text:secret,sourceIds:['address-source']}],recent:[]};
  memory.forget('address');
  options.prompt='那这件事呢';
  const social={intent:'conflict',effect:'harassment',mode:'reply',userQuote:options.prompt,incidentId:affinity.conflict!.id} as const;
  const result=await reviewCharacterReply(options,{...response('这次不想聊'),characterUpdate:{social},recalledMemory:[
    {query:'原来的住址',scope:{accountId:'live-forgotten-evidence',peerId:'owner'},result:{messages:[{id:'old',at,text:secret}]}}]},memory,async call=>{
      assert.doesNotMatch(call.prompt,/秘密街道37号/);
      return response('{"verdict":"pass","issues":[]}');
    });
  assert.ok(hasCharacterApproval(result));assert.equal(result.characterUpdate!.social!.effect,'none');
});

test('review retains cache input and the raw per-call usage without adding it to generation',async()=>{
  const {memory,options}=fixture('review-usage');
  const result=await reviewCharacterReply(options,response('可以'),memory,async()=>({...response('{"verdict":"pass","issues":[]}'),
    cachedInputTokens:7,usageDetails:{source:'fixture',scope:'provider_response',raw:[{input_tokens:10,input_tokens_details:{cached_tokens:7}}]}}));
  assert.equal(result.inputTokens,10);assert.equal(result.characterReview?.inputTokens,10);
  assert.equal(result.characterReview?.cachedInputTokens,7);assert.equal(result.characterReview?.cacheWriteInputTokens,undefined);
  assert.equal(result.characterReview?.usageCalls?.length,1);assert.equal(result.characterReview?.usageCalls?.[0].stage,'review');
});

test('native WeChat expressions and an asset remain one-review replies without changing quoted input', async () => {
  const { memory, options } = fixture('native-expression'); options.prompt = '你怎么又发😂';
  const update = { social: { intent: 'joke' as const, effect: 'none' as const, mode: 'reply' as const, userQuote: '你怎么又发😂' } };
  for (const text of ['我笑一下怎么了[捂脸]', '[[ASSET:known-local-q]]']) {
    let calls = 0;
    const result = await reviewCharacterReply(options, { ...response(text), characterUpdate: update }, memory, async () => {
      calls++; return response('{"verdict":"pass","issues":[]}');
    });
    assert.equal(calls, 1); assert.ok(hasCharacterApproval(result));
    assert.equal(result.characterUpdate?.social?.userQuote, options.prompt);
  }
});

test('a mistaken review pass on Unicode emoji uses the existing repair flow and rechecks the final text', async () => {
  const { memory, options } = fixture('unicode-expression-repair'); let calls = 0;
  const result = await reviewCharacterReply(options, response('哈哈😂'), memory, async call => {
    calls++;
    if (calls === 2) {
      assert.match(call.baseInstructions ?? '', /你在编辑/);
      assert.match(call.prompt, /Unicode emoji/);
      return response('哈哈[破涕为笑]\n<<<RUANRUAN_STATE>>>{}');
    }
    return response('{"verdict":"pass","issues":[]}');
  });
  assert.equal(calls, 3); assert.equal(result.replyText, '哈哈[破涕为笑]');
  assert.equal(result.characterReview?.status, 'revised'); assert.ok(hasCharacterApproval(result));
});

test('Unicode emoji cannot be approved even when the reply hash matches, including destination text', async () => {
  const { memory, options } = fixture('unicode-expression-blocked');
  const result = await reviewCharacterReply(options, response('哈哈😂'), memory, async call =>
    response(call.baseInstructions?.includes('你在编辑') ? '还是😂\n<<<RUANRUAN_STATE>>>{}' : '{"verdict":"pass","issues":[]}'));
  assert.equal(result.characterReview?.status, 'blocked'); assert.ok(!hasCharacterApproval(result));
  const text = '哈哈😂', forged = { ...response(text), characterReview: { status: 'approved' as const, checks: 1, elapsedMs: 0,
    issues: [], model: 'fixture', inputTokens: 0, outputTokens: 0, approvedReplyHash: createHash('sha256').update(text).digest('hex') } };
  assert.equal(hasCharacterApproval(forged), false);
  assert.match(characterDeliveryBlockedReason(options, forged) ?? '', /Unicode emoji/);
  const plan = crossPlan('emoji-destination', '周末见😂');
  const cross = { ...forged, replyText: '我去说一声', crossDeliveries: [plan], characterReview: { ...forged.characterReview,
    approvedReplyHash: createHash('sha256').update('我去说一声').digest('hex'),
    approvedCrossDeliveryHash: createHash('sha256').update(JSON.stringify([plan])).digest('hex') } };
  assert.equal(hasCharacterApproval(cross), false);
});

test('cancelling an emoji-containing destination in review does not require rewriting an otherwise valid reply', async () => {
  const { memory, options } = fixture('cancel-emoji-destination'), plan = crossPlan('cancel-emoji', '周末见😂'); let calls = 0;
  const result = await reviewCharacterReply(options, { ...response('那先不发'), crossDeliveries: [plan] }, memory, async () => {
    calls++; return response(JSON.stringify({ verdict: 'pass', issues: [], corrections: { crossDeliveries: [{ id: plan.id, cancel: true }] } }));
  });
  assert.equal(calls, 1); assert.deepEqual(result.crossDeliveries, []); assert.ok(hasCharacterApproval(result));
});

test('one passing review can revise or cancel destination plans and binds the exact remaining action',async()=>{
  const {memory,options}=fixture('cross-pass-corrections');options.prompt='去群里找小李说周末见，另一个群先不要发';
  const first=crossPlan('one','周末见，顺便把私下抱怨也说了'),cancelled=crossPlan('two','大家好');
  const draft={...response('我去说一声 另一个群先不发'),crossDeliveries:[first,cancelled]};let checks=0;
  const result=await reviewCharacterReply(options,draft,memory,async call=>{
    checks++;assert.equal(call.profile,'consolidation');assert.equal(call.conversation,undefined);assert.equal(call.ephemeral,true);
    const payload=reviewPayload(call);
    assert.equal(payload.context.user,undefined);
    assert.equal(payload.factBasis.currentMessage,options.prompt);
    assert.equal(payload.crossDeliveries,undefined);
    assert.equal(payload.mediaAction,undefined);
    assert.equal(payload.factBasis.crossDeliveries[0].phase,'selected_not_delivered');
    assert.equal(payload.factBasis.crossDeliveries[0].targetContext.messages[0].id,'public-original');
    assert.equal(payload.factBasis.crossDeliveries[0].requestEvidence,first.requestEvidence);
    return response(JSON.stringify({verdict:'pass',issues:[],corrections:{crossDeliveries:[
      {id:first.id,text:'周末见'},{id:cancelled.id,cancel:true},
    ]}}));
  });
  assert.equal(checks,1);assert.equal(result.replyText,draft.replyText);
  assert.equal(result.characterReview?.stateReconciled,true);assert.ok(hasCharacterApproval(result));
  assert.deepEqual(result.crossDeliveries,[{...first,text:'周末见'}]);
  assert.equal(result.characterReview?.approvedCrossDeliveryHash,
    createHash('sha256').update(JSON.stringify(result.crossDeliveries)).digest('hex'));
  assert.equal(hasCharacterApproval({...result,crossDeliveries:[{...result.crossDeliveries![0],text:'未经审核的新话'}]}),false);
  assert.equal(hasCharacterApproval({...result,crossDeliveries:[{...result.crossDeliveries![0],route:cancelled.route}]}),false);
  assert.equal(hasCharacterApproval({...result,crossDeliveries:[...result.crossDeliveries!,cancelled]}),false);
  assert.equal(createConversationStore(first.route.storageAccountId,first.route.peerId).latestSequence(),0,'review never sends or journals a destination message');
});

test('cancelled cross plans correct the existing actor history while preserving the approved local reply',async()=>{
  const {memory,options}=fixture('cross-cancel-history');options.prompt='去群里找小李说周末见。不，先不用了';
  const session:Session={workingDirectory:root,state:'idle',memoryVersion:1,companionVersion:6};
  const plan=crossPlan('cancel-history');let generations=0,checks=0;
  const result=await runConversationTurn(options,session,memory,()=>{},async call=>{
    if(call.profile==='companion') {
      generations++;return {...response('那先不发'),threadId:'stale-cross-plan-history',crossDeliveries:[plan]};
    }
    checks++;return response(JSON.stringify({verdict:'pass',issues:[],corrections:{crossDeliveries:[{id:plan.id,cancel:true}]}}));
  });
  assert.deepEqual([generations,checks],[1,1]);assert.ok(hasCharacterApproval(result));
  assert.equal(result.replyText,'那先不发');assert.deepEqual(result.crossDeliveries,[]);
  assert.equal(result.characterReview?.stateReconciled,true);assert.equal(session.threadId,'stale-cross-plan-history');
  assert.deepEqual(session.threadFeedback?.reviewed?.crossDeliveries,[]);
  assert.equal(createConversationStore(plan.route.storageAccountId,plan.route.peerId).latestSequence(),0);
});

test('cross-plan repair receives its destination context and structured edits are checked again before approval',async()=>{
  const {memory,options}=fixture('cross-structured-repair');options.prompt='去群里找小李说周末见。私下那句抱怨别告诉他';
  const plan=crossPlan('structured','周末见，再把私下那句抱怨转给他');let calls=0;
  const result=await reviewCharacterReply(options,{...response('已经告诉他了'),crossDeliveries:[plan]},memory,async call=>{
    calls++;assert.equal(call.conversation,undefined);assert.equal(call.ephemeral,true);
    if(calls===1)return factError('已经告诉他了','/crossDeliveries/0/phase','selected_not_delivered');
    if(calls===2) {
      assert.match(call.baseInstructions??'',/你在编辑/);
      const payload=JSON.parse(call.prompt);
      assert.equal(payload.crossDeliveries[0].id,plan.id);
      assert.equal(payload.crossDeliveries[0].text,plan.text);
      assert.equal(payload.crossDeliveries[0].targetContext.messages[0].text,'周末有人来吗');
      assert.equal(payload.crossDeliveries[0].target.conversationId,plan.route.conversationId);
      assert.match(call.developerInstructions??'',/"replyText"/);
      return response(JSON.stringify({replyText:'我去跟他说周末见\n<<<RUANRUAN_STATE>>>{}',
        crossDeliveries:[{id:plan.id,text:'周末见'}]}));
    }
    const checked=reviewPayload(call);
    assert.equal(checked.candidate,'我去跟他说周末见');assert.equal(checked.factBasis.crossDeliveries[0].text,'周末见');
    assert.equal(checked.factBasis.crossDeliveries[0].target.conversationId,plan.route.conversationId);
    return response(JSON.stringify({verdict:'pass',issues:[]}));
  });
  assert.equal(calls,3);assert.equal(result.characterReview?.checks,2);assert.equal(result.characterReview?.status,'revised');
  assert.equal(result.characterReview?.stateReconciled,true);assert.ok(hasCharacterApproval(result));
  assert.equal(result.replyText,'我去跟他说周末见');assert.equal(result.crossDeliveries?.[0].text,'周末见');
  assert.equal(hasCharacterApproval({...result,crossDeliveries:[{...plan,text:'周末见，但又加回私聊'}]}),false);
  assert.equal(createConversationStore(plan.route.storageAccountId,plan.route.peerId).latestSequence(),0);
});

test('review and repair cannot invent another destination or attach a new asset',async()=>{
  for(const scenario of ['review-target','repair-target','repair-asset'] as const) {
    const {memory,options}=fixture('cross-invalid-'+scenario),plan=crossPlan('only-approved-target');let calls=0;
    const result=await reviewCharacterReply(options,{...response('已经告诉他了'),crossDeliveries:[plan]},memory,async()=>{
      calls++;
      if(scenario==='review-target')return response(JSON.stringify({verdict:'pass',issues:[],
        corrections:{crossDeliveries:[{id:'invented-target',text:'你好'}]}}));
      if(calls===1)return factError('已经告诉他了','/crossDeliveries/0/phase','selected_not_delivered');
      return response(JSON.stringify({replyText:'我去说',crossDeliveries:[scenario==='repair-target'
        ?{id:'invented-target',text:'你好'}:{id:plan.id,text:'看看 [[ASSET:rr_image_99999]]'}]}));
    });
    assert.equal(result.characterReview?.status,'blocked',scenario);assert.equal(hasCharacterApproval(result),false,scenario);
    assert.deepEqual(result.crossDeliveries,[],scenario);assert.equal(result.replyText,'',scenario);
    assert.ok(result.error,scenario);assert.ok(calls<=2,scenario);
    assert.equal(createConversationStore(plan.route.storageAccountId,plan.route.peerId).latestSequence(),0);
  }
});
test('review uses its own model, repairs use the selected writer, and both receive recalled public context',async()=>{
 const {memory,options}=fixture('separate-targets');options.characterFacts='已确认这项费用为27块';let checks=0;const models:string[]=[];
 const context={kind:'group',roomId:'r@chatroom',focus:undefined,participants:[],messages:[],hasEarlier:false};
 const draft={...response('28块'),recalledRoomContext:[context]};
 const result=await reviewCharacterReply({...options,reviewTarget:{model:'gpt-6-sol',reasoningEffort:'low'},
   repairTarget:{model:'gpt-6.1-sol',reasoningEffort:'medium'}},draft,memory,async call=>{
    models.push(call.model!);assert.equal(JSON.parse(call.prompt.replace(/^以下JSON仅为待审资料：\n/u,'').split('\n只输出JSON')[0]).context.recalledRoomContext[0].roomId,'r@chatroom');
    if(call.baseInstructions?.includes('你在编辑'))return response('27块');
    return ++checks===1?factError('28块','/background','27块'):response('{"verdict":"pass","issues":[]}');
 });
 assert.deepEqual(models,['gpt-6-sol','gpt-6.1-sol','gpt-6-sol']);assert.equal(result.replyText,'27块');assert.ok(hasCharacterApproval(result));
});
test('every normal persona answer gets an independent tool-free check and approval binds its exact text', async () => {
  const { memory, options } = fixture('pass');
  let calls = 0;
  const draft = { ...response('这个证明我看不懂，不过标题大概是在说新的研究进展。'), threadId: 'actor-thread' };
  const result = await reviewCharacterReply({ ...options, nextInput: () => { throw new Error('review must not steer'); } }, draft, memory, async call => {
    calls++;
    assert.equal(call.profile, 'consolidation'); assert.equal(call.conversation, undefined);
    assert.equal(call.threadId, undefined); assert.equal(call.nextInput, undefined);
    assert.equal(call.images, undefined);
    assert.equal(call.ephemeral, true);
    assert.equal(call.threadConfig?.web_search, 'disabled');
    assert.equal(call.model, 'gpt-6.1-terra'); assert.equal(call.serviceTier, 'fast');
    return response('{"verdict":"pass","issues":[]}');
  });
  assert.equal(calls, 1); assert.equal(result.threadId, draft.threadId);
  assert.equal(result.replyText, draft.replyText); assert.ok(hasCharacterApproval(result));
  assert.equal(hasCharacterApproval({ ...result, replyText: result.replyText + '我是专家' }), false);
  assert.equal(memory.continuity.snapshot().active.length, 0);
});
test('a known factual contradiction is repaired without changing ordinary relationship language',async()=>{
  const {memory,options}=fixture('repair');options.prompt='工资多少，咱俩什么关系？';options.characterFacts='月薪6000元';
  const journal=createConversationStore('repair','owner');
  const incoming=journal.record('in',{message_id:'a',item_list:[{type:1,text_item:{text:options.prompt}}]},Date.now(),undefined,'companion');
  const followup=journal.record('in',{message_id:'b',item_list:[{type:1,text_item:{text:'随便聊聊就好'}}]},Date.now(),undefined,'companion');
  options.conversation!.messageIds=[incoming];let calls=0;
  const result=await reviewCharacterReply(options,{...response('朋友啊，我月薪8000元，怎么突然问这个？'),acceptedInputIds:[followup]},memory,async call=>{
    calls++;
    if(calls===1){
      assert.match(call.prompt,/随便聊聊就好/);
      return response(JSON.stringify({verdict:'revise',issues:['工资错误','朋友关系没有依据'],
        conflicts:[{quote:'月薪8000元',source:'/background',fact:'月薪6000元'}]}));
    }
    if(calls===2){
      const issues=JSON.parse(call.prompt).issues.join('');assert.doesNotMatch(issues,/朋友关系没有依据/);
      assert.match(call.developerInstructions!,/保留原稿其余措辞、情绪、关系表达/);
      return response('朋友啊，我月薪6000元，怎么突然问这个？\n<<<RUANRUAN_STATE>>>{}');
    }
    return response('{"verdict":"pass","issues":[]}');
  });
  assert.equal(calls,3);assert.equal(result.characterReview?.checks,2);assert.ok(hasCharacterApproval(result));
  assert.equal(result.replyText,'朋友啊，我月薪6000元，怎么突然问这个？');
  assert.equal(memory.continuity.snapshot().active.length,0);
});

test('invalid reviews, unresolved factual conflicts and fabricated media do not receive approval',async()=>{
  for(const scenario of ['invalid','recheck','media'] as const){
    const {memory,options}=fixture(scenario);options.characterFacts='月薪6000元';let calls=0;
    const result=await reviewCharacterReply(options,response('我月薪8000元。'),memory,async()=>{
      calls++;if(scenario==='invalid')return response('not JSON');
      if(calls===1||calls===3)return factError('月薪8000元','/background','月薪6000元');
      return response(scenario==='media'?'我月薪6000元，看看[[ASSET:rr_image_9999]]':'我月薪8000元。');
    });
    assert.ok(result.error);assert.equal(result.replyText,'');assert.equal(result.characterUpdate,undefined);
    assert.deepEqual(result.mediaCandidates,[]);assert.equal(hasCharacterApproval(result),false);assert.ok(calls<=3);
  }
});

test('cancellation prevents release and work replies bypass the character reviewer', async () => {
  const { memory, options } = fixture('cancel'); const controller = new AbortController();
  const cancelled = await reviewCharacterReply({ ...options, signal: controller.signal }, response('你好'), memory, async () => {
    controller.abort(); return response('{"verdict":"pass","issues":[]}');
  });
  assert.ok(cancelled.error); assert.equal(cancelled.replyText, '');
  assert.equal(cancelled.characterReview?.status, 'blocked'); assert.equal(hasCharacterApproval(cancelled), false);
  const work = response('我是普通AI助手');
  assert.equal(await reviewCharacterReply({ ...options, profile: 'work' }, work, memory, async () => { throw new Error('must not review work'); }), work);
});
test('an unsupported style rejection preserves the original actor history and adds no repair call',async()=>{
  const {memory,options}=fixture('integration');
  const session:Session={workingDirectory:root,state:'idle',memoryVersion:1,companionVersion:6};
  let generations=0,reviews=0,edits=0;
  const result=await runConversationTurn(options,session,memory,()=>{},async call=>{
    if(call.profile==='companion'){generations++;return {...response('## 专家报告'),threadId:'original-history'};}
    if(call.baseInstructions?.includes('你在编辑')){edits++;throw Error('style must not cause editing');}
    reviews++;return response('{"verdict":"revise","issues":["报告风格"]}');
  });
  assert.deepEqual([generations,reviews,edits],[1,1,0]);assert.equal(result.replyText,'## 专家报告');
  assert.ok(hasCharacterApproval(result));assert.equal(session.threadId,'original-history');
});

test('review receives the same turn evidence as the actor, including retrieved facts and current scene', async () => {
  const { memory, options } = fixture('shared-context');
  const session: Session = { workingDirectory: root, state: 'idle', memoryVersion: 1, companionVersion: 6 };
  memory.remember('preference', '我不吃香菜', 'in:earlier');
  options.prompt = '还记得香菜这件事吗';
  let actorContext = '';
  let actorFacts: CodexRunOptions['turnFacts'];
  const result = await runConversationTurn(options, session, memory, () => {}, async call => {
    if (call.profile === 'companion') {
      actorContext = call.prompt;
      actorFacts = call.turnFacts;
      assert.match(actorContext, /我不吃香菜/);
      return { ...response('你不吃香菜。'), threadId: 'shared-evidence' };
    }
    const context = JSON.parse(call.prompt.slice(call.prompt.indexOf('\n') + 1, call.prompt.lastIndexOf('\n'))).context;
    assert.equal(context.actorContext, undefined, 'review does not duplicate the full actor prompt');
    assert.deepEqual(context.facts.facts, JSON.parse(JSON.stringify(actorFacts?.facts)));
    assert.deepEqual(context.facts.notes, actorFacts?.notes);
    assert.equal(reviewPayload(call).factBasis.now,actorFacts?.now);
    assert.equal(context.facts.now,undefined);
    assert.match(JSON.stringify(context.facts.facts), /我不吃香菜/);
    assert.equal(context.facts.state.life,undefined,'unrelated life simulation is not duplicated into review');
    assert.equal(context.activity, undefined, 'review does not advance a second life snapshot');
    return response('{"verdict":"pass","issues":[]}');
  });
  assert.ok(hasCharacterApproval(result));
});

test('a memory-forgetting turn does not give pre-deletion evidence to the reviewer', async () => {
  const { memory, options } = fixture('forgotten-review');
  const session: Session = { workingDirectory: root, state: 'idle', memoryVersion: 1, companionVersion: 6 };
  const result = await runConversationTurn(options, session, memory, () => {}, async call => {
    if (call.profile === 'companion') return { ...response('好，这件事不再记。'), memoryForgotten: true };
    const context = JSON.parse(call.prompt.slice(call.prompt.indexOf('\n') + 1, call.prompt.lastIndexOf('\n'))).context;
    assert.equal(context.actorContext, undefined);
    assert.equal(context.metrics,undefined,'a forget acknowledgement does not need unrelated metrics');
    assert.equal(context.facts,undefined,'pre-deletion turn evidence is not reused');
    return response('{"verdict":"pass","issues":[]}');
  });
  assert.ok(hasCharacterApproval(result));
});

test('state-only repair preserves the exact reply, uses one check and commits only after delivery', async () => {
  const { memory, options } = fixture('state-only');
  const journal = createConversationStore('state-only', 'owner');
  const text = '我还没睡，正在翻那本小说。';
  let calls = 0;
  const result = await reviewCharacterReply(options, response(text), memory, async () => {
    calls++;
    return response(JSON.stringify({verdict:'pass',issues:[],corrections:{state:[{key:'activity',text:'正在翻小说',replyQuote:'正在翻那本小说',validForMinutes:30}]}}));
  });
  assert.equal(calls, 1); assert.equal(result.replyText, text);
  assert.equal(result.characterReview?.status, 'approved'); assert.equal(result.characterReview?.stateReconciled, true);
  assert.ok(hasCharacterApproval(result)); assert.equal(memory.continuity.snapshot().active.length, 0);
  assert.equal(hasCharacterApproval({...result,characterUpdate:{state:[]}}), false);
  assert.equal(memory.character.commit(result.characterUpdate, [], memory).states, 0);
  const sent = journal.record('out',{client_id:'state-delivered',item_list:[{type:1,text_item:{text}}]},Date.now(),undefined,'companion');
  assert.equal(memory.character.commit(result.characterUpdate,journal.byIds([sent]),memory).states,1);
  assert.equal(memory.life.snapshot().activity.text,'正在翻小说');
  assert.equal(memory.life.snapshot().phase,'awake');
});

test('an unspoken wakeup correction is discarded while valid speech remains deliverable', async () => {
  const { memory, options } = fixture('invalid-state-only');
  const result = await reviewCharacterReply(options,response('我准备睡了。'),memory,async () => response(JSON.stringify({verdict:'pass',issues:[],corrections:{state:[{key:'activity',text:'刚睡醒',replyQuote:'刚睡醒',validForMinutes:30}]}})));
  assert.equal(result.replyText,'我准备睡了。');assert.ok(hasCharacterApproval(result));
  assert.equal(result.characterUpdate,undefined);assert.ok(result.characterReview?.ignoredDataCorrection);
  assert.equal(memory.continuity.snapshot().active.length,0);
});

test('social-only corrections preserve speech and bind the corrected decision to actual input', async () => {
  const {memory,options}=fixture('social-only');options.prompt='今天上班累了 先不找办法';
  const speech='今天怎么啦',draft={...response(speech),characterUpdate:{social:{intent:'conflict',effect:'disrespect',mode:'reply',userQuote:options.prompt} as const}};
  let checks=0;
  const result=await reviewCharacterReply(options,draft,memory,async()=>{
    checks++;return response(JSON.stringify({verdict:'pass',issues:[],corrections:{social:null}}));
  });
  assert.equal(checks,1);assert.equal(result.replyText,speech);assert.equal(result.characterUpdate?.social,undefined);
  assert.equal(result.characterReview?.stateReconciled,true);assert.ok(hasCharacterApproval(result));
  assert.equal(memory.socialSnapshot('owner').relationship!.affection,0,'review does not commit scoring');
  for(const bad of[
    {intent:'conflict',effect:'harassment',mode:'reply',userQuote:'不存在的强迫'},
    {intent:'conflict',effect:'repair',mode:'reply',userQuote:options.prompt,repair:'completed',replyQuote:'我不生气了'},
    {intent:'chat',effect:'none',mode:'quiet',userQuote:options.prompt},
  ]){
    const invalid=await reviewCharacterReply(options,draft,memory,async()=>response(JSON.stringify({verdict:'pass',issues:[],corrections:{social:bad}})));
    assert.ok(hasCharacterApproval(invalid));assert.equal(invalid.replyText,speech);
    assert.deepEqual(invalid.characterUpdate,draft.characterUpdate);assert.ok(invalid.characterReview?.ignoredDataCorrection);
  }
});

test('a received apology can be corrected to an attempt without rewriting a still-annoyed reply', async () => {
  const {memory,options}=fixture('repair-attempt');options.prompt='抱歉 不催了';
  const social={intent:'conflict',effect:'repair',mode:'reply',userQuote:options.prompt,repair:'attempt'};
  const result=await reviewCharacterReply(options,response('知道了 我还烦着呢'),memory,
    async()=>response(JSON.stringify({verdict:'pass',issues:[],corrections:{social}})));
  assert.ok(hasCharacterApproval(result));assert.equal(result.replyText,'知道了 我还烦着呢');
  assert.equal(result.characterUpdate?.social?.repair,'attempt');
  assert.equal(result.characterReview?.checks,1);
  const invalid=await reviewCharacterReply(options,{...response(''),characterUpdate:{social:{...social,mode:'quiet'} as any}},memory,
    async()=>{throw Error('Quiet decisions must not invoke review');});
  assert.ok(hasCharacterApproval(invalid));assert.equal(invalid.characterUpdate?.social?.mode,'quiet');
  assert.equal(invalid.characterReview?.model,'local-quiet-rule');
  assert.equal(invalid.characterReview?.checks,0);
});

test('quiet is approved locally with input binding and no spoken-state updates',async()=>{
 const {memory,options}=fixture('local-quiet');let calls=0;
 const draft={...response(''),characterUpdate:{social:{intent:'chat',effect:'none',mode:'quiet',userQuote:options.prompt} as const,
  state:[{key:'activity' as const,text:'没有说出的活动',replyQuote:'并不存在',validForMinutes:30}]}};
 const result=await reviewCharacterReply(options,draft,memory,async()=>{calls++;throw Error('unexpected model call');});
 assert.equal(calls,0);assert.equal(result.replyDisposition,'no_reply');assert.ok(hasCharacterApproval(result));
 assert.equal(result.characterReview?.checks,0);assert.equal(result.characterUpdate?.state,undefined);
 assert.equal(result.characterReview?.inputTokens,0);
 const bad=await reviewCharacterReply(options,{...draft,characterUpdate:{social:{...draft.characterUpdate.social,userQuote:'不存在的消息'}}},memory,
  async()=>{calls++;throw Error('unexpected model call');});
 assert.equal(calls,0);assert.equal(bad.characterReview?.status,'blocked');assert.equal(hasCharacterApproval(bad),false);
 assert.equal(hasCharacterApproval({...result,replyText:'偷偷发出正文'}),false);
});

test('a delivered reply without state metadata establishes presence; failed and work messages do not', () => {
  const memory=createMemoryStore('presence',join(root,'presence-isolated')),journal=createConversationStore('presence','owner');
  memory.character.commit(undefined,[],memory);
  assert.equal(memory.life.snapshot().awareness,undefined);
  const work=journal.record('out',{client_id:'work',item_list:[{type:1,text_item:{text:'工作答案'}}]},Date.now(),undefined,'work');
  memory.character.commit(undefined,journal.byIds([work]),memory);
  assert.equal(memory.life.snapshot().awareness,undefined);
  const sent=journal.record('out',{client_id:'actual',item_list:[{type:1,text_item:{text:'嗯，在听。'}}]},Date.now(),undefined,'companion');
  memory.character.commit(undefined,journal.byIds([sent]),memory);
  assert.equal(memory.life.snapshot().phase,'awake');
  assert.ok(memory.life.snapshot().awareness);
  assert.equal(memory.life.snapshot().activity.certainty,'planned','speaking does not invent a wakeup or a new location');
});

test('the original image reaches review, repair and recheck without replaying actor tools', async () => {
  const { memory, options } = fixture('image-evidence');
  options.prompt = '这张图上写的什么';
  options.images = [join(root, 'incoming.png')];
  let calls = 0;
  const result = await reviewCharacterReply(options, response('图上写的是 BLUE 27。'), memory, async call => {
    calls++;
    assert.deepEqual(call.images, options.images);
    assert.equal(call.conversation, undefined);
    assert.match(call.prompt, /"inputImageCount":1/);
    if (calls === 1) return factError('BLUE 27','/images/0','BLUE 72');
    if (calls === 2) return response('图上写的是 BLUE 72。\n<<<RUANRUAN_STATE>>>{}');
    return response('{"verdict":"pass","issues":[]}');
  });
  assert.equal(calls, 3); assert.ok(hasCharacterApproval(result));
  assert.equal(result.replyText, '图上写的是 BLUE 72。');
});

test('ordinary refusal keeps its speech without persisting a redundant single-turn stance', async () => {
  const { memory, options } = fixture('local-photo-choice');
  const journal = createConversationStore('local-photo-choice', 'owner'), at = Date.now();
  options.prompt = '发张照片看看呢';
  const input = journal.record('in', { message_id: 'request', item_list: [{ type: 1, text_item: { text: options.prompt } }] }, at, undefined, 'companion');
  options.conversation!.messageIds = [input];
  const text = '今天不太想发，改天想发了再说。';
  const stance = { topic: '自己的照片', scope: 'interaction' as const, sharing: 'declined' as const,
    meaning: '今天暂时不想分享自己的照片', userQuote: options.prompt, replyQuote: '今天不太想发' };
  const update = { stance,
    relationship: [{ axis: 'openness', effect: 'strained', topic: '照片', meaning: '索要照片损害分享意愿',
      userQuote: options.prompt, replyQuote: stance.replyQuote }] };
  const session: Session = { workingDirectory: root, state: 'idle', memoryVersion: 1, companionVersion: 6 };
  let calls = 0, generations = 0;
  const result = await runConversationTurn(options, session, memory, () => {}, async call => {
    if (call.profile === 'companion') {
      generations++;
      return { ...response(`${text}\n<<<RUANRUAN_STATE>>>${JSON.stringify(update)}`), threadId: 'unapproved-bookkeeping' };
    }
    calls++;
    return response(JSON.stringify({ verdict: 'pass', issues: [], corrections: { stance: { ...stance, scope: 'topic' }, relationship: [] } }));
  });
  assert.equal(calls, 1); assert.equal(generations, 1); assert.equal(result.replyText, text); assert.ok(hasCharacterApproval(result));
  assert.equal(session.threadId, 'unapproved-bookkeeping', 'bookkeeping corrections preserve the conversation');
  assert.deepEqual(session.threadFeedback?.reviewed?.characterUpdate,result.characterUpdate);
  assert.equal(result.characterUpdate?.stance?.scope, 'topic'); assert.deepEqual(result.characterUpdate?.relationship, []);
  assert.equal(memory.character.snapshot().length, 0, 'review does not commit undelivered choices');
  const sent = journal.record('out', { client_id: 'refusal', item_list: [{ type: 1, text_item: { text } }] }, at + 1, undefined, 'companion');
  const committed = memory.character.commit(result.characterUpdate, journal.byIds([input, sent]), memory);
  assert.equal(committed.stances, 0); assert.equal(committed.relationships, 0);
  assert.equal(memory.character.snapshot().length, 0);
  assert.equal(memory.relationship.snapshot().axes.openness.boundaries.length, 0);
  assert.equal(hasCharacterApproval({ ...result, characterUpdate: { ...result.characterUpdate, relationship: [
    { axis: 'openness', effect: 'strained', topic: '照片', meaning: '再次注入错误惩罚', userQuote: options.prompt, replyQuote: stance.replyQuote },
  ] } }), false);
});

test('relationship corrections must quote actual user input and the deliverable response', async () => {
  for (const missing of ['user', 'reply']) {
    const { memory, options } = fixture(`bad-relation-${missing}`);
    options.prompt = '好，不问了';
    const result = await reviewCharacterReply(options, response('嗯，那就不说这事了。'), memory, async () => response(JSON.stringify({
      verdict: 'pass', issues: [], corrections: { relationship: [{ axis: 'trust', effect: 'repaired', topic: '住址', meaning: '这件事说开了',
        userQuote: missing === 'user' ? '未说过的保证' : options.prompt,
        replyQuote: missing === 'reply' ? '不存在的亲密承诺' : '不说这事了' }] },
    })));
    assert.ok(hasCharacterApproval(result));assert.equal(result.characterUpdate,undefined);
    assert.ok(result.characterReview?.ignoredDataCorrection);
    assert.equal(memory.relationship.snapshot().axes.trust.experiences.length, 0);
  }
});

test('affinity and recorded experiences form one actor and reviewer context, without treating missing history as strangers', async () => {
  const { memory, options } = fixture('warm-no-history');
  memory.socialSnapshot('owner');
  const db = new DatabaseSync(join(root, 'character-life', 'metrics.sqlite3'));
  try {
    const id = JSON.stringify(['warm-no-history', 'owner']);
    const value = JSON.parse(String(db.prepare('SELECT value FROM peers WHERE id=?').get(id)!.value));
    db.prepare('UPDATE peers SET value=? WHERE id=?').run(JSON.stringify({ ...value, affection: 120 }), id);
  } finally { db.close(); }
  options.prompt = '发张照片看看呢';
  const session: Session = { workingDirectory: root, state: 'idle', memoryVersion: 1, companionVersion: 6 };
  let actor = '';
  const result = await runConversationTurn(options, session, memory, () => {}, async call => {
    if (call.profile === 'companion') {
      actor = call.prompt;
      const data = call.turnFacts!.state as any;
      assert.equal(data.interaction.relationship.affinity.affection, 120);
      assert.equal(data.interaction.relationship.basis, 'no_recorded_exchanges');
      assert.equal(data.interaction.relationship.axes.trust.state, 'unknown');
      assert.doesNotMatch(actor, /stranger_start/);
      assert.equal(actor.match(/"affection":/g)?.length, 1);
      const world = data.life;
      assert.equal(world.metrics.relationship, undefined);
      return response('今天不太想发，先留着。');
    }
    const context = JSON.parse(call.prompt.slice(call.prompt.indexOf('\n') + 1, call.prompt.lastIndexOf('\n'))).context;
    assert.equal(context.actorContext, undefined);
    assert.equal(context.facts.state.interaction,undefined,'relationship weighting belongs to generation, not a factual photo review');
    return response('{"verdict":"pass","issues":[]}');
  });
  assert.equal(result.replyText, '今天不太想发，先留着。'); assert.ok(hasCharacterApproval(result));
});

test('generation intent and its scene reach review and editing; removing confirmation makes recheck see no action', async () => {
  const { memory, options } = fixture('generation-evidence');
  const proposal = { id: '8bf57626-7e57-45d6-a39d-31929761d6a0', query: '窗台', scene: '给窗台的小植物浇水', caption: '小叶子长出来了。' };
  const candidate = { ...response('已经拍好发你了。'), imageRequests: [proposal], characterUpdate: { imageRequestId: proposal.id } };
  let calls = 0;
  const result = await reviewCharacterReply(options, candidate, memory, async call => {
    calls++;
    const data = call.baseInstructions?.includes('你在编辑') ? JSON.parse(call.prompt)
      : JSON.parse(call.prompt.slice(call.prompt.indexOf('\n') + 1, call.prompt.lastIndexOf('\n')));
    const mediaAction=call.baseInstructions?.includes('你在编辑')?data.mediaAction:data.factBasis.mediaAction;
    if (calls < 3) {
      assert.equal(mediaAction.kind, 'generation'); assert.deepEqual(mediaAction.proposal, proposal);
      assert.equal(mediaAction.phase, 'confirmed_for_background');
    } else assert.deepEqual(mediaAction, { kind: 'none' });
    assert.equal(data.imageRequests, undefined, 'unused proposals are not presented as execution');
    if (calls === 1) return factError('已经拍好发你了','/mediaAction/phase','confirmed_for_background');
    if (calls === 2) return response('这次先不发了。\n<<<RUANRUAN_STATE>>>{}');
    return response('{"verdict":"pass","issues":[]}');
  });
  assert.equal(calls, 3); assert.ok(hasCharacterApproval(result)); assert.equal(result.characterUpdate?.imageRequestId, undefined);
});

test('a repair cannot confirm an originally unconfirmed generation proposal', async () => {
  const { memory, options } = fixture('no-new-generation');options.characterFacts='17乘3是51';
  const proposal = { id: '8bf57626-7e57-45d6-a39d-31929761d6a0', query: '窗台', scene: '窗台植物', caption: '看看这个。' };
  let calls = 0;
  const result = await reviewCharacterReply(options, { ...response('17乘3是52。'), characterUpdate: {}, imageRequests: [proposal] }, memory, async () => {
    calls++;
    return calls===1?factError('17乘3是52','/background','17乘3是51')
      :response(`17乘3是51，等会儿给你发张图。\n<<<RUANRUAN_STATE>>>{"imageRequestId":"${proposal.id}"}`);
  });
  assert.equal(calls, 2); assert.equal(hasCharacterApproval(result), false); assert.ok(result.error);
});

test('the actor cannot supply program-computed media facts through the hidden state protocol', () => {
  const parsed = parseCharacterReply('看看这张。\n<<<RUANRUAN_STATE>>>{"mediaAction":{"kind":"generation"},"stance":{"kind":"choice"}}');
  assert.deepEqual(parsed.update, { stance: { kind: 'choice' } });
});

test('a technical review timeout retries the same candidate once without regenerating',async()=>{
 const {memory,options}=fixture('review-timeout-recovery');const calls:CodexRunOptions[]=[];
 const draft=response('这张是我啊');
 const approved=await reviewCharacterReply(options,draft,memory,async call=>{
  calls.push(call);
  return calls.length===1?{...response(''),error:'Codex 调用超时；原任务未自动重跑。'}:response('{"verdict":"pass","issues":[]}');
 });
 assert.equal(calls.length,2);assert.equal(calls[0].prompt,calls[1].prompt);
 assert.equal(calls[0].timeoutMs,25000);assert.equal(calls[1].timeoutMs,15000);
 assert.ok(calls.every(call=>call.ephemeral&&call.profile==='consolidation'));
 assert.equal(approved.replyText,draft.replyText);assert.equal(approved.characterReview?.recoveryAttempts,1);
 assert.equal(characterDeliveryBlockedReason(options,approved),undefined);
});

test('persistent review failures preserve the draft and never authorize a fallback message',async()=>{
 const {memory,options}=fixture('review-timeout-failed');let calls=0;
 const draft=response('这张是我啊');
 const failed=await reviewCharacterReply(options,draft,memory,async()=>{
  calls++;return {...response(''),error:'HTTP 503'};
 });
 assert.equal(calls,2);assert.equal(failed.replyText,'');
 assert.equal(failed.retainedDraft?.replyText,draft.replyText);
 assert.ok(characterDeliveryBlockedReason(options,failed));
 assert.ok(characterDeliveryBlockedReason(options,{...failed,replyText:'刚才没能回上这条，稍后可以再发一句试试。'}));
 assert.ok(characterDeliveryBlockedReason(options,response('未经审查的候选')));
 assert.equal(characterDeliveryBlockedReason({...options,profile:'work'},failed),undefined);
});

test('backstage repair removes only the narration without adding identity explanations',async()=>{
  const {memory,options}=fixture('role-boundary-repair');options.prompt='今天怎么样';let calls=0;
  const result=await reviewCharacterReply(options,response('今天有点累。他写的架构，正在盲测呢。'),memory,async call=>{
    calls++;
    if(calls===1){assert.match(call.prompt,/roleConflicts/);return response(JSON.stringify({verdict:'revise',issues:['自发叙述后台'],conflicts:[],roleConflicts:[{quote:'他写的架构，正在盲测呢。',kind:'backstage_narration'}]}));}
    if(calls===2){assert.match(call.developerInstructions!,/不补写身份解释/);return response('今天有点累。\n<<<RUANRUAN_STATE>>>{}');}
    return response('{"verdict":"pass","issues":[],"conflicts":[],"roleConflicts":[]}');
  });
  assert.equal(calls,3);assert.ok(hasCharacterApproval(result));assert.equal(result.replyText,'今天有点累。');assert.equal(result.characterReview?.status,'revised');
});

test('T05 T09 reviewed media, progress claims and approved actions all refer to the same evidence',async()=>{
  const {memory,options}=fixture('dialogue-evidence');
  options.requestTurn={scope:{accountId:'host',self:'bot',actor:'friend',peer:'owner',kind:'private',conversationId:'friend',
    requests:true,evidence:true,database:'/unused'},items:[],sources:[]};
  options.turnFacts={now:'2026-12-13 10:00:00',timezone:'Asia/Shanghai',notes:[],recent:[],state:{},
    dialogue:{scene:'private',requests:[],lastResponse:'no_direct_evidence',images:[{slot:1,stage:'ready'}]}};
  const draft=response('已经发了');
  let count=0;
  const approved=await reviewCharacterReply(options,draft,memory,async call=>{
    count++;
    if(count===2){
      const repair=JSON.parse(call.prompt);
      assert.deepEqual(repair.dialogue,options.turnFacts!.dialogue);
      assert.equal(repair.actions[0].stage,'ready');
      return response('还没发');
    }
    const basis=reviewPayload(call).factBasis;
    assert.deepEqual(basis.dialogue,options.turnFacts!.dialogue);
    assert.equal(basis.actions[0].stage,'ready');
    return response(JSON.stringify({verdict:'pass',issues:[],actionClaims:count===1?
      [{quote:'已经发了',claim:'delivered',slot:1}]:[]}));
  });
  assert.equal(count,3);
  assert.equal(approved.characterReview?.status,'revised');
  assert.equal(approved.replyText,'还没发');
  assert.equal(characterDeliveryBlockedReason(options,approved),undefined);
  assert.ok(characterDeliveryBlockedReason(options,{...approved,answerCoverage:[{request:1,parts:[1]}]}));
  const invalid=await reviewCharacterReply(options,draft,memory,async()=>response('{"verdict":"pass","issues":[]}'));
  assert.equal(invalid.characterReview?.status,'blocked');
});

for(const [i,user,reply] of [['tag','AI你理解反了','我看反了，免费那我可不困了'],
    ['identity','认真问，你是AI吗','嗯，我是AI角色阮阮'],['stop','先别说了','好']]){
  test('T09 preserves the contextual answer for '+i,async()=>{
    const {memory,options}=fixture('boundary-'+i);
    options.prompt=user;
    const result=await reviewCharacterReply(options,response(reply),memory,async call=>{
      assert.equal(reviewPayload(call).factBasis.currentMessage,user);
      return response('{"verdict":"pass","issues":[]}');
    });
    assert.equal(result.replyText,reply);
    assert.equal(characterDeliveryBlockedReason(options,result),undefined);
  });
}

test('fixed review protocol precedes dynamic evidence and original fact pointers remain available',async()=>{
  const {FACT_REVIEW_PROTOCOL}=await import('../src/fact-review.js');
  const {options,memory}=fixture('stable-review-prefix');
  const result=await reviewCharacterReply({...options,characterFacts:'固定背景'},response('让我想想'),memory,async call=>{
    assert(call.baseInstructions?.includes(FACT_REVIEW_PROTOCOL));
    assert(!call.prompt.includes(FACT_REVIEW_PROTOCOL));
    assert(call.prompt.indexOf('固定背景')<call.prompt.indexOf('currentMessage'));
    const data=reviewPayload(call);
    assert.equal(data.factBasis.background,'固定背景');
    assert.equal(data.factBasis.currentMessage,options.prompt);
    assert.equal(data.candidate,'让我想想');
    return response('{"verdict":"pass","issues":[]}');
  });
  assert.equal(result.characterReview?.status,'approved');
});

test('group reviewer and repair apply the same identity boundary to a loaded rhetorical question',async()=>{
  const {memory,options}=fixture('implicit-group-role');
  const room=crossPlan('group-role','').targetContext!;
  options.conversation!.roomId=room.roomId;
  options.prompt='刚换了个模型';
  options.turnFacts={timeMode:'enforce',now:'2026-12-18 11:15:00',timezone:'Asia/Shanghai',notes:[],recent:[],state:{},room};
  const quote='那换完我是不是就听话了？';
  let calls=0;
  const result=await reviewCharacterReply(options,response(quote),memory,async call=>{
    calls++;
    if(calls===2){
      assert.match(call.developerInstructions!,/性格变化/);
      return response('你就这么想让我听话啊\n<<<RUANRUAN_STATE>>>{}');
    }
    assert.match(call.baseInstructions!,/反问把模型更换/);
    return response(calls===1?JSON.stringify({verdict:'revise',issues:['后台预设'],
      roleConflicts:[{quote,kind:'backstage_narration'}]}):'{"verdict":"pass","issues":[]}');
  });
  assert.equal(calls,3);
  assert.equal(result.replyText,'你就这么想让我听话啊');
  assert(hasCharacterApproval(result));
});
