import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {createDesktopStore} from '../src/desktop/store.js';
import {databaseSourceId} from '../src/desktop/database-proof.js';
import {prepareMediaForCodex, cleanupTempFiles} from '../src/wechat/media.js';

function fixture(t: import('node:test').TestContext) {
  const dir=mkdtempSync(join(tmpdir(),'rr-video-'));
  t.after(()=>rmSync(dir,{force:true,recursive:true}));
  const incoming=join(dir,'incoming');
  mkdirSync(incoming);
  const binding={accountDirectory:'self_1234',selfUsername:'self',ownerUsername:'owner'};
  const contacts=['owner','friend'].map(username=>({peerId:username,username,actorUsername:username,
    uiLabel:username,identityNote:'fixture',kind:'private' as const}));
  let clock=5000;
  const store=createDesktopStore({version:1,accountId:'desktop-test',ownerPeerId:'owner',enabled:true,
    queueDirectory:join(dir,'queue'),identityDirectory:join(dir,'ids'),exchangeDirectory:dir,
    multiUser:true, database:binding,contacts},()=>clock);
  function input(peer:string,id:number,video=false) {
    const database={...binding,conversationUsername:peer,senderUsername:peer,localId:id,serverId:String(id),
      createdAt:5000,shard:'message/message_0.db',messageType:video?43:1,
      text:video?'<msg/>':'hi',displayText:video?'[视频]':'hi'};
    return {peerId:peer,uiLabel:peer,sourceMessageId:databaseSourceId(database),text:database.displayText,database};
  }
  const msg=input('owner',1,true);
  const key=createHash('sha256').update(msg.sourceMessageId).digest('hex');
  const cover=join(incoming,key+'-cover.jpg');
  writeFileSync(cover,Buffer.from([255,216,255,217]));
  const pending={...msg,unavailableMedia:'video' as const,media:{kind:'video' as const,key,sourceId:msg.sourceMessageId,
    localPath:cover,status:'pending' as const,quality:'thumbnail' as const}};
  const path=join(incoming,key+'.mp4');
  writeFileSync(path,'fixture');
  return {store,pending,original:{...msg,attachment:{kind:'video' as const,path}},input,advance:(ms:number)=>{clock+=ms;}};
}

test('video waits for verified file while other private chats can proceed', t=>{
  const {store,pending,input,original}=fixture(t);
  store.incoming(pending);
  store.incoming(input('owner',2));
  store.incoming(input('friend',3));
  assert.equal(store.takeIncoming()?.message.from_user_id,'friend');
  assert.equal(store.takeIncoming(),undefined);
  store.incoming(original);
  const video=store.takeIncoming()!.message;
  assert.equal(video.unavailableMedia,undefined);
  assert.ok(video.localMedia?.localPath?.endsWith('.mp4'));
  assert.equal(store.takeIncoming()?.message.from_user_id,'owner');
  assert.equal(store.takeIncoming(),undefined);
});

test('video refresh does not reset deadline or re-open a finished request',async t=>{
  const {store,pending,original,advance}=fixture(t);
  store.incoming(pending);
  advance(20_000);
  store.incoming(pending);
  assert.equal(store.takeIncoming(),undefined);
  advance(2100);
  const item=store.takeIncoming()!;
  assert.equal(item.message.localMedia?.coverOnly,true);
  const result=await prepareMediaForCodex(item.message.localMedia!);
  try {
    assert.equal(result.imagePaths.length,1);
    assert.match(result.promptFragments.join(''),/只取得视频封面/);
  } finally { cleanupTempFiles(result.tempFiles); }
  store.finishIncoming(item.seq);
  store.incoming(original);
  store.incoming(pending);
  assert.equal(store.takeIncoming(),undefined);
  assert.ok(store.storedIncoming(pending.sourceMessageId)?.localMedia?.localPath?.endsWith('.mp4'));
});

test('cannot attach a different message cover',t=>{
  const {store,pending}=fixture(t);
  pending.media.localPath+='.other';
  assert.throws(()=>store.incoming(pending),/cover differs/);
});
