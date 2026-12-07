import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { DesktopConfig } from '../desktop/config.js';

// Return only prior recognition, keeping private conversations inside the host.
export function memberFamiliarity(config: DesktopConfig, memberId: string, before: number) {
  const directory = config.identityDirectory ?? join(dirname(config.queueDirectory), 'app');
  const path = join(directory, 'identities.sqlite3');
  if (!existsSync(path)) return { known: false };
  const identities = new DatabaseSync(path, { readOnly: true });
  try {
    identities.exec('PRAGMA busy_timeout=1000');
    const row = identities.prepare(`SELECT MIN(n.first_seen) AS first_seen
      FROM identity_accounts a JOIN identity_accounts linked ON linked.person=a.person
      JOIN identity_aliases n ON n.platform=linked.platform AND n.channel_account=linked.channel_account AND n.actor=linked.actor
      WHERE a.platform='wechat' AND a.channel_account=? AND a.actor=?`)
      .get(config.accountId, memberId);
    return { known: typeof row?.first_seen === 'number' && row.first_seen < before };
  } finally { identities.close(); }
}
