import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { closeSync, openSync } from 'node:fs';

export interface ConsolidationRetry {
  id: string; section: string; messageId: string; entry: unknown; error: string; attempts: number;
}
// Only failed, repairable extraction items are replayed. Successful siblings and
// the live journal cursor never have to roll back or repeat a whole model batch.
export function consolidationRetries(directory: string, peer: string) {
  const path = join(directory, 'consolidation-retries.sqlite3');
  function use<T>(fn: (db: DatabaseSync) => T): T {
    try { closeSync(openSync(path, 'wx', 0o600)); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
    const db = new DatabaseSync(path);
    try {
      db.exec(`PRAGMA busy_timeout=1000; PRAGMA journal_mode=WAL;
        CREATE TABLE IF NOT EXISTS retries(id TEXT PRIMARY KEY,peer TEXT NOT NULL,section TEXT NOT NULL,
          message_id TEXT NOT NULL,entry TEXT NOT NULL,error TEXT NOT NULL,attempts INTEGER NOT NULL,
          status TEXT NOT NULL,at INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS retry_pending ON retries(peer,status,at);`);
      return fn(db);
    } finally { db.close(); }
  }
  function reject(section: string, entry: any, error: string, repairable: boolean) {
    const messageId = typeof entry?.messageId === 'string' ? entry.messageId : '';
    const id = createHash('sha256').update(JSON.stringify([peer, section, messageId, entry?.fact?.attribute ?? ''])).digest('hex');
    use(db => db.prepare(`INSERT INTO retries VALUES(?,?,?,?,?,?,1,?,?) ON CONFLICT(id) DO UPDATE SET
      entry=excluded.entry,error=excluded.error,attempts=attempts+1,at=excluded.at,
      status=CASE WHEN attempts>=2 OR excluded.status='rejected' THEN 'rejected' ELSE 'pending' END`)
      .run(id, peer, section, messageId, JSON.stringify(entry ?? null), error.slice(0, 500), repairable ? 'pending' : 'rejected', Date.now()));
    return id;
  }
  function pending(since=0) {
    return use(db => db.prepare("SELECT * FROM retries WHERE peer=? AND status='pending' AND at>? ORDER BY at LIMIT 4").all(peer,since)
      .map(row => ({ id: String(row.id), section: String(row.section), messageId: String(row.message_id),
        entry: JSON.parse(String(row.entry)), error: String(row.error), attempts: Number(row.attempts) })));
  }
  function finish(ids: string[], failed: string[] = []) {
    use(db => { for (const id of ids) if (!failed.includes(id)) db.prepare("UPDATE retries SET status='resolved' WHERE id=? AND peer=?").run(id, peer); });
  }
  function defer(entry: unknown, messageId: string) {
    const id = reject('event', { ...(entry as object), messageId }, 'ambiguous_reference', false);
    use(db => db.prepare("UPDATE retries SET status='deferred' WHERE id=?").run(id));
    return id;
  }
  function deferred() {
    return use(db => db.prepare("SELECT message_id,entry FROM retries WHERE peer=? AND status='deferred' AND at>? ORDER BY at DESC LIMIT 4")
      .all(peer, Date.now() - 7 * 86400000).map(row => ({ messageId: String(row.message_id), entry: JSON.parse(String(row.entry)) })));
  }
  const retryable = (id: string) => use(db => !!db.prepare("SELECT 1 FROM retries WHERE id=? AND peer=? AND status='pending'").get(id, peer));
  return { reject, pending, finish, defer, deferred, retryable };

}
