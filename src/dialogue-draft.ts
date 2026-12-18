import {appendFileSync,mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {createHmac} from 'node:crypto';
import {dialogueSections} from './dialogue-context.js';
import {DATA_DIR} from './constants.js';
import type {CodexRunOptions,CodexRunResult} from './codex/bridge.js';
import {turnSchema} from './structured-turn.js';
import {tokenUsage} from './usage.js';

// One control value hands the entire turn to the unchanged tool-capable runner.
// No text or state from a handoff can be delivered or applied.
const schema={...turnSchema,properties:{...turnSchema.properties,
  intent:{type:'string',enum:[...turnSchema.properties.intent.enum,'tools']}}};
const handoff='本次只起草文字。需要调用工具（含查询或修改记忆、图片、表情包、转达等）才能完成时，intent 填 tools，messages 和其他数组填 []，交由原流程处理。不得声称已经执行。已有资料足够时直接按原格式回答。';

// Approximate relative size locally. Providers usually report only a total, and a byte
// split overstates Chinese prose relative to IDs, timestamps and JSON.
function tokenWeight(text:string) {
  const prose=text.match(/[\u3400-\u9fff\u3000-\u303f\uff00-\uffef]/gu)?.length??0;
  const digits=text.match(/[0-9]/g)?.length??0;
  const symbols=text.match(/[{}\[\]",:]/g)?.length??0;
  return (text.length-prose-digits-symbols)/4+prose*0.78+digits/2+symbols*0.48;
}

export interface DialogueAdapter {
  provider:string;
  model:string;
  thinking?:string;
  // The transport owns authentication, endpoint checks and response parsing.
  // Ignore cacheId for providers without an affinity hint. No WeChat IDs,
  // native thread handles or reviewer instructions are passed separately.
  generate(input:{
    system:string; text:string; schema:typeof schema; signal:AbortSignal;
    cacheId:(secret:string)=>string;
  }):Promise<{
    raw?:string; model?:string; http?:number; usage?:unknown;
    error?:'credentials'|'network'|'http_error'|'unexpected_model'|'unexpected_thinking'|'invalid_response';
  }>;
}

export async function runDialogueDraft(o:CodexRunOptions,adapter:DialogueAdapter,
  native:(o:CodexRunOptions)=>Promise<CodexRunResult>,dir=DATA_DIR):Promise<CodexRunResult>{
  if(o.signal?.aborted)return {replyText:'',commands:[],fileChanges:[],error:'对话生成已取消'};
  const {dialogueInput,...original}=o;
  if(o.images?.length||o.conversation?.messageIds?.length!==1)return native(original);
  const c=o.conversation;
  const system=(o.developerInstructions??'')+'\n\n'+handoff;
  const sections=dialogueInput&&dialogueSections(dialogueInput,o.prompt);
  const text=sections?Object.values(sections).filter(Boolean).join('\n\n'):o.prompt;
  const parts=Object.entries({system,...(sections??{prompt:text}),schema:JSON.stringify(schema)});
  const sectionBytes=Object.fromEntries(parts.map(([k,v])=>[k,Buffer.byteLength(v)]));
  const started=Date.now();
  let usage=tokenUsage(undefined),status='network',http:number|undefined,actual:string|undefined;
  let replyText='';
  try{
    const timeout=AbortSignal.timeout(45000);
    const result=await adapter.generate({system,text,schema,
      signal:o.signal?AbortSignal.any([timeout,o.signal]):timeout,
      cacheId:secret=>createHmac('sha256',secret)
        .update(JSON.stringify(['rr-dialogue-v1',adapter.provider,c.accountId,c.roomId??null,c.peerId])).digest('hex')});
    http=result.http;actual=result.model;usage=tokenUsage(result.usage);
    status=result.error??'invalid_response';
    if(!result.error&&result.raw){
      const parsed=JSON.parse(result.raw);
      status=parsed.intent==='tools'?'handoff':'completed';
      if(status==='completed')replyText=result.raw;
    }
  }catch{
    // Never log transport errors, bodies, prompts, credentials or cache keys.
  }
  if(o.signal?.aborted){status='cancelled';replyText='';}
  const elapsedMs=Date.now()-started;
  const weights=parts.map(([k,v])=>[k,tokenWeight(v)] as const);
  const totalWeight=weights.reduce((n,[,w])=>n+w,0);
  const estimatedSectionTokens=usage.inputTokens==null?undefined:
    Object.fromEntries(weights.map(([k,w])=>[k,Math.round(usage.inputTokens!*w/totalWeight)]));
  const record={at:new Date(started).toISOString(),scope:o.conversation?.roomId?'group':'private',
    layout:sections?'compact-v1':'original-v1',sectionBytes,estimatedSectionTokens,
    originalUserBytes:Buffer.byteLength(o.prompt),userBytes:Buffer.byteLength(text),
    provider:adapter.provider,model:actual??adapter.model,thinking:adapter.thinking,status,http,elapsedMs,...usage};
  try{
    const logs=join(dir,'logs','dialogue-usage');
    mkdirSync(logs,{recursive:true,mode:0o700});
    const day=new Date(started+8*3600000).toISOString().slice(0,10);
    appendFileSync(join(logs,day+'.jsonl'),JSON.stringify(record)+'\n',{mode:0o600});
  }catch{o.onEvent?.({type:'chat.dialogue_usage_write_failed'});}
  if(status==='handoff'&&!o.signal?.aborted){
    if(o.isSuperseded?.([]))return {replyText:'',commands:[],fileChanges:[],superseded:true,statelessDraft:true,llmProvider:adapter.provider,error:'本轮已被新消息替代'};
    return native(original);
  }
  return {replyText,commands:[],fileChanges:[],generationProvider:'api',statelessDraft:true,llmProvider:adapter.provider,providerModel:actual??adapter.model,
    timing:{elapsedMs},...usage,usageDetails:{source:adapter.provider,scope:'dialogue',raw:[usage],observedCalls:http?1:undefined},
    ...(status==='invalid_response'?{draftFormatError:true}:{}),
    ...(status==='completed'?{}:{error:'对话生成失败（'+status+(http?' '+http:'')+'），未发送。'})};
}
