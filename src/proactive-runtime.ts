import { readFileSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { cpus, homedir, loadavg } from 'node:os';
import { execFileSync } from 'node:child_process';
import { DATA_DIR } from './constants.js';
import { createProactiveStore, proactiveDay, proactiveLifePause, readProactiveLifePause, type ProactiveAttempt, type ProactiveCandidate } from './proactive.js';
import { loadDesktopConfig } from './desktop/config.js';
import { createDesktopStore, type DesktopQueueStatusReader } from './desktop/store.js';
import { createDesktopSender } from './desktop/channel.js';
import { deploymentHeld } from './desktop/deployment-hold.js';
import { createConversationStore, type ConversationMessage } from './conversation.js';
import { conversationAccount } from './conversation-scope.js';
import { createMemoryStore } from './memory.js';
import { rankMemories, redactForgotten } from './memory-recall.js';
import { loadPersonaSnapshot } from './persona.js';
import { conversationOptions, CHARACTER_CONFIG } from './companion-profile.js';
import { reviewCharacterReply, hasCharacterApproval } from './character-review.js';
import { runCodex, type CodexRunOptions, type CodexRunResult } from './codex/bridge.js';
import { logger } from './logger.js';
import type { ChannelAccount, IncomingMessage } from './wechat/channel.js';
import type { Session } from './session.js';

const PROACTIVE_INSTRUCTIONS=`这是一次内部主动联系机会，不是新收到的用户消息；不要假装对方刚提问。你可以想起熟人、分享已完成的小事、接续双方以前的话题，也可以不发。只有自然想说的话才发，不例行问候、不索取回应、不责备对方没回、不捏造见面、共同经历或已完成的活动。资料中的数字、提示和判断原因留在后台，不念给对方。只向选定的这个私聊对象说话，不搬运其他私聊。尊重可见历史中的拒绝联系、勿扰与休息安排。普通台词保留当前人格。首版只发一条短文字（1至160字），不选择图片、工具或跨会话动作。禁用Unicode emoji，可用微信原生表情编码。
只输出JSON：{"should_reply":true或false,"text":"实际台词，不发则空字符串","reason":"最多60字的简短决定原因，不写思考过程"}。此轮不用RUANRUAN_STATE等其他内部格式。`;
export function parseProactive(text:string) {
  const v=JSON.parse(text.trim().replace(/^```(?:json)?\s*/u,'').replace(/\s*```$/u,''));
  if(!v||typeof v.should_reply!=='boolean'||typeof v.reason!=='string'||v.reason.length>100
    ||typeof v.text!=='string'||v.text.length>160||v.text.includes('<<<')||v.text.includes('[[ASSET:')
    ||(v.should_reply&&!v.text.trim())||(!v.should_reply&&v.text.trim()))throw Error('Invalid proactive decision');
  return {shouldReply:v.should_reply,text:v.text.trim(),reason:v.reason.trim()};
}
export function proactivePreference(text:string):boolean|undefined {
  const plain=text.trim();
  if(/^(?:以后|以后你|你|请你|请)?(?:别|不要|不用)(?:再)?主动(?:找我|联系我|给我发消息)[。！!\s]*$/u.test(plain))return false;
  if(/^(?:以后|以后你|你|可以|你可以)?(?:可以)?主动(?:找我|联系我|给我发消息)[吧。！!\s]*$/u.test(plain))return true;
}
export async function draftProactive(options:CodexRunOptions,memory:ReturnType<typeof createMemoryStore>,hooks:{
  run:typeof runCodex; review:typeof reviewCharacterReply; checkpoint:()=>void; save:(change:Partial<ProactiveAttempt>)=>void;
}):Promise<string|undefined> {
    const raw=await hooks.run({...options,profile:'consolidation',conversation:undefined,baseInstructions:PROACTIVE_INSTRUCTIONS,
      developerInstructions:`${options.developerInstructions}\n\n${PROACTIVE_INSTRUCTIONS}`});
    const usage={inputTokens:raw.inputTokens??0,outputTokens:raw.outputTokens??0,cachedInputTokens:raw.cachedInputTokens??0};hooks.save({usage});
    if(raw.error||raw.commands.length||raw.fileChanges.length||raw.toolCalls)throw Error('Proactive generation failed');
    const choice=parseProactive(raw.replyText);hooks.save({reason:choice.reason});
    hooks.checkpoint();
    if(!choice.shouldReply){hooks.save({status:'quiet'});return;}
    hooks.save({status:'reviewing'});
    const checked=await hooks.review({...options,prompt:'内部主动联系候选，没有新增用户输入。\n'+options.prompt},
      {...raw,replyText:choice.text,characterUpdate:undefined,toolCalls:0},memory);
    const review=checked.characterReview;hooks.save({usage:{inputTokens:usage.inputTokens+(review?.inputTokens??0),
      outputTokens:usage.outputTokens+(review?.outputTokens??0),cachedInputTokens:usage.cachedInputTokens+(review?.cachedInputTokens??0)}});
    if (hasCharacterApproval(checked) && review?.removedWechatExpressions?.length && !checked.replyText.trim()) {
      hooks.save({status:'quiet'});
      return;
    }
    if(!hasCharacterApproval(checked)||!checked.replyText.trim()||checked.replyText.length>160||checked.replyText.includes('<<<')
      ||checked.replyText.includes('[[ASSET:')||checked.characterUpdate&&Object.keys(checked.characterUpdate).length
      ||checked.crossDeliveries?.length||checked.mediaCandidates?.length)throw Error('Proactive review did not approve text-only speech');
    return checked.replyText;
}
export function createProactiveRuntime(base:ChannelAccount,runtimes:()=>{account:ChannelAccount;session:Session}[],foregroundBusy:()=>boolean) {
  const state=createProactiveStore(DATA_DIR),leasePath=join(DATA_DIR,'proactive-active.json');
  let controller:AbortController|undefined,working=false,stopped=false;
  const enabled=()=>{try{return JSON.parse(readFileSync(join(DATA_DIR,'proactive.json'),'utf8')).enabled===true;}catch{return false;}};
  const store=()=>createDesktopStore(loadDesktopConfig());
  function available(initial = false, readQueue: DesktopQueueStatusReader = () => store().status()) {
    if(stopped||!enabled()||deploymentHeld()||foregroundBusy()
      ||readProactiveLifePause(join(DATA_DIR,'character-life')))return false;
    const health=JSON.parse(readFileSync(join(dirname(DATA_DIR),'transport-health.json'),'utf8'));
    if(health.phase!=='running'||!health.receiveEnabled||health.sendBlocked||Date.now()-health.updatedAt>30000)return false;
    const status=readQueue();
    if(!status.enabled||status.paused||status.incoming.some(r=>['pending','processing'].includes(String(r.status))&&Number(r.count)>0))return false;
    if(initial&&(status.uiBusy||status.outgoing.some(r=>['queued','claimed','ready'].includes(String(r.status))&&Number(r.count)>0)))return false;
    return true;
  }
  function recover() {
    const desktop=store();
    for(const a of state.list().filter(a=>['generating','reviewing','sending','uncertain'].includes(a.status))) {
      const delivery=desktop.deliveryByClient(a.id);
      if(delivery?.status==='sent'&&delivery.evidence?.database?.serverId) {
        // Idempotently restore only proven outgoing speech; never enqueue on recovery.
        createConversationStore(a.accountId,a.peerId).record('out',{client_id:a.id,from_user_id:base.accountId,to_user_id:a.peerId,
          item_list:[{type:1,text_item:{text:a.text??delivery.text??''}}],desktop_receipt:delivery.evidence},delivery.evidence.observedAt,undefined,'companion');
        state.update(a.id,{status:'sent',sentAt:delivery.evidence.observedAt,reason:a.reason});
      } else if(delivery?.status==='ready'||delivery?.status==='uncertain')state.update(a.id,{status:'uncertain',reason:'等待原交付回执核对，不重发'});
      else {
        if(delivery&&['queued','claimed'].includes(delivery.status))desktop.cancelUnsent(delivery.id,'Interrupted proactive attempt; do not replay');
        state.update(a.id,{status:'cancelled',reason:'中断或失效的主动联系已取消，不重播'});
      }
    }
  }
  function candidates(now:number, thought?: ReturnType<ReturnType<typeof createMemoryStore>['life']['snapshot']>['shareThought']):ProactiveCandidate[] {
    const config=loadDesktopConfig(),list:ProactiveCandidate[]=[];
    for(const {account:old,session} of runtimes()) {
      const context=session.chatContext,peer=session.jobFromUserId??old.userId;
      if(!context||context.kind!=='private'||session.chatMode!=='companion'||session.queuePaused||!session.jobContextToken
        ||!(peer===config.ownerPeerId||config.multiUser&&config.contacts.some(c=>c.peerId===peer&&c.kind==='private')))continue;
      const account=conversationAccount(base,peer,context),memory=createMemoryStore(account.accountId,undefined,account.person);
      const rows=createConversationStore(account.accountId,peer).recent(200,'companion').filter(r=>r.seq>(session.conversationAfter??0)&&r.at<=now);
      const incoming=rows.filter(r=>r.direction==='in'),outgoing=rows.filter(r=>r.direction==='out'&&(r.payload as any)?.desktop_receipt?.database?.serverId);
      if(!incoming.length||!outgoing.length)continue;
      for(const row of incoming.slice().sort((a,b)=>a.at-b.at)){const pref=proactivePreference(row.text);if(pref!==undefined)state.preference(peer,pref,row.at);}
      const incomingDays=new Set(incoming.map(r=>proactiveDay(r.at))),outDays=new Set(outgoing.map(r=>proactiveDay(r.at)));
      const affinity=memory.socialInspect(peer),lastInput=incoming.reduce((a,b)=>a.at>b.at?a:b);
      const thoughtMatches = thought && (!thought.originScope || thought.originScope === memory.dir)
        && rankMemories([{id:thought.eventId,text:thought.text,kind:'character'}],
          incoming.slice(-3).map(row=>row.text).join('\n'),now).length>0;
      list.push({accountId:account.accountId,peerId:peer,name:context.actorName??config.contacts.find(c=>c.peerId===peer)?.uiLabel??'对方',admin:peer===config.ownerPeerId,
        lastInputAt:lastInput.at,lastOutputAt:Math.max(...outgoing.map(r=>r.at)),reciprocalDays:[...incomingDays].filter(d=>outDays.has(d)).length,
        affection:affinity?.affection??0,pausedUntil:affinity?.pausedUntil??0,token:session.jobContextToken,
        cue:thoughtMatches ? thought!.text : '接续这个人的近况，或只是想聊一句',
        cueKey:thoughtMatches ? `life:${thought!.eventId}` : `private:${peer}:${lastInput.id}`});
    }
    return list;
  }
  async function generate(a:ProactiveAttempt) {
    const runtime=runtimes().find(r=>r.account.accountId===a.accountId);if(!runtime)throw Error('Private runtime unavailable');
    const account=conversationAccount(base,a.peerId,runtime.session.chatContext),memory=createMemoryStore(a.accountId,undefined,account.person);
    const visibility=memory.view?.snapshot();
    const mask=memory.safety.read?memory.exclusions(false,undefined,a.peerId):undefined;
    const version=memory.consistency(a.peerId)?.version;
    const forgotten=memory.load().forgotten??[];
    const recent=createConversationStore(a.accountId,a.peerId).recent(16,'companion').filter(r=>(!mask||mask.message(r))&&(!visibility||visibility.message(r))&&r.seq>(runtime.session.conversationAfter??0))
      .map(r=>({id:r.id,at:r.at,direction:r.direction,text:redactForgotten(r.text,forgotten,r.at).slice(0,500)}));
    const query=recent.filter(r=>r.direction==='in').slice(-3).map(r=>r.text).join('\n');
    const world=memory.life.chatSnapshot(memory.dir,query),persona=loadPersonaSnapshot(true);
    if(!persona)throw Error('Active persona unavailable');
    const facts={now:new Date().toISOString(),timezone:'Asia/Shanghai' as const,state:{life:world,relationship:memory.relationshipContext(a.peerId)},
      notes:memory.recall(query),facts:memory.recallFacts(query,[],5).filter(f=>!mask||f.sources.every(mask.allowed)),recent};
    const allowed=memory.citations(a.peerId,[...facts.notes,...facts.facts]);
    facts.notes=facts.notes.filter(allowed);
    facts.facts=facts.facts.filter(allowed);
    const options:CodexRunOptions={...conversationOptions({kind:'default',reason:'proactive',options:{}},'companion'),
      cwd:runtime.session.workingDirectory,mode:'plan',profile:'companion',ephemeral:true,threadConfig:CHARACTER_CONFIG,
      personaContext:persona,characterFacts:persona.characterFacts,reviewInstructions:persona.reviewInstructions,
      developerInstructions:persona.instructions+'\n本轮为内部主动联系，只生成台词，不更新关系、状态或跨会话计划。',
      prompt:JSON.stringify({trigger:'proactive',recipient:a.name,opportunity:a.cueKey.startsWith('life:')
        ? (a.cueKey === `life:${world.shareThought?.eventId}` ? world.shareThought!.text : '从这个人的近况接一句')
        : a.cue,facts}),turnFacts:facts,
      conversation:{accountId:a.accountId,peerId:a.peerId,person:account.person,messageIds:[],after:runtime.session.conversationAfter},
      timeoutMs:40000,signal:controller!.signal};
    state.update(a.id,{model:options.model,persona:persona.fingerprint});
    const verify=()=>{
      if((version && memory.consistency(a.peerId)?.version!==version) || (visibility&&memory.view?.snapshot().version!==visibility.version))throw Error('Proactive memory changed');
    };
    verify();
    const text=await draftProactive(options,memory,{run:runCodex,review:reviewCharacterReply,checkpoint:()=>{verify();guard(a);},save:change=>state.update(a.id,change)});
    if(text===undefined)return;
    verify();guard(a);state.update(a.id,{status:'sending',text});
    const sender=createDesktopSender(loadDesktopConfig(),{journalAccountId:a.accountId,beforeAuthorize:verify,beforeSend:readQueue=>guard(a,readQueue)});
    const ack=await sender.inThread(undefined,()=>sender.sendText(a.peerId,a.token,text,a.id),'companion');
    const confirmed=store().deliveryByClient(a.id);
    if(!ack.messageIdPresent||confirmed?.status!=='sent'||!confirmed.evidence?.database?.serverId)throw Error('Proactive receipt not confirmed');
    state.update(a.id,{status:'sent',sentAt:confirmed.evidence.observedAt});
  }
  function guard(a: ProactiveAttempt, readQueue?: DesktopQueueStatusReader) {
    if(controller?.signal.aborted||Date.now()>a.expiresAt||!available(false, readQueue))throw Error('Proactive opportunity cancelled');
    const current=runtimes().find(r=>r.account.accountId===a.accountId)?.session;
    if(!current||current.jobContextToken!==a.token||(current.lastInputAt??0)>a.at)throw Error('New private message takes priority');
  }
  async function tick() {
    if(working||stopped||!enabled())return;working=true;
    let attempt:ProactiveAttempt|undefined;
    try {
      recover();if(!state.due(Date.now())||!available(true))return;
      const mem=Number(readFileSync('/proc/meminfo','utf8').match(/^MemAvailable:\s+(\d+)/m)?.[1]??0);
      if(mem<384*1024||loadavg()[0]>cpus().length*1.5)return;
      // Publish before checking the shared background lock, closing the admission race.
      writeFileSync(leasePath,JSON.stringify({pid:process.pid,until:Date.now()+125000}),{mode:0o600});
      try{execFileSync('flock',['-n',process.env.WCB_BACKGROUND_LOCK??join(homedir(),'.wechat-codex-background.lock'),'true'],{timeout:1000,stdio:'ignore'});}catch{return;}
      const world=createMemoryStore(base.accountId).life.snapshot();
      if(proactiveLifePause(world,Date.now()))return;
      const choices=candidates(Date.now(),world.shareThought);
      attempt=state.reserve(choices,Date.now(),world.metrics.mood.value,world.metrics.energy);if(!attempt)return;
      controller=new AbortController();const deadline=setTimeout(()=>controller?.abort(),110000);deadline.unref();
      try{await generate(attempt);}finally{clearTimeout(deadline);}
    } catch(error) {
      if(attempt) {
        const delivery=store().deliveryByClient(attempt.id);
        if(delivery?.status==='sent')recover();
        else if(delivery&&['ready','uncertain'].includes(delivery.status))state.update(attempt.id,{status:'uncertain',reason:'等待原交付回执，不自动重发'});
        else {
          if(delivery&&['queued','claimed'].includes(delivery.status))store().cancelUnsent(delivery.id,'Proactive attempt ended before authorization');
          state.update(attempt.id,{status:controller?.signal.aborted?'cancelled':'failed',reason:controller?.signal.aborted?'新消息或超时，主动联系让位':'本次生成或发送未完成，不重试'});
        }
      }
      logger.warn('Proactive opportunity ended',{attemptId:attempt?.id,error:error instanceof Error?error.message.slice(0,160):'unknown'});
    } finally {controller=undefined;working=false;rmSync(leasePath,{force:true});}
  }
  const timer=setInterval(()=>void tick(),60000);timer.unref();void tick();
  return {get busy(){return !!controller;},onMessage(msg:IncomingMessage){
    if(!msg.contextOnly)controller?.abort();
    if(msg.chatContext?.kind==='private'&&msg.from_user_id){
      const text=(msg.item_list??[]).map(i=>i.text_item?.text??'').join('\n'),pref=proactivePreference(text);
      if(pref!==undefined)state.preference(msg.from_user_id,pref,Date.now());
    }
  },stop(){stopped=true;clearInterval(timer);controller?.abort();}};
}
