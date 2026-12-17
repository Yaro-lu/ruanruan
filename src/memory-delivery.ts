import {DatabaseSync} from 'node:sqlite';
import {join} from 'node:path';
import {revisionSettings,attributeOf,type RevisionPolicy} from './memory-changes.js';
import {assertRevisions,scopeOf,slotOf,fingerprint} from './memory-revisions.js';
import type {CharacterTurnFacts} from './turn-context.js';
import type {MemoryScope} from './memory-fact-store.js';

export type MemoryBinding={
  account:string; directory:string; scope:MemoryScope; actor:string;
  dependencies:string[]; complete:boolean; signature:string;
};
type Input=Omit<MemoryBinding,'signature'>;
function measure(input:Input,policy:RevisionPolicy) {
  const scope=scopeOf(input.scope);
  if(scope!==scopeOf(policy.scope)||policy.actor!==input.actor)throw Error('Memory audience changed');
  const keys=new Set(input.dependencies);
  const parts=(['facts','events'] as const).map(domain=>{
    const db=new DatabaseSync(join(input.directory,'memory-'+domain+'.sqlite3'),{readOnly:true});
    try {
      db.exec('PRAGMA busy_timeout=50; PRAGMA query_only=ON; BEGIN');
      assertRevisions(db,domain);
      const targetIds=new Set<string>();
      const rows=[...keys].filter(id=>id.startsWith(domain==='facts'?'fact:':'event:')).sort().map(id=>{
        const key=id.slice(id.indexOf(':')+1);
        if(domain==='facts'){
          const row=db.prepare(`SELECT subject_id,attribute,assertion,revision,status,valid_to FROM facts
            WHERE scope_key=? AND id=?`).get(scope,key);
          if(!row || ['reported','uncertain'].includes(String(row.assertion)) || ['forgotten','retracted'].includes(String(row.status)) ||
              (row.valid_to && Date.parse(String(row.valid_to))<=Date.now()))throw Error('Invalidated fact');
          targetIds.add(slotOf(String(row.subject_id),attributeOf(policy,String(row.attribute)).key));
          return [id,row.revision,row.status,row.valid_to];
        }
        const row=db.prepare('SELECT revision FROM events WHERE scope=? AND id=? AND forgotten=0').get(scope,key);
        if(!row)throw Error('Invalidated event');
        return [id,row.revision];
      });
      const heads=db.prepare('SELECT target,version FROM rr_heads WHERE scope=? ORDER BY target').all(scope)
        .filter(r=>input.complete||targetIds.has(String(r.target)));
      const pending=db.prepare(`SELECT target,version FROM rr_pending WHERE scope=? AND resolved IS NULL
         AND kind='conflict' ORDER BY target,version`).all(scope).filter(r=>input.complete||targetIds.has(String(r.target)));
      if(pending.some(r=>targetIds.has(String(r.target))))throw Error('Disputed dependency');
      // Erasure invalidates even unstructured remnants in prior model context.
      const barriers=db.prepare('SELECT target,generation FROM rr_barriers WHERE scope=? ORDER BY target').all(scope);
      return {domain,rows,heads,pending,barriers};
    }finally{db.close();}
  });
  return fingerprint([input,policy.attributes,parts]);
}
export function bindMemory(account:string,directory:string,policy:RevisionPolicy,turn?:CharacterTurnFacts,tools=false):MemoryBinding {
  const keys=new Set<string>();
  const add=(prefix:string,rows:unknown)=>{
    if(!Array.isArray(rows))return;
    for(const row of rows)if(typeof row?.id==='string')keys.add(prefix+row.id);
  };
  for(const note of turn?.notes??[]){
    const ref=(note as {factRecordId?:unknown})?.factRecordId;
    if(typeof ref==='string')keys.add('fact:'+ref);
  }
  add('fact:',turn?.facts);add('event:',turn?.events);add('',turn?.recalled);
  const dependencies=[...keys].sort();
  const complete=tools||!!turn?.references||!!turn?.notes.some(n=>!(n as any)?.factRecordId)||dependencies.some(id=>!id.startsWith('fact:')&&!id.startsWith('event:'));
  const input={account,directory,actor:policy.actor,scope:policy.scope,dependencies,complete};
  return {...input,signature:measure(input,policy)};
}
// The binding is host data. Re-open only an explicitly configured local root.
export function currentMemory(binding:MemoryBinding) {
  try {
    const {signature,...input}=binding;
    const settings=revisionSettings(input.account,input.directory);
    if(!settings)return false;
    return signature===measure(input,{...settings,scope:input.scope,actor:input.actor});
  } catch {return false;}
}
