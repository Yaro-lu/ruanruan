import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {DATA_DIR} from './constants.js';

export type TimeMode = 'time' | 'observe' | 'enforce';
export type ChatLine = {
  speechUse?:import('./memory-speech.js').SpeechUse;
  at:number; direction:'in'|'out'; text:string; speakerId?:string; speakerName?:string;
  personId?:string; conversationId?:string; mentions?:string[]; replyTo?:Record<string,string>;
};
export type ChatLines = Map<string,ChatLine[]>;

function accountSettings(cfg:any,accountId:string) {
  const base=cfg?.allWechat?.accountId;
  if(cfg?.version!==1||typeof base!=='string'||!base.trim()||'rules' in cfg||cfg.allWechat.mode!=='enforce')return;
  const prefix=base+'-chat-';
  if(accountId===base || (accountId.startsWith(prefix)&&/^[a-f0-9]{24}$/.test(accountId.slice(prefix.length))))return cfg.allWechat;
}

export function memorySettings(accountId:string,dir=DATA_DIR) {
  try {
    const cfg=accountSettings(JSON.parse(readFileSync(join(dir,'providers','turn-evidence.json'),'utf8')),accountId);
    return {read:cfg?.memoryRead===true,write:cfg?.memoryWrite===true};
  } catch { return {read:false,write:false}; }
}

// Match only the desktop base account or the storage keys created by desktopScopeId.
export function timeMode(accountId:string,roomId?:string,peerId?:string,dir=DATA_DIR):TimeMode|undefined {
  if(!accountId || !(roomId||peerId))return;
  try {
    const cfg=JSON.parse(readFileSync(join(dir,'providers','turn-evidence.json'),'utf8'));
    if(cfg?.version!==1)return;
    if('allWechat' in cfg){
      return accountSettings(cfg,accountId)?.mode;
    }
    if(!Array.isArray(cfg.rules))return;
    const matches=cfg.rules.filter((r:any)=>r?.accountId===accountId && (roomId
      ? r.roomId===roomId && !r.peerId : r.peerId===peerId && !r.roomId));
    if(matches.length===1 && ['time','observe','enforce'].includes(matches[0].mode))return matches[0].mode;
  } catch { /* Missing or invalid optional rollout file leaves the current path intact. */ }
}

const day=86400000;
const offset=8*3600000;
const dateKey=(ms:number)=>new Date(ms).toISOString().slice(0,10);
function epoch(v:unknown):number {
  if(typeof v==='number')return v;
  if(typeof v!=='string')return NaN;
  if(/^\d{4}-\d\d-\d\d \d\d:\d\d(:\d\d)?$/.test(v))return Date.parse(v.replace(' ','T')+'+08:00');
  return /(?:Z|[+-]\d\d:\d\d)$/.test(v)?Date.parse(v):NaN;
}
// Only presentation copies use local time. Leave IDs, literal quotes, sort keys,
// storage timestamps, leases, source hashes and delivery dependencies untouched.
export function localStamp(value:unknown):string|undefined {
  const d=new Date(epoch(value)+offset);
  if(Number.isFinite(d.getTime()))return d.toISOString().slice(0,16).replace('T',' ');
}
export function dayLabel(value:unknown,now:string) {
  const n=Math.floor((epoch(now)+offset)/day)-Math.floor((epoch(value)+offset)/day);
  if(!Number.isFinite(n))return;
  return n===0?'今天':n===1?'昨天':n===2?'前天':n>0?n+'天前':-n+'天后';
}
export function calendar(now:string) {
  const start=Math.floor((epoch(now)+offset)/day)*day;
  if(!Number.isFinite(new Date(start).getTime()))return;
  return {today:dateKey(start),yesterday:dateKey(start-day),monday:dateKey(start-(new Date(start).getUTCDay()+6)%7*day)};
}
export const clockGuide='北京时间，按自然日。at是发言或来源时间，原话里的相对日期按当时理解。recalled 内的聊天只证明说过，不能证明计划成行或对别人适用。事件时间不明不猜。';

// Transform only host fields. Never parse a date-shaped string in user text.
const fields=new Set(['at','sourceAt','recordedAt','happenedAt','scheduledAt','validFrom','validTo','updatedAt','expiresAt','lastReinforcedAt']);
type Row=Record<string,any>;
export function localView(value:any):any {
  if(Array.isArray(value))return value.map(localView);
  if(!value || typeof value!=='object')return value;
  return Object.fromEntries(Object.entries(value).map(([key,v])=>[key,
    fields.has(key)?localStamp(v)??v:key==='payload'?v:localView(v)]));
}

// A chat hit can straddle midnight. Use the validated journal rows, not the
// last timestamp of a chunk or apparent timestamp prefixes inside its text.
export function chatView(hits:unknown[]|undefined,lines:ChatLines) {
  return hits?.map((hit:any)=>{
    const rows=lines.get(hit?.id);
    if(!rows)return hit;
    const {text, ...rest}=hit;
    return {...rest,lines:rows};
  });
}

export function memoryView<T extends Row>(rows:T,now:string):T {
  const out=localView(rows);
  for(const hit of out.recalled??[]) {
    if(hit.lines)continue;
    if(hit.at)hit.sourceDay=dayLabel(hit.at,now);
  }
  return out;
}
