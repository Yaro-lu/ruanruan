import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import sharp from 'sharp';
import {appearanceSources,resolveCharacterAppearance,type AppearanceSource} from '../src/character-appearance.js';
import {generateCharacterImage} from '../src/generated-images.js';
import {createMediaState} from '../src/media-state.js';
import {createConversationStore} from '../src/conversation.js';
import type {runAppServerCodex} from '../src/codex/app-server.js';

function fixture(t:any){
 const root=mkdtempSync(join(tmpdir(),'appearance-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const directory=join(root,'memory',createHash('sha256').update('a').digest('hex').slice(0,16));mkdirSync(directory,{recursive:true});
 const save=(notes:any[],forgotten:any[]=[])=>writeFileSync(join(directory,'memory.json'),JSON.stringify({version:1,notes,forgotten,recent:[],handoff:''}));
 const note=(id:string,text:string,quote=text)=>({id,kind:'character',text,updatedAt:'2026-01-01T00:00:00Z',source:{messageId:id,at:'2026-01-01T00:00:00Z',speaker:'assistant',quote}});
 return {root,save,note};
}
test('appearance evidence respects deleted memory, expiry, dialogue identity and excludes photo metadata',t=>{
 const f=fixture(t);f.save([f.note('hair','刚染蓝黑色'),f.note('forgot','剪短了'),
  {...f.note('expired','染红了'),expiresAt:'2026-01-02T00:00:00Z'},{...f.note('user','我的头发是粉色'),kind:'fact'}],[{id:'forgot',text:'剪短了',at:'2026-02-01T00:00:00Z'}]);
 const journal=createConversationStore('a','p',f.root);
 journal.record('out',{client_id:'own',item_list:[{type:1,text_item:{text:'我刚剪成齐耳短发了'}}]},Date.parse('2026-02-02T00:00:00Z'),undefined,'companion');
 journal.record('in',{message_id:'other',item_list:[{type:1,text_item:{text:'我染粉色头发了'}}]},Date.parse('2026-02-03T00:00:00Z'),undefined,'companion');
 journal.record('out',{client_id:'image',item_list:[],local_media:{description:'红色长发',asset_id:'rr_image_99'}},Date.parse('2026-02-04T00:00:00Z'),undefined,'companion');
 const rows=appearanceSources({accountId:'a',peerId:'p',directory:f.root,now:Date.parse('2026-02-05T00:00:00Z')});
 assert.deepEqual(rows.map(row=>row.id),['chat:in:other','chat:out:own','note:hair']);
 assert.equal(rows[0].kind,'other_person_dialogue');assert.equal(rows[1].subject,'阮阮');
});

test('a deleted or incorrect photo summary cannot establish a haircut without the original statement',async t=>{
 const f=fixture(t),source:AppearanceSource={id:'note:hair',at:'2026-01-01T00:00:00Z',kind:'character_memory',
  text:'发了荧光绿短发自拍',quote:'喏，就这绿，晃眼吧'};
 const photos=[{asset_id:'rr_image_1',kind:'image' as const,file:'one.jpg',title:'近照',tags:['绿发']}];
 const fake:typeof runAppServerCodex=async()=>({replyText:JSON.stringify({hairColor:null,
  hairStyle:{value:'短发',sourceId:source.id,quote:'短发'},referenceAssetId:'rr_image_1',referenceMatch:'matching',scene:'短发'}),commands:[],fileChanges:[]});
 await assert.rejects(resolveCharacterAppearance({sources:[source],photos,scene:'原场景',cwd:f.root,socket:'fake',model:'gpt-6.1-sol'},fake),/evidence/);
 const quoteOnly:typeof runAppServerCodex=async()=>({replyText:JSON.stringify({hairColor:null,
  hairStyle:{value:'短发',sourceId:source.id,quote:'这绿'},referenceAssetId:'rr_image_1',referenceMatch:'matching',scene:'短发'}),commands:[],fileChanges:[]});
 await assert.rejects(resolveCharacterAppearance({sources:[source],photos,scene:'原场景',cwd:f.root,socket:'fake',model:'gpt-6.1-sol'},quoteOnly),/evidence/);
});

test('owner retractions block only old evidence, allowing a later real haircut under the same note ID',async t=>{
 const f=fixture(t);f.save([f.note('hair','短狼尾','我这短狼尾')]);
 mkdirSync(join(f.root,'providers'),{recursive:true});
 writeFileSync(join(f.root,'providers/appearance-corrections.json'),JSON.stringify({records:[{accountId:'a',id:'withdraw',at:'2026-02-01T00:00:00Z',
  text:'短狼尾照片是错误的，不作为剪发依据',quote:'这张短狼尾是错误的',invalidates:[{sourceId:'note:hair',dimensions:['style']}]}]}));
 let sources=appearanceSources({accountId:'a',directory:f.root,now:Date.parse('2026-03-01T00:00:00Z')});
 assert.deepEqual(sources.find(row=>row.id==='note:hair')?.invalidFor,['style']);
 const photos=[{asset_id:'rr_image_1',kind:'image' as const,file:'one.jpg',title:'正面',tags:[]}];
 const run:typeof runAppServerCodex=async()=>({replyText:JSON.stringify({hairColor:null,hairStyle:{value:'短狼尾',sourceId:'note:hair',quote:'我这短狼尾'},
  referenceAssetId:'rr_image_1',referenceMatch:'identity_only',scene:'短狼尾'}),commands:[],fileChanges:[]});
 await assert.rejects(resolveCharacterAppearance({sources,photos,scene:'原场景',cwd:f.root,socket:'fake',model:'gpt-6.1-sol'},run),/evidence/);
 f.save([{...f.note('hair','今天确实剪短了','今天确实剪短了'),source:{messageId:'later',at:'2026-02-02T00:00:00Z',quote:'今天确实剪短了'}}]);
 sources=appearanceSources({accountId:'a',directory:f.root,now:Date.parse('2026-03-01T00:00:00Z')});
 assert.equal(sources.find(row=>row.id==='note:hair')?.invalidFor,undefined);
});

test('memory-selected references and a later haircut override a recently sent long-haired image through generation',async t=>{
 const f=fixture(t);mkdirSync(join(f.root,'图片'),{recursive:true});
 const png=await sharp({create:{width:32,height:32,channels:3,background:'blue'}}).png().toBuffer();
 const photos=[{asset_id:'rr_image_1',kind:'image',file:'图片/blue.jpg',title:'蓝黑长发近照',tags:['蓝黑色','长发'],hair:'蓝黑色长发',character_id:'ruanruan_v1'},
  {asset_id:'rr_image_2',kind:'image',file:'图片/green.jpg',title:'绿发马尾',tags:['绿色','长马尾'],hair:'绿色长马尾',character_id:'ruanruan_v1'}];
 for(const photo of photos)writeFileSync(join(f.root,photo.file),png);
 writeFileSync(join(f.root,'素材索引.json'),JSON.stringify({media_assets:photos}));
 createMediaState('a',f.root).confirm('recent',{assetId:'rr_image_2',contentHash:'',sourceGroup:'rr_image_2'},Date.now());
 const config={enabled:true,provider:'codex' as const,model:'gpt-6.1-sol',size:'768x1024',quality:'low' as const,dailyLimit:6};
 let phase=0,resolutions=0,images=0;
 const run:typeof runAppServerCodex=async options=>{
  assert.equal(options.ephemeral,true);
  if(!options.images?.length){
   resolutions++;assert.equal(options.threadConfig?.['features.image_generation'],false);
   const material=JSON.parse(options.prompt);assert.ok(material.sources.some((row:any)=>row.id==='note:color'));
   if(phase)assert.ok(material.sources.some((row:any)=>row.id==='note:cut'),'new memory is re-read, not hidden by the previously generated image');
   return {replyText:JSON.stringify({hairColor:{value:'蓝黑色',sourceId:'note:color',quote:'刚染成蓝黑色了'},
    hairStyle:phase?{value:'齐耳短发',sourceId:'note:cut',quote:'刚剪成齐耳短发了'}:null,
    referenceAssetId:'rr_image_1',referenceMatch:phase?'partial':'matching',scene:phase?'在家，蓝黑色齐耳短发':'在家，蓝黑色长发'}),commands:[],fileChanges:[]};
  }
  images++;assert.match(options.images[0],/rr_image_1\.jpg$/);assert.match(options.prompt,/Authoritative CURRENT appearance/);
  assert.doesNotMatch(options.prompt,/Scene:.*绿色长马尾/);
  if(phase)assert.match(options.prompt,/齐耳短发/);
  const output=join(f.root,'native.png');writeFileSync(output,png);
  options.onEvent?.({type:'item.completed',item:{type:'image_generation',savedPath:output,generationId:'generation-'+phase,
   inputImages:options.images.map(path=>({path,sha256:createHash('sha256').update(readFileSync(path)).digest('hex')}))}});
  return{replyText:'完成',commands:[],fileChanges:[]};
 };
 const base={accountId:'a',peerId:'p',inputSeq:1,modeRevision:0,at:Date.now(),status:'generating' as const,
  proposal:{id:'proposal',query:'居家',scene:'在家，绿色长马尾',caption:''}};
 f.save([f.note('color','阮阮刚染成蓝黑色了','刚染成蓝黑色了')]);
 const first=await generateCharacterImage({...base,id:'before-cut'},config,{directory:f.root,mediaRoot:f.root,codexSocket:'fake',codexRun:run});
 assert.equal(first.asset.generated?.referenceAssetId,'rr_image_1');assert.equal(first.asset.generated?.appearance?.hairColor?.value,'蓝黑色');
 phase=1;f.save([f.note('color','阮阮刚染成蓝黑色了','刚染成蓝黑色了'),f.note('cut','阮阮刚剪成齐耳短发了','刚剪成齐耳短发了')]);
 const second=await generateCharacterImage({...base,id:'after-cut'},config,{directory:f.root,mediaRoot:f.root,codexSocket:'fake',codexRun:run});
 assert.equal(second.asset.hair,'蓝黑色；齐耳短发');assert.equal(second.asset.description,'在家，蓝黑色齐耳短发');
 assert.equal(resolutions,2);assert.equal(images,2);
});
