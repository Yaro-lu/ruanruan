import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ambientLifeCue } from '../src/life-actions.js';
import { createLifeStore, lifeOptions, type LifeBatch } from '../src/character-life.js';
import { dailyLifePlan } from '../src/life-day-plan.js';

const minute = 60_000;
const at = Date.parse('2026-11-02T10:00:00+08:00');
function fixture(t: TestContext, shift: 'early' | 'off' = 'early') {
  const directory = mkdtempSync(join(tmpdir(), 'life-ambient-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const life = createLifeStore(directory);
  life.saveDayPlan(JSON.stringify(dailyLifePlan(at, undefined, shift)), {}, at);
  return { directory, life };
}
function decision(batch: LifeBatch, notice?: { noticed: boolean; feeling?: string }, winner = 'continue') {
  const choices = batch.choices!.map(({ id }) => ({ id, score: id === winner ? 100 : 0,
    ...(id === winner && winner !== 'continue' ? { thread: 'none', outcome: '把柜台旁散落的小票放回夹子里。' } : {}) }));
  return { replyText: JSON.stringify({ choices, nextInMinutes: 60, notice }), commands: [], fileChanges: [] };
}

test('place and Beijing time determine a sparse window, including fleeting and lasting details', () => {
  const start = at - 120 * minute;
  const persistent = ambientLifeCue(start, 'shop');
  assert.ok(persistent);
  assert.deepEqual(ambientLifeCue(start + 239 * minute, 'shop'), persistent);
  assert.equal(ambientLifeCue(at, 'shop', { shop: persistent.slot }), undefined);
  assert.ok(ambientLifeCue(at, 'home', { shop: persistent.slot }));
  const later = at + 4 * 24 * 60 * minute;
  assert.equal(ambientLifeCue(later, 'shop')!.text, persistent.text);
  assert.equal(ambientLifeCue(later, 'shop', { [persistent.detailKey]: persistent.slot }), undefined);
  assert.equal(ambientLifeCue(at, 'unspecified'), undefined);
  const outside = Array.from({ length: 240 }, (_, i) => ambientLifeCue(start + i * minute, 'outside'));
  const visible = outside.flatMap((cue, index) => cue ? [index] : []);
  assert.ok(visible.length > 0 && visible.length < 240);
  assert.equal(visible.length, visible.at(-1)! - visible[0] + 1);
  assert.equal(new Set(outside.filter(cue => cue).map(cue => cue!.text)).size, 1);
  const samples = Array.from({ length: 120 }, (_, i) => ambientLifeCue(at + i * 240 * minute, 'shop'));
  assert.ok(samples.some(Boolean) && samples.filter(Boolean).length < samples.length / 2);
});

for (const noticed of [true, false]) test(`V2 can continue ${noticed ? 'noticing' : 'ignoring'} the surroundings exactly once across a restart`, t => {
  const { directory, life } = fixture(t);
  const batch = life.claim(at, true, true, 2)!;
  const cue = batch.ambientCue!;
  assert.ok(cue);
  const input = JSON.parse(lifeOptions(batch, directory, directory).prompt);
  assert.equal(input.surroundings, cue.text);
  assert.deepEqual(input.choices.map((c: {id: string}) => c.id), batch.choices!.map(c => c.id));
  assert.equal(life.chatSnapshot('person', cue.text, '', at).recent.length, 0);
  const response = decision(batch, { noticed, feeling: '颜色配得还挺有意思' });
  assert.equal(life.settle(batch, response, true, at + 1000), true);
  const resumed = createLifeStore(directory);
  assert.equal(resumed.settle(batch, response, true, at + 2000), false);
  const world = resumed.snapshot(at + 3000);
  assert.equal(world.pending, undefined);
  assert.equal(world.shareThought, undefined);
  assert.equal(world.recent.length, noticed ? 1 : 0);
  const memories = resumed.chatSnapshot('person', cue.text, '', at + 3000).recent;
  assert.equal(memories.length, noticed ? 1 : 0);
  if (noticed) {
    assert.equal(memories[0].source, 'simulation_observation');
    assert.equal(memories[0].summary, cue.text);
    assert.equal(memories[0].feeling, '颜色配得还挺有意思');
  }
  assert.equal(resumed.claim(at + 15 * minute, true, true, 2), undefined);
  const next = resumed.claim(at + 61 * minute, true, true, 2)!;
  assert.equal(next.ambientCue, undefined);
  const options = lifeOptions(next, directory, directory);
  assert.equal(JSON.parse(options.prompt).surroundings, undefined);
  assert.doesNotMatch(options.developerInstructions!, /surroundings/);
  assert.equal(resumed.settle(next, decision(next, { noticed: true, feeling: '凭空出现' }), true, next.at + 1000), true);
  assert.equal(resumed.snapshot(next.at + 2000).recent.length, noticed ? 1 : 0);
});

test('a failed heartbeat leaves the same detail available, and only the observation precedes an action outcome', t => {
  const { life } = fixture(t);
  const first = life.claim(at, true, true, 2)!;
  assert.ok(first.ambientCue);
  assert.equal(life.settle(first, decision(first, { noticed: true }), false, at + 1000), false);
  assert.equal(life.snapshot(at + 2000).recent.length, 0);
  const retryAt = at + 46 * minute;
  const next = life.claim(retryAt, true, true, 2)!;
  assert.deepEqual(next.ambientCue, first.ambientCue);
  const action = next.choices!.find(c => c.action)!;
  assert.equal(life.settle(next, decision(next, { noticed: true }, action.id), true, retryAt + 1000), true);
  const active = life.snapshot(retryAt + 2000);
  assert.ok(active.pending);
  assert.deepEqual(active.recent.map(row => row.summary), [next.ambientCue!.text]);
  const finished = life.snapshot(active.pending.endsAt + 1000);
  assert.deepEqual(finished.recent.map(row => row.summary), [next.ambientCue!.text, '把柜台旁散落的小票放回夹子里。']);
});

test('an observation generated alongside a private plan follows its scope and forgetting', t => {
  const { life } = fixture(t, 'off');
  life.observePlan({ text: '听歌', at, until: at + 120 * minute, messageId: 'said-music', scope: 'private:one' }, at);
  const batch = life.claim(at, true, true, 2)!;
  assert.ok(batch.choices!.some(row => row.originScope === 'private:one'));
  const cue = batch.ambientCue!;
  assert.ok(cue);
  assert.equal(life.settle(batch, decision(batch, { noticed: true, feeling: '想起私下聊过的事' }), true, at + 1000), true);
  assert.equal(life.recall(cue.text, 'private:one', '', at + 2000)[0]?.summary, cue.text);
  assert.deepEqual(life.recall(cue.text, 'group:other', '', at + 2000), []);
  life.forgetIntentionSources('private:one', ['said-music'], at + 3000);
  assert.deepEqual(life.recall(cue.text, 'private:one', '', at + 4000), []);
});
