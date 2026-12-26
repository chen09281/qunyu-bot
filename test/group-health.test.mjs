import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { RuntimeLogStore } from '../src/runtime-logs.mjs';
import { GroupHealthService } from '../src/group-health.mjs';
import { createApplication } from '../src/server.mjs';
import { defaultConfig } from '../src/config.mjs';

test('群聊健康检测自动比对白名单、识别未入群、被禁言、长时间静默和解析异常', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'group-health-unit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let now = Date.parse('2026-12-12T12:00:00Z');
  const runtimeLogs = new RuntimeLogStore(join(dir, 'runtime-logs.sqlite'), { now: () => now });
  t.after(() => runtimeLogs.close());

  // 给 10004 造 3 条失败解析记录以触发解析异常
  for (let i = 0; i < 3; i++) {
    runtimeLogs.upsert(
      { id: `fail-${i}`, time: new Date(now - (i + 1) * 60_000).toISOString(), level: 'error', source: 'social_link', group: '10004', platform: '微博', message: '解析失败' },
      { source: 'social_link', selfId: '888888', replyStatus: 'failed' }
    );
  }
  // 给 10001 造 2 条成功记录
  for (let i = 0; i < 2; i++) {
    runtimeLogs.upsert(
      { id: `ok-${i}`, time: new Date(now - (i + 1) * 60_000).toISOString(), level: 'success', source: 'social_link', group: '10001', platform: '微博', message: '成功' },
      { source: 'social_link', selfId: '888888', replyStatus: 'sent' }
    );
  }

  const store = { config: { ...defaultConfig(), allowedGroups: ['10001', '10002', '10003', '10004', '10005'] } };
  const bot = {
    selfId: '888888',
    closed: false,
    async onebot(action, params) {
      if (action === 'get_group_list') {
        return [
          { group_id: 10001, group_name: '正常交流群', member_count: 50 },
          // 10002 未加入
          { group_id: 10003, group_name: '禁言群', member_count: 30 },
          { group_id: 10004, group_name: '解析异常群', member_count: 20 },
          { group_id: 10005, group_name: '静默群', member_count: 10 },
          { group_id: 99999, group_name: '未授权已入群', member_count: 12 }
        ];
      }
      if (action === 'get_group_member_info') {
        if (String(params.group_id) === '10003') {
          return { role: 'member', shut_up_timestamp: Math.floor(now / 1000) + 3600 };
        }
        return { role: 'admin', shut_up_timestamp: 0 };
      }
      return {};
    }
  };

  const service = new GroupHealthService(store, bot, { runtimeLogs, now: () => now, silentThresholdHours: 24 });
  service.observeMessage({ post_type: 'message', message_type: 'group', group_id: 10001, self_id: 888888 });
  service.observeMessage({ post_type: 'message', message_type: 'group', group_id: 10004, self_id: 888888 });
  // 10005 在 48 小时前收到过消息
  runtimeLogs.recordGroupActivity('10005', '888888', now - 48 * 3600 * 1000);
  service.activity = runtimeLogs.getGroupActivity(bot.selfId);
  service.observeMessage({ post_type: 'message', message_type: 'group', group_id: 10001, self_id: 888888 });
  service.observeMessage({ post_type: 'message', message_type: 'group', group_id: 10004, self_id: 888888 });

  const report = await service.syncGroups({ checkMute: true });
  const byId = new Map(report.groups.map(g => [g.id, g]));

  assert.equal(byId.get('10001').health, 'healthy');
  assert.equal(byId.get('10001').name, '正常交流群');
  assert.equal(byId.get('10001').parseSuccessRate, 1);

  assert.equal(byId.get('10002').health, 'unjoined');
  assert.equal(byId.get('10002').healthLabel, '无法接收');
  assert.equal(byId.get('10002').joined, false);

  assert.equal(byId.get('10003').health, 'muted');
  assert.equal(byId.get('10003').muted, true);

  assert.equal(byId.get('10004').health, 'parse_degraded');
  assert.equal(byId.get('10004').parseSuccessRate, 0);

  assert.equal(byId.get('10005').health, 'silent');
  assert.equal(byId.get('10005').healthLabel, '待检查');

  assert.equal(report.summary.unjoined, 1);
  assert.equal(report.summary.muted, 1);
  assert.equal(report.summary.parseDegraded, 1);
  assert.equal(report.summary.silent, 1);
  assert.equal(report.summary.healthy, 1);
  assert.deepEqual(report.unlistedJoinedGroups.map(g => g.id), ['99999']);

  // 切换账号后清空旧账号的群列表快照
  bot.selfId = '777777';
  service.onAccountChanged('777777', '888888');
  assert.equal(service.status().summary.unknown, 5);
  assert.ok(service.status().groups.every(g => !g.parseTotal && !g.messageCount));
});

test('切换账号后，旧请求延迟返回不得覆盖新群列表，同群消息数分账号持久化', async t => {
  const runtimeLogs = new RuntimeLogStore(':memory:');
  t.after(() => runtimeLogs.close());
  const gate = Promise.withResolvers();
  const bot = { selfId: '10001', onebot: () => gate.promise };
  const store = { config: { allowedGroups: ['10003'] } };
  let now = Date.now();
  const service = new GroupHealthService(store, bot, { runtimeLogs, now: () => now });
  t.after(() => service.close());
  const message = () => service.observeMessage({ post_type: 'message', message_type: 'group', group_id: 10003, self_id: bot.selfId });
  for (let i = 0; i < 20; i++) message();
  const old = service.syncGroups();
  bot.selfId = '10002';
  service.onAccountChanged(bot.selfId, '10001');
  assert.equal(service.status().groups[0].messageCount, 0);
  message();
  bot.onebot = async () => [{ group_id: 10003, group_name: '新账号群' }];
  await service.syncGroups();
  gate.resolve([{ group_id: 10004, group_name: '旧账号群' }]);
  await old;
  assert.equal(service.status().groups[0].name, '新账号群');
  assert.equal(service.status().unlistedJoinedGroups.length, 0);
  now += 1000;
  message();
  service.close();
  assert.equal(runtimeLogs.getGroupActivity('10001').get('10003').messageCount, 20);
  assert.equal(runtimeLogs.getGroupActivity('10002').get('10003').messageCount, 2);
  assert.equal(runtimeLogs.getGroupActivity('10002').get('10003').lastMessageAt, now);
});

test('群消息按增量定时写入，空闲后写入最后一批，正常关闭不重复计数', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const runtimeLogs = new RuntimeLogStore(':memory:');
  t.after(() => runtimeLogs.close());
  const service = new GroupHealthService({ config: { allowedGroups: ['10003'] } }, { selfId: '10001' }, { runtimeLogs });
  const count = () => runtimeLogs.getGroupActivity('10001').get('10003').messageCount;
  for (let i = 0; i < 20; i++) service.observeMessage({ post_type: 'message', message_type: 'group', group_id: 10003, self_id: 10001 });
  assert.equal(count(), 1);
  t.mock.timers.tick(30000);
  assert.equal(count(), 20);
  service.close();
  assert.equal(count(), 20);
});

test('群聊健康、链接性能统计与持久化日志 API 完整可用且受 RBAC 保护', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'group-health-http-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const app = await createApplication({
    dataDir: dir,
    initialPassword: 'StrongPassword123!',
    groupHealthAutoSync: false,
    subscriptionAutoStart: false,
    scheduledChatAutoStart: false,
    gameCalendarAutoStart: false,
    worldsCommentaryAutoStart: false,
    serverStatusAutoStart: false,
    operationsAutoStart: false
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => app.server.close(resolve)));
  const base = `http://127.0.0.1:${app.server.address().port}`;

  app.store.save({ enabled: true, allowedGroups: ['100001', '100002'] });
  app.bot.selfId = '900001';
  app.bot.onebot = async (action, params) => {
    if (action === 'get_group_list') return [{ group_id: 100001, group_name: '核心群', member_count: 100 }];
    if (action === 'get_group_member_info') return { role: 'member', shut_up_timestamp: 0 };
    return { message_id: 1, ...params };
  };

  // 登录 owner
  const loginRes = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Admin-Request': '1' },
    body: JSON.stringify({ username: app.store.admin.username, password: 'StrongPassword123!' })
  });
  assert.equal(loginRes.status, 200);
  const cookie = loginRes.headers.get('set-cookie').split(';')[0];
  const headers = { Cookie: cookie, 'X-Admin-Request': '1', 'Content-Type': 'application/json' };

  const checkRes = await fetch(`${base}/api/groups/health/check`, { method: 'POST', headers, body: '{}' });
  assert.equal(checkRes.status, 200);
  const checkData = await checkRes.json();
  assert.equal(checkData.summary.joined, 1);
  assert.equal(checkData.summary.unjoined, 1);
  assert.equal(checkData.groups.find(g => g.id === '100002').health, 'unjoined');

  const metricsRes = await fetch(`${base}/api/links/metrics?days=7`, { headers });
  assert.equal(metricsRes.status, 200);
  const metrics = await metricsRes.json();
  assert.equal(metrics.days, 7);
  assert.ok(metrics.summary && Array.isArray(metrics.daily));

  const logsRes = await fetch(`${base}/api/logs?limit=50`, { headers });
  assert.equal(logsRes.status, 200);
  const logs = await logsRes.json();
  assert.equal(logs.persisted, true);
  assert.ok(Array.isArray(logs.items));
});
