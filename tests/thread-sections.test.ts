import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { characterSectionCoordinator, listCharacterThreads, isManagedCharacterThread } from '../src/thread-sections.js';

test('concurrent workers reuse one paginated native section and skip moves already confirmed by resume', async () => {
  let creates = 0;
  const moves: string[] = [];
  let saved: any;
  const rpc = async (method: string, p: any): Promise<any> => {
    if (method === 'threadSection/list') {
      if (!p.cursor) return { data: [{ id: 'pinned', name: 'Pinned' }], nextCursor: 'page2' };
      return { data: saved ? [saved] : [], nextCursor: null };
    }
    if (method === 'threadSection/create') { creates++; saved = { id: 'stable', name: '阮阮' }; return { section: saved }; }
    assert.equal(method, 'thread/section/move'); assert.equal(p.sectionId, 'stable'); moves.push(p.threadId); return {};
  };
  const coordinator = characterSectionCoordinator(rpc);
  await Promise.all(['a', 'b', 'c'].map(id => coordinator.ensure({ id, cwd: '/tmp', ephemeral: false })));
  assert.equal(creates, 1); assert.deepEqual(moves.sort(), ['a', 'b', 'c']);
  await characterSectionCoordinator(rpc).ensure({ id: 'a', cwd: '/tmp', ephemeral: false, section: saved });
  assert.equal(creates, 1); assert.equal(moves.length, 3, 'restart reuses persisted membership without reordering');
  saved = undefined;
  await coordinator.ensure({ id: 'a', cwd: '/tmp', ephemeral: false });
  assert.equal(creates, 2, 'deleted section is rediscovered rather than using a stale cached ID');
  await assert.rejects(coordinator.ensure({ id: 'ephemeral', cwd: '/tmp', ephemeral: true }), /Ephemeral/);
});

test('backfill uses business workspace and verified companion session references, never a title substring alone', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'wcb-sections-scope-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, 'sessions'));
  writeFileSync(join(directory, 'sessions', 'character.json'), JSON.stringify({ chatMode: 'companion', threadId: 'custom-name' }));
  writeFileSync(join(directory, 'sessions', 'work.json'), JSON.stringify({ chatMode: 'assistant', threadId: 'assistant' }));
  const cwd = join(directory, 'chat-workspace');
  const character = { id: 'formal', cwd, ephemeral: false, name: '微信 · 阮阮 · 群聊：群' };
  const others = [
    { ...character, id: 'assistant', name: '微信 · 助手' },
    { ...character, id: 'kang', cwd: '/kang/chat-workspace' },
    { ...character, id: 'developer', cwd: '/home/test-user/projects' },
    { ...character, id: 'review', ephemeral: true },
    { ...character, id: 'keyword-only', name: '讨论阮阮的代码' },
  ];
  const threads = await listCharacterThreads(directory, async (method, p) => {
    if (method === 'thread/list') {
      assert.equal(p.archived, false); assert.equal(p.cwd, cwd); assert.equal(p.useStateDbOnly, true);
      return { data: [character, ...others], nextCursor: null };
    }
    assert.equal(method, 'thread/read'); assert.equal(p.threadId, 'custom-name');
    return { thread: { ...character, id: 'custom-name', name: '用户自己的标题' } };
  });
  assert.deepEqual(threads.map(thread => thread.id), ['formal', 'custom-name']);
  for (const thread of others) assert.equal(isManagedCharacterThread(thread, directory), false);
});
