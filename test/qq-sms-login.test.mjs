import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createApplication } from '../src/server.mjs';
import { QQSmsLogin } from '../src/qq-sms-login.mjs';

const listen = server => new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)); });
const close = server => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'qqbot-qq-sms-'));
  const state = {
    phase: 'idle', detail: '尚未开始登录', account: '', maskedPhone: '', verifyUrl: '', online: false, updatedAt: 1,
    loginCalls: 0, lastPassword: '', lastCode: '', onebotOnline: false, napcatOnline: false, ticket: ''
  };
  const helperToken = 'test-helper-token-32-characters-long';
  const credential = 'napcat-test-credential';
  const mock = createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks).toString() || '{}');
    res.setHeader('Content-Type', 'application/json');
    const send = (value, status = 200) => { res.writeHead(status); res.end(JSON.stringify(value)); };
    const helperState = () => ({ ...state, ticket: undefined });
    if (req.url.startsWith('/v1/')) {
      if (req.headers.authorization !== `Bearer ${helperToken}`) return send({ error: '辅助服务鉴权失败' }, 401);
      if (req.url === '/v1/status') return send(helperState());
      if (req.url === '/v1/login') {
        state.loginCalls++; state.lastPassword = input.password; state.phase = 'awaiting_sms_request'; state.account = input.uin;
        state.maskedPhone = '138****8000'; state.detail = '腾讯要求短信设备验证'; return send(helperState(), 202);
      }
      if (req.url === '/v1/sms/request') { state.phase = 'awaiting_sms_code'; state.detail = '请输入短信验证码'; return send(helperState(), 202); }
      if (req.url === '/v1/sms/verify') { state.lastCode = input.code; state.phase = 'verifying'; state.detail = '正在验证'; return send(helperState(), 202); }
      if (req.url === '/v1/ticket') { state.ticket = input.ticket; state.phase = 'verifying'; return send(helperState(), 202); }
      if (req.url === '/v1/cancel') { state.phase = 'idle'; state.online = false; state.detail = '已取消登录'; return send(helperState()); }
      return send({ error: 'not found' }, 404);
    }
    if (req.url === '/get_status') return send({ status: 'ok', retcode: 0, data: { online: state.onebotOnline, good: true } });
    if (req.url === '/get_login_info') return send({ status: 'ok', retcode: 0, data: { user_id: 123456789, nickname: '短信测试 QQ' } });
    if (req.url === '/api/auth/login') {
      if (input.hash !== createHash('sha256').update('test-webui-token.napcat').digest('hex')) return send({ code: -1, message: 'token is invalid' });
      return send({ code: 0, data: { Credential: credential } });
    }
    if (req.headers.authorization !== `Bearer ${credential}`) return send({ code: -1, message: 'Unauthorized' });
    if (req.url === '/api/QQLogin/CheckLoginStatus') return send({ code: 0, data: { isLogin: state.napcatOnline, isOffline: !state.napcatOnline, loginPhase: state.napcatOnline ? 'online' : 'qrcode', qrcodeurl: 'https://txz.qq.com/p?k=test' } });
    if (req.url === '/api/QQLogin/GetQQLoginQrcode') return send({ code: 0, data: { qrcode: 'https://txz.qq.com/p?k=test' } });
    return send({ code: -1, message: 'not found' }, 404);
  });
  const upstream = await listen(mock);
  const app = await createApplication({
    dataDir: dir, initialPassword: 'test1234',
    qqSmsLoginOptions: { url: upstream, token: helperToken, onebotUrl: upstream }
  });
  app.store.save({ onebotUrl: upstream, napcatUrl: upstream, napcatToken: 'test-webui-token' });
  const url = await listen(app.server);
  t.after(async () => { app.bot.close(); await close(app.server); await close(mock); await rm(dir, { recursive: true, force: true }); });
  const headers = { 'Content-Type': 'application/json', 'X-Admin-Request': '1' };
  const login = await fetch(`${url}/api/login`, { method: 'POST', headers, body: JSON.stringify({ username: 'admin', password: 'test1234' }) });
  headers.Cookie = login.headers.get('set-cookie').split(';')[0];
  const api = async (route, data) => {
    const response = await fetch(url + '/api/' + route, { headers, method: data === undefined ? 'GET' : 'POST', body: data === undefined ? undefined : JSON.stringify(data) });
    const text = await response.text();
    let parsed = {};
    try { parsed = text ? JSON.parse(text) : {}; } catch {}
    return { status: response.status, data: parsed, text };
  };
  return { app, state, api, url };
}

test('QQ 短信登录完成密码、短信提交和 OneBot 真实在线复核，且不泄露敏感输入', async t => {
  const { app, state, api, url } = await fixture(t);
  assert.equal((await fetch(url + '/api/qq-sms/login', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Admin-Request': '1' }, body: '{}' })).status, 401);
  const config = await api('config'); assert.equal(config.data.qqSmsLoginAvailable, true);
  const invalid = await api('qq-sms/login', { uin: 'bad', password: 'secret' }); assert.equal(invalid.status, 400); assert.equal(state.loginCalls, 0);
  const started = await api('qq-sms/login', { uin: '123456789', password: 'secret-qq-password' });
  assert.equal(started.status, 202); assert.equal(started.data.phase, 'awaiting_sms_request');
  assert.equal(started.data.onebotMatched, true);
  assert.equal(started.data.online, false);
  assert.deepEqual(started.data.account, { userId: '123456789', nickname: '' });
  assert.equal(JSON.stringify(started.data).includes('secret-qq-password'), false);
  assert.equal(state.lastPassword, 'secret-qq-password');
  const sent = await api('qq-sms/sms/request', {});
  assert.equal(sent.status, 202);
  assert.equal(sent.data.phase, 'awaiting_sms_code');
  assert.equal(sent.data.onebotMatched, true);
  assert.equal(sent.data.online, false);
  const verified = await api('qq-sms/sms/verify', { code: '123456' });
  assert.equal(verified.status, 202);
  assert.equal(verified.data.phase, 'verifying');
  assert.equal(verified.data.onebotMatched, true);
  assert.equal(verified.data.online, false);
  assert.equal(state.lastCode, '123456');
  const ticketed = await api('qq-sms/ticket', { ticket: 'manual-ticket-token' });
  assert.equal(ticketed.status, 202);
  assert.equal(ticketed.data.phase, 'verifying');
  assert.equal(ticketed.data.onebotMatched, true);
  assert.equal(ticketed.data.online, false);
  state.phase = 'online'; state.online = true; state.onebotOnline = true;
  const status = await api('qq-sms/status');
  assert.equal(status.data.online, true); assert.equal(status.data.account.userId, '123456789'); assert.equal(status.data.onebot.reachable, true);
  assert.equal((await api('napcat/qrcode', {})).status, 409);
  const cancelled = await api('qq-sms/cancel', {});
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.data.phase, 'idle');
  assert.equal(cancelled.data.onebotMatched, true);
  assert.equal(cancelled.data.online, false);
  assert.equal(app.qqSmsLogin.available, true);
});

test('QQ 短信登录阻止 OneBot 配置不匹配和 NapCat 在线冲突', async t => {
  const { app, state, api } = await fixture(t);
  app.store.save({ onebotUrl: 'http://127.0.0.1:3000' });
  const mismatch = await api('qq-sms/login', { uin: '123456789', password: 'not-returned' });
  assert.equal(mismatch.status, 400); assert.match(mismatch.data.error, /OneBot/); assert.equal(state.loginCalls, 0);
  app.store.save({ onebotUrl: app.qqSmsLogin.onebotUrl });
  state.napcatOnline = true; state.onebotOnline = true;
  const conflict = await api('qq-sms/login', { uin: '123456789', password: 'not-returned' });
  assert.equal(conflict.status, 409); assert.match(conflict.data.error, /NapCat/); assert.equal(state.loginCalls, 0);
});

test('QQSmsLogin 客户端限制验证链接并处理上游错误', async () => {
  const calls = [];
  const client = new QQSmsLogin({
    url: 'http://127.0.0.1:18080/', token: 'x'.repeat(32), onebotUrl: 'http://qq-sms:3000',
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (url.endsWith('/v1/status')) return Response.json({ phase: 'ticket_required', detail: '验证', verifyUrl: 'https://evil.example/captcha', online: false });
      return Response.json({ error: '请求过于频繁' }, { status: 429 });
    }
  });
  const status = await client.status(); assert.equal(status.phase, 'ticket_required'); assert.equal(status.verifyUrl, '');
  await assert.rejects(client.requestSms(), error => error.status === 429 && /频繁/.test(error.message));
  assert.equal(calls[0].options.headers.Authorization, `Bearer ${'x'.repeat(32)}`);
  assert.equal(JSON.stringify(status).includes('evil.example'), false);
  await assert.rejects(client.submitSms('12'), /6 位/);
});

test('未配置 QQ 短信辅助服务时返回 503 且触发限流返回 429', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'qqbot-qq-sms-unconf-'));
  const app = await createApplication({
    dataDir: dir, initialPassword: 'test1234',
    qqSmsLoginOptions: { url: '', token: '', onebotUrl: '' }
  });
  const url = await listen(app.server);
  t.after(async () => { app.bot.close(); await close(app.server); await rm(dir, { recursive: true, force: true }); });
  const headers = { 'Content-Type': 'application/json', 'X-Admin-Request': '1' };
  const login = await fetch(`${url}/api/login`, { method: 'POST', headers, body: JSON.stringify({ username: 'admin', password: 'test1234' }) });
  headers.Cookie = login.headers.get('set-cookie').split(';')[0];

  const unconfigured = await fetch(`${url}/api/qq-sms/login`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ uin: '123456789', password: 'secret-password' })
  });
  assert.equal(unconfigured.status, 503);
  const cancelUnconfigured = await fetch(`${url}/api/qq-sms/cancel`, { method: 'POST', headers, body: '{}' });
  assert.equal(cancelUnconfigured.status, 503);

  const limited = await fixture(t);
  const s1 = await limited.api('qq-sms/login', { uin: '123456789', password: 'secret-qq-password' });
  assert.equal(s1.status, 202);
  const req1 = await limited.api('qq-sms/sms/request', {});
  assert.equal(req1.status, 202);
  const req2 = await limited.api('qq-sms/sms/request', {});
  assert.equal(req2.status, 202);
  const req3 = await limited.api('qq-sms/sms/request', {});
  assert.equal(req3.status, 429);
});
