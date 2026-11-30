import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import sharp from 'sharp';
import { loadCatalog, catalogFile, searchMedia, recordMediaSent } from '../src/media-catalog.js';
import { createWechatTools } from '../src/wechat-tools.js';
import { createMemeClient, memeFile } from '../src/memecub.js';
import { loadSceneReferences, searchSceneReferences } from '../src/scene-references.js';
import { createGeneratedImageQueue, generateCharacterImage, type ImageTask } from '../src/generated-images.js';
import { resolveCharacterMedia } from '../src/character-media.js';
import {createHash} from 'node:crypto';
import type {runAppServerCodex} from '../src/codex/app-server.js';

const imageConfig = { enabled: true, model: 'gpt-image-2.5-flare', size: '768x1024', quality: 'low' as const, dailyLimit: 2 };
async function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'local-character-media-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const folder of ['图片','卡通形象/表情','杂货店/竖版','基础设定','providers']) mkdirSync(join(root,folder), { recursive: true });
  const png = await sharp({ create: { width: 24, height: 24, channels: 3, background: 'white' } }).png().toBuffer();
  const jpg = await sharp(png).jpeg().toBuffer();
  writeFileSync(join(root,'图片/self.jpg'),jpg); writeFileSync(join(root,'卡通形象/表情/shy.png'),png);
  for (const name of ['三视图','ruanruan_expression_sheet_16grid']) writeFileSync(join(root,'基础设定',name+'.png'),png);
  const reaction = { asset_id: 'rr_image_9001', kind: 'image', file: '卡通形象/表情/shy.png', title: '阮阮Q版·害羞',
    tags: ['害羞','Q版','表情包'], purpose: 'reaction', character_id: 'ruanruan_v1' };
  const photo = { asset_id: 'rr_image_0001', kind: 'image', file: '图片/self.jpg', title: '普通生活照', tags: ['居家'], character_id: 'ruanruan_v1' };
  const references = ['morning','afternoon'].map(time => ({ reference_id: `rr_scene_grocery_checkout_${time}_portrait`, kind: 'scene_reference',
    file: `杂货店/竖版/checkout_${time}.jpg`, title: `杂货店收银台${time}`, description: '木色柜台与小黄鸭', area: 'checkout', time_of_day: time,
    orientation: 'portrait', location_aliases: ['杂货店','收银台'], tags: ['杂货店','收银台',time === 'morning' ? '早上' : '下午'] }));
  for (const ref of references) writeFileSync(join(root,ref.file),jpg);
  writeFileSync(join(root,'素材索引.json'),JSON.stringify({ media_assets: [photo,reaction], references }));
  writeFileSync(join(root,'providers/image-generation.json'),JSON.stringify(imageConfig));
  writeFileSync(join(root,'providers/openai-embeddings.json'),JSON.stringify({ apiKey: 'synthetic-test-key', baseUrl: 'https://api.openai.com/v1', model: 'text-embedding-3-small' }));
  return { root, png, jpg, reaction, references };
}

test('local Q reactions use the existing meme tool without provider requests and stay outside the ordinary photo search', async t => {
  const f = await fixture(t); t.mock.method(globalThis,'fetch',async () => { throw new Error('No live provider requests in this test'); });
  const host = createWechatTools('a','owner',{ directory: f.root, memoryRoot: f.root, mediaRoot: f.root });
  assert.ok(host.specs.some(spec => spec.name === 'meme_search'));
  const result = await host.call('meme_search',{ query: '害羞' }) as any;
  assert.equal(result.source,'local_character_reactions'); assert.equal(result.candidates[0].subject.relation,'expression');
  assert.equal(result.candidates[0].purpose,'reaction'); assert.equal(result.candidates[0].file,undefined);
  const local = host.candidates[0]; assert.equal(local.repeatAllowed,true);
  assert.equal(memeFile(local,f.root,f.root),catalogFile(local,f.root));
  const client = createMemeClient(f.root,{ mediaRoot: f.root });
  try { assert.deepEqual(readFileSync(await client.download(local,join(f.root,'delivery'))),f.png); }
  finally { await client.close(); }
  assert.equal(loadCatalog(f.root).length,2);
  assert.deepEqual(searchMedia('','a',{},f.root,f.root).candidates.map(a => a.asset_id),['rr_image_0001']);
  recordMediaSent('a','sent-sticker',local.asset_id,'害羞',f.root,f.root);
  assert.equal(searchMedia('害羞','a',{ purpose:'reaction',allowRepeat:true },f.root,f.root).candidates[0].asset_id,local.asset_id);
});

test('scene references match the store area and time, remain reference-only, and survive the proposal confirmation path', async t => {
  const f = await fixture(t), id = 'rr_scene_grocery_checkout_afternoon_portrait';
  assert.equal(loadSceneReferences(f.root).length,2);
  assert.equal(searchSceneReferences('下午在杂货店收银台',{ size:'768x1024' },f.root)[0].reference_id,id);
  assert.equal(searchSceneReferences('在家里看电视',{},f.root).length,0);
  assert.equal(searchMedia('杂货店','a',{},f.root,f.root).candidates.length,0);
  const host = createWechatTools('a','owner',{ directory:f.root,memoryRoot:f.root,mediaRoot:f.root });
  const found = await host.call('character_scene',{ query:'下午杂货店收银台',allowGeneration:true,
    scene:'下午站在杂货店收银台后，穿针织衫，歪头看镜头',caption:'等下给你看' }) as any;
  assert.equal(found.status,'generation_proposed'); assert.equal(found.sceneReference.referenceId,id);
  assert.equal(host.imageRequests[0].sceneReferenceId,id); assert.equal(host.candidates.length,0);
  const confirmed = resolveCharacterMedia({ replyText:'等下给你看看',imageRequests:host.imageRequests,characterUpdate:{ imageRequestId:found.requestId } });
  assert.equal(confirmed.generation?.sceneReferenceId,id);
  await assert.rejects(host.call('character_scene',{ query:'杂货店',sceneReferenceId:'rr_scene_missing' }),/不存在/);
});

test('image requests use historical character photographs and optional store images, without either withdrawn sheet', async t => {
  const f = await fixture(t), requests: FormData[] = [];
  const fakeRequest = (async (_url, init) => {
    requests.push(init!.body as FormData);
    return new Response(JSON.stringify({ data:[{ b64_json:Buffer.concat([f.jpg,Buffer.alloc(1000)]).toString('base64') }] }),{ status:200 });
  }) as typeof fetch;
  const base = { accountId:'a',peerId:'owner',modeRevision:0,inputSeq:1,at:Date.now(),status:'generating' as const };
  const storeTask: ImageTask = { ...base,id:'shop-test',proposal:{ id:'proposal',query:'下午杂货店收银台',scene:'下午在杂货店收银台后理货',caption:'',
    sceneReferenceId:'rr_scene_grocery_checkout_afternoon_portrait' } };
  const output = await generateCharacterImage(storeTask,imageConfig,{ directory:f.root,mediaRoot:f.root,request:fakeRequest });
  const images = requests[0].getAll('image[]') as File[];
  assert.equal(images.length,2); assert.deepEqual(Buffer.from(await images[1].arrayBuffer()),f.jpg);
  assert.deepEqual(Buffer.from(await images[0].arrayBuffer()),readFileSync(join(f.root,'基础设定/运行参考/历史人物/rr_image_0001.jpg')));
  assert.match(String(requests[0].get('prompt')),/actual spatial layout/);
  assert.match(String(requests[0].get('prompt')),/second image is the established/);
  assert.doesNotMatch(String(requests[0].get('prompt')),/three-view|expression sheet|third image/);
  assert.match(String(requests[0].get('prompt')),/previous photograph/);
  assert.match(String(requests[0].get('prompt')),/captureMoment=now; cameraMode=auto/);
  assert.match(String(requests[0].get('prompt')),/prefer a handheld front-camera selfie/);
  assert.match(String(requests[0].get('prompt')),/not a mandatory viewpoint/);
  assert.equal(output.asset.generated?.referenceAssetId,'rr_image_0001');
  assert.equal(output.asset.scene_reference_id,storeTask.proposal.sceneReferenceId);
  assert.equal(searchMedia('杂货店','a',{ sceneReferenceId:storeTask.proposal.sceneReferenceId },f.root,f.root).candidates[0].asset_id,output.asset.asset_id);
  await generateCharacterImage({ ...base,id:'home-test',proposal:{ id:'home',query:'居家',scene:'在家坐在沙发上看书',caption:'' } },imageConfig,
    { directory:f.root,mediaRoot:f.root,request:fakeRequest });
  assert.equal(requests[1].getAll('image[]').length,1);
});

test('unavailable historical photos prevent generation promises without falling back to either sheet',async t=>{
 const f=await fixture(t);unlinkSync(join(f.root,'图片/self.jpg'));
 t.mock.method(globalThis,'fetch',async()=>{throw Error('Preflight must not call a provider');});
 const host=createWechatTools('a','owner',{directory:f.root,memoryRoot:f.root,mediaRoot:f.root});
 const result=await host.call('character_scene',{query:'下午杂货店收银台',allowGeneration:true,
  scene:'下午在收银台后',caption:'看看'}) as any;
 assert.equal(result.status,'generation_unavailable');assert.equal(host.imageRequests.length,0);
});

test('reference paths outside the store directory are not usable as composition inputs', async t => {
  const f = await fixture(t), outside = join(f.root,'outside.jpg'); writeFileSync(outside,f.jpg);
  const data = JSON.parse(readFileSync(join(f.root,'素材索引.json'),'utf8'));
  data.references[0].file='outside.jpg'; writeFileSync(join(f.root,'素材索引.json'),JSON.stringify(data));
  assert.equal(loadSceneReferences(f.root).length,1);
  assert.throws(() => searchSceneReferences('杂货店',{ referenceId:f.references[0].reference_id },f.root),/不存在/);
});

test('image provider errors retain a bounded error code without logging the provider body',async t=>{
 const f=await fixture(t);
 const task:ImageTask={id:'rejected',accountId:'a',peerId:'owner',modeRevision:0,inputSeq:1,at:Date.now(),status:'generating',
  proposal:{id:'proposal',query:'居家',scene:'在家看书',caption:''}};
 await assert.rejects(generateCharacterImage(task,imageConfig,{directory:f.root,mediaRoot:f.root,
  request:(async()=>new Response(JSON.stringify({error:{code:'insufficient_quota',message:'private provider details'}}),{status:429})) as typeof fetch}),
  error=>error instanceof Error&&error.message==='Image API HTTP 429 (insufficient_quota)');
});

test('Codex provider needs no API credentials and indexes the native image for the existing delivery queue',async t=>{
 const f=await fixture(t);unlinkSync(join(f.root,'providers/openai-embeddings.json'));
 const task:ImageTask={id:'codex-native',accountId:'a',peerId:'owner',modeRevision:0,inputSeq:1,at:Date.now(),status:'generating',
  proposal:{id:'proposal',query:'居家',scene:'在家看书',caption:''}};
 const run:typeof runAppServerCodex=async options=>{
  assert.match(options.prompt,/captureMoment=now; cameraMode=auto/);
  assert.match(options.prompt,/prefer a handheld front-camera selfie/);
  assert.match(options.developerInstructions!,/持机方式/);
  const output=join(f.root,'native-output.png');writeFileSync(output,f.png);
  options.onEvent?.({type:'item.completed',item:{type:'image_generation',savedPath:output,generationId:'image-1',
   inputImages:options.images!.map(path=>({path,sha256:createHash('sha256').update(readFileSync(path)).digest('hex')}))}});
  return{replyText:'完成',commands:[],fileChanges:[]};
 };
 const result=await generateCharacterImage(task,{...imageConfig,provider:'codex',model:'gpt-6.1-sol'},
  {directory:f.root,mediaRoot:f.root,codexSocket:'fake.sock',codexRun:run,request:(async()=>{throw Error('API must not be called');}) as typeof fetch});
 assert.equal(result.asset.generated?.provider,'codex');assert.equal(result.asset.generated?.model,'codex-imagegen');
 assert.equal(result.asset.generated?.referenceAssetId,'rr_image_0001');assert.equal(result.asset.generated?.generationId,'image-1');
 assert.equal(result.asset.generated?.captureMoment,'now');assert.equal(result.asset.generated?.cameraMode,'auto');
 assert.equal((await sharp(catalogFile(result.asset,f.root)!).metadata()).format,'jpeg');
});

test('capture choices survive proposal confirmation, queue persistence and the isolated Codex image worker',async t=>{
 const cases=[
  {cameraMode:'selfie',captureMoment:'now',scene:'杂货店里停下理货，一手拿手机自拍',expected:/Use a handheld front-camera selfie/},
  {cameraMode:'mirror_selfie',captureMoment:'now',scene:'在家门口穿衣镜前拿手机拍照',expected:/Use the requested mirror selfie/},
  {cameraMode:'rear_camera',captureMoment:'now',scene:'在杂货店里给对方看货架上刚摆好的杯子',expected:/own rear-phone-camera point of view/},
  {cameraMode:'timer',captureMoment:'now',scene:'手机放在店里收银台上定时拍，双手抱着纸箱',expected:/phone resting on a stable surface/},
  {cameraMode:'other_person',captureMoment:'now',scene:'小林帮忙从柜台外侧拍一张收银时的照片',expected:/explicitly chosen photo taken by another person/},
  {cameraMode:'auto',captureMoment:'recreated',scene:'重现去年在家整理书架的旧照片',expected:/do not force a present-day selfie/},
 ] as const;
 for(const [i,choice] of cases.entries()){
  const f=await fixture(t);
  const host=createWechatTools('a','owner',{directory:f.root,memoryRoot:f.root,mediaRoot:f.root});
  const response=await host.call('character_scene',{query:`没有现成素材的特定画面${i}`,kind:'image',allowGeneration:true,
   scene:choice.scene,caption:'',captureMoment:choice.captureMoment,cameraMode:choice.cameraMode}) as any;
  assert.equal(response.status,'generation_proposed');assert.equal(response.cameraMode,choice.cameraMode);
  const selected=resolveCharacterMedia({replyText:'给你看看',imageRequests:host.imageRequests,characterUpdate:{imageRequestId:response.requestId}});
  const q=createGeneratedImageQueue(f.root),id=`camera-${i}`,config={...imageConfig,dailyLimit:20,provider:'codex' as const,model:'gpt-6.1-sol'};
  assert.equal(q.enqueue({id,proposal:selected.generation!,accountId:'a',peerId:'owner',modeRevision:0,inputSeq:1,at:Date.now()},config),true);
  const queued=q.list().find(task=>task.id===id)!;
  assert.equal(queued.proposal.captureMoment,choice.captureMoment);assert.equal(queued.proposal.cameraMode,choice.cameraMode);
  const run:typeof runAppServerCodex=async options=>{
   assert.match(options.prompt,new RegExp(`captureMoment=${choice.captureMoment}; cameraMode=${choice.cameraMode}`));
   assert.match(options.prompt,choice.expected);
   if(choice.cameraMode!=='auto')assert.doesNotMatch(options.prompt,/prefer a handheld front-camera selfie/);
   const path=join(f.root,'camera-native.png');writeFileSync(path,f.png);
   options.onEvent?.({type:'item.completed',item:{type:'image_generation',savedPath:path,generationId:id,
    inputImages:options.images!.map(path=>({path,sha256:createHash('sha256').update(readFileSync(path)).digest('hex')}))}});
   return{replyText:'完成',commands:[],fileChanges:[]};
  };
  const generated=await q.processOne({canSend:()=>true,deliver:async()=>true,
   generate:task=>generateCharacterImage(task,config,{directory:f.root,mediaRoot:f.root,codexSocket:'fake.sock',codexRun:run,
    request:(async()=>{throw Error('API must not be called');}) as typeof fetch})});
  assert.equal(generated?.status,'sent');
  assert.equal(generated?.asset?.generated?.cameraMode,choice.cameraMode);
  assert.equal(generated?.asset?.generated?.captureMoment,choice.captureMoment);
 }
});

test('invalid camera choices are rejected before a generation proposal can be queued',async t=>{
 const f=await fixture(t),host=createWechatTools('a','owner',{directory:f.root,memoryRoot:f.root,mediaRoot:f.root});
 for(const args of [{cameraMode:'invisible_observer'},{captureMoment:'yesterday'}]){
  await assert.rejects(host.call('character_scene',{query:'新画面',allowGeneration:true,scene:'在家',caption:'',...args}),/拍摄/);
 }
 assert.equal(host.imageRequests.length,0);
});

test('API reactions are reachable even when local Q reactions match',async t=>{
 const f=await fixture(t);
 writeFileSync(join(f.root,'providers/memecub.json'),JSON.stringify({enabled:true,apiKey:'mb_fixture'}));
 let requests=0;
 t.mock.method(globalThis,'fetch',async()=>{requests++;return new Response(JSON.stringify({data:[
   {id:'shy-cat',url:'https://memecub.com/cat.png',title:'害羞猫猫'}]}));});
 const host=createWechatTools('a','owner',{directory:f.root,mediaRoot:f.root,memoryRoot:f.root});
 const local=await host.call('meme_search',{query:'害羞'}) as any;
 assert.equal(local.source,'local_character_reactions');assert.equal(requests,0);
 const api=await host.call('meme_search',{query:'害羞',source:'api'}) as any;
 assert.equal(requests,1);assert.equal(api.candidates[0].provenance.origin,'memecub');
 assert.equal(resolveCharacterMedia({replyText:`[[ASSET:${api.candidates[0].asset_id}]]`,mediaCandidates:host.candidates}).mediaAction.kind,'asset');
});

test('video tool recommendation survives marker resolution as a video',async t=>{
 const f=await fixture(t);mkdirSync(join(f.root,'视频'));writeFileSync(join(f.root,'视频/cat.mp4'),'fixture');
 const index=JSON.parse(readFileSync(join(f.root,'素材索引.json'),'utf8'));
 index.media_assets.push({asset_id:'rr_video_0001',kind:'video',file:'视频/cat.mp4',title:'抱猫',tags:['抱猫'],character_id:'ruanruan_v1'});
 writeFileSync(join(f.root,'素材索引.json'),JSON.stringify(index));
 const host=createWechatTools('a','owner',{directory:f.root,mediaRoot:f.root,memoryRoot:f.root});
 const result=await host.call('character_scene',{query:'随机',kind:'video',selection:'random'}) as any;
 assert.equal(result.recommendedAssetId,'rr_video_0001');assert.equal(result.candidates[0].kind,'video');
 const media=resolveCharacterMedia({replyText:`[[ASSET:${result.recommendedAssetId}]]`,mediaCandidates:host.candidates});
 assert.equal(media.mediaAction.kind,'asset');
 assert.equal(host.candidates.find(x=>x.asset_id===result.recommendedAssetId)!.kind,'video');
});
