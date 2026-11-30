// Runs only with a temporary provider configuration and a synthetic tool.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { randomBytes } from 'node:crypto';
import { llmRuntimeRegistration, withChatLlm } from '../dist-desktop/src/llm.js';
import { loadCharacterModels } from '../dist-desktop/src/character-models.js';
import { CHARACTER_CONFIG } from '../dist-desktop/src/companion-profile.js';

async function probe(codex, options) {
  const child = spawn(codex, ['app-server', ...options.args], {
    cwd: process.env.WCB_DATA_DIR, env: { ...process.env, ...options.env }, stdio: ['pipe', 'pipe', 'ignore'],
  });
  const lines = createInterface({ input: child.stdout });
  const closed = once(child, 'close').catch(() => {});
  const pending = new Map();
  const token = randomBytes(8).toString('hex');
  let sequence = 0, threadId, toolCalled = false, answer = '';
  let complete, fail;
  const done = new Promise((resolve, reject) => { complete = resolve; fail = reject; });
  // Completion may race the acknowledgement of turn/start.
  void done.catch(() => {});
  const sending = value => child.stdin.write(JSON.stringify(value) + '\n');
  function request(method, params) {
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      sending({ id, method, params });
    });
  }
  function stopWaiting() {
    const error = new Error('模型或 app-server 未在预检时限内完成');
    for (const item of pending.values()) item.reject(error);
    fail(error);
  }
  const timer = setTimeout(stopWaiting, 75_000);
  child.on('error', stopWaiting);
  child.stdin.on('error', stopWaiting);
  child.once('exit', stopWaiting);
  lines.on('line', line => {
    let event;
    try { event = JSON.parse(line); } catch { return; }
    if (!event.method && pending.has(event.id)) {
      const item = pending.get(event.id); pending.delete(event.id);
      if (event.error) item.reject(new Error('模型预检请求被拒绝'));
      else item.resolve(event.result);
      return;
    }
    if (event.id !== undefined) {
      if (event.method === 'item/tool/call' && event.params?.threadId === threadId
        && event.params?.tool === 'setup_probe') {
        toolCalled = true;
        sending({ id: event.id, result: { success: true, contentItems: [{ type: 'inputText', text: token }] } });
      } else sending({ id: event.id, error: { code: -32601, message: 'Only setup_probe is available' } });
      return;
    }
    if (!threadId || event.params?.threadId !== threadId) return;
    if (event.method === 'item/completed' && event.params.item?.type === 'agentMessage'
      && event.params.item.phase !== 'commentary') answer = event.params.item.text;
    if (event.method === 'turn/completed') complete(event.params.turn?.status);
  });
  try {
    await request('initialize', { clientInfo: { name: 'ruanruan_setup', version: '1.0.0' },
      capabilities: { experimentalApi: true } });
    sending({ method: 'initialized' });
    const result = await request('thread/start', { ephemeral: true, cwd: process.env.WCB_DATA_DIR,
      model: options.model, modelProvider: options.modelProvider, approvalPolicy: 'never', sandbox: 'read-only',
      baseInstructions: 'This is a synthetic installation check. Use the setup_probe tool and respond with its returned token.',
      config: { ...CHARACTER_CONFIG, ...options.threadConfig, web_search: 'disabled' },
      dynamicTools: [{ name: 'setup_probe', description: 'Return the installation check token',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false } }],
    });
    threadId = result.thread.id;
    if (result.thread.ephemeral !== true) throw new Error('此 CLI 无法确认临时会话支持，请更新后重试');
    await request('turn/start', { threadId, model: options.model, effort: options.reasoningEffort,
      serviceTier: 'default', input: [{ type: 'text', text: 'Call setup_probe once, then return its token.', text_elements: [] }] });
    if (await done !== 'completed' || !toolCalled || !answer?.includes(token)) {
      throw new Error('模型未完成测试工具调用或未返回结果');
    }
  } finally {
    clearTimeout(timer);
    lines.close();
    child.kill('SIGTERM');
    const force = setTimeout(() => child.kill('SIGKILL'), 2000);
    await closed;
    clearTimeout(force);
  }
}

const [codex] = process.argv.slice(2);
try {
  const roles = loadCharacterModels();
  const registration = llmRuntimeRegistration();
  const generation = withChatLlm({ profile: 'companion', ...roles.generation });
  await probe(codex, { ...registration, ...generation });
  if (generation.modelProvider) await probe(codex, { args: [], env: {}, ...roles.review });
  console.log('模型预检通过，已验证临时会话、流式回复和工具调用。');
} catch (error) {
  console.error('模型预检失败。请检查登录、模型权限、地址和 API 协议。' + error.message);
  process.exitCode = 1;
}
