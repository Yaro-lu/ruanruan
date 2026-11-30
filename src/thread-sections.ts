import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isCharacterThreadTitle } from './thread-continuity.js';

export const CHARACTER_SECTION_NAME = '阮阮';
export type SectionRpc = (method: string, params: any) => Promise<any>;
export interface SectionThread {
  id: string;
  cwd: string;
  ephemeral?: boolean;
  name?: string | null;
  path?: string | null;
  section?: { id: string; name: string } | null;
  status?: { type: string };
}
const sourceKinds = ['cli', 'vscode', 'exec', 'appServer', 'subAgent', 'subAgentReview',
  'subAgentCompact', 'subAgentThreadSpawn', 'subAgentOther', 'unknown'];

// Share this coordinator in the relay. Concurrent workers must not create one
// section each after observing the same empty list. No on-disk ID cache is
// authoritative: re-list on later calls, including after rename/delete/restart.
export function characterSectionCoordinator(rpc: SectionRpc) {
  let discovering: Promise<{ id: string; name: string }> | undefined;
  async function findOrCreate() {
    let cursor: string | undefined;
    const matches: { id: string; name: string }[] = [];
    do {
      const page = await rpc('threadSection/list', { limit: 100, ...(cursor ? { cursor } : {}) });
      matches.push(...page.data.filter((row: any) => row.name === CHARACTER_SECTION_NAME));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    const existing = matches.sort((a, b) => a.id.localeCompare(b.id))[0];
    if (existing) return existing;
    const { section } = await rpc('threadSection/create', { name: CHARACTER_SECTION_NAME });
    if (!section?.id || section.name !== CHARACTER_SECTION_NAME) throw new Error('Native character section was not confirmed');
    return section;
  }
  function section() {
    if (!discovering) discovering = findOrCreate().finally(() => { discovering = undefined; });
    return discovering;
  }
  async function ensure(thread: SectionThread) {
    if (thread.ephemeral) throw new Error('Ephemeral threads must not enter a persistent section');
    const target = await section();
    const moved = thread.section?.id !== target.id;
    if (moved) await rpc('thread/section/move', { threadId: thread.id, sectionId: target.id });
    return { sectionId: target.id, moved };
  }
  return { section, ensure };
}

function currentCharacterThreads(directory: string) {
  const ids = new Set<string>();
  let files: string[];
  try { files = readdirSync(join(directory, 'sessions')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ids; throw error; }
  for (const name of files.filter(name => name.endsWith('.json'))) {
    const session = JSON.parse(readFileSync(join(directory, 'sessions', name), 'utf8'));
    if (session.chatMode === 'companion' && typeof session.threadId === 'string') ids.add(session.threadId);
  }
  return ids;
}

export function isManagedCharacterThread(thread: SectionThread, directory: string, known = new Set<string>()) {
  return thread.ephemeral === false && resolve(thread.cwd) === resolve(directory, 'chat-workspace')
    && (isCharacterThreadTitle(thread.name) || known.has(thread.id));
}

export async function listCharacterThreads(directory: string, rpc: SectionRpc, includeSessions = true) {
  const known = includeSessions ? currentCharacterThreads(directory) : new Set<string>();
  const threads = new Map<string, SectionThread>();
  let cursor: string | undefined;
  do {
    const page = await rpc('thread/list', { archived: false, cwd: join(directory, 'chat-workspace'),
      modelProviders: [], sourceKinds, useStateDbOnly: true, limit: 100, ...(cursor ? { cursor } : {}) });
    for (const thread of page.data) if (isManagedCharacterThread(thread, directory, known)) threads.set(thread.id, thread);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  for (const id of known) if (!threads.has(id)) {
    const { thread } = await rpc('thread/read', { threadId: id, includeTurns: false });
    if (isManagedCharacterThread(thread, directory, known)) threads.set(id, thread);
  }
  return [...threads.values()];
}
