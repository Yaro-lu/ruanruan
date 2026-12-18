import {createHash} from 'node:crypto';
import {existsSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {conversationPath} from './conversation.js';
import {desktopScopeId} from './conversation-scope.js';
import type {MemoryScope} from './memory-fact-store.js';

// An attributed utterance is not evidence of biography, a completed action,
// or a general rule. Never match by nickname, substring or chunk address.
export type SpeechUse='archive'|'context'|'occasion';
type Rule={id:string;enabled?:boolean;account:string;peer:string;scope:MemoryScope;
  message:string;at:number;sha256:string;payloadHash:string;use:SpeechUse};
const digest=(s:string)=>createHash('sha256').update(s).digest('hex');
function load(root:string):Rule[]{
  let raw:string;
  try{raw=readFileSync(join(root,'providers','memory-speech.json'),'utf8');}
  catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return [];throw e;}
  const data=JSON.parse(raw),ids=new Set<string>(),targets=new Set<string>();
  if(data?.version!==1||!Array.isArray(data.rules))throw Error('Invalid speech policy');
  for(const r of data.rules as Rule[]){
    if(!r||r.scope?.kind!=='group'||![r.id,r.account,r.peer,r.scope.id,r.message].every(s=>typeof s==='string'&&s.trim())||
      !['archive','context','occasion'].includes(r.use)||!r.message.startsWith(r.use==='occasion'?'in:':'out:')||
      !Number.isSafeInteger(r.at)||![r.sha256,r.payloadHash].every(x=>/^[a-f0-9]{64}$/.test(x))||
      (r.enabled!==undefined&&typeof r.enabled!=='boolean')||ids.has(r.id))throw Error('Invalid speech rule');
    const key=JSON.stringify([r.scope.id,r.message]);
    if(targets.has(key))throw Error('Conflicting speech rules');
    targets.add(key);ids.add(r.id);
  }
  return data.rules;
}

export function speechRules(root:string,scope:MemoryScope,account?:string,now=Date.now()){
  const active:Rule[]=[],direct=new Map<string,SpeechUse>(),hashes=new Map<string,SpeechUse>();
  const candidates=scope.kind==='group'?load(root).filter(r=>r.enabled!==false&&r.at<=now&&
    r.scope.id===scope.id&&(!account||r.account===account)):[];
  for(const peer of new Set(candidates.map(r=>r.peer))){
    const [platform,owner,room]=JSON.parse(scope.id);
    if(platform!=='wechat'||!owner||!room)continue;
    const key=desktopScopeId(owner,'group',room,'');
    const path=conversationPath(key,peer,root);
    if(!existsSync(path))continue;
    const db=new DatabaseSync(path,{readOnly:true});
    try{
      db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=60; BEGIN');
      const get=db.prepare(`SELECT m.text,m.payload FROM messages m JOIN contexts c ON m.id=c.message_id
        WHERE m.id=? AND m.at=? AND m.direction=? AND c.profile='companion'`);
      for(const r of candidates){
        if(r.account!==key||r.peer!==peer)continue;
        const inbound=r.use==='occasion';
        const row=get.get(r.message,r.at,inbound?'in':'out');
        if(!row||digest(String(row.text))!==r.sha256||digest(String(row.payload))!==r.payloadHash)continue;
        const p=JSON.parse(String(row.payload));
        if(p?.memoryPolicy?.excludeFromLongTerm)continue;
        if(inbound){
          const c=p?.chatContext;
          if(c?.kind!=='group'||c.conversationId!==room||!c.actorId)continue;
          for(const id of [p.desktopSourceId,p.roomEventId])if(id)direct.set(id,r.use);
        }else{
          const receipt=p?.desktop_receipt?.database;
          if(p?.to_user_id!==peer||receipt?.conversationUsername!==room||!receipt.sourceHash)continue;
          hashes.set(receipt.sourceHash,r.use);
        }
        active.push(r);direct.set(r.message,r.use);
      }
    }finally{db.close();}
  }
  const use=(id?:string)=>id?(direct.get(id)??(hashes.size?hashes.get(digest(id)):undefined)):undefined;
  function label<T extends {id:string}>(row:T){
    const speechUse=use(row.id);
    return speechUse?{...row,speechUse}:row;
  }
  return {active,use,label};
}
