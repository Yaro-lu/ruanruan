import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createMemoryFactStore,type FactInput} from '../src/memory-fact-store.js';
import {createMemoryEventStore} from '../src/memory-events.js';
import {createMemoryStore} from '../src/memory.js';
import {redactForgotten} from '../src/memory-recall.js';

const scope={kind:'private' as const,id:'synthetic'},actor='person1';
const settings={attributes:[{key:'color',names:['发色','颜色'],single:true},{key:'thing',names:['物品','物件'],single:false}]};
const policy={...settings,actor,scope};
const at=(day:number)=>new Date(Date.UTC(2026,0,day)).toISOString();
function input(day:number,value:string,opts:Partial<FactInput>={}):FactInput {
  return {scope,subjectId:actor,attribute:'发色',value,source:{speakerId:actor,messageId:'source-'+day,quote:value,at:at(day)},...opts};
}
function fresh(t:any) {
  const dir=mkdtempSync(join(tmpdir(),'rr-changes-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const store=createMemoryFactStore(dir,policy),events=createMemoryEventStore(dir,policy);
  store.migrateRevisions();events.migrateRevisions();
  const values=(day:number)=>store.search({scope,at:at(day)}).filter(x=>x.assertion==='fact').map(x=>x.value).sort();
  const version=()=>store.version(actor,'发色');
  return {store,events,values,version,dir};
}
test('T10/T12 plans, confirmed changes, late evidence, half-open history, actual corrections',t=>{
  const {store,values,version}=fresh(t);
  store.upsert(input(1,'black'));
  store.upsert(input(2,'blue',{assertion:'plan',validTo:at(4),recordedAt:at(2)}));
  assert.deepEqual(values(3),['black']);
  const current=store.upsert(input(6,'green',{attribute:'颜色'})).fact!;
  store.upsert(input(4,'violet'));
  assert.deepEqual(values(3),['black']);
  assert.deepEqual(values(4),['violet']);
  assert.deepEqual(values(6),['green']);
  assert.equal(store.search({scope,at:at(4)}).some(x=>x.assertion==='plan'),false);
  const change=input(7,'auburn',{supersedes:current.id,expectedRevision:current.revision,changeKind:'correction'});
  store.revise(change,{expected:version(),action:'write'});
  assert.deepEqual(values(6),['auburn']);
  assert.deepEqual(values(5),['violet']);
  assert.equal(store.get(current.id,{scope,at:at(6)}),undefined);
  assert.throws(()=>store.revise(input(8,'bad'),{expected:0,action:'write'}),/realign/);
});
test('T11 independent verification, replay, speaker, scope and tentative claims',t=>{
  const {store,values,version,dir}=fresh(t);
  const original=store.upsert(input(1,'red')).fact!;
  const verify={action:'verify' as const,expected:version(),targetId:original.id};
  assert.throws(()=>store.revise(input(1,'red'),verify),/independent/);
  assert.equal(store.revise(input(2,'red'),verify).fact?.evidenceCount,2);
  store.revise(input(2,'red'),verify);
  assert.equal(store.get(original.id,{scope})?.evidenceCount,2);
  assert.throws(()=>store.upsert(input(3,'blue',{scope:{...scope,id:'other'}})),/scope/);
  const foreign=createMemoryFactStore(dir,{...policy,actor:'observer'});
  foreign.upsert(input(3,'blue',{source:{...input(3,'blue').source,speakerId:'observer'}}));
  assert.deepEqual(values(4),['red']);
  assert.throws(()=>foreign.forget({scope,subjectIds:[actor],attributes:['发色']}),/another/);
  store.revise(input(4,'green'),{action:'shelve',expected:version()});
  assert.deepEqual(values(4),[]);
  store.revise(input(5,'black'),{action:'write',expected:version()});
  assert.deepEqual(values(5),['black']);
  store.importLegacy([{kind:'fact',id:'old',text:'green',updatedAt:at(6),fact:{subject:'user',attribute:'发色'}}],{scope,subjectId:actor});
  assert.deepEqual(values(7),['black']);
});
test('T11 combine requires identical interval, value and owner; concurrent belongings survive',t=>{
  const {store,values}=fresh(t);
  const a=store.upsert(input(1,'radio',{attribute:'物品'})).fact!;
  const b=store.upsert(input(2,'radio',{attribute:'物件',validFrom:at(1)})).fact!;
  const c=store.upsert(input(3,'book',{attribute:'物品'})).fact!;
  const f=input(4,'radio',{attribute:'物品'});
  const change={action:'combine' as const,targetId:a.id,otherId:b.id,expected:store.version(actor,'物品')};
  assert.throws(()=>store.revise(f,{...change,otherId:c.id}),/Incompatible/);
  assert.equal(store.revise(f,change).fact?.evidenceCount,2);
  assert.deepEqual(values(4),['book','radio']);
});
test('T10/T12 withdraw mistaken evidence, expire observations and retain without resurrection',t=>{
  const {store,version,values}=fresh(t);
  const targetId=store.upsert(input(1,'silver')).fact!.id;
  store.revise(input(2,'silver'),{action:'retain',expected:version(),targetId});
  assert.equal(store.get(targetId,{scope})?.importance,1);
  store.revise(input(3,'silver',{validTo:at(4)}),{action:'expire',expected:version(),targetId});
  assert.deepEqual(values(3),['silver']);assert.deepEqual(values(4),[]);
  assert.throws(()=>store.revise(input(5,'silver'),{action:'retain',expected:version(),targetId}),/Expired/);
  store.revise(input(6,'no'),{action:'withdraw',expected:version(),targetId});
  assert.deepEqual(values(2),[]);
  assert.equal(store.documents({scope}).length,0);
});
test('T14 forget erases aliases, versions and lexical sources; replay cannot import',t=>{
  const {store,version,values,dir}=fresh(t);
  store.upsert(input(1,'turquoise'));
  store.upsert(input(2,'silver',{attribute:'颜色'}));
  store.upsert(input(3,'book',{attribute:'物品'}));
  const erase={scope,subjectIds:[actor],attributes:['发色']};
  assert.equal(store.forget(erase).count,2);
  const old=version();store.forget(erase);assert.equal(version(),old);
  assert.deepEqual(values(1),[]);
  assert.deepEqual(values(5),['book']);
  const reopened=createMemoryFactStore(dir,policy);
  assert.equal(reopened.upsert(input(2,'silver',{attribute:'颜色'})).action,'suppressed');
  assert.equal(reopened.upsert(input(2,'silver',{attribute:'任意新名称'})).action,'suppressed');
  const db=new DatabaseSync(store.path,{readOnly:true});
  try {
    for(const name of ['facts','fact_sources','fact_terms','rr_pending','rr_revisions','rr_outbox'])
      assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM '+name).all()),/silver|turquoise/);
  } finally {db.close();}
});
test('T13/T14 event evidence is scoped, versioned, deduplicated and erasable',t=>{
  const {events}=fresh(t);
  const entry={source:input(1,'hat').source,action:'create' as const,title:'one',detail:'hat',participants:[actor],reinforce:false};
  const ev=events.apply(scope,entry);
  assert.equal(events.apply(scope,entry).revision,1);
  assert.throws(()=>events.apply(scope,{...entry,participants:['stranger']}),/authority/);
  assert.equal(events.forget(ev.id,scope),true);
  assert.deepEqual(events.history(ev.id,scope),[]);
  assert.throws(()=>events.apply(scope,entry),/Forgotten/);
  assert.throws(()=>events.apply(scope,{...entry,source:{...entry.source,quote:'other fragment'}}),/Forgotten/);
  const db=new DatabaseSync(events.path,{readOnly:true});
  try {assert.equal(db.prepare('SELECT count(*) n FROM rr_outbox').get()?.n,8);}finally{db.close();}
});
test('T14 chat commands use bound recipient and irreversible markers for old notes',t=>{
  const {dir}=fresh(t);
  const memory=createMemoryStore('offline',dir,undefined,'companion',settings);
  const text='我的发色是薄荷绿';
  const msg=(id:string,text:string)=>({id,at:Date.now()-1000,profile:'companion',direction:'in',text,payload:{}} as any);
  const fact={subject:'user',attribute:'发色',evidence:text};
  memory.rememberFacts([fact],[msg('a',text)]);
  assert.equal(memory.recallFacts('薄荷绿').length,1);
  memory.forgetFacts([{...fact,evidence:'忘记发色'}],[msg('b','忘记发色')]);
  const forgotten=memory.load().forgotten!;
  assert.doesNotMatch(readFileSync(join(memory.dir,'memory.json'),'utf8'),/薄荷绿/);
  assert.equal(redactForgotten('还好，'+text,forgotten),'还好，[已按要求遗忘]');
  assert.equal(memory.recallFacts('薄荷绿').length,0);
  assert.throws(()=>memory.rememberFacts([fact],[msg('a',text)]),/遗忘/);
});
