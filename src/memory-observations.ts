import type {StoredMemoryFact} from './memory-fact-store.js';

export type Observation={
  mode:'moment'|'day'|'scene';
  anchors:string[];
  episode?:string;
  on?:string;
};
const day=86400000,zone=8*3600000;
export const localDate=(ms:number)=>new Date(ms+zone).toISOString().slice(0,10);
export const observationEnd=(ms:number)=>(Math.floor((ms+zone)/day)+1)*day-zone;
export const momentTag='时效·当时',dayTag='时效·当日';
export function taggedMode(topics:string[]){
  return topics.includes(momentTag)?'moment':topics.includes(dayTag)?'day':undefined;
}

// The date labels a report, not the start or end of a real-world condition.
export function observe(f:StoredMemoryFact,info?:Observation):StoredMemoryFact {
  if(f.observation||f.scope.kind!=='group'||f.status!=='active'||f.stable||f.assertion==='plan')return f;
  if(!info){
    const mode=taggedMode(f.topics??[]);
    if(!mode||f.assertion!=='fact')return f;
    info={mode,anchors:[]};
  }
  const at=Date.parse(f.source.at);
  if(!Number.isFinite(at))return f;
  const stamp=localDate(at);
  const label=info.on&&info.on!==stamp?`${stamp}回顾${info.on}`:`${stamp}当时`;
  const until=info.mode==='day'?observationEnd(at):undefined;
  return {...f,observation:info,validFrom:f.source.at,value:`${label}提到，${f.value}`,
    topics:f.topics.filter(t=>t!==momentTag&&t!==dayTag),
    ...(until&&(!f.validTo||Date.parse(f.validTo)>until)?{validTo:new Date(until).toISOString()}:{})};
}

const normalize=(s:string)=>s.normalize('NFKC').toLowerCase();
const filler=/最近|多少|怎么样|现在|目前|当时|今天|昨天|还在|上次|之前|后来|有没有|那个|这个|怎么|什么|请问|查询|相关|变化|感觉|记得|多长|哪里|在哪|还有|这里|一下|帮我|知道|如何|完了吗|[吗呢啊呀吧？?！!]+$/gu;
const category=/游戏|产品|项目|价格|行情|情况|进度|推荐|说明/gu;
const segments=new Intl.Segmenter('zh',{granularity:'word'});
// Preserve wide lexical candidate generation. Narrow only a concrete lookup,
// never a one-character follow-up, a stable constraint or an explicit archive.
export function focusFor(query:string){
  const q=normalize(query.split('\n',1)[0].trim().slice(0,250));
  const meaningful=q.replace(filler,' ').trim();
  const specific=meaningful.replace(category,' ').trim()||meaningful;
  const words=[...segments.segment(specific)].filter(p=>p.isWordLike&&p.segment.length>=2).map(p=>p.segment);
  const place=specific.match(/(?:^|[在到去从\s])([\u4e00-\u9fff]{2,7}?(?:水库|公园|河|湖|湾|塘|路|店|站|区))(?=水|用|的|有|钓|鱼|\s|$)/u)?.[1];
  const narrow=place||(/^[\p{L}\d.]{2,8}$/u.test(specific)&&specific!==q?specific:'');
  const keys=place?[place]:words.length?words:narrow?[narrow]:[];
  const strong=!!(place||narrow||/^[a-z][a-z0-9_.-]+$/u.test(q));
  const identifier=specific.match(/[a-z][a-z0-9_.-]{1,}/u)?.[0];
  function relevant(text:string,anchors:string[]=[]){
    if(!keys.length)return true;
    const body=normalize([text,...anchors].join(' '));
    if(place)return body.includes(place);
    if(identifier&&!body.includes(identifier))return false;
    if(strong&&narrow&&narrow.length<=4&&!identifier)return body.includes(narrow);
    if(keys.some(k=>body.includes(k)))return true;
    if(anchors.some(a=>a.length>=2&&q.includes(normalize(a))))return true;
    return !strong&&!anchors.length;
  }
  function fact(f:StoredMemoryFact){
    if(f.scope.kind!=='group'||f.stable||f.attribute.startsWith('legacy:'))return true;
    return relevant([f.attribute,f.value,f.source.quote,...f.topics].join(' '),f.observation?.anchors);
  }
  return {fact,relevant};
}

// Group only explicitly linked evidence within one scope and one authority.
// Keep each contributor's ID for delivery revalidation and each source for audit.
export function combineObservations<T extends StoredMemoryFact>(rows:T[]):T[]{
  const indices=new Map<string,number>(),out:T[]=[];
  for(const f of rows){
    const token=f.observation?.episode;
    // Do not infer a shared episode from a repeated field, nickname or day alone.
    if(!token||f.assertion!=='fact'||f.sources.some(s=>s.speakerId!==f.subjectId)){out.push(f);continue;}
    const key=JSON.stringify([f.scope.kind,f.scope.id,f.subjectId,token,f.observation?.mode,f.validTo,
      (f as T&{authority?:{use:string}}).authority?.use]);
    const idx=indices.get(key);
    if(idx===undefined){indices.set(key,out.length);out.push(f);continue;}
    const first=out[idx];
    const sources=[...first.sources,...f.sources].sort((a,b)=>a.at.localeCompare(b.at));
    const ids=[...new Set([...(first.mergedIds??[first.id]),f.id])];
    const [older,newer]=first.source.at<=f.source.at?[first,f]:[f,first];
    out[idx]={...newer,attribute:[...new Set([older.attribute,newer.attribute])].join('、'),
      value:[...new Set([older.value,newer.value])].join('。'),sources,evidenceCount:sources.length,mergedIds:ids};
  }
  return out;
}
