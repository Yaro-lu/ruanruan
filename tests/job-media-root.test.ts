import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const directory = mkdtempSync(join(tmpdir(), 'media-root-'));
process.env.WCB_DATA_DIR = directory;
delete process.env.WCB_MEDIA_ROOT;
test.after(() => rmSync(directory, { recursive: true, force: true }));

test('catalog defaults to the application data directory and jobs inherit the configured media path', async t => {
  const { MEDIA_ROOT } = await import('../src/media-catalog.js');
  const { createJob, launchJob } = await import('../src/jobs.js');
  assert.equal(MEDIA_ROOT, join(directory, 'media'));
  const calls: (readonly string[])[] = [];
  t.mock.method(childProcess, 'execFileSync', (_command: string, args: readonly string[]) => {
    calls.push(args);
    return '';
  });
  syncBuiltinESMExports();
  try {
    const job = createJob({ accountId: 'desktop-fixture', kind: 'codex', userText: 'fixture',
      fromUserId: 'owner', contextToken: 'fixture', tempFiles: [],
      session: { workingDirectory: directory, state: 'idle' } });
    launchJob(job);
    process.env.WCB_MEDIA_ROOT = join(directory, 'custom media');
    launchJob(job);
    assert.deepEqual(calls.map(args => args.filter(arg => arg.startsWith('--setenv=WCB_MEDIA_ROOT='))),
      [[], ['--setenv=WCB_MEDIA_ROOT=' + process.env.WCB_MEDIA_ROOT]]);
  } finally {
    delete process.env.WCB_MEDIA_ROOT;
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});
