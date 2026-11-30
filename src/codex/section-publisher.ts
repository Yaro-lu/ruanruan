import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { characterSectionCoordinator, listCharacterThreads, type SectionThread } from '../thread-sections.js';

// A separate character runtime may have its own CODEX_HOME/SQLITE_HOME.
// Publish through native RPC into an explicitly configured client store;
// that store too; copying a section ID into a local sidebar cannot do this.
// Keep the owning CODEX_HOME for native rollout discovery, while targeting the
// client store with CODEX_SQLITE_HOME. A path-only resume across stores is not
// supported by the installed server; native thread/list registers the existing
// rollouts without relocating them, resuming a model, or copying their history.
export function createSectionPublisher(registration: { args?: string[]; env?: NodeJS.ProcessEnv } = {}) {
  if (!process.env.WCB_THREAD_SECTION_HOME && !process.env.WCB_THREAD_SECTION_SQLITE_HOME) return;
  const home = process.env.WCB_THREAD_SECTION_HOME || join(homedir(), '.codex');
  const sqliteHome = process.env.WCB_THREAD_SECTION_SQLITE_HOME || home;
  const ownHome = process.env.CODEX_HOME || join(homedir(), '.codex');
  if (resolve(ownHome) === resolve(home)
    && resolve(process.env.CODEX_SQLITE_HOME || ownHome) === resolve(sqliteHome)) return;
  let child: ReturnType<typeof spawn> | undefined;
  let ready: Promise<void> | undefined;
  let sequence = 0;
  const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  function rejectPending(error: Error) {
    for (const item of pending.values()) { clearTimeout(item.timer); item.reject(error); }
    pending.clear();
  }
  async function connect() {
    if (!ready) ready = (async () => {
      const current = spawn('codex', ['app-server', ...(registration.args ?? [])], { env: { ...process.env, ...registration.env,
        CODEX_HOME: ownHome, CODEX_SQLITE_HOME: sqliteHome },
        stdio: ['pipe', 'pipe', 'inherit'] });
      child = current;
      createInterface({ input: current.stdout! }).on('line', line => {
        let value: any;
        try { value = JSON.parse(line); } catch { return; }
        if (value.method) {
          // This connection never starts a model turn or authorizes tools.
          if (value.id !== undefined) current.stdin!.write(JSON.stringify({ id: value.id,
            error: { code: -32601, message: 'Metadata publisher does not execute tools' } }) + '\n');
          return;
        }
        const item = pending.get(value.id);
        if (!item) return;
        clearTimeout(item.timer); pending.delete(value.id);
        if (value.error) item.reject(new Error(value.error.message)); else item.resolve(value.result);
      });
      const failed = (error: Error) => {
        if (child !== current) return;
        child = undefined; ready = undefined; rejectPending(error);
      };
      current.on('error', failed);
      current.on('exit', () => failed(new Error('Native section publisher disconnected')));
      await request('initialize', { clientInfo: { name: 'ruanruan_section_publisher', version: '1.0.0' },
        capabilities: { experimentalApi: true } });
      current.stdin!.write(JSON.stringify({ method: 'initialized', params: {} }) + '\n');
    })().catch(error => { ready = undefined; child?.kill('SIGTERM'); throw error; });
    await ready;
  }
  function request(method: string, params: any): Promise<any> {
    return new Promise((resolve, reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} publisher timeout`)); }, 30000);
      pending.set(id, { resolve, reject, timer });
      child!.stdin!.write(JSON.stringify({ id, method, params }) + '\n', error => {
        if (error) { clearTimeout(timer); pending.delete(id); reject(error); }
      });
    });
  }
  const rpc = async (method: string, params: any) => { await connect(); return request(method, params); };
  const sections = characterSectionCoordinator(rpc);
  async function publish(thread: SectionThread) {
    // Let the owning turn finish materializing its rollout first. Retry on the
    // next sweep; this metadata connection never starts or resumes a model.
    if (thread.status?.type === 'active' || !thread.path || !existsSync(thread.path)) return { pending: true };
    let current: SectionThread;
    try { current = (await rpc('thread/read', { threadId: thread.id, includeTurns: false })).thread; }
    catch {
      await rpc('thread/list', { cwd: thread.cwd, archived: false, modelProviders: [],
        sourceKinds: ['cli', 'vscode', 'exec', 'appServer', 'unknown'], limit: 100 });
      current = (await rpc('thread/read', { threadId: thread.id, includeTurns: false })).thread;
    }
    if (current.id !== thread.id || current.ephemeral || resolve(current.cwd) !== resolve(thread.cwd))
      throw new Error('Published character thread identity did not match');
    if (!current.name && thread.name) await rpc('thread/name/set', { threadId: thread.id, name: thread.name });
    const result = await sections.ensure(current);
    const verified = (await rpc('thread/read', { threadId: thread.id, includeTurns: false })).thread;
    if (verified.section?.id !== result.sectionId) throw new Error('Published native section was not confirmed');
    return { ...result, pending: false };
  }
  async function reconcileExisting(directory: string) {
    const existing = await listCharacterThreads(directory, rpc, false);
    for (const thread of existing) await sections.ensure(thread);
    return existing.map(thread => thread.id);
  }
  function close() {
    rejectPending(new Error('Section publisher stopped'));
    child?.kill('SIGTERM'); child = undefined; ready = undefined;
  }
  return { publish, reconcileExisting, close };
}
