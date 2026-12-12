import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { HealthPlannerStore } from '../src/health-planner/store.mjs';
import { HealthPlannerService } from '../src/health-planner/service.mjs';
import { normalizeWatchDay } from '../src/health-planner/watch-day.mjs';
import { HealthPlannerCommands, parseHealthCommand } from '../src/health-planner/commands.mjs';

function setup(t, overrides = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'watch-report-push-'));
  const clock = { time: Date.parse('2026-03-10T12:29:00+08:00') };
  const now = () => clock.time;
  const store = new HealthPlannerStore(directory, { now });
  const configStore = { config: { enabled: true, deepseekKey: 'dummy', allowedPrivateUsers: ['12345', '23456'] } };
  const calls = [];
  const prompts = [];
  const renders = [];
  const onebot = async (action, params) => { calls.push({ action, params }); };
  const options = { now, onebot,
    askModel: async opts => {
      prompts.push(opts);
      return JSON.stringify({ advice: [{ topic: 'activity', title: '活动记录', text: '结合当天的精神状态安排活动。' }] });
    },
    cardRenderer: { available: true, renderHtmlToPng: async card => {
      renders.push(card);
      return Buffer.from('example-png');
    } },
    ...overrides
  };
  const service = new HealthPlannerService(store, configStore, options);
  const commands = new HealthPlannerCommands(configStore, service, { onebot, now });
  const configure = async (args, type = 'private') => {
    const event = { user_id: '12345', group_id: '33333', message_type: type, message: '/健康 日报 ' + args };
    await commands.execute(event, parseHealthCommand(event));
  };
  const upload = (id, date, value = 101) => {
    store.ensureUser(id);
    const start = date + 'T08:00:00-04:00';
    store.watchDays.put(id, normalizeWatchDay({ schemaVersion: 1, date, timeZone: 'America/New_York',
      collectedAt: new Date(clock.time).toISOString(), metrics: { stepCount: { unit: 'count',
        samples: [{ value, start, end: start, source: 'Private Watch Name' }] } } }));
  };
  t.after(() => { service.close(); store.watchDays.close(); rmSync(directory, { recursive: true, force: true }); });
  return { service, commands, store, configStore, clock, calls, prompts, renders, options, directory, configure, upload };
}

function reportEvent(messageId, messageType = 'private', userId = '12345') {
  return { post_type: 'message', message_type: messageType, self_id: '99999',
    user_id: userId, group_id: '33333', message_id: messageId,
    sender: { nickname: '测试用户' }, message: '/健康 日报 立即分析' };
}

test('日报订阅支持无饮食档案用户，只在时间到且昨日上传后私聊一次，重启保持去重', async t => {
  const app = setup(t);
  await app.configure('开启');
  const user = app.store.getUser('12345');
  assert.equal(user.push.watchReport, true);
  assert.equal(user.profile, null);
  app.store.updateUserPush('12345', { channel: 'group', targetGroupId: '33333', enabled: false });
  app.upload('12345', '2026-03-08', 98);
  app.upload('23456', '2026-03-09', 999);
  app.calls.length = 0;
  await app.service.tick();
  app.clock.time += 60_000;
  await app.service.tick();
  assert.equal(app.prompts.length, 0);
  app.clock.time += 3_600_000;
  app.upload('12345', '2026-03-09');
  await Promise.all([app.service.tick(), app.service.tick()]);
  assert.equal(app.calls.length, 1);
  assert.equal(app.calls[0].action, 'send_private_msg');
  assert.equal(app.calls[0].params.user_id, '12345');
  assert.equal(app.calls[0].params.message[0].type, 'image');
  assert.equal(app.prompts.length, 1);
  assert.doesNotMatch(JSON.stringify(app.prompts), /Private Watch Name|12345|999/);
  assert.match(app.renders[0].html, /活动记录/);
  const reload = new HealthPlannerStore(app.directory, { now: app.options.now });
  const rebooted = new HealthPlannerService(reload, app.configStore, app.options);
  try { await rebooted.tick(); } finally { rebooted.close(); reload.watchDays.close(); }
  assert.equal(app.calls.length, 1);
});

test('关订阅或关全局时段后停止；模型期间撤销授权会阻止发送', async t => {
  let app;
  app = setup(t, { askModel: async () => {
    app.store.updateUserPush('12345', { watchReport: false });
    return '';
  } });
  await app.configure('开启');
  app.upload('12345', '2026-03-09');
  app.calls.length = 0;
  app.clock.time += 60_000;
  app.store.configure({ pushSlots: { watchReport: '' } });
  await app.service.tick();
  assert.equal(app.store.getUser('12345').push.watchReport, true);
  app.store.configure({ pushSlots: { watchReport: '12:30' } });
  await app.service.tick();
  assert.equal(app.store.getUser('12345').push.watchReport, false);
  assert.equal(app.calls.length, 0);
  assert.equal(app.renders.length, 0);
});

test('模型失效和图片渲染失败时私聊文字；发送结果不确定时避免重复发送', async t => {
  const deliveries = [];
  const app = setup(t, { askModel: async () => 'not json',
    cardRenderer: { available: true, renderHtmlToPng: async () => { throw Error('chromium'); } },
    onebot: async (action, params) => {
      deliveries.push({ action, params });
      throw Object.assign(Error('timeout'), { code: 'ONEBOT_FAILURE', errorKind: 'timeout' });
    }
  });
  await app.configure('开启');
  app.upload('12345', '2026-03-09');
  app.clock.time += 60_000;
  await app.service.tick();
  app.clock.time += 16 * 60_000;
  await app.service.tick();
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].action, 'send_private_msg');
  assert.match(deliveries[0].params.message[0].data.text, /101 步/);
  assert.match(deliveries[0].params.message[0].data.text, /参考建议/);
});

test('明确未送达时限频重试并重用同次上传的建议，图片传输失败时私聊文字', async t => {
  const deliveries = [];
  const app = setup(t, { onebot: async (action, params) => {
    deliveries.push({ action, params });
    if (deliveries.length <= 2) throw Object.assign(Error('QQ'), {
      code: 'ONEBOT_FAILURE', errorKind: deliveries.length === 1 ? 'unreachable' : 'media_transfer'
    });
  } });
  await app.configure('开启');
  app.upload('12345', '2026-03-09');
  app.clock.time += 60_000;
  await app.service.tick();
  await app.service.tick();
  assert.equal(deliveries.length, 1);
  app.clock.time += 15 * 60_000;
  await app.service.tick();
  await app.service.tick();
  assert.equal(app.prompts.length, 1);
  assert.deepEqual(deliveries.map(x => x.params.message[0].type), ['image', 'image', 'text']);
  assert.ok(deliveries.every(x => x.action === 'send_private_msg' && x.params.user_id === '12345'));
});

test('群聊不能订阅或查询私密状态，插件暂停期间也可以退订', async t => {
  const app = setup(t);
  app.configStore.config.allowedGroups = [{ id: '33333', ds: true }];
  await app.configure('开启', 'group');
  assert.equal(app.store.getUser('12345'), null);
  await app.configure('开启');
  await app.configure('状态', 'group');
  assert.doesNotMatch(app.calls.at(-1).params.message.map(m => m.data.text).join(''), /已开启/);
  app.store.configure({ enabled: false });
  await app.configure('关闭');
  assert.equal(app.store.getUser('12345').push.watchReport, false);
});

test('北京跨日后按用户所在地的昨天选数据，调早推送时段也不重发同一日报', async t => {
  const app = setup(t);
  await app.configure('开启');
  app.upload('12345', '2026-03-08', 87);
  app.upload('12345', '2026-03-09', 203);
  app.clock.time = Date.parse('2026-03-10T23:00:00+08:00');
  app.calls.length = 0;
  await app.service.tick();
  assert.equal(app.calls.length, 1);
  assert.match(app.renders[0].html, /203 步/);
  app.store.configure({ pushSlots: { watchReport: '00:01' } });
  app.clock.time = Date.parse('2026-03-11T00:01:00+08:00');
  await app.service.tick();
  assert.equal(app.calls.length, 1);
  assert.equal(app.prompts.length, 1);
});

test('立即分析走私聊消息入口：无需订阅或等候时段，只读取发起者当地昨日上传', async t => {
  const app = setup(t);
  app.upload('12345', '2026-03-08', 88);
  app.upload('12345', '2026-03-09', 203);
  app.upload('23456', '2026-03-09', 999);
  assert.notEqual(app.store.getUser('12345').push.watchReport, true);
  const accepted = app.commands.receive(reportEvent(101));
  assert.equal(accepted?.accepted, true);
  await Promise.all([...app.commands.jobs]);
  assert.equal(app.calls.length, 1);
  assert.equal(app.calls[0].action, 'send_private_msg');
  assert.equal(app.calls[0].params.user_id, '12345');
  assert.equal(app.calls[0].params.message[0].type, 'image');
  assert.match(app.renders[0].html, /203 步/);
  assert.doesNotMatch(app.renders[0].html, /999 步/);
  assert.equal(app.prompts.length, 1);
  assert.doesNotMatch(JSON.stringify(app.prompts), /Private Watch Name|12345|999/);
});

test('重复主动分析可重新生成，同时不领取定时日报额度', async t => {
  const app = setup(t);
  await app.configure('开启');
  app.upload('12345', '2026-03-09', 201);
  app.calls.length = 0;
  await app.service.requestWatchReport('12345');
  await app.service.requestWatchReport('12345');
  assert.equal(app.calls.length, 2);
  assert.equal(app.prompts.length, 2);
  assert.equal(Object.keys(app.store.getUser('12345').pushedSlots || {}).length, 0);
  app.clock.time += 60_000;
  await app.service.tick();
  assert.equal(app.calls.length, 3);
  assert.equal(app.prompts.length, 3);
  assert.equal(app.calls[2].params.user_id, '12345');
});

test('无昨日数据、群内和未授权请求都不调用模型；图片传输失败回退私聊文字', async t => {
  const deliveries = [];
  const app = setup(t, { onebot: async (action, params) => {
    deliveries.push({ action, params });
    if (params.message?.[0]?.type === 'image') throw Object.assign(Error('media'), {
      code: 'ONEBOT_FAILURE', errorKind: 'media_transfer'
    });
  } });
  assert.equal(app.commands.receive(reportEvent(201, 'private', '88888'))?.ignored, 'health_planner_unauthorized');
  app.configStore.config.allowedGroups = [{ id: '33333', ds: true }];
  assert.equal(app.commands.receive(reportEvent(202, 'group'))?.accepted, true);
  await Promise.all([...app.commands.jobs]);
  assert.equal(await app.service.requestWatchReport('12345'), 'missing');
  assert.equal(app.prompts.length, 0);
  app.upload('12345', '2026-03-08', 88);
  assert.equal(await app.service.requestWatchReport('12345'), 'missing');
  assert.equal(app.prompts.length, 0);
  app.upload('12345', '2026-03-09', 201);
  assert.equal(await app.service.requestWatchReport('12345'), 'sent');
  assert.equal(app.prompts.length, 1);
  assert.deepEqual(deliveries.slice(-2).map(x => x.params.message[0].type), ['image', 'text']);
  assert.ok(deliveries.slice(-2).every(x => x.action === 'send_private_msg' && x.params.user_id === '12345'));
  assert.match(deliveries.at(-1).params.message[0].data.text, /201 步/);
});

test('立即分析支持别名、并发防重与插件暂停拦截，缺昨日数据时附带最近上传提示', async t => {
  let releaseModel;
  const gate = new Promise(resolve => { releaseModel = resolve; });
  let modelCalls = 0;
  const app = setup(t, {
    askModel: async () => {
      modelCalls++;
      if (modelCalls === 1) await gate;
      return JSON.stringify({ advice: [{ topic: 'activity', title: '步数达标', text: '保持节奏。' }] });
    }
  });
  app.upload('12345', '2026-03-08', 88);
  app.commands.receive({ ...reportEvent(301), message: '/健康 日报 分析' });
  await Promise.all([...app.commands.jobs]);
  assert.match(app.calls.at(-1).params.message[0].data.text, /2026-03-08/);
  app.calls.length = 0;

  app.clock.time += 2000;
  app.upload('12345', '2026-03-09', 260);
  const first = app.commands.receive({ ...reportEvent(302), message: '/健康 日报 立即获取' });
  assert.equal(first?.accepted, true);
  // 首次仍在等待模型时，服务层与命令执行入口并发再次请求应拦截返回 busy 并给出稍候提示
  await Promise.resolve();
  assert.equal(await app.service.requestWatchReport('12345'), 'busy');
  const concurrentEvent = { ...reportEvent(303), message: '/健康 日报 分析' };
  await app.commands.execute(concurrentEvent, parseHealthCommand(concurrentEvent));
  assert.equal(modelCalls, 1);
  assert.equal(app.calls.length, 1);
  assert.match(app.calls[0].params.message[0].data.text, /正在为你生成/);

  releaseModel();
  await Promise.all([...app.commands.jobs]);
  assert.equal(app.calls.length, 2);
  assert.equal(app.calls[1].params.message[0].type, 'image');

  // 插件暂停后拒绝手动分析，且不调用模型
  app.service.configure({ enabled: false });
  assert.equal(await app.service.requestWatchReport('12345'), 'unavailable');
  assert.equal(modelCalls, 1);
});
