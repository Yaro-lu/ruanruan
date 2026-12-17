import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { Job, JobStatus } from './jobs.js';
import type { ChannelAccount, ChatContext } from './wechat/channel.js';
import type { RequestSnapshot, TurnObservation } from './turn-context.js';
import type { GenerationObservation } from './codex/bridge.js';

// These switches describe shadow measurements only. A switch never authorizes
// delivery, retrieval, migration or a model call.
export const observationFeatures = ['topic', 'requests', 'persona', 'memoryShadow',
  'memoryRead', 'revisions', 'history', 'consoleRead'] as const;
type Feature = typeof observationFeatures[number];
interface Rule {
  accountId: string;
  kind: ChatContext['kind'];
  conversationId: string;
  features: Feature[];
  personaFingerprint?: string;
}
interface ObservationPolicy { version: 1; revision: number; key: string; rules: Rule[] }

const digest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const id = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= 512;

export function parseObservationPolicy(input: unknown): ObservationPolicy | undefined {
  const p = input as Partial<ObservationPolicy> | null;
  if (p?.version !== 1 || typeof p.revision !== 'number' || !Number.isSafeInteger(p.revision) || p.revision < 1 ||
      !digest(p.key) || !Array.isArray(p.rules)) return;
  const seen = new Set<string>();
  for (const r of p.rules) {
    if (!r || !id(r.accountId) || !id(r.conversationId) || !['private', 'group'].includes(r.kind)
        || (r.personaFingerprint !== undefined && !digest(r.personaFingerprint))
        || !Array.isArray(r.features) || !r.features.every(f => observationFeatures.includes(f))) return;
    const scope = JSON.stringify([r.accountId, r.kind, r.conversationId]);
    if (seen.has(scope)) return;
    seen.add(scope);
  }
  return p as ObservationPolicy;
}

// Loaded once by the host. No config file reads on the default path and no
// policy secret in job options, job files or the model input.
function loadPolicy(): ObservationPolicy | undefined {
  const file = process.env.WCB_TURN_OBSERVATION_FILE;
  if (!file || !isAbsolute(file)) return;
  try { return parseObservationPolicy(JSON.parse(readFileSync(file, 'utf8'))); }
  catch { return; }
}
const configured = loadPolicy();

export function observeJob(job: Job, account: ChannelAccount, policy = configured): TurnObservation | undefined {
  if (!policy || account.transport !== 'desktop' || account.entryRole !== 'character'
      || job.kind !== 'codex' || job.options?.profile !== 'companion'
      || account.accountId !== job.accountId || job.fromUserId !== account.userId) return;
  const { conversation, roomContext } = job.options;
  const chat = job.session.chatContext;
  const person = account.person;
  if (!chat || !person || (person.platform && person.platform !== 'wechat') ||
      !id(person.accountId) || !id(chat.actorId) || !id(chat.conversationId) ||
      person.actorId !== chat.actorId || conversation?.accountId !== job.accountId ||
      conversation.peerId !== job.fromUserId || conversation.person?.actorId !== chat.actorId ||
      conversation.person.accountId !== person.accountId || conversation.person.audience !== person.audience ||
      (conversation.person.platform && conversation.person.platform !== 'wechat')) return;
  if (chat.kind === 'group') {
    if (person.audience !== chat.conversationId || conversation.roomId !== chat.conversationId ||
        roomContext?.roomId !== chat.conversationId || roomContext.focus?.actorId !== chat.actorId ||
        roomContext.focus.participation !== chat.participation ||
        (chat.participation !== 'direct' && chat.participation !== 'ambient')) return;
  } else if (chat.kind !== 'private' || person.audience !== 'private' || conversation.roomId || roomContext) return;
  const rule = policy.rules.find(r => r.accountId === person.accountId && r.kind === chat.kind
    && r.conversationId === chat.conversationId);
  const fingerprint = job.options.personaContext?.fingerprint;
  if (rule?.personaFingerprint && rule.personaFingerprint !== fingerprint) return;
  const ids = conversation.messageIds;
  if (!rule?.features.length || !Array.isArray(ids) || !ids.length || !ids.every(id)) return;
  const token = (...parts: unknown[]) => createHmac('sha256', Buffer.from(policy.key, 'hex'))
    .update(JSON.stringify(['turn', 1, ...parts])).digest('hex');
  const scope = token('scope', person.accountId, chat.kind, chat.conversationId);
  const actor = token('actor', scope, chat.actorId);
  const inputIds = [...new Set(ids)].map(value => token('input', actor, value));
  return {
    version: 1, policyRevision: policy.revision, features: [...new Set(rule.features)],
    ...(digest(fingerprint) ? { personaFingerprint: fingerprint } : {}),
    scope, actor, kind: chat.kind, inputIds, relation: chat.kind === 'private' ? 'private' : chat.participation!,
    // The current host can prove participation but not which quote is the answer target.
    anchorIds: [], observedAt: job.createdAt, snapshotId: token('snapshot', actor, inputIds),
    attemptId: token('attempt', scope, job.id),
  };
}

export function observeGeneration(turn: TurnObservation, status: JobStatus): GenerationObservation {
  const r = status.result;
  const outcome = status.state === 'stopped' ? 'stopped'
    : status.state !== 'completed' || !r || r.error || r.replyDecision?.status === 'failed' ? 'failed'
    : r.superseded ? 'superseded'
    : r.replyDisposition === 'no_reply' || r.replyDecision?.shouldReply === false ? 'quiet'
    : typeof r.replyText === 'string' && r.replyText.trim() ? 'draft' : 'unknown';
  const branch = !r?.replyDecision ? 'unknown' : r.replyDecision.bypassed ? 'local' : 'model';
  return { version: 1, attemptId: turn.attemptId, policyRevision: turn.policyRevision,
    finishedAt: status.updatedAt, outcome, branch,
    ...(outcome === 'draft' ? {draftId: turn.attemptId + '.1'} : {}) };
}

// Only scoped host IDs are counted. An attempt finishing is not a receipt.
export function countObserved(items: Iterable<{ turn: TurnObservation; result?: GenerationObservation;
  requests?: readonly RequestSnapshot[] }>) {
  const inputs = new Set<string>(), attempts = new Set<string>(), finished = new Set<string>();
  const confirmed = new Set<string>();
  for (const {turn, result, requests} of items) {
    for (const request of requests ?? []) {
      if (request.state === 'confirmed' && request.inputIds.length > 0
          && request.inputIds.every(input => turn.inputIds.includes(input)))
        confirmed.add(JSON.stringify([turn.scope, turn.actor, request.requestId]));
    }
    for (const input of turn.inputIds) inputs.add(input);
    attempts.add(turn.attemptId);
    if (result?.attemptId === turn.attemptId && result.policyRevision === turn.policyRevision)
      finished.add(turn.attemptId);
  }
  return { inputs: inputs.size, attempts: attempts.size, finished: finished.size, confirmedRequests: confirmed.size };
}
