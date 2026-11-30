import test from 'node:test';import assert from 'node:assert/strict';
import{mkdtempSync,rmSync,mkdirSync,writeFileSync,readFileSync,statSync}from'node:fs';import{join}from'node:path';import{tmpdir}from'node:os';
import{createGeneratedImageQueue,prepareImageReferences,historicalImageReference,pendingImageContext,imageGenerationAvailable}from'../src/generated-images.js';
import{createMediaState}from'../src/media-state.js';
const config={enabled:true,model:'gpt-image-2.5-flare',size:'768x1024',quality:'low' as const,dailyLimit:2};
function fixture(t:any){const dir=mkdtempSync(join(tmpdir(),'image-queue-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));return{dir,q:createGeneratedImageQueue(dir)};}
const task=(id:string)=>({id,accountId:'a',peerId:'p',modeRevision:1,inputSeq:3,at:Date.now(),proposal:{id:'r',query:'居家',scene:'穿针织开衫坐着',caption:'歇会儿。'}});
const asset={asset_id:'rr_image_123',kind:'image' as const,file:'图片/example.jpg',title:'测试',tags:['居家']};
test('generation runs once, enqueue is idempotent and daily budget is persisted',async t=>{
 const {q}=fixture(t);assert.equal(q.enqueue(task('1'),config),true);assert.equal(q.enqueue(task('1'),config),true);
 assert.equal(q.enqueue(task('2'),config),true);assert.equal(q.enqueue(task('3'),config),false);
 let calls=0,sends=0;const callbacks={canSend:()=>true,generate:async()=>{calls++;return{asset,elapsedMs:1};},deliver:async()=>{sends++;return true;}};
 await Promise.all([q.processOne(callbacks),q.processOne(callbacks)]);assert.equal(calls,1);assert.equal(sends,1);
 assert.equal(q.list().find(r=>r.id==='1')?.status,'sent');
});
test('a mode switch during generation suppresses late delivery',async t=>{
 const {q}=fixture(t);q.enqueue(task('1'),config);let current=true,sends=0;
 const result=await q.processOne({canSend:()=>current,generate:async()=>{current=false;return{asset,elapsedMs:1};},deliver:async()=>{sends++;return true;}});
 assert.equal(sends,0);assert.equal(result?.status,'cancelled');assert.ok(result?.asset,'completed image stays available for later library search');
});
test('a failed image does not retry charges or block a later text/task',async t=>{
 const {q}=fixture(t);q.enqueue(task('1'),config);let calls=0;
 const callbacks={canSend:()=>true,generate:async()=>{calls++;throw Error('Image API HTTP 403');},deliver:async()=>{throw Error('must not send');}};
 await q.processOne(callbacks);await q.processOne(callbacks);assert.equal(calls,1);assert.equal(q.list()[0].status,'failed');
});
test('one explicit retry is allowed for a confirmed 429, while quota failures and ambiguous calls stay failed',async t=>{
 const {q}=fixture(t);q.enqueue(task('1'),config);q.enqueue(task('2'),config);let calls=0,sends=0;
 await q.processOne({canSend:()=>true,generate:async()=>{calls++;throw Error('Image API HTTP 429');},deliver:async()=>true});
 assert.equal(q.retryRejected('1','a','wrong-peer'),false);assert.equal(q.retryRejected('1','a','p'),true);
 assert.equal(q.retryRejected('1','a','p'),false);
 await q.processOne({canSend:()=>true,generate:async()=>{calls++;return{asset,elapsedMs:1};},deliver:async()=>{sends++;return true;}});
 assert.equal(calls,2);assert.equal(sends,1);assert.equal(q.retryRejected('1','a','p'),false);
 await q.processOne({canSend:()=>true,generate:async()=>{throw Error('Image API HTTP 429 (credit_balance_exhausted)');},deliver:async()=>true});
 assert.equal(q.retryRejected('2','a','p'),false);
});
test('ordinary new text waits for the turn while explicit cancellation prevents delivery',async t=>{
 const {dir,q}=fixture(t);q.enqueue(task('1'),config);let idle=false,calls=0,sends=0;
 const callbacks={canSend:()=>true,canDeliver:()=>idle,generate:async()=>{calls++;return{asset,elapsedMs:1};},deliver:async()=>{sends++;return true;}};
 assert.equal((await q.processOne(callbacks))?.status,'ready');
 assert.equal(calls,1);assert.equal(sends,0);
 assert.equal(pendingImageContext('a','p',dir)[0].status,'ready');assert.equal(pendingImageContext('a','other',dir).length,0);
 idle=true;assert.equal((await q.processOne(callbacks))?.status,'sent');assert.equal(calls,1);assert.equal(sends,1);
 q.enqueue(task('2'),config);
 assert.equal(imageGenerationAvailable(config,dir),false);
 const cancelled=await q.processOne({...callbacks,generate:async()=>{assert.equal(q.cancel('2','a','wrong-peer'),false);q.cancel('2','a','p');return{asset,elapsedMs:1};}});
 assert.equal(cancelled?.status,'cancelled');assert.equal(sends,1);
});
test('a cancelled transport does not claim the photograph was sent',async t=>{
 const {q}=fixture(t);q.enqueue(task('1'),config);
 const result=await q.processOne({canSend:()=>true,generate:async()=>({asset,elapsedMs:1}),deliver:async()=>false});
 assert.equal(result?.status,'cancelled');
});
test('an explicit provider switch resumes only the rejected image and preserves the old failure',async t=>{
 const {q}=fixture(t);q.enqueue(task('1'),config);
 await q.processOne({canSend:()=>true,generate:async()=>{throw Error('Image API HTTP 429 (credit_balance_exhausted)');},deliver:async()=>true});
 assert.equal(q.resumeWithProvider('1','a','p',config),false);
 const next={...config,provider:'codex' as const,model:'gpt-6.1-sol'};
 assert.equal(q.resumeWithProvider('1','a','wrong-peer',next),false);
 assert.equal(q.resumeWithProvider('1','a','p',next,{now:Date.now()+1000,imageOnly:true}),true);
 assert.equal(q.resumeWithProvider('1','a','p',next),false);
 const resumed=q.list()[0];assert.equal(resumed.provider,'codex');assert.equal(resumed.status,'queued');
 assert.equal(resumed.proposal.caption,'');assert.match(resumed.previousFailure!.error,/credit_balance_exhausted/);
 assert.equal(resumed.previousFailure!.caption,'歇会儿。');
 await q.processOne({canSend:()=>true,generate:async()=>{throw Error('Codex did not confirm one generated image');},deliver:async()=>true});
 assert.equal(q.resumeWithProvider('1','a','p',next),false);
 assert.equal(q.resumeWithProvider('1','a','p',{...next,codexRuntimeSocket:'/separate-runtime.sock'},{runtimeRepaired:true,imageOnly:true}),true);
 const repaired=q.list()[0];assert.equal(repaired.runtimeRepairCount,1);assert.match(repaired.previousFailure!.error,/credit_balance_exhausted/);
});
async function photoFixture(t:any){
 const f=fixture(t),sharp=(await import('sharp')).default;mkdirSync(join(f.dir,'图片'));
 const original=await sharp({create:{width:1600,height:1000,channels:3,background:'white'}}).png().toBuffer();
 const photo={asset_id:'rr_image_1',kind:'image',character_id:'ruanruan_v1',file:'图片/history.png',title:'历史人物近照',tags:['近照']};
 writeFileSync(join(f.dir,photo.file),original);writeFileSync(join(f.dir,'素材索引.json'),JSON.stringify({media_assets:[photo]}));
 return {...f,sharp,original,photo};
}
test('historical photograph preparation preserves the source and refreshes changed or corrupt prepared bytes',async t=>{
 const f=await photoFixture(t),[first]=await prepareImageReferences(f.dir),timestamp=statSync(first).mtimeMs;
 assert.equal((await f.sharp(first).metadata()).width,1280);
 await prepareImageReferences(f.dir);assert.equal(statSync(first).mtimeMs,timestamp);
 assert.deepEqual(readFileSync(join(f.dir,f.photo.file)),f.original);
 writeFileSync(join(f.dir,f.photo.file),await f.sharp({create:{width:1600,height:1000,channels:3,background:'blue'}}).png().toBuffer());
 await prepareImageReferences(f.dir);assert.notEqual(statSync(first).mtimeMs,timestamp);
 writeFileSync(first,'corrupt cache');await prepareImageReferences(f.dir);assert.equal((await f.sharp(first).metadata()).format,'jpeg');
});
test('the most recently confirmed historical photograph supplies identity only for its owning conversation',async t=>{
 const f=await photoFixture(t),second={...f.photo,asset_id:'rr_image_2',file:'图片/second.png'};
 writeFileSync(join(f.dir,second.file),f.original);writeFileSync(join(f.dir,'素材索引.json'),JSON.stringify({media_assets:[f.photo,second]}));
 assert.equal(historicalImageReference(f.dir).asset_id,second.asset_id);
 createMediaState('owner',f.dir).confirm('first',{assetId:f.photo.asset_id,contentHash:'',sourceGroup:f.photo.asset_id},100);
 assert.equal(historicalImageReference(f.dir,{accountId:'owner',directory:f.dir}).asset_id,f.photo.asset_id);
 assert.equal(historicalImageReference(f.dir,{accountId:'other',directory:f.dir}).asset_id,second.asset_id);
});
test('both withdrawn sheets and their prepared caches stay unused, even when present',async t=>{
 const f=await photoFixture(t),folder=join(f.dir,'基础设定');mkdirSync(join(folder,'运行参考'),{recursive:true});
 for(const name of ['三视图','ruanruan_expression_sheet_16grid']){
  writeFileSync(join(folder,name+'.png'),'withdrawn original');writeFileSync(join(folder,'运行参考',name+'.jpg'),'withdrawn cache');
 }
 const paths=await prepareImageReferences(f.dir);assert.equal(paths.length,1);assert.match(paths[0],/历史人物\/rr_image_1\.jpg$/);
 for(const name of ['三视图','ruanruan_expression_sheet_16grid'])assert.equal(readFileSync(join(folder,'运行参考',name+'.jpg'),'utf8'),'withdrawn cache');
 writeFileSync(join(f.dir,'素材索引.json'),JSON.stringify({media_assets:[]}));
 await assert.rejects(prepareImageReferences(f.dir),/Historical character photograph unavailable/);
});
