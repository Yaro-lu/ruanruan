import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {DesktopContact,DesktopConfig} from '../src/desktop/config.js';
import {conversationalName,observeDesktopPerson} from '../src/desktop/identity.js';

test('search number stays in UI, private and room views preserve the same identity',t=>{
  const root=mkdtempSync(join(tmpdir(),'friend-label-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const config={accountId:'user',identityDirectory:root} as DesktopConfig;
  const profile={nickname:'小🦊✨',remark:'RR10001'};
  const contact:DesktopContact={peerId:'one',username:'uid',identityNote:'test',kind:'private',
    uiLabel:profile.remark,actorName:profile.remark,profile};
  const privateView=observeDesktopPerson(config,contact,'uid',profile.remark);
  assert.equal(conversationalName(contact,'uid'),profile.nickname);
  const room:DesktopContact={kind:'group',username:'group',peerId:'two',uiLabel:'room',identityNote:'test',
    members:[{name:profile.remark,username:'uid',mentionNames:[profile.remark,profile.nickname],
      profile:{...profile,roomNickname:'小狐狸'}}]};
  const roomView=observeDesktopPerson(config,room,'uid',profile.remark);
  assert.equal(roomView.id,privateView.id);
  assert.equal(conversationalName(room,'uid'),'小狐狸');
  assert.equal(room.members![0].name,'RR10001');
  assert.doesNotMatch(JSON.stringify([roomView,privateView]),/RR10001/u);
  profile.nickname='改名了';
  assert.equal(observeDesktopPerson(config,contact,'uid',profile.remark).id,privateView.id);
  assert.equal(conversationalName(contact,'uid'),'改名了');
  room.members!.push({name:'RR10001',username:'stranger'});
  assert.equal(conversationalName(room,'stranger'),'RR10001');
});
