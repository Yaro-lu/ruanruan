import {speechRules} from './memory-speech.js';
import {interpretations} from './memory-interpretations.js';
import {createHash} from 'node:crypto';
import {existsSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {conversationPath,type ConversationMessage} from './conversation.js';
import type {MemoryScope,StoredMemoryFact} from './memory-fact-store.js';

type Target = {id:string;revision:number;subject:string};
type Source = {message:string;at:number;sha256:string};
type Rule = Source & {
  id:string; account:string; peer:string; scope:MemoryScope;
} & (
  | {kind:'withdrawPhoto';asset:string}
  | {kind:'misattributed';facts:Target[];note:string}
  | {kind:'endPlan';facts:Target[];until:string;related?:Source[]}
);
const sameScope=(a:MemoryScope,b:MemoryScope)=>a.kind===b.kind&&a.id===b.id;
const present=(s:unknown)=>typeof s==='string'&&!!s.trim();
const validSource=(s:Source)=>present(s.message)&&Number.isSafeInteger(s.at)&&/^[a-f0-9]{64}$/.test(s.sha256);
function rules(directory:string):Rule[]{
  let contents:string;
  try{contents=readFileSync(join(directory,'providers','memory-read-corrections.json'),'utf8');}
  catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return [];throw e;}
  const data=JSON.parse(contents);
  const ids=new Set<string>();
  if(data.version!==1||!Array.isArray(data.rules))throw Error('Invalid read corrections');
  for(const r of data.rules as Rule[]){
    if(!r||!r.scope||!['group','private'].includes(r.scope.kind)||![r.scope.id,r.id,r.account,r.peer,r.message].every(present)
      ||ids.has(r.id)||!validSource(r))throw Error('Invalid correction binding');
    ids.add(r.id);
    if(r.kind==='endPlan'&&r.related!==undefined&&(!Array.isArray(r.related)||
      !r.related.every(s=>validSource(s)&&s.message.startsWith('in:')&&s.at>=r.at&&s.at<Date.parse(r.until))))
      throw Error('Invalid plan evidence');
    if(r.kind==='withdrawPhoto'){
      if(!r.message.startsWith('out:')||!/^rr_image_\d+$/.test(r.asset))throw Error('Invalid withdrawn photo');
    }else if(!r.message.startsWith('in:')||!Array.isArray(r.facts)||!r.facts.length||
      !r.facts.every(f=>present(f.id)&&present(f.subject)&&Number.isSafeInteger(f.revision))||
      !(r.kind==='misattributed'?present(r.note):r.kind==='endPlan'&&Date.parse(r.until)>r.at))
      throw Error('Invalid fact correction');
  }
  return data.rules;
}

// Only inspect the exact source, never search by nickname or text. A missing,
// edited or reclassified message cannot authorize a correction to a new row.
function verified(directory:string,r:Rule,source:Source=r){
  const path=conversationPath(r.account,r.peer,directory);
  if(!existsSync(path))return false;
  const db=new DatabaseSync(path,{readOnly:true});
  try{
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=60');
    const m=db.prepare(`SELECT m.text FROM messages m JOIN contexts c ON c.message_id=m.id
      WHERE m.id=? AND m.at=? AND m.direction=? AND c.profile='companion'
      AND NOT coalesce(json_extract(m.payload,'$.memoryPolicy.excludeFromLongTerm'),0)`)
      .get(source.message,source.at,r.kind==='withdrawPhoto'?'out':'in');
    return !!m&&createHash('sha256').update(String(m.text)).digest('hex')===source.sha256;
  }finally{db.close();}
}

// The portrait library belongs to the character and is shared by her chats.
// A withdrawn asset is ineligible even when requested again by its old ID.
export function withdrawnPhotos(directory:string){
  return new Set(rules(directory).flatMap(r=>r.kind==='withdrawPhoto'?[r.asset]:[]));
}

export function withdrawnPhotoMessages(directory:string,account:string){
  return new Set(rules(directory).flatMap(r=>r.kind==='withdrawPhoto'&&r.account===account&&verified(directory,r)?[r.message]:[]));
}

export function readCorrections(directory:string,scope:MemoryScope,account?:string,now=Date.now()){
  const speech=speechRules(directory,scope,account,now);
  const edits=interpretations(directory,scope,account,now);
  const active=rules(directory).filter(r=>sameScope(r.scope,scope)&&(!account||r.account===account)&&verified(directory,r));
  const expired=(r:Rule)=>r.kind==='endPlan'&&Date.parse(r.until)<=now;
  const blocked=active.flatMap(r=>{
    if(r.kind==='withdrawPhoto')return [r.message];
    if(r.kind!=='endPlan'||!expired(r))return [];
    const related=(r.related??[]).filter(s=>verified(directory,r,s));
    return [r.message,...related.map(s=>s.message)];
  });
  function fact(f:StoredMemoryFact):StoredMemoryFact|undefined{
    for(const r of active){
      if(r.kind==='withdrawPhoto'||!sameScope(r.scope,f.scope)||
        !r.facts.some(t=>t.id===f.id&&t.revision===f.revision&&t.subject===f.subjectId)||
        !f.sources.some(s=>s.messageId===r.message&&Date.parse(s.at)===r.at))continue;
      if(r.kind==='misattributed')return;
      if(f.assertion==='plan'&&Date.parse(f.validFrom)<Date.parse(r.until)&&
         (!f.validTo||Date.parse(f.validTo)>Date.parse(r.until)))return {...f,validTo:r.until};
    }
    return edits.parts(f)[0];
  }
  const note=(n:{id:string;source?:{messageId:string}})=>!active.some(r=>r.kind==='misattributed'&&
    r.note===n.id&&r.message===n.source?.messageId);
  // Only called AFTER normal journal eligibility, privacy and deletion checks.
  function history(row:ConversationMessage):ConversationMessage{
    if(!active.some(r=>r.kind==='withdrawPhoto'&&r.message===row.id&&r.at===row.at))return row;
    return {...row,text:'[曾发过图片，画面描述已纠正，不作为外貌依据]',payload:undefined};
  }
  return {blocked,fact,note,history,edits,speech,stamp:[...speech.active.map(r=>[r]),...edits.stamp,...active.map(r=>[r,expired(r),r.kind==='endPlan'?r.related?.filter(s=>blocked.includes(s.message)):undefined])]};
}
