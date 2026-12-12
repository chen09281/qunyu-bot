import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createApplication } from '../src/server.mjs';

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const listen = server => new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)); });
const close = server => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });

test('方案 A Shell 脚本语法正确，--dry-run 验证 host 与 docker 模式安全策略并拒绝 remote 模式', async t => {
  const syntax = spawnSync('bash', ['-n', 'scripts/qq-gui-auth.sh', 'tools/qq-gui-auth/entrypoint.sh', 'ubuntu.sh'], { cwd: projectRoot, encoding: 'utf8' });
  assert.equal(syntax.status, 0, syntax.stderr);

  const dir = await mkdtemp(join(tmpdir(), 'qqbot-gui-auth-sh-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const envHost = join(dir, '.env.host');
  await writeFile(envHost, 'UBUNTU_NAPCAT_MODE=host\nUBUNTU_DATA_DIR=/opt/bot-data\n');
  const hostDry = spawnSync('bash', ['scripts/qq-gui-auth.sh', '--dry-run', '--env-file', envHost, '--account', '123456789'], { cwd: projectRoot, encoding: 'utf8' });
  assert.equal(hostDry.status, 0, hostDry.stderr);
  assert.match(hostDry.stdout, /模式：host/);
  assert.match(hostDry.stdout, /127\.0\.0\.1:5900/);
  assert.match(hostDry.stdout, /\.\/app_launcher\/index\.js/);
  assert.match(hostDry.stdout, /\.\/loadNapCat\.js/);
  assert.match(hostDry.stdout, /ACCOUNT=123456789/);

  const envDocker = join(dir, '.env.docker');
  await writeFile(envDocker, 'UBUNTU_NAPCAT_MODE=docker\n');
  const dockerDry = spawnSync('bash', ['scripts/qq-gui-auth.sh', '--dry-run', '--env-file', envDocker, '--skip-restart'], { cwd: projectRoot, encoding: 'utf8' });
  assert.equal(dockerDry.status, 0, dockerDry.stderr);
  assert.match(dockerDry.stdout, /模式：docker/);
  assert.match(dockerDry.stdout, /compose\.qq-gui-auth\.yaml/);
  assert.match(dockerDry.stdout, /127\.0\.0\.1:5900:5900/);
  assert.match(dockerDry.stdout, /跳过自动重启 napcat/);

  const envRemote = join(dir, '.env.remote');
  await writeFile(envRemote, 'UBUNTU_NAPCAT_MODE=remote\n');
  const remoteRes = spawnSync('bash', ['scripts/qq-gui-auth.sh', '--dry-run', '--env-file', envRemote], { cwd: projectRoot, encoding: 'utf8' });
  assert.notEqual(remoteRes.status, 0);
  assert.match(remoteRes.stderr, /remote/);

  const badPort = spawnSync('bash', ['scripts/qq-gui-auth.sh', '--dry-run', '--mode', 'docker', '--vnc-port', '80'], { cwd: projectRoot, encoding: 'utf8' });
  assert.notEqual(badPort.status, 0);
  assert.match(badPort.stderr, /端口无效/);

  const badAccount = spawnSync('bash', ['scripts/qq-gui-auth.sh', '--dry-run', '--mode', 'docker', '--account', 'abc'], { cwd: projectRoot, encoding: 'utf8' });
  assert.notEqual(badAccount.status, 0);
  assert.match(badAccount.stderr, /无效的 QQ 号/);
});

async function quickLoginFixture(t, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'qqbot-quick-login-'));
  const state = {
    online: false,
    phase: 'qrcode',
    onebotOnline: false,
    quickList: ['123456789', 'bad-uin'],
    quickListNew: [{ uin: '123456789', nickName: '授信测试号' }, { uin: 'invalid-uin' }],
    quickResult: 'ok',
    legacyQuickOnly: Boolean(options.legacyQuickOnly),
    loginError: '',
    smsBusy: false,
    quickRoutesHit: []
  };
  const credential = 'quick-login-cred';
  const helperToken = 'quick-helper-token-32-characters-min';
  const mock = createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks).toString() || '{}');
    res.setHeader('Content-Type', 'application/json');
    const send = (value, status = 200) => { res.writeHead(status); res.end(JSON.stringify(value)); };
    if (req.url === '/v1/status') return send({ phase: state.smsBusy ? 'awaiting_sms_code' : 'idle', detail: '', online: false, updatedAt: 1 });
    if (req.url === '/get_status') return send({ status: 'ok', retcode: 0, data: { online: state.onebotOnline, good: true } });
    if (req.url === '/get_login_info') return send({ status: 'ok', retcode: 0, data: { user_id: 123456789, nickname: '授信测试号' } });
    if (req.url === '/api/auth/login') {
      if (input.hash !== createHash('sha256').update('test-webui-token.napcat').digest('hex')) return send({ code: -1, message: 'token is invalid' });
      return send({ code: 0, data: { Credential: credential } });
    }
    if (req.headers.authorization !== `Bearer ${credential}`) return send({ code: -1, message: 'Unauthorized' });
    if (req.url === '/api/QQLogin/CheckLoginStatus') return send({ code: 0, data: { isLogin: state.online, isOffline: !state.online, loginPhase: state.online ? 'online' : state.phase, qrcodeurl: 'https://txz.qq.com/p?k=q', loginError: state.loginError } });
    if (req.url === '/api/QQLogin/GetQQLoginQrcode') return send({ code: 0, data: { qrcode: 'https://txz.qq.com/p?k=q' } });
    if (req.url === '/api/QQLogin/GetQuickLoginListNew') {
      if (state.legacyQuickOnly) return send({ code: -1, message: 'Not Found' }, 404);
      return send({ code: 0, data: state.quickListNew });
    }
    if (req.url === '/api/QQLogin/GetQuickLoginList') return send({ code: 0, data: state.quickList });
    if (req.url === '/api/QQLogin/SetQuickLogin' || req.url === '/api/QQLogin/QuickLogin') {
      if (req.url === '/api/QQLogin/SetQuickLogin' && state.legacyQuickOnly) return send({ code: -1, message: 'Not Found' }, 404);
      state.quickRoutesHit.push(req.url);
      if (state.quickResult === 'reject') return send({ code: -1, message: 'quick login disabled' });
      if (state.quickResult === 'security') { state.loginError = '账号需要安全验证，请扫码'; return send({ code: 0, data: null }); }
      if (state.quickResult === 'fake') { state.online = true; state.phase = 'online'; state.onebotOnline = false; return send({ code: 0, data: null }); }
      state.online = true; state.phase = 'online'; state.onebotOnline = true;
      return send({ code: 0, data: null });
    }
    return send({ code: -1, message: 'not found' }, 404);
  });
  const upstream = await listen(mock);
  const app = await createApplication({
    dataDir: dir,
    initialPassword: 'test1234',
    napcatOptions: { autoRecoveryWaitMs: 60, autoRecoveryPollMs: 15 },
    ...(options.withSms ? { qqSmsLoginOptions: { url: upstream, token: helperToken, onebotUrl: upstream } } : {})
  });
  app.store.save({ onebotUrl: upstream, napcatUrl: upstream, napcatToken: 'test-webui-token' });
  const url = await listen(app.server);
  t.after(async () => { app.bot.close(); await close(app.server); await close(mock); await rm(dir, { recursive: true, force: true }); });
  const headers = { 'Content-Type': 'application/json', 'X-Admin-Request': '1' };
  const login = await fetch(`${url}/api/login`, { method: 'POST', headers, body: JSON.stringify({ username: 'admin', password: 'test1234' }) });
  headers.Cookie = login.headers.get('set-cookie').split(';')[0];
  const api = async (route, data) => {
    const response = await fetch(url + '/api/' + route, { headers, method: data === undefined ? 'GET' : 'POST', body: data === undefined ? undefined : JSON.stringify(data) });
    return { status: response.status, data: JSON.parse(await response.text() || '{}') };
  };
  return { app, state, api, url };
}

test('NapCat 快速登录接口完成鉴权、列表过滤、真实 OneBot 在线核验与风控/假在线拦截', async t => {
  const { state, api, url } = await quickLoginFixture(t, { withSms: true });
  assert.equal((await fetch(`${url}/api/napcat/quick-login`)).status, 401);

  const list = await api('napcat/quick-login');
  assert.equal(list.status, 200);
  assert.deepEqual(list.data.accounts, [{ uin: '123456789', nickname: '授信测试号' }]);

  const badUin = await api('napcat/quick-login', { uin: 'bad' });
  assert.equal(badUin.status, 400);

  state.smsBusy = true;
  const smsConflict = await api('napcat/quick-login', { uin: '123456789' });
  assert.equal(smsConflict.status, 409);
  state.smsBusy = false;

  state.quickResult = 'security';
  const secFail = await api('napcat/quick-login', { uin: '123456789' });
  assert.equal(secFail.status, 502);
  assert.match(secFail.data.error, /安全验证/);

  state.loginError = '';
  state.quickResult = 'fake';
  const fakeFail = await api('napcat/quick-login', { uin: '123456789' });
  assert.equal(fakeFail.status, 502);
  assert.match(fakeFail.data.error, /OneBot/);

  state.online = false; state.phase = 'qrcode'; state.onebotOnline = false;
  state.quickResult = 'ok';
  const ok = await api('napcat/quick-login', { uin: '123456789' });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.qq.state, 'online');
  assert.equal(ok.data.account.userId, '123456789');
  assert.equal(state.quickRoutesHit.includes('/api/QQLogin/SetQuickLogin'), true);
});

test('旧版 NapCat 仅提供 QuickLogin 与纯字符串列表时自动回退兼容', async t => {
  const { state, api } = await quickLoginFixture(t, { legacyQuickOnly: true });
  const list = await api('napcat/quick-login');
  assert.equal(list.status, 200);
  assert.deepEqual(list.data.accounts, [{ uin: '123456789', nickname: '' }]);
  const ok = await api('napcat/quick-login', { uin: '123456789' });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.qq.state, 'online');
  assert.equal(state.quickRoutesHit.includes('/api/QQLogin/QuickLogin'), true);
});
