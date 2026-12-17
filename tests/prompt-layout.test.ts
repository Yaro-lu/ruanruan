import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, symlinkSync, renameSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Session } from '../src/session.js';
const root = mkdtempSync(join(tmpdir(), 'editable-prompts-'));
process.env.WCB_DATA_DIR = root;
const { loadPersonaSnapshot, loadCharacterBackground, DEFAULT_PROMPT_DIRECTORY } = await import('../src/persona.js');
const { assembleEntryPrompt } = await import('../src/prompt.js');
const { createMemoryStore } = await import('../src/memory.js');
const { runConversationTurn } = await import('../src/chat-retry.js');
const { hasCharacterApproval } = await import('../src/character-review.js');
const { createLifeStore, lifeOptions } = await import('../src/character-life.js');
test.after(() => rmSync(root, { recursive: true, force: true }));
function fixture() {
  const dir = mkdtempSync(join(root, 'case-'));
  writeFileSync(join(dir, 'GENERATE.md'), '# 可以自由改标题\n\n## 固定背景\n\n背景甲：住杭州。\n\n## 表达方式\n\n表达甲：按自己想法说话。');
  writeFileSync(join(dir, 'REVIEW.md'), '审查甲：只检查确定事实。');
  return dir;
}
const response = (replyText: string) => ({ replyText, commands: [], fileChanges: [] });

test('two editable prompts take precedence and review text never becomes generation instructions', () => {
  const dir = fixture();
  writeFileSync(join(dir, 'persona.md'), '旧人设不得注入');
  const snapshot = loadPersonaSnapshot(true, dir)!;
  assert.equal(snapshot.version, 'ruanruan-core-v6');
  assert.deepEqual(snapshot.files.map(row => row.name), ['GENERATE.md', 'REVIEW.md']);
  assert.doesNotMatch(snapshot.instructions, /旧人设|审查甲/);
  assert.equal(snapshot.reviewInstructions, '审查甲：只检查确定事实。');
  assert.equal(snapshot.characterFacts, '背景甲：住杭州。');
  const entry = assembleEntryPrompt(snapshot, { kind: 'manual', reason: 'fixture', options: {} }, [], true);
  assert.ok(entry.developerInstructions.startsWith(snapshot.instructions));
  assert.doesNotMatch(entry.developerInstructions, /审查甲|角色自我介绍|不以满足请求/);
  assert.equal(entry.reviewInstructions, snapshot.reviewInstructions);
  assert.equal(entry.characterFacts, snapshot.characterFacts);
});

test('editing either file is picked up, and incomplete editable layouts do not silently fall back', () => {
  const dir = fixture(), first = loadPersonaSnapshot(true, dir)!;
  writeFileSync(join(dir, 'REVIEW.md'), '审查乙');
  const second = loadPersonaSnapshot(true, dir)!;
  assert.notEqual(first.fingerprint, second.fingerprint); assert.equal(second.instructions, first.instructions);
  writeFileSync(join(dir, 'GENERATE.md'), '# 换个标题也行\n\n新的生成要求');
  assert.equal(loadPersonaSnapshot(true, dir)!.instructions, '# 换个标题也行\n\n新的生成要求');
  writeFileSync(join(dir, 'REVIEW.md'), ''); assert.throws(() => loadPersonaSnapshot(true, dir), /提示词文件为空/);
  rmSync(join(dir, 'REVIEW.md')); assert.throws(() => loadPersonaSnapshot(true, dir), /ENOENT/);
});

test('edition bundles switch the complete generation/review pair and retain the core feature version', () => {
  const dir = fixture();
  for (const edition of ['V1', 'V2']) {
    const folder = join(dir, 'versions', edition); mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'VERSION.json'), JSON.stringify({ edition }));
    writeFileSync(join(folder, 'GENERATE.md'), `生成${edition}\n\n## 固定背景\n背景${edition}`);
    writeFileSync(join(folder, 'REVIEW.md'), `审稿${edition}`);
  }
  function select(edition: string) {
    symlinkSync(join('versions', edition), join(dir, 'next'), 'dir'); renameSync(join(dir, 'next'), join(dir, 'prompt-bundle'));
  }
  select('V1'); const old = loadPersonaSnapshot(true, dir)!;
  select('V2'); const current = loadPersonaSnapshot(true, dir)!;
  assert.equal(old.edition, 'V1'); assert.equal(old.reviewInstructions, '审稿V1');
  assert.equal(current.edition, 'V2'); assert.equal(current.version, 'ruanruan-core-v6');
  assert.equal(current.reviewInstructions, '审稿V2'); assert.notEqual(current.fingerprint, old.fingerprint);
  assert.equal(loadCharacterBackground(dir), '背景V2');
  select('V1'); assert.equal(loadPersonaSnapshot(true, dir)!.fingerprint, old.fingerprint);
  writeFileSync(join(dir, 'versions/V1/REVIEW.md'), '');
  assert.throws(() => loadPersonaSnapshot(true, dir), /提示词文件为空/, 'an incomplete bundle must not fall back to loose editable files');
});

test('V1 to V2 to V1 uses matching prompts on resumed turns and freezes the review policy of an in-flight turn', async () => {
  const dir = fixture();
  for (const edition of ['V1', 'V2']) {
    const folder = join(dir, 'versions', edition); mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'VERSION.json'), JSON.stringify({ edition }));
    for (const name of ['GENERATE.md', 'REVIEW.md'])
      writeFileSync(join(folder, name), readFileSync(join(DEFAULT_PROMPT_DIRECTORY, 'versions', edition, name)));
  }
  function select(edition: string) {
    symlinkSync(join('versions', edition), join(dir, 'next'), 'dir'); renameSync(join(dir, 'next'), join(dir, 'prompt-bundle'));
  }
  const memory = createMemoryStore('edition-turns', dir);
  const session: Session = { state: 'idle', workingDirectory: dir, memoryVersion: 1, companionVersion: 6 };
  for (const [index, edition] of ['V1', 'V2', 'V1'].entries()) {
    select(edition); const persona = loadPersonaSnapshot(true, dir)!;
    const entry = assembleEntryPrompt(persona, { kind: 'manual', reason: 'fixture', options: {} }, [], true);
    let generationCalls = 0, reviewCalls = 0;
    const result = await runConversationTurn({ ...entry, personaContext: persona, cwd: dir, mode: 'plan', profile: 'companion', prompt: '今天有点累' },
      session, memory, () => {}, async call => {
        if (call.profile === 'companion') {
          generationCalls++; assert.ok(call.developerInstructions!.startsWith(persona.instructions));
          assert.equal(call.injectDeveloperInstructionsOnResume, index > 0);
          assert.equal(call.personaContext?.fingerprint, persona.fingerprint);
          select(edition === 'V1' ? 'V2' : 'V1');
          return { ...response('那你先歇会儿。\n<<<RUANRUAN_STATE>>>{}'), threadId: 'same-real-conversation' };
        }
        reviewCalls++; assert.equal(call.developerInstructions, persona.reviewInstructions);
        return response('{"verdict":"pass","issues":[]}');
      });
    assert.ok(hasCharacterApproval(result)); assert.equal(session.threadId, 'same-real-conversation');
    assert.deepEqual([generationCalls, reviewCalls], [1, 1], 'versioning does not add an analysis model');
  }
  assert.equal(memory.load().notes.length, 0);
});

test('generation and review use their own current file on consecutive turns without changing the memory flow', async () => {
  const dir = fixture(), memory = createMemoryStore('editable', dir);
  const session: Session = { state: 'idle', workingDirectory: dir, memoryVersion: 1, companionVersion: 6 };
  let generations = 0, reviews = 0;
  for (const [index, marker] of ['甲', '乙'].entries()) {
    if (index) {
      writeFileSync(join(dir, 'GENERATE.md'), '生成乙\n\n## 固定背景\n\n背景乙\n\n## 表达方式\n\n表达乙');
      writeFileSync(join(dir, 'REVIEW.md'), '审查乙：不评价文风。');
    }
    const persona = loadPersonaSnapshot(true, dir)!;
    const entry = assembleEntryPrompt(persona, { kind: 'manual', reason: 'fixture', options: {} }, [], true);
    const result = await runConversationTurn({ ...entry, personaContext: persona, cwd: dir, mode: 'plan', profile: 'companion', prompt: '你好' },
      session, memory, () => {}, async call => {
        if (call.profile === 'companion') {
          generations++; assert.match(call.developerInstructions!, new RegExp(`表达${marker}`));
          assert.doesNotMatch(call.developerInstructions!, new RegExp(`审查${marker}`));
          assert.equal(call.injectDeveloperInstructionsOnResume, index > 0);
          return { ...response('你好。\n<<<RUANRUAN_STATE>>>{}'), threadId: 'existing-character-thread' };
        }
        reviews++; assert.equal(call.developerInstructions, persona.reviewInstructions);
        const data = JSON.parse(call.prompt.slice(call.prompt.indexOf('\n') + 1, call.prompt.lastIndexOf('\n')));
        assert.equal(data.factBasis.background, persona.characterFacts);
        assert.equal(data.context.characterFacts,undefined); assert.equal(data.context.persona, undefined);
        return response('{"verdict":"pass","issues":[]}');
      });
    assert.ok(hasCharacterApproval(result)); assert.equal(session.threadId, 'existing-character-thread');
  }
  assert.deepEqual([generations, reviews], [2, 2]);
  assert.equal(memory.load().notes.length, 0, 'unsent fixture replies do not become business memory');
});

test('background life reads the same fixed background and keeps the causal action branch', () => {
  const dir = fixture();
  assert.equal(loadCharacterBackground(dir), '背景甲：住杭州。');
  const life = createLifeStore(join(dir, 'life')), at = Date.parse('2026-11-02T10:00:00+08:00');
  const batch = life.claim(at, true)!; assert.ok(batch.causal);
  const options = lifeOptions(batch, dir, dir);
  assert.match(options.prompt, /背景甲/); assert.doesNotMatch(options.prompt, /表达甲|审查甲/);
  assert.match(options.prompt, /可执行行动availableActions/); assert.equal(options.profile, 'consolidation');
});

test('numbered character headings keep facts separate from dialogue rules and examples', () => {
  const dir = fixture();
  writeFileSync(join(dir, 'GENERATE.md'), '# 阮阮 · 角色生成提示词\n\n## 一、 核心任务与输出铁律\n台词规则\n\n## 二、 人物档案与日常\n21岁，住杭州，月薪6000元。\n\n## 三、 性格与选择\n性格规则\n\n## 七、 核心语感示例\n假设台词');
  const persona = loadPersonaSnapshot(true, dir)!;
  assert.equal(persona.characterFacts, '21岁，住杭州，月薪6000元。');
  assert.equal(loadCharacterBackground(dir), persona.characterFacts);
  const life = createLifeStore(join(dir, 'life'));
  const options = lifeOptions(life.claim(Date.parse('2026-11-04T10:00:00+08:00'), true)!, dir, dir);
  assert.match(options.prompt, /月薪6000元/);
  assert.doesNotMatch(options.prompt, /台词规则|性格规则|假设台词/);
  const entry = assembleEntryPrompt(persona, { kind: 'manual', reason: 'fixture', options: {} }, [], true);
  assert.match(entry.developerInstructions, /<<<RUANRUAN_STATE>>>/);
  assert.match(entry.developerInstructions, /<<<RUANRUAN_BREAK>>>/);
  assert.match(entry.developerInstructions, /imageRequestId=requestId/);
});

test('the current persona retains perspective, group voice and scene tool guidance', () => {
  const persona = loadPersonaSnapshot(true, DEFAULT_PROMPT_DIRECTORY)!;
  assert.match(persona.instructions, /视角锁定/);
  assert.match(persona.instructions, /群聊/);
  assert.match(persona.instructions, /character_scene/);
  assert.match(persona.characterFacts!, /阮阮，21岁，女/);
  assert.doesNotMatch(persona.characterFacts!, /月薪6000元|每月15日发薪|一面墙/);
  assert.doesNotMatch(persona.characterFacts!, /<<<RUANRUAN_STATE>>>|我看你才像AI/);
});

test('new and resumed turns read fresh shared life metrics and the current person relationship; review sees the same snapshot', async t => {
  const at = Date.parse('2026-11-04T10:00:00+08:00');
  t.mock.method(Date, 'now', () => at);
  const dir = fixture(), memory = createMemoryStore('metrics-context', dir);
  const other = createMemoryStore('other-context', dir);
  memory.life.claim(at, true);
  const session: Session = { state: 'idle', workingDirectory: dir, memoryVersion: 1, companionVersion: 6 };
  const persona = loadPersonaSnapshot(true, dir)!;
  const entry = assembleEntryPrompt(persona, { kind: 'manual', reason: 'fixture', options: {} }, [], true);
  const worlds: ReturnType<typeof memory.life.snapshot>[] = [];
  for (let index = 0; index < 2; index++) {
    if (index) {
      assert.equal(memory.life.metrics.spend('fixture-cup', 23, 'shopping', '杯子', at), true);
      memory.life.metrics.exert('fixture-day', -7, '上班有点累 但杯子很好看', at, 5);
      memory.socialObserve('peer', 'fixture-kindness', '我记得你喜欢蓝色',
        { intent: 'chat', effect: 'bonding', mode: 'reply', userQuote: '我记得你喜欢蓝色' }, at);
    }
    const expected = memory.life.snapshot(at).metrics;
    const expectedRelationship = memory.relationshipContext('peer', at);
    let actorContext = '';
    const result = await runConversationTurn({ ...entry, personaContext: persona, cwd: dir, mode: 'plan',
      profile: 'companion', prompt: '今天怎么样', conversation: { accountId: 'metrics-context', peerId: 'peer' } },
      session, memory, () => {}, async call => {
        if (call.profile === 'companion') {
          actorContext = call.prompt;
          const current = call.turnFacts!.state as any;
          const world = current.life;
          const encoded = JSON.parse(actorContext.split(/【持续生活与相处状态[^\n]*\n/u)[1].split('\n')[0]);
          assert.equal(encoded.life.metrics.finance.cash, expected.finance.cash);
          assert.deepEqual(world.metrics, expected);
          assert.deepEqual(current.interaction.relationship, expectedRelationship);
          worlds.push(world);
          return { ...response(`体力${expected.energy}，余额${expected.finance.cash}元。\n<<<RUANRUAN_STATE>>>{}`), threadId: 'mocked-metrics-thread' };
        }
        const data = JSON.parse(call.prompt.slice(call.prompt.indexOf('\n') + 1, call.prompt.lastIndexOf('\n'))),context=data.context;
        assert.deepEqual(data.factBasis.life.finance, expected.finance);
        assert.equal(data.factBasis.life.energy, expected.energy);
        assert.equal(context.facts.state.life,undefined);
        assert.equal(context.facts.state.interaction,undefined,'review does not re-evaluate relationship style');
        assert.equal(context.metrics, undefined, 'normal review reuses the actor snapshot instead of reading it twice');
        return response('{"verdict":"pass","issues":[]}');
      });
    assert.ok(hasCharacterApproval(result));
    assert.deepEqual(other.life.snapshot(at).metrics, expected, 'life values are shared across people');
    assert.equal(other.relationshipContext('peer', at).affinity!.affection, 0, 'relationship values remain personal');
  }
  assert.equal(worlds[1].metrics.finance.cash, worlds[0].metrics.finance.cash - 23);
  assert.equal(worlds[1].metrics.energy, worlds[0].metrics.energy - 7);
  assert.equal(worlds[1].metrics.mood.value, worlds[0].metrics.mood.value + 7);
});
