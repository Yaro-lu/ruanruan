// Persistent local relay for the official Codex stdio app-server. No model
// requests are synthesized: every turn/start comes from an existing job.
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { mkdirSync, lstatSync, unlinkSync, chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const { llmRuntimeRegistration } = await import(pathToFileURL(resolve(process.env.WCB_BUILD_DIR ?? 'dist', 'src/llm.js')).href);
const { archiveRetiredThreads } = await import(pathToFileURL(resolve(process.env.WCB_BUILD_DIR ?? 'dist', 'src/thread-retirement.js')).href);
const { characterSectionCoordinator, listCharacterThreads, CHARACTER_SECTION_NAME } = await import(pathToFileURL(resolve(process.env.WCB_BUILD_DIR ?? 'dist', 'src/thread-sections.js')).href);
const { createSectionPublisher } = await import(pathToFileURL(resolve(process.env.WCB_BUILD_DIR ?? 'dist', 'src/codex/section-publisher.js')).href);
const { saveJson } = await import(pathToFileURL(resolve(process.env.WCB_BUILD_DIR ?? 'dist', 'src/store.js')).href);

const directory = process.env.WCB_DATA_DIR || join(homedir(), '.wechat-codex-desktop', 'app');
const imageOnlyRuntime = process.env.WCB_RUNTIME_KIND === 'image';
const nativeSections = process.env.WCB_THREAD_SECTIONS === '1' && !imageOnlyRuntime
  && process.env.WCB_ENTRY_ROLE !== 'control';
const path = join(directory, 'codex-runtime.sock');
mkdirSync(directory, { recursive: true, mode: 0o700 });
try {
  if (!lstatSync(path).isSocket()) throw new Error('Runtime socket path is occupied by a regular file');
  unlinkSync(path);
} catch (error) { if (error.code !== 'ENOENT') throw error; }
const registration = llmRuntimeRegistration(directory);
const codex = spawn('codex', ['app-server', ...registration.args], {
  env: { ...process.env, ...registration.env }, stdio: ['pipe', 'pipe', 'inherit'] });
const clients = new Map();
const pending = new Map();
const requests = new Map();
const cancelOnDisconnect = new WeakSet();
const ownedTurns = new Map();
// A status notification can precede the final completion event. Keep the
// submitting connection's last turn for a bounded, read-only confirmation.
const submittedTurns = new WeakMap();
function ownTurn(socket, threadId, turnId) {
  if (!cancelOnDisconnect.has(socket) || !threadId || !turnId) return;
  if (socket.destroyed) interruptDetachedTurn(threadId, turnId);
  else {
    submittedTurns.set(socket, {threadId, turnId});
    ownedTurns.set(`${threadId}:${turnId}`, {socket, threadId, turnId});
  }
}
function interruptDetachedTurn(threadId, turnId) {
  void maintenanceRpc('turn/interrupt', {threadId, turnId})
    .catch(error => console.error('Detached bounded turn cancellation failed:', String(error)));
}
const maintenanceRequests = new Map();
// Ephemeral threads stay loaded in this server but have no rollout to resume
// from disk. Keep their current metadata for later workers in the same run.
const ephemeralThreads = new Map();
const send = value => codex.stdin.write(JSON.stringify(value) + '\n');
const reply = (socket, value) => { if (!socket.destroyed) socket.write(JSON.stringify(value) + '\n'); };
let sequence = 0;
let initialized;
const ready = new Promise((resolve, reject) => { initialized = { resolve, reject }; });
const upstream = createInterface({ input: codex.stdout });
upstream.on('line', line => {
  let value;
  try { value = JSON.parse(line); } catch { return; }
  if (value.id === 'initialize' && !value.method) {
    if (value.error) initialized.reject(new Error(value.error.message));
    else { send({ method: 'initialized', params: {} }); initialized.resolve(value.result); }
    return;
  }
  if (value.id !== undefined && !value.method) {
    const maintenance = maintenanceRequests.get(value.id);
    if (maintenance) {
      clearTimeout(maintenance.timer); maintenanceRequests.delete(value.id);
      if (value.error) maintenance.reject(new Error(value.error.message)); else maintenance.resolve(value.result);
      return;
    }
    const owner = pending.get(value.id);
    if (!owner) return;
    pending.delete(value.id);
    const thread = value.result?.thread?.id;
    if (owner.method === 'turn/start') ownTurn(owner.socket, owner.threadId, value.result?.turn?.id);
    if (value.result?.thread?.ephemeral) ephemeralThreads.set(thread, value.result);
    if (thread) clients.get(owner.socket)?.add(thread);
    reply(owner.socket, { ...value, id: owner.id });
    if (!value.error && owner.method === 'thread/section/move') scheduleSections();
    return;
  }
  const thread = value.params?.threadId ?? value.params?.thread?.id;
  if (value.method === 'turn/started') {
    const owner = [...pending.values()].find(item => item.method === 'turn/start' && item.threadId === thread);
    if (owner) ownTurn(owner.socket, thread, value.params?.turn?.id);
  }
  if (value.method === 'turn/completed' || value.method === 'thread/closed'
    || value.method === 'thread/status/changed' && value.params?.status?.type === 'idle') {
    for (const [key, turn] of ownedTurns) if (turn.threadId === thread
      && (value.method !== 'turn/completed' || turn.turnId === value.params?.turn?.id)) ownedTurns.delete(key);
  }
  if (value.method === 'thread/status/changed' && ephemeralThreads.has(thread)) {
    ephemeralThreads.get(thread).thread.status = value.params.status;
  }
  if (value.method === 'thread/closed') ephemeralThreads.delete(thread);
  if (value.method === 'turn/completed') scheduleSections();
  if (value.id !== undefined) {
    const owner = [...clients].find(([, threads]) => threads.has(thread))?.[0];
    if (owner) { requests.set(value.id, owner); reply(owner, value); }
    else send({ id: value.id, error: { code: -32601, message: 'No active WeChat job can answer this request' } });
    return;
  }
  for (const [socket, threads] of clients) if (thread && threads.has(thread)) reply(socket, value);
});
codex.on('error', error => { console.error(error.message); process.exit(1); });
codex.on('exit', code => process.exit(code || 1));
send({ id: 'initialize', method: 'initialize', params: {
  clientInfo: { name: 'wechat_codex', version: '1.0.0' }, capabilities: { experimentalApi: true },
} });
const capabilities = await ready;
const maintenanceRpc = (method, params) => new Promise((resolve, reject) => {
  const id = `maintenance-${++sequence}`;
  const timer = setTimeout(() => { maintenanceRequests.delete(id); reject(new Error(`${method} timed out`)); }, 30000);
  maintenanceRequests.set(id, { resolve, reject, timer });
  send({ id, method, params });
});
const sections = characterSectionCoordinator(maintenanceRpc);
const sectionPublisher = nativeSections ? createSectionPublisher(registration) : undefined;
let sectionSweep;
let sectionTimer;
function scheduleSections() {
  if (!nativeSections || sectionTimer) return;
  sectionTimer = setTimeout(() => { sectionTimer = undefined; void sweepSections(); }, 1000);
  sectionTimer.unref();
}
async function sweepSections() {
  if (!nativeSections) return;
  if (sectionSweep) { scheduleSections(); return; }
  sectionSweep = true;
  const report = { checkedAt: new Date().toISOString(), sectionName: CHARACTER_SECTION_NAME,
    threads: [], published: [], pending: [], errors: [] };
  try {
    const threads = await listCharacterThreads(directory, maintenanceRpc);
    for (const thread of threads) {
      try {
        const result = await sections.ensure(thread);
        report.sectionId = result.sectionId;
        report.threads.push(thread.id);
        if (sectionPublisher) {
          const published = await sectionPublisher.publish(thread);
          if (published.pending) report.pending.push(thread.id);
          else { report.publishedSectionId = published.sectionId; report.published.push(thread.id); }
        }
      } catch (error) { report.errors.push({ threadId: thread.id, error: String(error) }); }
    }
    if (sectionPublisher) report.published = [...new Set([...report.published,
      ...await sectionPublisher.reconcileExisting(directory)])];
  } catch (error) { report.errors.push({ error: String(error) }); }
  finally {
    try { saveJson(join(directory, 'thread-sections.json'), report); }
    catch (error) { console.error('Character section report deferred:', String(error)); }
    if (report.errors.length) console.error('Character section reconciliation deferred:', JSON.stringify(report.errors));
    sectionSweep = false;
  }
}
let sweeping = false;
async function sweepRetired() {
  if (imageOnlyRuntime || sweeping) return;
  sweeping = true;
  try { await archiveRetiredThreads(directory, maintenanceRpc, () => new Set([...clients.values()].flatMap(threads => [...threads]))); }
  catch (error) { console.error('Retired thread sweep deferred:', String(error)); }
  finally { sweeping = false; }
}
const retirementTimer = setInterval(() => { void sweepRetired(); }, 60000);
retirementTimer.unref();
void sweepRetired();
const sectionSweepTimer = setInterval(() => { void sweepSections(); }, 60000);
sectionSweepTimer.unref();
scheduleSections();
const allowed = new Set(['thread/start', 'thread/resume', 'thread/name/set', 'thread/read', 'thread/list',
  'threadSection/list', 'threadSection/create', 'thread/section/move',
  'turn/start', 'turn/steer', 'turn/interrupt', 'thread/compact/start', 'account/read']);
const server = createServer(socket => {
  clients.set(socket, new Set());
  // readline re-emits socket errors. A timed-out worker must only close its own connection.
  const input = createInterface({ input: socket });
  input.on('error', () => socket.destroy());
  input.on('line', line => {
    let value;
    try { value = JSON.parse(line); } catch { return; }
    if (value.method === 'initialize') {
      if (value.params?.clientInfo?.name === 'wechat_codex_bounded') cancelOnDisconnect.add(socket);
      reply(socket, { id: value.id, result: capabilities }); return;
    }
    if (value.method === 'initialized') return;
    if (!value.method && requests.get(value.id) === socket) { requests.delete(value.id); send(value); return; }
    if (value.method === 'wechat/confirmFinal') {
      const owned = submittedTurns.get(socket);
      const {threadId, turnId, itemId, text} = value.params ?? {};
      const respond = confirmed => reply(socket, {id:value.id, result:{confirmed}});
      if (!owned || owned.threadId !== threadId || owned.turnId !== turnId || !itemId ||
          typeof text !== 'string' || !text || ephemeralThreads.has(threadId)) return respond(false);
      // No access to arbitrary history. Fetch a single turn, disclose only
      // whether its committed final answer matches the one already streamed.
      void maintenanceRpc('thread/turns/list',{threadId,sortDirection:'desc',limit:1,itemsView:'full'}).then(page=>{
        const turn=page?.data?.[0], item=turn?.items?.at(-1);
        const ok=submittedTurns.get(socket)===owned && turn?.id===turnId &&
          turn.status==='completed' && !turn.error && turn.itemsView==='full' &&
          item?.type==='agentMessage' && item.phase==='final_answer' && item.id===itemId && item.text===text;
        if (ok) ownedTurns.delete(`${threadId}:${turnId}`);
        respond(ok);
      }).catch(()=>respond(false));
      return;
    }
    if (!allowed.has(value.method)) { reply(socket, { id: value.id, error: { code: -32601, message: 'Unsupported runtime request' } }); return; }
    if (value.method === 'threadSection/create' && value.params?.name === CHARACTER_SECTION_NAME) {
      void sections.section().then(section => reply(socket, { id: value.id, result: { section } }),
        error => reply(socket, { id: value.id, error: { code: -32603, message: String(error) } }));
      return;
    }
    // Older acceptance builds omit this field. Only callers that explicitly
    // need resumable production history should create a persistent thread.
    if (value.method === 'thread/start') value.params = { ...value.params, ephemeral: value.params?.ephemeral ?? true };
    if (value.params?.threadId) clients.get(socket).add(value.params.threadId);
    if (value.method === 'thread/resume' && ephemeralThreads.has(value.params.threadId)) {
      reply(socket, { id: value.id, result: ephemeralThreads.get(value.params.threadId) });
      return;
    }
    const id = `request-${++sequence}`;
    pending.set(id, { socket, id: value.id, method: value.method, threadId: value.params?.threadId });
    send({ ...value, id });
  });
  socket.on('error', () => {});
  socket.on('close', () => {
    clients.delete(socket);
    for (const [key, turn] of ownedTurns) if (turn.socket === socket) {
      ownedTurns.delete(key); interruptDetachedTurn(turn.threadId, turn.turnId);
    }
    for (const [id, owner] of pending) if (owner.socket === socket) {
      // Keep a submitted start until its response supplies the actual turn ID;
      // a killed worker must not leave a late-starting generation orphaned.
      if (owner.method !== 'turn/start' || !cancelOnDisconnect.has(socket)) pending.delete(id);
    }
    for (const [id, owner] of requests) if (owner === socket) {
      requests.delete(id); send({ id, error: { code: -32603, message: 'WeChat job disconnected' } });
    }
  });
});
server.listen(path, () => { chmodSync(path, 0o600); console.log('Codex runtime ready'); });
function stop() { clearInterval(retirementTimer); clearInterval(sectionSweepTimer); clearTimeout(sectionTimer);
  sectionPublisher?.close(); server.close(); for (const socket of clients.keys()) socket.destroy(); codex.kill('SIGTERM'); }
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
