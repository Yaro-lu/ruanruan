import { messageOrigin } from './memory-authority.js';
import {createHash} from 'node:crypto';
import type {RoomSnapshot} from './desktop/room-context.js';
import type {ConversationMessage} from './conversation.js';
import type {ForgottenFact} from './memory-facts.js';
import type {MemoryEvent} from './memory-events.js';
import {redactForgotten} from './memory-recall.js';
import type {correctionMask} from './memory-selection.js';

type Row={id:string;at?:number|string;text?:string;payload?:unknown;replyTo?:unknown};
type Source={messageId:string;quote?:string;at?:string};
const digest=(value:string)=>createHash('sha256').update(value).digest('hex');

// The same delivered message has a journal id and, on the desktop, a native
// id. A receipt can store only its hash. Never join two people by display name.
export function sourceFilter(mask:ReturnType<typeof correctionMask>,enabled:boolean,forgotten:ForgottenFact[],
    aliases:ConversationMessage[]=[],revisionBlocked?:Set<string>){
  const blocked=new Set([...mask.blocked,...(enabled?revisionBlocked??[]:[])]);
  const hashes=new Set<string>();
  for(const row of aliases){
    const data=row.payload as any;
    for(const id of [data?.desktopSourceId,data?.roomEventId])if(id)blocked.add(id);
    const hash=data?.desktop_receipt?.database?.sourceHash;
    if(hash)hashes.add(hash);
  }
  const hidden=(id?:string)=>!!id&&(blocked.has(id)||blocked.has('in:'+id)||(hashes.size>0&&hashes.has(digest(id))));
  const clean=(text?:string,at=0)=>!text||redactForgotten(text,forgotten,at)===text;
  const allowed=(s:Source)=>!hidden(s.messageId)&&clean(s.quote,s.at?Date.parse(s.at):0);
  function message(row:Row){
    if(!enabled)return mask.message(row as Parameters<typeof mask.message>[0]);
    const p=row.payload as any;
    return !hidden(row.id)&&!hidden(p?.desktopSourceId)&&!hidden(p?.roomEventId)
      && clean(row.text,typeof row.at==='number'?row.at:Date.parse(row.at??'')||0)
      && [row.replyTo,p?.replyTo,p?.chatContext?.replyTo].every(q=>!q||(!hidden(q.sourceId)&&clean(q.text)));
  }
  const restricted=enabled&&!!(blocked.size||forgotten.length);
  const fence=restricted?digest(JSON.stringify([[...blocked].sort(),forgotten])):'';
  return {...mask,blocked,restricted,fence,message,allowed,hidden,clean,
    note:(n:Parameters<typeof mask.note>[0]&{text?:string;priorSources?:Source[]})=>mask.note(n)&&(!enabled||
      ((!n.source||allowed(n.source))&&clean(n.text,Date.parse(n.updatedAt))&&(!n.priorSources||n.priorSources.every(allowed)))),
    document:(d:Parameters<typeof mask.document>[0])=>mask.document(d)&&(!enabled||d.id.startsWith('chat:')
      ||(d.sourceIds.every(id=>!hidden(id))&&clean(d.text,d.at)))};
}

export function visibleRoom<T extends RoomSnapshot>(room:T,visible:(row:T['messages'][number])=>boolean):T{
  const messages=room.messages.filter(visible);
  if(messages.length===room.messages.length)return room;
  const actors=new Set([room.focus?.actorId,...messages.flatMap(m=>[m.speakerId,m.replyTo?.actorId,...m.mentions??[]])]);
  return {...room,messages,participants:room.participants.filter(p=>actors.has(p.accountId))};
}

// Old rows used source time as a fallback. Keep ordering and storage intact,
// but omit unconfirmed occurrence times from the material given to the model.
export function eventView(event:MemoryEvent) {
  const {happenedAt,...rest}=event;
  return event.state==='planned'||event.sources.some(s=>s.at===happenedAt)
    ||Date.parse(happenedAt)===event.recordedAt?rest:event;
}

// Speech is evidence of an utterance. A stored paraphrase must not turn it
// into a biographical claim or an observation of another person.
export function spokenState(row:ConversationMessage,key:string,quote:string,live:boolean){
  const payload=row.payload as any;
  if(messageOrigin(row,quote)!=='speech'||payload?.memoryPolicy?.excludeFromLongTerm
      ||(payload?.local_media?.subject&&payload.local_media.subject.relation!=='self'))
    throw Error('State requires delivered speech');
  if(!live && key!=='openThread')throw Error('Historical speech cannot change life state');
  return quote;
}

// The existing independent reviewer binds a literal state to an exact
// excerpt. An absent/invalid confirmation drops only the state update.
export function confirmedState(entry:{key:string;replyQuote:string},proof:unknown){
  const basis:Record<string,string>={activity:'current',plan:'intention',openThread:'commitment',feeling:'feeling',attention:'attention'};
  return !!entry.replyQuote?.trim()&&Array.isArray(proof)&&proof.length<=2&&proof.some(p=>
    p?.key===entry.key&&p.quote===entry.replyQuote&&p.basis===basis[entry.key]);
}

export function requireCompletion(source:ConversationMessage,item:any){
  if(messageOrigin(source,item.evidence)!=='firsthand'||item.attribution!=='self')throw Error('Event requires firsthand evidence');
  if(item.state!=='completed'&&item.action!=='complete')return;
  const proof=item.completionEvidence;
  const clause=source.text.split(/[。！!\n]/u).find(s=>s.includes(item.evidence))??source.text;
  if(typeof proof!=='string'||proof.trim().length<2||!item.evidence.includes(proof)
    ||/[?？]|计划|准备|打算|预计|没(?:有)?(?:能|完成|做完|通过|合并|发布|上线|开源|搞定|结束)|还没|尚未|未完成|失败|取消|进行中|正在|才开始|刚开始|已经开始|已经在|如果|要是|可能|希望|听说|据说|明天|下周|等到/u.test(clause)
    ||!/(?:完|好了|过了|到了|已经|成功|结束|搞定|回来|办妥|了|过$)/u.test(proof))
    throw Error('Completion requires a direct result quote');
}

// A result verb alone cannot pick an earlier event. Use the transport reply
// or a shared, non-generic subject from the speaker's own evidence.
export function requireCompletionContext(event:MemoryEvent,source:ConversationMessage,speaker:string,
    evidence:string,originals:ConversationMessage[]) {
  const prior=event.sources.filter(s=>s.speakerId===speaker && Date.parse(s.at)<source.at);
  if(!prior.length||!event.participants.includes(speaker))throw Error('Completion speaker mismatch');
  const actions=(s:string)=>s.match(/合并|上线|发布|开源|评审|导入|导出|同步|迁移|部署|提交|撤回/gu)??[] as string[];
  const previous=actions(prior.map(s=>s.quote).join(' ')),current=actions(evidence);
  if(previous.length&&current.length&&!current.some(action=>previous.includes(action)))
    throw Error('Completion action mismatch');
  const tokens=(s:string):string[]=>s.toLowerCase().match(/[a-z][a-z0-9_-]*/g)??[];
  const names=tokens(evidence);
  const mentioned=prior.flatMap(s=>tokens(s.quote));
  if(mentioned.length&&names.some(n=>!mentioned.includes(n)))throw Error('Completion project mismatch');
  const payload=source.payload as any;
  const reply=payload?.replyTo?.sourceId??payload?.chatContext?.replyTo?.sourceId;
  if(reply){
    if(originals.some(o=>prior.some(s=>s.messageId===o.id&&o.text.includes(s.quote)) &&
      [o.id,(o.payload as any)?.desktopSourceId,(o.payload as any)?.roomEventId].includes(reply)))return;
    throw Error('Completion reply mismatch');
  }
  const parts=(s:string)=>s.replace(/搬到|搬完家/gu,'搬家').split(/[^\p{Script=Han}]|我|我们|打算|准备|这个|那个|已经|下周|明天|今天|计划|项目|功能|可以|完成|搞定|合并|发布|上线|支持|开源|问题|工具|任务|版本|好了|了/gu);
  const result=parts(evidence);
  const shared=prior.some(s=>{
    const old=tokens(s.quote);
    if(old.length&&names.length)return old.every(n=>names.includes(n))&&names.every(n=>old.includes(n));
    return parts(s.quote).some(p=>Array.from(p.matchAll(/(?=(..))/gu)).some(m=>result.some(q=>q.includes(m[1]))));
  });
  if(!shared)throw Error('Ambiguous completion target');
}
