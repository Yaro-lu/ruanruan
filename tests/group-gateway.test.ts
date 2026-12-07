import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, existsSync, writeFileSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDesktopStore } from '../src/desktop/store.js';
import type { DesktopConfig } from '../src/desktop/config.js';
import { databaseSourceId } from '../src/desktop/database-proof.js';

function fixture(t: any) {
  const root = mkdtempSync(join(tmpdir(), 'group-api-')); t.after(() => rmSync(root, { recursive: true, force: true }));
  let now = 1796000000000;
  const config: DesktopConfig = {
version: 1, enabled: true, accountId: 'desktop-test', ownerPeerId: 'owner', multiUser: true,
    queueDirectory: join(root, 'bridge'), exchangeDirectory: join(root, 'exchange'), identityDirectory: join(root, 'identities'),
    database: { accountDirectory: 'wxid_self_abcd', selfUsername: 'wxid_self', ownerUsername: 'wxid_owner' },
    contacts: [{ peerId: 'owner', username: 'wxid_owner', uiLabel: 'owner', identityNote: 'fixture' },
    { peerId: 'group', kind: 'group', username: 'example@chatroom', uiLabel: '示例群', identityNote: 'fixture', members: [{ username: 'alice', name: 'Alice' }] }]
};
  mkdirSync(config.exchangeDirectory);
  const store = createDesktopStore(config, () => now);
  const incoming = (n: number, text = 'hello') => {
    const proof = {
...config.database!, conversationUsername: 'example@chatroom', senderUsername: 'alice',
      shard: 'message/message_0.db', localId: n, serverId: String(1000 + n), createdAt: now, messageType: 1, text, atUsernames: ['wxid_self']
};
    return store.incoming({ peerId: 'group', uiLabel: '示例群', sourceMessageId: databaseSourceId(proof), text, database: proof });
  };
  const send = (extra: any = {}) => store.processorSend('admin', { accountId: config.accountId, roomId: 'example@chatroom', routeRevision: 1, requestId: 'reply-1', expiresAt: now + 60000, action: { type: 'message.send', text: 'hello', mentionMemberId: 'alice' }, ...extra });
  return { root, config, store, incoming, send, advance: () => now += 31000 };
}

test('default route keeps the existing companion entry', t => {
  const f = fixture(t); f.incoming(1); assert.equal(f.store.takeIncoming()?.message.from_user_id, 'group');
});

test('external group receives events without character identity or room memory writes', t => {
  const f = fixture(t); f.store.processorRoute('example@chatroom', 'admin', 0);
  f.incoming(1); f.incoming(1); assert.equal(f.store.takeIncoming(), undefined);
  assert.equal(existsSync(join(f.config.queueDirectory, 'rooms.sqlite3')), false);
  assert.equal(existsSync(f.config.identityDirectory!), false);
  const first = f.store.processorCall('admin', 'events.claim', {}); assert.equal(first.events.length, 1);
  assert.deepEqual(first.events[0].content.mentions, ['wxid_self']);
  assert.equal(f.store.processorCall('admin', 'events.claim', {}).events.length, 0);
  assert.equal(f.store.processorCall('stranger', 'events.claim', {}).events.length, 0);
  f.advance(); const second = f.store.processorCall('admin', 'events.claim', {});
  assert.equal(second.events[0].eventId, first.events[0].eventId);
  assert.throws(() => f.store.processorCall('admin', 'events.ack', { leaseId: first.leaseId, eventIds: [first.events[0].eventId] }), /LEASE_EXPIRED/);
  f.store.processorCall('admin', 'events.ack', { leaseId: second.leaseId, eventIds: [first.events[0].eventId] });
  assert.equal(f.store.processorCall('admin', 'events.claim', {}).events.length, 0);
});

test('native card titles remain metadata and native mentions and quoted speech remain distinct',t=>{
  const f=fixture(t);f.store.processorRoute('example@chatroom','admin',0);
  const add=(n:number,type:number,text:string,extra:any={})=>{
    const proof={...f.config.database!,conversationUsername:'example@chatroom',senderUsername:'alice',
      shard:'message/message_0.db',localId:n,serverId:String(9000+n),createdAt:1796000000000,
      messageType:type,text:type===49?'<msg><appmsg><type>33</type><title>示例地图-阮阮</title></appmsg></msg>':text,
      displayText:text,atUsernames:extra.mentions??[]};
    f.store.incoming({peerId:'group',uiLabel:'示例群',sourceMessageId:databaseSourceId(proof),text,database:proof,replyTo:extra.replyTo});
  };
  add(1,49,'示例地图-阮阮');
  add(2,49,'示例地图-阮阮',{mentions:['wxid_self']});
  add(3,49,'阮阮这个地图怎么用？',{replyTo:{actorId:'wxid_self',serverId:'123',kind:'text',text:'前文'}});
  add(4,1,'阮阮在吗');
  add(5,49,'别人的链接');
  const events=f.store.processorCall('admin','events.claim',{limit:10}).events;
  assert.equal(events[0].content.type,'card');
  assert.equal(events[0].content.text,'');
  assert.deepEqual(events[0].content.card,{title:'示例地图-阮阮'});
  assert.equal(events[0].content.nativeMessageType,49);
  assert.equal(events[0].content.addressedToSelf,false);
  assert.equal(events[1].content.type,'card');
  assert.equal(events[1].content.addressedToSelf,true);
  assert.equal(events[2].content.type,'text');
  assert.equal(events[2].content.text,'阮阮这个地图怎么用？');
  assert.equal(events[2].content.addressedToSelf,true);
  assert.equal(events[3].content.type,'text');
  assert.equal(events[3].content.text,'阮阮在吗');
  assert.equal(events[4].content.card.title,'别人的链接');
});
test('external submissions are durable idempotent and use shared authorized delivery', t => {
  const f = fixture(t); f.store.processorRoute('example@chatroom', 'admin', 0);
  const a = f.send(), b = f.send(); assert.equal(a.commandId, b.commandId);
  assert.throws(() => f.send({ action: { type: 'message.send', text: 'changed' } }), /reused/);
  assert.throws(() => f.store.processorSend('stranger', { accountId: f.config.accountId, roomId: 'example@chatroom', routeRevision: 1, requestId: 'forged', expiresAt: 1796000060000, action: { type: 'message.send', text: 'oops' } }), /ROUTE_CHANGED/);
  const claimed = f.store.claimDelivery()!; assert.equal(claimed.status, 'ready');
  f.store.assertUiAccess(claimed.leaseId);
  assert.throws(() => f.store.processorRoute('example@chatroom', 'other', 1), /ROOM_BUSY/);
  f.store.receipt({ id: claimed.id, leaseId: claimed.leaseId!, status: 'rejected', uiLabel: '示例群', error: 'pre-send failure' });
  assert.equal(f.send().status, 'rejected');
  assert.equal(f.store.claimDelivery(), undefined);
});
test('route switch rejects late results and transfers pending events as background', t => {
  const f = fixture(t); f.store.processorRoute('example@chatroom', 'admin', 0); f.incoming(1);
  f.store.processorRoute('example@chatroom', 'other', 1);
  assert.throws(() => f.send(), /ROUTE_CHANGED/);
  assert.equal(f.store.processorCall('admin', 'events.claim', {}).events.length, 0);
  const event = f.store.processorCall('other', 'events.claim', {}).events[0];
  assert.equal(event.contextOnly, true); assert.equal(event.routeRevision, 2);
  assert.throws(() => f.store.processorCall('admin', 'rooms.get', { roomId: 'example@chatroom' }), /ROOM_NOT_ASSIGNED/);
});

test('member familiarity uses records predating the roster change and returns only recognition',async t=>{
  const {createIdentityStore}=await import('../src/identity.js');
  const f=fixture(t);
  f.config.contacts[1].members!.push({username:'new',name:'New'});
  f.store.processorRoute('example@chatroom','admin',0);
  let clock=1000;
  t.mock.method(Date,'now',()=>clock);
  const identities=createIdentityStore(f.config.identityDirectory);
  identities.observe({platform:'wechat',channelAccountId:f.config.accountId,actorId:'alice'},[{name:'Alice',kind:'observed'}]);
  clock=3000;
  identities.observe({platform:'wechat',channelAccountId:f.config.accountId,actorId:'new'},[{name:'New',kind:'observed'}]);
  assert.deepEqual(f.store.processorCall('admin','members.familiarity',{roomId:'example@chatroom',memberId:'alice',before:2000}),{known:true});
  assert.deepEqual(f.store.processorCall('admin','members.familiarity',{roomId:'example@chatroom',memberId:'new',before:2000}),{known:false});
  assert.throws(()=>f.store.processorCall('admin','members.familiarity',{roomId:'example@chatroom',memberId:'outsider',before:2000}),/INVALID_ARGUMENT/);
  assert.throws(()=>f.store.processorCall('stranger','members.familiarity',{roomId:'example@chatroom',memberId:'alice',before:2000}),/ROOM_NOT_ASSIGNED/);
});

test('member identity refresh can target the changed group only',async t=>{
  const {syncDesktopIdentities}=await import('../src/desktop/identity.js');
  const f=fixture(t);
  const registry=syncDesktopIdentities(f.config,['group']);
  assert.ok(registry.view({platform:'wechat',channelAccountId:f.config.accountId,actorId:'alice'}));
  assert.equal(registry.view({platform:'wechat',channelAccountId:f.config.accountId,actorId:'wxid_owner'}),undefined);
  assert.throws(()=>syncDesktopIdentities(f.config,['missing']),/Unknown identity sync route/);
});

test('registered welcome images are scoped, pinned and delivered through existing image receipts',t=>{
  const f=fixture(t);f.store.processorRoute('example@chatroom','admin',0);
  const bytes=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=','base64');
  const file=join(f.root,'code.png');writeFileSync(file,bytes);
  f.config.processorAssets={code:{processorId:'admin',roomId:'example@chatroom',file,sha256:createHash('sha256').update(bytes).digest('hex')}};
  const args={accountId:f.config.accountId,roomId:'example@chatroom',routeRevision:1,requestId:'welcome-code',
    expiresAt:1796000060000,action:{type:'message.sendAsset',assetId:'code'}};
  const send=(overrides:any={})=>f.store.processorSend('admin',{...args,...overrides});
  assert.throws(()=>send({action:{type:'message.sendAsset',assetId:'missing'}}),/UNKNOWN_ASSET/);
  assert.throws(()=>send({action:{...args.action,file:'/etc/passwd'}}),/UNKNOWN_ASSET/);
  assert.throws(()=>f.store.processorSend('stranger',args),/ASSET_NOT_ASSIGNED/);
  const caps=f.store.processorCall('admin','capabilities.describe',{roomId:args.roomId});
  assert.deepEqual(caps.assets,[{assetId:'code',kind:'image'}]);
  assert.ok(!JSON.stringify(caps).includes(file));
  const a=send();assert.equal(send().commandId,a.commandId);
  const delivery=f.store.claimDelivery()!;
  assert.equal(delivery.kind,'image');assert.deepEqual(readFileSync(delivery.filePath!),bytes);
  const proof={...f.config.database!,conversationUsername:args.roomId,senderUsername:f.config.database!.selfUsername,
    shard:'message/message_0.db',localId:99,serverId:'99999',createdAt:1796000000000,messageType:3,text:'<img/>'};
  assert.throws(()=>f.store.receipt({id:a.commandId,leaseId:delivery.leaseId!,status:'sent',uiLabel:'示例群',database:{...proof,fileMd5:'0'.repeat(32)}}),/content/);
  f.store.receipt({id:a.commandId,leaseId:delivery.leaseId!,status:'sent',uiLabel:'示例群',database:{...proof,fileMd5:createHash('md5').update(bytes).digest('hex')}});
  assert.equal(f.store.processorCall('admin','commands.get',{commandId:a.commandId}).status,'succeeded');
  f.config.contacts.push({peerId:'other-room',username:'other@chatroom',uiLabel:'其他群',kind:'group',members:[],identityNote:'fixture'});
  f.store.processorRoute('other@chatroom','admin',0);
  assert.throws(()=>send({roomId:'other@chatroom',requestId:'wrong-room'}),/ASSET_NOT_ASSIGNED/);
  writeFileSync(file,'changed');
  assert.throws(()=>send({requestId:'new-code'}),/ASSET_CONTENT_CHANGED/);
  assert.equal(f.store.claimDelivery(),undefined);
});
