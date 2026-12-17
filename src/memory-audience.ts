// Life is a separate owner. A scoped suggestion can be considered inside
// its original plan, but it never becomes a public character fact.
export type Origin={originScope?:string;originPlanId?:string;forgotten?:boolean};
type Audience={purpose:'life';scope?:string;plan?:string}|
  {purpose:'chat'|'proactive'|'appearance';scope?:string}|
  {purpose:'public'};
export function visibleOrigin(row:Origin,audience:Audience) {
  if(row.forgotten)return false;
  if(!row.originScope)return !row.originPlanId;
  if(audience.purpose==='public'||!audience.scope||audience.scope!==row.originScope)return false;
  if(audience.purpose==='life')return !!row.originPlanId&&row.originPlanId===audience.plan;
  return true;
}
export function lifeAudience(rows:Origin[]=[]):Audience {
  const anchor=rows.find(row=>row.originScope);
  const audience:Audience={purpose:'life',scope:anchor?.originScope,plan:anchor?.originPlanId};
  if(rows.some(row=>!visibleOrigin(row,audience)))throw Error('Invalid life memory audience');
  return audience;
}
export function publicRoleFact(row:{subjectId:string;assertion:string;status:string},namespace:'internal_role'|'member',historical=false){
  return namespace==='internal_role' && ['character:ruanruan','character:ruanruan_v1'].includes(row.subjectId) &&
    row.assertion==='fact' && (row.status==='active'||historical&&row.status==='superseded');
}
