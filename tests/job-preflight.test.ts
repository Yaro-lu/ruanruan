import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, existsSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import type {Job} from '../src/jobs.js';
const root=mkdtempSync(join(tmpdir(),'wcb-preflight-'));
process.env.WCB_DATA_DIR=root;
const {requestUiPreflight,clearUiPreflight}=await import('../src/jobs.js');
test.after(()=>rmSync(root,{recursive:true,force:true}));

test('only foreground character generation can request a short-lived inspection',()=>{
 const job:Pick<Job,'id'|'accountId'|'kind'|'options'>={id:randomUUID(),accountId:'fixture',kind:'codex',
  options:{cwd:'/tmp',prompt:'fixture',mode:'plan',profile:'companion'}};
 const path=join(root,'ui-preflight',`${job.id}.json`);
 requestUiPreflight({...job,kind:'life'},1000);
 requestUiPreflight({...job,options:{...job.options!,profile:'work'}},1000);
 assert.equal(existsSync(path),false);
 requestUiPreflight(job,1000);
 assert.deepEqual(JSON.parse(readFileSync(path,'utf8')),{schemaVersion:1,jobId:job.id,accountId:'fixture',requestedAt:1000,expiresAt:21000});
 clearUiPreflight(job.id);clearUiPreflight(job.id);
 assert.equal(existsSync(path),false);
 assert.throws(()=>requestUiPreflight({...job,id:'../outside'},1000),/Invalid job ID/);
});

test('scoped chats preflight only their verified desktop without collapsing sessions',async()=>{
  const {conversationAccount}=await import('../src/conversation-scope.js');
  for(const kind of ['private','group'] as const) {
    const base={accountId:'desktop-fixture',userId:'owner',transport:'desktop' as const};
    const roomId=kind==='group'?'room@chatroom':undefined;
    const account=conversationAccount(base,'peer',{kind,actorId:'alice',actorName:'A',conversationName:'room',
      conversationId:roomId??'alice'});
    const job={id:randomUUID(),kind:'codex' as const,accountId:account.accountId,options:{
      profile:'companion' as const,mode:'plan' as const,cwd:'/tmp',prompt:'',
      conversation:{accountId:account.accountId,person:account.person!,roomId,peerId:'peer'}}};
    const path=join(root,'ui-preflight',job.id+'.json');
    requestUiPreflight(job);
    assert.equal(JSON.parse(readFileSync(path,'utf8')).accountId,base.accountId);
    assert.notEqual(job.accountId,base.accountId);
    clearUiPreflight(job.id);
    job.options.conversation.person.accountId='desktop-other';
    requestUiPreflight(job);
    assert.ok(!existsSync(path));
  }
});

test('a long generation refreshes the inspection once as review starts, never after approval',async()=>{
  const {uiPreflightSchedule}=await import('../src/jobs.js');
  const id=randomUUID(),path=join(root,'ui-preflight',id+'.json');
  const schedule=uiPreflightSchedule({id,kind:'codex',accountId:'fixture',
    options:{cwd:'/tmp',prompt:'fixture',mode:'plan',profile:'companion'}});
  const review=(phase:string,at:number)=>schedule({type:'chat.persona_review',phase},at);
  review('checking',0);
  assert(!existsSync(path));
  schedule({type:'chat.generation',phase:'started'},1000);
  assert(existsSync(path));
  clearUiPreflight(id);
  review('checking',18999);
  assert(!existsSync(path));
  review('checking',19000);
  assert.equal(JSON.parse(readFileSync(path,'utf8')).expiresAt,39000);
  clearUiPreflight(id);
  review('repairing',20000);review('retrying',25000);review('approved',40000);
  assert(!existsSync(path));
});
