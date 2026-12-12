import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultConfig } from '../src/config.mjs';
import { SubscriptionService } from '../src/subscriptions/service.mjs';
import { onebotRequestError } from '../src/onebot-errors.mjs';

const post = id => ({ id, title: id, summary: '摘要', link: `https://example.com/${id}`, publishedAt: '2026-11-21T00:00:00Z' });
function fixture(t, groups = ['10003']) {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-outage-'));
  const store = { config: { ...defaultConfig(), enabled: true, allowedGroups: ['10003', '10005'] } };
  let clock = Date.parse('2026-11-21T01:00:00Z');
  let delivery = 'ready', reads = 0;
  const sent = [], health = [];
  const options = {
    now: () => clock,
    qqDeliveryState: () => delivery,
    fetchFeed: async () => { reads++; return { title: '源', items: [] }; },
    prepareMessage: async () => ({ parts: [{ key: 'main', message: [{ type: 'text', data: { text: '更新' } }] }] }),
    onebot: async (action, params) => { sent.push({ action, params }); },
    onHealthChange: snapshot => health.push(snapshot),
  };
  let service = new SubscriptionService(dir, store, options);
  service.configure({ enabled: true });
  service.upsert({ name: '测试', type: 'github', source: 'owner/repo', groups });
  const entry = service.state.entries[0];
  entry.initializedAt = new Date(clock).toISOString();
  const queue = (...ids) => { entry.pending = ids.map(id => ({ ...post(id), groups: [...groups], delivered: [], queuedAt: clock })); service.save(); };
  t.after(() => { service.close(); rmSync(dir, { recursive: true, force: true }); });
  return { entry, sent, health, options, queue, reads: () => reads, setDelivery: value => { delivery = value; }, advance: ms => { clock += ms; },
    get service() { return service; }, restart() { service.close(); service = new SubscriptionService(dir, store, options); return service; } };
}

test('已确认全局 QQ 中断时仍读源并保留待发进度，恢复核验每轮只发一个', async t => {
  const f = fixture(t, ['10003', '10005']);
  f.queue('a', 'b'); f.setDelivery('blocked');
  await f.service.check(f.entry.id);
  assert.equal(f.reads(), 1); assert.equal(f.sent.length, 0);
  assert.equal(f.entry.pending.length, 2);
  assert.equal(f.health.at(-1).dimensions.reading.state, 'ok');
  assert.equal(f.health.at(-1).dimensions.sending.state, 'blocked');
  assert.equal(f.service.status().entries[0].deliveryState, 'blocked');
  f.setDelivery('verify'); await f.service.check(f.entry.id);
  assert.equal(f.sent.length, 1);
  assert.deepEqual(f.entry.pending[0].delivered, ['10003']);
  await f.service.check(f.entry.id);
  assert.equal(f.sent.length, 1, 'immediate manual checks respect the verification throttle');
  f.advance(61000); await f.service.check(f.entry.id);
  assert.equal(f.sent.length, 2);
  f.setDelivery('ready'); f.restart(); await f.service.check(f.entry.id);
  assert.equal(f.sent.length, 4);
  assert.equal(f.service.state.entries[0].pending.length, 0);
  assert.deepEqual(f.sent.map(call => call.params.group_id), ['10003', '10005', '10003', '10005']);
});

test('未确认结果不充当核验探针，同群待发项跨重启保留', async t => {
  const f = fixture(t);
  f.queue('a');
  f.options.onebot = async () => { f.sent.push('attempt'); throw onebotRequestError(new Error('请求超时')); };
  f.service.onebot = f.options.onebot;
  await f.service.check(f.entry.id);
  assert.equal(f.entry.pending.length, 1);
  assert.deepEqual(f.entry.pending[0].uncertainParts['10003'], ['main']);
  f.setDelivery('verify'); f.restart(); await f.service.check(f.entry.id);
  assert.equal(f.sent.length, 1);
  assert.equal(f.health.at(-1).dimensions.sending.state, 'blocked');
  f.setDelivery('ready'); f.service.onebot = async () => { f.sent.push('retry'); };
  await f.service.check(f.entry.id);
  assert.equal(f.sent.length, 2);
  assert.equal(f.service.state.entries[0].pending.length, 0);
});

test('明确 QQ 身份失效只短路本轮后续发送，另一来源仍读取', async t => {
  const f = fixture(t);
  f.queue('a', 'b');
  f.service.upsert({ name: '另一个源', type: 'github', source: 'owner/other', groups: ['10003'] });
  const other = f.service.state.entries.at(-1);
  other.initializedAt = f.entry.initializedAt;
  other.pending = [{ ...post('c'), groups: ['10003'], delivered: [], queuedAt: f.options.now() }];
  f.service.onebot = async () => { f.sent.push('attempt'); throw Object.assign(new Error('失效'), { qqAuthInvalid: true }); };
  await f.service.check();
  assert.equal(f.sent.length, 1);
  assert.equal(f.reads(), 2);
  assert.equal(f.entry.pending.length, 2);
  assert.equal(other.pending.length, 1);
  assert.equal(f.entry.failures, 0);
  assert.equal(other.failures, 0);
  assert.ok(f.health.every(snapshot => snapshot.dimensions.sending.state === 'blocked'));
});

test('全局暂停期间按时读取，恢复后自动发送仍遵守未知结果的原退避', async t => {
  const f = fixture(t);
  f.queue('a');
  f.entry.failures = 3;
  f.service.onebot = async () => { f.sent.push('attempt'); throw onebotRequestError(new Error('上游请求超时')); };
  await f.service.check(f.entry.id);
  const retryAt = f.entry.nextCheckAt;

  f.setDelivery('blocked'); f.advance(10 * 60000);
  await f.service.check();
  assert.equal(f.reads(), 2);
  assert.equal(f.sent.length, 1);
  f.setDelivery('ready'); f.advance(10 * 60000);
  f.service.onebot = async () => { f.sent.push('confirmed'); };
  await f.service.check();
  assert.equal(f.sent.length, 1);

  f.advance(retryAt - f.options.now());
  await f.service.check();
  assert.deepEqual(f.sent, ['attempt', 'confirmed']);
  assert.equal(f.entry.pending.length, 0);
});

test('QQ 重登跳过积压、部分已发和延迟读取的旧公告，首轮仍发送登录后发布的新公告', async t => {
  const f = fixture(t, ['10003', '10005']);
  f.queue('half');
  f.entry.pending[0].delivered = ['10003'];
  f.entry.pending[0].sentParts = { '10005': ['card'] };
  f.service.noteQqOffline();
  f.service.fetchFeed = async () => ({ items: [post('offline')] });
  await f.service.check(f.entry.id);
  assert.equal(f.sent.length, 0);
  f.advance(60000);
  f.restart().resumeAfterQqLogin();
  const at = f.options.now();
  f.advance(60000);
  const current = { ...post('new'), publishedAt: new Date(at + 1000).toISOString() };
  const noDate = { ...post('undated'), publishedAt: '' };
  f.options.fetchFeed = async () => ({ items: [current, post('late'), noDate, post('half')] });
  const send = async (_a, p) => f.sent.push(p.message[0].data.text);
  f.options.onebot = send;
  f.options.prepareMessage = async (_e, item) => ({ message: [{ type: 'text', data: { text: item.id } }] });
  f.restart().resumeAfterQqLogin();
  await f.service.check(f.entry.id);
  assert.deepEqual(f.sent, ['new', 'new']);
  f.service.fetchFeed = async () => ({ items: [{ ...noDate, id: 'next' }, noDate, post('another-old-id')] });
  await f.service.check(f.entry.id);
  assert.deepEqual(f.sent, ['new', 'new', 'next', 'next']);
});

test('回连时取消准备中的旧媒体，读取来源失败也不会重新投递积压', async t => {
  const f = fixture(t);
  f.queue('old');
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  f.service.prepareMessage = async () => { entered.resolve(); await resume.promise; return { message: [] }; };
  const check = f.service.check(f.entry.id);
  await entered.promise;
  f.service.noteQqOffline(); f.service.resumeAfterQqLogin();
  resume.resolve(); await check;
  f.service.fetchFeed = async () => { throw Error('offline'); };
  await f.service.check(f.entry.id);
  assert.equal(f.sent.length, 0);
  assert.equal(f.entry.pending.length, 0);
  assert.equal(f.entry.lastReadFailed, true);
});
