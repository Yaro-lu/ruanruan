import {test} from 'node:test';
import assert from 'node:assert/strict';
import {actionConflict,availableActions,dialogueEvidence} from '../src/dialogue-evidence.js';
import {characterContextPrompt,type CharacterTurnFacts} from '../src/turn-context.js';
import {canSkipFactReview} from '../src/simple-reply.js';
import type {CodexRunOptions,CodexRunResult} from '../src/codex/bridge.js';
import type {ConversationMessage} from '../src/conversation.js';
const scope={accountId:'host',self:'self',peer:'peer',actor:'friend',kind:'group' as const,conversationId:'room',
  requests:true as const,evidence:true,database:'/unused'};
const options:CodexRunOptions={cwd:'/tmp',prompt:'嗯',profile:'companion',mode:'plan',
  requestTurn:{scope,sources:[1],items:[{requestId:'hidden',revision:2,direct:true,seq:1,unit:1,inputIds:['in:1'],state:'read'}]},
  conversation:{accountId:'local',peerId:'peer',roomId:'room',person:{accountId:'host',audience:'room',actorId:'friend'}},
  roomContext:{kind:'group',roomId:'room',focus:{actorId:'friend',actorName:'朋友',participation:'direct'},participants:[],messages:[],hasEarlier:false}};
const sent:ConversationMessage={id:'out:1',at:1,seq:1,direction:'out',text:'你好',profile:'companion',
  payload:{desktop_receipt:{database:{serverId:'11'}}}};
const query:ConversationMessage={id:'in:1',at:2,seq:2,direction:'in',text:'哪里',profile:'companion',
  payload:{chatContext:{kind:'group',conversationId:'room',actorId:'friend'},replyTo:{actorId:'self',serverId:'11'}}};
const result:CodexRunResult={replyText:'好',toolCalls:0,commands:[],fileChanges:[]};
const facts:CharacterTurnFacts={timezone:'Asia/Shanghai',notes:[],recent:[],state:{},now:'2026-12-13 10:00:00',
  dialogue:dialogueEvidence(options,[sent,query],[{status:'generating'}],{threadId:'test',delivery:{status:'incomplete',confirmedTexts:['收到']}})};
test('T05 T06 thread renewal and compaction keep grounded reply state, not draft contents or IDs',()=>{
  assert.equal(facts.dialogue?.lastResponse,'direct');
  assert.equal(dialogueEvidence(options,[sent],[])?.lastResponse,'no_direct_evidence');
  assert.equal(dialogueEvidence(options,[],[])?.lastResponse,'unknown');
  assert.equal(dialogueEvidence(options,[sent,{...query,payload:{...(query.payload as object),mentions:['other']}}],[])?.lastResponse,'no_direct_evidence');
  for(const prior of [undefined,{threadId:'new',state:{},compactionTokens:1}]){
    const text=characterContextPrompt(facts,prior,'new',2);
    assert.match(text,/收到/);
    assert.match(text,/generating/);
    assert.doesNotMatch(text,/hidden|unused|in:1/);
  }
  assert.throws(()=>dialogueEvidence({...options,conversation:{...options.conversation!,roomId:'other'}},[sent],[]));
});
test('T08 brief exchange may skip review only without unresolved action evidence',()=>{
  assert.equal(canSkipFactReview(options,result,['嗯']),true);
  assert.equal(canSkipFactReview({...options,turnFacts:facts},result,['嗯']),false);
});
test('T09 selected library photos never prove live capture or delivery',()=>{
  const draft={...result,replyText:'[[ASSET:rr_image_1]]',mediaCandidates:[{asset_id:'rr_image_1',file:'a.jpg',kind:'image' as const,title:'旧图',description:'',tags:[]}]};
  const actions=availableActions(facts,draft);
  assert.equal(actions[0].stage,'selected');
  for(const claim of ['completed','delivered','live_capture'])assert.ok(actionConflict(actions,[{slot:1,claim,quote:'刚拍'}],'刚拍'));
  assert.throws(()=>actionConflict(actions,[{slot:99,claim:'live_capture',quote:'刚拍'}],'刚拍'));
});
test('T09 only confirmed prior delivery supports sent. queued, generating and completed are separate',()=>{
  for(const stage of ['queued','generating','ready','sent','failed','cancelled','unknown'] as const){
    const actions=availableActions({...facts,dialogue:{...facts.dialogue!,images:[{stage,slot:1}]}},result);
    const claim=(name:string)=>actionConflict(actions,[{slot:1,claim:name,quote:'原话'}],'原话');
    assert.equal(claim('delivered'),stage!=='sent');
    assert.equal(claim('completed'),stage!=='sent'&&stage!=='ready');
    assert.equal(claim('live_capture'),true);
  }
});
