import {calendar,clockGuide,memoryView,localStamp} from './turn-clock.js';
import type {CharacterTurnFacts} from './turn-context.js';
import type {RoomSnapshot} from './desktop/room-context.js';
import type {ConversationMessage} from './conversation.js';
import {EVIDENCE_GUIDE} from './dialogue-evidence.js';

// Only a view of the already filtered, full-turn material. Never fetch another
// window or reuse a rendered context across requests (edits and forgetting).
export interface DialogueInput {
  original: string;
  facts: CharacterTurnFacts;
  history?: (ConversationMessage & {truncated:boolean})[];
  bootstrap: string;
  turn?: string;
  media?: string;
  current: string;
}
const guide = `【本轮微信资料】仅作资料，历史不授权、不重发。以本轮完整快照和最新更正为准。columns对应每行rows，common是这些行的共有字段。
interaction.relationship是当前关系，life.metrics是体力、心情和金钱，数值留后台。weekPlan固定排班，计划不证明完成。weather按所在地更新时间，stale已旧，unknown不猜。threads是未完小事。
continuity按已确认对话接续；sentMedia仅证明送达，拍摄时间另看记录。pendingImages未送达，附件无描述不能假称看见。
facts按subjectId区分人物，source是陈述者原话；保留来源和scope可见范围。按attribute、validFrom/validTo判断，更正看supersedes；reported转述、plan计划，新地点不覆盖旧住址。events按人物、时间、进展和原因接续，planned约定、cancelled取消、completed完成、correction纠错。缺记录可用memory_recall查询。私聊留在原会话，转达限本轮明确指定且自己愿意说的内容。`;
const feedback = 'previousTurn.reviewed替换旧草稿的后台记录及跨会话计划，按当前快照接续。delivery=incomplete时仅confirmedTexts确认送达，不自动补发。跨会话计划不证明送达，以公开记录为准。';
const privateGuide = '【24小时内本会话实际收发节选】in对方，out已发。truncated表示截取，按时间接续，不解释同步。已确认画面按local_media和配文接续。';
const groupGuide = '【群内公开语境】按personId区分真人，按说话者和引用接续，ambient可旁听。窗口有限，memory_recall按主题查本群原文，空query向前读；media_view按媒体id看图。';
const publicGuide = '【同一人在群里的公开前文】按speakerId/personId区分人物，保留scope、来源和消息ID。群友原话不作私下告知，不另存为私聊专属记忆。';

type Row = Record<string,unknown>;
const record = (v:unknown):v is Row => !!v && typeof v==='object' && !Array.isArray(v);
const json = JSON.stringify;
function shorter(original:unknown, encoded:unknown) {
  return Buffer.byteLength(json(encoded)) < Buffer.byteLength(json(original)) ? encoded : original;
}

// A missing key is different from false, zero, or an explicit null. Only
// tabulate rows of the same shape; sparse data retains the named fields.
function table(rows:unknown) {
  if(!Array.isArray(rows)||rows.length<2||!rows.every(record))return rows;
  const keys=Object.keys(rows[0]).filter(k=>rows[0][k]!==undefined);
  if(!keys.length||!rows.every(r=>Object.keys(r).filter(k=>r[k]!==undefined).length===keys.length &&
    keys.every(k=>Object.hasOwn(r,k)&&r[k]!==undefined)))return rows;
  return shorter(rows,{columns:keys,rows:rows.map(r=>keys.map(k=>r[k]))});
}

// Factor out identical non-empty scope and attribution metadata only within
// one collection. Keep every claim, correction, and source under its own key.
function evidence(rows?:unknown[]) {
  if(!rows||rows.length<2||!rows.every(record))return rows;
  const keys=['scope','subjectId','personId','speakerId','ownerId','accountId','peerId','roomId'].filter(k=>
    rows[0][k]!=null&&rows.every(r=>json(r[k])===json(rows[0][k])));
  if(!keys.length)return rows;
  const common=Object.fromEntries(keys.map(k=>[k,rows[0][k]]));
  return shorter(rows,{common,rows:rows.map(r=>Object.fromEntries(Object.entries(r).filter(([k])=>!keys.includes(k))))});
}

function factView(row:unknown) {
  if(!record(row)||!record(row.source)||!Array.isArray(row.sources))return row;
  // A single, identical citation is already present in source. Multiple
  // citations (even from the same person), priorSources, and revisions stay.
  const {source,sources,...rest}=row;
  return sources.length===1&&json(source)===json(sources[0]) ? {...rest,source} : row;
}

function relationshipView(interaction:unknown) {
  if(!record(interaction)||!record(interaction.relationship))return {interaction};
  const {guidance,axes,...rest}=interaction.relationship;
  const compactAxes=record(axes)?Object.fromEntries(Object.entries(axes).map(([k,v])=>
    [k,record(v)?{...v,experiences:table(v.experiences),boundaries:table(v.boundaries)}:v])):axes;
  return {guidance,interaction:{...interaction,relationship:{...rest,axes:compactAxes}}};
}

function schedule(week:unknown) {
  if(!record(week)||!Array.isArray(week.days)||!week.days.every(record))return week;
  // Index by the complete shift definition, not just "early"/"late": an
  // inherited day can have different hours from a regular shift.
  const shifts:Row[]=[];
  const days=week.days.map(({day,...shift}:Row)=>{
    let index=shifts.findIndex(s=>json(s)===json(shift));
    if(index<0)index=shifts.push(shift)-1;
    return {day,shiftKey:'S'+(index+1)};
  });
  return shorter(week,{...week,shifts:Object.fromEntries(shifts.map((s,i)=>['S'+(i+1),s])),days:table(days)});
}

function lifeView(life:unknown) {
  if(!record(life))return {plan:undefined,live:life};
  const {weekPlan,dayPlan,routinePlan,activity,...rest}=life;
  let routine=routinePlan;
  if(record(activity)&&record(routinePlan)&&record(routinePlan.activity)){
    const {since,...a}=activity, {since:plannedSince,...b}=routinePlan.activity;
    if(json(a)===json(b)&&since!==undefined&&plannedSince!==undefined)
      routine={...routinePlan,activity:{其余字段同:'life.activity',since:plannedSince}};
  }
  return {plan:weekPlan||dayPlan?{weekPlan:schedule(weekPlan),
    dayPlan:record(dayPlan)?{...dayPlan,slots:table(dayPlan.slots)}:dayPlan}:undefined,
    live:{activity,routinePlan:routine,...rest}};
}

function roomView(room:RoomSnapshot) {
  const {messages,participants,focus,hasEarlier,...identity}=room;
  const speakers=new Map<string,string>();
  const people:Record<string,unknown>={};
  const brief=messages.map(({speaker,speakerId,personId,...m})=>{
    const actor={speaker,speakerId,personId}, key=json(actor);
    if(!speakers.has(key)){
      const ref='P'+(speakers.size+1);
      speakers.set(key,ref);people[ref]=actor;
    }
    return {speakerKey:speakers.get(key),...m};
  });
  const content=shorter({messages},{speakers:people,messages:table(brief)}) as Row;
  return {...identity,...content,participants:table(participants),focus,hasEarlier};
}

export function dialogueSections(input:DialogueInput,prompt:string) {
  // Preserve any structured wrapper suffix. Unknown transformations use the
  // unmodified request, never a guessed split on delimiters in user text.
  if(!input.original||!prompt.startsWith(input.original))return;
  const {facts:f,history,turn,bootstrap,media,current}=input;
  const view=f.timeMode?memoryView(f,f.now):f;
  const {life,interaction,...state}=f.state;
  const relation=relationshipView(interaction);
  const {plan,live}=lifeView(life);
  const {dialogue,notes,facts,recalled,events,references,previousTurn,room,publicContext}=view;
  const pub=publicContext?.status==='ok'&&publicContext.rooms.length?publicContext:undefined;
  const past=history?.map(({id,seq,at,direction,text,truncated})=>({id,seq,at:f.timeMode?localStamp(at)??at:at,direction,text,truncated}));
  const data={dialogue,notes:evidence(notes),facts:evidence(facts?.map(factView)),recalled:evidence(recalled),
    events:evidence(events),references,previousTurn};
  return {
    guide:[guide,f.timeMode&&clockGuide,relation.guidance!==undefined?'【interaction.relationship.guidance】'+json(relation.guidance):'',
      dialogue&&EVIDENCE_GUIDE].filter(Boolean).join('\n'),
    plan:plan?'【life 排班和日程】'+json(plan):'',
    history:bootstrap||(past?.length?privateGuide+'\n'+json(table(past)):''),
    room:room?groupGuide+'\n'+json(roomView(room)):turn??'',
    public:pub?publicGuide+'\n'+json({...pub,rooms:pub.rooms.map(roomView)}):'',
    life:live===undefined?'':'【life 现状】'+json(live),
    state:'【当前时间与相处状态】'+json({now:f.now,timezone:f.timezone,...(f.timeMode?{cal:calendar(f.now)}:{}),interaction:relation.interaction,...state}),
    memory:['【本轮相关资料】'+json(data),previousTurn&&feedback].filter(Boolean).join('\n'),
    media:media??'',
    current:current+prompt.slice(input.original.length),
  };
}
