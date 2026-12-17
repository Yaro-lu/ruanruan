import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {DATA_DIR} from './constants.js';
import {isFishingRoom} from './fishing.js';
import type {CodexRunOptions} from './codex/bridge.js';
import type {DialogueAdapter} from './dialogue-draft.js';
import {evolvingAdapter} from './evolving-dialogue.js';

// Only registered draft transports can receive a full conversation window.
const providers=new Map<string,(cfg:Record<string,unknown>,dir:string)=>DialogueAdapter|undefined>([
  ['evolving',evolvingAdapter],
]);

// Persist just the selected transport and deployment, never credentials or the config object.
export type DialogueRoute={native:'base'|'codex';provider:string;endpoint?:string};
function eligible(o:CodexRunOptions) {
  const c=o.conversation;
  return o.profile==='companion'&&!o.ephemeral&&!o.outputSchema&&o.personaContext?.version==='ruanruan-core-v6'&&
    !!c?.messageIds?.length&&!c.accountId.startsWith('qq-')&&!isFishingRoom(c.accountId,c.roomId)&&
    (c.person?.platform??'wechat')==='wechat';
}

function config(o:CodexRunOptions,dir:string) {
  if(!eligible(o))return;
  const c=o.conversation!;
  try{
    const cfg=JSON.parse(readFileSync(join(dir,'providers','dialogue-generation.json'),'utf8'));
    if(typeof cfg.accountId==='string'&&/^desktop-[\w-]+$/.test(cfg.accountId)&&
        (c.person?.accountId??c.accountId)===cfg.accountId)return cfg;
  }catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw Error('对话模型配置读取失败');}
}

// The native target is shared by direct generation, carried media and tool
// handoff. Choosing it before memory retrieval keeps one native thread per chat.
export function pinDialogueRoute(o:CodexRunOptions,dir=DATA_DIR):CodexRunOptions {
  if(o.dialogueRoute)return o;
  const cfg=config(o,dir);
  if(!cfg)return o;
  const route:DialogueRoute={native:'base',provider:'native'};
  if(providers.has(cfg.provider)&&providers.get(cfg.provider)!(cfg,dir)){
    route.provider=cfg.provider;
    route.endpoint=cfg.endpoint;
  }else if(cfg.provider!=='native')throw Error('对话生成档案无效');
  if(cfg.native===undefined||cfg.native==='base')return {...o,dialogueRoute:route};
  const target=cfg.codex;
  if(cfg.native!=='codex'||target?.model!=='gpt-6-luna'||!['low','medium','high'].includes(target.reasoningEffort)||
    !['default','fast'].includes(target.serviceTier))throw Error('对话接管档案无效');
  const {modelProvider,llmProvider,llmFingerprint,contextWindow,...rest}=o;
  const {model_context_window,model_reasoning_summary,...threadConfig}=o.threadConfig??{};
  return {...rest,threadConfig,model:target.model,reasoningEffort:target.reasoningEffort,serviceTier:target.serviceTier,
    generationProvider:'codex',dialogueRoute:{...route,native:'codex'}};
}

export function currentDialogueProvider(o:CodexRunOptions,base:string,dir=DATA_DIR){
  return config(o,dir)?.native==='codex'?'codex':base;
}

export function selectDialogueAdapter(o:CodexRunOptions,dir=DATA_DIR):DialogueAdapter|undefined {
  if(!eligible(o)||o.conversation!.messageIds?.length!==1||o.images?.length||(o.requestTurn?.items.length??0)>1)return;
  const route=pinDialogueRoute(o,dir).dialogueRoute;
  return route&&providers.get(route.provider)?.(route,dir);
}
