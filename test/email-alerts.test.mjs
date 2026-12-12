import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EmailAlerts, smtpOptions } from '../src/email-alerts.mjs';
import { defaultConfig, publicConfig, validatePatch } from '../src/config.mjs';

const folder = t => { const dir = mkdtempSync(join(tmpdir(), 'qqbot-email-')); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };
const smtp = { emailAlertsEnabled: true, smtpHost: 'smtp.example.com', smtpPort: 465, smtpSecure: true, smtpUser: 'bot@example.com', smtpPassword: 'PRIVATE_SMTP_SECRET', emailAlertRecipient: 'admin@example.com' };
const event = { id: 'entry-1', name: '测试作者', type: 'bilibili', state: 'error', stage: 'reading', error: 'RSSHub 读取失败', warning: '', nextCheckAt: '2026-11-04T01:10:00.000Z' };

test('SMTP 配置校验、秘密字段隐藏和 TLS 选项正确', () => {
  assert.throws(() => validatePatch(defaultConfig(), { emailAlertsEnabled: true }), /完整填写/);
  assert.throws(() => validatePatch(defaultConfig(), { smtpHost: 'https://smtp.example.com' }), /不要包含协议/);
  assert.throws(() => validatePatch(defaultConfig(), { emailAlertRecipient: 'invalid' }), /邮箱格式/);
  const config = validatePatch(defaultConfig(), smtp);
  assert.equal(publicConfig(config).smtpPassword, undefined); assert.equal(publicConfig(config).smtpPasswordConfigured, true);
  assert.throws(() => validatePatch(config, { smtpHost: 'smtp.other.example' }), /重新填写授权码/);
  const secure = smtpOptions(config); assert.equal(secure.secure, true); assert.equal(secure.requireTLS, undefined); assert.equal(secure.tls.minVersion, 'TLSv1.2');
  const starttls = smtpOptions({ ...config, smtpSecure: false, smtpPort: 587 }); assert.equal(starttls.secure, false); assert.equal(starttls.requireTLS, true);
});

test('连续三次异常才通知，恢复也通知，同一故障未恢复时不重复提醒', async t => {
  const dir = folder(t), sent = []; let now = Date.parse('2026-11-04T01:00:00.000Z');
  const alerts = new EmailAlerts(dir, { config: { ...defaultConfig(), ...smtp } }, { sendMail: async mail => sent.push(mail), now: () => now }); t.after(() => alerts.close());
  await alerts.observe(event); await alerts.observe(event); assert.equal(sent.length, 0);
  await alerts.observe(event); assert.equal(sent.length, 1); assert.match(sent[0].subject, /异常告警/);
  await alerts.observe(event); assert.equal(sent.length, 1);
  now += 6 * 3600000 + 1; await alerts.observe(event); assert.equal(sent.length, 1);
  now += 24 * 3600000; await alerts.observe(event); assert.equal(sent.length, 1);
  for (let i = 0; i < 2; i++) await alerts.observe({ ...event, state: 'ok', error: '' });
  assert.equal(sent.length, 1);
  await alerts.observe({ ...event, state: 'ok', error: '' }); assert.equal(sent.length, 2); assert.match(sent[1].subject, /恢复通知/);
  await alerts.observe({ ...event, state: 'ok', error: '' }); assert.equal(sent.length, 2);
  const saved = JSON.parse(readFileSync(alerts.path, 'utf8')); assert.equal(Object.keys(saved.incidents).length, 0);
  assert.ok(!JSON.stringify(sent).includes('PRIVATE_SMTP_SECRET'));
});

test('SMTP 失败不记录已通知，后续可重试；并发健康事件不重复发信', async t => {
  const dir = folder(t); let calls = 0, release;
  const alerts = new EmailAlerts(dir, { config: { ...defaultConfig(), ...smtp } }, { sendMail: async () => {
    calls++; if (calls === 1) throw Object.assign(new Error('535 PRIVATE_SMTP_SECRET'), { code: 'EAUTH', responseCode: 535 });
    await new Promise(resolve => { release = resolve; });
  } }); t.after(() => alerts.close());
  await alerts.observe(event); await alerts.observe(event); await alerts.observe(event);
  assert.equal(alerts.status().activeIncidents, 0); assert.match(alerts.status().lastAlertError, /认证失败/); assert.ok(!alerts.status().lastAlertError.includes('PRIVATE_SMTP_SECRET'));
  const first = alerts.observe(event), second = alerts.observe(event); await new Promise(resolve => setImmediate(resolve)); release();
  await Promise.all([first, second]); assert.equal(calls, 2); assert.equal(alerts.incidents.size, 1);
});

test('重启后同一事件不重复告警，测试邮件不依赖告警开关且不修改事件', async t => {
  const dir = folder(t), sent = [], store = { config: { ...defaultConfig(), ...smtp } };
  const alerts = new EmailAlerts(dir, store, { sendMail: async mail => sent.push(mail) });
  for (let i = 0; i < 3; i++) await alerts.observe(event); assert.equal(sent.length, 1); alerts.close();
  const restored = new EmailAlerts(dir, store, { sendMail: async mail => sent.push(mail) }); t.after(() => restored.close());
  for (let i = 0; i < 3; i++) await restored.observe(event); assert.equal(sent.length, 1);
  store.config.emailAlertsEnabled = false;
  const result = await restored.testEmail(); assert.equal(result.ok, true); assert.equal(sent.length, 2); assert.match(sent[1].subject, /测试邮件/);
  assert.equal(restored.incidents.size, 1);
});

test('删除来源会清除事件，SMTP 错误不会泄露原始响应', async t => {
  const dir = folder(t), alerts = new EmailAlerts(dir, { config: { ...defaultConfig(), ...smtp } }, { sendMail: async () => { throw new Error('SMTP raw PRIVATE_SMTP_SECRET'); } }); t.after(() => alerts.close());
  await assert.rejects(alerts.testEmail(), error => error.status === 502 && !error.message.includes('PRIVATE_SMTP_SECRET'));
  alerts.incidents.set('entry-1', { signature: 'x', notifiedAt: new Date().toISOString() }); alerts.reset('entry-1');
  assert.equal(alerts.lastAlerts.size, 0); assert.equal(alerts.incidents.size, 0);
});

test('降级状态（如走备援通道）不触发异常告警，异常恢复到降级或正常后发送恢复通知', async t => {
  const dir = folder(t), sent = [];
  const alerts = new EmailAlerts(dir, { config: { ...defaultConfig(), ...smtp } }, { sendMail: async mail => sent.push(mail) }); t.after(() => alerts.close());
  const degraded = { ...event, state: 'degraded', error: '', stage: '', fallbacks: ['bilibili-official-dynamic'] };
  for (let i = 0; i < 5; i++) await alerts.observe(degraded);
  assert.equal(sent.length, 0);
  for (let i = 0; i < 3; i++) await alerts.observe(event);
  assert.equal(sent.length, 1); assert.match(sent[0].subject, /异常告警/);
  for (let i = 0; i < 3; i++) await alerts.observe(degraded);
  assert.equal(sent.length, 2);
  assert.match(sent[1].text, /备用通道可用/);
  assert.doesNotMatch(sent[1].text, /已恢复正常/); assert.match(sent[1].subject, /恢复通知/);
  await alerts.observe({ ...event, state: 'ok', error: '' });
  assert.equal(sent.length, 2);
});

function setup(t, options = {}) {
  const dir = folder(t), sent = [], store = { config: { ...defaultConfig(), ...smtp } };
  let now = Date.parse('2026-11-14T08:00:00Z');
  const alerts = new EmailAlerts(dir, store, { now: () => now, sendMail: async mail => sent.push(mail), ...options });
  t.after(() => alerts.close());
  return { dir, sent, store, alerts, advance: ms => { now += ms; } };
}
const repeat = async (alerts, snapshot, count = 3) => { for (let i = 0; i < count; i++) await alerts.observe(snapshot); };
const recovered = { ...event, state: 'ok', error: '', stage: '' };

test('错误、阶段和备用通道变化不重复告警；不同来源独立告警', async t => {
  const { alerts, sent, advance } = setup(t);
  await repeat(alerts, { ...event, stage: 'sending', deliveryFailures: [{ groupId: '123456789', kind: 'timeout', retcode: 100 }] });
  await repeat(alerts, { ...event, stage: 'sending', error: 'QQ 发送失败', fallbacks: ['changed'], deliveryFailures: [{ groupId: '123456789', kind: 'auth', retcode: 101 }] });
  assert.equal(sent.length, 1);
  await repeat(alerts, { ...event, id: 'another-source' });
  assert.equal(sent.length, 2);
  advance(6 * 3600000 - 1); await alerts.observe(event); assert.equal(sent.length, 2);
  advance(1); await alerts.observe(event); assert.equal(sent.length, 2);
});

test('投递失败邮件只显示安全标签、合法群号和 retcode，保留重试时间', async t => {
  const { alerts, sent } = setup(t);
  const secret = 'PRIVATE_UPSTREAM_BODY';
  const failures = [
    { groupId: '123456789', kind: 'media_transfer', retcode: 100 },
    { groupId: '123456789', kind: 'auth', retcode: -1 },
    { groupId: '123456789', kind: 'timeout' },
    { groupId: '123456789', kind: 'unknown_result' },
    { groupId: '123456789', kind: 'rejected' },
    { groupId: '123456789', kind: 'media_pending' },
    { groupId: `${secret}12345`, kind: `<${secret}>`, retcode: `${secret}999` },
    { groupId: { raw: secret }, kind: { raw: secret }, retcode: { raw: secret } }
  ];
  await repeat(alerts, { ...event, stage: 'sending', error: secret, warning: secret, deliveryFailures: failures });
  assert.equal(sent.length, 1);
  const body = sent[0].text;
  for (const label of ['媒体传输失败', '认证失败', '请求超时', '发送结果未知', '发送被拒绝', '媒体尚未就绪', '未知错误']) assert.match(body, new RegExp(label));
  assert.match(body, /失败群：123456789；错误类别：媒体传输失败；retcode：100/);
  assert.match(body, /失败群：123456789；错误类别：认证失败；retcode：-1/);
  assert.match(body, /失败群：未知群；错误类别：未知错误/);
  assert.match(body, /w21/);
  assert.match(body, /下次重试：2026-11-04 09:10（北京时间）/);
  assert.doesNotMatch(body, /PRIVATE_UPSTREAM_BODY|\[object Object\]/);
});

test('投递失败列表为空时仍显示来源读取错误', async t => {
  const { alerts, sent } = setup(t);
  await repeat(alerts, { ...event, deliveryFailures: [] });
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /错误：RSSHub 读取失败/);
  assert.match(sent[0].text, /下次重试：2026-11-04 09:10（北京时间）/);
});

test('抖音读取线路与北京时间重试显示在读取和混合失败邮件中，忽略不可信描述', async t => {
  const { alerts, sent } = setup(t);
  const secret = 'PRIVATE_UPSTREAM_BODY';
  const readChannels = [
    { channel: 'douyin', transport: 'official', ok: false, code: 'DOUYIN_VERIFY', error: secret },
    { channel: 'douyin', transport: 'rsshub', ok: false, code: 'UPSTREAM_HTTP', statusCode: 503, error: secret },
    { channel: secret, transport: secret, ok: false, code: secret, error: secret }
  ];
  await repeat(alerts, { ...event, id: 'douyin-read', type: 'douyin', readChannels, nextCheckAt: Date.parse('2026-11-04T01:10:00Z') });
  assert.match(sent[0].text, /读取线路：抖音官方：需要安全验证/);
  assert.match(sent[0].text, /读取线路：RSSHub 备用：上游请求失败，HTTP 503/);
  assert.match(sent[0].text, /下次重试：2026-11-04 09:10（北京时间）/);
  assert.doesNotMatch(sent[0].text, /PRIVATE_UPSTREAM_BODY/);
  await repeat(alerts, { ...event, id: 'douyin-mixed', type: 'douyin', stage: 'sending', readChannels,
    deliveryFailures: [{ groupId: '123456789', kind: 'timeout', retcode: null }] });
  assert.match(sent[1].text, /读取线路：抖音官方：需要安全验证/);
  assert.match(sent[1].text, /失败群：123456789；错误类别：请求超时/);
  assert.doesNotMatch(sent[1].text, /PRIVATE_UPSTREAM_BODY/);
});

test('短暂恢复不会发恢复邮件；稳定恢复、再故障及重启仍保留冷却', async t => {
  const { alerts, sent, store, dir, advance } = setup(t);
  await repeat(alerts, event);
  await repeat(alerts, recovered, 2); assert.equal(sent.length, 1);
  await repeat(alerts, event); assert.equal(sent.length, 1);
  await repeat(alerts, recovered); assert.equal(sent.length, 2);
  assert.equal(alerts.status().activeIncidents, 0);
  alerts.close();
  const restored = new EmailAlerts(dir, store, { sendMail: async mail => sent.push(mail), now: alerts.now }); t.after(() => restored.close());
  await repeat(restored, { ...event, error: 'changed' }); assert.equal(sent.length, 2);
  await repeat(restored, recovered); assert.equal(sent.length, 2); // No recovery for a suppressed alert.
  advance(6 * 3600000); await repeat(restored, recovered); assert.equal(sent.length, 2);
  await repeat(restored, { ...event, error: 'new incident' }); assert.equal(sent.length, 3);
  advance(24 * 3600000); await repeat(restored, event); assert.equal(sent.length, 3);
});

test('故障及恢复计数跨重启保存，旧版告警文件兼容且错误变化不重复发信', async t => {
  const { alerts, sent, store, dir } = setup(t);
  await repeat(alerts, event, 2); alerts.close();
  const second = new EmailAlerts(dir, store, { sendMail: async mail => sent.push(mail), now: alerts.now });
  await second.observe(event); assert.equal(sent.length, 1);
  await repeat(second, recovered, 2); second.close();
  const third = new EmailAlerts(dir, store, { sendMail: async mail => sent.push(mail), now: alerts.now });
  await third.observe(recovered); assert.equal(sent.length, 2); third.close();
  writeFileSync(join(dir, 'email-alerts.json'), JSON.stringify({ version: 1, incidents: { [event.id]: { notifiedAt: new Date(alerts.now()).toISOString(), signature: 'old' } } }));
  const legacy = new EmailAlerts(dir, store, { sendMail: async mail => sent.push(mail), now: alerts.now }); t.after(() => legacy.close());
  await repeat(legacy, { ...event, error: 'new message' }); assert.equal(sent.length, 2);
  await repeat(legacy, recovered); assert.equal(sent.length, 3);
  assert.equal(JSON.parse(readFileSync(legacy.path, 'utf8')).version, 3);
});

test('分阶段连续失败独立计数，同平台同错误在两分钟内合并邮件', async t => {
  const { alerts, sent, advance } = setup(t);
  const dimensional = (id, state = 'error') => ({ id, name: `作者${id}`, type: 'douyin',
    dimensions: { reading: { state, error: '上游连接失败 PRIVATE_COOKIE' }, sending: { state: 'blocked' } } });
  await repeat(alerts, dimensional('one'));
  assert.equal(sent.length, 0); assert.equal(alerts.queue.length, 1);
  advance(60000); await repeat(alerts, dimensional('two'));
  assert.equal(alerts.queue.length, 2);
  advance(60000); await alerts.flush();
  assert.equal(sent.length, 1);
  assert.match(sent[0].subject, /2 个来源/);
  assert.match(sent[0].text, /作者one/); assert.match(sent[0].text, /作者two/);
  assert.doesNotMatch(JSON.stringify(sent) + readFileSync(alerts.path, 'utf8'), /PRIVATE_COOKIE/);
  assert.equal(alerts.status().activeIncidents, 2);
  await repeat(alerts, dimensional('one', 'ok'));
  assert.equal(alerts.queue.length, 1);
  advance(120000); await alerts.flush();
  assert.equal(sent.length, 2); assert.match(sent[1].subject, /恢复通知/);
  assert.equal(alerts.status().activeIncidents, 1);
});

test('聚合告警在同一故障恢复前不按冷却周期重发', async t => {
  const { alerts, sent, advance } = setup(t);
  const failure = { ...event, dimensions: { reading: { state: 'error', error: '网络超时' } } };
  await repeat(alerts, failure); advance(120000); await alerts.flush();
  assert.equal(sent.length, 1);
  for (const interval of [6 * 3600000, 24 * 3600000]) {
    advance(interval); await repeat(alerts, failure); await alerts.flush();
    assert.equal(sent.length, 1); assert.equal(alerts.queue.length, 0);
  }
});

test('待聚合邮件跨重启继续、SMTP 失败重试、来源删除丢弃过期事件', async t => {
  const { alerts, sent, store, dir, advance } = setup(t);
  const snapshot = { ...event, dimensions: { reading: { state: 'error', error: 'timeout PRIVATE_SECRET' } } };
  await repeat(alerts, snapshot); assert.equal(sent.length, 0); alerts.close();
  let attempts = 0;
  const resumed = new EmailAlerts(dir, store, { now: alerts.now, sendMail: async mail => { attempts++; if (attempts === 1) throw new Error('PRIVATE_SMTP_SECRET'); sent.push(mail); } }); t.after(() => resumed.close());
  advance(120000); await resumed.flush(); assert.equal(attempts, 1); assert.equal(sent.length, 0);
  assert.equal(resumed.queue.length, 1); assert.match(resumed.status().lastAlertError, /邮件发送失败/);
  advance(60000); await resumed.flush(); assert.equal(sent.length, 1);
  await repeat(resumed, { ...snapshot, id: 'removed' }); resumed.reset('removed');
  advance(120000); await resumed.flush(); assert.equal(sent.length, 1);
});

test('旧版单来源事件迁入对应阶段，未知状态不清除已告警阶段', async t => {
  const { alerts, sent, dir, store } = setup(t);
  alerts.close();
  writeFileSync(join(dir, 'email-alerts.json'), JSON.stringify({ version: 2,
    incidents: { [event.id]: { failures: 3, successes: 0, notifiedAt: new Date(alerts.now()).toISOString() } },
    lastAlerts: { [event.id]: new Date(alerts.now()).toISOString() } }));
  const restored = new EmailAlerts(dir, store, { now: alerts.now, sendMail: async mail => sent.push(mail), aggregationMs: 0 }); t.after(() => restored.close());
  const snapshot = { ...event, legacyStage: 'sending', stage: 'sending', dimensions: { reading: { state: 'ok' }, sending: { state: 'blocked' } } };
  await restored.observe(snapshot);
  assert.equal(restored.incidents.has(event.id), false);
  assert.equal(restored.incidents.has(`${event.id}::sending`), true);
  assert.equal(restored.status().activeIncidents, 1);
  assert.equal(sent.length, 0);
});

test('聚合发送期间状态留在磁盘，删除来源后迟到的 SMTP 完成不复活事件', async t => {
  let release; const { alerts, advance, dir } = setup(t, { sendMail: async () => new Promise(resolve => { release = resolve; }) });
  const snapshot = { ...event, dimensions: { reading: { state: 'error', error: '网络超时' } } };
  await repeat(alerts, snapshot); advance(120000);
  const sending = alerts.flush(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(JSON.parse(readFileSync(alerts.path, 'utf8')).queue.length, 1);
  alerts.reset(event.id); const saved = readFileSync(alerts.path, 'utf8');
  release(); await sending;
  assert.equal(alerts.queue.length, 0); assert.equal(alerts.incidents.size, 0);
  assert.equal(readFileSync(alerts.path, 'utf8'), saved);
});

test('SMTP 延迟期间的成功检查保留，已发出的告警仍可确认恢复', async t => {
  let release;
  const delivered = [];
  const { alerts, advance } = setup(t, { sendMail: async mail => {
    delivered.push(mail);
    if (delivered.length === 1) await new Promise(resolve => { release = resolve; });
  } });
  const failure = { ...event, dimensions: { reading: { state: 'error', error: '网络超时' } } };
  const healthy = { ...event, dimensions: { reading: { state: 'ok' } } };
  await repeat(alerts, failure); advance(120000);
  const sending = alerts.flush(); await new Promise(resolve => setImmediate(resolve));
  await alerts.observe(healthy);
  release(); await sending;
  assert.equal(alerts.status().activeIncidents, 1);
  await repeat(alerts, healthy, 2); advance(120000); await alerts.flush();
  assert.equal(delivered.length, 2);
  assert.match(delivered[1].subject, /恢复通知/);
  assert.equal(alerts.status().activeIncidents, 0);
});

test('B 站读取线路按安全字段展示，聚合恢复明确标记仅备用可用', async t => {
  const { alerts, sent, advance } = setup(t);
  const failed = { ...event, type: 'bilibili', dimensions: { reading: { state: 'error', readChannels: [
    { channel: 'video', transport: 'rsshub', ok: false, statusCode: 503, error: 'COOKIE PRIVATE_SECRET' },
    { channel: 'dynamic', transport: 'official', ok: true }
  ] } } };
  await repeat(alerts, failed); advance(120000); await alerts.flush();
  assert.match(sent[0].text, /B 站投稿 RSSHub：失败，HTTP 503/);
  assert.doesNotMatch(sent[0].text, /PRIVATE_SECRET/);
  const recovered = { ...failed, dimensions: { reading: { state: 'degraded', fallbacks: ['official'] } } };
  await repeat(alerts, recovered); advance(120000); await alerts.flush();
  assert.match(sent[1].text, /仅备用线路可用/);
});

test('关闭通知时不调用 SMTP、不校验配置、不推进状态；测试邮件仍可发送', async t => {
  const { alerts, sent, store } = setup(t);
  await repeat(alerts, event);
  store.config.emailAlertsEnabled = false;
  await repeat(alerts, recovered); await repeat(alerts, { ...event, error: 'changed' });
  assert.equal(sent.length, 1); assert.equal(alerts.status().lastAlertError, '');
  assert.equal(alerts.incidents.get(event.id).successes, 0);
  await alerts.testEmail(); assert.equal(sent.length, 2);
  store.config.smtpPassword = ''; await repeat(alerts, event);
  assert.equal(alerts.status().lastAlertError, '');
});

test('并发恢复事件串行处理，只发一次恢复；队列中的事件遵守关闭开关', async t => {
  const sent = []; let release;
  const { alerts, store } = setup(t, { sendMail: async mail => { sent.push(mail); if (sent.length === 1) await new Promise(resolve => { release = resolve; }); } });
  const failure = repeat(alerts, event);
  await new Promise(resolve => setImmediate(resolve));
  const queued = Promise.all(Array.from({ length: 8 }, () => alerts.observe(recovered)));
  release(); await failure; await queued;
  assert.equal(sent.length, 2); assert.match(sent[1].subject, /恢复通知/);
  const blocked = alerts.observe(event); store.config.emailAlertsEnabled = false;
  await blocked; assert.equal(alerts.incidents.size, 0);
});

test('同次检查的重复及乱序事件不累计连续次数，未知状态不作为恢复', async t => {
  const { alerts, sent } = setup(t);
  const at = index => new Date(Date.parse('2026-11-14T08:00:00Z') + index * 60000).toISOString();
  await Promise.all(Array.from({ length: 6 }, () => alerts.observe({ ...event, checkedAt: at(0) })));
  assert.equal(sent.length, 0);
  await alerts.observe({ ...event, checkedAt: at(1) }); await alerts.observe({ ...event, checkedAt: at(2) });
  assert.equal(sent.length, 1);
  await alerts.observe({ ...recovered, checkedAt: at(1) }); // Stale success.
  await repeat(alerts, { ...recovered, state: 'unknown', checkedAt: at(3) });
  await alerts.observe({ ...recovered, checkedAt: at(4) }); await alerts.observe({ ...recovered, checkedAt: at(5) });
  assert.equal(sent.length, 1);
  await alerts.observe({ ...recovered, checkedAt: at(6) }); assert.equal(sent.length, 2);
});

test('恢复发送失败可以重试，未成功发送不清除故障和冷却时间', async t => {
  let fail = true; const sent = [];
  const { alerts } = setup(t, { sendMail: async mail => { if (/恢复/.test(mail.subject) && fail) throw new Error('SMTP failure'); sent.push(mail); } });
  await repeat(alerts, event); const notified = alerts.lastAlerts.get(event.id);
  await repeat(alerts, recovered); assert.equal(sent.length, 1); assert.equal(alerts.status().activeIncidents, 1);
  fail = false; await alerts.observe(recovered); assert.equal(sent.length, 2);
  assert.equal(alerts.lastAlerts.get(event.id), notified); assert.equal(alerts.status().activeIncidents, 0);
});

test('异常正文区分来源读取、媒体准备、QQ 发送；降级恢复不宣称正常', async t => {
  const { alerts, sent } = setup(t);
  for (const [stage, label] of [['reading', '来源读取'], ['preparing', '媒体准备'], ['sending', 'QQ 发送']]) {
    await repeat(alerts, { ...event, id: stage, stage });
    assert.match(sent.at(-1).text, new RegExp(`${label}连续异常`));
  }
  await repeat(alerts, { ...recovered, id: 'sending', state: 'degraded', warning: '部分媒体不可用' });
  assert.match(sent.at(-1).text, /仍存在降级或警告/); assert.doesNotMatch(sent.at(-1).text, /已恢复正常/);
});

test('发送期间删除来源或关闭实例，旧发送完成后不恢复已清除记录或写入磁盘', async t => {
  for (const action of ['reset', 'close']) {
    let release;
    const { alerts, dir } = setup(t, { sendMail: async () => new Promise(resolve => { release = resolve; }) });
    const pending = repeat(alerts, event);
    await new Promise(resolve => setImmediate(resolve));
    if (action === 'reset') alerts.reset(event.id); else alerts.close();
    const saved = readFileSync(join(dir, 'email-alerts.json'), 'utf8');
    release(); await pending;
    assert.equal(alerts.lastAlerts.size, 0); assert.equal(alerts.status().activeIncidents, 0);
    assert.equal(readFileSync(join(dir, 'email-alerts.json'), 'utf8'), saved);
    if (action === 'reset') assert.equal(alerts.incidents.size, 0);
  }
});
