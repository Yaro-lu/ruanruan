// Provider-neutral wire format for a single incoming text message.
// Only the Responses API envelope is vendor-specific. No delivery or file I/O.
const str={type:'string'},int={type:'integer'};
const choice=(...values)=>({type:'string',enum:values});
const list=items=>({type:'array',items});
const record=properties=>({type:'object',properties,required:Object.keys(properties),additionalProperties:false});
const evidence={topic:str,meaning:str,part:int};
const limits={activity:120,plan:1440,attention:4320,feeling:240,openThread:10080};
export const schema=record({
  mode:choice('reply','quiet','pause'),
  messages:list(str),
  intent:choice('chat','joke','vent','help','conflict','closing'),
  effect:choice('none','bonding','important','disrespect'),
  pauseMinutes:int,
  answers:list(record({request:int,parts:list(int),disposition:choice('answer','decline')})),
  state:list(record({key:choice(...Object.keys(limits)),text:str,part:int,validForMinutes:int})),
  boundaries:list(record({...evidence,scope:choice('topic','interaction'),sharing:choice('open','limited','declined')})),
  relationships:list(record({...evidence,axis:choice('familiarity','trust','comfort','openness'),
    effect:choice('learned','supported','strained','repaired')})),
});
export const format={type:'json_schema',name:'character_text_turn_v1',strict:true,schema};
export const transport=`本轮使用结构化文本接口，以下仅替换前述输出格式。只输出一个符合 schema 的 JSON。人物、语气及接话选择不变。程序负责插入分隔符与状态段，任何字段都不要写协议标记、素材或工具调用。
messages 每个元素为一个微信气泡。发言一至四个气泡，旁听用 mode=quiet、messages=[]、effect=none，所有数组留空，不在正文写 quiet。pauseMinutes 平常为 0，仅 pause 时为 1 到 120。intent 与 effect 是本轮 social 信息。只处理当前一条来信，程序绑定原文引文。
有本轮问题编号且已作答或拒绝才填写 answers，parts 是对应气泡序号数组。其余数组按原有接续协议，state 最多两项，boundaries 对应新立或撤回的持续 stance，最多一项，relationships 最多两项。part 是提供依据的气泡序号，所有序号从 1 开始。没有变化时用 []，不要为了填字段增添台词或事实。`;

function requireValue(ok,why){if(!ok)throw new Error(why)}
// Check the exact subset of JSON Schema used above, including additionalProperties.
// Never trust a successful API status to imply shape or grounding.
function shape(v,s,path){
  const valid=s.type==='array'?Array.isArray(v):s.type==='integer'?Number.isSafeInteger(v):
    s.type==='object'?!!v&&typeof v==='object'&&!Array.isArray(v):typeof v===s.type;
  requireValue(valid&&(!s.enum||s.enum.includes(v)),path+' 类型或取值');
  if(s.properties){
    requireValue(Object.keys(v).length===s.required.length&&s.required.every(k=>Object.hasOwn(v,k)),path+' 字段');
    for(const k of s.required)shape(v[k],s.properties[k],path+'.'+k);
  }
  if(s.items)for(const item of v)shape(item,s.items,path+'[]');
}
export function parseWire(raw){
  let v;
  try{v=JSON.parse(raw)}catch{throw Error('JSON 解析失败')}
  shape(v,schema,'回复');
  return v;
}
export function adaptText(raw,{user,requests=0,marker,separator}){
  const v=parseWire(raw);
  const {mode,intent,effect,pauseMinutes,messages,answers,state,boundaries,relationships}=v;
  const quiet=mode==='quiet';
  requireValue(typeof user==='string'&&user.trim()&&user.length<=400,'需要一条可引用的短文本');
  requireValue(marker&&separator&&Number.isSafeInteger(requests)&&requests>=0,'接续参数');
  requireValue(messages.length<=4&&quiet===(messages.length===0),'正文与静默冲突');
  requireValue(mode==='pause'?pauseMinutes>=1&&pauseMinutes<=120:pauseMinutes===0,'暂停时长');
  requireValue(!quiet||effect==='none','静默关系变化');
  requireValue(intent!=='joke'||effect!=='disrespect','玩笑与冲突');
  requireValue(state.length<=2&&boundaries.length<=1&&relationships.length<=2,'接续数量');
  for(const msg of messages)requireValue(msg.trim()&&!/<<<\s*RUANRUAN|\[\[\s*(?:ASSET|IMAGE):|^\s*quiet\s*$|^\s*\x60\x60\x60|"(social|answers|state|messages)"\s*:/iu.test(msg),'正文含内部协议或媒体');
  const validPart=n=>n>=1&&n<=messages.length;
  const unique=items=>new Set(items).size===items.length;
  requireValue(unique(answers.map(a=>a.request))&&answers.every(a=>a.request>=1&&a.request<=requests&&
    a.parts.length&&unique(a.parts)&&a.parts.every(validPart)),'问题编号或气泡越界');
  const quote=part=>{
    requireValue(validPart(part)&&messages[part-1].trim().length<=400,'未找到引用气泡');
    return messages[part-1].trim();
  };
  const userQuote=user.trim();
  const update={social:{mode,intent,effect,userQuote,...(mode==='pause'?{minutes:pauseMinutes}:{})}};
  if(answers.length)update.answers=answers;
  requireValue(unique(state.map(a=>a.key)),'状态重复');
  if(state.length)update.state=state.map(({part,...a})=>{
    requireValue(a.text.trim()&&a.text.length<=400&&a.validForMinutes>=0&&a.validForMinutes<=limits[a.key],'状态时间或文本');
    return {...a,replyQuote:quote(part)};
  });
  function cite({part,...a}){
    requireValue(a.topic.trim()&&a.topic.length<=60&&a.meaning.trim()&&a.meaning.length<=250,'事项或含义');
    return {...a,userQuote,replyQuote:quote(part)};
  }
  if(boundaries.length)update.stance={kind:'boundary',...cite(boundaries[0])};
  if(relationships.length)update.relationship=relationships.map(cite);
  const text=messages.map(m=>m.trim()).join("\n"+separator+"\n");
  return (text?text+"\n":"")+marker+JSON.stringify(update);
}
