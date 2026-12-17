import {observeGender} from '../contact-gender.js';
import { dirname, join } from 'node:path';
import {createIdentityStore,type IdentityAlias} from '../identity.js';
import type {DesktopConfig,DesktopContact} from './config.js';

export const desktopIdentityDirectory=(config:DesktopConfig)=>config.identityDirectory??join(dirname(config.queueDirectory),'app');
export const desktopIdentityAccount=(config:DesktopConfig,actorId:string)=>({platform:'wechat' as const,channelAccountId:config.accountId,actorId});
// A managed search label is for WeChat controls only. Never export it as
// a preferred name, an alias or a private conversation title.
export function isSearchNumber(name?:string):boolean {
  return !!name && /^RR[1-9][0-9]{4,8}$/u.test(name);
}
export function conversationalName(contact:DesktopContact,actorId:string,fallback?:string):string {
  const member=contact.members?.find(m=>m.username===actorId);
  const profile=member?.profile??contact.profile;
  const shown=member?.name??fallback??contact.actorName??contact.uiLabel;
  if(!isSearchNumber(shown) || (member && !isSearchNumber(profile?.remark)))return shown;
  return profile?.roomNickname || profile?.nickname || '微信好友';
}
export function observeDesktopPerson(config:DesktopConfig,contact:DesktopContact,actorId:string,actorName?:string) {
  const member=contact.members?.find(m=>m.username===actorId),profile=member?.profile??contact.profile;
  const aliases:IdentityAlias[]=[];
  const reserved = isSearchNumber(profile?.remark) ? profile?.remark : undefined;
  const preferred=profile?.nickname || profile?.roomNickname || (actorName===reserved ? undefined : actorName);
  if(profile?.wechatId)aliases.push({name:profile.wechatId,kind:'handle'});
  if(profile?.nickname)aliases.push({name:profile.nickname,kind:'nickname'});
  if(profile?.remark)aliases.push({name:profile.remark,kind:'remark'});
  if(profile?.roomNickname&&contact.kind==='group')aliases.push({name:profile.roomNickname,kind:'room_nickname',scope:contact.username});
  for(const name of new Set([actorName,member?.name,...(member?.mentionNames??[])]))if(name)aliases.push({name,kind:'observed',scope:contact.kind==='group'?contact.username:'private'});
  const registry=createIdentityStore(desktopIdentityDirectory(config)),account=desktopIdentityAccount(config,actorId);
  registry.observe(account,aliases.filter(a=>a.name!==reserved),preferred);
  return registry.view(account,contact.kind==='group'?contact.username:'private')!;
}
export function syncDesktopIdentities(config:DesktopConfig, peerIds?:string[]) {
  if(peerIds?.some(id=>!config.contacts.some(c=>c.peerId===id)))throw Error('Unknown identity sync route');
  for(const contact of config.contacts.filter(contact=>!peerIds||peerIds.includes(contact.peerId))) {
    if(contact.kind==='group') {
      for(const member of contact.members??[])observeDesktopPerson(config,contact,member.username,member.name);
    } else if(contact.username) {
      const person=observeDesktopPerson(config,contact,contact.username,contact.actorName??contact.uiLabel);
      // Seed verified private friends when the address book is refreshed.
      // Group membership alone is not an encounter with an individual.
      if(config.enabled && config.database && contact.kind==='private' && contact.profile?.gender &&
        contact.actorUsername===contact.username && contact.username!==config.database.selfUsername){
        observeGender(desktopIdentityDirectory(config),person.id,'private',{profile:contact.profile.gender,
          source:contact.profile.genderSource,at:Date.now(),sequence:0});
      }
    }
  }
  return createIdentityStore(desktopIdentityDirectory(config));
}
