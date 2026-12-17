import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { DesktopConfig, DesktopContact } from '../desktop/config.js';
import { conversationalName } from '../desktop/identity.js';
import type { VisibleIncoming } from '../desktop/store.js';

export function gatewaySchema(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS processor_routes(account TEXT,room TEXT,processor TEXT,revision INTEGER,start_seq INTEGER,PRIMARY KEY(account,room));
    CREATE TABLE IF NOT EXISTS processor_events(id TEXT PRIMARY KEY,account TEXT,room TEXT,processor TEXT,revision INTEGER,source TEXT,payload TEXT,fingerprint TEXT,lease TEXT,lease_until INTEGER DEFAULT 0,acked INTEGER DEFAULT 0);`);
  db.exec('CREATE INDEX IF NOT EXISTS processor_event_order ON processor_events(account,room,acked);');
}
export function externalRoute(db: DatabaseSync, account: string, room: string): any {
  return db.prepare('SELECT * FROM processor_routes WHERE account=? AND room=?').get(account, room);
}
export function gatewayIncoming(db: DatabaseSync, config: DesktopConfig, contact: DesktopContact, input: VisibleIncoming, fingerprint: string, now: number) {
  const proof = input.database;
  if (contact.kind !== 'group' || !proof) return;
  const route = externalRoute(db, config.accountId, contact.username!);
  if (!route || route.processor === 'ruanruan') return;
  const source = `${proof.selfUsername}:${proof.conversationUsername}:${proof.serverId}`;
  const previous: any = db.prepare('SELECT * FROM processor_events WHERE account=? AND room=? AND source=? ORDER BY rowid DESC LIMIT 1').get(config.accountId, contact.username!, source);
  if (previous?.fingerprint === fingerprint) return { seq: 0, duplicate: true };
  const id = randomUUID();
  // Native app-message titles describe a shared card; they are not spoken text.
  // Quoted replies also use native type 49, but their visible text is real speech.
  const sharedCard = proof.messageType === 49 && !input.replyTo;
  const addressedToSelf = (proof.atUsernames ?? []).includes(proof.selfUsername)
    || input.replyTo?.actorId === proof.selfUsername;
  const payload = {
protocolVersion: 1, eventId: id, eventType: previous ? 'message.updated' : 'message.received',
    accountId: config.accountId, roomId: contact.username, routeRevision: route.revision, messageId: source,
    occurredAt: proof.createdAt, receivedAt: now, sender: { id: proof.senderUsername, displayName: conversationalName(contact,proof.senderUsername,input.actor?.name ?? proof.senderUsername) },
    self: proof.senderUsername === proof.selfUsername, contextOnly: !!previous || !!input.contextOnly || proof.senderUsername === proof.selfUsername,
    content: { type: sharedCard ? 'card' : input.media?.kind ?? 'text',
      text: sharedCard ? '' : input.text,
      ...(sharedCard ? {card: {title: input.text}} : {}),
      nativeMessageType: proof.messageType, addressedToSelf,
      mentions: proof.atUsernames ?? [], replyTo: input.replyTo ?? null, media: input.media ? [{ kind: input.media.kind, status: input.media.status, key: input.media.key }] : [] }
};
  db.prepare('INSERT INTO processor_events(id,account,room,processor,revision,source,payload,fingerprint) VALUES(?,?,?,?,?,?,?,?)')
    .run(id, config.accountId, contact.username!, route.processor, route.revision, source, JSON.stringify(payload), fingerprint);
  return { seq: 0, duplicate: !!previous };
}
export function gatewayLease(db: DatabaseSync, account: string, processor: string, now: number, limit = 20) {
  const rooms = db.prepare(`SELECT * FROM processor_routes r WHERE account=? AND processor=? AND NOT EXISTS
    (SELECT 1 FROM processor_events e WHERE e.account=r.account AND e.room=r.room AND e.acked=0 AND e.lease_until>?) ORDER BY room`).all(account, processor, now);
  for (const route of rooms as any[]) {
    const rows = db.prepare('SELECT rowid AS seq,* FROM processor_events WHERE account=? AND room=? AND processor=? AND acked=0 ORDER BY rowid LIMIT ?').all(account, route.room, processor, limit) as any[];
    if (!rows.length) continue;
    const leaseId = randomUUID(), leaseUntil = now + 30000;
    for (const row of rows) db.prepare('UPDATE processor_events SET lease=?,lease_until=? WHERE id=?').run(leaseId, leaseUntil, row.id);
    return { leaseId, leaseUntil, events: rows.map(row => ({ ...JSON.parse(row.payload), seq: row.seq, routeRevision: route.revision })) };
  }
  return { events: [] };
}
export function gatewayAck(db: DatabaseSync, account: string, processor: string, lease: string, ids: string[], now: number, renew = false) {
  if (typeof lease !== 'string' || !Array.isArray(ids) || !ids.length || ids.length > 100 || new Set(ids).size !== ids.length) throw Error('INVALID_ARGUMENT');
  for (const id of ids) {
    const row: any = db.prepare('SELECT * FROM processor_events WHERE id=? AND account=? AND processor=? AND lease=?').get(id, account, processor, lease);
    if (!row || !externalRoute(db, account, row.room) || externalRoute(db, account, row.room).processor !== processor) throw Error('LEASE_EXPIRED');
    if (row.acked && !renew) continue;
    if (row.lease_until <= now || row.acked) throw Error('LEASE_EXPIRED');
    db.prepare(renew ? 'UPDATE processor_events SET lease_until=? WHERE id=?' : 'UPDATE processor_events SET acked=1 WHERE id=?')
      .run(...(renew ? [now + 30000, id] : [id]));
  }
  return { ok: true };
}
export interface ProcessorCommand { processorId: string; roomId: string; routeRevision: number; requestId: string; expiresAt: number; causeEventIds: string[] }
export function gatewayCommandValid(db: DatabaseSync, account: string, command: ProcessorCommand, now: number) {
  const r = externalRoute(db, account, command.roomId);
  if (!r || r.processor !== command.processorId || r.revision !== command.routeRevision) throw Error('ROUTE_CHANGED');
  if (!Array.isArray(command.causeEventIds) || command.causeEventIds.length > 100) throw Error('INVALID_ARGUMENT');
  for (const id of command.causeEventIds) {
    if (!db.prepare('SELECT 1 FROM processor_events WHERE id=? AND account=? AND room=? AND processor=? AND revision=?').get(id, account, command.roomId, command.processorId, command.routeRevision)) throw Error('INVALID_CAUSE_EVENT');
  }
  if (!Number.isSafeInteger(command.expiresAt) || command.expiresAt <= now || command.expiresAt > now + 86400000) throw Error('COMMAND_EXPIRED');
}
export function gatewayClientId(command: ProcessorCommand) {
  return 'processor-' + createHash('sha256').update(JSON.stringify([command.processorId, command.roomId, command.requestId])).digest('hex');
}
