import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync,writeFileSync,statSync,copyFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
const root=mkdtempSync(join(tmpdir(),'rr-gender-'));
process.env.WCB_DATA_DIR=root;
test.after(()=>rmSync(root,{force:true,recursive:true}));
const {observeGender,contactGender,clearGender,selfGender}=await import('../src/contact-gender.js');
const {createMemoryStore}=await import('../src/memory.js');
const {loadPersonaSnapshot,loadCharacterBackground,DEFAULT_PROMPT_DIRECTORY}=await import('../src/persona.js');
const {structuredInstructions}=await import('../src/structured-turn.js');
const {assembleEntryPrompt}=await import('../src/prompt.js');
const {createDesktopStore}=await import('../src/desktop/store.js');
const {databaseSourceId}=await import('../src/desktop/database-proof.js');

test('only self statements, including explicit correction, are usable',()=>{
  for(const s of ['有人说我是女生','“我是女生”','如果我是男的','我是女生吗','我是男朋友','我是女生的哥哥','我是女的？','叫我姐姐','我是女装大佬','我不是男生','性别不明','我女朋友','他是男的','我是女生的朋友','我是女生，开玩笑的'])
    assert.equal(selfGender(s),undefined,s);
  for(const s of ['我是女的','@阮阮\u2005我是女生啦','我是女生啦 刚说的是我哥','我不是男的，我是女的','性别：女','我其实是女孩子','我是女生，你记错了'])assert.equal(selfGender(s),'女',s);
  assert.equal(selfGender('我不是女的 我是男生'),'男');
});

test('isolated by identity and audience, reset and forgetting suppress stale records',()=>{
  const get=(id='x',where='private')=>contactGender(root,id,where);
  const set=(text:string,sequence:number,at=300)=>observeGender(root,'x','private',{profile:'男',text,at,sequence});
  set('你好',1); assert.equal(get(),'男');
  set('我是女生',2); set('你好',3); set('我是男的',4,200);
  assert.equal(get(),'女');assert.equal(get('y'),undefined);assert.equal(get('x','a@chatroom'),undefined);
  set('请忘记我的性别',5);set('你好',6);set('我是男的',4);
  assert.equal(get(),undefined);
  set('我是女的',7);assert.equal(get(),'女');
  clearGender(root,'private','x');assert.equal(get(),undefined);
  assert.equal(statSync(join(root,'people','contact-gender.sqlite3')).mode&0o777,0o600);
});

test('verified fresh desktop input updates the correct speaker before relationship assembly',()=>{
  const database={accountDirectory:'wxid_self_abcd',selfUsername:'wxid_self',ownerUsername:'wxid_owner'};
  const config={version:1 as const,enabled:true,multiUser:true,accountId:'desktop-test',ownerPeerId:'owner',
    contacts:[{peerId:'owner',username:database.ownerUsername,kind:'private' as const,uiLabel:'小鱼',identityNote:'fixture',profile:{gender:'男' as const}},
    {peerId:'room',username:'room@chatroom',kind:'group' as const,uiLabel:'群',identityNote:'fixture',
    members:[{username:'wxid_owner',name:'小鱼'},{username:'bob',name:'小鱼'}]}],
    exchangeDirectory:join(root,'exchange'),identityDirectory:root,queueDirectory:join(root,'queue'),database};
  const q=createDesktopStore(config);
  const send=(i:number,text:string,group=false,who='wxid_owner',ref=false)=>{
    const db={...database,conversationUsername:group?'room@chatroom':database.ownerUsername,
      senderUsername:who,shard:'message/message_0.db',localId:i,serverId:String(500+i),createdAt:1700000000000+i,messageType:ref?49:1,text};
    return q.incoming({peerId:group?'room':'owner',uiLabel:group?'群':'小鱼',text,sourceMessageId:databaseSourceId(db),database:db});
  };
  const read=(actorId='wxid_owner',audience='private')=>createMemoryStore('subject',root,{accountId:config.accountId,actorId,audience}).relationshipContext().gender;
  const proof={...database,senderUsername:'wxid_owner',shard:'message/message_0.db',localId:90,serverId:'990',createdAt:1700000000000,messageType:1,text:'我是女生'};
  const valid={peerId:'owner',uiLabel:'小鱼',text:proof.text,sourceMessageId:databaseSourceId(proof),database:proof};
  assert.throws(()=>q.incomingBatch([valid,{...valid,text:'tampered'}]));
  assert.equal(read(),undefined);
  send(1,'你好');assert.equal(read(),'男');
  send(2,'我是女生');assert.equal(read(),'女');
  send(3,'我是男的',false,'wxid_owner',true);assert.equal(read(),'女');
  assert.equal(send(2,'我是女生').duplicate,true);
  send(4,'我是男生',true);send(5,'我是女的',true,'bob');
  assert.equal(read('wxid_owner','room@chatroom'),'男');assert.equal(read('bob','room@chatroom'),'女');
  assert.equal(read(),'女');assert.equal(read('bob'),undefined);
});

test('updated background reaches generation, review and life once, independent of legacy output',()=>{
  for(const name of ['GENERATE.md','REVIEW.md','PROFILE.md'])copyFileSync(join(DEFAULT_PROMPT_DIRECTORY,'versions','V2',name),join(root,name));
  const first=loadPersonaSnapshot(true,root)!;
  const path=join(root,'PROFILE.md');
  writeFileSync(path,readFileSync(path,'utf8').replace('荧光绿长发','黑色短发').replace('常扎高马尾','留齐耳短发'));
  const p=loadPersonaSnapshot(true,root)!;
  assert.notEqual(first.fingerprint,p.fingerprint);
  assert.equal(p.characterFacts,loadCharacterBackground(root));
  assert(p.characterFacts?.includes('黑色短发')&&first.characterFacts?.includes('荧光绿'));
  const entry=assembleEntryPrompt(p,{kind:'manual',reason:'test',options:{}},[],false);
  const s=structuredInstructions(entry.developerInstructions);
  assert.equal(s.match(/黑色短发/g)?.length,1);
  assert(!/荧光绿|高马尾|一面墙|6000|ASSET:|RUANRUAN_BREAK|自己和对方|按第六节|imageRequestId|stance\.sharing/.test(s));
  assert(s.includes('私聊里，双方默认已成年、知道是虚构交流'));
  assert.equal(s.match(/本轮最终输出格式/g)?.length,1);
  assert.equal(s.match(/^### \d+\./gm)?.length,14);
  assert(entry.developerInstructions.includes('内部接续协议'));
});

test('generation and independent review see the same current speaker without copying the relationship',async()=>{
  const {runConversationTurn}=await import('../src/chat-retry.js');
  const {hasCharacterApproval}=await import('../src/character-review.js');
  const person={accountId:'desktop-test',actorId:'review-contact',audience:'private'};
  const memory=createMemoryStore('review-fixture',root,person);
  const id=memory.relationshipContext('p').person!.id;
  observeGender(root,id,'private',{text:'我是女生',at:500,sequence:1});
  const persona=loadPersonaSnapshot(true,DEFAULT_PROMPT_DIRECTORY)!;
  const entry=assembleEntryPrompt(persona,{kind:'manual',reason:'fixture',options:{}},[],false);
  const result=await runConversationTurn({...entry,personaContext:persona,cwd:root,mode:'plan',profile:'companion',
    prompt:'今天吃啥',conversation:{accountId:'review-fixture',peerId:'p',person}},
    {state:'idle',workingDirectory:root,memoryVersion:1,companionVersion:6},memory,()=>{},async call=>{
      if(call.profile==='companion'){
        assert.match(call.prompt,/"gender":"女"/);
        return {replyText:'想吃面\n<<<RUANRUAN_STATE>>>{}',commands:[],fileChanges:[]};
      }
      const data=JSON.parse(call.prompt.slice(call.prompt.indexOf('\n')+1,call.prompt.lastIndexOf('\n')));
      assert.equal(data.factBasis.speakerGender,'女');
      assert.equal(data.context.facts.state.interaction,undefined);
      return {replyText:'{"verdict":"pass","issues":[]}',commands:[],fileChanges:[]};
    });
  assert.ok(hasCharacterApproval(result));
});

test('explicit corrections beat defaults and a denial never implies the opposite',()=>{
  const id='correction',read=()=>contactGender(root,id,'private');
  for(const t of ['你叫错了，我是女生','别叫我兄弟了，我是女的','我是女生，别叫我大哥','@阮阮 我是女生','本人女'])
    assert.equal(selfGender(t),'女',t);
  for(const t of ['本人女朋友','你叫错了，我是女生吗','别叫我大哥','他以为我是男的','别人说我是女的','我不是男生'])
    assert.equal(selfGender(t),undefined,t);
  const send=(sequence:number,text:string)=>observeGender(root,id,'private',{profile:'男',text,sequence,at:999});
  send(1,'你好');assert.equal(read(),'男');
  send(2,'@阮阮 我不是男的');assert.equal(read(),undefined);
  send(3,'你好');assert.equal(read(),undefined);
  send(4,'别叫我兄弟了，我是女生');assert.equal(read(),'女');
  send(5,'我不是男生');assert.equal(read(),'女');
  send(6,'请删掉我的性别');send(7,'你好');assert.equal(read(),undefined);
});

test('private Moments hints stay private, profile takes precedence, corrections and forgetting survive sync',async()=>{
  const {syncDesktopIdentities,desktopIdentityAccount}=await import('../src/desktop/identity.js');
  const config:import('../src/desktop/config.js').DesktopConfig={
    version:1,enabled:true,accountId:'desktop-seed',ownerPeerId:'owner',identityDirectory:root,
    database:{accountDirectory:'fixture',ownerUsername:'abc',selfUsername:'self'},
    exchangeDirectory:join(root,'exchange'),queueDirectory:join(root,'queue'),
    contacts:[{kind:'private',peerId:'owner',username:'abc',actorUsername:'abc',uiLabel:'test',identityNote:'fixture',
      profile:{gender:'女',genderSource:'moments'}},
      {kind:'group',peerId:'room',username:'other@chatroom',uiLabel:'room',identityNote:'fixture',
        members:[{username:'abc',name:'test',profile:{gender:'男'}}]}]};
  const store=syncDesktopIdentities(config);
  const id=store.get(desktopIdentityAccount(config,'abc'))!.id;
  const read=()=>contactGender(root,id,'private');
  assert.equal(read(),'女');
  observeGender(root,id,'other@chatroom',{profile:'女',source:'moments',at:1,sequence:1});
  assert.equal(contactGender(root,id,'other@chatroom'),undefined);
  config.contacts[0].profile={gender:'男'};
  syncDesktopIdentities(config);assert.equal(read(),'男');
  observeGender(root,id,'private',{profile:'女',source:'moments',at:Date.now()+999,sequence:5});
  assert.equal(read(),'男');
  observeGender(root,id,'private',{text:'我是女生',at:1,sequence:2});
  syncDesktopIdentities(config);assert.equal(read(),'女');
  observeGender(root,id,'private',{text:'忘记我的性别',at:2,sequence:3});
  syncDesktopIdentities(config);assert.equal(read(),undefined);
  config.contacts[0].profile={gender:'女',genderSource:'moments'};
  syncDesktopIdentities(config);assert.equal(read(),undefined);
});
