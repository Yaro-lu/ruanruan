import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDesktopStore } from '../src/desktop/store.js';
import type { DesktopConfig } from '../src/desktop/config.js';

test('status and idle poll coexist with a WAL writer, never reading uncommitted rows', t => {
  const dir=mkdtempSync(join(tmpdir(),'desktop-snapshot-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const config: DesktopConfig={version:1,accountId:'desktop-test',ownerPeerId:'owner',queueDirectory:dir,
    exchangeDirectory:dir,enabled:true,contacts:[{peerId:'owner',uiLabel:'owner',identityNote:'fixture'}]};
  const store=createDesktopStore(config);
  assert.equal(store.status().paused,false);
  const writer=new DatabaseSync(store.path);
  try {
    writer.exec('BEGIN IMMEDIATE');
    writer.prepare('INSERT INTO channel_pause VALUES(?,?)').run(config.accountId,JSON.stringify({reason:'test'}));
    assert.equal(store.status().paused,false);
    assert.equal(store.takeIncoming(),undefined);
    assert.deepEqual(store.mediaRequests(),[]);
    assert.deepEqual(store.processorCall("admin","events.claim",{}),{events:[]});
    assert.deepEqual(store.pendingReconciliation(),[]);
    writer.exec('COMMIT');
    assert.equal(store.status().paused,true);
    assert.equal(store.status().receivePaused,true);
  } finally { writer.close(); }
});
