import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createLifeStore,lifeOptions,type LifeBatch} from '../src/character-life.js';
import {dailyLifePlan} from '../src/life-day-plan.js';
import {parseSceneDecision,sceneInput,sceneOpportunity,sceneOutputSchema,type SceneDecision} from '../src/life-scenes.js';
import {lifeRuntime} from '../src/life-runtime.js';
import {createLifeNewsPoller,parseLifeNews,readLifeEnvironment,lifeCalendar} from '../src/life-environment.js';

const at=Date.parse('2026-11-03T10:00:00+08:00'), minute=60000;
function fixture(t:any,home=false) {
  const dir=mkdtempSync(join(tmpdir(),'life-scenes-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  mkdirSync(join(dir,'providers'));writeFileSync(join(dir,'GENERATE.md'),'## 固定背景\n虚构人物阮阮，杭州，和小林合租。');
  writeFileSync(join(dir,'providers/heartbeat.json'),JSON.stringify({experienceVersion:3,codexModel:'gpt-6-luna',reasoningEffort:'low'}));
  const now=home?Date.parse('2026-11-03T20:00:00+08:00'):at;
  const life=createLifeStore(join(dir,'character-life'));
  life.saveDayPlan(JSON.stringify(dailyLifePlan(now,undefined,'early')),{},now);
  return {dir,life,now};
}
function scene(changes:Partial<SceneDecision>={}):SceneDecision {
  return {action:'shop_moment',activity:'在柜台边核对价格，回应催促的顾客',reason:'先把手头这一单处理好',nextInMinutes:45,
    facts:['顾客嫌结账慢，语气不耐烦。'],interpretation:'有一点烦，先核价。',unknowns:[],intentions:[],
    dialogue:[{speaker:'阮阮',line:'条码磨了，我核一下价格。'}],theme:'顾客催促核价',moodDelta:-2,causes:['state'],newsIds:[],...changes};
}
const result=(p:SceneDecision)=>({replyText:JSON.stringify(p),commands:[],fileChanges:[]});
const claim=(life:ReturnType<typeof createLifeStore>,now:number)=>{const b=life.claim(now,true,true,3);assert.ok(b);return b;};

test('V3 records current facts now, never prewrites a result, and settles a later result once',t=>{
  const {life,now,dir}=fixture(t),b=claim(life,now);
  assert.equal(lifeRuntime(dir).experienceVersion,3);
  const opts=lifeOptions(b,dir,dir);assert.equal(opts.model,'gpt-6-luna');assert.equal(opts.reasoningEffort,'low');assert.equal(opts.ephemeral,true);
  assert.ok((opts.outputSchema?.required as string[]).includes('review'));
  assert.equal(life.settle(b,result(scene()),true,now+1000),true);
  let w=life.snapshot(now+2000);
  assert.equal(w.recent.length,1);assert.equal(w.recent[0].scene.facts[0],'顾客嫌结账慢，语气不耐烦。');
  assert.equal(w.pending?.activity,w.activity.text);assert.ok(w.scenePending);assert.equal(w.sceneReview,undefined);
  w=life.snapshot(now+6*minute);
  assert.equal(w.recent.length,1);assert.equal(w.pending,undefined);assert.equal(w.sceneReview?.id,b.id);
  assert.doesNotMatch(JSON.stringify(w.recent),/顾客满意离开/);
  const next=claim(life,now+46*minute),p=scene({action:null,facts:[],dialogue:[],moodDelta:0,interpretation:'',
    review:{id:b.id,status:'completed',facts:['核对价钱后顾客付了款离开。']}});
  assert.deepEqual((lifeOptions(next,dir,dir).outputSchema as any).properties.review.properties.id.enum,[b.id]);
  assert.equal(life.settle(next,result(p),true,now+46*minute+1000),true);
  assert.equal(life.settle(next,result(p),true,now+46*minute+1000),false);
  w=life.snapshot(now+46*minute+1000);
  assert.equal(w.sceneReview,undefined);assert.equal(w.recent.length,2);
  assert.equal(life.metrics.ledger().filter(x=>x.id===`energy:scene:${b.id}`).length,1);
  assert.ok(w.recent.some(x=>x.id===`${b.id}:result`));
});

test('a spoken activity interrupts a scene, and cannot later become a completed purchase',t=>{
  const {life,now}=fixture(t,true),b=claim(life,now);
  life.settle(b,result(scene({action:'shopping',activity:'在手机上挑一只杯子',purchase:{amount:12,description:'杯子'}})),true,now+1000);
  assert.equal(life.metrics.ledger().filter(x=>x.id===`purchase:${b.id}`).length,0);
  life.followSpokenActivity({text:'去洗澡了',at:now+2000,until:now+20*minute,messageId:'delivered',scope:'a'},now+2000);
  const next=claim(life,now+46*minute);
  assert.equal(next.state.sceneReview?.interrupted,true);
  assert.throws(()=>parseSceneDecision(JSON.stringify(scene({action:null,review:{id:b.id,status:'completed',facts:['已买到杯子']}})),next),/outcome/);
  life.settle(next,result(scene({action:null,facts:[],dialogue:[],moodDelta:0,
    review:{id:b.id,status:'interrupted',facts:['挑选被打断，未购买。']}})),true,now+46*minute+1000);
  assert.equal(life.metrics.ledger().filter(x=>x.id===`purchase:${b.id}`).length,0);
});

test('purchase is charged only after a later confirmed result, once',t=>{
  const {life,now}=fixture(t,true),b=claim(life,now);
  life.settle(b,result(scene({action:'shopping',activity:'挑选杯子',purchase:{amount:12,description:'杯子'}})),true,now+1000);
  life.snapshot(now+16*minute);
  assert.equal(life.metrics.ledger().filter(x=>x.id===`purchase:${b.id}`).length,0);
  const next=claim(life,now+46*minute);
  const p=scene({action:null,facts:[],dialogue:[],moodDelta:0,review:{id:b.id,status:'completed',facts:['买下杯子，付了12元。'],purchase:{amount:12,description:'杯子'}}});
  life.settle(next,result(p),true,now+46*minute+1000);life.settle(next,result(p),true,now+46*minute+1000);
  assert.equal(life.metrics.ledger().filter(x=>x.id===`purchase:${b.id}`).length,1);
});

test('specific questions have separate IDs; resolving one never deletes its source memory',t=>{
  const {life,now}=fixture(t),b=claim(life,now);
  const p=scene({thread:{topic:'老板为什么没进昨天说的新杯子',progress:'这次确认货架上还没有',status:'open',next:'以后上班再问老板',nextAction:'shop_moment'}});
  life.settle(b,result(p),true,now+1000);
  const next=claim(life,now+46*minute),id=life.snapshot(now+46*minute).threads![0].id;
  assert.notEqual(id,b.id);
  const q=scene({action:null,review:{id:b.id,status:'unknown',facts:[]},thread:{id:b.id,topic:p.thread!.topic,progress:'知道原因了',status:'closed'}});
  assert.throws(()=>parseSceneDecision(JSON.stringify(q),next),/thread/);
  q.thread!.id=id;life.settle(next,result(q),true,now+46*minute+1000);
  assert.equal(life.snapshot(now+46*minute+1000).threads!.length,0);
  assert.ok(life.documents().some(x=>x.id===`life:${b.id}`));
});

test('old memories cannot apply mood again, unknown evidence and unavailable actions are rejected',t=>{
  const {life,now}=fixture(t),b=claim(life,now);
  assert.throws(()=>parseSceneDecision(JSON.stringify(scene({facts:[],dialogue:[],moodDelta:-1})),b),/reapply/);
  assert.throws(()=>parseSceneDecision(JSON.stringify(scene({causes:['invented-memory']})),b),/evidence/);
  assert.throws(()=>parseSceneDecision(JSON.stringify(scene({newsIds:['news:invented']})),b),/evidence/);
  assert.deepEqual(parseSceneDecision(JSON.stringify({...scene(),newsIds:undefined}),b).newsIds,[]);
  assert.throws(()=>parseSceneDecision(JSON.stringify(scene({action:'meal'})),b),/scene/);
  assert.equal(parseSceneDecision(JSON.stringify(scene({action:null,activity:'已经瞬移回家'})),b).activity,b.state.activity.text);
  life.observeDialogue(now+1000,now+1000);
  assert.equal(life.settle(b,result(scene()),true,now+2000),false);assert.equal(life.snapshot(now+2000).recent.length,0);
});

test('private plans and their scene details stay scoped and are removed from subsequent inputs on forgetting',t=>{
  const {life,now,dir}=fixture(t,true);
  life.observePlan({text:'今晚想听歌',at:now,until:now+2*3600000,messageId:'plan-secret',scope:'private-a'},now);
  const b=claim(life,now);assert.equal(b.choices?.find(x=>x.originScope)?.originScope,'private-a');
  const p=scene({action:'music',activity:'听那张秘密唱片',facts:['小林提起秘密暗号绿纽扣'],interpretation:'想起绿纽扣有点烦',
    person:{id:'other_roommate',name:'某人',role:'roommate',note:'秘密暗号绿纽扣'}});
  life.settle(b,result(p),true,now+1000);
  assert.doesNotMatch(JSON.stringify(life.chatSnapshot('private-b','绿纽扣','',now+2000)),/绿纽扣|秘密唱片/);
  assert.doesNotMatch(JSON.stringify(life.snapshot(now+2000).people),/绿纽扣/);
  life.forgetIntentionSources('private-a',['plan-secret'],now+3000);
  const w=life.snapshot(now+3000);assert.equal(w.scenePending,undefined);
  assert.doesNotMatch(JSON.stringify(w.recent),/绿纽扣|秘密唱片/);
  assert.doesNotMatch(lifeOptions(claim(life,now+46*minute),dir,dir).prompt,/绿纽扣|秘密唱片/);
  const injected={...b,state:{...b.state,activity:{...b.state.activity,text:'另一个会话秘密',originScope:'private-b'}}} as LifeBatch;
  assert.doesNotMatch(JSON.stringify(sceneInput(injected,'背景')),/另一个会话秘密/);
});

test('weather/calendar/news remain dated optional evidence; feed failure never invents current news',async t=>{
  const {dir,now}=fixture(t),folder=join(dir,'character-life');
  const item=(url:string,date:string)=>`<item><title><![CDATA[一条公开测试新闻]]></title><link>${url}</link><pubDate>${date}</pubDate></item>`;
  const xml='<rss><channel>'+item('https://www.chinanews.com.cn/test.shtml',new Date(now).toUTCString())
    +item('https://other.test/evil',new Date(now).toUTCString())+item('https://www.chinanews.com.cn/old',new Date(now-3*86400000).toUTCString())+'</channel></rss>';
  assert.equal(parseLifeNews(xml,now).length,1);
  let calls=0;
  const poller=createLifeNewsPoller(folder,(async()=>{calls++;return new Response(xml);}) as typeof fetch);
  await poller.refresh(undefined,now);await poller.refresh(undefined,now+minute);
  assert.equal(calls,1);assert.equal(readLifeEnvironment(folder,now+minute).news.headlines.length,1);
  assert.equal(readLifeEnvironment(folder,now+7*3600000).news.status,'unknown');
  assert.ok(lifeCalendar(Date.parse('2026-02-17T12:00:00+08:00')).festivals.includes('春节'));
  assert.ok(lifeCalendar(Date.parse('2026-09-25T12:00:00+08:00')).festivals.includes('中秋节'));
  const fail=createLifeNewsPoller(folder,(async()=>{throw Error('offline');}) as typeof fetch);
  await assert.rejects(()=>fail.refresh(undefined,now+7*3600000));
});

test('an expired private scene receives an unknown result before a new public action, without leaking its text',t=>{
  const {life,now}=fixture(t,true);
  life.observePlan({text:'今晚想听歌',at:now,until:now+20*minute,messageId:'short-plan',scope:'private-a'},now);
  const b=claim(life,now);
  life.settle(b,result(scene({action:'music',activity:'听秘密唱片',facts:['想起绿纽扣'],interpretation:'绿纽扣让我有点烦'})),true,now+1000);
  const next=claim(life,now+46*minute);
  assert.equal(next.choices?.some(x=>x.originScope),false);
  assert.doesNotMatch(JSON.stringify(sceneInput(next,'')),/绿纽扣|秘密唱片/);
  life.settle(next,result(scene({action:'home_moment',activity:'倒一杯水',facts:['水壶烧开了'],dialogue:[]})),true,now+46*minute+1000);
  const old=life.snapshot(now+46*minute+1000).recent.find(x=>x.id===`${b.id}:result`);
  assert.equal(old?.scene.phase,'unknown');assert.equal(old?.originScope,'private-a');
});

test('sleep decays the preceding mood instead of replacing it with a random morning value',t=>{
  const {life}=fixture(t),night=Date.parse('2026-11-03T23:00:00+08:00');
  // Fresh independent metric state avoids advancing backward from a scene.
  life.metrics.exert('unpleasant-evening',0,'昨天那件事还没解决',night,-12);
  const morning=life.metrics.snapshot(undefined,night+9*3600000);
  assert.ok(morning.mood.value<0);assert.equal(morning.mood.value,-1.5);
});

test('external opportunities remain possible when tired; a plan is not an ongoing concrete action',t=>{
  const {life,now}=fixture(t,true),b=claim(life,now);
  let social:LifeBatch|undefined;
  for(let i=0;i<100;i++) {
    const candidate={...b,id:`social-fixture-${i}`};
    if(sceneOpportunity(candidate).kind==='social'){social=candidate;break;}
  }
  assert.ok(social);
  assert.equal((sceneOutputSchema(social) as any).properties.dialogue.minItems,1);
  assert.ok(!(sceneOutputSchema(social) as any).properties.action.enum.includes(null));
  assert.deepEqual(sceneOpportunity(social),sceneOpportunity({...social,metrics:{...social.metrics!,energy:18}}));
  const input=sceneInput({...b,state:{...b.state,activity:{...b.state.activity,text:'有兴致时琢磨冷门问题',certainty:'planned'}}},'');
  assert.doesNotMatch(input.activity.text,/琢磨冷门问题/);assert.equal(input.activity.certainty,'planned');
  const past=sceneInput({...b,recent:[{id:'yesterday',at:now-86400000,summary:'昨日一段互动',scene:{ongoing:'门口递伞'}}]},'');
  assert.equal(past.recent[0].minutesAgo,1440);assert.match(past.recent[0].at!,/\+08:00$/);
  assert.equal(past.recent[0].scene.ongoing,undefined);assert.equal(past.recent[0].scene.wasDoing,'门口递伞');
});
