import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync, chmodSync, statSync, symlinkSync, cpSync, existsSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { openStore } from '../src/config.mjs';
import { initializeUbuntu, repairDataPermissions, validateDataSource } from '../src/init-ubuntu.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const uid = process.getuid?.() || 1000, gid = process.getgid?.() || 1000;
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-ubuntu-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('Ubuntu 初始化修复目录模式并保留旧密码、模型、Key、QQ 数据和 Token，重复执行不重置', async t => {
  const dir = fixture(t), dataDir = join(dir, 'data');
  const store = await openStore(dataDir, 'password8');
  store.save({ deepseekKey: 'test-key-to-preserve', model: 'saved-model', allowedGroups: ['123456789'] });
  const adminBefore = readFileSync(join(dataDir, 'admin.json'), 'utf8');
  mkdirSync(join(dataDir, 'napcat/qq'), { recursive: true });
  writeFileSync(join(dataDir, 'napcat/qq/session.bin'), 'existing-session');
  chmodSync(dataDir, 0o755);
  const params = { dataDir, uid, gid, initialPassword: 'another-password' };
  await initializeUbuntu(params);
  const first = JSON.parse(readFileSync(join(dataDir, 'config.json')));
  await initializeUbuntu(params);
  const second = JSON.parse(readFileSync(join(dataDir, 'config.json')));
  assert.equal(readFileSync(join(dataDir, 'admin.json'), 'utf8'), adminBefore);
  assert.equal(second.deepseekKey, 'test-key-to-preserve');
  assert.equal(second.model, 'saved-model');
  assert.deepEqual(second.allowedGroups, [{ id: '123456789', ds: true, video: true, scheduledChat: true }]);
  assert.equal(second.webhookToken, store.config.webhookToken);
  assert.equal(second.napcatToken, first.napcatToken);
  assert.equal(second.onebotToken, first.onebotToken);
  assert.equal(readFileSync(join(dataDir, 'napcat/qq/session.bin'), 'utf8'), 'existing-session');
  assert.equal(statSync(dataDir).mode & 0o777, 0o700);
  assert.equal(statSync(join(dataDir, 'config.json')).mode & 0o777, 0o600);
  assert.equal(statSync(join(dataDir, 'admin.json')).uid, uid);
});

test('Ubuntu 权限修复不跟随 QQ 锁符号链接，拒绝敏感配置符号链接和 root 用户', async t => {
  const dir = fixture(t), dataDir = join(dir, 'data'), outside = join(dir, 'outside');
  mkdirSync(dataDir); writeFileSync(outside, 'do-not-change', { mode: 0o644 });
  const before = statSync(outside);
  symlinkSync(outside, join(dataDir, 'SingletonLock'));
  repairDataPermissions(dataDir, uid, gid);
  assert.equal(readFileSync(outside, 'utf8'), 'do-not-change');
  assert.equal(statSync(outside).mode, before.mode);
  assert.equal(statSync(outside).uid, before.uid);
  symlinkSync(outside, join(dataDir, 'config.json'));
  await assert.rejects(initializeUbuntu({ dataDir, uid, gid }), /配置路径不能是符号链接/);
  assert.throws(() => repairDataPermissions(dataDir, 0, gid), /不能使用 root/);
  assert.throws(() => repairDataPermissions(dataDir, '1000;id', gid), /整数/);
  for (const path of ['/', '.', './', '/home', '/var', '../data']) assert.throws(() => validateDataSource(path), /独立的数据目录/);
  for (const path of ['./data', '/opt/qq bot/data', '/srv/qq-data']) assert.doesNotThrow(() => validateDataSource(path));
  assert.equal(readFileSync(outside, 'utf8'), 'do-not-change');
});

function shellFixture(t, options = {}) {
  const dir = fixture(t), project = join(dir, 'project with spaces'), bin = join(dir, 'bin');
  mkdirSync(project); mkdirSync(bin);
  for (const name of ['ubuntu.sh', '.env.ubuntu.example', 'compose.ubuntu.yaml']) cpSync(join(root, name), join(project, name));
  writeFileSync(join(project, '.env'), 'BOT_BIND=127.0.0.1\n');
  const state = join(dir, 'state.json'), log = join(dir, 'calls.jsonl');
  writeFileSync(state, JSON.stringify({ binding: '0.0.0.0:3080', ...options }));
  writeFileSync(join(bin, 'uname'), '#!/bin/sh\necho Linux\n', { mode: 0o755 });
  writeFileSync(join(bin, 'docker'), `#!${process.execPath}
const fs = require('node:fs');
const a = process.argv.slice(2), state = JSON.parse(fs.readFileSync(process.env.TEST_DOCKER_STATE));
fs.appendFileSync(process.env.TEST_DOCKER_LOG, JSON.stringify(a) + '\\n');
if (a[0] === 'info') process.exit(0);
if (a[0] === 'inspect') {
  if (a[2].includes('NetworkSettings')) console.log(state.actualBinding || state.binding);
  else console.log('running healthy');
  process.exit(0);
}
if (a[0] !== 'compose') process.exit(10);
if (a[1] === 'version') process.exit(0);
const config = a.indexOf('-f');
if (config < 0 || !a[config + 1].endsWith('/compose.ubuntu.yaml')) process.exit(11);
if (!a.includes('--env-file') || !a[a.indexOf('--env-file') + 1].endsWith('/.env.ubuntu')) process.exit(12);
const command = a[config + 2];
if (command === 'build' && state.buildFail) process.exit(3);
if (command === 'run' && a.includes('--entrypoint')) console.log(state.binding);
if (command === 'run' && !a.includes('--entrypoint') && state.initFail) process.exit(4);
if (command === 'ps') {
  const target = a[a.length - 1];
  if (target !== 'napcat' || !state.noNapcatContainer) console.log('test-container-id');
}
if (command === 'port') console.log(state.actualBinding || state.binding);
`, { mode: 0o755 });
  const run = (extraArgs = []) => spawnSync('/bin/bash', [join(project, 'ubuntu.sh'), 'deploy', ...extraArgs], {
    cwd: dir, env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TEST_DOCKER_STATE: state, TEST_DOCKER_LOG: log }, encoding: 'utf8', timeout: 15000
  });
  const calls = () => readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  return { run, calls, project };
}

test('Ubuntu 部署在含空格目录工作，隔离旧 env、默认保活 NapCat 并仅强制重建后台与检查公网端口', t => {
  const f = shellFixture(t), result = f.run();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /实际端口：0.0.0.0:3080/);
  assert.equal(statSync(join(f.project, '.env.ubuntu')).mode & 0o777, 0o600);
  const calls = f.calls();
  const stopCall = calls.find(a => a.includes('stop'));
  assert.ok(stopCall && stopCall.includes('qq-bot') && !stopCall.includes('napcat'), '默认 deploy 不应无故停止 NapCat');
  assert.equal(calls.some(a => (a.includes('up') || a.includes('pull')) && a.includes('napcat')), false, '默认 deploy 不应更新 NapCat');
  assert.ok(calls.some(a => a.includes('up') && a.includes('--force-recreate') && a.includes('qq-bot') && !a.includes('napcat')));
  const index = command => calls.findIndex(a => a.includes(command));
  assert.ok(index('build') < index('stop'));
  assert.ok(index('stop') < calls.findIndex(a => a.includes('run') && !a.includes('--entrypoint')));

  const force = shellFixture(t), forceResult = force.run(['--recreate-napcat']);
  assert.equal(forceResult.status, 0, forceResult.stdout + forceResult.stderr);
  const forceCalls = force.calls();
  assert.ok(forceCalls.some(a => a.includes('pull') && a.includes('napcat')));
  assert.ok(forceCalls.some(a => a.includes('stop') && a.includes('qq-bot') && a.includes('napcat')));
  assert.ok(forceCalls.some(a => a.includes('up') && a.includes('--force-recreate') && a.includes('napcat') && a.includes('qq-bot')));

  const fresh = shellFixture(t, { noNapcatContainer: true }), freshResult = fresh.run();
  assert.equal(freshResult.status, 0, freshResult.stdout + freshResult.stderr);
  assert.ok(fresh.calls().some(a => a.includes('pull') && a.includes('napcat')));
  assert.ok(fresh.calls().some(a => a.includes('up') && a.includes('napcat') && !a.includes('qq-bot')));

  const badArg = shellFixture(t).run(['--unknown-flag']);
  assert.notEqual(badArg.status, 0);
  assert.match(badArg.stderr, /--recreate-napcat/);
});

test('Ubuntu 构建失败不停止旧服务，初始化失败不启动后台，端口未更新则部署失败', t => {
  const build = shellFixture(t, { buildFail: true });
  assert.equal(build.run().status, 3);
  assert.equal(build.calls().some(a => a.includes('stop')), false);
  const init = shellFixture(t, { initFail: true });
  assert.equal(init.run().status, 4);
  assert.equal(init.calls().some(a => a.includes('up')), false);
  const mismatch = shellFixture(t, { actualBinding: '127.0.0.1:3080' }), result = mismatch.run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /端口绑定不符合配置/);
  assert.equal(result.stdout.includes('后台已健康运行'), false);
});

test('VPS 磁盘负载低于 90% 时跳过清理，超过 90% 时清理临时目录与 Docker 镜像构建缓存且不停止容器', async t => {
  const dir = fixture(t), bin = join(dir, 'bin'), log = join(dir, 'docker-calls.jsonl'), dfState = join(dir, 'df.txt');
  mkdirSync(bin);
  writeFileSync(join(bin, 'df'), `#!${process.execPath}
const fs = require('node:fs');
const pct = fs.readFileSync(process.env.TEST_DF_STATE, 'utf8').trim();
console.log('Filesystem 1024-blocks Used Available Capacity Mounted on');
console.log('/dev/vda2 52428800 40000000 12428800 ' + pct + '% /');
`, { mode: 0o755 });
  writeFileSync(join(bin, 'docker'), `#!${process.execPath}
const fs = require('node:fs');
const a = process.argv.slice(2);
fs.appendFileSync(process.env.TEST_DOCKER_LOG, JSON.stringify(a) + '\\n');
if (a[0] === 'inspect') { console.log('true'); process.exit(0); }
if (a[0] === 'images') {
  console.log('qunyu-qq-bot:ubuntu');
  console.log('qunyu-qq-bot:before-53c1471');
  console.log('qunyu-qq-bot:rollback-20261029');
  process.exit(0);
}
if (a[0] === 'exec') {
  fs.writeFileSync(process.env.TEST_DF_STATE, '42');
  process.exit(0);
}
process.exit(0);
`, { mode: 0o755 });

  const script = join(root, 'scripts/vps-disk-guard.sh');
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, TEST_DF_STATE: dfState, TEST_DOCKER_LOG: log };

  // 1. 低于 90% 时不触发任何清理
  writeFileSync(dfState, '85');
  const low = spawnSync('/bin/bash', [script], { env, encoding: 'utf8' });
  assert.equal(low.status, 0, low.stderr);
  assert.match(low.stdout, /磁盘负载正常.*85%/);
  assert.equal(existsSync(log), false);

  // 2. 达到或超过 90% 时自动清理容器临时目录、历史回滚镜像与构建缓存，不执行 stop/restart
  writeFileSync(dfState, '92');
  const high = spawnSync('/bin/bash', [script], { env, encoding: 'utf8' });
  assert.equal(high.status, 0, high.stderr);
  assert.match(high.stdout, /触发自动磁盘清理.*92%/);
  assert.match(high.stdout, /清理完成.*92% -> 42%/);
  const calls = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.ok(calls.some(a => a[0] === 'exec' && a[1] === 'qunyu-qq-bot-1' && a.join(' ').includes('org.chromium.Chromium.')));
  assert.ok(calls.some(a => a[0] === 'rmi' && a[1] === 'qunyu-qq-bot:before-53c1471'));
  assert.ok(calls.some(a => a[0] === 'rmi' && a[1] === 'qunyu-qq-bot:rollback-20261029'));
  assert.equal(calls.some(a => a[0] === 'rmi' && a[1] === 'qunyu-qq-bot:ubuntu'), false);
  assert.ok(calls.some(a => a[0] === 'image' && a[1] === 'prune'));
  assert.ok(calls.some(a => a[0] === 'builder' && a[1] === 'prune'));
  assert.equal(calls.some(a => ['stop', 'restart', 'kill', 'rm'].includes(a[0])), false);

  // 3. --install-cron 生成 15 分钟定时巡检配置（兼容放置在独立目录如 /home/clean）
  const cleanDir = join(dir, 'clean');
  mkdirSync(cleanDir, { recursive: true });
  const standaloneScript = join(cleanDir, 'vps-disk-guard.sh');
  cpSync(script, standaloneScript);
  chmodSync(standaloneScript, 0o755);
  const cronFile = join(dir, 'qqbot-disk-guard.cron');
  const cronRes = spawnSync('/bin/bash', [standaloneScript, '--install-cron', '--threshold', '90'], {
    env: { ...env, DISK_GUARD_CRON_FILE: cronFile }, encoding: 'utf8'
  });
  assert.equal(cronRes.status, 0, cronRes.stderr);
  assert.match(readFileSync(cronFile, 'utf8'), /\*\/15 \* \* \* \* root .*\/clean\/vps-disk-guard\.sh" --threshold "90"/);

  // 4. 容器内定时 GC 清理超过 30 分钟的 Chromium 临时目录，保留近期目录
  const { Bot } = await import('../src/bot.mjs');
  const tmpRoot = join(dir, 'tmp');
  const staleDir = join(tmpRoot, 'org.chromium.Chromium.STALE');
  const freshDir = join(tmpRoot, 'org.chromium.Chromium.FRESH');
  mkdirSync(staleDir, { recursive: true });
  mkdirSync(freshDir, { recursive: true });
  const now = Date.now();
  utimesSync(staleDir, (now - 3600000) / 1000, (now - 3600000) / 1000);
  const bot = new Bot({ config: {} });
  t.after(() => bot.close());
  bot.pruneTransientCaches(now, tmpRoot);
  assert.equal(existsSync(staleDir), false);
  assert.equal(existsSync(freshDir), true);
});

test('三份机器人 Compose 与环境示例均透传 DATA_ENCRYPTION_KEY', () => {
  for (const file of ['compose.yaml', 'compose.integrated.yaml', 'compose.ubuntu.yaml']) {
    const content = readFileSync(join(root, file), 'utf8');
    assert.match(content, /^\s+DATA_ENCRYPTION_KEY:\s*\$\{DATA_ENCRYPTION_KEY:-\}\s*$/m, `${file} 缺少 DATA_ENCRYPTION_KEY 透传`);
  }
  for (const envFile of ['.env.example', '.env.ubuntu.example']) {
    const content = readFileSync(join(root, envFile), 'utf8');
    assert.match(content, /^DATA_ENCRYPTION_KEY=/m, `${envFile} 缺少 DATA_ENCRYPTION_KEY 示例`);
  }
});

test('NapCat 容器移除 SYS_ADMIN 副作用并透传代理与反检测开关、独立 machine-id、非 Docker 特征 MAC 与符号链接防护', async t => {
  for (const [file, macVar, accountVar, verboseVar, disableBypassVar, proxyHostVar, proxyPortVar, proxyCloseVar, dataVar] of [
    ['compose.ubuntu.yaml', 'UBUNTU_NAPCAT_MAC', 'UBUNTU_NAPCAT_ACCOUNT', 'UBUNTU_NAPCAT_VERBOSE_LOG', 'UBUNTU_NAPCAT_DISABLE_BYPASS', 'UBUNTU_NAPCAT_PROXY_HOST', 'UBUNTU_NAPCAT_PROXY_PORT', 'UBUNTU_NAPCAT_PROXY_CLOSE', 'UBUNTU_DATA_DIR'],
    ['compose.integrated.yaml', 'NAPCAT_MAC', 'NAPCAT_ACCOUNT', 'NAPCAT_VERBOSE_LOG', 'NAPCAT_DISABLE_BYPASS', 'NAPCAT_PROXY_HOST', 'NAPCAT_PROXY_PORT', 'NAPCAT_PROXY_CLOSE', 'BOT_DATA_DIR']
  ]) {
    const content = readFileSync(join(root, file), 'utf8');
    assert.match(content, new RegExp(`mac_address:\\s*"\\$\\{${macVar}:-70:85:c2:4a:18:02\\}"`), `${file} 缺少非 Docker 固定 MAC`);
    assert.equal(/02:42:ac:/i.test(content), false, `${file} 不应使用 Docker 默认虚拟网桥 MAC 前缀`);
    assert.equal(/SYS_ADMIN/.test(content), false, `${file} 不应启用 SYS_ADMIN（会导致 QQ /proc/<pid>/mountinfo 暴露 overlay /tmp/fake_cgroup）`);
    assert.equal(/apparmor=unconfined/.test(content), false, `${file} 不应保留 apparmor=unconfined`);
    assert.match(content, new RegExp(`"\\$\\{${dataVar}:-\\./data\\}/napcat/machine-id:/etc/machine-id:ro"`), `${file} 缺少持久化 /etc/machine-id 挂载`);
    assert.match(content, new RegExp(`"\\$\\{${dataVar}:-\\./data\\}/napcat/machine-id:/var/lib/dbus/machine-id:ro"`), `${file} 缺少持久化 dbus machine-id 挂载`);
    assert.match(content, new RegExp(`ACCOUNT:\\s*\\$\\{${accountVar}:-\\}`), `${file} 缺少可选快速登录 ACCOUNT 透传`);
    assert.match(content, new RegExp(`NAPCAT_ENABLE_VERBOSE_LOG:\\s*\\$\\{${verboseVar}:-0\\}`), `${file} 缺少 NapCat 详细日志开关透传`);
    assert.match(content, new RegExp(`NAPCAT_DISABLE_BYPASS:\\s*\\$\\{${disableBypassVar}:-0\\}`), `${file} 缺少 NAPCAT_DISABLE_BYPASS 透传`);
    assert.match(content, new RegExp(`NAPCAT_PROXY_ADDRESS:\\s*\\$\\{${proxyHostVar}:-\\}`), `${file} 缺少 NAPCAT_PROXY_ADDRESS 透传`);
    assert.match(content, new RegExp(`NAPCAT_PROXY_PORT:\\s*\\$\\{${proxyPortVar}:-\\}`), `${file} 缺少 NAPCAT_PROXY_PORT 透传`);
    assert.match(content, new RegExp(`NAPCAT_PROXY_CLOSE:\\s*\\$\\{${proxyCloseVar}:-\\}`), `${file} 缺少 NAPCAT_PROXY_CLOSE 透传`);
    assert.match(content, /net\.ipv4\.tcp_keepalive_time:\s*60/);
    assert.match(content, /net\.ipv4\.tcp_keepalive_intvl:\s*10/);
    assert.match(content, /net\.ipv4\.tcp_keepalive_probes:\s*6/);
  }
  const ubuntuCompose = readFileSync(join(root, 'compose.ubuntu.yaml'), 'utf8');
  assert.match(ubuntuCompose, /NAPCAT_O3_HOOK_MODE:\s*\$\{UBUNTU_NAPCAT_O3_HOOK_MODE:-0\}/);
  assert.match(ubuntuCompose, /NAPCAT_BYPASS_MODE:\s*\$\{UBUNTU_NAPCAT_BYPASS_MODE:-full\}/);
  assert.match(ubuntuCompose, /UBUNTU_NAPCAT_MODE:\s*\$\{UBUNTU_NAPCAT_MODE:-docker\}/);
  assert.match(ubuntuCompose, /NAPCAT_AUTO_RECOVERY:\s*\$\{UBUNTU_NAPCAT_AUTO_RECOVERY:-true\}/);
  assert.match(ubuntuCompose, /NAPCAT_QUICK_PASSWORD_MD5:\s*\$\{UBUNTU_NAPCAT_QUICK_PASSWORD_MD5:-\}/);
  assert.match(ubuntuCompose, /host\.docker\.internal:host-gateway/);
  assert.match(ubuntuCompose, /QUNYU_CLEAN_EXIT_ON_RESTART/);
  assert.match(ubuntuCompose, /QUNYU_MSF_CONNECTED_BEFORE_LISTENER/);
  const integratedCompose = readFileSync(join(root, 'compose.integrated.yaml'), 'utf8');
  assert.match(integratedCompose, /QUNYU_CLEAN_EXIT_ON_RESTART/);
  assert.match(integratedCompose, /QUNYU_MSF_CONNECTED_BEFORE_LISTENER/);
  const envExample = readFileSync(join(root, '.env.ubuntu.example'), 'utf8');
  assert.match(envExample, /^UBUNTU_NAPCAT_MODE=docker$/m);
  assert.match(envExample, /^UBUNTU_NAPCAT_MAC=70:85:c2:4a:18:02$/m);
  assert.match(envExample, /^UBUNTU_NAPCAT_ACCOUNT=$/m);
  assert.match(envExample, /^UBUNTU_NAPCAT_O3_HOOK_MODE=0$/m);
  assert.match(envExample, /^UBUNTU_NAPCAT_BYPASS_MODE=full$/m);
  assert.match(envExample, /^UBUNTU_NAPCAT_DISABLE_BYPASS=0$/m);
  assert.match(envExample, /^UBUNTU_NAPCAT_PROXY_HOST=$/m);
  assert.match(envExample, /^UBUNTU_NAPCAT_PROXY_PORT=$/m);
  assert.match(envExample, /^UBUNTU_NAPCAT_AUTO_RECOVERY=true$/m);
  assert.match(envExample, /^UBUNTU_NAPCAT_VERBOSE_LOG=0$/m);

  // 初始化生成独立 32 位十六进制 machine-id 且重复初始化保持稳定、权限可读
  const okDir = fixture(t), okData = join(okDir, 'data');
  const firstInit = await initializeUbuntu({ dataDir: okData, uid, gid });
  const machineIdPath = join(okData, 'napcat', 'machine-id');
  const machineId = readFileSync(machineIdPath, 'utf8');
  assert.match(machineId, /^[0-9a-f]{32}\n$/);
  assert.equal(statSync(machineIdPath).mode & 0o777, 0o644);
  const secondInit = await initializeUbuntu({ dataDir: okData, uid, gid });
  assert.equal(secondInit.machineId, firstInit.machineId);
  assert.equal(readFileSync(machineIdPath, 'utf8'), machineId);

  // 拒绝 napcat.json 与 napcat/machine-id 符号链接，以及 machine-id 为目录的误建状态
  const dir = fixture(t), dataDir = join(dir, 'data'), cfgDir = join(dataDir, 'napcat/config');
  mkdirSync(cfgDir, { recursive: true });
  writeFileSync(join(dir, 'outside.json'), '{}');
  symlinkSync(join(dir, 'outside.json'), join(cfgDir, 'napcat.json'));
  await assert.rejects(() => initializeUbuntu({ dataDir, uid, gid }), /符号链接：napcat\.json/);

  const dir2 = fixture(t), dataDir2 = join(dir2, 'data');
  mkdirSync(join(dataDir2, 'napcat'), { recursive: true });
  writeFileSync(join(dir2, 'outside-mid'), '0123456789abcdef0123456789abcdef\n');
  symlinkSync(join(dir2, 'outside-mid'), join(dataDir2, 'napcat', 'machine-id'));
  await assert.rejects(() => initializeUbuntu({ dataDir: dataDir2, uid, gid }), /符号链接：napcat\/machine-id/);

  const dir3 = fixture(t), dataDir3 = join(dir3, 'data');
  mkdirSync(join(dataDir3, 'napcat', 'machine-id'), { recursive: true });
  await assert.rejects(() => initializeUbuntu({ dataDir: dataDir3, uid, gid }), /machine-id 路径是目录/);
});

test('prepareNapcat 隔离损坏 JSON 并强制修复飘移参数与重复客户端；disk-guard 清理 qq.auto 与 voice 残留', async t => {
  const { prepareNapcat } = await import('../src/prepare-napcat.mjs');
  const dir = fixture(t), dataDir = join(dir, 'data'), cfgDir = join(dataDir, 'napcat/config');
  mkdirSync(cfgDir, { recursive: true });
  writeFileSync(join(cfgDir, 'napcat.json'), '{broken-napcat');
  writeFileSync(join(cfgDir, 'napcat_10001.json'), JSON.stringify({ fileLog: true, o3HookMode: 1, bypass: { hook: false } }));
  writeFileSync(join(cfgDir, 'onebot11.json'), JSON.stringify({
    network: { httpClients: [{ name: 'stale-name', url: 'http://qq-bot:3080/onebot/events' }, { name: 'keep-me', url: 'http://other/events' }] }
  }));

  await prepareNapcat(dataDir);
  const repaired = JSON.parse(readFileSync(join(cfgDir, 'napcat_10001.json'), 'utf8'));
  assert.equal(repaired.fileLog, false);
  assert.equal(repaired.o3HookMode, 0);
  assert.equal(repaired.bypass.hook, true);
  const ob = JSON.parse(readFileSync(join(cfgDir, 'onebot11.json'), 'utf8'));
  assert.equal(ob.network.httpClients.filter(c => c.url === 'http://qq-bot:3080/onebot/events').length, 1);
  assert.equal(ob.network.httpClients.some(c => c.name === 'keep-me'), true);

  // 验证 vps-disk-guard.sh 清理 qq.auto-*、过期 music/voice-* 以及超过 24h 的 prelogin-log_*.qqxlog
  const staleBackup = join(dataDir, 'napcat', 'qq.auto-20260101');
  const staleVoice = join(dataDir, 'media', 'music', 'voice-old');
  const freshVoice = join(dataDir, 'media', 'music', 'voice-fresh');
  const preloginDir = join(dataDir, 'napcat', 'qq', 'global', 'nt_data', 'Log', 'log');
  const stalePrelogin = join(preloginDir, 'prelogin-log_2026-11-18.qqxlog');
  const freshPrelogin = join(preloginDir, 'prelogin-log_2026-11-20.qqxlog');
  mkdirSync(staleBackup, { recursive: true });
  mkdirSync(staleVoice, { recursive: true });
  mkdirSync(freshVoice, { recursive: true });
  mkdirSync(preloginDir, { recursive: true });
  writeFileSync(stalePrelogin, 'old-prelogin-data');
  writeFileSync(freshPrelogin, 'fresh-prelogin-data');
  const nowSec = Date.now() / 1000;
  utimesSync(staleBackup, nowSec - 9 * 86400, nowSec - 9 * 86400);
  utimesSync(staleVoice, nowSec - 7200, nowSec - 7200);
  utimesSync(stalePrelogin, nowSec - 26 * 3600, nowSec - 26 * 3600);

  const bin = join(dir, 'bin'), dfState = join(dir, 'df.txt');
  mkdirSync(bin);
  writeFileSync(dfState, '95');
  writeFileSync(join(bin, 'df'), `#!${process.execPath}\nconsole.log('Filesystem 1024-blocks Used Available Capacity Mounted on\\n/dev/vda2 100 95 5 95% /');\n`, { mode: 0o755 });
  const cronOut = join(dir, 'guard.cron');
  const installRes = spawnSync('/bin/bash', [join(root, 'scripts/vps-disk-guard.sh'), '--install-cron', '--threshold', '88', '--container', 'custom-bot', '--data-dir', dataDir], {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, DISK_GUARD_CRON_FILE: cronOut }, encoding: 'utf8'
  });
  assert.equal(installRes.status, 0, installRes.stderr);
  assert.match(readFileSync(cronOut, 'utf8'), /--container custom-bot --data-dir/);

  const runRes = spawnSync('/bin/bash', [join(root, 'scripts/vps-disk-guard.sh'), '--force', '--data-dir', dataDir], {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, encoding: 'utf8'
  });
  assert.equal(runRes.status, 0, runRes.stderr);
  assert.equal(existsSync(staleBackup), false);
  assert.equal(existsSync(staleVoice), false);
  assert.equal(existsSync(freshVoice), true);
  assert.equal(existsSync(stalePrelogin), false, '超过 24h 的 prelogin-log 应被清理');
  assert.equal(existsSync(freshPrelogin), true, '24h 内的 prelogin-log 应保留');
});

test('Ubuntu host/remote NapCat 模式跳过 Docker napcat，宿主机安装脚本 dry-run 与参数安全校验通过', t => {
  for (const mode of ['host', 'remote']) {
    const f = shellFixture(t, { binding: `0.0.0.0:3080 ${mode}`, actualBinding: '0.0.0.0:3080' });
    const res = f.run();
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const calls = f.calls();
    assert.equal(calls.some(a => a.includes('pull') && a.includes('napcat')), false, `${mode} 模式不应拉取 Docker napcat`);
    assert.equal(calls.some(a => a.includes('up') && a.includes('napcat')), false, `${mode} 模式不应启动 Docker napcat`);
    assert.equal(calls.some(a => (a.includes('stop') || a.includes('rm')) && a.includes('napcat')), false, `${mode} 模式不应停止或删除已有 Docker napcat`);
    assert.ok(calls.some(a => a.includes('up') && a.includes('--no-deps') && a.includes('qq-bot')), `${mode} 模式应仅重建 qq-bot`);
  }

  const hostScript = join(root, 'scripts/install-host-napcat.sh');
  const dry = spawnSync('/bin/bash', [hostScript, '--dry-run', '--user', 'qunyu', '--gateway', '172.18.0.1'], { encoding: 'utf8' });
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /NAPCAT_BYPASS_MODE=full/);
  assert.match(dry.stdout, /NAPCAT_DISABLE_MULTI_PROCESS=1/);
  assert.match(dry.stdout, /NAPCAT_PURGE_O3_CACHE=0/);
  assert.match(dry.stdout, /QUNYU_QQ_DESKTOP_HOME="\/var\/lib\/qq-desktop"/);
  assert.match(dry.stdout, /WorkingDirectory=\/opt\/QQ/);
  assert.match(dry.stdout, /Restart=always/);
  assert.match(dry.stdout, /NAPCAT_LOAD_PATH=/);
  assert.match(dry.stdout, /NAPCAT_PROXY_ADDRESS=/);
  assert.match(dry.stdout, /User=qunyu/);
  assert.match(dry.stdout, /xvfb-run/);
  assert.match(dry.stdout, /QUNYU_MSF_CONNECTED_BEFORE_LISTENER/);
  assert.match(dry.stdout, /QUNYU_SINGLE_PROCESS_RESTART/);
  assert.match(dry.stdout, /--patch-only/);

  const multiDry = spawnSync('/bin/bash', [hostScript, '--dry-run', '--user', 'qunyu', '--multi-process', '--desktop-home', '/var/lib/custom-qq'], { encoding: 'utf8' });
  assert.equal(multiDry.status, 0, multiDry.stderr);
  assert.match(multiDry.stdout, /NAPCAT_DISABLE_MULTI_PROCESS=0/);
  assert.match(multiDry.stdout, /QUNYU_QQ_DESKTOP_HOME="\/var\/lib\/custom-qq"/);

  // 验证 run-napcat.sh --patch-only 能将 Lke + Ake + 单进程重启补丁正确且幂等地写入 napcat.mjs，且默认保留 nt_mmkv_o3
  const drySections = dry.stdout.split(/^=== DRY-RUN: .* ===$/m);
  const launcherBody = drySections[2]?.trimStart();
  assert.ok(launcherBody && launcherBody.startsWith('#!/usr/bin/env bash'));
  const dir = fixture(t);
  const dataDir = join(dir, 'data'), installDir = join(dir, 'opt'), binDir = join(dir, 'bin');
  mkdirSync(join(installDir, 'napcat'), { recursive: true });
  mkdirSync(binDir, { recursive: true });
  const mmkvDir = join(dataDir, 'napcat', 'qq', 'global', 'nt_data', 'mmkv');
  mkdirSync(mmkvDir, { recursive: true });
  writeFileSync(join(mmkvDir, 'nt_mmkv_o3'), 'keep-o3-state');
  writeFileSync(join(mmkvDir, 'nt_mmkv_o3.crc'), 'keep-o3-crc');
  const launcherPath = join(installDir, 'run-napcat.sh');
  const mjsPath = join(installDir, 'napcat/napcat.mjs');
  writeFileSync(launcherPath, launcherBody);
  chmodSync(launcherPath, 0o755);
  writeFileSync(mjsPath, [
    'async function Lke(t, e) {',
    '  return;',
    '}',
    'async function Ake(t, e, r, n, i) {',
    '  const o = { isLogined: !1, loginFlowInitialized: !1 };',
    '  let a, c = {};',
    '  return c.onLoginConnected = () => {}, t.addKernelLoginListener(Xu(c, e)), t.connect(), await a;',
    '}',
    'async function $ke() {',
    '  if (Ef.isMultiProcessDisabled) {',
    '    await ZQ();',
    '    return;',
    '  }',
    '}'
  ].join('\n'));
  if (process.platform === 'darwin') {
    const sedShim = join(binDir, 'sed');
    writeFileSync(sedShim, '#!/usr/bin/env bash\nif [[ "${1:-}" == "-i" ]]; then shift; exec /usr/bin/sed -i "" "$@"; fi\nexec /usr/bin/sed "$@"\n');
    chmodSync(sedShim, 0o755);
  }
  const patchEnv = {
    ...process.env,
    PATH: process.platform === 'darwin' ? `${binDir}:${process.env.PATH}` : process.env.PATH,
    QUNYU_DATA_DIR: dataDir,
    QUNYU_NAPCAT_INSTALL_DIR: installDir
  };
  const firstPatch = spawnSync('/bin/bash', [launcherPath, '--patch-only'], { env: patchEnv, encoding: 'utf8' });
  assert.equal(firstPatch.status, 0, firstPatch.stderr);
  const patchedText = readFileSync(mjsPath, 'utf8');
  assert.match(patchedText, /QUNYU_CLEAN_EXIT_ON_RESTART/);
  assert.match(patchedText, /QUNYU_MSF_CONNECTED_BEFORE_LISTENER/);
  assert.match(patchedText, /QUNYU_SINGLE_PROCESS_RESTART/);
  assert.equal(existsSync(join(mmkvDir, 'nt_mmkv_o3')), true, '常规重启默认应保留 nt_mmkv_o3 持久化状态');
  assert.equal(existsSync(join(mmkvDir, 'nt_mmkv_o3.crc')), true);
  const syntaxCheck = spawnSync(process.execPath, ['--check', mjsPath], { encoding: 'utf8' });
  assert.equal(syntaxCheck.status, 0, syntaxCheck.stderr);
  const secondPatch = spawnSync('/bin/bash', [launcherPath, '--patch-only'], { env: patchEnv, encoding: 'utf8' });
  assert.equal(secondPatch.status, 0, secondPatch.stderr);
  assert.equal(readFileSync(mjsPath, 'utf8'), patchedText);

  // 实际运行打补丁后的单进程 $ke()，确认 de.setRestartProcessCall 被正确注册并可触发退出重启
  const singleProcVerify = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { readFileSync } from 'node:fs';
    const src = readFileSync(${JSON.stringify(mjsPath)}, 'utf8');
    let registered = null, zqCalled = false, exitCode = null, scheduledMs = null;
    const fn = new Function('Ef', 'de', 'ZQ', 'setTimeout', 'process', src + '; return $ke();');
    await fn(
      { isMultiProcessDisabled: true },
      { setRestartProcessCall: cb => { registered = cb; } },
      async () => { zqCalled = true; },
      (cb, ms) => { scheduledMs = ms; cb(); },
      { exit: code => { exitCode = code; } }
    );
    if (!zqCalled || typeof registered !== 'function') process.exit(2);
    const res = await registered();
    if (!res?.result || scheduledMs !== 300 || exitCode !== 0) process.exit(3);
  `], { encoding: 'utf8' });
  assert.equal(singleProcVerify.status, 0, singleProcVerify.stderr);

  // 验证显式设置 NAPCAT_PURGE_O3_CACHE=1 时才会清理 nt_mmkv_o3
  const purgePatch = spawnSync('/bin/bash', [launcherPath, '--patch-only'], {
    env: { ...patchEnv, NAPCAT_PURGE_O3_CACHE: '1' }, encoding: 'utf8'
  });
  assert.equal(purgePatch.status, 0, purgePatch.stderr);
  assert.equal(existsSync(join(mmkvDir, 'nt_mmkv_o3')), false);
  assert.equal(existsSync(join(mmkvDir, 'nt_mmkv_o3.crc')), false);

  // 验证 run-napcat.sh 启动时将桌面资料目录与环境变量清理干净后再交给 QQ 进程
  const desktopHome = join(dir, 'qq-desktop');
  const envDump = join(dir, 'child-env.txt');
  writeFileSync(join(binDir, 'xvfb-run'), '#!/usr/bin/env bash\nwhile [[ "$1" == -* ]]; do\n  case "$1" in -s) shift 2 ;; *) shift ;; esac\ndone\nexec "$@"\n', { mode: 0o755 });
  writeFileSync(join(installDir, 'napcat/napcat.sh'), `#!/usr/bin/env bash\nenv > "${envDump}"\n`, { mode: 0o755 });
  const runLaunch = spawnSync('/bin/bash', [launcherPath], {
    env: {
      ...patchEnv,
      PATH: `${binDir}:${process.env.PATH}`,
      QUNYU_QQ_DESKTOP_HOME: desktopHome,
      NAPCAT_O3_HOOK_MODE: '0',
      NAPCAT_BYPASS_MODE: 'full',
      NAPCAT_DISABLE_MULTI_PROCESS: '1',
      NAPCAT_PURGE_O3_CACHE: '0',
      NAPCAT_PROXY_ADDRESS: '',
      NAPCAT_PROXY_PORT: '',
      ACCOUNT: ''
    },
    encoding: 'utf8'
  });
  assert.equal(runLaunch.status, 0, runLaunch.stderr);
  const childEnv = readFileSync(envDump, 'utf8');
  assert.match(childEnv, new RegExp(`^HOME=${desktopHome.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'));
  assert.match(childEnv, new RegExp(`^XDG_CONFIG_HOME=${join(desktopHome, '.config').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'));
  assert.match(childEnv, /^NAPCAT_DISABLE_MULTI_PROCESS=1$/m);
  for (const scrubbed of ['QUNYU_DATA_DIR=', 'QUNYU_NAPCAT_INSTALL_DIR=', 'QUNYU_QQ_DESKTOP_HOME=', 'NAPCAT_O3_HOOK_MODE=', 'NAPCAT_BYPASS_MODE=', 'NAPCAT_PURGE_O3_CACHE=', 'NAPCAT_PROXY_ADDRESS=', 'ACCOUNT=']) {
    assert.equal(childEnv.includes(scrubbed), false, `子进程环境不应残留 ${scrubbed}`);
  }
  assert.equal(existsSync(join(desktopHome, '.config', 'QQ')), true);

  // 验证非空代理配置在环境变量清理时得到保留
  const runProxy = spawnSync('/bin/bash', [launcherPath], {
    env: {
      ...patchEnv,
      PATH: `${binDir}:${process.env.PATH}`,
      QUNYU_QQ_DESKTOP_HOME: desktopHome,
      NAPCAT_DISABLE_MULTI_PROCESS: '1',
      NAPCAT_PROXY_ADDRESS: '127.0.0.1',
      NAPCAT_PROXY_PORT: '1080'
    },
    encoding: 'utf8'
  });
  assert.equal(runProxy.status, 0, runProxy.stderr);
  const proxyChildEnv = readFileSync(envDump, 'utf8');
  assert.match(proxyChildEnv, /^NAPCAT_PROXY_ADDRESS=127\.0\.0\.1$/m);
  assert.match(proxyChildEnv, /^NAPCAT_PROXY_PORT=1080$/m);

  const badRoot = spawnSync('/bin/bash', [hostScript, '--dry-run', '--user', 'root'], { encoding: 'utf8' });
  assert.notEqual(badRoot.status, 0);
  assert.match(badRoot.stderr, /root/);

  const badIp = spawnSync('/bin/bash', [hostScript, '--dry-run', '--user', 'qunyu', '--gateway', 'not-an-ip'], { encoding: 'utf8' });
  assert.notEqual(badIp.status, 0);
  assert.match(badIp.stderr, /网关 IP/);

  for (const badHome of ['/', '/home', '/var/lib', 'relative/qq', '/var/lib/../etc/qq']) {
    const res = spawnSync('/bin/bash', [hostScript, '--dry-run', '--user', 'qunyu', '--desktop-home', badHome], { encoding: 'utf8' });
    assert.notEqual(res.status, 0, `应拒绝不安全的 --desktop-home: ${badHome}`);
  }
  for (const badHost of ['bad host!', '-leading-dash', 'a;id']) {
    const res = spawnSync('/bin/bash', [hostScript, '--dry-run', '--user', 'qunyu', '--set-hostname', badHost], { encoding: 'utf8' });
    assert.notEqual(res.status, 0, `应拒绝无效的 --set-hostname: ${badHost}`);
  }
});

test('IP HTTPS 代理按 Docker DNS 重新解析机器人容器地址', () => {
  const config = readFileSync(join(root, 'scripts/ip-https-nginx.conf'), 'utf8');
  assert.match(config, /resolver 127\.0\.0\.11 valid=10s/);
  assert.match(config, /proxy_pass http:\/\/\$qqbot_upstream;/);
  assert.equal(config.includes('proxy_pass http://qq-bot:3080;'), false);
});

test('prepareNapcat 宿主机常驻模式保留在跑的 nt_mmkv_o3，仅在跨模式切换或显式指定时清理', async t => {
  const { prepareNapcat } = await import('../src/prepare-napcat.mjs');
  const dir = fixture(t), dataDir = join(dir, 'data');
  const mmkvDir = join(dataDir, 'napcat', 'qq', 'global', 'nt_data', 'mmkv');
  mkdirSync(mmkvDir, { recursive: true });
  writeFileSync(join(mmkvDir, 'nt_mmkv_o3'), 'docker-o3');
  writeFileSync(join(mmkvDir, 'nt_mmkv_o3.crc'), 'docker-crc');

  // 首次切换到 host 模式时清理旧缓存
  await prepareNapcat(dataDir, '', { napcatMode: 'host' });
  assert.equal(existsSync(join(mmkvDir, 'nt_mmkv_o3')), false);
  assert.equal(existsSync(join(mmkvDir, 'nt_mmkv_o3.crc')), false);

  // 稳态 host -> host 重新部署 qq-bot 时，不删除宿主机常驻 NapCat 的 nt_mmkv_o3
  writeFileSync(join(mmkvDir, 'nt_mmkv_o3'), 'live-host-o3');
  writeFileSync(join(mmkvDir, 'nt_mmkv_o3.crc'), 'live-host-crc');
  await prepareNapcat(dataDir, '', { napcatMode: 'host' });
  assert.equal(readFileSync(join(mmkvDir, 'nt_mmkv_o3'), 'utf8'), 'live-host-o3');
  assert.equal(readFileSync(join(mmkvDir, 'nt_mmkv_o3.crc'), 'utf8'), 'live-host-crc');

  // 显式传入 purgeO3Cache=true 时按需清理
  await prepareNapcat(dataDir, '', { napcatMode: 'host', purgeO3Cache: true });
  assert.equal(existsSync(join(mmkvDir, 'nt_mmkv_o3')), false);
  assert.equal(existsSync(join(mmkvDir, 'nt_mmkv_o3.crc')), false);
});
