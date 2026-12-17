import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { MemoryScope } from './memory-fact-store.js';

export const fingerprint = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex');
export const revisionActions = ['write','verify','combine','shelve','withdraw','expire','retain','forget'] as const;
export type RevisionAction = typeof revisionActions[number];
export type RevisionDomain = 'facts' | 'events';
export const consumers = ['index','summary','context','asset'] as const;
export type Consumer = typeof consumers[number];
export type RevisionAccess = {
  scope: MemoryScope; actor: string; subject: string;
  authority: 'self' | 'report' | 'curator';
};
export type RevisionInput = {
  scope: MemoryScope; subject: string; key: string; action: RevisionAction;
  source: string; actor: string; item?: number; expected: number;
  reason: 'asserted'|'corrected'|'conflict'|'legacy'|'requested'|'lifecycle';
};
export function scopeOf(scope:MemoryScope) {
  if (!scope || !['group','private','work'].includes(scope.kind) || !scope.id?.trim()
      || scope.id !== scope.id.normalize('NFKC').trim() || scope.id.length>1000) throw Error('Invalid revision scope');
  return JSON.stringify([scope.kind,scope.id]);
}
export function slotOf(subject:string, key:string) {
  if (![subject,key].every(s=>typeof s==='string' && s.trim() && s===s.trim().normalize('NFKC') && s.length<=1000))
    throw Error('Invalid revision target');
  return fingerprint([subject,key]);
}

// Installed explicitly after the legacy schema. No read-side DDL or user_version changes.
const schema = [
  `CREATE TABLE rr_attributes(
    scope TEXT NOT NULL, original TEXT NOT NULL, stable_key TEXT NOT NULL,
    cardinality TEXT NOT NULL CHECK(cardinality IN ('one','many')), version INTEGER NOT NULL,
    PRIMARY KEY(scope,original));
  CREATE TABLE rr_heads(scope TEXT NOT NULL,target TEXT NOT NULL,version INTEGER NOT NULL,
    PRIMARY KEY(scope,target));
  CREATE TABLE rr_revisions(
    operation TEXT PRIMARY KEY,scope TEXT NOT NULL,target TEXT NOT NULL,
    previous INTEGER NOT NULL,version INTEGER NOT NULL CHECK(version=previous+1),
    action TEXT NOT NULL,source_ref TEXT NOT NULL,actor_ref TEXT NOT NULL,item INTEGER NOT NULL,
    reason TEXT NOT NULL,recorded INTEGER NOT NULL,signature TEXT NOT NULL,
    UNIQUE(scope,target,version));
  CREATE INDEX rr_sources ON rr_revisions(scope,source_ref,target);
  CREATE TABLE rr_pending(
    scope TEXT NOT NULL,target TEXT NOT NULL,version INTEGER NOT NULL,kind TEXT NOT NULL,
    resolved INTEGER, PRIMARY KEY(scope,target,version));
  CREATE INDEX rr_unresolved ON rr_pending(scope,target) WHERE resolved IS NULL;
  CREATE TABLE rr_barriers(
    scope TEXT NOT NULL,target TEXT NOT NULL,generation INTEGER NOT NULL,applied INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(scope,target));`,
  `CREATE TABLE rr_outbox(
    seq INTEGER PRIMARY KEY AUTOINCREMENT,scope TEXT NOT NULL,target TEXT NOT NULL,version INTEGER NOT NULL,
    consumer TEXT NOT NULL, priority INTEGER NOT NULL,created INTEGER NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,
    due INTEGER NOT NULL DEFAULT 0,lease TEXT,until_ms INTEGER NOT NULL DEFAULT 0,
    blocked INTEGER NOT NULL DEFAULT 0,done INTEGER, UNIQUE(scope,target,version,consumer));
  CREATE INDEX rr_due ON rr_outbox(consumer,priority DESC,due,seq) WHERE done IS NULL AND blocked=0;
  CREATE TABLE rr_watermarks(scope TEXT NOT NULL,target TEXT NOT NULL,consumer TEXT NOT NULL,
    version INTEGER NOT NULL, PRIMARY KEY(scope,target,consumer));`
];
export const migrationHashes = schema.map(fingerprint);
export function atomic<T>(db:DatabaseSync,fn:()=>T):T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result=fn();
    if(result && typeof (result as any).then==='function') throw Error('Asynchronous transaction');
    db.exec('COMMIT');
    return result;
  } catch(e) { db.exec('ROLLBACK'); throw e; }
}
function applied(db:DatabaseSync,domain:RevisionDomain) {
  const rows=db.prepare('SELECT step,domain,checksum FROM rr_migrations ORDER BY step').all();
  if(rows.some((r,i)=>r.step!==i+1 || r.domain!==domain || r.checksum!==migrationHashes[i]))
    throw Error('Unexpected revision migration');
  return rows.length;
}
export function migrateRevisions(db:DatabaseSync,domain:RevisionDomain,afterStep?:(step:number)=>void) {
  if(!['facts','events'].includes(domain) || !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(domain))
    throw Error('Initialize legacy store first');
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE name='rr_migrations'").get())
    atomic(db,()=>db.exec('CREATE TABLE IF NOT EXISTS rr_migrations(step INTEGER PRIMARY KEY,domain TEXT NOT NULL,checksum TEXT NOT NULL)'));
  for(let i=applied(db,domain);i<schema.length;i++) {
    atomic(db,()=>{
      if(applied(db,domain)>i)return;
      db.exec(schema[i]);
      db.prepare('INSERT INTO rr_migrations VALUES(?,?,?)').run(i+1,domain,migrationHashes[i]);
    });
    afterStep?.(i+1);
  }
}
export function assertRevisions(db:DatabaseSync,domain:RevisionDomain) {
  if(applied(db,domain)!==schema.length) throw Error('Incomplete revision migration');
}
export function head(db:DatabaseSync,scope:string,target:string) {
  return Number(db.prepare('SELECT version FROM rr_heads WHERE scope=? AND target=?').get(scope,target)?.version??0);
}

export type Mutation = { scope:string; target:string; version:number; operation:string };
export type CommitResult<T> = {duplicate:true;version:number} | {duplicate:false;version:number;result:T};
// The caller owns a BEGIN IMMEDIATE transaction and supplies authenticated identity
// independently of model output. The effect is synchronous, local SQL only.
export function commitRevision<T>(db:DatabaseSync,domain:RevisionDomain,access:RevisionAccess,input:RevisionInput,
    payload:unknown,effect:(m:Mutation)=>T):CommitResult<T> {
  if(!db.isTransaction) throw Error('Revision requires transaction');
  assertRevisions(db,domain);
  const {subject,key,action,source,actor,item=0,expected,reason}=input;
  const scope=scopeOf(input.scope), target=slotOf(subject,key);
  if(scope!==scopeOf(access.scope) || actor!==access.actor || subject!==access.subject ||
    !actor?.trim() || !source?.trim() || !Number.isSafeInteger(item) || item<0 ||
    !revisionActions.includes(action) || !['asserted','corrected','conflict','legacy','requested','lifecycle'].includes(reason) ||
    !(access.authority==='curator' || (access.authority==='self' && actor===subject) ||
      (access.authority==='report' && action==='shelve' && reason==='legacy')))
    throw Error('Unauthorized revision');
  const sourceRef=fingerprint([scope,actor,source]), operation=fingerprint([domain,scope,target,sourceRef,action,item]);
  const signature=fingerprint([payload,reason]);
  const barrier=db.prepare('SELECT generation FROM rr_barriers WHERE scope=? AND target=?').get(scope,target);
  if(barrier && action!=='forget') throw Error('Forgotten revision target');
  const previous=db.prepare('SELECT version,signature FROM rr_revisions WHERE operation=?').get(operation);
  if(previous){
    if(previous.signature!==signature)throw Error('Operation ID collision');
    return {duplicate:true,version:Number(previous.version)};
  }
  if(head(db,scope,target)!==expected)throw Error('Revision changed; realign candidates');
  const version=expected+1, now=Date.now();
  if(!Number.isSafeInteger(version))throw Error('Invalid revision version');
  db.prepare(`INSERT INTO rr_heads VALUES(?,?,?) ON CONFLICT(scope,target) DO UPDATE SET version=excluded.version`)
    .run(scope,target,version);
  if(action==='forget') db.prepare(`INSERT INTO rr_barriers VALUES(?,?,?,0) ON CONFLICT(scope,target)
    DO UPDATE SET generation=excluded.generation`).run(scope,target,version);
  const result=effect({scope,target,version,operation});
  if(result && typeof (result as any).then==='function')throw Error('Asynchronous revision');
  db.prepare('INSERT INTO rr_revisions VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(operation,scope,target,expected,version,action,sourceRef,fingerprint(actor),item,reason,now,signature);
  const enqueue=db.prepare(`INSERT INTO rr_outbox(scope,target,version,consumer,priority,created) VALUES(?,?,?,?,?,?)`);
  for(const consumer of consumers)
    enqueue.run(scope,target,version,consumer,Number(action==='forget'||action==='withdraw'),now);
  return {duplicate:false,version,result};
}
