import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runReplyDecision, replyDecisionInput} from '../src/reply-decision.js';
import type {CodexRunOptions} from '../src/codex/bridge.js';

const root = mkdtempSync(join(tmpdir(), 'reply-decision-'));
mkdirSync(join(root, 'providers'));
writeFileSync(join(root, 'providers/llm.json'), JSON.stringify({active: 'codex', providers: {
  openai: {baseUrl: 'https://api.openai.com/v1', model: 'gpt-6-sol', reasoningEffort: 'low'},
}}));
writeFileSync(join(root, 'providers/openai.json'), JSON.stringify({apiKey: 'offline-secret'}));
test.after(() => rmSync(root, {recursive: true, force: true}));
const options: CodexRunOptions = {cwd: root, mode: 'plan', prompt: '你们先聊，我去吃饭',
  profile: 'companion', model: 'gpt-6-sol', threadId: 'real-reply-thread',
  developerInstructions: 'FULL_PERSONA_NOT_FOR_GATE', turnContext: 'LONG_MEMORY_NOT_FOR_GATE',
  replyDecisionTarget: {provider: 'openai', model: 'gpt-5.6-luna', reasoningEffort: 'none', serviceTier: 'default'},
};
const response = (value: unknown, changes = {}) => new Response(JSON.stringify({status: 'completed',
  output: [{type: 'message', content: [{type: 'output_text', text: JSON.stringify(value)}]}],
  usage: {input_tokens: 80, input_tokens_details: {cached_tokens: 0}, output_tokens: 12,
    output_tokens_details: {reasoning_tokens: 0}}, ...changes,
}));

test('API decision uses exact Luna model with reasoning off and no reply thread, tools, or full persona', async () => {
  let calls = 0;
  const report = await runReplyDecision(options, [], root, (async (url: string, init: any) => {
    calls++;
    assert.equal(url, 'https://api.openai.com/v1/responses');
    assert.equal(init.headers.Authorization, 'Bearer offline-secret');
    assert.equal(init.redirect, 'error');
    const body = JSON.parse(init.body);
    assert.equal(body.model, 'gpt-5.6-luna');
    assert.deepEqual(body.reasoning, {effort: 'none'});
    assert.equal(body.service_tier, 'default');
    assert.equal(body.max_output_tokens, 128);
    assert.equal(body.stream, false); assert.equal(body.store, false);
    assert.equal(body.tools, undefined); assert.equal(body.previous_response_id, undefined);
    assert.equal(body.text.format.strict, true);
    assert.doesNotMatch(init.body, /FULL_PERSONA_NOT_FOR_GATE|LONG_MEMORY_NOT_FOR_GATE|real-reply-thread/);
    return response({should_reply: false, reason: 'closing'});
  }) as any);
  assert.equal(calls, 1); assert.equal(report.status, 'decided'); assert.equal(report.shouldReply, false);
  assert.equal(report.inputTokens, 80); assert.equal(report.outputTokens, 12); assert.equal(report.reasoningOutputTokens, 0);
  assert.doesNotMatch(JSON.stringify(report), /offline-secret|你们先聊/);
});

test('compact group input keeps speakers, mentions and quotes without private journal content', () => {
  const now = Date.parse('2026-11-25T09:00:00+08:00');
  const room: any = {focus: {actorId: 'alice', actorName: '小甲', participation: 'ambient'}, messages: [
    {speakerId: 'rr', speaker: '阮阮', text: '晚饭吃面', at: now - 30 * 60_000},
    {speakerId: 'alice', speaker: '小甲', text: '你加什么料', mentions: ['rr'], at: now - 500,
      replyTo: {actorId: 'rr', actorName: '阮阮', text: '晚饭吃面'}},
    {speakerId: 'bob', speaker: '小乙', text: '我也吃面', media: {kind: 'image', localPath: 'PRIVATE_PATH'}},
  ]};
  const input = replyDecisionInput({...options, prompt: '你加什么料', roomContext: room,
    conversation: {accountId: 'test', peerId: 'room', roomId: 'test@chatroom'}},
    [{profile: 'companion', text: 'PRIVATE_JOURNAL', direction: 'in'} as any], now);
  const serialized = JSON.stringify(input);
  assert.equal(input.scene, 'group'); assert.equal(input.participation, 'ambient');
  assert.deepEqual(input.recent.map(row => (row as {minutesAgo?: number}).minutesAgo), [30, 0, undefined]);
  for (const text of ['alice', 'bob', 'rr', 'replyTo', '晚饭吃面', 'image']) assert.ok(serialized.includes(text), text);
  assert.doesNotMatch(serialized, /PRIVATE_JOURNAL|PRIVATE_PATH/);
  const long = replyDecisionInput({...options, prompt: '长'.repeat(10000), roomContext: {...room,
    messages: Array.from({length: 80}, (_, i) => ({speakerId: String(i), speaker: '群友', text: '长'.repeat(10000)}))}}, []);
  assert.ok(JSON.stringify(long).length < 5200);
  assert.ok(long.recent.length <= 12);
});

test('Codex decisions isolate the conversation and do not use the API', async () => {
  const target = {provider: 'codex', model: 'gpt-6-luna', reasoningEffort: 'low', serviceTier: 'default'} as const;
  const api = (async () => assert.fail('Codex decision called the API')) as typeof fetch;
  const report = await runReplyDecision({...options, replyDecisionTarget: target}, [], root,
    api as Parameters<typeof runReplyDecision>[3], async call => {
      assert.deepEqual(call.outputSchema?.required,['should_reply','reason']);
      assert.equal(call.outputSchema?.additionalProperties,false);
      assert.equal(call.model, target.model);
      assert.equal(call.reasoningEffort, 'low');
      assert.equal(call.ephemeral, true);
      assert.equal(call.threadId, undefined);
      assert.equal(call.llmProvider, undefined);
      assert.equal(call.threadConfig?.['features.shell_tool'], false);
      assert.doesNotMatch(JSON.stringify(call), /FULL_PERSONA_NOT_FOR_GATE|LONG_MEMORY_NOT_FOR_GATE|real-reply-thread/);
      return {replyText: '{"should_reply":false,"reason":"closing"}', commands: [], fileChanges: [], inputTokens: 90};
    });
  assert.equal(report.provider, 'codex');
  assert.equal(report.status, 'decided');
  assert.equal(report.shouldReply, false);
  assert.equal(report.inputTokens, 90);
});

test('invalid, incomplete, or HTTP errors stop after one API request and never become quiet approval', async () => {
  for (const make of [
    () => response({should_reply: 'false', reason: 'side_chat'}),
    () => response({should_reply: false, reason: 'side_chat'}, {status: 'incomplete'}),
    () => response({should_reply: true, reason: 'direct', text: 'unexpected speech'}),
    () => new Response('PRIVATE_HTTP_ERROR offline-secret', {status: 429}),
  ]) {
    let calls = 0;
    const report = await runReplyDecision(options, [], root, (async () => {calls++; return make();}) as any);
    assert.equal(calls, 1); assert.equal(report.status, 'failed'); assert.equal(report.shouldReply, undefined);
    assert.doesNotMatch(JSON.stringify(report), /PRIVATE_HTTP_ERROR|offline-secret/);
  }
});

test('cancellation does not start an API request and transport failures do not retry', async () => {
  const controller = new AbortController(); controller.abort();
  let calls = 0;
  const request = (async () => {calls++; throw Error('network failure with offline-secret');}) as any;
  const cancelled = await runReplyDecision({...options, signal: controller.signal}, [], root, request);
  assert.equal(cancelled.status, 'failed'); assert.equal(calls, 0);
  const failed = await runReplyDecision(options, [], root, request);
  assert.equal(calls, 1); assert.equal(failed.status, 'failed');
  assert.doesNotMatch(JSON.stringify(failed), /offline-secret/);
});
