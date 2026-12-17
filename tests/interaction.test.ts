import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {Job, JobStatus} from '../src/jobs.js';
import type {ChannelAccount, ChatContext} from '../src/wechat/channel.js';
import type {RequestSnapshot} from '../src/turn-context.js';

const root=mkdtempSync(join(tmpdir(),'turn-observe-'));
test.after(()=>rmSync(root,{recursive:true,force:true}));
const policyPath=join(root,'rules.json');
process.env.WCB_DATA_DIR=root;
process.env.WCB_TURN_OBSERVATION_FILE=policyPath;
const rule={accountId:'desktop-source',kind:'group',conversationId:'room-one',features:['requests','topic']};
const raw={version:1,revision:41,key:'ab'.repeat(32),rules:[rule,
  {...rule,conversationId:'room-two'},{...rule,kind:'private',conversationId:'friend'}]};
writeFileSync(policyPath,JSON.stringify(raw));
const {createJob,jobDir,readJob,readStatus,writeFinalStatus}=await import('../src/jobs.js');
const {observeJob,observeGeneration,countObserved,parseObservationPolicy}=await import('../src/interaction.js');
const {conversationAccount}=await import('../src/conversation-scope.js');

function fixture(room='room-one',actor='person-a') {
  const group=room!=='friend';
  const context:ChatContext={kind:group?'group':'private',conversationId:room,actorId:actor,
    actorName:'同名成员',conversationName:'会话',participation:group?'direct':undefined};
  const base:ChannelAccount={accountId:'desktop-source',userId:'owner',transport:'desktop',entryRole:'character'};
  const account=conversationAccount(base,'peer',context);
  const job:Job={id:'one',createdAt:500,accountId:account.accountId,kind:'codex',userText:'private text',
    fromUserId:'peer',contextToken:'sensitive',tempFiles:[],
    session:{workingDirectory:root,state:'idle',chatContext:context},
    options:{mode:'plan',profile:'companion',prompt:'private text',cwd:root,
      conversation:{accountId:account.accountId,peerId:'peer',person:account.person,
        roomId:group?room:undefined,messageIds:['input-a','input-a','input-b']},
      roomContext:group?{kind:'group',roomId:room,focus:context,participants:[],messages:[],hasEarlier:false}:undefined}};
  return {account,job};
}
const status:JobStatus={state:'completed',phase:'done',updatedAt:700,
  result:{replyText:'a draft',commands:[],fileChanges:[]}};

test('configuration errors, duplicate rules and unsupported features disable observation',()=>{
 for(const p of [null,{}, {...raw,version:2},{...raw,revision:0},{...raw,key:'short'},
     {...raw,rules:[rule,rule]},{...raw,rules:[{...rule,features:['send']}]}])
   assert.equal(parseObservationPolicy(p),undefined);
 const {job,account}=fixture();
 assert.equal(observeJob(job,account,parseObservationPolicy({...raw,rules:[]})),undefined);
 assert.equal(observeJob(job,account,parseObservationPolicy({...raw,rules:[{...rule,features:[]}]})),undefined);
});

test('unselected contacts, control, live, background and work jobs never get a trace',()=>{
 const {job,account}=fixture();
 assert.equal(observeJob(job,{...account,transport:'ilink'}),undefined);
 assert.equal(observeJob(job,{...account,entryRole:'control'}),undefined);
 assert.equal(observeJob({...job,kind:'life'},account),undefined);
 assert.equal(observeJob({...job,options:{...job.options!,profile:'work'}},account),undefined);
 const unselected=fixture('other-room');
 assert.equal(observeJob(unselected.job,unselected.account),undefined);
});

test('actor, room and source mismatches do not borrow another participant’s scope',()=>{
 for(const mutate of [
   (j:Job)=>{j.options!.conversation!.roomId='room-two';},
   (j:Job)=>{j.options!.roomContext!.focus={actorId:'other',actorName:'同名成员'};},
   (j:Job)=>{j.options!.conversation!.messageIds=[];},
   (j:Job)=>{j.session.chatContext!.participation='ambient';j.options!.roomContext!.focus={actorId:'person-a',actorName:'同名成员',participation:'direct'};},
   (j:Job)=>{j.options!.conversation!.person={accountId:'other',actorId:'person-a',audience:'room-one'};},
   (j:Job)=>{j.fromUserId='changed';},
 ]) {const {job,account}=fixture(); mutate(job);assert.equal(observeJob(job,account),undefined);}
});

test('observation is host-only, pinned and contains no user payload, key or raw identity',()=>{
 const {job,account}=fixture();const options=structuredClone(job.options);
 const saved=createJob(job,account);const turn=readJob(saved.id).observation!;
 assert.equal(turn.version,1);assert.equal(turn.policyRevision,41);
 assert.equal(turn.inputIds.length,2);assert.deepEqual(turn.anchorIds,[]);
 assert.deepEqual(readJob(saved.id).options,JSON.parse(JSON.stringify(options)));
 for(const text of ['input-a','room-one','desktop-source','person-a','peer',raw.key,'private text','sensitive','同名成员'])
   assert.ok(!JSON.stringify(turn).includes(text));
 assert.ok(!readFileSync(join(jobDir(saved.id),'job.json'),'utf8').includes(raw.key));
 writeFinalStatus(saved,status);
 assert.equal(readStatus(saved.id).observation?.outcome,'draft');
 assert.equal(readStatus(saved.id).observation?.attemptId,turn.attemptId);
 assert.ok(!('receipt' in readStatus(saved.id).observation!));
 assert.ok(!status.observation);
});

test('legacy jobs round-trip without new fields, including retries copied from observed jobs',()=>{
 const {job,account}=fixture();
 const one=createJob(job,account);
 const old=createJob(one);
 assert.equal(old.observation,undefined);
 writeFinalStatus(old,status);
 assert.deepEqual(readStatus(old.id),status);assert.deepEqual(readJob(old.id),JSON.parse(JSON.stringify(old)));
 const unselected=fixture('other-room');
 assert.equal(createJob(unselected.job,unselected.account).observation,undefined);
});

test('scope separates two same-name speakers, two groups and a private conversation',()=>{
 const turns=[fixture(),fixture('room-one','person-b'),fixture('room-two'),fixture('friend')].map(({job,account})=>observeJob(job,account)!);
 assert.equal(new Set(turns.map(t=>t.actor)).size,4);
 assert.equal(new Set(turns.map(t=>t.inputIds[0])).size,4);
 assert.equal(new Set(turns.map(t=>t.scope)).size,3);
 assert.equal(turns[3].relation,'private');
});

test('retry and duplicate status do not double count inputs or confirmed requests',()=>{
 const {job,account}=fixture();const turn=observeJob(job,account)!;
 const retry=observeJob({...job,id:'retry'},account)!;
 assert.equal(retry.snapshotId,turn.snapshotId);assert.notEqual(retry.attemptId,turn.attemptId);
 const result=observeGeneration(turn,status);
 const req:RequestSnapshot={requestId:'r',revision:1,state:'confirmed',inputIds:turn.inputIds};
 assert.deepEqual(countObserved([{turn,result,requests:[req]},{turn,result},{turn:retry,result,requests:[req]}]),
    {inputs:2,attempts:2,finished:1,confirmedRequests:1});
});

test('failure, silence, supersession and empty output are distinct from drafts',()=>{
 const {job,account}=fixture();const t=observeJob(job,account)!;
 const outcome=(patch:Partial<NonNullable<JobStatus['result']>>)=>observeGeneration(t,{...status,result:{...status.result!,...patch}});
 assert.equal(outcome({replyDisposition:'no_reply'}).outcome,'quiet');
 assert.equal(outcome({superseded:true}).outcome,'superseded');
 assert.equal(outcome({error:'failed'}).outcome,'failed');
 assert.equal(outcome({replyText:''}).outcome,'unknown');
 assert.equal(observeGeneration(t,{...status,state:'stopped'}).outcome,'stopped');
 assert.equal(outcome({superseded:true}).draftId,undefined);
});

test('a pinned persona requires the exact host fingerprint, including when metadata is absent',()=>{
 const {job,account}=fixture();
 const fingerprint='24'.repeat(32);
 const only=parseObservationPolicy({...raw,rules:[{...rule,personaFingerprint:fingerprint}]});
 assert.ok(only);
 assert.equal(observeJob(job,account,only),undefined);
 job.options!.personaContext={version:'fixture',fingerprint:'12'.repeat(32),files:[],bytes:0};
 assert.equal(observeJob(job,account,only),undefined);
 job.options!.personaContext.fingerprint=fingerprint;
 assert.equal(observeJob(job,account,only)?.personaFingerprint,fingerprint);
 assert.equal(parseObservationPolicy({...raw,rules:[{...rule,personaFingerprint:'bad'}]}),undefined);
});

test('partial scope matches and unconfirmed responses are never counted as confirmation',()=>{
 const {job,account}=fixture();const turn=observeJob(job,account)!;
 const request:RequestSnapshot={requestId:'r',revision:1,state:'confirmed',inputIds:turn.inputIds};
 const requests:RequestSnapshot[]=[{...request,state:'answered'},{...request,inputIds:[]},
    {...request,inputIds:[turn.inputIds[0],'outside']}];
 const result=observeGeneration(turn,status);
 assert.equal(countObserved([{turn,result,requests}]).confirmedRequests,0);
 assert.equal(countObserved([{turn,result:{...result,policyRevision:42}}]).finished,0);
});
