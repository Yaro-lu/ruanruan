import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createMemoryFactStore } from '../src/memory-fact-store.js';
import { createMemoryEventStore } from '../src/memory-events.js';
import { atomic, commitRevision, migrateRevisions, type RevisionAccess, type RevisionInput } from '../src/memory-revisions.js';

const scope={kind:'private' as const,id:'one'}, actor='owner',subject=actor;
const grant:RevisionAccess={scope,actor,subject,authority:'self'};
const input:RevisionInput={scope,subject,actor,source:'message1',action:'write',expected:0,reason:'asserted',key:'hair.color'};
const source={messageId:input.source,speakerId:actor,at:'2026-01-01T00:00:00Z',quote:'synthetic'};
function fresh(t:any) {
  const dir=mkdtempSync(join(tmpdir(),'rr-rev-')),facts=createMemoryFactStore(dir);
  facts.migrate();
  const db=new DatabaseSync(facts.path);
  t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
  return {db,facts,dir};
}
test('T16 additive migrations resume after interruption, legacy stores still read and write',t=>{
  const {db,facts,dir}=fresh(t);
  const events=createMemoryEventStore(dir);
  const ev={action:'create' as const,source,participants:[actor],title:'test',detail:'sample',reinforce:false};
  const first=events.apply(scope,ev);
  for(const domain of ['facts','events'] as const) {
    const d=domain==='facts'?db:new DatabaseSync(events.path);
    try {
      assert.throws(()=>migrateRevisions(d,domain,()=>{throw Error('stop');}),/stop/);
      assert.equal(d.prepare('SELECT COUNT(*) n FROM rr_migrations').get()?.n,1);
      migrateRevisions(d,domain);
      const changes=d.prepare('SELECT total_changes() n').get()?.n;
      migrateRevisions(d,domain);
      assert.equal(d.prepare('SELECT total_changes() n').get()?.n,changes);
      assert.equal(d.prepare('PRAGMA integrity_check').get()?.integrity_check,'ok');
      assert.throws(()=>migrateRevisions(d,domain==='facts'?'events':'facts'));
      d.exec("UPDATE rr_migrations SET checksum='invalid' WHERE step=2");
      assert.throws(()=>migrateRevisions(d,domain),/Unexpected/);
    } finally {if(d!==db)d.close();}
  }
  assert.equal(events.get(first.id,scope)?.detail,'sample');
  assert.equal(events.apply(scope,{...ev,source:{...source,messageId:'2'}}).revision,1);
  facts.upsert({scope,subjectId:actor,source,attribute:'color',value:'red'});
  assert.equal(facts.search({scope})[0].value,'red');
});
test('T13/T14/T16 scope, stale version, replay, collision and forgetting barriers',t=>{
  const {db}=fresh(t);
  migrateRevisions(db,'facts');
  const submit=(i:Partial<RevisionInput>,p='ok')=>atomic(db,()=>commitRevision(db,'facts',grant,{...input,...i},p,()=>1));
  for(const i of [{scope:{...scope,id:'other'}},{subject:'other'},{actor:'foreign'},{expected:1},{item:-1}])
    assert.throws(()=>submit(i));
  assert.equal(submit({}).version,1);
  assert.equal(submit({}).duplicate,true);
  assert.throws(()=>submit({},'other'),/collision/);
  assert.throws(()=>submit({source:'message2'}),/realign/);
  assert.equal(submit({expected:1,item:1}).version,2);
  submit({action:'forget',expected:2,source:'request'});
  assert.throws(()=>submit({}),/Forgotten/);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM rr_outbox').get()?.n,12);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM rr_barriers').get()?.n,1);
  assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM rr_revisions').all()),/message1|owner|hair.color/);
});
test('T16 failure of last consumer enqueue rolls back original mutation and history',t=>{
  const {db}=fresh(t);
  migrateRevisions(db,'facts');
  db.exec("CREATE TRIGGER abort_asset BEFORE INSERT ON rr_outbox WHEN NEW.consumer='asset' BEGIN SELECT RAISE(ABORT,'fail asset'); END");
  assert.throws(()=>atomic(db,()=>commitRevision(db,'facts',grant,input,{},()=>db.exec("UPDATE fact_meta SET value=9 WHERE key='revision'"))),/fail asset/);
  assert.equal(db.prepare("SELECT value FROM fact_meta WHERE key='revision'").get()?.value,0);
  for(const table of ['rr_heads','rr_revisions','rr_outbox'])assert.equal(db.prepare('SELECT count(*) n FROM '+table).get()?.n,0);
});
test('T16 exit immediately after commit preserves work for a separate process',t=>{
  const {db,facts}=fresh(t);
  migrateRevisions(db,'facts');
  const result=spawnSync(process.execPath,['--input-type=module','-e',`
    import {DatabaseSync} from 'node:sqlite';
    import {atomic,commitRevision} from ${JSON.stringify(new URL('../src/memory-revisions.js',import.meta.url).href)};
    const db=new DatabaseSync(${JSON.stringify(facts.path)});
    atomic(db,()=>commitRevision(db,'facts',${JSON.stringify(grant)},${JSON.stringify(input)},null,()=>1));
    process.exit(19);
  `]);
  assert.equal(result.status,19,result.stderr.toString());
  assert.equal(db.prepare('SELECT COUNT(*) n FROM rr_outbox WHERE done IS NULL').get()?.n,4);
});
