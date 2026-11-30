#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { accessSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync,
  readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';

const root = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/u, '');
const data = join(homedir(), '.wechat-codex-desktop');
const app = join(data, 'app');
const providers = join(app, 'providers');
const units = join(homedir(), '.config/systemd/user');
const markerPath = join(data, 'linux-setup.json');
const bridgePath = join(data, 'bridge.json');
const databasePath = join(data, 'database.json');
const readinessPath = join(data, 'database-state/readiness.json');
const systemDirectory = '/etc/ruanruan';
const assets = join(systemDirectory, 'install-assets');
const networkFile = join(systemDirectory, 'desktop-network.env');
const runtime = 'wechat-desktop-runtime.service';
const bridgeService = 'wechat-desktop-bridge.service';
const databaseService = 'wechat-desktop-database.service';
const heartbeat = 'ruanruan-heartbeat.service';
const gui = 'ruanruan-wechat-gui.service';
const direct = 'ruanruan-wechat-direct.service';
const manual = 'wechat-desktop-manual.socket';
const foregroundUnits = [runtime,bridgeService,databaseService];
const servicePath = ['/usr/local/bin','/usr/bin','/bin','/usr/local/sbin','/usr/sbin','/sbin'];
const env = { ...process.env, WCB_DATA_DIR: app, WCB_DESKTOP_DATA: data, WCB_DESKTOP_CONFIG: bridgePath,
  WCB_BUILD_DIR: join(root, 'dist-desktop'), PATH: [dirname(process.execPath),process.env.PATH ?? servicePath.join(':')].join(':') };

const presets = {
  deepseek: { baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash', reasoningEffort: 'high' },
  gemini: { model: 'gemini-3.8-flash' },
  custom: {},
};
const usingCodex = { model: 'gpt-6-luna', reasoningEffort: 'low', serviceTier: 'default' };
const roles = { generation: usingCodex, review: usingCodex, repair: usingCodex,
  participation: { ...usingCodex, provider: 'codex' } };

function json(file, optional = false) {
  try { return JSON.parse(readFileSync(file, 'utf8')); }
  catch (error) { if (optional && error.code === 'ENOENT') return undefined; throw error; }
}
function write(file, contents, mode = 0o600) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + '.' + randomBytes(6).toString('hex') + '.tmp';
  try {
    writeFileSync(temp, contents, { mode, flag: 'wx' });
    renameSync(temp, file);
  } finally { rmSync(temp, { force: true }); }
}
const save = (file, value) => write(file, JSON.stringify(value, null, 2) + '\n');

function command(program, args, { capture = false, allow = false, timeout, overrides = {} } = {}) {
  const child = spawnSync(program, args, { cwd: root, env: { ...env, ...overrides }, timeout, encoding: 'utf8',
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit' });
  if (child.error || (!allow && child.status !== 0)) {
    throw new Error(program + ' ' + args[0] + ' 执行失败' + (child.error ? '（' + child.error.code + '）' : ''));
  }
  return child;
}
const inspect = (program, args, options = {}) => command(program, args, { timeout: 30_000, capture: true, ...options });
const userctl = (args, options) => command('systemctl', ['--user', ...args], options);
const unitActive = name => inspect('systemctl', ['--user','is-active','--quiet',name], { allow: true }).status === 0;
function executable(name) {
  return env.PATH.split(':').filter(Boolean).map(folder => resolve(folder, name)).find(path => {
    try { accessSync(path, constants.X_OK); return true; } catch { return false; }
  });
}

function ipv4(cidr) {
  const [address, size = '32'] = cidr.split('/');
  const octets = address.split('.');
  const prefix = Number(size);
  if (octets.length !== 4 || octets.some(part => !/^\d{1,3}$/u.test(part) || Number(part) > 255)
    || !/^\d{1,2}$/u.test(size) || prefix > 32) return;
  const number = octets.reduce((value, part) => value * 256 + Number(part), 0);
  const width = 2 ** (32 - prefix);
  const low = Math.floor(number / width) * width;
  return [low, low + width - 1];
}
export function pickSubnet(routes) {
  const used = routes.map(ipv4).filter(range => range && range[1] - range[0] !== 2 ** 32 - 1);
  for (let i = 210; i < 250; i++) {
    for (const subnet of ['172.29.' + i + '.0/24', '10.231.' + i + '.0/24']) {
      const [low, high] = ipv4(subnet);
      if (!used.some(([a,b]) => a <= high && low <= b)) return subnet;
    }
  }
  throw new Error('找不到与现有路由和 Docker 网络不重叠的子网。');
}
function networkSubnet() {
  const routes = JSON.parse(inspect('ip',['-4','-j','route','show','table','all']).stdout).map(row => row.dst ?? 'default');
  const ids = inspect('docker',['network','ls','-q']).stdout.trim().split(/\s+/u).filter(Boolean);
  const networks = ids.length ? JSON.parse(inspect('docker',['network','inspect',...ids]).stdout) : [];
  return pickSubnet([...routes, ...networks.flatMap(network => (network.IPAM?.Config ?? []).map(row => row.Subnet).filter(Boolean))]);
}
export function renderTemplate(template, values) {
  return template.replaceAll('/PATH/TO/ruanruan', values.root)
    .replaceAll('/HOME/OF/DEPLOY_USER/.wechat-codex-desktop', values.data)
    .replaceAll('/usr/bin/node', values.node)
    .replace(/^Environment=PATH=.*$/gmu, 'Environment=PATH=' + values.path);
}
export function providerConfig(current, choice, details = {}) {
  if (!['codex', ...Object.keys(presets)].includes(choice)) throw new Error('未知模型预设。');
  const config = { ...current, active: choice, scope: 'foreground', providers: { ...current.providers } };
  delete config.generationProvider;
  if (choice === 'codex') return config;
  const defaults = presets[choice];
  const baseUrl = details.baseUrl ?? config.providers[choice]?.baseUrl ?? defaults.baseUrl;
  let url;
  try { url = new URL(baseUrl); } catch { throw new Error('请填写 HTTPS Responses Base URL。'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash
    || /\/(responses|chat\/completions)\/?$/u.test(url.pathname)) throw new Error('请填写 HTTPS API 根地址，地址中不要放凭据或请求路径。');
  const model = details.model ?? config.providers[choice]?.model ?? defaults.model;
  if (!model || !/^[\w.\-:/]+$/u.test(model)) throw new Error('请填写供应方的实际模型 ID。');
  const reasoningEffort = details.reasoningEffort ?? config.providers[choice]?.reasoningEffort ?? defaults.reasoningEffort ?? 'low';
  if (!['none','low','medium','high','xhigh','max','ultra'].includes(reasoningEffort)) throw new Error('推理档位无效。');
  config.providers[choice] = { ...config.providers[choice], baseUrl: url.href.replace(/\/+$/u,''), model,
    reasoningEffort, useRoleModels: false };
  return config;
}

function preflight(mode) {
  if (process.platform !== 'linux' || process.arch !== 'x64') throw new Error('首版支持 x86_64 Linux。');
  if (process.getuid() === 0) throw new Error('请在部署账号下运行。安装系统服务时向导会调用 sudo。');
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || major === 22 && minor < 13) throw new Error('需要 Node.js 22.13 或更新版本。');
  // Compose bind mounts and systemd's generated command arguments use these paths.
  for (const path of [root, data, process.execPath]) {
    if (!/^\/[\p{L}\p{N}_./-]+$/u.test(path)) throw new Error('请把项目、Node 与用户数据放在无空格和特殊符号的绝对路径。');
  }
  if (Buffer.byteLength(join(app,'codex-runtime.sock')) >= 104) throw new Error('用户目录过长，无法创建 Codex 本地套接字。');
  const required = mode === 'setup' ? ['npm','python3','docker','systemctl','systemd-run','ip','sudo','flock','git','loginctl']
    : ['systemctl','flock'];
  const missing = required.filter(name => !executable(name));
  if (missing.length) throw new Error('缺少命令 ' + missing.join('、'));
  inspect('systemctl',['--user','show-environment']);
  if (mode === 'setup') {
    const py = inspect('python3',['-c','import sys; print(int(sys.version_info >= (3, 11)))']).stdout.trim();
    if (py !== '1') throw new Error('需要 Python 3.11 或更新版本。');
    const dockerHost = env.DOCKER_HOST || inspect('docker',['context','inspect','--format','{{.Endpoints.docker.Host}}']).stdout.trim();
    if (!/^unix:\/\/(?:\/var)?\/run\/docker\.sock$/u.test(dockerHost)) throw new Error('需要使用本机系统 Docker Engine 的套接字。');
    inspect('docker',['info','--format','{{.ServerVersion}}']);
    inspect('docker',['compose','version']);
    inspect('systemctl',['is-active','--quiet','docker.service']);
  }
}
async function installState() {
  if (existsSync(data) && lstatSync(data).isSymbolicLink()) throw new Error('数据目录是符号链接，请用手动部署流程核对已有实例。');
  const saved = json(markerPath, true);
  if (saved) {
    if (saved.root !== root || saved.uid !== process.getuid() || saved.version !== 1)
      throw new Error('此数据目录属于另一份安装，请从原检出运行安装向导。');
    return saved;
  }
  if (existsSync(data) && readdirSync(data).length) throw new Error('检测到已有实例。首次向导只初始化空目录，现有实例请走升级流程。');
  const owner = '# ruanruan-linux-setup uid=' + process.getuid() + ' ';
  if (existsSync(networkFile) || [direct,gui].some(name => existsSync(join('/etc/systemd/system',name)))
    || [runtime,bridgeService,databaseService,manual].some(name => existsSync(join(units,name)))) {
    throw new Error('检测到已有桌面服务或系统网络配置，请先核对所属实例。');
  }
  for (const priority of ['1700','1701']) {
    if (inspect('ip',['-4','rule','show','priority',priority]).stdout.trim()) throw new Error('路由规则优先级 ' + priority + ' 已被占用。');
  }
  await new Promise((done,reject) => {
    const probe = createServer();
    probe.once('error',() => reject(new Error('本机桌面端口 3290 已被占用。')));
    probe.listen(3290,'127.0.0.1',() => probe.close(done));
  });
  const savedNew = { version: 1, root, uid: process.getuid(), subnet: networkSubnet(), owner, stage: 'new' };
  save(markerPath, savedNew);
  return savedNew;
}
function initializeFiles() {
  for (const dir of [app, providers, join(app,'logs'), join(data,'bridge'), join(data,'exchange'), join(data,'config')]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  if (!existsSync(bridgePath)) save(bridgePath, { ...json(join(root,'desktop/bridge.example.json')),
    queueDirectory: join(data,'bridge'), exchangeDirectory: join(data,'exchange') });
  if (!existsSync(join(app,'prompt-bundle'))) symlinkSync(join(root,'personas/ruanruan/prompt-bundle'),join(app,'prompt-bundle'),'dir');
  if (!existsSync(join(providers,'character-models.json'))) save(join(providers,'character-models.json'),roles);
  if (!existsSync(join(providers,'heartbeat.json'))) save(join(providers,'heartbeat.json'),{ backend:'codex', experienceVersion:2 });
  if (!existsSync(join(data,'desktop.env'))) {
    write(join(data,'desktop.env'), [
      'PUID=' + process.getuid(), 'PGID=' + process.getgid(), 'TZ=Asia/Shanghai',
      'CUSTOM_USER=ruanruan', 'PASSWORD=' + randomBytes(24).toString('base64url'),
    ].join('\n') + '\n');
  }
}

async function findCodex(ask, mode, installed) {
  const localBin = join(data,'toolchain/node_modules/.bin');
  env.PATH = [localBin, dirname(process.execPath), env.PATH].join(':');
  let codex = installed ?? executable('codex');
  const supports = () => codex && inspect(codex,['app-server','--help'],{ allow:true }).status === 0;
  if (installed && (!existsSync(installed) || !supports())) {
    throw new Error('安装时使用的 Codex CLI 已移动或无法启动，请恢复这个路径 ' + installed);
  }
  if (!supports()) {
    if (mode !== 'setup' || !await ask.yes('安装项目专用的 Codex CLI（@openai/codex）？', true))
      throw new Error('没有可用的 Codex CLI，请安装后重新运行。');
    command('npm',['install','--prefix',join(data,'toolchain'),'--no-audit','--no-fund','@openai/codex']);
    codex = executable('codex');
    if (!supports()) throw new Error('Codex CLI 安装后检查失败。');
  }
  console.log(inspect(codex,['--version']).stdout.trim());
  if (inspect(codex,['login','status'],{ allow:true }).status !== 0) {
    console.log('请为回复或审稿所用的 Codex 完成登录。');
    command(codex,['login']);
    if (inspect(codex,['login','status'],{ allow:true }).status !== 0) throw new Error('Codex 登录尚未完成。');
  }
  return codex;
}

async function configureModel(ask, codex) {
  const configPath = join(providers,'llm.json');
  const current = json(configPath,true) ?? { active:'codex', providers:{} };
  const defaultId = Object.hasOwn(presets,current.active) ? current.active : 'codex';
  const choice = await ask.text('回复模型 [codex / deepseek / gemini / custom]', defaultId);
  const previous = current.providers[choice] ?? {};
  let details = {}, credential;
  if (Object.hasOwn(presets,choice)) {
    if (choice === 'gemini') console.log('Gemini 预设使用支持 Responses 的网关，请填写网关地址和 Key。');
    const needsUrl = !previous.baseUrl && !presets[choice].baseUrl;
    const needsModel = !previous.model && !presets[choice].model;
    const advanced = await ask.yes('自定义预填参数？');
    if (needsUrl || advanced) details.baseUrl = await ask.text('HTTPS Responses Base URL', previous.baseUrl ?? presets[choice].baseUrl);
    if (needsModel || advanced) details.model = await ask.text('模型 ID',previous.model ?? presets[choice].model);
    if (advanced) details.reasoningEffort = await ask.text('推理档位',previous.reasoningEffort ?? presets[choice].reasoningEffort ?? 'low');
  }
  const next = providerConfig(current,choice,details);
  if (choice !== 'codex') {
    const existing = json(join(providers,choice + '.json'),true);
    const sameEndpoint = previous.baseUrl === next.providers[choice].baseUrl;
    const key = existing?.apiKey && sameEndpoint && !await ask.yes('更换 API Key？') ? existing.apiKey : await ask.secret('API Key');
    credential = { ...existing, apiKey:key };
    console.log('正文使用 ' + next.providers[choice].model + '，接话、审稿和生活心跳使用 Codex。');
  }
  const temp = mkdtempSync(join(tmpdir(),'ruanruan-model-'));
  try {
    const staging = join(temp,'providers');
    save(join(staging,'llm.json'), { ...next, providers: choice === 'codex' ? {} : { [choice]:next.providers[choice] } });
    copyFileSync(join(providers,'character-models.json'), join(staging,'character-models.json'));
    if (credential) save(join(staging,choice + '.json'),credential);
    command(process.execPath,[join(root,'scripts/linux-model-probe.mjs'), codex], {
      timeout: 165_000, overrides: { WCB_DATA_DIR:temp,WCB_CODEX_EPHEMERAL:'1' },
    });
  } finally { rmSync(temp,{ recursive:true,force:true }); }
  return { next, choice, credential };
}
function applyModel(model) {
  if (model.credential) save(join(providers,model.choice + '.json'),model.credential);
  save(join(providers,'llm.json'),model.next);
}

function installDesktop(state, codex) {
  const desktop = join(root,'desktop');
  const path = [...new Set([dirname(process.execPath),dirname(codex),...servicePath])].join(':');
  if (!/^[/\p{L}\p{N}_.:-]+$/u.test(path)) throw new Error('Codex 和 Node 的路径不能包含空格或特殊符号。');
  const template = file => renderTemplate(readFileSync(join(root,file),'utf8'),
    { root, data, node:process.execPath, path: file.endsWith('/' + runtime)
      ? [...new Set([dirname(codex),...path.split(':')])].join(':') : path });
  for (const name of [runtime,bridgeService,databaseService,manual,'wechat-desktop-manual@.service',
    'wechat-chat.slice','wechat-background.slice',heartbeat]) {
    const folder = existsSync(join(desktop,name)) ? 'desktop' : 'systemd';
    let contents = template(join(folder,name));
    if (name === runtime) contents = contents.replace('[Service]\n','[Service]\nEnvironment=WCB_BUILD_DIR=' + join(root,'dist-desktop') + '\n');
    write(join(units,name),contents,0o644);
  }
  const owned = state.owner + root;
  if (existsSync(networkFile) && !readFileSync(networkFile,'utf8').split('\n').includes(owned)) {
    throw new Error('现有系统网络配置不属于本次安装。');
  }
  const temp = mkdtempSync(join(tmpdir(),'ruanruan-units-'));
  try {
    write(join(temp,'desktop-network.env'),owned + '\nWCB_WECHAT_SUBNET=' + state.subnet + '\n',0o644);
    write(join(temp,'compose.yaml'),template('desktop/compose.yaml'),0o644);
    const staticAssets = ['direct-network.sh','start-wechat.sh','init-selkies-control.sh','install_selkies_control.py','selkies_manual_control.py'];
    for (const name of staticAssets) copyFileSync(join(desktop,name),join(temp,name));
    write(join(temp,direct),template('desktop/' + direct).replace(join(root,'desktop/direct-network.sh'),join(assets,'direct-network.sh')),0o644);
    write(join(temp,gui),template('desktop/' + gui).replace(join(root,'desktop'),assets),0o644);
    inspect('docker',['compose','--project-directory',temp,'--env-file',join(temp,'desktop-network.env'),'-f',join(temp,'compose.yaml'),'config','--quiet'],
      { overrides: { WCB_WECHAT_SUBNET: state.subnet } });
    command('sudo',['install','-d','-m','755',systemDirectory,assets]);
    command('sudo',['install','-m','644',join(temp,'desktop-network.env'),networkFile]);
    command('sudo',['install','-m','644',join(temp,'compose.yaml'),assets]);
    for (const name of staticAssets) command('sudo',['install','-m',name.endsWith('.sh') ? '755' : '644',join(temp,name),assets]);
    command('sudo',['install','-m','644',join(temp,direct),join(temp,gui),'/etc/systemd/system/']);
    command('sudo',['loginctl','enable-linger',userInfo().username]);
    userctl(['daemon-reload']);
    userctl(['enable','--now',manual]);
    command('sudo',['systemctl','daemon-reload']);
    command('sudo',['systemctl','enable','--now',direct,gui]);
  } finally { rmSync(temp,{ recursive:true,force:true }); }
}

async function bindAndPrepare(ask) {
  const bridge = json(bridgePath);
  const known = bridge.contacts.find(row => row.peerId === bridge.ownerPeerId);
  const ready = json(readinessPath,true);
  const saved = json(databasePath,true);
  const wechatId = /^[A-Za-z0-9_-]{3,80}$/u;
  const account = await ask.text('已登录的阮阮微信号',bridge.accountWechatId);
  const owner = await ask.text('部署者自己的微信号',bridge.setupOwnerWechatId);
  const label = await ask.text('微信界面显示的唯一联系人备注',known?.uiLabel);
  if (!wechatId.test(account) || !wechatId.test(owner) || account === owner) throw new Error('请核对两个不同的微信号。');
  const peerId = 'owner-' + createHash('sha256').update(owner).digest('hex').slice(0,16);
  if (known && (bridge.accountWechatId !== account || bridge.ownerPeerId !== peerId || known.uiLabel !== label))
    throw new Error('已保存的身份和备注与本次输入不一致，请按已核对的绑定继续。');
  if (!known) save(bridgePath,{ ...bridge, ownerPeerId:peerId, accountWechatId:account, setupOwnerWechatId:owner,
    contacts:[{ peerId,uiLabel:label,identityNote:'已由部署者核对的微信号' }] });
  if (!(saved?.accountWechatId === account && saved?.ownerWechatId === owner
    && saved?.uiLabel === label && inspect('docker',['image','inspect',saved.readerImage],{allow:true}).status === 0)) {
    command('python3',[join(root,'desktop/install_database_transport.py'),'--account-wechat-id',account,'--owner-wechat-id',owner]);
  }
  const bindingKeys = ['accountDirectory','selfUsername','ownerUsername'];
  const prepared = (record, candidate) => record?.prepared === true && bindingKeys.every(key =>
    typeof candidate?.[key] === 'string' && candidate[key] === record.binding?.[key]);
  if (!prepared(ready,bridge.database)) {
    command('python3',[join(root,'desktop/database_operator.py'),'--prepare']);
    if (!prepared(json(readinessPath,true),json(bridgePath).database)) throw new Error('准备尚未完成，请核对二维码和当前所选联系人的会话。');
  }
  if (!await ask.yes('身份准备完成。现在启用微信自动回复？')) return false;
  const disabledBridge = readFileSync(bridgePath);
  const disabledDatabase = readFileSync(databasePath);
  try {
    command(process.execPath,[join(root,'desktop/activate.mjs'),'--transport','database',
      '--account-wechat-id',account,'--owner-wechat-id',owner,'--ui-label',label]);
  } catch (error) {
    userctl(['disable','--now',databaseService,bridgeService],{ allow:true });
    write(bridgePath,disabledBridge); write(databasePath,disabledDatabase);
    throw error;
  }
  const activated = json(bridgePath);
  delete activated.setupOwnerWechatId;
  save(bridgePath,activated);
  return true;
}

async function setup(ask) {
  const state = await installState();
  initializeFiles();
  if (json(bridgePath).enabled) {
    if (state.stage !== 'active') {
      // Enable may have been interrupted after the original confirmation.
      if (json(databasePath,true)?.enabled !== true) throw new Error('上次启用未完成，请核对读库配置后继续。');
      userctl(['enable','--now',...foregroundUnits,heartbeat]);
      state.stage = 'active'; save(markerPath,state);
    }
    console.log('实例已启用。用 status 查看，或用 model 修改模型。');
    return;
  }
  const codex = await findCodex(ask,'setup',state.codex);
  if (state.stage === 'new') {
    command('npm',['ci','--no-audit','--no-fund']);
    command('npm',['run','build:desktop']);
    applyModel(await configureModel(ask,codex));
    state.stage = 'model'; state.codex = codex; save(markerPath,state);
  }
  if (state.stage === 'model') {
    installDesktop(state,codex);
    state.stage = 'desktop'; save(markerPath,state);
  }
  const deadline = Date.now() + 60_000;
  while (true) {
    try {
      const page = await fetch('http://127.0.0.1:3290/',{ signal:AbortSignal.timeout(2000),redirect:'manual' });
      await page.body?.cancel();
      if (page.status < 500) break;
    } catch { /* The service may still be starting after the image pull. */ }
    if (Date.now() >= deadline) throw new Error('桌面仍在启动或拉取镜像。查看 sudo journalctl -u ' + gui + '，待就绪后继续 setup。');
    await delay(1000);
  }
  console.log('微信登录页 http://127.0.0.1:3290/，用户名 ruanruan。');
  console.log('桌面密码在 ' + join(data,'desktop.env') + ' 的 PASSWORD 项。');
  console.log('远程访问时在自己的电脑运行 ssh -N -L 127.0.0.1:13390:127.0.0.1:3290 ' + userInfo().username + '@服务器地址');
  console.log('保持隧道运行，然后打开 http://127.0.0.1:13390/ 。');
  console.log('扫码登录后，打开已核对的管理员会话，并关闭远程桌面浏览器页以释放接管。');
  if (!await ask.yes('已完成扫码和身份核对？')) {
    console.log('进度已保存，再运行一次安装向导即可继续。');
    return;
  }
  if (await bindAndPrepare(ask)) {
    userctl(['enable','--now',heartbeat]);
    state.stage = 'active'; save(markerPath,state);
    console.log('已启用。请从微信发一条普通消息，看见回复后运行 status 核对送达记录。');
  }
}

async function changeModel(ask) {
  const state = json(markerPath,true);
  if (state?.root !== root || !existsSync(join(root,'dist-desktop/src/llm.js'))) throw new Error('请先完成此检出的安装和构建。');
  const codex = await findCodex(ask,'model',state.codex);
  const proposed = await configureModel(ask,codex);
  const running = unitActive(runtime);
  const enabled = json(bridgePath).enabled;
  if (!running && !enabled) { applyModel(proposed); return; }
  const hold = join(data,'auto-repair/deploy-hold.json');
  mkdirSync(dirname(hold),{ recursive:true,mode:0o700 });
  try { writeFileSync(hold,JSON.stringify({ pid:process.pid, until:Date.now()+180_000 }),{ mode:0o600,flag:'wx' }); }
  catch (error) {
    if (error.code === 'EEXIST') {
      const current = json(hold,true);
      if (current?.until < Date.now()) throw new Error('已有过期的部署暂停文件，请核对操作进程并清理 ' + hold);
      throw new Error('另一项部署操作正在使用暂停标记，请等待完成。');
    }
    throw error;
  }
  let heartWasActive = false, saved = false;
  const before = new Map();
  try {
    heartWasActive = unitActive(heartbeat);
    const files = ['llm.json',...(proposed.credential ? [proposed.choice + '.json'] : [])];
    for (const name of files) before.set(name,existsSync(join(providers,name)) ? readFileSync(join(providers,name)) : undefined);
    if (heartWasActive) userctl(['stop',heartbeat]);
    console.log('正在等待现有聊天和发送任务结束。');
    const dbFile = join(data,'bridge/channel.sqlite3');
    const { DatabaseSync } = await import('node:sqlite');
    function busy() {
      const jobs = inspect('systemctl',['--user','list-units','--state=active,activating,deactivating','--no-legend','wechat-task-*.service']).stdout.trim();
      if (jobs || !existsSync(dbFile)) return !!jobs;
      const db = new DatabaseSync(dbFile,{readOnly:true});
      try { return !!db.prepare('SELECT 1 FROM ui_lease WHERE expires>?').get(Date.now()); }
      finally { db.close(); }
    }
    const end = Date.now() + 100_000;
    let idleChecks = 0;
    while (idleChecks < 2) {
      if (Date.now() >= end) throw new Error('还有任务正在运行，请稍后重新切换模型。');
      await delay(1000);
      idleChecks = busy() ? 0 : idleChecks + 1;
    }
    saved = true;
    applyModel(proposed);
    userctl(['restart',runtime],{timeout:50_000});
  } catch (error) {
    if (saved) {
      for (const [name,contents] of before) contents ? write(join(providers,name),contents) : rmSync(join(providers,name),{force:true});
      if (running) userctl(['restart',runtime],{allow:true,timeout:50_000});
    }
    throw error;
  } finally {
    rmSync(hold,{force:true});
    if (heartWasActive) userctl(['start',heartbeat],{allow:true});
  }
  console.log('模型配置已应用。新的微信消息将使用新配置。');
}

async function showStatus() {
  const marker = json(markerPath,true);
  if (!marker) { console.log('这台机器尚未使用向导安装。'); return; }
  const config = json(join(providers,'llm.json'),true);
  console.log('安装阶段 ' + marker.stage + '，回复模型 ' + (config?.providers[config?.active]?.model ?? 'Codex'));
  for (const name of [runtime,bridgeService,databaseService,heartbeat,manual]) console.log(name,unitActive(name) ? '运行中' : '未运行');
  const file = join(data,'bridge/channel.sqlite3');
  if (existsSync(file)) {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(file,{readOnly:true});
    try {
      const summary = db.prepare('SELECT status, count(*) AS count FROM outgoing GROUP BY status').all();
      console.log('出站回执 ' + JSON.stringify(summary));
    } finally { db.close(); }
  }
}

function prompts() {
  async function question(label, hidden = false) {
    const muted = new Writable({write(_data,_encoding,done) { done(); }});
    const reader = createInterface({input:process.stdin,output:hidden ? muted : process.stdout,terminal:true});
    if (hidden) process.stdout.write(label);
    try { return (await reader.question(hidden ? '' : label)).trim(); }
    finally { reader.close(); if (hidden) console.log(); }
  }
  return {
    async text(label, fallback) {
      const result = await question(label + (fallback ? ' [' + fallback + ']' : '') + ' ');
      if (!result && !fallback) throw new Error('需要填写 ' + label);
      return result || fallback;
    },
    async yes(label, fallback = false) {
      const answer = await question(label + (fallback ? ' [Y/n] ' : ' [y/N] '));
      if (!answer) return fallback;
      if (/^(y|yes|是)$/iu.test(answer)) return true;
      if (/^(n|no|否)$/iu.test(answer)) return false;
      throw new Error('请输入 y 或 n。');
    },
    async secret(label) {
      const result = await question(label + '（输入不回显） ',true);
      if (!result) throw new Error('API Key 不能为空。');
      return result;
    },
  };
}

async function main([mode = 'setup', ...rest]) {
  if (rest.length || !['setup','model','status','doctor','--help'].includes(mode)) throw new Error('可用命令 setup | model | status | doctor');
  if (mode === '--help') {
    console.log('node scripts/setup-linux.mjs [setup | model | status | doctor]');
    return;
  }
  if (mode === 'status') return showStatus();
  preflight(mode === 'doctor' ? 'setup' : mode);
  if (mode === 'doctor') {
    const codex = executable('codex') ?? join(data,'toolchain/node_modules/.bin/codex');
    const check = inspect(codex,['app-server','--help'],{ allow:true });
    if (check.status !== 0) throw new Error('Codex CLI 不支持 app-server。');
    console.log('Linux 依赖和 Codex CLI 检查通过。');
    return;
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('请在交互终端运行，以完成登录、凭据填写和启用确认。');
  // Hold one per-user lock across setup or model changes, including their child commands.
  const lockPath = join(homedir(),'.ruanruan-linux-setup.lock');
  if (process.env.RUANRUAN_SETUP_LOCK !== String(process.pid)) {
    // flock execs this program under an inherited lock and releases it even after a crash.
    command('flock',['-n','-E','75',lockPath,'/bin/sh','-c',
      'RUANRUAN_SETUP_LOCK=$$ exec "$@"','sh',process.execPath,fileURLToPath(import.meta.url),mode]);
    return;
  }
  const ask = prompts();
  if (mode === 'setup') await setup(ask);
  else await changeModel(ask);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main(process.argv.slice(2)).catch(error => {
    console.error('阮阮安装向导 ' + error.message);
    process.exitCode = 1;
  });
}
