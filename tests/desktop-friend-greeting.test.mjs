import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { greet } from '../desktop/friend_greeting.mjs';

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'friends-test-'));
  const db = new DatabaseSync(join(dir, 'channel.sqlite3'));
  t.after(() => { db.close(); rmSync(dir, {recursive:true}); });
  db.exec('CREATE TABLE outgoing(account,client,payload,status)');
  const contact = {peerId:'p1', username:'new1', uiLabel:'甲', actorUsername:'new1', kind:'private'};
  const config = {accountId:'desktop-test', enabled:true, multiUser:true, queueDirectory:dir,
    contacts:[contact], database:{selfUsername:'self'}};
  const input = {peer:'p1', username:'new1', name:'甲', text:'你好', since:Date.now()};
  const proof = {serverId:'123', senderUsername:'self', conversationUsername:'new1', text:'你好'};
  const calls = [];
  const sender = (_, opts) => ({sendText:async (...args) => {
    opts.beforeAuthorize();
    calls.push(args);
    return {messageIdPresent:true, desktopEvidence:{database:proof}};
  }});
  return {calls, proof, contact, db, input, run:()=>greet(input, ()=>config, sender)};
}

test('requires a confirmed receipt and stable client ID', async t => {
  const s = setup(t);
  assert.equal((await s.run()).status, 'sent');
  assert.deepEqual(s.calls[0].slice(0,3), ['p1','friend-greeting','你好']);
  s.db.prepare('INSERT INTO outgoing VALUES(?,?,?,?)').run('desktop-test',s.calls[0][3],'{}','uncertain');
  assert.equal((await s.run()).status, 'skipped_existing_delivery');
  assert.equal(s.calls.length, 1);
});
test('no greeting over an existing reply', async t => {
  const s = setup(t);
  s.db.prepare('INSERT INTO outgoing VALUES(?,?,?,?)').run('desktop-test','other',
    JSON.stringify({peerId:'p1',queuedAt:s.input.since}),'ready');
  assert.equal((await s.run()).status, 'skipped_existing_delivery');
  assert.equal(s.calls.length, 0);
});
test('rejects mismatched route', async t => {
  const s = setup(t);
  s.contact.kind = 'group';
  await assert.rejects(s.run, /Contact changed/);
  assert.equal(s.calls.length, 0);
});
test('unknown receipt never retried', async t => {
  const s = setup(t);
  s.proof.serverId = '';
  await assert.rejects(s.run, /Unverified/);
  assert.equal(s.calls.length, 1);
});
