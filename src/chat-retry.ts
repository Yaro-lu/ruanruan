import {pinDialogueRoute,selectDialogueAdapter} from './dialogue-router.js';
import {runDialogueDraft} from './dialogue-draft.js';
import {generateStructured,structuredEnabled,structuredInstructions} from './structured-turn.js';
import {currentMemory,type MemoryBinding} from './memory-delivery.js';
import {visibleRoom} from './memory-safety.js';
import {linkedContext} from './topic.js';
import {beginRequests,markTurn} from './desktop/request-ledger.js';
import { runWithMemory, type createMemoryStore } from './memory.js';
import { runCodex, type CodexRunOptions, type CodexRunResult } from './codex/bridge.js';
import { withChatLlm } from './llm.js';
import { createConversationStore } from './conversation.js';
import type { Session } from './session.js';
import { reviewCharacterReply } from './character-review.js';
import { createHash } from 'node:crypto';
import { isRepeatedFarewell } from './utils/chat-reply.js';
import { CHARACTER_CONFIG } from './companion-profile.js';
import { withFishingRoom } from './fishing.js';
import {retainDeliveryContext,retainReviewedContext,retainSupersededContext} from './thread-continuity.js';
import { runReplyDecision, activeConversationDecision, type ReplyDecisionRunner } from './reply-decision.js';
import { CHARACTER_TURN_TIMEOUT_MS } from './constants.js';

export function isModelCapacityError(error?: string): boolean {
  return !!error && /selected model is at capacity|model (?:is )?(?:at|over) capacity|模型.{0,12}(?:容量已满|容量不足|繁忙)/i.test(error);
}

// Owner-requested recovery for ordinary chat only. One new thread, same model,
// no automatic replay of work, quota errors, cancellation or arbitrary failures.
export async function runConversationTurn(options: CodexRunOptions, session: Session,
  memory: ReturnType<typeof createMemoryStore>, persist: () => void, runner = runCodex,
  decide: ReplyDecisionRunner = runReplyDecision): Promise<CodexRunResult> {
  if (options.profile !== 'companion') return runConversationTurnWithinBudget(options, session, memory, persist, runner, decide);
  const deadline = new AbortController(), started = Date.now();
  const signal = options.signal ? AbortSignal.any([options.signal, deadline.signal]) : deadline.signal;
  let timedOut = false;
  const timer = setTimeout(() => {
    if (signal.aborted) return;
    timedOut = true;
    deadline.abort(new Error('Character turn deadline exceeded'));
    options.onEvent?.({type: 'chat.deadline', timeoutMs: CHARACTER_TURN_TIMEOUT_MS});
  }, CHARACTER_TURN_TIMEOUT_MS);
  timer.unref();
  let result: CodexRunResult;
  try {
    result = await runConversationTurnWithinBudget({...options, signal}, session, memory, persist, runner, decide);
  } catch (error) {
    if (!timedOut) throw error;
    result = {replyText: '', commands: [], fileChanges: [], threadId: session.threadId};
  } finally {
    clearTimeout(timer);
  }
  if (!timedOut) return result;
  // Cancellation is awaited, never raced against an operation still changing
  // session state. A subsequent message rebuilds context from delivered history.
  session.rotateBeforeNext = true;
  persist();
  return {...result, replyText: '', replyDisposition: undefined, superseded: undefined,
    retainedDraft: undefined, characterUpdate: undefined, characterReview: undefined,
    mediaCandidates: [], imageRequests: [], crossDeliveries: [], taskProgress: undefined,
    error: `人物回复处理超过 ${CHARACTER_TURN_TIMEOUT_MS / 1000} 秒，消息已保留，未发送或自动重试。`,
    timing: {...result.timing, elapsedMs: Date.now() - started}};
}

async function runConversationTurnWithinBudget(options: CodexRunOptions, session: Session,
  memory: ReturnType<typeof createMemoryStore>, persist: () => void, runner: typeof runCodex,
  decide: ReplyDecisionRunner): Promise<CodexRunResult> {
  if (options.profile === 'companion') {
    options = withFishingRoom(options);
    options = pinDialogueRoute(withChatLlm({ ...options, threadConfig: { ...CHARACTER_CONFIG, ...options.threadConfig, personality: 'none' } }));
    const c = options.conversation;
    const social = c && options.personaContext ? memory.socialSnapshot(c.peerId).relationship : undefined;
    if (social && social.pausedUntil > Date.now() && !options.signal?.aborted) {
      options.onEvent?.({ type: 'chat.closed', reason: 'social-cooldown' });
      return { replyText:'', replyDisposition:'no_reply', threadId:session.threadId, commands:[],fileChanges:[],
        characterReview:{status:'approved', checks:0,elapsedMs:0,issues:[],model:'local-social-rule',inputTokens:0,outputTokens:0,
          approvedReplyHash:createHash('sha256').update('').digest('hex')},timing:{elapsedMs:0} };
    }
    const mask=memory.safety?.read&&c?memory.exclusions(false,undefined,c.peerId):undefined;
    if(mask?.restricted)options={...options,referencedContext:undefined,turnContext:undefined,
      roomContext:options.roomContext?visibleRoom(options.roomContext,mask.message):undefined};
    const rows = c ? createConversationStore(c.accountId, c.peerId).recent(24)
      .filter(row => row.seq > (c.after ?? 0)&&(!mask||mask.message(row))) : [];
    if (options.personaContext && !options.signal?.aborted && isRepeatedFarewell(rows, c?.messageIds ?? [])) {
      options.onEvent?.({ type: 'chat.closed', reason: 'repeated-farewell' });
      return { replyText: '', replyDisposition: 'no_reply', threadId: session.threadId, commands: [], fileChanges: [],
        characterReview: { status: 'approved', checks: 0, elapsedMs: 0, issues: [], model: 'local-farewell-rule',
          inputTokens: 0, outputTokens: 0, approvedReplyHash: createHash('sha256').update('').digest('hex') },
        timing: { elapsedMs: 0 } };
    }
    if (options.personaContext && options.replyDecisionTarget) {
      let decision=activeConversationDecision(options,rows);
      if(!decision) {
        options.onEvent?.({type: 'chat.reply_decision', phase: 'started', model: options.replyDecisionTarget.model});
        decision=await decide(options,rows);
      }
      options.onEvent?.({type:'chat.reply_decision',phase:decision.bypassed?'bypassed':decision.status,...decision});
      if (decision.status !== 'decided' || options.signal?.aborted) return {
        replyText: '', commands: [], fileChanges: [], threadId: session.threadId,
        generationSkipped: true, replyDecision: decision,
        error: options.signal?.aborted ? '接话判断已取消' : decision.error ?? '接话判断未完成',
        timing: {elapsedMs: decision.elapsedMs},
      };
      if (!decision.shouldReply) return {
        replyText: '', replyDisposition: 'no_reply', commands: [], fileChanges: [], threadId: session.threadId,
        generationSkipped: true, replyDecision: decision,
        characterReview: {status: 'approved', checks: 0, elapsedMs: 0, issues: [],
          model: 'local-reply-decision', inputTokens: 0, outputTokens: 0,
          approvedReplyHash: createHash('sha256').update('').digest('hex')},
        timing: {elapsedMs: decision.elapsedMs},
      };
      // The gate does not enter the conversation thread or modify its state.
      // Only an affirmative decision can reach memory retrieval and generation.
      if(decision.link&&options.requestTurn?.scope.topic){
        const linked=linkedContext(options,rows,decision.at,decision.link);
        options={...options,referencedContext:[options.referencedContext,linked].filter(Boolean).join('\n')};
      }
      if(options.requestTurn&&decision.shouldReply&&options.requestTurn.scope.kind==='group'&&c?.messageIds) {
        options={...options,requestTurn:beginRequests(options.requestTurn.scope,c.messageIds,true)};
      }
      const result = await runReviewedTurn(options, session, memory, persist, runner);
      return {...result, replyDecision: decision,
        timing: {...result.timing, elapsedMs: (result.timing?.elapsedMs ?? 0) + decision.elapsedMs}};
    }
  }
  return runReviewedTurn(options, session, memory, persist, runner);
}

async function runReviewedTurn(options: CodexRunOptions, session: Session,
  memory: ReturnType<typeof createMemoryStore>, persist: () => void, runner: typeof runCodex): Promise<CodexRunResult> {
  if (options.profile === 'companion' && !options.signal?.aborted)
    options.onEvent?.({type: 'chat.generation', phase: 'started'});
  if(options.requestTurn&&options.requestAttempt)markTurn(options.requestTurn,options.requestAttempt,'read');
  let sourceFence:string|undefined;
  const fence=()=>memory.exclusions(false,undefined,options.conversation?.peerId).fence;
  let actorContext: string | undefined;
  let actorFacts: CodexRunOptions['turnFacts'];
  let binding:MemoryBinding|undefined,complete:MemoryBinding|undefined;
  const structured = structuredEnabled(options);
  const adapter = structured ? selectDialogueAdapter(options) : undefined;
  const generation = structured ? {...options, fullConversationInput:!!adapter, developerInstructions:structuredInstructions(options.developerInstructions??'')} : options;
  const result = await generateConversationTurn(generation, session, memory, persist, async call => {
    if (call.profile === 'companion') { actorContext = call.prompt; actorFacts = call.turnFacts;
      if(memory.safety?.read&&!memory.view)sourceFence=fence();
      if(memory.view || memory.safety?.read) {
        binding=memory.deliveryEvidence(actorFacts,false,options.conversation?.peerId);
        complete=memory.deliveryEvidence(actorFacts,true,options.conversation?.peerId);
      }
    }
    if (structured) {
      const c=call.conversation!;
      return generateStructured(call,adapter ? req=>runDialogueDraft(req,adapter,runner) : runner,ids=>createConversationStore(c.accountId,c.peerId).byIds(ids)
        .filter(row=>row.direction==='in'&&row.profile==='companion').map(row=>row.text),runner);
    }
    return runner(call);
  });
  if(result.toolCalls||result.memoryForgotten)binding=complete;
  // A successful tool write invalidates its own earlier snapshot. Review the
  // fresh scope, then also recheck for changes made while review was running.
  if(memory.safety?.read && (result.memoryChanged||result.memoryForgotten)){
    if(sourceFence!==undefined)sourceFence=fence();
    binding=memory.deliveryEvidence(undefined,true,options.conversation?.peerId);
  }
  const invalid=()=>!!binding&&!currentMemory(binding)||sourceFence!==undefined&&sourceFence!==fence();
  const discard=():CodexRunResult=>{
    session.rotateBeforeNext=true;
    persist();
    return {superseded:true,commands:[],fileChanges:[],replyText:'',requestTurn:options.requestTurn};
  };
  if(invalid())return discard();
  if (options.profile === 'companion' && !result.error && !options.signal?.aborted
    && result.characterUpdate?.social?.mode !== 'quiet'
    && options.isSuperseded?.(result.acceptedInputIds ?? [])) {
    options.onEvent?.({type:'chat.superseded',phase:'before-review'});
    if(!retainSupersededContext(session,result))session.rotateBeforeNext = true;
    persist();
    return { ...result, superseded: true, error: undefined, replyText: '', characterUpdate: undefined,
      mediaCandidates: [],crossDeliveries:[], retainedDraft: {replyText:result.replyText,characterUpdate:result.characterUpdate,mediaCandidates:result.mediaCandidates} };
  }
  // Review the same retrieved facts, media and time snapshot used by generation.
  // Do not keep pre-forgetting context after a memory deletion in this turn.
  const checked = await reviewCharacterReply({ ...options,
    turnFacts: result.memoryForgotten ? undefined : actorFacts,
    turnContext: result.memoryForgotten ? undefined : actorContext }, result, memory, runner);
  if(options.requestTurn) {
    checked.requestTurn=binding?{...options.requestTurn,memory:binding}:options.requestTurn;
    if(checked.replyText!==result.replyText||checked.error||checked.superseded)delete checked.answerCoverage;
  }
  if(invalid())return discard();
  if(binding)checked.memoryBinding=binding;
  if(checked.superseded) {
    if(!retainSupersededContext(session,checked))session.rotateBeforeNext=true;
    persist();return checked;
  }
  if(checked.characterReview?.status==='approved'&&checked.characterReview.stateReconciled
    &&!checked.error&&(checked.replyText===result.replyText||checked.characterReview.removedWechatExpressions?.length)
    &&retainReviewedContext(session,checked)) {
    persist();
  } else if (checked.characterReview && (checked.characterReview.status !== 'approved' || checked.characterReview.stateReconciled)) {
    // Native history contains unapproved speech or bookkeeping. Resume from
    // delivered messages and committed state rather than reusing that draft.
    session.threadId = undefined; session.developerInstructionsHash = undefined;
    session.rotateBeforeNext = false; persist();
  }
  if (checked.characterReview?.removedWechatExpressions?.length && !checked.replyText) {
    retainDeliveryContext(session, []);
    persist();
  }
  if (!checked.error && checked.characterUpdate?.social?.mode === 'quiet') {
    // The reviewer approved the actual quiet choice, not an empty/error answer.
    if (checked.replyText.trim()) return { ...checked, error:'Quiet choice must not contain visible text' };
    return { ...checked, replyDisposition:'no_reply', mediaCandidates:[],crossDeliveries:[] };
  }
  return checked;
}

async function generateConversationTurn(options: CodexRunOptions, session: Session,
  memory: ReturnType<typeof createMemoryStore>, persist: () => void, runner: typeof runCodex): Promise<CodexRunResult> {
  const first = await runWithMemory(options, session, memory, persist, runner);
  if (options.profile !== 'companion' || options.signal?.aborted || !isModelCapacityError(first.error)
    || options.isSuperseded?.(first.acceptedInputIds ?? [])
    || first.commands.length || first.fileChanges.length) return first;
  session.rotateBeforeNext = true;
  persist();
  options.onEvent?.({ type: 'chat.capacity_retry', model: options.model });
  const accepted = first.acceptedInputIds ?? [];
  const c = options.conversation;
  const additions = c ? createConversationStore(c.accountId, c.peerId).byIds(accepted)
    .filter(row => row.direction === 'in' && !c.messageIds?.includes(row.id)).map(row => row.text) : [];
  const retry = await runWithMemory({ ...options,
    prompt: [options.prompt, ...(additions.length ? ['用户随后补充：', ...additions] : [])].join('\n'),
    conversation: c ? { ...c, messageIds: [...new Set([...(c.messageIds ?? []), ...accepted])] } : undefined,
  }, session, memory, persist, runner);
  const spent = first.timing?.elapsedMs ?? 0;
  return { ...retry, capacityRetries: 1, memoryForgotten: first.memoryForgotten || retry.memoryForgotten,
    acceptedInputIds: [...new Set([...accepted, ...(retry.acceptedInputIds ?? [])])],
    ...(retry.timing ? { timing: { ...retry.timing, elapsedMs: spent + retry.timing.elapsedMs,
      firstTokenMs: retry.timing.firstTokenMs === undefined ? undefined : spent + retry.timing.firstTokenMs,
      answerMs: retry.timing.answerMs === undefined ? undefined : spent + retry.timing.answerMs } } : {}) };
}
