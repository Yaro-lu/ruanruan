import { eventAuthority, factAuthority, usable } from './memory-authority.js';
import {calendar, dayLabel, localStamp, localView, type TimeMode} from './turn-clock.js';
import type {MemoryScope, StoredMemoryFact} from './memory-fact-store.js';
import type {MemoryEvent} from './memory-events.js';
import {expiredEvent} from './memory-selection.js';
import type {CharacterUpdate} from './character-turn.js';

type ObjectValue=Record<string,any>;
const object=(value:unknown):ObjectValue=>value&&typeof value==='object'&&!Array.isArray(value)?value as ObjectValue:{};
const query=(text:string,update?:CharacterUpdate)=>text+'\n'+JSON.stringify(update?.state??[]);

// Use the actor's exact snapshot. Omitted domains are not evidence against a
// claim; the facts-only reviewer still needs a direct, cited contradiction.
export function reviewLifeEvidence(value:unknown,text:string,update?:CharacterUpdate) {
  const life=object(value),q=query(text,update),selected:ObjectValue={};
  if(/钱|元|块|工资|发薪|薪水|房租|余额|存款|存钱|花费|买|购物|消费|扣费|付款|支付|预算|生活费|账/u.test(q))selected.finance=life.metrics?.finance;
  if(/排班|班次|上班|下班|早班|晚班|中班|当班|轮班|休息日|休假|周[一二三四五六日天]|星期|工作时间|值班/u.test(q))selected.weekPlan=life.weekPlan;
  if(/天气|下雨|晴|阴天|气温|温度|刮风|下雪|湿度/u.test(q))selected.weather=life.weather;
  if(/现在|这会儿|刚刚|正在|刚才|我在|出门|回家|到家|吃|睡|醒|散步|逛|去了|出游|上班|下班/u.test(q)||update?.state?.some(row=>['activity','plan','keyplan'].includes(row.key))) {
    selected.activity=life.activity;selected.routinePlan=life.routinePlan;selected.awareness=life.awareness;
    selected.plans=life.dayPlan;
  }
  if(/(?:体力|心情|精力).{0,8}\d|\d.{0,8}(?:体力|心情|精力)/u.test(q)) {
    selected.energy=life.metrics?.energy;selected.mood=life.metrics?.mood;
  }
  return selected;
}

export function compactReviewContext(source:ObjectValue,text:string,update?:CharacterUpdate,cross=false) {
  // Current input and clock are stored once in factBasis, whose stable JSON
  // pointers remain the reviewer's citation targets.
  const context:ObjectValue={},q=query(text,update),facts=object(source.facts);
  if(source.facts) {
    const state=object(facts.state),selected:ObjectValue={};
    const interaction=object(state.interaction),relevant:ObjectValue={};
    for(const row of update?.state??[])if(Object.hasOwn(interaction,row.key))relevant[row.key]=interaction[row.key];
    if(update?.relationship?.length)relevant.relationship=interaction.relationship;
    if(Object.keys(relevant).length)selected.interaction=relevant;
    if(state.boundaries)selected.boundaries=state.boundaries;
    if(/照片|图片|视频|表情|拍|发图|发照/u.test(q)) {
      selected.sentMedia=state.sentMedia;selected.pendingImages=state.pendingImages;
    }
    context.facts={timezone:facts.timezone,state:selected,notes:facts.notes,facts:facts.facts,
      recalled:facts.recalled,events:facts.events,recent:facts.recent,references:facts.references,
      ...(cross?{publicContext:facts.publicContext}:{}),
      ...(facts.room?{room:{roomId:facts.room.roomId,focus:facts.room.focus,messages:facts.room.messages}}:{})};
  } else {
    context.timezone=source.timezone;context.recent=source.recent;
  }
  // Explicit recall is already scoped and source-labelled by the host. Keep it
  // intact rather than replacing an unfamiliar memory with an absence claim.
  for(const key of ['recalledMemory','recalledRoomContext','fishingEvidence','inputImageCount'])
    if(source[key]!==undefined)context[key]=source[key];
  return context;
}


export const TIME_REVIEW_PROTOCOL = `
evidence 是本轮可引用资料，按北京时间自然日核对。source 用具体字段路径，如 /evidence/0/day、/evidence/1/speaker 或 /evidence/2/value，fact 逐字引用字段内容。发言时间只证明谁何时说了这句话，不能由此认定事情发生、计划完成或对另一人有效。只有明确指向同一件事且日期或主体直接矛盾才改。不能只用 now、时间不详、模糊口语、普通玩笑或缺少记录退稿。不要主动在正文报日期。`;

// Input must already be scoped and redacted. Work on an isolated copy, never
// re-read live history during M2/M3. Move rows, keeping unverified context separate.
export function reviewTimeView(input:ObjectValue,mode:TimeMode,now:string,scope:MemoryScope,roomId?:string,checkAuthority=false) {
  const context=structuredClone(input);
  const evidence:ObjectValue[]=[];
  const clock=Date.parse(now.replace(' ','T')+'+08:00');
  const canCite=mode!=='time' && Number.isFinite(clock);
  function move(rows:any,kind:string,accept:(row:ObjectValue)=>boolean) {
    if(!Array.isArray(rows)||!canCite)return rows;
    return rows.filter(row=>{
      if(!row||!accept(row))return true;
      const record=localView(row);
      if(kind==='message')record.day=dayLabel(row.at,now);
      evidence.push({...record,kind});
      return false;
    });
  }
  const message=(row:ObjectValue)=>!row.speechUse&&typeof row.text==='string'&&row.text.trim().length>0
    &&!row.text.includes('已按要求遗忘')&&!!localStamp(row.at)
    &&(!row.conversationId||row.conversationId===roomId);
  function citations(part:ObjectValue) {
    if(part.room && part.room.roomId===roomId)part.room.messages=move(part.room.messages,'message',message);
    if(!roomId)part.recent=move(part.recent,'message',message);
    for(const hit of part.recalled??[])if(hit?.kind==='exchange'&&hit.provenance==='actual_wechat_exchange')
      // Keep the speaker's previous wording as conversational context.
      // A recalled reply cannot independently establish a character fact.
      hit.lines=move(hit.lines,'message',r=>message(r)&&!(checkAuthority&&roomId&&r.direction==='out'));
  }
  const sameScope=(row:ObjectValue)=>row.scope?.kind===scope.kind && row.scope.id===scope.id;
  const f=context.facts;
  if(f) {
    citations(f);
    f.facts=move(f.facts,'fact',r=>sameScope(r)&&(checkAuthority
      ? usable(factAuthority(r as StoredMemoryFact,clock),'review')
      : r.status==='active'&&r.assertion==='fact'
      &&!!r.source?.messageId&&Date.parse(r.validFrom)<=clock&&(!r.validTo||Date.parse(r.validTo)>clock)
      &&(!roomId||r.source.speakerId===r.subjectId)));
    f.events=move(f.events,'event',r=>sameScope(r)&&(checkAuthority
      ? usable(eventAuthority(r as MemoryEvent,clock),'reviewEvent')
      : Array.isArray(r.sources)&&r.sources.length>0
      &&['ongoing','planned','completed','cancelled'].includes(r.state)&&!expiredEvent(r as MemoryEvent,clock)));
  }
  // Explicit historical/as-of queries are context, never current facts.
  for(const tool of context.recalledMemory??[]){
    if(tool?.scope?.roomId!==roomId || !tool?.result)continue;
    const result=tool.result;
    if(checkAuthority && result.purpose==='current') {
      result.facts=move(result.facts,'fact',r=>sameScope(r)&&usable(factAuthority(r as StoredMemoryFact,clock),'review'));
      result.events=move(result.events,'event',r=>sameScope(r)&&usable(eventAuthority(r as MemoryEvent,clock),'reviewEvent'));
    }
    if(checkAuthority && result.purpose==='history')continue;
    citations({room:result.roomHistory,recalled:result.semantic?.hits});
    // A direct journal lookup has no raw payload in the citable fields.
    if(!roomId && Array.isArray(result.messages) && canCite) {
      result.messages=result.messages.filter((row:ObjectValue)=>{
        if(!message(row))return true;
        const {id,at,text,direction}=row;
        evidence.push({kind:'message',id,at:localStamp(at),day:dayLabel(at,now),text,direction});
        return false;
      });
    }
  }
  return {context:localView(context),evidence,cal:calendar(now)};
}
