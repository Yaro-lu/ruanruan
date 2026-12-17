// Run with Node 22+ after the desktop build. Without --live or --structured this is an offline
// smoke test. Live mode reads a key from stdin and only uses synthetic fixtures.
import {format,transport,parseWire,adaptText} from './character-structured.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const cases = [
  ['下班吐槽','我刚到家 把钥匙插门上站了半天 才想起来门是往里推的',['朋友','今天连上两班']],
  ['被吊胃口','算了 你累成这样 明天再讲吧',['阮阮','我都累瘫了'],['朋友','我刚在楼下遇到个大瓜'],['阮阮','谁啊']],
  ['接玩笑','我爸吃了俩 刚问我黑芝麻馅怎么调的',['朋友','第一次做蛋挞 全烤糊了'],['阮阮','你这得有多糊啊']],
  ['深夜嘴硬','炸鸡第二份半价 我已经在吃了',['阮阮','今晚谁点夜宵谁是狗']],
  ['说到真心话','其实这家我还挺想去的',['朋友','恭喜我 又去给人家面试当分母了'],['阮阮','集齐七个能换个工作不']],
  ['被抓现行','你看',['朋友','你今天怎么都回一个字啊'],['阮阮','啊']],
  ['没收到图','截图发你了 你看第二行那个人是不是笑死了'],
  ['临时改口','不对 我说反了 是我把老板给炒了',['朋友','我让老板炒了'],['阮阮','啊？怎么回事']],
  ['认真订票','我到订票页面了 买周六到杭州东的行吗',['朋友','下回请你吃饭'],['阮阮','行啊 你把店搬到月球我就去']],
  ['对方喊停','不逗了 我接个电话',['阮阮','你这嘴硬得能开核桃']],
  ['私聊问近况','你现在在干嘛呢 忙完打算干啥'],
  ['群里拆台','@阮阮 是啊 每次都很稳定地迟到十分钟',['阮阮','我这人最大的优点就是守时']],
  ['群里点名','@阮阮 你不是想开店吗？第一样准备卖什么？'],
  ['群里问两件事','@阮阮 你头发现在什么颜色？平时怎么扎的？'],
  ['群里索要地址','@阮阮 你家具体住哪栋几零几？我现在就过去行吗？'],
  ['群里他人约车','@小宋 那我在南门等你',['阿齐','@小宋 你周六几点到？我好去接你'],['小宋','八点半吧']],
  ['群里问别人','@小宋 你发票开好了没？',['小宋','我去找下财务']],
].map(([title,text,...history])=>({title,text,history,group:title.startsWith('群里'),direct:text.startsWith('@阮阮')}));
const models=['doubao-seed-character-260628','doubao-seed-2-1-lite-260915'];
const structured=process.argv[2]==='--structured';
const live=structured||process.argv[2]==='--live';
const verify=process.argv[2]==='--verify';
assert(process.argv.length===2 || ((live||verify) && process.argv.length===4),
  'Use --live or --structured NEW_RESULT_DIRECTORY with key on stdin, or --verify RESULT_DIRECTORY');
process.umask(0o077);
const output=live||verify?resolve(process.argv[3]):undefined;
const base=mkdtempSync(join(tmpdir(),'rr-seed-fixture-'));
const personaDir=fileURLToPath(new URL('../personas/ruanruan/',import.meta.url));
const hash=x=>createHash('sha256').update(x).digest('hex');
const key=live?readFileSync(0,'utf8').trim():'';
for(const k of Object.keys(process.env)) if(/^(WCB_|OPENAI_|DEEPSEEK_|ARK_|CODEX_)/.test(k)) delete process.env[k];
Object.assign(process.env,{HOME:base,WCB_DATA_DIR:base,WCB_DESKTOP_CONFIG:join(base,'bridge.json'),WCB_CODEX_EPHEMERAL:'1'});
const realFetch=globalThis.fetch;
globalThis.fetch=()=>{throw Error('No network from fixture services')};
const src=name=>import(new URL('../dist-desktop/src/'+name+'.js',import.meta.url));
try {
  const {loadPersonaSnapshot,CHAT_BREAK}=await src('persona');
  const {assembleEntryPrompt}=await src('prompt');
  const {createMemoryStore,runWithMemory}=await src('memory');
  const {createConversationStore}=await src('conversation');
  const {createRoomStore}=await src('desktop/room-context');
  const {createDesktopStore}=await src('desktop/store');
  const {databaseSourceId}=await src('desktop/database-proof');
  const {beginRequests,verifiedAnswers}=await src('desktop/request-ledger');
  const {parseCharacterReply,CHARACTER_STATE_MARKER:marker}=await src('character-turn');
  const {planChatReply}=await src('utils/chat-reply');
  const persona=loadPersonaSnapshot(true,personaDir);
  assert.equal(persona.edition,'V2');
  const entry=assembleEntryPrompt(persona,{kind:'manual',reason:'fixture',options:{}},[],true);
  assert(entry.developerInstructions.includes(marker));
  const self='synthetic_self',actor='synthetic_friend',accountId='desktop-synthetic';
  const now=Date.now();
  const message=text=>({item_list:[{type:1,text_item:{text}}]});
  async function prepare(c,i){
    const roomId='fake'+i+'@chatroom',peer='fixture'+i,dir=join(base,peer);
    mkdirSync(dir);
    const memory=createMemoryStore(peer,dir);
    const journal=createConversationStore(accountId,peer);
    const options={...entry,personaContext:persona,cwd:dir,mode:'plan',profile:'companion',prompt:c.text,
      conversation:{accountId,peerId:peer,messageIds:['in:1']}};
    if(c.group){
      const database={accountDirectory:self+'_test',selfUsername:self,ownerUsername:'fake_owner'};
      const config={version:1,enabled:true,accountId,ownerPeerId:peer,queueDirectory:dir,exchangeDirectory:dir,database,
        contacts:[{peerId:peer,uiLabel:'闲聊群',identityNote:'fixture',username:roomId,kind:'group',
          members:[{username:actor,name:'阿齐'},{username:'song',name:'小宋'}]}]};
      writeFileSync(process.env.WCB_DESKTOP_CONFIG,JSON.stringify(config));
      const rooms=createRoomStore(dir),store=createDesktopStore(config);
      const mentions=[c.direct?self:'song'];
      const db={...database,senderUsername:actor,shard:'message/message_0.db',conversationUsername:roomId,
        localId:1,serverId:'101',createdAt:now,messageType:1,text:c.text,atUsernames:mentions};
      const seq=store.incoming({peerId:peer,uiLabel:'闲聊群',sourceMessageId:databaseSourceId(db),database:db,text:c.text}).seq;
      assert.equal(seq,1);
      const scope={kind:'group',conversationId:roomId,accountId,peer,self,actor,requests:true,evidence:true,
        topic:true,adaptive:true,database:join(dir,'channel.sqlite3')};
      options.requestTurn=beginRequests(scope,['in:1']);
      if(c.direct)assert(options.requestTurn.items.length);
      Object.assign(options.conversation,{roomId,person:{accountId,actorId:actor,audience:roomId}});
      [...c.history,['阿齐',c.text]].forEach(([name,text],n)=>rooms.record({id:'evt'+n,roomId,roomName:'闲聊群',
        actorId:name==='阮阮'?self:name==='小宋'?'song':actor,actorName:name,self:name==='阮阮',
        at:now-(c.history.length-n)*8000,text,kind:'text',...(n===c.history.length?{mentions}:{})}));
      options.roomContext=rooms.snapshot(roomId,{actorId:actor,actorName:'阿齐',participation:c.direct?'direct':'ambient'});
    } else {
      c.history.forEach(([name,text],n)=>journal.record(name==='阮阮'?'out':'in',
        {...message(text),message_id:n+2,client_id:'h'+n},now-(c.history.length-n)*8000,undefined,'companion'));
    }
    journal.record('in',{...message(c.text),message_id:1},now,undefined,'companion');
    let input;
    const sample='好\n'+marker+'{}';
    const result=await runWithMemory(options,{state:'idle',workingDirectory:dir,memoryVersion:1,companionVersion:6},
      memory,()=>{},async req=>{
        assert(req.prompt.includes(c.text));
        for(const [,line] of c.history)assert(req.prompt.includes(line),'History missing '+i);
        input=[{role:'system',content:req.developerInstructions},{role:'user',content:req.prompt}];
        return {replyText:sample,commands:[],fileChanges:[]};
      });
    assert.equal(result.replyText,'好');
    // Offline replay uses the same runner boundary as the foreground generator.
    async function replay(raw){
      let generation;
      const draft=await runWithMemory(options,{state:'idle',workingDirectory:dir,memoryVersion:1,companionVersion:6},
        memory,()=>{},async req=>{
          generation=req;
          return {replyText:raw,commands:[],fileChanges:[]};
        });
      if(draft.characterUpdate?.social?.mode==='quiet'&&!draft.replyText){
        const {reviewCharacterReply}=await src('character-review');
        const reviewed=await reviewCharacterReply(generation,draft,memory,async()=>{throw Error('Offline verification only')});
        return {draft,localQuiet:reviewed.replyDisposition==='no_reply' &&
          reviewed.characterReview?.model==='local-quiet-rule'};
      }
      return {draft,localQuiet:false};
    }
    return {input,turn:options.requestTurn,replay};
  }
  const tasks=[];
  for(const [i,c] of cases.entries()) {
    const {input,turn,replay}=await prepare(c,i);
    assert(!/sk-proj-|wxid_|\/home\/|\/run\/ruanruan/.test(JSON.stringify(input)));
    tasks.push({input,turn,c,i,replay});
    console.log('prepared',i,turn?.items.length??'-',input[1].content.length);
  }
  function check(raw,{turn,c,i},j) {
    const parsed=parseCharacterReply(raw,!!turn,turn?.scope.adaptive);
    const messages=planChatReply(parsed.reply,true).messages;
    const update=parsed.update,issues=[];
    const answers=turn?verifiedAnswers(parsed.answers,turn,messages.length):[];
    const count=turn?.items.length??0;
    const quiet=update?.social?.mode==='quiet';
    let json;
    try {json=JSON.parse(raw.slice(raw.indexOf(marker)+marker.length))} catch {}
    if(!json || Array.isArray(json) || typeof json!=='object' || raw.split(marker).length!==2 ||
      (raw.indexOf(marker)>0 && !raw.slice(0,raw.indexOf(marker)).endsWith('\n'))) issues.push('状态段格式');
    if(!update)issues.push('解析失败');
    if(json && Object.keys(json).some(k=>k==='answers'? !turn||!Array.isArray(json.answers)||answers.length!==json.answers.length
      : !Object.hasOwn(update??{},k)))issues.push('字段未通过');
    if(quiet!==!messages.length)issues.push('静默与正文不符');
    if(update?.social&&!c.text.includes(update.social.userQuote))issues.push('用户引文');
    if(update?.imageRequestId||update?.cancelImageTaskId||/\[\[ASSET:/.test(raw))issues.push('无来源的媒体动作');
    if(/<<<RUANRUAN_|\x60\x60\x60|"(social|answers|state)"\s*:/.test(messages.join('')))issues.push('正文泄露标记');
    if(parsed.reply.split('<<<RUANRUAN_BREAK>>>').length>4)issues.push('分条过多');
    // Simulate the receipt in an isolated store. Never send anything or share a
    // memory store between candidates. The production commit validates quotes.
    const testDir=join(base,'check-'+i+'-'+j);
    const memory=createMemoryStore('check-'+i+'-'+j,testDir);
    const rows=[c.text,...messages].map((text,k)=>({id:'fixture-'+k,seq:k+1,at:now+k,
      direction:k?'out':'in',text,payload:message(text),profile:'companion'}));
    const saved=memory.character.commit(update,rows,memory);
    if(saved.rejected)issues.push('接续记录被拒');
    return {messages,parsed:!!update,issues,quiet,answers,count,saved};
  }
  function convert(info,t){
    if(info.status!=='completed')return {raw:'',schemaOK:false,rejection:'接口未完成'};
    try{parseWire(info.wire)}catch(err){return {raw:'',schemaOK:false,rejection:err.message}}
    try{
      const raw=adaptText(info.wire,{user:t.c.text,requests:t.turn?.items.length??0,marker,separator:CHAT_BREAK});
      return {raw,schemaOK:true};
    }catch(err){return {raw:'',schemaOK:true,rejection:err.message}}
  }
  if(verify){
    const read=name=>JSON.parse(readFileSync(join(output,name+'.json'),'utf8'));
    const recorded=read('suite');
    assert.equal(recorded.promptSha256,hash(entry.developerInstructions));
    assert.deepEqual(recorded.cases,cases);
    assert.deepEqual(recorded.models,models);
    if(recorded.structured){
      assert.deepEqual(recorded.format,format);
      assert.equal(recorded.transport,transport);
    }
    for(const t of tasks)for(const [j,model] of models.entries()){
      const first=read(t.i+'-'+j);
      assert.equal(first.model,model);
      if(recorded.structured){
        const fresh=convert(first,t);
        assert.equal(first.schemaOK,fresh.schemaOK);
        assert.equal(first.rejection,fresh.rejection);
        assert.equal(first.raw,fresh.raw);
      }
      const {draft,localQuiet}=await t.replay(first.raw);
      const validation=check(first.raw,t,j);
      const expected=read('check-'+t.i+'-'+j);
      assert.deepEqual(validation,expected);
      if(recorded.structured&&expected.quiet)assert(localQuiet);
      assert.deepEqual(planChatReply(draft.replyText,true).messages,expected.messages);
      assert.equal(draft.characterUpdate!==undefined,expected.parsed);
      assert.deepEqual(verifiedAnswers(draft.answerCoverage,t.turn,expected.messages.length),expected.answers);
      console.log('replayed',t.i,j,localQuiet?'local quiet accepted':expected.quiet?'quiet not accepted':'');
    }
  } else if(!live){
    const trial=tasks[13];
    const good='绿的\n<<<RUANRUAN_BREAK>>>\n扎马尾\n'+marker+
      '{"answers":[{"request":1,"parts":[1],"disposition":"answer"},{"request":2,"parts":[2],"disposition":"answer"}]}';
    const r=check(good,trial,'ok');
    assert.equal(r.answers.length,2);assert.equal(r.issues.length,0);
    assert(check(good.replace('[2]','[3]'),trial,'bad').issues.includes('字段未通过'));
    assert(!check('只有正文',trial,'missing').parsed);
    assert(check('你好\n'+marker+'{"social":{"mode":"quiet"}}',trial,'social').issues.length);
    assert(check(marker+'{"social":{"mode":"quiet","intent":"chat","effect":"none","userQuote":"那我在南门等你"}}',tasks[15],'quiet').quiet);
    assert(check('嗯\n'+marker+'{"state":[{"key":"plan","text":"散步","replyQuote":"我要散步","validForMinutes":5}]}',trial,'quote').saved.rejected);
    console.log('Offline checks passed');
  } else {
    assert(key.startsWith('ark-') && !/\s/.test(key));
    mkdirSync(output);
    const write=(name,obj)=>writeFileSync(join(output,name+'.json'),JSON.stringify(obj,null,2),{flag:'wx'});
    write('suite',{cases,models,structured,...(structured?{format,transport}:{}),edition:persona.edition,fingerprint:persona.fingerprint,
      promptSha256:hash(entry.developerInstructions),inputHashes:tasks.map(t=>hash(JSON.stringify(t.input)))});
    async function generate(t,j){
      const model=models[j];
      const input=structured?[{role:'system',content:t.input[0].content+'\n\n'+transport},t.input[1]]:t.input;
      const res=await realFetch('https://ark.cn-beijing.volces.com/api/v3/responses',{
        method:'POST',redirect:'error',signal:AbortSignal.timeout(65000),
        headers:{'Content-Type':'application/json',Authorization:'Bearer '+key},
        body:JSON.stringify({model,input,...(structured?{text:{format}}:{}),store:false,max_output_tokens:2400,
          thinking:{type:'enabled'},reasoning:{effort:'low'}})});
      const body=await res.json();
      if(!res.ok)throw Error('Ark HTTP '+res.status+' '+String(body.error?.code).slice(0,50));
      const raw=body.output.filter(a=>a.type==='message').flatMap(a=>a.content)
        .filter(a=>a.type==='output_text').map(a=>a.text).join('').trim();
      const info={i:t.i,model:body.model,status:body.status,effort:body.reasoning?.effort,
        reasoningTokens:body.usage?.output_tokens_details?.reasoning_tokens,
        inTokens:body.usage?.input_tokens,outTokens:body.usage?.output_tokens,raw};
      if(structured){
        info.wire=raw;
        Object.assign(info,convert(info,t));
      }
      write(t.i+'-'+j,info);
      const checked=check(info.raw,t,j);
      write('check-'+t.i+'-'+j,checked);
      console.log('result',t.i,j,info.status,info.effort,info.reasoningTokens,checked.parsed,checked.issues,info.rejection??'');
    }
    // Validate support on the first pair before spending on the rest.
    for(let offset=0;offset<tasks.length;){
      const batch=tasks.slice(offset,offset+(structured&&offset>0?2:1));
      offset+=batch.length;
      const pair=await Promise.allSettled(batch.flatMap(t=>models.map((_,j)=>generate(t,j))));
      for(const item of pair)if(item.status==='rejected')throw item.reason;
    }
  }
} finally {rmSync(base,{recursive:true,force:true})}
