import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readdir, rm, readFile, writeFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createApplication } from '../src/server.mjs';
import { prepareNapcat } from '../src/prepare-napcat.mjs';
import { openStore, verifyPassword } from '../src/config.mjs';
import { Napcat } from '../src/napcat.mjs';

const listen = server => new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)); });
const close = server => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
async function fixture(t, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'qqbot-napcat-'));
  const state = { online: false, phase: 'qrcode', failWeb: false, authError: false, twoFactor: false, forceUnauthorized: false, failOnebot: false,
    qrcode: 'https://txz.qq.com/p?k=test-only-login-code', credential: 'server-only-napcat-credential', authCalls: 0, statusCalls: 0, getQrCalls: 0, refreshCalls: 0, offlineFlag: true };
  const mock = createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks).toString() || '{}');
    res.setHeader('Content-Type', 'application/json');
    const send = value => { res.end(JSON.stringify(value)); };
    if (req.url === '/get_status' || req.url === '/get_login_info') {
      if (state.onebotHttpStatus) { res.writeHead(state.onebotHttpStatus); return send({}); }
      if (state.failOnebot) { res.writeHead(503); return send({}); }
      return send({ status: 'ok', retcode: 0, data: req.url === '/get_status' ? { online: state.online, good: true } : { user_id: 123456789, nickname: '测试 QQ' } });
    }
    if (state.failWeb) {
      if (state.pendingRestartDowntime > 0 && --state.pendingRestartDowntime === 0) state.failWeb = false;
      res.writeHead(503); return send({});
    }
    if (req.url === '/api/auth/login') {
      state.authCalls++;
      if (state.authError || input.hash !== createHash('sha256').update('test-webui-token.napcat').digest('hex')) return send({ code: -1, message: 'token is invalid SECRET_RAW_ERROR' });
      if (state.twoFactor && input.totpCode !== '123456') return send({ code: 0, data: { require2FA: true } });
      return send({ code: 0, data: { Credential: state.credential } });
    }
    if (req.headers.authorization !== `Bearer ${state.credential}` || state.forceUnauthorized) {
      state.forceUnauthorized = false; return send({ code: -1, message: 'Unauthorized' });
    }
    if (req.url === '/api/QQLogin/CheckLoginStatus') {
      state.statusCalls++;
      return send({ code: 0, data: state.loginStatusOverride || { isLogin: state.online, isOffline: state.phase === 'offline' && state.offlineFlag, loginPhase: state.phase, qrcodeurl: state.qrcode } });
    }
    if (req.url === '/api/QQLogin/GetQQLoginInfo') return send({ code: 0, data: { uin: '123456789', nick: 'WebUI QQ' } });
    if (req.url === '/api/QQLogin/GetQQLoginQrcode') {
      state.getQrCalls++;
      if (state.getQrError) return send({ code: -1, message: 'QRCode Get Error: 尚未生成登录二维码' });
      return send({ code: 0, data: { qrcode: state.emptyInitialQr ? '' : state.qrcode } });
    }
    if (req.url === '/api/QQLogin/RefreshQRcode') {
      state.refreshCalls++;
      if (state.refreshDelay) await new Promise(resolve => setTimeout(resolve, state.refreshDelay));
      if (state.onlineAfterRefresh) state.online = true;
      if (state.offlineAfterRefresh) state.phase = 'offline';
      if (state.refreshError) return send({ code: -1, message: 'QRCode Refresh Error: 二维码刷新超时：QQ 登录服务未返回新的二维码' });
      if (state.emptyInitialQr) state.emptyInitialQr = false;
      if (state.refreshOnlyTriggers) return send({ code: 0, data: {} });
      return send({ code: 0, data: { qrcode: '', qrcodeurl: state.qrcode } });
    }
    if (req.url === '/api/QQLogin/SetQuickLoginQQ') {
      state.quickLoginCalls = (state.quickLoginCalls || 0) + 1;
      state.quickLoginUin = input.uin;
      return send({ code: 0, data: null });
    }
    if (req.url === '/api/QQLogin/GetQuickLoginList') {
      state.quickLoginListCalls = (state.quickLoginListCalls || 0) + 1;
      return send({ code: 0, data: state.quickLoginList ?? [{ uin: '123456789', nickName: '测试 QQ' }] });
    }
    if (req.url === '/api/QQLogin/QuickLogin') {
      state.quickLoginAttemptCalls = (state.quickLoginAttemptCalls || 0) + 1;
      state.quickLoginAttemptUin = input.uin;
      if (state.quickLoginError) return send({ code: -1, message: state.quickLoginError });
      if (state.quickLoginSucceeds) {
        state.online = true;
        state.phase = 'online';
      }
      if (state.quickLoginFakeSuccess) {
        state.online = true;
        state.phase = 'online';
        state.failOnebot = true;
      }
      return send({ code: 0, data: null });
    }
    if (req.url === '/api/QQLogin/RestartNapCat') {
      state.restartCalls = (state.restartCalls || 0) + 1;
      // 模拟重启后登录服务恢复：可先经历若干次连接失败再重新生成二维码。
      if (state.restartDowntimePolls > 0) {
        state.failWeb = true;
        state.pendingRestartDowntime = state.restartDowntimePolls;
      }
      if (state.logoutClearsOnline) state.online = false;
      if (state.keepCoreStuckAfterRestart) {
        state.loginStatusOverride = { isLogin: false, isOffline: false, loginPhase: 'offline', coreReady: false, qrcodeurl: '', loginError: '' };
      } else {
        state.loginStatusOverride = null;
        state.getQrError = false; state.refreshError = false; state.phase = 'waiting_qrcode';
      }
      return send({ code: 0, data: { message: '进程重启请求已发送' } });
    }
    res.writeHead(404); send({});
  });
  const upstream = await listen(mock);
  const app = await createApplication({ dataDir: dir, initialPassword: 'test1234', ...options });
  app.store.save({ napcatUrl: upstream, napcatToken: 'test-webui-token', onebotUrl: upstream });
  const url = await listen(app.server);
  t.after(async () => { app.bot.close(); await close(app.server); await close(mock); await rm(dir, { recursive: true, force: true }); });
  const headers = { 'Content-Type': 'application/json', 'X-Admin-Request': '1' };
  const login = await fetch(`${url}/api/login`, { method: 'POST', headers, body: JSON.stringify({ username: 'admin', password: 'test1234' }) });
  headers.Cookie = login.headers.get('set-cookie').split(';')[0];
  const api = async (route, data) => {
    const response = await fetch(url + '/api/' + route, { headers, method: data === undefined ? 'GET' : 'POST', body: data === undefined ? undefined : JSON.stringify(data) });
    return { status: response.status, data: await response.json() };
  };
  return { app, state, api, url };
}

test('NapCat 登录状态、凭据复用、缓存、掉线和二维码完整链路', async t => {
  const { app, state, api, url } = await fixture(t);
  assert.equal((await fetch(url + '/api/napcat/status')).status, 401);
  assert.equal((await fetch(url + '/api/napcat/qrcode', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Admin-Request': '1' }, body: '{}' })).status, 401);
  const first = await api('napcat/status');
  assert.equal(first.data.qq.state, 'waiting_scan'); assert.equal(first.data.webui.authenticated, true);
  assert.equal(first.data.webui.errorKind, ''); assert.equal(first.data.onebot.errorKind, '');
  assert.equal(first.data.account.userId, '123456789'); assert.equal(state.authCalls, 1);
  await api('napcat/status'); assert.equal(state.statusCalls, 1);
  const serialized = JSON.stringify(first.data);
  assert.equal(serialized.includes(state.credential), false); assert.equal(serialized.includes('test-webui-token'), false); assert.equal(serialized.includes('test-only-login-code'), false);
  const qr = await api('napcat/qrcode', {}); assert.equal(qr.status, 200); assert.equal(qr.data.url, state.qrcode);
  await api('napcat/qrcode', { refresh: true }); assert.equal(state.refreshCalls, 1);
  state.phase = 'qrcode_scanned'; assert.equal((await api('napcat/refresh', {})).data.qq.state, 'scanned');
  state.phase = 'initializing'; assert.equal((await api('napcat/refresh', {})).data.qq.state, 'initializing');
  state.phase = 'generating_qrcode'; assert.equal((await api('napcat/refresh', {})).data.qq.label, '正在生成二维码');
  state.phase = 'waiting_qrcode';
  const waiting = (await api('napcat/refresh', {})).data.qq; assert.equal(waiting.state, 'waiting_scan'); assert.equal(waiting.label, '等待扫码');
  state.phase = 'unexpected-secret-phase';
  const unknown = (await api('napcat/refresh', {})).data;
  assert.equal(unknown.qq.state, 'unknown'); assert.equal(unknown.phase, 'unknown');
  assert.doesNotMatch(JSON.stringify(unknown), /unexpected-secret-phase/);
  state.phase = 'toString';
  assert.equal((await api('napcat/refresh', {})).data.qq.state, 'unknown');
  state.online = true; state.phase = 'online';
  const online = await api('napcat/refresh', {}); assert.equal(online.data.qq.state, 'online'); assert.equal(online.data.account.nickname, '测试 QQ');
  assert.equal(online.data.account.fromOnebot, true);
  assert.equal((await api('napcat/qrcode', { refresh: true })).status, 502);
  state.online = false; state.phase = 'offline';
  const offline = (await api('napcat/refresh', {})).data.qq;
  assert.equal(offline.state, 'offline'); // Cached account details do not imply online.
  assert.equal(offline.confirmedOffline, true);
  assert.equal(offline.label, 'QQ 登录已失效'); assert.match(offline.detail, /获取新二维码/);
  state.offlineFlag = false;
  const phaseOnly = (await api('napcat/refresh', {})).data.qq;
  assert.equal(phaseOnly.state, 'offline'); assert.equal(phaseOnly.label, 'QQ 登录已失效'); assert.match(phaseOnly.detail, /重新扫码/);
  app.napcat.context().expiresAt = 0; await api('napcat/refresh', {}); assert.equal(state.authCalls, 2);
  state.forceUnauthorized = true; await api('napcat/refresh', {}); assert.equal(state.authCalls, 3);
  const config = (await api('config')).data;
  assert.equal(config.napcatToken, undefined); assert.equal(config.napcatTokenConfigured, true);
  state.qrcode = 'javascript:alert(1)'; assert.equal((await api('napcat/qrcode', { refresh: true })).status, 502);
});

test('管理鉴权失败时退避，接口不可达时不误报在线，OneBot 可独立报告 QQ 在线', async t => {
  const { app, state, api } = await fixture(t);
  state.authError = true;
  const results = await Promise.all([api('napcat/refresh', {}), api('napcat/refresh', {}), api('napcat/refresh', {})]);
  assert.equal(state.authCalls, 1);
  assert.equal(results[0].data.webui.authenticated, false);
  assert.equal(results[0].data.webui.errorKind, 'auth');
  assert.equal(JSON.stringify(results).includes('SECRET_RAW_ERROR'), false);
  await api('napcat/refresh', {}); assert.equal(state.authCalls, 1);
  state.online = true;
  assert.equal((await api('napcat/refresh', {})).data.qq.state, 'online');
  state.failOnebot = true;
  assert.equal((await api('napcat/refresh', {})).data.qq.state, 'unknown');
  state.authError = false; state.failWeb = true;
  app.napcat.current = null;
  const failed = await api('napcat/refresh', {});
  assert.equal(failed.data.webui.reachable, false); assert.equal(failed.data.qq.state, 'unknown');
  assert.equal(failed.data.webui.errorKind, 'connection');
  // 临时连接失败不触发 60 秒退避，NapCat 恢复后下一次探测立即重连成功。
  state.failWeb = false; state.online = false;
  const recoveredConn = await api('napcat/refresh', {});
  assert.equal(recoveredConn.data.webui.authenticated, true);
  assert.equal(recoveredConn.data.qq.state, 'waiting_scan');
});

test('OneBot 错误分类不回显上游错误或凭据', async t => {
  const { state, api } = await fixture(t);
  state.onebotHttpStatus = 401;
  const denied = (await api('napcat/refresh', {})).data;
  assert.match(denied.onebot.error, /鉴权失败/);
  assert.equal(denied.onebot.errorKind, 'auth');
  assert.equal(denied.onebot.reachable, false);
  state.onebotHttpStatus = 503;
  const unavailable = (await api('napcat/refresh', {})).data;
  assert.match(unavailable.onebot.error, /未连接/);
  assert.equal(unavailable.onebot.errorKind, 'connection');
  assert.doesNotMatch(JSON.stringify(unavailable), /server-only-napcat-credential|test-webui-token/);
});

test('WebUI 异常响应只返回固定错误类别和安全提示', async t => {
  const { app, api } = await fixture(t);
  const request = app.bot.request.bind(app.bot);
  app.bot.request = (url, ...args) => url.endsWith('/api/QQLogin/CheckLoginStatus')
    ? Promise.reject(new Error('上游未返回有效 JSON SECRET_RAW_ERROR')) : request(url, ...args);
  const status = (await api('napcat/refresh', {})).data;
  assert.equal(status.webui.errorKind, 'response');
  assert.match(status.webui.error, /无法识别的数据/);
  assert.doesNotMatch(JSON.stringify(status), /SECRET_RAW_ERROR/);
  app.bot.request = (url, ...args) => url.endsWith('/api/QQLogin/CheckLoginStatus')
    ? Promise.resolve({ code: 0, data: null }) : request(url, ...args);
  assert.equal((await api('napcat/refresh', {})).data.qq.state, 'unknown');
});

test('二维码获取与刷新回退、慢刷新及真实失败处理', async t => {
  const { app, state, api } = await fixture(t);
  state.getQrError = true;
  const fallbackFromError = await api('napcat/qrcode', { refresh: false });
  assert.equal(fallbackFromError.status, 200); assert.equal(fallbackFromError.data.url, state.qrcode);
  assert.equal(state.refreshCalls, 1);

  state.getQrError = false; state.emptyInitialQr = true; state.refreshOnlyTriggers = true;
  app.napcat.context().qr = null;
  const fallbackFromEmpty = await api('napcat/qrcode', { refresh: false });
  assert.equal(fallbackFromEmpty.status, 200); assert.equal(fallbackFromEmpty.data.url, state.qrcode);
  assert.equal(state.refreshCalls, 2);
  state.refreshOnlyTriggers = false;

  state.refreshDelay = 6500;
  const slow = await api('napcat/qrcode', { refresh: true });
  assert.equal(slow.status, 200); assert.equal(slow.data.url, state.qrcode);
  state.refreshDelay = 0; state.refreshError = true;
  const getCallsBeforeFallback = state.getQrCalls;
  const recovered = await api('napcat/qrcode', { refresh: true });
  assert.equal(recovered.status, 200); assert.equal(recovered.data.url, state.qrcode);
  assert.equal(state.getQrCalls, getCallsBeforeFallback + 1);
  state.getQrError = true;
  const stuck = await api('napcat/qrcode', { refresh: true });
  assert.equal(stuck.status, 502);
  assert.equal(state.getQrCalls, getCallsBeforeFallback + 2);
  assert.doesNotMatch(stuck.data.error, /无法连接/);
  assert.match(stuck.data.error, /等待二维码生成超时/);
  assert.doesNotMatch(stuck.data.error, /自动重置|清理缓存/);
});

test('二维码超时保留登录缓存且重复请求不触发重启', async t => {
  const { app, state, api } = await fixture(t);
  const qqDir = app.napcat.qqDataDir;
  await mkdir(join(qqDir, 'nt_qq'), { recursive: true });
  await writeFile(join(qqDir, 'nt_qq', 'stale.db'), 'stale-session');
  state.getQrError = true; state.refreshError = true;
  const first = await api('napcat/qrcode', { refresh: true });
  assert.equal(first.status, 502); assert.match(first.data.error, /等待二维码生成超时/);
  const backups = (await readdir(join(qqDir, '..'))).filter(name => name.startsWith('qq.auto-'));
  assert.equal(backups.length, 0);
  assert.equal(await readFile(join(qqDir, 'nt_qq', 'stale.db'), 'utf8'), 'stale-session');
  const again = await api('napcat/qrcode', { refresh: true });
  assert.equal(again.status, 502);
  assert.equal(state.restartCalls || 0, 0);
});

test('二维码超时优先报告超时，即使状态已离线', async t => {
  const { state, api } = await fixture(t);
  state.getQrError = true; state.refreshError = true; state.offlineAfterRefresh = true;
  const failed = await api('napcat/qrcode', { refresh: true });
  assert.equal(failed.status, 502);
  assert.match(failed.data.error, /等待二维码生成超时/);
  assert.doesNotMatch(failed.data.error, /登录会话已失效/);
  assert.ok(state.statusCalls >= 2);
  assert.equal(state.restartCalls || 0, 0);
});

test('现场未初始化状态不误标 QQ 登录失效，空码可重试', async t => {
  const { state, api } = await fixture(t);
  state.phase = 'offline';
  state.loginStatusOverride = { isLogin: false, isOffline: false, loginPhase: 'offline', coreReady: false, qrcodeurl: '', loginError: '' };
  state.getQrError = true; state.refreshError = true;
  const status = (await api('napcat/refresh', {})).data;
  assert.equal(status.qq.state, 'initializing');
  const failed = await api('napcat/qrcode', { refresh: true });
  assert.equal(failed.status, 502);
  assert.doesNotMatch(failed.data.error, /登录会话已失效/);
  state.getQrError = false; state.refreshError = false;
  const retried = await api('napcat/qrcode', { refresh: true });
  assert.equal(retried.status, 200);
  assert.equal(retried.data.url, state.qrcode);
  assert.equal(state.restartCalls || 0, 0);
});

test('明确离线状态仍可获取二维码', async t => {
  const { state, api } = await fixture(t);
  state.phase = 'offline';
  const status = (await api('napcat/refresh', {})).data;
  assert.equal(status.qq.state, 'offline');
  const qr = await api('napcat/qrcode', { refresh: true });
  assert.equal(qr.status, 200);
  assert.equal(qr.data.url, state.qrcode);
  assert.equal(state.restartCalls || 0, 0);
});

test('二维码超时后重新检查在线状态，不清理仍在线的会话', async t => {
  const { app, state, api } = await fixture(t);
  const qqDir = app.napcat.qqDataDir;
  await mkdir(join(qqDir, 'nt_qq'), { recursive: true });
  await writeFile(join(qqDir, 'nt_qq', 'session.db'), 'active-session');
  state.getQrError = true; state.refreshError = true;
  state.onlineAfterRefresh = true;
  const qr = await api('napcat/qrcode', { refresh: true });
  assert.equal(qr.status, 502); assert.match(qr.data.error, /已登录/);
  assert.equal((await api('napcat/status')).data.qq.state, 'online');
  assert.equal(state.restartCalls || 0, 0);
  assert.equal(await readFile(join(qqDir, 'nt_qq', 'session.db'), 'utf8'), 'active-session');
});

test('二维码 HTTP 超时不清理缓存或重启', async t => {
  const { app, state, api } = await fixture(t);
  const qqDir = app.napcat.qqDataDir;
  await mkdir(join(qqDir, 'nt_qq'), { recursive: true });
  await writeFile(join(qqDir, 'nt_qq', 'stale.db'), 'stale-session');

  const originalRequest = app.bot.request.bind(app.bot);
  let timeoutOnce = true;
  app.bot.request = async (url, body, auth, timeout, method, options) => {
    if (timeoutOnce && url.endsWith('/api/QQLogin/RefreshQRcode')) {
      timeoutOnce = false;
      throw new Error('上游请求超时');
    }
    return originalRequest(url, body, auth, timeout, method, options);
  };
  state.getQrError = true;
  const failed = await api('napcat/qrcode', { refresh: true });
  assert.equal(failed.status, 502);
  assert.match(failed.data.error, /等待二维码生成超时/);
  assert.equal(state.restartCalls || 0, 0);
  assert.equal(await readFile(join(qqDir, 'nt_qq', 'stale.db'), 'utf8'), 'stale-session');
});

test('NapCat 二次验证不自动绕过，验证码只用于当前管理会话', async t => {  const { state, api, app } = await fixture(t);
  state.twoFactor = true;
  assert.equal((await api('napcat/refresh', {})).data.webui.requires2FA, true);
  await api('napcat/refresh', {}); assert.equal(state.authCalls, 1);
  assert.equal((await api('napcat/connect', { totpCode: '12345' })).status, 400);
  const connected = await api('napcat/connect', { totpCode: '123456' });
  assert.equal(connected.status, 200); assert.equal(connected.data.webui.authenticated, true);
  assert.equal(JSON.stringify(app.store.config).includes('123456"'), false);
});

test('一体化部署复用原密码与密钥、配对双向 HTTP，重复准备保持幂等', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'qqbot-deploy-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const initial = await openStore(dir, 'test1234');
  initial.save({ deepseekKey: 'existing-key', allowedGroups: ['123456789'] });
  const originalAdmin = await readFile(join(dir, 'admin.json'), 'utf8'), webhook = initial.config.webhookToken;
  const prepared = await prepareNapcat(dir);
  assert.match(prepared.machineId, /^[0-9a-f]{32}$/);
  assert.equal(await readFile(prepared.machineIdPath, 'utf8'), `${prepared.machineId}\n`);
  const config = JSON.parse(await readFile(join(dir, 'config.json'), 'utf8'));
  assert.equal(await readFile(join(dir, 'admin.json'), 'utf8'), originalAdmin);
  assert.equal(await verifyPassword('test1234', JSON.parse(originalAdmin)), true);
  assert.equal(config.deepseekKey, 'existing-key'); assert.deepEqual(config.allowedGroups, [{ id: '123456789', ds: true, video: true, scheduledChat: true }]); assert.equal(config.webhookToken, webhook);
  const webui = JSON.parse(await readFile(join(prepared.configDir, 'webui.json'), 'utf8'));
  const onebot = JSON.parse(await readFile(join(prepared.configDir, 'onebot11.json'), 'utf8'));
  const napcatCfg = JSON.parse(await readFile(join(prepared.configDir, 'napcat.json'), 'utf8'));
  assert.equal(napcatCfg.o3HookMode, 0);
  assert.deepEqual(napcatCfg.bypass, { hook: true, window: true, module: true, process: true, container: true, js: true });
  assert.equal(webui.token, config.napcatToken); assert.equal(onebot.network.httpServers[0].token, config.onebotToken);
  assert.equal(onebot.network.httpClients[0].token, webhook); assert.equal(onebot.network.httpClients[0].url, 'http://qq-bot:3080/onebot/events');
  assert.equal((await stat(join(prepared.configDir, 'webui.json'))).mode & 0o777, 0o600);
  // Keep other existing integrations when updating a previously logged-in account, and heal bypass=false to true.
  onebot.network.httpClients.push({ name: 'another-bot', url: 'http://example.local/events' });
  await writeFile(join(prepared.configDir, 'onebot11_123456789.json'), JSON.stringify(onebot));
  await writeFile(join(prepared.configDir, 'napcat_123456789.json'), JSON.stringify({
    fileLog: false, consoleLog: true, packetBackend: 'auto', o3HookMode: 1, autoTimeSync: true,
    bypass: { hook: false, window: false, module: false, process: false, container: false, js: false }
  }));
  await writeFile(join(prepared.configDir, 'napcat_protocol_123456789.json'), JSON.stringify({ enable: false }));
  const mmkvDir = join(dir, 'napcat', 'qq', 'global', 'nt_data', 'mmkv');
  await mkdir(mmkvDir, { recursive: true });
  await writeFile(join(mmkvDir, 'nt_mmkv_o3'), 'stale-o3-token');
  await writeFile(join(mmkvDir, 'nt_mmkv_o3.crc'), 'stale-o3-crc');
  const preparedAgain = await prepareNapcat(dir);
  assert.equal(preparedAgain.machineId, prepared.machineId);
  await assert.rejects(stat(join(mmkvDir, 'nt_mmkv_o3')));
  await assert.rejects(stat(join(mmkvDir, 'nt_mmkv_o3.crc')));
  const again = JSON.parse(await readFile(join(dir, 'config.json'), 'utf8'));
  assert.equal(again.napcatToken, config.napcatToken); assert.equal(again.onebotToken, config.onebotToken);
  const account = JSON.parse(await readFile(join(prepared.configDir, 'onebot11_123456789.json'), 'utf8'));
  assert.equal(account.network.httpClients.length, 2); assert.equal(account.network.httpClients.filter(item => item.name === 'qunyu-events').length, 1);
  const accountNapcat = JSON.parse(await readFile(join(prepared.configDir, 'napcat_123456789.json'), 'utf8'));
  assert.equal(accountNapcat.autoTimeSync, true);
  assert.equal(accountNapcat.o3HookMode, 0);
  assert.deepEqual(accountNapcat.bypass, { hook: true, window: true, module: true, process: true, container: true, js: true });
  assert.deepEqual(JSON.parse(await readFile(join(prepared.configDir, 'napcat_protocol_123456789.json'), 'utf8')), { enable: false });
  // 支持显式传入 o3HookMode=1 用于对比排查。
  await prepareNapcat(dir, '', { o3HookMode: 1 });
  assert.equal(JSON.parse(await readFile(join(prepared.configDir, 'napcat.json'), 'utf8')).o3HookMode, 1);
  assert.equal(JSON.parse(await readFile(join(prepared.configDir, 'napcat_123456789.json'), 'utf8')).o3HookMode, 1);
});

test('退出 QQ 登录清理自动登录与会话缓存，重启后恢复为待扫码并可重新取码', async t => {
  const { app, state, api, url } = await fixture(t, { napcatOptions: { recoveryWaitMs: 6000, recoveryPollMs: 120 } });
  assert.equal((await fetch(url + '/api/napcat/logout', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Admin-Request': '1' }, body: '{}' })).status, 401);
  // 未挂载 data/napcat/qq 时明确报错，不伪造退出成功。
  const unmounted = await api('napcat/logout', {});
  assert.equal(unmounted.status, 400);
  assert.match(unmounted.data.error, /data\/napcat\/qq/);

  const qqDir = app.napcat.qqDataDir;
  await mkdir(join(qqDir, 'nt_qq'), { recursive: true });
  await writeFile(join(qqDir, 'nt_qq', 'session.db'), 'active-qq-session');
  const machineIdFile = join(qqDir, '..', 'machine-id');
  await writeFile(machineIdFile, '0123456789abcdef0123456789abcdef\n');
  app.bot.selfId = '123456789';
  state.online = true; state.phase = 'ready'; state.logoutClearsOnline = true;
  state.restartDowntimePolls = 3; state.quickLoginUin = '123456789';

  const loggingOut = api('napcat/logout', {});
  while (!app.napcat.context().loggingOut) await new Promise(r => setTimeout(r, 20));
  const duringStatus = await api('napcat/refresh', {});
  assert.equal(duringStatus.status, 200);
  if (duringStatus.data.webui.recovering) {
    assert.equal(duringStatus.data.qq.state, 'reconnecting');
    assert.match(duringStatus.data.qq.label, /退出 QQ 登录/);
  }
  const done = await loggingOut;
  assert.equal(done.status, 200);
  assert.equal(done.data.qq.state, 'waiting_scan');
  assert.equal(state.quickLoginCalls, 1);
  assert.equal(state.quickLoginUin, '');
  assert.equal(state.restartCalls, 1);
  assert.equal(app.bot.selfId, '');
  assert.equal((await readdir(qqDir)).length, 0);
  assert.equal(await readFile(machineIdFile, 'utf8'), '0123456789abcdef0123456789abcdef\n');
  const backups = (await readdir(join(qqDir, '..'))).filter(name => name.startsWith('qq.auto-'));
  assert.equal(backups.length, 1);
  assert.equal(await readFile(join(qqDir, '..', backups[0], 'nt_qq', 'session.db'), 'utf8'), 'active-qq-session');

  const qr = await api('napcat/qrcode', { refresh: false });
  assert.equal(qr.status, 200);
  assert.equal(qr.data.url, state.qrcode);
});

test('OneBot 发送返回 w21 时即使状态接口仍称在线也应识别凭据失效，并在重登或发送恢复后清除', async t => {
  const { app, state, api } = await fixture(t, { napcatOptions: { recoveryWaitMs: 6000, recoveryPollMs: 80 } });
  const qqDir = app.napcat.qqDataDir;
  await mkdir(join(qqDir, 'nt_qq'), { recursive: true });
  await writeFile(join(qqDir, 'nt_qq', 'session.db'), 'w21-session');
  state.online = true; state.phase = 'ready';
  assert.equal((await api('napcat/refresh', {})).data.qq.state, 'online');

  const baseRequest = app.bot.request.bind(app.bot);
  let w21Fails = true;
  app.bot.request = async (url, ...args) => {
    if (url.endsWith('/send_group_msg')) {
      if (w21Fails) return { status: 'failed', retcode: 200, wording: '身份验证失败，请你重新登录。(w21)' };
      return { status: 'ok', retcode: 0, data: { message_id: 99 } };
    }
    return baseRequest(url, ...args);
  };

  // 非 QQ 会话的 HTTP 401 不应误标为 w21
  state.onebotHttpStatus = 401;
  await api('napcat/refresh', {});
  assert.equal((await api('napcat/status')).data.qq.sessionExpired, undefined);
  state.onebotHttpStatus = 0;
  assert.equal((await api('napcat/refresh', {})).data.qq.state, 'online');

  await assert.rejects(app.bot.onebot('send_group_msg', { group_id: '10003', message: 'hi' }), err => err.qqAuthInvalid === true);
  const expired = (await api('napcat/status')).data;
  assert.equal(expired.qq.state, 'offline');
  assert.equal(expired.qq.sessionExpired, true);
  assert.equal(expired.phase, 'offline');
  assert.match(expired.qq.label, /登录需重新授权|凭据已失效/);

  // w21 状态请求二维码会提示先退出清理旧会话，而不是悄悄删缓存或重启
  const qr = await api('napcat/qrcode', { refresh: false });
  assert.equal(qr.status, 502);
  assert.match(qr.data.error, /退出 QQ 登录/);
  assert.equal(state.restartCalls || 0, 0);
  assert.equal(await readFile(join(qqDir, 'nt_qq', 'session.db'), 'utf8'), 'w21-session');

  // 发送一旦成功则自动清除 w21 失效标志
  w21Fails = false;
  await app.bot.onebot('send_group_msg', { group_id: '10003', message: 'recovered' });
  const healthy = (await api('napcat/status')).data;
  assert.equal(healthy.qq.state, 'online');
  assert.equal(healthy.qq.sessionExpired, undefined);

  // 再次出现 w21 后，执行退出登录清理并允许重新扫码
  w21Fails = true;
  await assert.rejects(app.bot.onebot('send_group_msg', { group_id: '10003', message: 'hi' }));
  assert.equal((await api('napcat/status')).data.qq.sessionExpired, true);
  state.logoutClearsOnline = true;
  const loggedOut = await api('napcat/logout', {});
  assert.equal(loggedOut.status, 200);
  assert.equal(loggedOut.data.qq.state, 'waiting_scan');
  assert.equal(loggedOut.data.qq.sessionExpired, undefined);
  assert.equal((await api('napcat/qrcode', { refresh: false })).status, 200);
});

test('OneBot 发送返回 1006514 网络连接异常时同样判定为离线并提示重建会话', async t => {
  const { app, state, api } = await fixture(t, { napcatOptions: { recoveryWaitMs: 6000, recoveryPollMs: 80 } });
  state.online = true; state.phase = 'ready';
  assert.equal((await api('napcat/refresh', {})).data.qq.state, 'online');

  const baseRequest = app.bot.request.bind(app.bot);
  let netFails = true;
  app.bot.request = async (url, ...args) => {
    if (url.endsWith('/send_group_msg')) {
      if (netFails) return { status: 'failed', retcode: 200, wording: '1006514 网络连接异常!' };
      return { status: 'ok', retcode: 0, data: { message_id: 101 } };
    }
    return baseRequest(url, ...args);
  };

  await assert.rejects(app.bot.onebot('send_group_msg', { group_id: '10003', message: 'hi' }), err => err.qqSessionInvalid === true && err.qqSessionReason === 'network');
  const status = (await api('napcat/status')).data;
  assert.equal(status.qq.state, 'offline');
  assert.equal(status.qq.sessionExpired, true);
  assert.equal(status.qq.sessionReason, 'network');
  assert.match(status.qq.label, /QQ 发送故障待验证|QQ 网络连接异常/);
  assert.match(status.qq.detail, /1006514|发送故障待验证/);

  const qr = await api('napcat/qrcode', { refresh: false });
  assert.equal(qr.status, 502);
  assert.match(qr.data.error, /1006514/);

  netFails = false;
  await app.bot.onebot('send_group_msg', { group_id: '10003', message: 'ok' });
  const recovered = (await api('napcat/status')).data;
  assert.equal(recovered.qq.state, 'online');
  assert.equal(recovered.qq.sessionExpired, undefined);
});

test('登录核心初始化卡死时标记 stalled 并支持无损重启，顽固缓存卡死时快速退出重启并引导退出清理', async t => {
  const { app, state, api, url } = await fixture(t, {
    napcatOptions: { recoveryWaitMs: 4000, recoveryPollMs: 40, initializingStallMs: 60, restartReadyWaitMs: 180 }
  });
  assert.equal((await fetch(url + '/api/napcat/restart', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Admin-Request': '1' }, body: '{}'
  })).status, 401);

  const qqDir = app.napcat.qqDataDir;
  await mkdir(join(qqDir, 'nt_qq'), { recursive: true });
  await writeFile(join(qqDir, 'nt_qq', 'keep.db'), 'keep-me');

  // 初始 coreReady=false 且无二维码时识别为 initializing，超过阈值后标记 stalled。
  state.loginStatusOverride = { isLogin: false, isOffline: false, loginPhase: 'waiting_qrcode', coreReady: false, qrcodeurl: '', loginError: '' };
  state.getQrError = true; state.refreshError = true;
  const first = (await api('napcat/refresh', {})).data;
  assert.equal(first.qq.state, 'initializing');
  assert.equal(first.qq.stalled, undefined);

  await new Promise(resolve => setTimeout(resolve, 75));
  const stalled = (await api('napcat/refresh', {})).data;
  assert.equal(stalled.qq.state, 'initializing');
  assert.equal(stalled.qq.stalled, true);
  assert.match(stalled.qq.label, /未就绪（已超时）/);

  const stuckQr = await api('napcat/qrcode', { refresh: true });
  assert.equal(stuckQr.status, 502);
  assert.match(stuckQr.data.error, /重启 NapCat 服务/);
  assert.match(stuckQr.data.error, /退出 QQ 登录/);

  // 情景 1：仅需重启即可恢复，本地会话缓存保留、不调用 SetQuickLoginQQ。
  state.restartDowntimePolls = 2;
  const restarted = await api('napcat/restart', {});
  assert.equal(restarted.status, 200);
  assert.equal(restarted.data.qq.state, 'waiting_scan');
  assert.equal(restarted.data.qq.stalled, undefined);
  assert.equal(state.restartCalls, 1);
  assert.equal(state.quickLoginCalls || 0, 0);
  assert.equal(await readFile(join(qqDir, 'nt_qq', 'keep.db'), 'utf8'), 'keep-me');
  assert.equal((await api('napcat/qrcode', { refresh: false })).status, 200);

  // 情景 2：本地 QQ 缓存损坏导致重启后核心仍卡死，应在 restartReadyWaitMs 后提前中止并引导退出清理。
  state.keepCoreStuckAfterRestart = true;
  state.loginStatusOverride = { isLogin: false, isOffline: false, loginPhase: 'offline', coreReady: false, qrcodeurl: '', loginError: '' };
  state.restartDowntimePolls = 1;
  const startedAt = Date.now();
  const stillStuck = await api('napcat/restart', {});
  const elapsedMs = Date.now() - startedAt;
  assert.equal(stillStuck.status, 502);
  assert.ok(elapsedMs < 2000, `应在 restartReadyWaitMs 后快速返回，实际耗时 ${elapsedMs}ms`);
  assert.match(stillStuck.data.error, /退出 QQ 登录/);
  assert.equal((await api('napcat/status')).data.qq.stalled, true);

  // 显式退出清理缓存并重启后恢复可扫码状态。
  state.keepCoreStuckAfterRestart = false;
  const loggedOut = await api('napcat/logout', {});
  assert.equal(loggedOut.status, 200);
  assert.equal(loggedOut.data.qq.state, 'waiting_scan');
  assert.equal(loggedOut.data.qq.stalled, undefined);
  assert.equal((await readdir(qqDir)).length, 0);
});

test('NapCat onebotError 准确区分 qqSessionInvalid 与接口 Access Token，probe 使用当前登录账号并暴露 webhook 异常', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'qqbot-napcat-err-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { openStore } = await import('../src/config.mjs');
  const { Napcat } = await import('../src/napcat.mjs');
  const store = await openStore(dir);
  store.save({ botId: '10001' });
  assert.equal(store.config.botId, '', '不再持久化固定机器人 QQ 号');
  const bot = { selfId: '99999', lastEventAt: Date.now() - 300_000, lastMessageAt: 0, lastWebhookAuthFailureAt: Date.now() };
  const napcat = new Napcat(store, bot, { dataDir: dir });

  const sessErr = Object.assign(new Error('OneBot 拒绝'), { code: 'ONEBOT_FAILURE', qqSessionInvalid: true, qqSessionReason: 'auth', qqAuthInvalid: true, errorKind: 'auth', retcode: 200 });
  const reported = napcat.onebotError(sessErr);
  assert.match(reported.error, /QQ 登录|重新扫码/);
  assert.doesNotMatch(reported.error, /Access Token/);

  napcat.napcat = async () => { throw Object.assign(new Error('offline'), { status: 503 }); };
  napcat.bot.onebot = async action => action === 'get_login_info' ? { user_id: '99999', nickname: '新号' } : { online: true, good: true };
  const probe = await napcat.status(true);
  assert.equal(probe.qq.botIdMismatch, undefined);
  assert.equal(probe.qq.state, 'online');
  assert.equal(probe.account.userId, '99999');
  assert.equal(probe.webhook.unhealthy, true);
});

test('prepareNapcat 支持 bypassMode(full/minimal/off)、napcatMode(host/remote) 与清理旧 Docker machine-info', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'qqbot-napcat-modes-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const msfDir = join(dir, 'napcat', 'qq', 'global', 'nt_data', 'msf');
  await mkdir(msfDir, { recursive: true });
  await writeFile(join(msfDir, 'machine-info'), '\x00\x00\x00\x1102-42-np-18-00-02', 'latin1');

  const minRes = await prepareNapcat(dir, 'test1234', { bypassMode: 'minimal', napcatMode: 'host', hostGateway: '172.18.0.1' });
  const minCfg = JSON.parse(await readFile(join(minRes.configDir, 'napcat.json'), 'utf8'));
  assert.deepEqual(minCfg.bypass, { hook: true, window: false, module: false, process: false, container: true, js: false });
  await assert.rejects(stat(join(msfDir, 'machine-info')), '应清理旧 02:42 Docker MAC 指纹文件');
  const hostWebui = JSON.parse(await readFile(join(minRes.configDir, 'webui.json'), 'utf8'));
  assert.equal(hostWebui.host, '172.18.0.1');
  const hostConfig = JSON.parse(await readFile(join(dir, 'config.json'), 'utf8'));
  assert.equal(hostConfig.napcatUrl, 'http://172.18.0.1:6099');
  assert.equal(hostConfig.onebotUrl, 'http://172.18.0.1:3000');

  const offRes = await prepareNapcat(dir, '', { bypassMode: 'off', napcatMode: 'remote' });
  const offCfg = JSON.parse(await readFile(join(offRes.configDir, 'napcat.json'), 'utf8'));
  assert.deepEqual(offCfg.bypass, { hook: false, window: false, module: false, process: false, container: false, js: false });
  const remoteConfig = JSON.parse(await readFile(join(dir, 'config.json'), 'utf8'));
  assert.equal(remoteConfig.napcatUrl, 'http://172.18.0.1:6099', 'remote 模式不覆盖已有连接配置');
});

test('NapCat attemptAutoRecovery 支持成功验证、吊销下线即刻熔断、6小时2次限频与假成功识别', async t => {
  let now = Date.parse('2026-11-20T10:00:00+08:00');
  const { app, state } = await fixture(t, {
    napcatOptions: { now: () => now, autoRecoveryWaitMs: 120, autoRecoveryPollMs: 25 }
  });
  state.online = true;
  state.phase = 'online';
  assert.equal((await app.napcat.status(true)).account.userId, '123456789');

  // 1. 服务端吊销型下线（当前登录已失效）应直接熔断，不调用 QuickLogin
  const fatalState = { attempts: [], circuitOpen: false, lastReason: '', lastAttemptAt: null };
  app.napcat.noteKickedOffLine({ kind: 'kicked', tag: '下线通知', reason: '你的账号当前登录已失效，请重新登录。' });
  const fatalRes = await app.napcat.attemptAutoRecovery({ state: fatalState });
  assert.equal(fatalRes.recovered, false);
  assert.equal(fatalRes.circuitOpen, true);
  assert.equal(fatalState.circuitKind, 'manual');
  assert.equal(state.quickLoginAttemptCalls || 0, 0);
  app.napcat.context().lastOfflineEvent = null;

  // 2. 普通离线通过 QuickLogin 恢复并验证 OneBot online + userId
  state.online = false;
  state.phase = 'offline';
  state.quickLoginSucceeds = true;
  const persistedState = { attempts: [], circuitOpen: false, lastReason: '', lastAttemptAt: null };
  let saves = 0;
  const okRes = await app.napcat.attemptAutoRecovery({ state: persistedState, saveState: () => { saves++; } });
  assert.equal(okRes.recovered, true);
  assert.equal(okRes.uin, '123456789');
  assert.equal(persistedState.attempts.length, 1);
  assert.ok(saves >= 2);

  // 3. “假成功”识别：WebUI 声称在线但 OneBot 3000 端口不可用 -> 立即熔断
  now += 10 * 60000;
  state.online = false;
  state.phase = 'offline';
  state.quickLoginSucceeds = false;
  state.quickLoginFakeSuccess = true;
  const fakeRes = await app.napcat.attemptAutoRecovery({ state: persistedState, saveState: () => { saves++; } });
  assert.equal(fakeRes.recovered, false);
  assert.equal(fakeRes.fakeSuccess, true);
  assert.equal(fakeRes.circuitOpen, true);
  assert.equal(persistedState.circuitKind, 'manual');
  assert.equal(persistedState.attempts.length, 2);

  // 4. 假成功属于人工熔断，即使仍在窗口内也不重试。
  now += 10 * 60000;
  state.failOnebot = false;
  state.quickLoginFakeSuccess = false;
  state.quickLoginSucceeds = true;
  const beforeCalls = state.quickLoginAttemptCalls;
  const cappedRes = await app.napcat.attemptAutoRecovery({ state: persistedState });
  assert.equal(cappedRes.recovered, false);
  assert.equal(cappedRes.circuitOpen, true);
  assert.equal(cappedRes.circuitKind, 'manual');
  assert.equal(state.quickLoginAttemptCalls, beforeCalls);

  // 5. 人工熔断不会因 6 小时窗口届满自动重新开放。
  now += 6 * 3600000 + 1000;
  state.online = false;
  state.phase = 'offline';
  const reopenedRes = await app.napcat.attemptAutoRecovery({ state: persistedState });
  assert.equal(reopenedRes.circuitKind, 'manual');
  assert.equal(reopenedRes.recovered, false);
  // 人工验证清除熔断后可以重新恢复。
  persistedState.circuitOpen = false;
  persistedState.circuitKind = null;
  const clearedRes = await app.napcat.attemptAutoRecovery({ state: persistedState });
  assert.equal(clearedRes.recovered, true);
  assert.equal(persistedState.attempts.length, 1);
  const budgetState = { attempts: [now - 1000, now - 500], circuitOpen: false };
  const budgetRes = await app.napcat.attemptAutoRecovery({ state: budgetState });
  assert.equal(budgetRes.circuitKind, 'budget');
  now += 6 * 3600000 + 1000;
  state.online = false;
  state.phase = 'offline';
  const budgetReopened = await app.napcat.attemptAutoRecovery({ state: budgetState });
  assert.equal(budgetReopened.recovered, true);
  assert.equal(budgetState.circuitKind, null);
});

test('NapCat 发送钩子只对发送/上传成功放行，重复失效不重复通知', async () => {
  const config = { botId: '123456789', napcatUrl: 'http://127.0.0.1:3000', napcatToken: 'test', onebotUrl: 'http://127.0.0.1:3001' };
  const events = [], bot = { selfId: '123456789', log() {}, async onebot(action) {
    return action === 'get_status' ? { online: true } : { user_id: '123456789' };
  } };
  const napcat = new Napcat({ config }, bot, { now: () => 1234 });
  napcat.webui = async () => ({ isLogin: true });
  napcat.onSessionInvalid = value => events.push(value);
  napcat.onSessionVerified = value => events.push(value);
  const error = { qqSessionInvalid: true, qqSessionReason: 'auth', retcode: 200 };
  napcat.noteOnebotResponseError('get_status', error);
  napcat.noteOnebotResponseError('get_login_info', error);
  assert.equal(napcat.context().sessionAuthInvalid, null);
  assert.deepEqual(events, []);
  napcat.noteOnebotResponseError('send_group_msg', error);
  napcat.noteOnebotResponseError('send_group_msg', error);
  assert.deepEqual(events, [{ kind: 'session_invalid', reason: 'QQ 登录凭据失效', accountId: '123456789', at: 1234 }]);
  napcat.noteOnebotSuccess('get_status');
  assert.ok(napcat.context().sessionAuthInvalid);
  napcat.noteOnebotSuccess('send_group_msg');
  assert.equal((await napcat.status(true)).qq.state, 'online');
  assert.equal(napcat.context().sessionAuthInvalid, null);
  assert.deepEqual(events[1], { kind: 'send_success', accountId: '123456789', at: 1234 });
  bot.selfId = '';
  napcat.noteOnebotSuccess('upload_group_file');
  assert.deepEqual(events[2], { kind: 'send_success', accountId: '', at: 1234 });
});

test('NapCat 快速登录不能把其他 OneBot 账号当作目标账号恢复', async t => {
  const { app, state } = await fixture(t, { napcatOptions: { autoRecoveryWaitMs: 90, autoRecoveryPollMs: 20 } });
  state.online = true; state.phase = 'online';
  assert.equal((await app.napcat.status(true)).account.userId, '123456789');
  state.online = false; state.phase = 'offline'; state.quickLoginSucceeds = true;
  const original = app.bot.onebot.bind(app.bot);
  app.bot.onebot = async (action, ...args) => action === 'get_login_info' && state.online
    ? { user_id: '987654321', nickname: '其他 QQ' } : original(action, ...args);
  const recovery = { attempts: [], circuitOpen: false };
  const result = await app.napcat.attemptAutoRecovery({ state: recovery });
  assert.equal(result.recovered, false);
  assert.equal(result.circuitKind, 'manual');
  assert.equal(recovery.circuitKind, 'manual');
});

test('NapCat 同号离线后重新在线不代替实际发送，切换新 QQ 登录时自动解除旧账号失效锁定', async () => {
  const config = { napcatUrl: 'http://127.0.0.1:3000', napcatToken: 'test', onebotUrl: 'http://127.0.0.1:3001' };
  const model = { online: true, id: '123456789', phase: 'online', coreReady: true, loginError: '' };
  const bot = { selfId: '123456789', log() {}, async onebot(action) { return action === 'get_status' ? { online: model.online } : { user_id: model.id }; } };
  const napcat = new Napcat({ config }, bot);
  napcat.webui = async (_context, route) => route === 'QQLogin/CheckLoginStatus'
    ? { isLogin: model.online, isOffline: model.phase === 'offline', loginPhase: model.phase, coreReady: model.coreReady, loginError: model.loginError }
    : { uin: model.id };
  const context = napcat.context();
  assert.equal((await napcat.probe(context)).qq.state, 'online');
  napcat.noteOnebotResponseError('send_group_msg', { qqSessionInvalid: true, qqSessionReason: 'auth' });
  assert.equal((await napcat.probe(context)).qq.sessionExpired, true);
  model.phase = 'qrcode';
  assert.equal((await napcat.probe(context)).qq.sessionExpired, true); // QR alone cannot clear it.
  model.online = false; model.phase = 'initializing'; model.coreReady = false;
  assert.equal((await napcat.probe(context)).qq.confirmedOffline, false);
  model.phase = 'offline'; model.coreReady = true; model.loginError = '当前登录已失效，请重新登录';
  const offline = await napcat.probe(context);
  assert.equal(offline.qq.confirmedOffline, true);
  assert.equal(offline.qq.requiresManualRecovery, true);
  model.loginError = '1006514 网络连接异常';
  assert.equal((await napcat.probe(context)).qq.requiresManualRecovery, false);
  // 同号重新在线仍需实际发送成功才能清除失效标记。
  model.online = true; model.phase = 'online'; model.loginError = '';
  assert.equal((await napcat.probe(context)).qq.sessionExpired, true);
  napcat.noteOnebotSuccess('send_group_msg');
  const healthy = await napcat.probe(context);
  assert.equal(healthy.qq.state, 'online');
  assert.equal(healthy.qq.sessionExpired, undefined);
  assert.equal(context.sessionAuthInvalid, null);
  // 再次失效后，切换到新的 QQ 账号登录应自动清除旧账号失效锁定并更新当前账号。
  napcat.noteOnebotResponseError('send_group_msg', { qqSessionInvalid: true, qqSessionReason: 'auth' });
  assert.equal((await napcat.probe(context)).qq.sessionExpired, true);
  model.id = '987654321';
  const switched = await napcat.probe(context);
  assert.equal(switched.qq.state, 'online');
  assert.equal(switched.qq.sessionExpired, undefined);
  assert.equal(context.sessionAuthInvalid, null);
  assert.equal(bot.selfId, '987654321');
});

test('NapCat 快速登录需要已确认账号，在尝试前复查仍明确离线', async t => {
  const { app, state } = await fixture(t);
  const recovery = { attempts: [], circuitOpen: false };
  app.bot.selfId = '123456789';
  state.phase = 'offline';
  assert.equal((await app.napcat.attemptAutoRecovery({ state: recovery })).skipped, true);
  assert.equal(state.quickLoginListCalls || 0, 0);

  state.online = true; state.phase = 'online';
  assert.equal((await app.napcat.status(true)).account.fromOnebot, true);
  assert.equal((await app.napcat.attemptAutoRecovery({ state: recovery })).skipped, true);
  assert.equal(state.quickLoginAttemptCalls || 0, 0);

  state.online = false; state.phase = 'offline'; state.quickLoginSucceeds = true;
  assert.equal((await app.napcat.attemptAutoRecovery({ state: recovery })).recovered, true);
  assert.equal(state.quickLoginAttemptUin, '123456789');
});
