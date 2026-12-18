import {withdrawnPhotos} from './memory-read-corrections.js';
import {existsSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import {DATA_DIR} from './constants.js';
import {appearanceSettings,attributeOf} from './memory-changes.js';
import {fingerprint,slotOf} from './memory-revisions.js';
import {createMemoryView} from './memory-view.js';
import {createMemoryFactStore} from './memory-fact-store.js';
import {createMemoryEventStore} from './memory-events.js';
import {publicRoleFact} from './memory-audience.js';
import type {AppearanceClaim,AppearanceSource,CharacterAppearance} from './character-appearance.js';
import {MEDIA_ROOT,loadCatalog,eligiblePortrait,verifiedAsset,type CatalogCandidate} from './media-catalog.js';
import type {ImageCaptureMoment} from './image-composition.js';

// Only the internal role writer can own this scope. Never use a person or
// room resolved from the character's display name as a substitute.
const actor='character:ruanruan';
const scope={kind:'private' as const,id:actor};
type Dimension='color'|'style';
const fields={color:'hair_color',style:'hair_style'};
export type AppearanceInput={
  accountId:string;directory?:string;mediaRoot?:string;
  captureMoment?:ImageCaptureMoment;recreatedAt?:string;
};
export type PhotoProof={assetId:string;version:string};
export function appearanceView(input:AppearanceInput) {
  const directory=input.directory??DATA_DIR;
  const settings=appearanceSettings(input.accountId,directory);
  if(!settings)return;
  const at=input.recreatedAt;
  if(input.captureMoment==='recreated'){
    if(typeof at!=='string'||!/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(Z|[+-]\d\d:\d\d)$/u.test(at)||!Number.isFinite(Date.parse(at))||Date.parse(at)>Date.now())
      throw Error('Historical appearance requires an explicit past instant');
  }else if(at!==undefined)throw Error('A current photo cannot override time');
  for(const domain of ['facts','events']){
    if(!existsSync(join(directory,'memory-'+domain+'.sqlite3')))throw Error('Appearance store unavailable');
  }
  const policy={...settings,scope,actor,readOnly:true};
  const events=createMemoryEventStore(directory,policy);
  const reader=createMemoryView(policy,createMemoryFactStore(directory,policy),events,()=>[]);
  const result=reader.lookup({persona:'ruanruan',scope,subject:actor,query:'',fields:Object.values(fields),purpose:at?'history':'current',at});
  const file=join(directory,'providers','appearance-corrections.json');
  const invalid=new Set<string>();
  if(existsSync(file)){
    const records=JSON.parse(readFileSync(file,'utf8')).records;
    if(!Array.isArray(records))throw Error('Invalid appearance corrections');
    for(const row of records){
      if(![actor,input.accountId].includes(row.accountId))continue;
      for(const ref of row.invalidates)for(const dim of ref.dimensions)invalid.add(ref.sourceId+':'+dim);
    }
  }
  const sources:AppearanceSource[]=[];
  const versions:unknown[]=[];
  function dimension(dim:Dimension):AppearanceClaim|null {
    const key=fields[dim];
    if(result.pending.some(r=>r.target===slotOf(actor,key)&&r.kind==='conflict'))throw Error('Appearance under correction');
    const matches=result.facts.filter(row=>{
      const field=attributeOf(policy,row.attribute);
      return field.single && field.key===key &&
        publicRoleFact(row,'internal_role',!!at) && row.sources.some(s=>s.speakerId===actor) &&
        !invalid.has('fact:'+row.id+':'+dim);
    });
    if(matches.length>1)throw Error('Appearance needs resolution');
    const f=matches[0];
    if(!f)return null;
    if(!f.value.trim()||f.value.length>64)throw Error('Invalid appearance claim');
    // A structured projection of a life event is only as authoritative as
    // the exact completed event version it references. Never parse titles.
    const source=f.sources.find(s=>s.speakerId===actor)!;
    if(source.messageId.startsWith('event:')){
      const [,id,revision,...rest]=source.messageId.split(':');
      const event=events.get(id,scope);
      if(rest.length||!event||event.state!=='completed'||String(event.revision)!==revision||
        event.participants.length!==1||event.participants[0]!==actor||
        !event.sources.some(s=>s.speakerId===actor&&s.quote.includes(f.value))||
        Date.parse(event.happenedAt)>Date.parse(f.validFrom)||
        invalid.has('event:'+id+':'+dim))throw Error('Appearance event changed');
      versions.push([id,revision]);
    }
    const sourceId='fact:'+f.id;
    versions.push([key,f.id,f.revision,f.validFrom,f.validTo,f.value]);
    // A prompt or preview never receives the full quotation or private context.
    sources.push({id:sourceId,at:f.validFrom,kind:'current_self_fact',text:f.attribute+' '+f.value,
      quote:f.value,subject:'阮阮',invalidFor:[dim==='style'?'color':'style']});
    return {sourceId,value:f.value,quote:f.value};
  }
  const hairColor=dimension('color'),hairStyle=dimension('style');
  if(reader.snapshot().version!==result.version)throw Error('Appearance changed during read');
  const stamp=fingerprint([actor,input.accountId,at,versions,settings.attributes]);
  return {hairColor,hairStyle,sources,stamp};
}

export function photoPlan(input:AppearanceInput,scene:string,expected?:PhotoProof){
  const view=appearanceView(input);
  if(!view){
    if(expected)throw Error('Appearance verification disabled');
    return;
  }
  const root=input.mediaRoot??MEDIA_ROOT;
  const claims=[view.hairColor,view.hairStyle].filter((x):x is AppearanceClaim=>!!x);
  if(!claims.length)throw Error('No confirmed role appearance');
  const withdrawn=withdrawnPhotos(input.directory??DATA_DIR);
  const candidates=loadCatalog(root,true).filter(asset=>eligiblePortrait(asset)&&!withdrawn.has(asset.asset_id)).map(asset=>{
    const hair=asset.hair??'';
    const generated=asset.generated?.appearance;
    const score=generated?Number(!!view.hairColor&&view.hairColor.value===generated.hairColor?.value)+
      Number(!!view.hairStyle&&view.hairStyle.value===generated.hairStyle?.value):
      claims.filter(x=>hair.includes(x.value)).length;
    const portrait=/正面|近照|自拍|portrait|face/iu.test([asset.title,...asset.tags].join(' '));
    return {asset,score,portrait};
  }).sort((a,b)=>b.score-a.score||Number(b.portrait)-Number(a.portrait)||a.asset.asset_id.localeCompare(b.asset.asset_id));
  const chosen=expected?candidates.find(x=>x.asset.asset_id===expected.assetId):candidates[0];
  if(!chosen||!verifiedAsset(chosen.asset,root))throw Error('Unverified character photograph');
  const assetId=chosen.asset.asset_id;
  const version=fingerprint([view.stamp,assetId,chosen.asset.sha256,chosen.asset.file,chosen.asset.hair,chosen.asset.generated,scene]);
  if(expected && expected.version!==version)throw Error('Appearance or reference changed');
  const appearance:CharacterAppearance={hairColor:view.hairColor,hairStyle:view.hairStyle,scene,
    referenceAssetId:assetId,referenceMatch:chosen.score===claims.length?'matching':chosen.score?'partial':'identity_only',
    sourceFingerprint:view.stamp};
  return {appearance,proof:{assetId,version},sources:view.sources};
}

// Local preview only. It has no sender, draft writer, image runtime or model.
export function previewMomentsPhoto(input:AppearanceInput,scene:string,existing?:CatalogCandidate){
  const plan=photoPlan(input,scene);
  if(!plan)throw Error('Appearance preview disabled');
  const root=input.mediaRoot??MEDIA_ROOT;
  if(existing && (withdrawnPhotos(input.directory??DATA_DIR).has(existing.asset_id)||!eligiblePortrait(existing)||!verifiedAsset(existing,root)))throw Error('Unavailable material');
  return {published:false,phase:existing?(existing.generated?'generated':'historical'):'proposed',
    materialId:existing?.asset_id,reference:plan.proof.assetId,match:plan.appearance.referenceMatch,
    color:plan.appearance.hairColor?.value,style:plan.appearance.hairStyle?.value,version:plan.proof.version};
}
