import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const root=mkdtempSync(join(tmpdir(),'rr-read-only-'));
process.env.WCB_DATA_DIR=root;
test.after(()=>rmSync(root,{recursive:true,force:true}));
const {createMemoryStore}=await import('../src/memory.js');
const {createConversationStore}=await import('../src/conversation.js');
const {createWechatTools}=await import('../src/wechat-tools.js');
const {historicalImageReference}=await import('../src/generated-images.js');
const {readCorrections}=await import('../src/memory-read-corrections.js');
const {searchMedia}=await import('../src/media-catalog.js');
const account='fixture', peer='peer', providers=join(root,'providers');
mkdirSync(providers);
writeFileSync(join(providers,'turn-evidence.json'),JSON.stringify({version:1,
  allWechat:{accountId:account,mode:'enforce',memoryRead:true,memoryWrite:true}}));
const file=join(providers,'memory-read-corrections.json');
function save(...rules:unknown[]){writeFileSync(file,JSON.stringify({version:1,rules}));}
const m=createMemoryStore(account), j=createConversationStore(account,peer);
const {store,scope,ownSubject:subject}=m.factContext;
const start=Date.now()-86400000;
function message(id:string,text:string,out=false){
  const msg=j.record(out?'out':'in',{message_id:id,item_list:[{type:1,text_item:{text}}]},start,undefined,'companion');
  const actual=j.byIds([msg])[0];
  const sha256=createHash('sha256').update(actual.text).digest('hex');
  const source={messageId:msg,at:new Date(start).toISOString(),speakerId:subject,quote:text};
  return {source,binding:{id,message:msg,at:start,sha256,account,peer,scope}};
}
const plan=message('plan','想去爬雪山');
const saved=store.upsert({scope,subjectId:subject,attribute:'计划',value:'爬雪山',recordedAt:plan.source.at,source:plan.source,assertion:'plan'}).fact!;
const until=new Date(start+3600000).toISOString();
const end={...plan.binding,kind:'endPlan',until,facts:[{id:saved.id,revision:saved.revision,subject}]};
const query=async(query:string,includeHistory:boolean,at?:string)=>await createWechatTools(account,peer)
  .call('memory_recall',{query,includeHistory,at}) as any;

test('plan deadline is a reversible projection, including dated tools and leases',async()=>{
  save();
  const version=m.consistency(peer)!.version;
  assert.equal(m.selectFacts([saved]).length,1);
  save(end);
  assert.notEqual(m.consistency(peer)!.version,version);
  assert.deepEqual(m.selectFacts([saved]),[]);
  assert.deepEqual((await query('爬雪山',false)).facts,[]);
  const past=await query('爬雪山',true);
  assert.equal(past.facts[0].validTo,until);
  assert.equal(past.facts[0].authority.use,'history');
  assert.ok(past.messages.some((r:any)=>r.id===plan.binding.message));
  assert.equal((await query('爬雪山',true,new Date(start+60000).toISOString())).facts[0].authority.use,'plan');
  assert.deepEqual((await query('爬雪山',true,until)).facts,[]);
  assert.equal(store.get(saved.id,{scope})?.validTo,undefined);
  save();
  assert.equal(m.consistency(peer)!.version,version);
  assert.equal(m.selectFacts([saved]).length,1);
});

test('related utterances expire independently by source digest, without removing their neighbors',async()=>{
  const next=message('later','明天再去爬雪山');
  const other=message('other','雪山旁边的小镇');
  save({...end,related:[next.binding,{...other.binding,sha256:'0'.repeat(64)}]});
  const current=m.exclusions(false);
  assert.ok(current.hidden(next.binding.message));
  assert.ok(!current.hidden(other.binding.message));
  assert.ok(!m.exclusions(true).hidden(next.binding.message));
  const past=await query('雪山',true);
  assert.ok(past.messages.some((r:any)=>r.id===next.binding.message));
  save();
  assert.ok(!m.exclusions(false).hidden(next.binding.message));
});

test('scope, original text, subject and revision must all match',()=>{
  for(const rule of [{...end,sha256:'0'.repeat(64)},{...end,scope:{...scope,id:'other'}},
    {...end,account:'other'},{...end,at:start+1}]){
    save(rule);
    assert.equal(m.selectFacts([saved]).length,1);
  }
  save(end);
  assert.equal(m.selectFacts([{...saved,revision:saved.revision+1}]).length,1);
  assert.equal(m.selectFacts([{...saved,subjectId:'other',sources:[{...saved.source,speakerId:'other'}],
    source:{...saved.source,speakerId:'other'}}]).length,1);
  assert.equal(readCorrections(root,scope,account,start).blocked.length,0);
});

test('wrong assignments are hidden in both history and current results, original speaker and unrelated fact survive',async()=>{
  const row=message('wrong','计划去蓝湖公园 散步');
  const facts=['行程','去处','活动'].map(attribute=>store.upsert({scope,subjectId:subject,attribute,
    value:'蓝湖公园',source:row.source,assertion:'fact'}).fact!);
  const rule={...row.binding,kind:'misattributed',note:'old',
    facts:facts.slice(0,2).map(f=>({id:f.id,revision:f.revision,subject}))};
  save(end,rule);
  const mask=m.exclusions(false);
  assert.equal(mask.note({id:'old',source:row.source,updatedAt:row.source.at}),false);
  assert.equal(mask.note({id:'old',source:{...row.source,messageId:'in:independent'},updatedAt:row.source.at}),true);
  assert.deepEqual(m.selectFacts(facts),[facts[2]]);
  for(const history of [true,false]){
    const result=await query('蓝湖公园',history);
    assert.ok(result.messages.some((x:any)=>x.id===row.binding.message));
    assert.deepEqual(result.facts.map((x:any)=>x.id),[facts[2].id]);
  }
  save(end);
  assert.equal(m.selectFacts([...facts,saved]).length,3);
});

test('withdrawal leaves neighboring chat intact, history carries only a neutral marker, and catalog skips the asset',async()=>{
  const row=message('portrait','红色围巾的旧照片',true);
  const neighbor=message('neighbor','红色围巾旁边有一棵树');
  const rule={...row.binding,kind:'withdrawPhoto',asset:'rr_image_1'};
  const index=m.semantic(peer);index.refresh();
  const search=async()=> (await index.search('红色围巾',{force:true})).hits.filter(r=>r.id.startsWith('chat:'));
  save(rule,end);
  const chunks=await search();
  assert.ok(chunks.some(d=>d.sourceIds.includes(neighbor.binding.message)));
  assert.doesNotMatch(JSON.stringify(chunks),/旧照片/);
  assert.equal(m.exclusions(false).hidden(row.binding.message),true);
  const past=await query('红色围巾',true);
  assert.match(JSON.stringify(past),/画面描述已纠正/);
  assert.doesNotMatch(JSON.stringify(past),/旧照片/);
  mkdirSync(join(root,'图片'));
  const media_assets=[1,2].map(n=>({asset_id:'rr_image_'+n,kind:'image',title:'自拍',file:'图片/'+n+'.jpg',tags:[],character_id:'ruanruan_v1'}));
  for(const a of media_assets)writeFileSync(join(root,a.file),'unit test');
  writeFileSync(join(root,'素材索引.json'),JSON.stringify({media_assets}));
  assert.equal(historicalImageReference(root,{directory:root}).asset_id,'rr_image_2');
  assert.throws(()=>historicalImageReference(root,{directory:root,assetId:rule.asset}));
  assert.equal(searchMedia('自拍',account,{kind:'image'},root,root).totalCount,1);
  save(end);
  assert.match(JSON.stringify(await search()),/旧照片/);
  assert.equal(historicalImageReference(root,{directory:root,assetId:rule.asset}).asset_id,rule.asset);
  assert.equal(m.selectFacts([saved]).length,0);
});
