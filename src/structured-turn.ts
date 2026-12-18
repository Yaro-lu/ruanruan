import {CHARACTER_CONFIG} from './companion-profile.js';
import {tokenUsage} from './usage.js';
// Normally a single model call. Only the final answer has a schema; native tools run as usual.
// Never let an unvalidated model response become WeChat text.
import {CHARACTER_CONTEXT_PROTOCOL} from './prompt.js';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {DATA_DIR} from './constants.js';
import {CHARACTER_STATE_MARKER, CHARACTER_TURN_INSTRUCTIONS, type CharacterUpdate} from './character-turn.js';
import {validSocialDecision} from './character-metrics.js';
import {CHAT_BREAK} from './persona.js';
import {verifiedAnswers} from './desktop/request-ledger.js';
import type {CodexRunOptions, CodexRunResult} from './codex/bridge.js';

const str={type:'string'} as const, num={type:'integer'} as const;
function one<const T extends string[]>(...values:T){return {type:'string' as const,enum:values};}
function list<T>(items:T){return {type:'array' as const,items};}
function obj<T extends Record<string,unknown>>(properties:T){
  return {type:'object' as const,properties,required:Object.keys(properties),additionalProperties:false};
}
const citation={topic:str,meaning:str,userQuote:str,part:num};
const limits={activity:120,plan:1440,attention:4320,feeling:240,openThread:10080};
export const turnSchema=obj({
  mode:one('reply','quiet','pause'),messages:list(str),
  intent:one('chat','joke','vent','help','conflict','closing'),
  effect:one('none','bonding','important','disrespect','harassment','repair'),
  userQuote:str,pauseMinutes:num,
  answers:list(obj({request:num,parts:list(num),disposition:one('answer','decline')})),
  state:list(obj({key:one('activity','plan','attention','feeling','openThread'),replyQuote:str,validForMinutes:num})),
  boundaries:list(obj({...citation,scope:one('topic','interaction'),sharing:one('open','limited','declined')})),
  relationships:list(obj({...citation,axis:one('familiarity','trust','comfort','openness'),
    effect:one('learned','supported','strained','repaired')})),
  incident:list(obj({topic:str,incidentId:str,repair:one('none','attempt','completed'),replyQuote:str,
    refusalMessageId:str,refusalQuote:str})),
  media:list(obj({kind:one('asset','generate','cancel'),id:str})),
});

export const turnFormatInstructions=`【本轮最终输出格式】
最终只交一个符合本轮 JSON Schema 的对象。所有必填字段都给出，无变化的数组填 []。台词只放 messages，每个元素一个气泡，最多四条。编号、标记和后台记录都留在台词之外。

- **发言**：reply 正常回复，仅发送已有素材 asset 时可不配字。quiet 旁听，所有数组为空、effect 为 none。pause 先说完再暂停 1 至 120 分钟，其余模式 pauseMinutes 填 0。intent 按实际语境选。userQuote 摘本轮来信的连续原话。
- **答复对应**：answers 只标本轮已分配编号且实际回答或明确拒绝的问题，逐个填写 request、parts 和 disposition（answer 或 decline）。一条回复答了两个问题就各记一次。part 和 parts 从第 1 个文字气泡数起。
- **即时变化**：state 最多两项，同一项不重复。replyQuote 逐字取自本轮一个气泡里阮阮自己明确表达的内容。普通接话不记。validForMinutes 的上限分别为 activity 120、plan 1440、attention 4320、feeling 240、openThread 10080。结束或取消填 0。plan 只接自己真打算做的具体小事，保留时段，期限覆盖打算的时间，后来改主意就更新。口头玩笑、网友邀约不入计划。
- **关系与界限**：relationships 最多两项，有具体相处证据才填。boundaries 最多一项，只有新立持续界限才用 limited 或 declined，明确撤回旧界限才用 open。临时选择和重复拒绝不新增。两者都要能对上本轮用户原话与自己的回复气泡，topic 不超过 60 字，meaning 不超过 250 字。
- **事情的分量**：普通交流、玩笑、意见不同和一般拒绝用 none。具体积极相处或重要支持按分量用 bonding 或 important。实际轻视或越界用 disrespect。同一件事明确拒绝后仍被强逼才用 harassment，写明后续行为并提供本会话已送达的拒绝消息编号及原话。
- **矛盾与修复**：incident 最多一项，只记矛盾、修复或拒绝证据，topic 写具体事情。接续旧事用给出的 incidentId。effect 为 repair 时通常记 attempt；本人当轮明确说开、确实放下才记 completed 并引自己的修复原话，关系中的 repaired 也要对应这件事。无关字符串留空，未修复时 repair 用 none。
- **媒体**：media 最多一项。asset 填本轮选中的 asset_id，generate 填本轮 generation_proposed 的 requestId，cancel 只填待取消的图片任务 id。

最终格式示意

{"mode":"reply","messages":["台词"],"intent":"chat","effect":"none","userQuote":"本轮用户原句","pauseMinutes":0,"answers":[],"state":[],"boundaries":[],"relationships":[],"incident":[],"media":[]}`;

// Translate only legacy formatting references in the generation copy. The
// personality files and the independent review / repair prompts remain intact.
export function structuredInstructions(original:string){
  const persona=original.replace(CHARACTER_TURN_INSTRUCTIONS,'').replace(CHARACTER_CONTEXT_PROTOCOL,'')
    .replaceAll('正文结束后完整附上入口协议的状态块。群聊和只回一个字也一样，无变化就用空对象。','只在 JSON 对应字段中记录变化。')
    .replaceAll('正文后的JSON按内部接续协议输出，入口隐藏。','')
    .replaceAll('正文使用本轮实际返回asset_id的 `[[ASSET:编号]]`','通过 media 选择本轮实际返回的 asset_id')
    .replaceAll('正文末尾独立一行附本轮工具返回的 `[[ASSET:编号]]`','media 中选择本轮工具返回的 asset_id')
    .replaceAll('imageRequestId=requestId','media 中 kind=generate 且 id=requestId')
    .replaceAll('单独一行 `'+CHAT_BREAK+'`','messages 数组中的不同元素')
    .replaceAll('单独一行 '+CHAT_BREAK,'messages 数组中的不同元素')
    .replaceAll(CHAT_BREAK,'（另一个气泡）');
  return persona.trim()+'\n\n'+turnFormatInstructions;
}

type Value<S> = S extends {enum:(infer E)[]} ? E : S extends {type:'string'} ? string :
  S extends {type:'integer'} ? number : S extends {items:infer I} ? Value<I>[] :
  S extends {properties:infer P} ? {[K in keyof P]:Value<P[K]>} : never;
interface Shape {type:string;enum?:string[];items?:Shape;properties?:Record<string,Shape>}
function matches(s:Shape,v:unknown):boolean {
  if(s.type==='string')return typeof v==='string'&&(!s.enum||s.enum.includes(v));
  if(s.type==='integer')return Number.isSafeInteger(v);
  if(s.items)return Array.isArray(v)&&v.every(x=>matches(s.items!,x));
  if(!s.properties||!v||typeof v!=='object'||Array.isArray(v))return false;
  return Object.keys(v).length===Object.keys(s.properties).length&&Object.entries(s.properties)
    .every(([k,t])=>Object.hasOwn(v,k)&&matches(t,(v as Record<string,unknown>)[k]));
}
function check(ok:unknown,reason:string):asserts ok {if(!ok)throw Error(reason);}
const text=(s:string,n=400)=>s.trim().length>0&&s.length<=n;
const internal=/<<<\s*RUANRUAN|\[\[\s*(?:ASSET|IMAGE):|^\s*quiet\s*$|^\s*```|"(social|answers|state|messages)"\s*:/iu;

export function decodeStructuredTurn(result:CodexRunResult,options:CodexRunOptions,inputs:string[]){
  let wire:unknown;
  try{wire=JSON.parse(result.replyText);}catch{throw Error('json');}
  check(matches(turnSchema,wire),'schema');
  const v=wire as Value<typeof turnSchema>;
  const {mode,intent,effect,pauseMinutes}=v;
  const messages=v.messages.map(m=>m.trim());
  const quiet=mode==='quiet';
  check(messages.length<=4&&messages.every(m=>m&&!internal.test(m)),'speech');
  check(v.media.length<=1&&v.boundaries.length<=1&&v.incident.length<=1&&v.state.length<=2&&v.relationships.length<=2,'limits');
  const media=v.media[0];
  check(quiet?(!messages.length&&!media&&!v.answers.length&&!v.state.length&&!v.relationships.length&&
    !v.boundaries.length&&!v.incident.length&&effect==='none'):messages.length||media?.kind==='asset','quiet');
  check(mode==='pause'?pauseMinutes>=1&&pauseMinutes<=120:pauseMinutes===0,'pause');
  const source=(q:string)=>text(q)&&inputs.some(s=>s.includes(q));
  const spoken=(q:string)=>text(q)&&messages.some(s=>s.includes(q));
  // Only bind a missing quote automatically for a single unambiguous short input.
  const userQuote=source(v.userQuote)?v.userQuote:inputs.length===1&&text(inputs[0])?inputs[0]:'';
  const social:NonNullable<CharacterUpdate['social']>={mode,intent,effect,userQuote,
    ...(mode==='pause'?{minutes:pauseMinutes}:{})};
  const detail=v.incident[0];
  if(detail){
    if(detail.topic)social.topic=detail.topic;
    if(detail.incidentId)social.incidentId=detail.incidentId;
    if(detail.repair!=='none')social.repair=detail.repair;
    if(detail.replyQuote){check(spoken(detail.replyQuote),'repair quote');social.replyQuote=detail.replyQuote;}
    if(detail.refusalMessageId||detail.refusalQuote){
      check(effect==='harassment','refusal');
      social.refusal={messageId:detail.refusalMessageId,quote:detail.refusalQuote};
    }
  }
  const update:CharacterUpdate & {answers?:unknown}={};
  if(validSocialDecision(social))update.social=social;
  else check(mode==='reply'&&effect==='none'&&!detail&&!userQuote,'social');
  if(v.answers.length){
    check(options.requestTurn&&verifiedAnswers(v.answers,options.requestTurn,messages.length).length===v.answers.length,'answers');
    update.answers=v.answers;
  }
  const seen=new Set<string>();
  for(const s of v.state){
    check(!seen.has(s.key)&&spoken(s.replyQuote)&&s.validForMinutes>=0&&s.validForMinutes<=limits[s.key],'state');
    seen.add(s.key);
    // The stored text must itself be attested by a single delivered bubble.
    (update.state??=[]).push({...s,text:s.replyQuote});
  }
  function cite<T extends Value<typeof turnSchema>['boundaries'][number]|Value<typeof turnSchema>['relationships'][number]>(entry:T){
    const {part,...rest}=entry;
    const replyQuote=messages[part-1];
    check(source(entry.userQuote)&&replyQuote&&text(replyQuote)&&text(entry.topic,60)&&text(entry.meaning,250),'citation');
    return {...rest,replyQuote};
  }
  if(v.boundaries.length)update.stance={kind:'boundary',...cite(v.boundaries[0])};
  if(v.relationships.length)update.relationship=v.relationships.map(e=>cite(e));
  let speech=messages.join('\n'+CHAT_BREAK+'\n');
  if(media){
    const {id,kind}=media;
    if(kind==='asset'){
      check(/^[^\]\r\n]+$/.test(id)&&result.mediaCandidates?.some(m=>m.asset_id===id),'asset');
      speech=(speech?speech+'\n':'')+'[[ASSET:'+id+']]';
    }else{
      check(/^[a-f0-9-]{36}$/i.test(id),'image id');
      if(kind==='generate'){
        check(result.imageRequests?.some(m=>m.id===id),'proposal');
        update.imageRequestId=id;
      }else{
        const pending=options.turnFacts?.state.pendingImages;
        check(Array.isArray(pending)&&pending.some(m=>m?.id===id),'cancel');
        update.cancelImageTaskId=id;
      }
    }
  }
  return (speech?speech+'\n':'')+CHARACTER_STATE_MARKER+JSON.stringify(update);
}

export function structuredEnabled(o:CodexRunOptions,dir=DATA_DIR){
  if(o.profile!=='companion'||o.personaContext?.version!=='ruanruan-core-v6'||!o.conversation?.messageIds?.length||
    o.outputSchema||!o.model||o.conversation.accountId.startsWith('qq-'))return false;
  try{
    // Explicit native profile carries its own structured capability. A
    // DeepSeek gate must never enable structured output on arbitrary Codex jobs.
    if(o.dialogueRoute?.native==='codex')return !o.llmProvider&&!o.modelProvider&&o.model==='gpt-6-luna';
    if(!o.llmProvider)return false;
    const raw=readFileSync(join(dir,'providers','structured-turn'),'utf8').trim();
    if(raw==='deepseek-flash-v1')return o.llmProvider==='deepseek'&&o.model==='deepseek-flash';
    // Native runner capability is independent of the optional draft adapter.
    // Require an explicit exact pair. Do not infer support from the model name.
    const cfg=JSON.parse(raw);
    return cfg?.version===1&&cfg.provider===o.llmProvider&&cfg.model===o.model;
  }
  catch{return false;}
}

export async function generateStructured(o:CodexRunOptions,runner:(c:CodexRunOptions)=>Promise<CodexRunResult>,
  sources:(ids:string[])=>string[], recover?:(c:CodexRunOptions)=>Promise<CodexRunResult>):Promise<CodexRunResult>{
  const started=Date.now();
  const resume=o.threadId?'历史回复仅用于理解对话，不沿用旧格式。即使只有一句话，也必须输出完整对象。':'';
  const result=await runner({...o,prompt:o.prompt+'\n\n【入口格式】'+resume+'仅输出符合 schema 的一个 JSON 对象，台词只放 messages。',outputSchema:turnSchema});
  const badFormat=result.statelessDraft&&result.draftFormatError;
  if((result.error&&!badFormat)||o.signal?.aborted)return {...result,replyText:''};
  try{
    if(badFormat)throw Error('json');
    const inputs=sources([...new Set([...(o.conversation?.messageIds??[]),...(result.acceptedInputIds??[])])]);
    const replyText=decodeStructuredTurn(result,o,inputs);
    o.onEvent?.({type:'chat.structured',version:1,accepted:true});
    return {...result,replyText};
  }catch(error){
    // Resumed threads sometimes imitate a previous plain-text turn. Allow a
    // single speech-only draft through full review, never infer actions or IDs.
    const line=result.replyText.trim();
    if(error instanceof Error&&error.message==='json'&&o.threadId&&o.reviewTarget?.model?.startsWith('gpt-')&&
      o.conversation?.messageIds?.length===1&&!result.acceptedInputIds?.length&&(o.requestTurn?.items.length??0)<=1&&
      !result.memoryChanged&&!result.superseded&&result.toolCalls===0&&!result.commands.length&&!result.fileChanges.length&&!result.memoryForgotten&&
      !result.mediaCandidates?.length&&!result.imageRequests?.length&&!result.crossDeliveries?.length&&
      !o.images?.length&&text(line,160)&&/^[\p{Script=Han}0-9 ，。！？、…～~,.!?]+$/u.test(line)&&/\p{Script=Han}/u.test(line)){
      o.onEvent?.({type:'chat.structured',version:1,accepted:false,reason:'plain_review'});
      return {...result,replyText:line,structuredFallback:'plain'};
    }
    const reason=error instanceof Error?error.message:'validation';
    const format=reason==='json'||reason==='schema';
    o.onEvent?.({type:'chat.structured',version:1,accepted:false,reason:format?reason:'validation'});
    // Only the host can attest that no operations or additional inputs occurred.
    // Never resend, resume a thread or replay a tool to repair a format error.
    if(recover&&format&&o.reviewTarget?.model?.startsWith('gpt-')&&
      (result.toolCalls===0||(result.statelessDraft&&result.toolCalls===undefined))&&
      !result.commands.length&&!result.fileChanges.length&&!result.memoryChanged&&!result.memoryForgotten&&
      !result.superseded&&!result.acceptedInputIds?.length&&!result.mediaCandidates?.length&&
      !result.imageRequests?.length&&!result.observedImages?.length&&!result.crossDeliveries?.length&&
      !o.images?.length&&o.conversation?.messageIds?.length===1&&Date.now()-started<40000&&
      !o.signal?.aborted&&!o.isSuperseded?.([])){
      const target=o.reviewTarget;
      const timeout=AbortSignal.timeout(12000);
      const signal=o.signal?AbortSignal.any([o.signal,timeout]):timeout;
      try{
        const fixed=await recover({cwd:o.cwd,mode:'plan',profile:'consolidation',model:target.model,
          modelProvider:target.modelProvider,llmProvider:target.llmProvider,serviceTier:target.serviceTier,
          reasoningEffort:target.reasoningEffort,threadConfig:{...CHARACTER_CONFIG,web_search:'disabled'},
          ephemeral:true,signal,timeoutMs:12000,outputSchema:turnSchema,
          developerInstructions:o.developerInstructions,
          baseInstructions:'只根据可见材料重新起草本轮纯文字回复。不能执行工具、更新状态或声称已执行操作。资料不够或需要工具时选 quiet。只返回完整协议对象。',
          prompt:o.prompt+'\n只写普通对话，effect 为 none，状态、关系、边界、事件和媒体数组留空。'});
        const usage=tokenUsage(fixed);
        o.onEvent?.({type:'chat.format_usage',model:target.model,...usage});
        const v=JSON.parse(fixed.replyText);
        check(!signal.aborted&&!o.isSuperseded?.([])&&!fixed.error&&!fixed.superseded&&!fixed.toolCalls&&
          !fixed.commands.length&&!fixed.fileChanges.length&&!fixed.memoryChanged&&!fixed.memoryForgotten&&
          !fixed.acceptedInputIds?.length&&!fixed.imageRequests?.length&&!fixed.crossDeliveries?.length&&
          !fixed.mediaCandidates?.length&&v.mode==='reply'&&v.effect==='none'&&
          [v.state,v.relationships,v.boundaries,v.incident,v.media].every(x=>Array.isArray(x)&&!x.length),'actions');
        const replyText=decodeStructuredTurn(fixed,o,sources(o.conversation.messageIds));
        o.onEvent?.({type:'chat.format_recovery',accepted:true});
        return {...result,replyText,error:undefined,draftFormatError:undefined,structuredFallback:'regenerated'};
      }catch{
        o.onEvent?.({type:'chat.format_recovery',accepted:false});
      }
    }
    return {...result,replyText:'',error:'人物结构化回复未通过校验，未发送。',mediaCandidates:[],imageRequests:[],crossDeliveries:[]};
  }
}
