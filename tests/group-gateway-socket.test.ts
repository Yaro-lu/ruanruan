import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect } from 'node:net';
import { once } from 'node:events';
import { startGateway } from '../src/group-gateway/server.js';
import { createDesktopStore } from '../src/desktop/store.js';
import type { DesktopConfig } from '../src/desktop/config.js';
import { createHash } from 'node:crypto';

test('socket authenticates per connection and rejects internal desktop methods', async t => {
  const root = mkdtempSync(join(tmpdir(), 'gateway-socket-')), sock = join(root, 'gateway.sock'), key = join(root, 'keys.json');
  writeFileSync(key, JSON.stringify({ admin: 'a'.repeat(32) }));
  const gateway = startGateway(sock, key); await once(gateway.server, 'listening');
  const client = connect(sock); await once(client, 'connect');
  t.after(() => { client.destroy(); gateway.close(); setTimeout(() => rmSync(root, { recursive: true, force: true }), 30); });
  let sequence = 0;
  async function call(method: string, params: unknown = {}) {
    const response = once(client, 'data'); client.write(JSON.stringify({ protocolVersion: 1, id: ++sequence, method, params }) + '\n');
    return JSON.parse((await response)[0].toString());
  }
  assert.equal((await call('events.claim')).error.code, 'UNAUTHORIZED');
  assert.equal((await call('session.open', { processorId: 'admin', token: 'bad' })).error.code, 'UNAUTHORIZED');
  assert.equal((await call('session.open', { processorId: 'admin', token: 'a'.repeat(32) })).result.authenticated, true);
  // An unknown internal command is rejected before opening the channel database.
  assert.equal((await call('resume')).error.code, 'UNKNOWN_METHOD');
});

test('compiled gateway starts through its executable entry point', async t => {
  const { spawn } = await import('node:child_process');
  const { existsSync } = await import('node:fs');
  const root = mkdtempSync(join(tmpdir(), 'gateway-entry-')), sock = join(root, 'gateway.sock'), key = join(root, 'keys.json');
  writeFileSync(key, JSON.stringify({ admin: 'b'.repeat(32) }));
  const child = spawn(process.execPath, [new URL('../src/group-gateway/server.js', import.meta.url).pathname, sock, key], { stdio: 'ignore' });
  t.after(() => { child.kill('SIGTERM'); setTimeout(() => rmSync(root, { recursive: true, force: true }), 100); });
  for (let attempt = 0; attempt < 100 && !existsSync(sock) && child.exitCode === null; attempt++)await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(child.exitCode, null); assert.equal(existsSync(sock), true);
  const socket = connect(sock); await once(socket, 'connect'); socket.destroy();
});

test('a disconnected stale socket is recovered on restart', async t => {
  const { spawnSync } = await import('node:child_process');
  const root = mkdtempSync(join(tmpdir(), 'gateway-stale-'));
  const socketPath = join(root, 'gateway.sock');
  const credentialFile = join(root, 'credentials.json');
  writeFileSync(credentialFile, JSON.stringify({ admin: 'c'.repeat(32) }));
  const stale = spawnSync('python3', ['-c', 'import socket,sys; s=socket.socket(socket.AF_UNIX); s.bind(sys.argv[1])', socketPath]);
  assert.equal(stale.status, 0);
  const gateway = startGateway(socketPath, credentialFile);
  t.after(() => { gateway.close(); setTimeout(() => rmSync(root, { recursive: true, force: true }), 100); });
  await once(gateway.server, 'listening');
  const client = connect(socketPath);
  await once(client, 'connect');
  client.destroy();
});

test('socket uses a separate static image registry without changing bridge configuration',async t=>{
  const root=mkdtempSync(join(tmpdir(),'gateway-asset-'));
  const config:DesktopConfig={version:1,enabled:true,accountId:'desktop-test',ownerPeerId:'owner',multiUser:true,
    exchangeDirectory:join(root,'exchange'),queueDirectory:join(root,'queue'),
    database:{accountDirectory:'wxid_self_abcd',selfUsername:'wxid_self',ownerUsername:'wxid_owner'},
    contacts:[{peerId:'owner',uiLabel:'owner',identityNote:'fixture'},
      {peerId:'group',username:'room@chatroom',uiLabel:'群',kind:'group',members:[],identityNote:'fixture'}]};
  const path=join(root,'bridge.json'),registry=join(root,'assets.json'),image=join(root,'code.jpg');
  writeFileSync(path,JSON.stringify(config));writeFileSync(image,Buffer.from([255,216,255,217]));
  writeFileSync(registry,JSON.stringify({code:{processorId:'admin',roomId:'room@chatroom',file:image,
    sha256:createHash('sha256').update(Buffer.from([255,216,255,217])).digest('hex')}}));
  createDesktopStore(config).processorRoute('room@chatroom','admin',0);
  const previous=process.env.WCB_DESKTOP_CONFIG;process.env.WCB_DESKTOP_CONFIG=path;
  const credentials=join(root,'keys.json');writeFileSync(credentials,JSON.stringify({admin:'d'.repeat(32)}));
  const gateway=startGateway(join(root,'gateway.sock'),credentials,registry);await once(gateway.server,'listening');
  const client=connect(join(root,'gateway.sock'));await once(client,'connect');
  t.after(()=>{client.destroy();gateway.close();if(previous===undefined)delete process.env.WCB_DESKTOP_CONFIG;else process.env.WCB_DESKTOP_CONFIG=previous;
    setTimeout(()=>rmSync(root,{recursive:true,force:true}),50);});
  let id=0;
  async function call(method:string,params:unknown){const waiting=once(client,'data');client.write(JSON.stringify({protocolVersion:1,id:++id,method,params})+'\n');return JSON.parse((await waiting)[0].toString());}
  await call('session.open',{processorId:'admin',token:'d'.repeat(32)});
  assert.deepEqual((await call('capabilities.describe',{roomId:'room@chatroom'})).result.assets,[{assetId:'code',kind:'image'}]);
  const reply=await call('commands.submit',{accountId:config.accountId,roomId:'room@chatroom',routeRevision:1,requestId:'welcome',
    expiresAt:Date.now()+60000,action:{type:'message.sendAsset',assetId:'code'}});
  assert.equal(reply.result.status,'queued');
  writeFileSync(registry,'not-json');
  assert.equal((await call('rooms.get',{roomId:'room@chatroom'})).result.displayName,'群');
});
