import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdirSync,mkdtempSync,rmSync,writeFileSync,readdirSync,readFileSync} from 'node:fs';
import {createMemoryFactStore} from '../src/memory-fact-store.js';
import {createMemoryEventStore} from '../src/memory-events.js';
import {appearanceView,photoPlan,previewMomentsPhoto} from '../src/appearance-view.js';
import {appearanceSources} from '../src/character-appearance.js';
import {loadCatalog,verifiedAsset,type CatalogCandidate} from '../src/media-catalog.js';
import {createGeneratedImageQueue,currentImageTask,type ImageTask} from '../src/generated-images.js';
import {imageCompositionPrompt} from '../src/image-composition.js';
import {createWechatTools} from '../src/wechat-tools.js';

const day=(n:number)=>new Date(Date.UTC(2026,0,n)).toISOString();
const actor='character:ruanruan',scope={kind:'private' as const,id:actor};
function fixture(t:TestContext){
  const dir=mkdtempSync(join(tmpdir(),'role-media-'));
  const old=process.env.WCB_MEMORY_REVISIONS_FILE;
  t.after(()=>{
    if(old)process.env.WCB_MEMORY_REVISIONS_FILE=old;else delete process.env.WCB_MEMORY_REVISIONS_FILE;
    rmSync(dir,{recursive:true,force:true});
  });
  const attributes=[{key:'hair_color',names:['发色'],single:true},{key:'hair_style',names:['发型'],single:true}];
  const input={accountId:'a',directory:dir,mediaRoot:dir};
  const file=join(dir,'profile.json');
  writeFileSync(file,JSON.stringify({version:1,rules:[{account:'a',directory:dir,attributes}]}));
  process.env.WCB_MEMORY_REVISIONS_FILE=file;
  const policy={scope,actor,attributes};
  const store=createMemoryFactStore(dir,policy);
  store.migrateRevisions();
  createMemoryEventStore(dir,policy).migrateRevisions();
  const add=(n:number,attribute:string,value:string,assertion:'fact'|'plan'='fact')=>
    store.upsert({scope,subjectId:actor,attribute,value,assertion,source:{quote:'evidence '+value,speakerId:actor,
      at:day(n),messageId:'m-'+n+attribute}}).fact!;
  add(1,'发色','黑色');add(1,'发型','长发');
  mkdirSync(join(dir,'图片'));mkdirSync(join(dir,'providers'));
  const photos:CatalogCandidate[]=['黑色长发','绿色长发','绿色短发','绿色短发','绿色长发','绿色长发'].map((hair,i)=>{
    const file='图片/'+i+'.jpg',bytes=Buffer.from('stand-in-'+i);
    writeFileSync(join(dir,file),bytes);
    return {asset_id:'rr_image_'+(i+1),kind:'image',file,character_id:'ruanruan_v1',tags:[],
      title:['旧照片','正面','已撤销','后来的短发','三视图','表情参考'][i],hair,
      sha256:createHash('sha256').update(bytes).digest('hex')};
  });
  const save=()=>writeFileSync(join(dir,'素材索引.json'),JSON.stringify({
    media_assets:photos,retired_media_assets:[{asset_id:photos[2].asset_id,sha256:photos[2].sha256}]}));
  save();
  const scene='在柜台自拍';
  const plan=()=>photoPlan(input,scene)!;
  const task=():ImageTask=>({accountId:'a',peerId:'p',id:'case',inputSeq:1,at:Date.now(),
    modeRevision:0,status:'queued',proposal:{id:'chosen',query:'test',caption:'',scene,cameraMode:'selfie',proof:plan().proof}});
  return {input,dir,add,store,photos,save,scene,plan,task};
}
test('D02 T10 independent dimensions, historical scope, same-name member and revoked material',t=>{
  const f=fixture(t);
  f.add(2,'发色','绿色','plan');
  assert.equal(f.plan().proof.assetId,'rr_image_1');
  f.add(3,'发色','绿色');
  assert.equal(f.plan().proof.assetId,'rr_image_2');
  const member=createMemoryFactStore(f.dir);
  member.upsert({scope:{kind:'group',id:'other'},subjectName:'阮阮',subjectId:'member',attribute:'发型',value:'错误造型',
    source:{speakerId:'member',messageId:'other',at:day(4),quote:'错误造型'}});
  assert.equal(appearanceSources(f.input).length,2);
  assert.doesNotMatch(JSON.stringify(appearanceSources(f.input)),/错误造型|evidence/);
  f.add(6,'发型','短发');
  assert.equal(f.plan().proof.assetId,'rr_image_4');
  const history=(n:number)=>photoPlan({...f.input,captureMoment:'recreated',recreatedAt:day(n)},f.scene)!;
  assert.equal(history(2).proof.assetId,'rr_image_1');
  assert.equal(history(5).proof.assetId,'rr_image_2');
  assert.equal(history(7).appearance.hairColor?.value,'绿色');
  assert.throws(()=>photoPlan({...f.input,captureMoment:'recreated'},f.scene),/instant/);
  assert.throws(()=>photoPlan({...f.input,recreatedAt:day(5)},f.scene),/override/);
  assert.equal(verifiedAsset(f.photos[2],f.dir),false);
  assert.equal(verifiedAsset(f.photos[4],f.dir),false);
  assert.equal(verifiedAsset(f.photos[5],f.dir),false);
});
test('D02 T13 correction and erasure invalidate prior proofs and historical references',t=>{
  const f=fixture(t),task=f.task();
  const ref=appearanceView(f.input)!.hairColor!.sourceId;
  writeFileSync(join(f.dir,'providers','appearance-corrections.json'),
    JSON.stringify({records:[{accountId:'a',invalidates:[{sourceId:ref,dimensions:['color']}]}]}));
  assert.equal(currentImageTask(task,f.dir,f.dir),false);
  assert.equal(f.plan().appearance.hairColor,null);
  f.store.forget({scope,subjectIds:[actor],attributes:['发型']});
  assert.throws(f.plan,/confirmed/);
  assert.throws(()=>photoPlan({...f.input,captureMoment:'recreated',recreatedAt:day(4)},f.scene),/confirmed/);
});
test('D02 T18 read-only moments preview and identity tampering do not publish or silently switch material',t=>{
  const f=fixture(t);
  const files=()=>readdirSync(f.dir,{recursive:true,encoding:'utf8'}).filter(n=>!n.endsWith('-shm')&&!n.endsWith('-wal'));
  const before=files(),db=join(f.dir,'memory-facts.sqlite3'),bytes=readFileSync(db);
  const proposed=previewMomentsPhoto(f.input,f.scene);
  assert.deepEqual([proposed.phase,proposed.published,proposed.reference],['proposed',false,'rr_image_1']);
  assert.equal(previewMomentsPhoto(f.input,f.scene,f.photos[0]).phase,'historical');
  assert.throws(()=>previewMomentsPhoto(f.input,f.scene,f.photos[2]));
  assert.deepEqual(files(),before);assert.deepEqual(readFileSync(db),bytes);
  assert.match(imageCompositionPrompt({cameraMode:'selfie'}),/front-camera/);
  assert.match(imageCompositionPrompt({cameraMode:'other_person'}),/another person/);
  const t1=f.task();
  writeFileSync(join(f.dir,f.photos[0].file),'changed');
  assert.equal(currentImageTask(t1,f.dir,f.dir),false);
  rmSync(join(f.dir,f.photos[0].file));
  assert.equal(currentImageTask(t1,f.dir,f.dir),false);
  assert.equal(loadCatalog(f.dir,true).some(x=>x.asset_id==='rr_image_1'),false);
});
test('D02 T13 queue checks before generation, after completion and after restart before handoff',async t=>{
  const f=fixture(t);
  const queue=()=>createGeneratedImageQueue(f.dir,f.dir);
  const config={enabled:true,model:'gpt-image-1',size:'768x1024',quality:'low' as const,dailyLimit:8};
  let runs=0,sends=0;
  const worker={canSend:()=>true,canDeliver:()=>false,generate:async(task:ImageTask)=>{
    runs++;
    const plan=f.plan();
    const file='图片/result-'+task.id+'.jpg',bytes=Buffer.from(task.id);
    writeFileSync(join(f.dir,file),bytes);
    const asset={...f.photos[3],asset_id:'rr_image_'+(100+runs),file,
      sha256:createHash('sha256').update(bytes).digest('hex'),generated:{model:'test',at:1,appearance:plan.appearance,referenceAssetId:plan.proof.assetId}};
    f.photos.push(asset);f.save();
    if(task.id==='during')f.add(4,'发型','短发');
    return {asset,elapsedMs:1};
  },deliver:async()=>{sends++;return true;}};
  queue().enqueue(f.task(),config);
  f.add(3,'发色','绿色');
  assert.equal((await queue().processOne(worker))?.status,'cancelled');
  assert.equal(runs,0);
  queue().enqueue({...f.task(),id:'during'},config);
  assert.equal((await queue().processOne(worker))?.status,'cancelled');
  queue().enqueue({...f.task(),id:'ready'},config);
  const task=await queue().processOne(worker);
  assert.equal(task?.status,'ready');
  assert.equal(previewMomentsPhoto(f.input,f.scene,task!.asset).phase,'generated');
  f.add(5,'发色','蓝色');
  assert.equal((await queue().processOne({...worker,canDeliver:()=>true}))?.status,'cancelled');
  assert.deepEqual([runs,sends],[2,0]);
});


test('D02 T09 actual scene tool binds a past instant, never claims a proposal is delivered',async t=>{
  const f=fixture(t);
  f.add(3,'发色','绿色');
  writeFileSync(join(f.dir,'providers','image-generation.json'),JSON.stringify({
    enabled:true,provider:'codex',model:'gpt-6-luna',size:'768x1024',quality:'low',dailyLimit:8}));
  const host=createWechatTools('a','p',{directory:f.dir,mediaRoot:f.dir,memoryRoot:f.dir});
  const input={query:'一处没有素材的公园',kind:'image',allowGeneration:true,
    scene:'重现公园划船的样子',captureMoment:'recreated',cameraMode:'timer',caption:''};
  const denied=await host.call('character_scene',input) as any;
  assert.equal(denied.status,'generation_unavailable');
  assert.equal(host.imageRequests.length,0);
  const answer=await host.call('character_scene',{...input,recreatedAt:day(2)}) as any;
  assert.equal(answer.status,'generation_proposed');
  assert.equal(host.imageRequests[0].proof?.assetId,'rr_image_1');
  assert.equal(host.imageRequests[0].cameraMode,'timer');
  assert.equal(host.imageRequests[0].recreatedAt,day(2));
  assert.equal(JSON.stringify(answer).includes('evidence'),false);
  const task=f.task();
  assert.equal(currentImageTask({...task,proposal:host.imageRequests[0]},f.dir,f.dir),true);
  assert.equal(currentImageTask({...task,proposal:{...task.proposal,proof:undefined}},f.dir,f.dir),false);
  assert.equal(currentImageTask({...task,proposal:{...task.proposal,scene:'changed'}},f.dir,f.dir),false);
});

test('D02 T10 event projection cannot survive a withdrawn event or a nicknamed participant',t=>{
  const f=fixture(t);
  const events=createMemoryEventStore(f.dir);
  const source={messageId:'life',speakerId:actor,at:day(3),quote:'染成了紫色'};
  const event=events.apply(scope,{action:'create',title:'完成染发',detail:source.quote,
    state:'completed',participants:[actor],source,reinforce:false});
  f.store.upsert({scope,subjectId:actor,attribute:'发色',value:'紫色',
    source:{...source,messageId:'event:'+event.id+':'+event.revision}});
  const task=f.task();
  assert.equal(f.plan().appearance.hairColor?.value,'紫色');
  assert.equal(f.plan().appearance.referenceMatch,'partial');
  events.forget(event.id,scope);
  assert.throws(f.plan,/event changed/);
  assert.equal(currentImageTask(task,f.dir,f.dir),false);
});

test('D03 T10 role fields survive unrelated recent life records beyond the retrieval limit',t=>{
  const f=fixture(t);
  for(let i=2;i<135;i++)f.add(i,'other'+i,'neutral');
  const view=appearanceView(f.input)!;
  assert.equal(view.hairColor?.value,'黑色');
  assert.equal(view.hairStyle?.value,'长发');
  assert.equal(view.sources.length,2);
  assert.equal(f.plan().proof.assetId,'rr_image_1');
});
