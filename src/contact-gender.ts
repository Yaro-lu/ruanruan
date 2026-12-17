import {existsSync,openSync,closeSync,mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {logger} from './logger.js';

export type Gender='男'|'女';
type Decision=Gender|'clear';
interface Observation {profile?:Gender; source?:'moments'; text?:string; at:number; sequence:number}

const normalize=(raw:string)=>raw.normalize('NFKC').trim().replace(/^@阮阮[ ,]+/u,'').replace(/[。!~，,、\s]+$/u,'');

// Only the authenticated author's own plain message. Don't search quoted
// text, names, captions, relationship labels or a concatenated batch.
export function selfGender(raw:string):Decision|undefined {
  if(!raw || raw.length>96)return;
  const s=normalize(raw);
  if(/^(?:请)?(?:忘掉|忘记|删除|删掉|别记|不要记住|不要记)我(?:的)?性别(?:吧|了)?$/u.test(s))return 'clear';
  if(/[?？“”「」"'：\n]|如果|假如|假设|要是|比如|转发|开玩笑|骗你的|其实不是|难道|是不是|的话|才怪/u.test(s))return;
  const body=s.replace(/^(?:(?:你)?(?:搞错了|弄错了|记错了|认错了|说反了|叫错了)|更正一下|其实|告诉你)[, ]*/u,'')
    .replace(/^(?:别|不要)(?:再)?(?:把我当|叫我|喊我)(?:成)?(?:小哥哥|小姐姐|哥们|兄弟|帅哥|美女|姐姐|哥哥|大哥|男生|女生)了?[, ]*/u,'')
    .replace(/[, ]+(?:(?:别|不要)(?:再)?(?:叫我|喊我)(?:小哥哥|小姐姐|哥们|兄弟|帅哥|美女|姐姐|哥哥|大哥)了?|刚(?:才)?说的是我(?:哥|姐|弟|妹|朋友)|别叫错了|别搞错了|你记错了|你弄错了|记住了?)$/u,'');
  const m=/^(?:(?:我(?:其实|本人|才)?是(?:一个|个)?|本人(?:是)?)([男女])(?:的|生|性|孩子|孩|人)?|(?:我的?性别|性别)[: 是]*([男女])(?:性)?)(?:啊|呀|哦|啦|哈|呢|嘛|哎|诶|的)?$/u.exec(body);
  if(m)return (m[1]??m[2]) as Gender;
  const correction=/^我不是([男女])(?:的|生|性|人)?[, ]*(?:我)?是([男女])(?:的|生|性|人)?(?:啊|呀|啦)?$/u.exec(body);
  if(correction && correction[1]!==correction[2])return correction[2] as Gender;
  return;
}

const file='contact-gender.sqlite3';
function withDb<T>(directory:string,create:boolean,fn:(db:DatabaseSync)=>T):T|undefined {
  const folder=join(directory,'people'),path=join(folder,file);
  if(!create&&!existsSync(path))return;
  if(create){
    mkdirSync(folder,{recursive:true,mode:0o700});
    closeSync(openSync(path,'a',0o600));
  }
  const db=new DatabaseSync(path);
  try{
    db.exec('PRAGMA busy_timeout=100');
    if(create)db.exec("CREATE TABLE IF NOT EXISTS gender(person TEXT NOT NULL,audience TEXT NOT NULL,value TEXT CHECK(value IN ('男','女') OR value IS NULL),source TEXT NOT NULL,at INTEGER NOT NULL,seq INTEGER NOT NULL,PRIMARY KEY(person,audience)) WITHOUT ROWID");
    return fn(db);
  }finally{db.close();}
}

export function initializeContactGenders(directory:string) {
  withDb(directory,true,()=>undefined);
}

export function observeGender(directory:string,person:string,audience:string,input:Observation) {
  const own=selfGender(input.text??'');
  const source=own?'self':input.source==='moments'?'moments':'profile';
  const fallback=input.profile==='男'||input.profile==='女'?input.profile:undefined;
  // Negation invalidates the contradicted default. It never asserts the opposite.
  const denied=!own && input.text && input.text.length<=96 &&
    /^我不是([男女])(?:的|生|性|人|孩|孩子)[啊呀啦哦]?$/u.exec(normalize(input.text));
  if(!denied && source==='moments' && audience!=='private')return;
  const value=own??fallback;
  if(!person||!audience||(!value&&!denied)||!Number.isSafeInteger(input.at)||!Number.isSafeInteger(input.sequence))return;
  try{
    withDb(directory,true,db=>{
      if(denied){
        db.prepare(`INSERT INTO gender VALUES(?,?,NULL,'self',?,?)
          ON CONFLICT(person,audience) DO UPDATE SET value=NULL,source='self',at=excluded.at,seq=excluded.seq
          WHERE gender.value=? AND (gender.source!='self' OR (excluded.at,excluded.seq)>(gender.at,gender.seq))`)
          .run(person,audience,input.at,input.sequence,denied[1]);
        return;
      }
      // A private profile can supersede a Moments hint. Neither may undo a
      // self declaration or a forget request, even after a restart.
      db.prepare(`INSERT INTO gender VALUES(?,?,?,?,?,?)
        ON CONFLICT(person,audience) DO UPDATE SET value=excluded.value,source=excluded.source,at=excluded.at,seq=excluded.seq
        WHERE (excluded.source='self' AND (gender.source!='self' OR (excluded.at,excluded.seq)>(gender.at,gender.seq)))
           OR (excluded.source='profile' AND gender.source='moments')
           OR (excluded.source=gender.source AND gender.source!='self' AND excluded.value!=gender.value
               AND (excluded.at,excluded.seq)>(gender.at,gender.seq))`)
        .run(person,audience,value==='clear'?null:value!,source,input.at,input.sequence);
    });
  }catch{logger.warn('Contact gender update unavailable');}
}

export function contactGender(directory:string,person:string,audience:string):Gender|undefined {
  try{
    const v=withDb(directory,false,db=>db.prepare('SELECT value FROM gender WHERE person=? AND audience=?').get(person,audience)?.value);
    return v==='男'||v==='女'?v:undefined;
  }catch{logger.warn('Contact gender unavailable');return;}
}

export function clearGender(directory:string,audience:string,person?:string){
  if(!person&&audience==='private')return;
  withDb(directory,false,db=>person?db.prepare('DELETE FROM gender WHERE person=? AND audience=?').run(person,audience)
    :db.prepare('DELETE FROM gender WHERE audience=?').run(audience));
}
