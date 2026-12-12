import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultConfig } from '../src/config.mjs';
import { SubscriptionService } from '../src/subscriptions/service.mjs';
import { onebotResponseError, onebotRequestError } from '../src/onebot-errors.mjs';
import { EmailAlerts } from '../src/email-alerts.mjs';

const mediaError = () => onebotResponseError({ retcode: 1200, message: 'rich media transfer failed PRIVATE_RESPONSE' });
const main = { key: 'main', message: [{ type: 'image', data: { file: 'base64://UE5H' } }] };
const video = { key: 'video', message: [{ type: 'video', data: { file: 'file:///tmp/video.mp4' } }] };
const image = { key: 'image:original', message: [{ type: 'image', data: { file: 'base64://UE5H' } }] };
const isText = params => params.message?.every(segment => segment.type === 'text');

function fixture(t, { parts = [main, video], groups = ['10003'], send = async () => {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-text-fallback-'));
  const store = { config: { ...defaultConfig(), enabled: true, allowedGroups: ['10003', '10005'] } };
  const calls = [], health = [], preparations = [];
  let now = Date.parse('2026-11-16T04:00:00Z');
  const options = {
    now: () => now,
    fetchFeed: async () => ({ title: '测试作者 的 bilibili 动态', items: [] }),
    prepareMessage: async (_entry, _item, input) => { preparations.push(input.pendingGroups); return { parts }; },
    onHealthChange: snapshot => { health.push(snapshot); },
    onebot: async (action, params) => { calls.push({ action, params }); return send(action, params); }
  };
  let service = new SubscriptionService(dir, store, options);
  service.configure({ enabled: true });
  service.upsert({ name: '作者订阅', type: 'bilibili', source: '1636034895', groups });
  const entry = service.state.entries[0];
  entry.initializedAt = '2026-11-16T03:00:00Z';
  entry.pending = [{ id: 'dynamic-new', channel: 'dynamic', contentKind: 'text', author: '测试作者',
    title: '新动态', summary: '这是动态摘要', publishedAt: '2026-11-16T03:30:00Z',
    link: 'https://t.bilibili.com/123456', groups: [...groups], delivered: [] }];
  service.save();
  t.after(() => { service.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, store, entry, calls, health, preparations, options,
    advance(ms) { now += ms; },
    get service() { return service; },
    restart() { service.close(); service = new SubscriptionService(dir, store, options); return service; },
    check() { return service.check(entry.id); }
  };
}

test('明确媒体拒收：主卡片降级作者摘要和链接，跳过视频并持久化成功', async t => {
  const f = fixture(t, { send: async (_action, p) => { if (!isText(p)) throw mediaError(); } });
  await f.check();
  assert.equal(f.calls.length, 2);
  assert.ok(isText(f.calls[1].params));
  const text = f.calls[1].params.message[0].data.text;
  assert.match(text, /测试作者/); assert.match(text, /动态摘要/); assert.match(text, /https:\/\/t.bilibili.com\/123456/);
  assert.equal(f.entry.pending.length, 0); assert.equal(f.entry.sent, 1);
  assert.equal(f.health.at(-1).state, 'degraded'); assert.deepEqual(f.health.at(-1).deliveryFailures, []);
  assert.match(f.entry.lastWarning, /降级为文字/);
  f.restart(); await f.check();
  assert.equal(f.calls.length, 2); assert.match(f.service.state.entries[0].lastWarning, /降级为文字/);
  assert.doesNotMatch(readFileSync(f.service.path, 'utf8'), /PRIVATE_RESPONSE/);
});

for (const part of [image, video]) {
  test(`主卡片已确认，${part.key}拒收只补链接、不复述摘要`, async t => {
    const f = fixture(t, { parts: [main, part], send: async (_action, p) => {
      if (p.message === part.message) throw mediaError();
    } });
    await f.check();
    assert.equal(f.calls.length, 3);
    const text = f.calls[2].params.message[0].data.text;
    assert.match(text, /媒体暂时无法发送/); assert.match(text, /https:\/\/t.bilibili.com/); assert.doesNotMatch(text, /动态摘要/);
    assert.equal(f.entry.sent, 1); assert.equal(f.entry.pending.length, 0);
  });
}

test('一个群文字降级不影响其他群正常媒体投递；重启不重复发送', async t => {
  const f = fixture(t, { groups: ['10003', '10005'], send: async (_action, p) => {
    if (p.group_id === '10003' && !isText(p)) throw mediaError();
  } });
  await f.check();
  assert.deepEqual(f.calls.map(c => c.params.group_id), ['10003', '10003', '10005', '10005']);
  assert.equal(f.entry.sent, 2); assert.equal(f.entry.pending.length, 0);
  f.restart(); await f.check(); assert.equal(f.calls.length, 4);
});

test('文字补发失败后跨重启只重试文字，已成功群和媒体不会重发', async t => {
  let textFails = true;
  const f = fixture(t, { groups: ['10003', '10005'], send: async (_action, p) => {
    if (p.group_id !== '10003') return;
    if (!isText(p)) throw mediaError();
    if (textFails) throw onebotRequestError(new Error('上游请求超时'));
  } });
  await f.check();
  assert.deepEqual(f.entry.pending[0].delivered, ['10005']);
  assert.deepEqual(f.entry.pending[0].textFallbackGroups, ['10003']);
  assert.deepEqual(f.health.at(-1).deliveryFailures, [{ groupId: '10003', kind: 'timeout', retcode: null }]);
  textFails = false; f.restart(); const before = f.calls.length; await f.check();
  assert.equal(f.calls.length, before + 1); assert.ok(isText(f.calls.at(-1).params));
  assert.equal(f.preparations.length, 1);
  assert.equal(f.service.state.entries[0].pending.length, 0); assert.equal(f.service.state.entries[0].sent, 2);
});

for (const [label, error] of [
  ['timeout', onebotRequestError(new Error('上游请求超时'))],
  ['auth', onebotResponseError({ retcode: 1200, message: '身份验证失败，请重新登录。(w21)' })],
  ['rejected', onebotResponseError({ retcode: 1200, message: 'generic failure' })],
  ['unknown_result', new Error('rich media transfer failed PRIVATE_UNTRUSTED')]
]) {
  test(`${label}不得立即补发文字或泄漏响应`, async t => {
    const f = fixture(t, { send: async () => { throw error; } });
    await f.check();
    assert.equal(f.calls.length, 1); assert.equal(f.entry.pending.length, 1);
    assert.equal(f.entry.pending[0].textFallbackGroups, undefined);
    assert.equal(f.health.at(-1).deliveryFailures[0].kind, label);
    assert.doesNotMatch(readFileSync(f.service.path, 'utf8'), /PRIVATE_|身份验证失败|generic failure/);
  });
}

test('纯媒体待处理归类为媒体准备，下一轮成功后清除错误', async t => {
  const unavailable = { key: 'video', unavailable: true };
  const f = fixture(t, { parts: [main, unavailable] });
  await f.check();
  assert.equal(f.health.at(-1).stage, 'preparing');
  assert.deepEqual(f.health.at(-1).deliveryFailures, [{ groupId: '10003', kind: 'media_pending', retcode: null }]);
  f.service.prepareMessage = async () => ({ parts: [main, video] });
  await f.check();
  assert.equal(f.health.at(-1).state, 'ok'); assert.deepEqual(f.entry.deliveryFailures, []);
});

test('图片拒收后撤销群授权，不补发文字', async t => {
  let f;
  f = fixture(t, { send: async () => { f.store.config.allowedGroups = []; throw mediaError(); } });
  await f.check(); assert.equal(f.calls.length, 1);
});

test('合并图集拒收只补原文链接并完成该群', async t => {
  const album = { key: 'images', action: 'send_group_forward_msg', imageKeys: ['image:a', 'image:b'],
    messages: [image, image].map(part => ({ type: 'node', data: { content: part.message } })) };
  const f = fixture(t, { parts: [main, album], send: async action => {
    if (action === 'send_group_forward_msg') throw mediaError();
  } });
  await f.check();
  assert.deepEqual(f.calls.map(c => c.action), ['send_group_msg', 'send_group_forward_msg', 'send_group_msg']);
  assert.match(f.calls.at(-1).params.message[0].data.text, /媒体暂时无法发送/);
  assert.equal(f.entry.pending.length, 0);
});

test('文字消息报媒体错误也不能触发递归补发', async t => {
  const f = fixture(t, { parts: [{ key: 'main', message: [{ type: 'text', data: { text: '原始文字' } }] }], send: async () => { throw mediaError(); } });
  await f.check(); assert.equal(f.calls.length, 1); assert.equal(f.entry.pending.length, 1);
});

test('成功群文字降级、其他群失败时，跨重启只重试失败群', async t => {
  let failSecond = true;
  const f = fixture(t, { groups: ['10003', '10005'], send: async (_action, p) => {
    if (p.group_id === '10003' && !isText(p)) throw mediaError();
    if (p.group_id === '10005' && failSecond) throw onebotRequestError(new Error('上游请求超时'));
  } });
  await f.check(); assert.deepEqual(f.entry.pending[0].delivered, ['10003']);
  const before = f.calls.length; failSecond = false; f.restart(); await f.check();
  assert.deepEqual(f.calls.slice(before).map(c => c.params.group_id), ['10005', '10005']);
  assert.equal(f.service.state.entries[0].pending.length, 0);
});

test('文字降级后连续三次可用检查仅发一次降级恢复邮件', async t => {
  const f = fixture(t, { send: async (_action, p) => { if (!isText(p)) throw mediaError(); } });
  const sent = [];
  const alerts = new EmailAlerts(f.dir, { config: { emailAlertsEnabled: true, smtpHost: 'smtp.example.com', smtpUser: 'bot@example.com',
    smtpPassword: 'TEST_SMTP_SECRET', emailAlertRecipient: 'admin@example.com' } },
  { sendMail: async mail => { sent.push(mail); }, now: f.options.now, aggregationMs: 0 });
  t.after(() => alerts.close());
  for (let i = 0; i < 3; i++) {
    f.advance(1000);
    await alerts.observe({ id: f.entry.id, checkedAt: new Date(f.options.now()).toISOString(),
      dimensions: { sending: { state: 'error' } } });
  }
  assert.equal(sent.length, 1);
  for (let i = 3; i < 6; i++) {
    f.advance(1000);
    await f.check(); await alerts.observe(f.health.at(-1));
  }
  assert.equal(sent.length, 2); assert.match(sent[1].subject, /恢复通知/); assert.match(sent[1].text, /降级/);
  assert.doesNotMatch(sent[1].text, /已恢复正常/);
  assert.equal(alerts.status().activeIncidents, 0);
});

test('媒体拒收后文字兜底遇 w21 鉴权失败：不锁定降级文本，QQ 恢复后仍可正常发送卡片与视频', async t => {
  let w21Active = true;
  const f = fixture(t, { send: async (_action, p) => {
    if (!w21Active) return;
    if (!isText(p)) throw mediaError();
    throw onebotResponseError({ status: 'failed', retcode: 200, wording: '身份验证失败，请你重新登录。(w21)' });
  } });
  await f.check();
  assert.equal(f.entry.pending.length, 1);
  assert.equal(f.entry.pending[0].textFallbackGroups, undefined);
  assert.deepEqual(f.health.at(-1).deliveryFailures, [{ groupId: '10003', kind: 'auth', retcode: 200 }]);
  assert.ok(f.entry.nextCheckAt > f.options.now());

  w21Active = false;
  assert.equal(f.service.resetSendingBackoff(), true);
  assert.ok(f.entry.nextCheckAt <= f.options.now());

  f.restart();
  const before = f.calls.length;
  await f.check();
  assert.equal(f.calls.length, before + 2);
  assert.ok(f.calls.slice(before).every(c => !isText(c.params)));
  assert.equal(f.service.state.entries[0].pending.length, 0);
  assert.equal(f.service.state.entries[0].sent, 1);
});

test('媒体拒收后文字兜底遇 1006514 网络连接异常：也不锁定降级文本', async t => {
  let netDown = true;
  const f = fixture(t, { send: async (_action, p) => {
    if (!netDown) return;
    if (!isText(p)) throw mediaError();
    throw onebotResponseError({ status: 'failed', retcode: 200, message: 'result: 1006514 errMsg: 网络连接异常!' });
  } });
  await f.check();
  assert.equal(f.entry.pending.length, 1);
  assert.equal(f.entry.pending[0].textFallbackGroups, undefined);
  assert.deepEqual(f.health.at(-1).deliveryFailures, [{ groupId: '10003', kind: 'rejected', retcode: 200 }]);

  netDown = false;
  f.service.resetSendingBackoff();
  f.restart();
  const before = f.calls.length;
  await f.check();
  assert.equal(f.calls.length, before + 2);
  assert.ok(f.calls.slice(before).every(c => !isText(c.params)));
  assert.equal(f.service.state.entries[0].pending.length, 0);
});
