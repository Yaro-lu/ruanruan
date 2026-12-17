import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { ConversationMessage } from '../src/conversation.js';
import type { MemoryDocument } from '../src/semantic-memory.js';
import type { ConsolidationBatch } from '../src/consolidation.js';

const root = mkdtempSync(join(tmpdir(), 'memory-selection-'));
process.env.WCB_DATA_DIR = root;
const { createMemoryStore } = await import('../src/memory.js');
const { createConversationStore } = await import('../src/conversation.js');
const { commitConsolidation } = await import('../src/consolidation.js');
const { createWechatTools } = await import('../src/wechat-tools.js');
const { placeholder, dayEnd, selectHits, presented } = await import('../src/memory-selection.js');
test.after(() => rmSync(root, { recursive: true, force: true }));
const now = Date.now() - 120000;
const person = { accountId: 'entry', actorId: 'one', audience: 'demo@chatroom' };
const member = (accountId: string) => ({ ...person, accountId });
function msg(seq: number, text: string, actor = 'one', group = person.audience): ConversationMessage {
  return { id: 'in:' + seq, seq, at: now + seq * 100, direction: 'in', profile: 'companion', text,
    payload: { chatContext: { kind: 'group', actorId: actor, actorName: '同名', conversationId: group } } };
}
function batch(account: string, messages: ConversationMessage[], upsert: unknown[] = [], events: unknown[] = [],
    context: Partial<ConsolidationBatch> = {}) {
  return commitConsolidation(account, { person: member(account), roomId: person.audience, after: 0, through: messages.at(-1)!.seq, messages, ...context },
    { replyText: JSON.stringify({ upsert, events, state: [] }), commands: [], fileChanges: [] });
}
const fact = (m: ConversationMessage, values: object) => ({ kind: 'fact', messageId: m.id, evidence: m.text,
  fact: { subject: 'user', attribute: '项目', ...values } });
const event = (m: ConversationMessage, action = 'create', batchRef = 'project') => ({
  action, messageId: m.id, evidence: m.text, batchRef, title: '整理照片', detail: m.text, state: 'planned' });
function chat(account: string) {
  const memory = createMemoryStore(account);
  const journal = createConversationStore(account, 'peer');
  const add = (id: string, text: string, direction: 'in'|'out' = 'in') => journal.record(direction,
    { message_id: id, client_id: id, item_list: [{ type: 1, text_item: { text } }] }, now, undefined, 'companion');
  return { memory, journal, add, index: memory.semantic('peer') };
}
test('correction reaches the note, its photo evidence, a separate self statement and tool recall without dropping the other speaker', async () => {
  const account = 'color-fix', { memory, journal, add, index } = chat(account);
  const a = add('photo', '照片说明 蓝色错误发型', 'out');
  const b = add('claim', '我还留着错误发型', 'out');
  const c = add('other', '我喜欢蓝色围巾');
  memory.applyDelivered([{ id: 'photo1', kind: 'character', messageId: a, text: '错误发型蓝色', evidence: '蓝色错误发型' }], journal.byIds([a]));
  index.refresh();
  assert.match(JSON.stringify((await index.search('错误发型蓝色')).hits), /错误发型/);
  mkdirSync(join(root, 'providers'), { recursive: true });
  const corrections = [{ accountId: account, at: new Date().toISOString(),
    invalidates: [{ sourceId: 'note:photo1', dimensions: ['style'] }, { sourceId: 'chat:' + b, dimensions: ['style'] }] },
    { accountId: 'unrelated', at: new Date().toISOString(), invalidates: [{ sourceId: 'chat:' + c, dimensions: ['color'] }] }];
  writeFileSync(join(root, 'providers', 'appearance-corrections.json'), JSON.stringify({ records: corrections }));
  assert.doesNotMatch(memory.prepareTurn('错误发型蓝色', true).text, /错误发型/);
  assert.equal(memory.recall('错误发型').length, 0);
  const result = await index.search('错误发型蓝色围巾', { force: true });
  assert.doesNotMatch(JSON.stringify(result.hits), /错误发型/);
  assert.deepEqual(result.hits.flatMap(r => r.sourceIds), [c]);
  const tool = await createWechatTools(account, 'peer').call('memory_recall', { query: '错误发型蓝色围巾', includeHistory: true });
  assert.doesNotMatch(JSON.stringify(tool), /错误发型/);
  assert.match(JSON.stringify(tool), /蓝色围巾/);
  assert.equal(memory.load().notes.length, 1);
  assert.equal(journal.byIds([a,b,c]).length, 3);
});
test('same-batch evidence links a plan, skips a duplicate fact, and cannot close a different person’s event', () => {
  const account = 'same-batch', m = createMemoryStore(account, undefined, member(account));
  const a = msg(1, '我计划整理照片'), b = msg(2, '整理好照片了', 'two'), c = msg(3, '我整理完照片了');
  const run = () => batch(account, [a,b,c], [fact(a, { assertion: 'plan' })], [event(a), event(b, 'complete'), event(c, 'complete')]);
  const result = run();
  assert.equal(result.saved, 2);
  assert.equal(result.rejected.length, 1);
  assert.equal(m.recallFacts('整理照片').length, 0);
  assert.equal(m.recallEvents('照片')[0].state, 'completed');
  run();
  const current = m.recallEvents('照片')[0];
  assert.equal(current.revision, 2);
  assert.equal(current.reinforcementCount, 2);
  assert.deepEqual(current.sources.map(s => s.messageId), [a.id,c.id]);
  const next = msg(4, '我换了个主意');
  assert.equal(batch(account, [next], [], [{...event(next,'cancel'), batchRef: undefined,
    eventId: current.id, expectedRevision: 2 }], {candidateEvents:[current]}).saved, 0);
});
test('a failed event or unrelated evidence does not swallow a valid fact', () => {
  const a = msg(1, '我打算整理照片');
  const result = batch('unresolved', [a], [fact(a, { assertion: 'plan' })], [event(a, 'complete')]);
  assert.equal(result.saved, 1);
  assert.equal(result.rejected.length, 1);
  assert.equal(createMemoryStore('unresolved', undefined, member('unresolved')).recallFacts('照片')[0].assertion, 'plan');
});
test('speaker IDs resolve to this source only, mismatched rooms and repeated ambiguous quotes are rejected', () => {
  const account = 'speaker', m = createMemoryStore(account, undefined, member(account));
  const a = msg(1, '我会写代码'), b = msg(2, a.text, 'two'), c = msg(3, a.text, 'one', 'wrong@chatroom');
  const res = batch(account, [a,b,c], [fact(a, {subject:'one'}), fact(c, {}), fact(b, {subject:'同名的朋友', assertion:'fact'})]);
  assert.equal(res.saved, 2); assert.equal(res.rejected.length, 1);
  const rows = m.factContext.store.search({scope:m.factContext.scope});
  assert.equal(rows.find(f => f.assertion === 'fact')!.subjectId, m.factContext.ownSubject);
  assert.equal(rows.find(f => f.assertion === 'reported')!.stable, false);
  assert.equal(m.recallFacts('代码').length, 1);
  assert.throws(() => m.rememberFacts([{subject:'user',attribute:'职业',evidence:a.text}], [a,b]), /归属/);
});
test('expired proposals remain history and relative days follow Beijing time', () => {
  const at = '2026-11-01T16:01:00Z';
  assert.equal(new Date(dayEnd('明晚见面',at)!).toISOString(),'2026-11-03T16:00:00.000Z');
  assert.equal(dayEnd('今晚或明天',at),undefined);
  const account = 'old-plans', m = createMemoryStore(account, undefined, member(account));
  const a = {...msg(1,'今晚整理照片'),at:Date.parse(at)};
  batch(account,[a],[],[event(a)]);
  assert.equal(m.recallEvents('照片').length,0);
  assert.equal(m.recallEvents('照片',true)[0].state,'planned');
  const { store, scope, ownSubject } = m.factContext;
  store.upsert({scope, subjectId: ownSubject, attribute:'计划', assertion:'plan',value:'整理照片',recordedAt:at,
    validTo:'2026-11-02T16:00:00Z',source:{messageId:a.id,at,quote:a.text,speakerId:ownSubject}});
  assert.equal(store.search({scope}).length,0);
  assert.equal(store.search({scope,includeHistory:true}).length,1);
});
test('media-only text is not evidence and duplicate projections leave space for independent results', () => {
  for (const t of ['[图片]','[表情包]','[视频]','当前微信版本不支持展示该内容，请升级至最新版本。']) assert.ok(placeholder(t));
  assert.ok(!placeholder('[图片] 这是我养的猫'));
  const doc = (id:string,kind='exchange',sourceIds=[id]): MemoryDocument => ({id,kind,sourceIds,at:now,text:id,provenance:'test'});
  const a = doc('a','fact',['m']), b = doc('b','fact',['m']);
  const list=[a,b,doc('chat','exchange',['m']),doc('c'),doc('d'),doc('e'),doc('f')];
  assert.deepEqual(selectHits(list).map(d=>d.id),['a','b','c','d','e']);
  assert.deepEqual(selectHits(list,{...presented([],[],[]),ids:new Set(['a','b']),sources:new Set(['m'])}).map(d=>d.id),['c','d','e','f']);
});


test('event correction hides obsolete evidence even on retry, preserves the audit trail and respects a past instant', async () => {
  const account = 'timeline';
  const { memory, journal, add, index } = chat(account);
  const id = add('old', '计划去白山'), replacement = add('new', '我说错了 是青山');
  const scope = memory.factContext.scope, actor = memory.factContext.ownSubject;
  const source = (messageId: string, shift: number) => ({ messageId, at: new Date(now + shift).toISOString(),
    quote: journal.byIds([messageId])[0].text, speakerId: actor });
  const first = memory.events.apply(scope, { action:'create', title:'白山', detail:'去白山', state:'planned',
    source:source(id,0), participants:[actor], reinforce:true });
  index.refresh();
  memory.events.apply(scope, { action:'correction', title:'青山', detail:'去青山', state:'planned',
    eventId:first.id, expectedRevision:1, source:source(replacement,3000), participants:[actor], reinforce:true });
  assert.equal(memory.events.history(first.id,scope).length,2);
  assert.equal(memory.events.timeline(first.id,scope).length,1);
  const blocked = memory.exclusions(true);
  assert.equal(blocked.message({id}), false);
  assert.equal(blocked.message({id:replacement}), true);
  const delayed = commitConsolidation(account, { messages:journal.byIds([id]), through:1, after:0 }, {
    commands:[], fileChanges:[], replyText:JSON.stringify({upsert:[fact(journal.byIds([id])[0],{})],state:[]})});
  assert.equal(delayed.saved,0);
  assert.equal(delayed.rejected.length,1);
  const tool = createWechatTools(account,'peer');
  const result = await tool.call('memory_recall',{query:'白山 青山',includeHistory:true});
  assert.doesNotMatch(JSON.stringify((result as any).events), /白山/);
  assert.doesNotMatch(JSON.stringify((result as any).messages), /白山/);
  assert.doesNotMatch(JSON.stringify((result as any).semantic), /白山/);
  const prior = await tool.call('memory_recall',{query:'白山',at:new Date(now-3000).toISOString()}) as any;
  assert.deepEqual(prior.events,[]);
  assert.deepEqual(prior.messages,[]);
  assert.equal(prior.semantic,undefined);
});
test('ordinary update retains past testimony while a retraction stays out of explicit history', async () => {
  for (const changeKind of ['update','correction'] as const) {
    const account = 'fact-' + changeKind;
    const { memory, add, index } = chat(account);
    const { store, scope, ownSubject } = memory.factContext;
    const oldId = add('first','常用红笔'), newId = add('next','常用紫笔');
    const write = (messageId: string, quote: string, when: number, prior?: string) =>
      store.upsert({ scope, subjectId: ownSubject, attribute:'文具', value:quote,
        ...(prior ? {supersedes:prior, changeKind} : {}), source: {messageId,quote,at:new Date(when).toISOString(),speakerId:ownSubject} });
    const old = write(oldId,'常用红笔',now);
    index.refresh();
    write(newId,'常用紫笔',now+1000,old.fact!.id);
    assert.doesNotMatch(JSON.stringify((await index.search('红笔 紫笔')).hits), /红笔/);
    const result = await createWechatTools(account,'peer').call('memory_recall',{query:'红笔 紫笔',includeHistory:true});
    assert.equal(JSON.stringify(result).includes('红笔'),changeKind==='update');
    assert.match(JSON.stringify(result),/紫笔/);
  }
});
test('a mixed group plan only deduplicates exact evidence from the same participant', async () => {
  const account = 'overlap';
  const m = createMemoryStore(account,undefined,member(account));
  const { store, scope, ownSubject } = m.factContext;
  const t = new Date(now).toISOString();
  const source = {messageId:'shared',at:t,quote:'计划整理照片',speakerId:ownSubject};
  store.upsert({ scope,subjectId:ownSubject,attribute:'工作计划',assertion:'plan',value:'整理照片',source });
  store.upsert({ scope,subjectId:ownSubject,attribute:'其他计划',assertion:'plan',value:'整理书架',
    source:{...source,quote:'计划整理书架'} });
  m.events.apply(scope,{action:'create',title:'整理照片',detail:'计划整理照片',state:'planned',participants:[ownSubject],source,reinforce:true});
  const index = m.semantic(person.audience);
  index.refresh();
  assert.deepEqual(m.recallFacts('整理照片书架').map(f=>f.value),['整理书架']);
  const result = await index.search('整理照片书架',{force:true});
  assert.equal(result.hits.filter(h=>h.kind==='fact').length,1);
  assert.equal(result.hits.filter(h=>h.kind==='event').length,1);
  assert.match(result.hits.find(h=>h.kind==='fact')!.text,/书架/);
  assert.equal(m.prepareTurn('周末喝什么咖啡',true).data!.events.length,0);
});
test('a member cannot overwrite a character note and a media placeholder cannot become a fact', () => {
  const a=msg(1,'我在山顶'), b=msg(2,'[视频]');
  const output=batch('character',[a,b],[{kind:'character',id:'trip',text:a.text,messageId:a.id,evidence:a.text},fact(b,{})]);
  assert.equal(output.saved,0);
  assert.equal(output.rejected.length,2);
});

test('attribution can withhold a claim but never promote a group or a third party to the speaker', () => {
  const account='attribution', team=msg(1,'我们做两种产品'), vague=msg(2,'也是那样的'), other=msg(3,'同事喜欢写字');
  const result=batch(account,[team,vague,other],[
    {...fact(team,{}),attribution:'team'},
    {...fact(team,{subject:'工作小组',stable:true,assertion:'fact'}),attribution:'team'},
    {...fact(vague,{}),attribution:'unclear'},
    {...fact(other,{subject:'同事'}),attribution:'self'}
  ],[{...event(team),attribution:'team'}]);
  assert.equal(result.saved,1);
  assert.equal(result.rejected.length,4);
  const m=createMemoryStore(account,undefined,member(account));
  const row=m.factContext.store.search({scope:m.factContext.scope})[0];
  assert.notEqual(row.subjectId,m.factContext.ownSubject);
  assert.equal(row.assertion,'reported');
  assert.equal(row.stable,false);
  assert.deepEqual(m.recallFacts('产品'),[]);
});
