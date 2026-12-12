import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AdminSessions } from '../src/admin-sessions.mjs';
import { AdminSms } from '../src/admin-sms.mjs';
import { createApplication } from '../src/server.mjs';
import { createMockSmsProvider } from '../src/sms-provider.mjs';
import { totpCode } from '../src/totp.mjs';

const PHONE = '13800138000';
const OTHER_PHONE = '13900139000';
const PASSWORD = 'test-password-123';
const writeHeaders = { 'Content-Type': 'application/json', 'X-Admin-Request': '1' };
const sessionCookie = response => response.headers.get('set-cookie')?.split(';')[0] || '';

async function fixture(t, { providerResult, sendTimeoutMs, enabled = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-admin-sms-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const delivered = [];
  let now = 1_800_000_000_000;
  const provider = {
    async send(message) {
      if (providerResult) return providerResult(message);
      delivered.push(message);
      return { accepted: true };
    }
  };
  const smsOptions = enabled ? { provider, secret: 'test-only-server-secret-long-enough-for-hmac', now: () => now, sendTimeoutMs } : undefined;
  const app = await createApplication({
    dataDir: dir,
    initialPassword: PASSWORD,
    smsOptions,
    bilibiliAutoStart: false,
    douyinAutoStart: false,
    checkinAutoStart: false,
    subscriptionAutoStart: false,
    scheduledChatAutoStart: false,
    serverStatusAutoStart: false,
    operationsAutoStart: false
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    app.server.closeAllConnections();
    await new Promise(resolve => app.server.close(resolve));
  });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const request = (route, method = 'GET', data, cookie = '', extra = {}) => fetch(`${base}/api/${route}`, {
    method,
    headers: { ...writeHeaders, ...(cookie ? { Cookie: cookie } : {}), ...extra },
    ...(data === undefined ? {} : { body: JSON.stringify(data) })
  });
  const login = async () => {
    const response = await request('login', 'POST', { username: 'admin', password: PASSWORD });
    assert.equal(response.status, 200);
    return sessionCookie(response);
  };
  const bind = async (cookie, phone = PHONE) => {
    const sent = await request('security/phone/send', 'POST', { phone, currentPassword: PASSWORD }, cookie);
    assert.equal(sent.status, 200);
    const code = delivered.at(-1)?.code;
    assert.match(code || '', /^\d{6}$/);
    const result = await request('security/phone', 'PUT', { phone, currentPassword: PASSWORD, code }, cookie);
    assert.equal(result.status, 200);
    return sessionCookie(result);
  };
  const deliveredCode = async () => {
    await new Promise(resolve => setImmediate(resolve));
    const code = delivered.at(-1)?.code;
    assert.match(code || '', /^\d{6}$/);
    return code;
  };
  return { app, dir, request, login, bind, delivered, deliveredCode, advance: ms => { now += ms; } };
}

test('短信绑定、登录、Cookie 权限及密码登录回归', async t => {
  const f = await fixture(t);
  assert.equal((await (await f.request('setup')).json()).smsLoginAvailable, true);
  assert.equal((await f.request('security/phone')).status, 401);
  const oldCookie = await f.login();
  const cookie = await f.bind(oldCookie);
  assert.equal((await f.request('session', 'GET', undefined, oldCookie)).status, 401);
  const status = await (await f.request('security/phone', 'GET', undefined, cookie)).json();
  assert.equal(status.available, true);
  assert.equal(status.maskedPhone.includes(PHONE), false);
  const saved = readFileSync(join(f.dir, 'admin.json'), 'utf8');
  assert.equal(saved.includes(PHONE), true);
  assert.equal(saved.includes(`"code":"${f.delivered.at(-1).code}"`), false);

  f.advance(60_000);
  const send = await f.request('login/sms/send', 'POST', { phone: '+8613800138000' });
  assert.equal(send.status, 202);
  const loginCode = await f.deliveredCode();
  const login = await f.request('login/sms', 'POST', { phone: PHONE, code: loginCode, rememberMe: true });
  assert.equal(login.status, 200);
  assert.equal((await login.json()).ok, true);
  assert.match(login.headers.get('set-cookie') || '', /HttpOnly.*Max-Age=2592000/);
  assert.equal((await f.request('session', 'GET', undefined, sessionCookie(login))).status, 200);
  assert.equal((await f.request('login/sms', 'POST', { phone: PHONE, code: loginCode })).status, 401);
  const passwordLogin = await f.request('login', 'POST', { username: 'admin', password: PASSWORD });
  assert.equal(passwordLogin.status, 200);
});

test('未绑定号码不自动注册，公开发码响应不泄露账号存在性', async t => {
  const f = await fixture(t);
  const first = await f.request('login/sms/send', 'POST', { phone: PHONE });
  assert.equal(first.status, 202);
  assert.equal(f.delivered.length, 0);
  assert.equal(readFileSync(join(f.dir, 'admin.json'), 'utf8').includes(PHONE), false);
  f.advance(60_000);
  const cookie = await f.bind(await f.login());
  f.advance(60_000);
  const second = await f.request('login/sms/send', 'POST', { phone: PHONE });
  assert.equal(second.status, 202);
  assert.deepEqual(await first.json(), await second.json());
  assert.equal((await f.request('security/phone', 'GET', undefined, cookie)).status, 200);
  assert.equal((await f.request('login/sms', 'POST', { phone: OTHER_PHONE, code: '123456' })).status, 401);
});

test('验证码过期、错误上限、重复提交及发码冷却', async t => {
  const f = await fixture(t);
  const cookie = await f.bind(await f.login());
  f.advance(60_000);
  assert.equal((await f.request('login/sms/send', 'POST', { phone: PHONE })).status, 202);
  const firstCode = await f.deliveredCode();
  assert.equal((await f.request('login/sms/send', 'POST', { phone: PHONE })).status, 429);
  f.advance(5 * 60_000 + 1);
  assert.equal((await f.request('login/sms', 'POST', { phone: PHONE, code: firstCode })).status, 401);
  assert.equal((await f.request('login/sms/send', 'POST', { phone: PHONE })).status, 202);
  const code = await f.deliveredCode();
  const wrong = code === '000000' ? '000001' : '000000';
  for (let i = 0; i < 5; i++) assert.equal((await f.request('login/sms', 'POST', { phone: PHONE, code: wrong })).status, 401);
  assert.equal((await f.request('login/sms', 'POST', { phone: PHONE, code })).status, 401);
  assert.equal((await f.request('security/phone', 'GET', undefined, cookie)).status, 200);
});

test('手机号与 IP 发送限流独立生效', async t => {
  const f = await fixture(t);
  await f.bind(await f.login());
  for (let i = 0; i < 4; i++) {
    f.advance(60_000);
    assert.equal((await f.request('login/sms/send', 'POST', { phone: PHONE })).status, 202);
  }
  f.advance(60_000);
  assert.equal((await f.request('login/sms/send', 'POST', { phone: PHONE })).status, 429);
});

test('单个 IP 无法绕过发码上限轮询不同手机号', async t => {
  const f = await fixture(t);
  for (let i = 0; i < 10; i++) {
    const phone = `139${String(i).padStart(8, '0')}`;
    assert.equal((await f.request('login/sms/send', 'POST', { phone })).status, 202);
  }
  assert.equal((await f.request('login/sms/send', 'POST', { phone: OTHER_PHONE })).status, 429);
  assert.equal(f.delivered.length, 0);
});

test('同一验证码并发提交只签发一份会话', async t => {
  const f = await fixture(t);
  await f.bind(await f.login());
  f.advance(60_000);
  await f.request('login/sms/send', 'POST', { phone: PHONE });
  const code = await f.deliveredCode();
  const responses = await Promise.all(Array.from({ length: 2 }, () =>
    f.request('login/sms', 'POST', { phone: PHONE, code })));
  assert.deepEqual(responses.map(response => response.status).sort(), [200, 401]);
});

test('服务商拒绝发送时绑定报错且无可用验证码', async t => {
  const f = await fixture(t, { providerResult: async () => ({ accepted: false }) });
  const cookie = await f.login();
  const send = await f.request('security/phone/send', 'POST', { phone: PHONE, currentPassword: PASSWORD }, cookie);
  assert.equal(send.status, 503);
  assert.equal((await f.request('security/phone', 'PUT', { phone: PHONE, currentPassword: PASSWORD, code: '123456' }, cookie)).status, 400);
  assert.equal((await f.request('security/phone', 'GET', undefined, cookie)).status, 200);
});

test('公开发码在服务商故障时保持统一响应且验证码不可用', async t => {
  let rejectedCode = '';
  const f = await fixture(t, {
    providerResult: async ({ code }) => { rejectedCode = code; throw new Error('provider-only detail'); }
  });
  f.app.store.setSmsPhone(`+86${PHONE}`);
  const [bound, unbound] = await Promise.all([PHONE, OTHER_PHONE].map(phone => f.request('login/sms/send', 'POST', { phone })));
  assert.equal(bound.status, 202);
  assert.equal(unbound.status, 202);
  assert.deepEqual(await bound.json(), await unbound.json());
  await new Promise(resolve => setImmediate(resolve));
  assert.match(rejectedCode, /^\d{6}$/);
  const login = await f.request('login/sms', 'POST', { phone: PHONE, code: rejectedCode });
  assert.equal(login.status, 401);
  assert.equal(login.headers.get('set-cookie'), null);
});

test('服务商超时且忽略取消信号时仍作废验证码', async t => {
  let pendingCode = '';
  const f = await fixture(t, {
    sendTimeoutMs: 10,
    providerResult: ({ code }) => { pendingCode = code; return new Promise(() => {}); }
  });
  const cookie = await f.login();
  const send = await f.request('security/phone/send', 'POST', { phone: PHONE, currentPassword: PASSWORD }, cookie);
  assert.equal(send.status, 503);
  assert.match(pendingCode, /^\d{6}$/);
  const bind = await f.request('security/phone', 'PUT', { phone: PHONE, currentPassword: PASSWORD, code: pendingCode }, cookie);
  assert.equal(bind.status, 400);
});

test('短信登录继续要求已启用的两步验证，凭证消费后不可重放', async t => {
  const f = await fixture(t);
  const cookie = await f.bind(await f.login());
  const secret = 'JBSWY3DPEHPK3PXP';
  f.app.store.enableTotp(secret, []);
  f.advance(60_000);
  assert.equal((await f.request('login/sms/send', 'POST', { phone: PHONE })).status, 202);
  const first = await f.request('login/sms', 'POST', { phone: PHONE, code: await f.deliveredCode() });
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('set-cookie'), null);
  const challenge = (await first.json()).challenge;
  assert.ok(challenge);
  const verified = await f.request('login/sms/totp', 'POST', { challenge, totpCode: totpCode(secret) });
  assert.equal(verified.status, 200);
  assert.equal((await f.request('session', 'GET', undefined, sessionCookie(verified))).status, 200);
  assert.equal((await f.request('login/sms/totp', 'POST', { challenge, totpCode: totpCode(secret) })).status, 401);
  assert.equal((await f.request('session', 'GET', undefined, cookie)).status, 200);
});

test('绑定和解绑保留双重验证并撤销旧会话', async t => {
  const f = await fixture(t);
  const oldCookie = await f.login();
  const secret = 'JBSWY3DPEHPK3PXP';
  f.app.store.enableTotp(secret, []);
  const send = await f.request('security/phone/send', 'POST', { phone: PHONE, currentPassword: PASSWORD }, oldCookie);
  assert.equal(send.status, 200);
  const code = await f.deliveredCode();
  const wrongTotp = 'INVALID';
  const rejected = await f.request('security/phone', 'PUT', {
    phone: PHONE, currentPassword: PASSWORD, code, totpCode: wrongTotp
  }, oldCookie);
  assert.equal(rejected.status, 400);
  assert.equal((await f.request('security/phone', 'GET', undefined, oldCookie)).status, 200);
  const bound = await f.request('security/phone', 'PUT', {
    phone: PHONE, currentPassword: PASSWORD, code, totpCode: totpCode(secret)
  }, oldCookie);
  assert.equal(bound.status, 200);
  const boundCookie = sessionCookie(bound);
  assert.equal((await f.request('session', 'GET', undefined, oldCookie)).status, 401);
  const unbindDenied = await f.request('security/phone', 'DELETE', { currentPassword: PASSWORD, totpCode: wrongTotp }, boundCookie);
  assert.equal(unbindDenied.status, 400);
  const unbound = await f.request('security/phone', 'DELETE', { currentPassword: PASSWORD, totpCode: totpCode(secret) }, boundCookie);
  assert.equal(unbound.status, 200);
  const unboundCookie = sessionCookie(unbound);
  assert.equal((await f.request('security/phone', 'GET', undefined, unboundCookie)).status, 200);
  assert.equal((await f.request('session', 'GET', undefined, boundCookie)).status, 401);
  f.advance(60_000);
  assert.equal((await f.request('login/sms/send', 'POST', { phone: PHONE })).status, 202);
  assert.equal(f.delivered.length, 1);
});

test('重启后验证码和凭证失效，发码冷却和号码校验限额仍生效', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-admin-sms-restart-'));
  const sessionsPath = join(dir, 'admin-sessions.sqlite');
  let sessions = new AdminSessions(sessionsPath);
  t.after(() => { sessions.close(); rmSync(dir, { recursive: true, force: true }); });
  const provider = createMockSmsProvider();
  const options = { provider, secret: 'test-only-server-secret-long-enough-for-hmac', now: () => 1_800_000_000_000 };
  const input = { phone: `+86${PHONE}`, ip: '192.0.2.1', context: 'test-account', purpose: 'login' };
  const before = new AdminSms(sessions.db, options);
  await before.send(input);
  const code = provider.takeCode(input.phone);
  const challenge = before.createTotpChallenge(input);
  sessions.close();
  sessions = new AdminSessions(sessionsPath);
  const after = new AdminSms(sessions.db, options);
  await assert.rejects(after.send(input), { status: 429, retryAfterSeconds: 60 });
  assert.equal(after.verify({ ...input, code }), false);
  assert.equal(after.verifyTotpChallenge({ ...input, challenge, verify: () => true }), null);
  for (let i = 2; i <= 10; i++) assert.equal(after.verify({ ...input, ip: `192.0.2.${i}`, code }), false);
  assert.throws(() => after.verify({ ...input, ip: '192.0.2.11', code }), { status: 429 });
});

test('IP 验证额度不能通过伪造转发头绕过', async t => {
  const f = await fixture(t);
  for (let i = 0; i < 20; i++) {
    const phone = `139${String(i).padStart(8, '0')}`;
    const response = await f.request('login/sms', 'POST', { phone, code: '000000' }, '', {
      'X-Forwarded-For': `203.0.113.${i + 1}`
    });
    assert.equal(response.status, 401);
  }
  const blocked = await f.request('login/sms', 'POST', { phone: OTHER_PHONE, code: '000000' }, '', {
    'X-Forwarded-For': '198.51.100.1'
  });
  assert.equal(blocked.status, 429);
});

test('短信服务未配置时保持密码登录且不暴露短信入口', async t => {
  const f = await fixture(t, { enabled: false });
  assert.equal(Boolean((await (await f.request('setup')).json()).smsLoginAvailable), false);
  assert.equal((await f.request('login/sms/send', 'POST', { phone: PHONE })).status, 503);
  assert.equal((await f.request('login/sms', 'POST', { phone: PHONE, code: '000000' })).status, 503);
  const cookie = await f.login();
  assert.equal((await f.request('security/phone', 'GET', undefined, cookie)).status, 200);
});

test('随项目提供的 Mock 短信服务可完成绑定和登录', async t => {
  const mock = createMockSmsProvider();
  const f = await fixture(t, { providerResult: message => mock.send(message) });
  const passwordCookie = await f.login();
  const sent = await f.request('security/phone/send', 'POST', { phone: PHONE, currentPassword: PASSWORD }, passwordCookie);
  assert.equal(sent.status, 200);
  const bindingCode = mock.takeCode(`+86${PHONE}`);
  assert.match(bindingCode || '', /^\d{6}$/);
  const bound = await f.request('security/phone', 'PUT', {
    phone: PHONE, currentPassword: PASSWORD, code: bindingCode
  }, passwordCookie);
  assert.equal(bound.status, 200);
  f.advance(60_000);
  const requested = await f.request('login/sms/send', 'POST', { phone: PHONE });
  assert.equal(requested.status, 202);
  await new Promise(resolve => setImmediate(resolve));
  const loginCode = mock.takeCode(`+86${PHONE}`);
  assert.match(loginCode || '', /^\d{6}$/);
  const loggedIn = await f.request('login/sms', 'POST', { phone: PHONE, code: loginCode });
  assert.equal(loggedIn.status, 200);
  assert.equal((await f.request('session', 'GET', undefined, sessionCookie(loggedIn))).status, 200);
  assert.equal(mock.takeCode(`+86${PHONE}`), undefined);
});
