import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { assertRevisions, atomic, consumers, head, scopeOf, type Consumer, type RevisionDomain } from './memory-revisions.js';
import type { MemoryScope } from './memory-fact-store.js';

type Row={seq:number;scope:string;target:string;version:number;priority:number;attempts:number;consumer:Consumer};
export type SyncClaim=Row & {lease:string;until:number;domain:RevisionDomain};
export type SyncResult='done'|'more'|'failed'|'interrupted';
type Clock=()=>number;
const LEASE=90_000, MAX_FAILURES=5;
const available=`SELECT o.seq,o.scope,o.target,o.version,o.consumer,o.priority,o.attempts FROM rr_outbox o
  JOIN rr_heads h ON h.scope=o.scope AND h.target=o.target AND h.version=o.version
  WHERE o.consumer=? AND o.scope=? AND o.done IS NULL AND o.blocked=0 AND o.due<=? AND o.until_ms<=?
  ORDER BY o.priority DESC,o.due,o.seq LIMIT 1`;

// Only the source owns job leases. Calls to the projection store happen after
// releasing the source transaction. A different process may advance the head.
export function createRevisionQueue(path:string,domain:RevisionDomain,recipient:MemoryScope,clock:Clock=Date.now) {
  const scope=scopeOf(recipient);
  function use<T>(write:boolean,fn:(db:DatabaseSync)=>T) {
    const db=new DatabaseSync(path,{readOnly:!write});
    try {
      db.exec('PRAGMA busy_timeout=75');
      assertRevisions(db,domain);
      return write?atomic(db,()=>fn(db)):fn(db);
    } finally {db.close();}
  }
  function peek(consumer:Consumer) {
    const now=clock();
    return use(false,db=>db.prepare(available).get(consumer,scope,now,now) as Row|undefined);
  }
  function claim(consumer:Consumer):SyncClaim|undefined {
    if(!peek(consumer))return;
    return use(true,db=>{
      const now=clock(),lease=randomUUID(),until=now+LEASE;
      const row=db.prepare(available).get(consumer,scope,now,now) as Row|undefined;
      if(!row)return;
      db.prepare('UPDATE rr_outbox SET lease=?,until_ms=? WHERE seq=?').run(lease,until,row.seq);
      return {...row,domain,lease,until};
    });
  }
  function valid(db:DatabaseSync,c:SyncClaim) {
    return c.domain===domain && c.scope===scope && c.version===head(db,scope,c.target) &&
      !!db.prepare(`SELECT 1 FROM rr_outbox WHERE seq=? AND scope=? AND target=? AND version=? AND consumer=?
        AND lease=? AND until_ms>? AND done IS NULL AND blocked=0`)
        .get(c.seq,scope,c.target,c.version,c.consumer,c.lease,clock());
  }
  function finish(c:SyncClaim,result:SyncResult) {
    return use(true,db=>{
      if(!valid(db,c))return 'stale' as const;
      const now=clock();
      if(result!=='done'){
        const attempts=c.attempts+Number(result==='failed');
        const blocked=attempts>=MAX_FAILURES;
        const delay=result==='failed'?Math.min(900_000,30_000*2**(attempts-1)):30_000;
        db.prepare('UPDATE rr_outbox SET attempts=?,due=?,blocked=?,lease=NULL,until_ms=0 WHERE seq=?')
          .run(attempts,now+delay,Number(blocked),c.seq);
        return blocked?'blocked' as const:'retry' as const;
      }
      // Only a completed newer projection covers unfinished earlier versions.
      db.prepare(`INSERT INTO rr_watermarks VALUES(?,?,?,?) ON CONFLICT(scope,target,consumer)
        DO UPDATE SET version=MAX(version,excluded.version)`).run(scope,c.target,c.consumer,c.version);
      db.prepare(`UPDATE rr_outbox SET done=?,lease=NULL,until_ms=0
        WHERE scope=? AND target=? AND consumer=? AND version<=? AND done IS NULL`)
        .run(now,scope,c.target,c.consumer,c.version);
      db.prepare(`UPDATE rr_barriers SET applied=generation WHERE scope=? AND target=? AND generation<=?
        AND NOT EXISTS(SELECT 1 FROM rr_outbox WHERE scope=? AND target=? AND done IS NULL)`)
        .run(scope,c.target,c.version,scope,c.target);
      return 'ack' as const;
    });
  }
  function retry(seq:number) {
    return use(true,db=>db.prepare(`UPDATE rr_outbox SET blocked=0,attempts=0,due=0
      WHERE scope=? AND seq=? AND blocked=1 AND done IS NULL`).run(scope,seq).changes===1);
  }
  function status() {
    return use(false,db=>{
      const row=db.prepare(`SELECT count(*) n,MIN(created) oldest,SUM(blocked) blocked,
        MIN(MAX(due,until_ms)) FILTER(WHERE blocked=0) due FROM rr_outbox o
        WHERE scope=? AND done IS NULL AND version=(SELECT version FROM rr_heads WHERE scope=o.scope AND target=o.target)`).get(scope)!;
      return {pending:Number(row.n),blocked:Number(row.blocked??0),oldestMs:row.oldest==null?0:Math.max(0,clock()-Number(row.oldest)),
        due:row.due==null?undefined:Number(row.due)};
    });
  }
  return {domain,peek,claim,finish,retry,status,current:(c:SyncClaim)=>use(false,db=>valid(db,c))};
}
export type RevisionQueue=ReturnType<typeof createRevisionQueue>;
export type SyncHandler=(c:SyncClaim,current:()=>boolean)=>Promise<'done'|'more'>;
export async function drainChanges(queues:RevisionQueue[],signal:AbortSignal,apply:SyncHandler,
    alert:(domain:RevisionDomain,consumer:Consumer)=>void,limit=8){
  let advanced=0;
  for(let i=0;i<limit&&!signal.aborted;i++){
    const options=queues.flatMap(queue=>consumers.flatMap(consumer=>{
      const entry=queue.peek(consumer);
      return entry?[{queue,entry}]:[];
    }));
    // Revoke stale derived permissions before ordinary indexing.
    const rank={context:0,asset:1,summary:2,index:3};
    const first=options.sort((a,b)=>b.entry.priority-a.entry.priority ||
      rank[a.entry.consumer]-rank[b.entry.consumer] || a.entry.seq-b.entry.seq)[0];
    if(!first)break;
    const {queue,entry}=first;
    const job=queue.claim(entry.consumer);
    if(!job)continue;
    const current=()=>!signal.aborted&&queue.current(job);
    let result:SyncResult;
    try {result=current()?await apply(job,current):'interrupted';}
    catch { result='failed'; }
    const state=queue.finish(job,signal.aborted?'interrupted':result);
    if(state==='blocked')alert(queue.domain,job.consumer);
    if(state==='ack')advanced++;
  }
  const statuses=queues.map(q=>q.status());
  return {advanced,pending:statuses.reduce((n,x)=>n+x.pending,0),
    more:statuses.some(x=>x.pending>x.blocked),blocked:statuses.reduce((n,x)=>n+x.blocked,0)};
}
