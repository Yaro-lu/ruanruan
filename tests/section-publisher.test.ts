import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSectionPublisher } from '../src/codex/section-publisher.js';

test('a separate client store receives the same rollout ID and native section without a model turn or file relocation', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wcb-section-publisher-'));
  const own = join(root, 'portable'), client = join(root, 'client'), cwd = join(root, 'data/chat-workspace');
  for (const path of [own, client, cwd]) mkdirSync(path, { recursive: true });
  const original = { id: 'formal', cwd, ephemeral: false, name: '微信 · 阮阮', status: { type: 'idle' } };
  const rollout = join(own, 'existing-rollout.jsonl');
  writeFileSync(rollout, JSON.stringify(original));
  writeFileSync(join(root, 'codex'), `#!${process.execPath}
const fs=require('node:fs'),path=require('node:path');
const file=path.join(process.env.CODEX_SQLITE_HOME,'simulated-server.json');
let state=fs.existsSync(file)?JSON.parse(fs.readFileSync(file)):{threads:{},sections:[],calls:[]};
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
  const v=JSON.parse(line),p=v.params||{};if(!v.id)return;
  state.calls.push({method:v.method,params:p});
  const reply=result=>{fs.writeFileSync(file,JSON.stringify(state));process.stdout.write(JSON.stringify({id:v.id,result})+'\\n')};
  if(v.method==='initialize')return reply({});
  if(v.method==='thread/read'){
    if(state.threads[p.threadId])return reply({thread:state.threads[p.threadId]});
    return process.stdout.write(JSON.stringify({id:v.id,error:{message:'thread not loaded'}})+'\\n');
  }
  if(v.method==='thread/name/set'){state.threads[p.threadId].name=p.name;return reply({});}
  if(v.method==='threadSection/list')return reply({data:state.sections,nextCursor:null});
  if(v.method==='threadSection/create'){
    const section={id:'client-section',name:p.name};state.sections.push(section);return reply({section});
  }
  if(v.method==='thread/section/move'){
    state.threads[p.threadId].section=state.sections.find(s=>s.id===p.sectionId);return reply({});
  }
  if(v.method==='thread/list'){
    if(!p.useStateDbOnly){
      const thread=JSON.parse(fs.readFileSync(path.join(process.env.CODEX_HOME,'existing-rollout.jsonl')));
      state.threads[thread.id]=state.threads[thread.id]||thread;
    }
    return reply({data:Object.values(state.threads),nextCursor:null});
  }
  process.stdout.write(JSON.stringify({id:v.id,error:{message:'unexpected request '+v.method}})+'\\n');
});
`, { mode: 0o700 });
  const keys = ['CODEX_HOME', 'CODEX_SQLITE_HOME', 'WCB_THREAD_SECTION_HOME', 'WCB_THREAD_SECTION_SQLITE_HOME', 'PATH'];
  const previous = keys.map(key => [key, process.env[key]] as const);
  Object.assign(process.env, { CODEX_HOME: own, CODEX_SQLITE_HOME: own,
    WCB_THREAD_SECTION_HOME: client, WCB_THREAD_SECTION_SQLITE_HOME: client, PATH: `${root}:${process.env.PATH}` });
  let publisher = createSectionPublisher()!;
  t.after(() => {
    publisher.close();
    for (const [key, value] of previous) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    rmSync(root, { force: true, recursive: true });
  });
  assert.deepEqual(await publisher.publish({ ...original, path: rollout, status: { type: 'active' } }), { pending: true });
  assert.equal((await publisher.publish({ ...original, path: rollout })).pending, false);
  publisher.close();
  publisher = createSectionPublisher()!;
  assert.equal((await publisher.publish({ ...original, path: rollout })).pending, false);
  const state = JSON.parse(readFileSync(join(client, 'simulated-server.json'), 'utf8'));
  assert.equal(state.sections.length, 1, 'new server process reuses the persisted section');
  assert.equal(state.threads.formal.section.name, '阮阮');
  assert.equal(state.calls.filter((c: any) => c.method === 'thread/resume').length, 0);
  assert.equal(state.calls.some((c: any) => c.method === 'turn/start'), false);
  assert.equal(state.calls.filter((c: any) => c.method === 'thread/list' && !c.params.useStateDbOnly).length, 1);
  assert.equal(readFileSync(rollout, 'utf8'), JSON.stringify(original), 'the existing rollout is never rewritten by the publisher');
});
