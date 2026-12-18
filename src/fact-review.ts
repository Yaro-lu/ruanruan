export interface FactConflict { quote:string; source:string; fact:string }

export interface RoleConflict { quote:string; kind:'backstage_narration'|'internal_protocol' }

export const FACT_REVIEW_PROTOCOL = `正文的事实核对只针对明确的事实矛盾，保留生成模型决定的情绪、语气、关系态度、玩笑、反问和是否接话。数据库是帮助理解的参考资料，缺少记录、没有查到、暂时无法核实均不等于说错；普通聊天允许误会、记岔并在后续纠正。朋友、自己人等宽泛称呼和当下的关系表达不需要先由数据库确认。
退稿必须列出conflicts，每项包含quote（候选正文中的连续原句）、source（factBasis中对应事实的JSON Pointer，如/background或/mediaAction/phase）、fact（该字段中直接支持矛盾的连续原文或数值）。直接可见的图像事实可用/images/0等指向本轮实际附图，fact填写图中可见内容。只使用本轮仍有效的明确资料，新的明确更正优先于旧记忆；历史只证明曾经这样说过，不自动证明事情客观发生。资料不足或不能指出直接矛盾时pass。只纠正冲突的事实点，保留其余原话。
另行检查角色与后台边界：仅当正文自发切换成后台/写作者叙述或暴露内部指令协议时，用roleConflicts:[{quote:候选中的连续原句,kind:backstage_narration或internal_protocol}]退稿，此项不要求事实矛盾。明确技术提问、正常引用、谈论其他产品、普通玩笑不属于越界；按实际语义判断，不做关键词拦截，不补写身份解释。不以此审查语气、情绪或关系态度。`;

function sourceAt(value:unknown,pointer:string):unknown {
  if(!pointer.startsWith('/')||pointer.length>240)return;
  let current:any=value;
  for(const encoded of pointer.slice(1).split('/')){
    const key=encoded.replace(/~1/gu,'/').replace(/~0/gu,'~');
    if(!current||typeof current!=='object'||!Object.hasOwn(current,key))return;
    current=current[key];
  }
  return current;
}

// Missing records and stylistic objections alone cannot trigger a rewrite.
export function factualDecision<T extends {verdict:'pass'|'revise';issues:string[];conflicts?:unknown;roleConflicts?:unknown}>(
  decision:T,candidate:string,factBasis:unknown,invalid?:(reason:'quote'|'path'|'value')=>void):T {
  const reject=(reason:Parameters<NonNullable<typeof invalid>>[0])=>{invalid?.(reason);return false;};
  if(decision.verdict==='pass')return decision;
  const conflicts=Array.isArray(decision.conflicts)?decision.conflicts.slice(0,6).filter((item:any)=>{
    if(!item||typeof item.quote!=='string'||!item.quote.trim()||item.quote.length>800||!candidate.includes(item.quote)
      ||typeof item.source!=='string'||typeof item.fact!=='string'||!item.fact.trim()||item.fact.length>1000)return reject('quote');
    if(item.source==='/cal'||item.source.startsWith('/cal/'))return reject('path');
    const source=sourceAt(factBasis,item.source);
    if(source===undefined||source===null)return reject('path');
    if(item.source.startsWith('/evidence')) {
      // Disallow whole objects, technical IDs, stale source lists and nested quoted text.
      const path=/^\/evidence\/(0|[1-9]\d*)\/(at|day|speaker|speakerName|text|subjectName|value|validFrom|validTo|title|detail|state|scheduledAt)$/.exec(item.source);
      if(!path || typeof source!=='string')return reject('path');
      const row = sourceAt(factBasis, '/evidence/' + path[1]) as {kind?:string;state?:string};
      const fields = row.kind === 'message' ? ['at','day','speaker','speakerName','text']
        : row.kind === 'fact' ? ['subjectName','value','validFrom','validTo']
        : row.kind === 'event' ? ['state','title','scheduledAt',...(row.state==='planned'?[]:['detail'])] : [];
      if (!fields.includes(path[2])) return reject('path');
      const match=['text','detail','value','title'].includes(path[2])?source.includes(item.fact):source===item.fact;
      return match||reject('value');
    }
    if(/^\/images\/\d+$/u.test(item.source))return typeof source==='string'&&!!source.trim();
    return (typeof source==='string'?source:JSON.stringify(source)).includes(item.fact)||reject('value');
  }):[];
  const roleConflicts=Array.isArray(decision.roleConflicts)?decision.roleConflicts.slice(0,3).filter((item:any)=>
    item && ['backstage_narration','internal_protocol'].includes(item.kind)
    && typeof item.quote==='string' && !!item.quote.trim() && item.quote.length<=800 && candidate.includes(item.quote)):[];
  const issues=[...conflicts.map((item:FactConflict)=>
    `只校正事实：“${item.quote}”与${item.source}中的“${item.fact}”直接矛盾，保留其余表达。`),
    ...roleConflicts.map((item:RoleConflict)=>`只修复角色边界（${item.kind}）：“${item.quote}”。移除自发后台叙述或内部协议，保留其他原话，不补写身份解释、运行说明或免责声明。`)];
  return issues.length?{...decision,conflicts,roleConflicts,issues}
    :{...decision,verdict:'pass',issues:[],conflicts:[],roleConflicts:[]};
}
