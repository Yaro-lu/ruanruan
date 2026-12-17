import {createHash} from 'node:crypto';
import type {CodexRunOptions,CodexRunResult} from './codex/bridge.js';
import type {ConversationMessage} from './conversation.js';
import type {IncomingMessage} from './wechat/channel.js';
import type {CharacterTurnFacts} from './turn-context.js';
import {resolveCharacterMedia} from './character-media.js';

type Stage='selected'|'queued'|'generating'|'ready'|'sent'|'failed'|'cancelled'|'unknown';
interface Action {origin:'catalog'|'generation'|'transfer'; stage:Stage; liveCapture:false}
export interface DialogueEvidence {
  scene:'private'|'group';
  requests:{request:number;unit:number;revision:number;direct:boolean}[];
  lastResponse:'direct'|'no_direct_evidence'|'unknown';
  previousDelivery?:{status:'incomplete';confirmedTexts:string[]};
  images:{slot:number;stage:Stage}[];
}
export function dialogueEvidence(o:CodexRunOptions,rows:ConversationMessage[],pending:{status:string}[],
    previous?:CharacterTurnFacts['previousTurn']):DialogueEvidence|undefined{
  const turn=o.requestTurn;
  if(!turn?.scope.evidence)return;
  const s=turn.scope,c=o.conversation;
  if(c?.person?.actorId!==s.actor||c.person.accountId!==s.accountId||c.peerId!==s.peer||
    (s.kind==='group'?(c.roomId!==s.conversationId||o.roomContext?.roomId!==s.conversationId||
      o.roomContext.focus?.actorId!==s.actor||c.person.audience!==s.conversationId):
      !!(c.roomId||o.roomContext)||c.person.audience!=='private'))throw Error('Dialogue evidence scope mismatch');
  const local=rows.filter(r=>r.profile==='companion'&&r.seq>(c.after??0));
  const sent=local.filter(r=>r.direction==='out').at(-1);
  const after=sent?local.filter(r=>r.seq>sent.seq&&r.direction==='in'):undefined;
  const response=after?.some(r=>{
    const m=r.payload as IncomingMessage;
    if(!m?.chatContext||m.chatContext.conversationId!==s.conversationId||m.chatContext.actorId!==s.actor)return false;
    if(s.kind==='private')return true;
    const old=(sent!.payload as any)?.desktop_receipt?.database?.serverId;
    return m.mentions?.length?m.mentions.includes(s.self):
      !!old&&m.replyTo?.actorId===s.self&&m.replyTo.serverId===old;
  });
  return {scene:s.kind,requests:turn.items.map((item,i)=>({request:i+1,unit:item.unit,revision:item.revision,direct:item.direct})),
    lastResponse:!after?'unknown':response?'direct':'no_direct_evidence',
    previousDelivery:previous?.delivery,
    images:pending.map((r,i)=>({slot:i+1,stage:['queued','generating','ready','sent','failed','cancelled'].includes(r.status)?
      r.status as Stage:'unknown'}))};
}
export const EVIDENCE_GUIDE='本轮问题按 requests 接续。no_direct_evidence 仅表示未见明确回应，不能推断关系变化。图片 queued 是排队，generating 是处理中，ready 仅表示生成完成，sent 才有送达记录。选中素材或确认提案不能当作已发出，素材也不能证明刚刚拍摄。';
export const ACTION_REVIEW='对 actions 中的动作，若正文明确声称已完成、已发出或刚刚实拍，另给 actionClaims 数组，每项为 {"slot":1,"claim":"completed 或 delivered 或 live_capture","quote":"对应连续原话"}。序号从 1 开始，未声称时给空数组。动作未发生却写成已发生须退回。玩笑和普通口语不据此退稿。';
export function availableActions(facts:CharacterTurnFacts|undefined,r:CodexRunResult) {
  const items:Action[]=[];
  if(!facts?.dialogue)return items;
  const m=resolveCharacterMedia(r);
  if(m.asset||m.generation)items.push({origin:m.asset?'catalog':'generation',stage:'selected',liveCapture:false});
  for(const _ of r.crossDeliveries??[])items.push({origin:'transfer',stage:'selected',liveCapture:false});
  for(const image of facts.dialogue.images)items.push({origin:'generation',stage:image.stage,liveCapture:false});
  return items.map((item,i)=>({...item,slot:i+1}));
}

export function actionConflict(actions:ReturnType<typeof availableActions>,value:unknown,text:string) {
  if(!actions.length)return false;
  if(!Array.isArray(value)||value.length>12)throw Error('Missing structured action review');
  for(const v of value){
    if(!v||!Number.isInteger(v.slot)||!actions[v.slot-1]||!['completed','delivered','live_capture'].includes(v.claim)||
      typeof v.quote!=='string'||!v.quote.trim()||!text.includes(v.quote))throw Error('Invalid action evidence');
    const action=actions[v.slot-1];
    if(v.claim==='live_capture'||(v.claim==='delivered'?action.stage!=='sent':
        action.stage!=='ready'&&action.stage!=='sent'))return true;
  }
  return false;
}

export function actionDigest(r:CodexRunResult){
  const m=resolveCharacterMedia(r);
  return createHash('sha256').update(JSON.stringify([m.mediaAction,m.asset?.file,m.asset?.sha256,
    r.answerCoverage,r.crossDeliveries])).digest('hex');
}
