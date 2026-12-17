import type {RevisionQueue,SyncHandler} from './memory-sync.js';
import {drainChanges} from './memory-sync.js';
import { EventEmitter } from 'node:events';

// Only the bridge subscribes. Worker processes and offline tools can update the
// same stores, so startup and occasional reconciliation remain authoritative.
export const memoryIndexChanges = new EventEmitter();

const COALESCE_MS = 30_000;
const RECONCILE_MS = 30 * 60_000;
const YIELD_MS = 2_000;
const RETRY_MAX_MS = 15 * 60_000;

interface Entry { due: number; failures: number }
interface Options {
  busy: () => boolean;
  blocked: (id: string) => boolean;
  run: (id: string, signal: AbortSignal) => Promise<'done' | 'more'>;
  failed: (delayMs: number) => void;
}

/** One deadline and one in-flight batch for the entire bridge. */
export function createMemoryIndexQueue(options: Options) {
  const entries = new Map<string, Entry>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active: AbortController | undefined;
  let nextSlot = 0;
  let stopped = false;

  function arm() {
    if (stopped || active) return;
    clearTimeout(timer);
    let due = Infinity;
    for (const entry of entries.values()) due = Math.min(due, entry.due);
    if (Number.isFinite(due)) {
      timer = setTimeout(drain, Math.max(0, Math.max(due, nextSlot) - Date.now()));
      timer.unref();
    }
  }

  function changed(id: string) {
    const entry = entries.get(id);
    if (!entry || stopped) return;
    // Don't push back an existing deadline or override provider backoff.
    if (!entry.failures) entry.due = Math.min(entry.due, Date.now() + COALESCE_MS);
    arm();
  }

  async function drain() {
    if (stopped || active) return;
    const now = Date.now();
    nextSlot = now + YIELD_MS;
    if (options.busy()) { arm(); return; }
    let selected: [string, Entry] | undefined;
    for (const item of entries) {
      if (item[1].due > now) continue;
      if (options.blocked(item[0])) { item[1].due = now + COALESCE_MS; continue; }
      if (!selected || item[1].due < selected[1].due) selected = item;
    }
    if (!selected) { arm(); return; }
    const [id, entry] = selected;
    const controller = new AbortController();
    active = controller;
    // An event arriving during the await can bring this deadline forward.
    entry.due = now + RECONCILE_MS;
    const failures = entry.failures;
    entry.failures = 0;
    try {
      const result = await options.run(id, controller.signal);
      if (result === 'more') entry.due = Math.min(entry.due, Date.now() + COALESCE_MS);
    } catch {
      if (!controller.signal.aborted) {
        entry.failures = failures + 1;
        const delay = Math.min(RETRY_MAX_MS, COALESCE_MS * 2 ** (entry.failures - 1));
        entry.due = Date.now() + delay;
        options.failed(delay);
      }
    } finally {
      if (controller.signal.aborted) entry.due = Math.min(entry.due, Date.now() + COALESCE_MS);
      active = undefined;
      nextSlot = Date.now() + YIELD_MS;
      arm();
    }
  }

  memoryIndexChanges.on('changed', changed);
  return {
    register(id: string) {
      if (stopped || entries.has(id)) return;
      entries.set(id, { due: Date.now() + COALESCE_MS, failures: 0 });
      arm();
    },
    changed,
    interrupt() { active?.abort(); },
    get running() { return !!active; },
    stop() {
      stopped = true;
      memoryIndexChanges.off('changed', changed);
      clearTimeout(timer);
      active?.abort();
      entries.clear();
    },
  };
}

// Reuse the normal 30s batching, foreground cancellation and 30min reconciliation.
// A wake-up is only a hint. Each pass consults the durable source, including on restart.
export async function reconcileChanges(queues:RevisionQueue[],signal:AbortSignal,apply:SyncHandler,
    alert:Parameters<typeof drainChanges>[3]){
  const pending=queues.filter(q=>q.status().pending>0);
  if(!pending.length || signal.aborted)return {advanced:0,pending:0,more:signal.aborted,blocked:0};
  return drainChanges(pending,signal,apply,alert);
}
