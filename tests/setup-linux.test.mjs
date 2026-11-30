import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pickSubnet, providerConfig, renderTemplate } from '../scripts/setup-linux.mjs';

test('setup finds a free /24 across overlapping and narrower routes', () => {
  assert.equal(pickSubnet(['default', '0.0.0.0/0', '172.29.0.0/16', '10.231.210.173/32', 'fd00::/64']), '10.231.211.0/24');
  assert.throws(() => pickSubnet(['172.16.0.0/12', '10.0.0.0/8']), /找不到/);
});

test('Codex is selectable without losing saved provider settings', () => {
  const input = { active: 'deepseek', scope: 'character', providers: {
    deepseek: { baseUrl: 'https://example.test/v1', model: 'test', reasoningEffort: 'none' },
  } };
  assert.deepEqual(providerConfig(input, 'codex'), { ...input, active: 'codex', scope: 'foreground' });
  assert.equal(input.active, 'deepseek');
});

test('first run and model changes can use presets or a custom HTTPS Responses provider', () => {
  const base = providerConfig({ providers: {} }, 'deepseek');
  assert.deepEqual(base.providers.deepseek, { baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash',
    reasoningEffort: 'high', useRoleModels: false });
  const gemini = providerConfig(base, 'gemini', { baseUrl: 'https://gateway.example.test/v1/' });
  assert.equal(gemini.providers.gemini.model, 'gemini-3.8-flash');
  assert.equal(gemini.providers.gemini.baseUrl, 'https://gateway.example.test/v1');
  assert.equal(gemini.providers.deepseek, base.providers.deepseek);
  const custom = providerConfig(gemini, 'custom', { baseUrl: 'https://host.example.test/v1', model: 'vendor/name', reasoningEffort: 'medium' });
  assert.equal(custom.active, 'custom');
  assert.equal(custom.providers.custom.model, 'vendor/name');
  for (const baseUrl of ['https://key@host.test/v1','http://host.test','https://host.test/v1/responses','https://host.test/v1?key=secret']) {
    assert.throws(() => providerConfig(base,'custom',{baseUrl,model:'test'}), /HTTPS/u);
  }
  assert.throws(() => providerConfig(base,'gemini'), /Base URL/u);
});

test('installer renders the real templates without retaining placeholders', () => {
  const values = { root:'/srv/ruanruan', data:'/home/chat/.wechat-codex-desktop',
    node:'/opt/node/bin/node', path:'/opt/node/bin:/usr/bin' };
  const unit = renderTemplate(readFileSync(new URL('../desktop/wechat-desktop-runtime.service',import.meta.url),'utf8'),values);
  assert.match(unit, /WorkingDirectory=\/srv\/ruanruan/);
  assert.match(unit, /ExecStart=\/opt\/node\/bin\/node/);
  assert.match(unit, /Environment=PATH=\/opt\/node\/bin:\/usr\/bin/);
  assert.doesNotMatch(unit, /\/PATH\/TO|\/HOME\/OF/);
  const compose = renderTemplate(readFileSync(new URL('../desktop/compose.yaml',import.meta.url),'utf8'),values);
  assert.match(compose,/127\.0\.0\.1:3290:3000/);
  assert.match(compose,/\/home\/chat\/\.wechat-codex-desktop\/desktop\.env/);
  assert.doesNotMatch(compose,/\/HOME\/OF/);
});

function fakeCodex(directory, fail) {
  const file = join(directory,'fake-codex.mjs');
  writeFileSync(file, '#!' + process.execPath + '\n' + `
import {createInterface} from 'node:readline';
const fail = ${JSON.stringify(fail)};
const send = value => console.log(JSON.stringify(value));
const rl = createInterface({input:process.stdin});
rl.on('line', raw => {
  const call=JSON.parse(raw);
  switch(call.method) {
    case 'initialize': send({id:call.id,result:{}}); break;
    case 'thread/start':
      if(!call.params.ephemeral || call.params.dynamicTools.length!==1
        || call.params.dynamicTools[0].name!=='setup_probe' || call.params.sandbox!=='read-only') process.exit(31);
      send({id:call.id,result:{thread:{id:'synthetic',ephemeral:fail!=='persistent'}}}); break;
    case 'turn/start':
      send({id:call.id,result:{turn:{id:'turn'}}});
      send({id:'tool',method:'item/tool/call',params:{threadId:'synthetic',tool:'setup_probe'}});
      break;
    default:
      if(call.id!=='tool') break;
      const text=fail==='bad-result'?'unrelated':call.result.contentItems[0].text;
      send({method:'item/completed',params:{threadId:'synthetic',item:{type:'agentMessage',text}}});
      send({method:'turn/completed',params:{threadId:'synthetic',turn:{status:'completed'}}});
  }
});
`,{mode:0o700});
  return file;
}

test('model probe requires an ephemeral thread and a completed real tool round-trip', t => {
  const root = mkdtempSync(join(tmpdir(),'ruanruan-setup-test-'));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  const probe = new URL('../scripts/linux-model-probe.mjs',import.meta.url);
  for (const [fail,wanted] of [[null,0],['bad-result',1],['persistent',1]]) {
    const dir = mkdtempSync(join(root,'case-'));
    const folder = join(dir,'providers');
    mkdirSync(folder);
    const target={model:'fake',reasoningEffort:'low',serviceTier:'default'};
    writeFileSync(join(folder,'character-models.json'),JSON.stringify({generation:target,review:target}));
    writeFileSync(join(folder,'llm.json'),JSON.stringify({active:'codex',providers:{}}));
    const result = spawnSync(process.execPath,[probe.pathname,fakeCodex(dir,fail)],{
      env:{...process.env,WCB_DATA_DIR:dir,WCB_CODEX_EPHEMERAL:'1'},encoding:'utf8',timeout:12_000,
    });
    assert.equal(result.status,wanted,result.stderr || result.error?.message);
  }
});
