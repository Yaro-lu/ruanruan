// Internal helper. The local operator releases its UI lock before enqueuing.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDesktopSender } from '../dist-desktop/src/desktop/channel.js';
import { loadDesktopConfig } from '../dist-desktop/src/desktop/config.js';

export async function greet(request, load = loadDesktopConfig, sender = createDesktopSender) {
  const {peer, username, name, text, since} = request;
  if (!Number.isSafeInteger(since) || since > Date.now() || Date.now()-since > 120000 ||
      typeof text !== 'string' || !text.trim() || [...text].length > 300) throw Error('Invalid greeting');
  const initial = load();
  const client = 'friend-greeting-' + createHash('sha256')
    .update(JSON.stringify([initial.accountId, username])).digest('hex');
  function checkRoute() {
    const config = load();
    const contacts = config.contacts.filter(c => c.uiLabel === name);
    const c = contacts[0];
    if (!config.enabled || !config.multiUser || !config.database || config.accountId !== initial.accountId ||
        config.database.selfUsername !== initial.database.selfUsername || contacts.length !== 1 ||
        c.kind !== 'private' || c.peerId !== peer || peer === config.ownerPeerId ||
        !username || c.username !== username || c.actorUsername !== username) throw Error('Contact changed');
  }
  checkRoute();
  // Do not duplicate an earlier greeting or talk over a concurrent bot reply.
  const db = new DatabaseSync(join(initial.queueDirectory, 'channel.sqlite3'), {readOnly:true});
  try {
    const prior = db.prepare(`SELECT 1 FROM outgoing WHERE account=? AND
      (client=? OR (json_extract(payload,'$.peerId')=? AND json_extract(payload,'$.queuedAt')>=?
       AND status IN ('queued','claimed','ready','uncertain','sent'))) LIMIT 1`)
      .get(initial.accountId, client, peer, since);
    if (prior) return {status:'skipped_existing_delivery'};
  } finally { db.close(); }
  const transport = sender(initial, {beforeAuthorize:checkRoute, receiptTimeoutMs:60000});
  const ack = await transport.sendText(peer, 'friend-greeting', text, client);
  const proof = ack?.desktopEvidence?.database;
  if (!ack?.messageIdPresent || !proof?.serverId || proof.conversationUsername !== username ||
      proof.senderUsername !== initial.database.selfUsername || proof.text !== text)
    throw Error('Unverified greeting receipt');
  return {status:'sent'};
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const result = await greet(JSON.parse(readFileSync(0, 'utf8')));
  console.log(JSON.stringify(result));
}
