import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { RuntimeLogStore } from '../src/runtime-logs.mjs';
import { Bot } from '../src/bot.mjs';
import { DatabaseSync } from 'node:sqlite';
import { defaultConfig } from '../src/config.mjs';

test('运行日志持久化到 SQLite，服务重启后可恢复日志列表、详情和历史检索', t => {
  const dir = mkdtempSync(join(tmpdir(), 'runtime-logs-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'runtime-logs.sqlite');

  const store1 = new RuntimeLogStore(dbPath);
  const bot1 = new Bot({ config: defaultConfig() }, undefined, undefined, undefined, { runtimeLogs: store1 });
  const entry = bot1.log('info', '正在解析微博链接', { group: '10003', source: 'social_link', platform: '微博' }, {
    source: 'social_link', replyStatus: 'generating', receivedMessage: 'https://weibo.com/1/abc'
  });
  entry.level = 'success';
  entry.message = '微博链接已解析';
  entry.duration = 2300;
  entry.mediaBytes = 1024 * 500;
  bot1.commitLog(entry, {
    source: 'social_link', replyStatus: 'sent', receivedMessage: 'https://weibo.com/1/abc',
    parseDuration: 1500, sendDuration: 800, cacheSource: 'miss',
    deliveryParts: [{ stage: 'card', status: 'sent', duration: 300 }, { stage: 'album', status: 'sent', duration: 500 }]
  });
  const hidden = bot1.log('info', '模型测试', { source: 'model_test', messageType: 'private', user: '998877' }, { source: 'model_test' });
  bot1.log('info', '私聊对话', { messageType: 'private', user: '123456' }, { messageType: 'private' });
  bot1.close();

  // 模拟服务重启：新建 RuntimeLogStore 与 Bot 实例
  const store2 = new RuntimeLogStore(dbPath);
  const bot2 = new Bot({ config: defaultConfig() }, undefined, undefined, undefined, { runtimeLogs: store2 });
  t.after(() => bot2.close());

  assert.equal(bot2.logs.length, 3);
  const restored = bot2.logs.find(item => item.id === entry.id);
  assert.ok(restored);
  assert.equal(restored.level, 'success');
  assert.equal(restored.duration, 2300);

  const detail = bot2.logDetail(entry.id);
  assert.ok(detail);
  assert.equal(detail.replyStatus, 'sent');
  assert.equal(detail.id, entry.id);
  assert.equal(detail.parseDuration, 1500);
  for (const q of [entry.id, entry.id.slice(0, 8).toUpperCase()]) {
    assert.deepEqual(bot2.queryLogs({ q }).items.map(item => item.id), [entry.id]);
    assert.equal(bot2.queryLogs({ q, level: 'error' }).total, 0);
  }
  assert.equal(bot2.queryLogs({ q: hidden.id, includePrivate: false }).total, 0);
  assert.equal(detail.deliveryParts.length, 2);

  // 非 owner 查询历史日志应隐藏 model_test 与私聊 QQ 号
  const memberPage = bot2.queryLogs({ includePrivate: false });
  assert.equal(memberPage.total, 2);
  assert.ok(!memberPage.items.some(item => item.source === 'model_test'));
  const priv = memberPage.items.find(item => item.messageType === 'private');
  assert.equal(priv.user, '私聊用户');

  // 关键词与来源筛选
  const filtered = bot2.queryLogs({ source: 'social_link', q: '微博' });
  assert.equal(filtered.total, 1);
  assert.equal(filtered.items[0].id, entry.id);
});

test('日志逐字段脱敏，Cookie 和鉴权信息不会破坏 JSON 或残留在正文', t => {
  const db = new RuntimeLogStore(':memory:');
  t.after(() => db.close());
  db.upsert({ id: 'demo', message: '示例 Cookie: MOCK_VALUE', level: 'info' }, {
    receivedMessage: 'Cookie: MOCK_VALUE\n第二行正文',
    replyMessage: '演示 Authorization: MOCK_VALUE',
    nested: [{ Cookie: 'MOCK_VALUE', other: '正常正文' }],
    replyStatus: 'sent'
  });
  const detail = db.getDetail('demo');
  assert.equal(detail.replyStatus, 'sent');
  assert.equal(detail.nested[0].other, '正常正文');
  assert.match(detail.receivedMessage, /第二行正文/);
  assert.doesNotMatch(JSON.stringify(db.db.prepare('SELECT * FROM runtime_logs').all()), /MOCK_VALUE/);
  const bot = new Bot({ config: defaultConfig() }, undefined, null, null, { runtimeLogs: db });
  t.after(() => bot.close());
  const live = { receivedMessage: 'Cookie: MOCK_VALUE', replyStatus: 'sending' };
  const { id } = bot.log('info', '发送中', {}, live);
  assert.doesNotMatch(bot.logDetail(id).receivedMessage, /MOCK_VALUE/);
  assert.equal(live.receivedMessage, 'Cookie: MOCK_VALUE');
  live.replyStatus = 'sent';
  assert.equal(bot.logDetail(id).replyStatus, 'sent');
});

test('按北京时间统计整天，单独保留 30 天解析指标，文本消息不计为媒体上传', t => {
  const now = Date.parse('2026-12-12T01:00:00+08:00');
  const db = new RuntimeLogStore(':memory:', { now: () => now, maxRows: 200 });
  t.after(() => db.close());
  for (const [id, age] of [['today', 0], ['yesterday', 2], ['day8', 146], ['day20', 456], ['expired', 720]]) {
    const entry = { id, time: new Date(now - age * 3600000).toISOString(), source: 'social_link', group: '10003', platform: '微博' };
    const detail = { selfId: '10001', replyStatus: 'sent', deliveryParts: [{ stage: 'text', status: 'sent' }] };
    db.upsert(entry, detail);
    db.upsert(entry, detail);
  }
  db.prune(now);
  assert.equal(db.getDetail('day20'), null);
  assert.equal(db.linkMetrics({ days: 1 }).summary.total, 1);
  const week = db.linkMetrics({ days: 7 });
  assert.equal(week.daily.length, 7);
  assert.equal(week.daily[0].day, '2026-12-06');
  assert.equal(week.summary.total, 2);
  assert.equal(week.summary.qqUploadTotal, 0);
  for (let i = 0; i < 205; i++) db.upsert({ id: 'sys' + i, message: '系统记录' });
  db.prune(now);
  assert.equal(db.getDetail('today'), null);
  assert.equal(db.linkMetrics({ days: 30 }).summary.total, 4);
  assert.equal(db.linkMetrics({ days: 30, selfId: '10002' }).summary.total, 0);
});

test('旧库升级保留活动记录、清理历史脱敏遗漏、修复损坏的详情并幂等回填指标', t => {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-migrate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'legacy.sqlite');
  const seed = new RuntimeLogStore(path);
  seed.upsert({ id: 'old', group: '10003', source: 'social_link', level: 'success' }, { replyStatus: 'sent' });
  seed.upsert({ id: 'broken', level: 'error' }, { replyStatus: 'send_failed' });
  seed.close();
  const legacy = new DatabaseSync(path);
  legacy.exec("DROP TABLE link_metrics; DROP TABLE group_activity; PRAGMA user_version = 0;");
  legacy.exec("CREATE TABLE group_activity(group_id TEXT PRIMARY KEY, self_id TEXT, last_message_at INTEGER, message_count INTEGER); INSERT INTO group_activity VALUES('10003','10001',12345,8)");
  legacy.prepare('UPDATE runtime_logs SET details_json = ? WHERE id = ?').run(JSON.stringify({ replyStatus: 'sent', receivedMessage: 'Cookie: OLD_DEMO' }), 'old');
  legacy.prepare('UPDATE runtime_logs SET details_json = ? WHERE id = ?').run('{"status":', 'broken');
  legacy.close();
  for (let i = 0; i < 2; i++) {
    const db = new RuntimeLogStore(path);
    try {
      assert.equal(db.getGroupActivity('10001').get('10003').messageCount, 8);
      assert.doesNotMatch(db.getDetail('old').receivedMessage, /OLD_DEMO/);
      assert.equal(db.getDetail('broken').replyStatus, 'send_failed');
      assert.equal(db.linkMetrics().summary.sent, 1);
      assert.equal(db.linkMetrics({ selfId: '10001' }).summary.sent, 0);
    } finally { db.close(); }
  }
});

test('RuntimeLogStore 拒绝符号链接路径，并按上限清理旧日志', t => {
  const dir = mkdtempSync(join(tmpdir(), 'runtime-logs-sec-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const realFile = join(dir, 'real.sqlite');
  const linkFile = join(dir, 'link.sqlite');
  writeFileSync(realFile, '');
  symlinkSync(realFile, linkFile);
  assert.throws(() => new RuntimeLogStore(linkFile), /符号链接/);

  let now = Date.parse('2026-12-12T10:00:00Z');
  const store = new RuntimeLogStore(join(dir, 'cap.sqlite'), { maxRows: 200, retentionDays: 7, now: () => now });
  t.after(() => store.close());
  for (let i = 0; i < 210; i++) {
    store.upsert({ id: `id-${i}`, time: new Date(now + i * 1000).toISOString(), level: 'info', message: `msg-${i}` });
  }
  store.prune(now + 210 * 1000);
  assert.equal(store.query({ limit: 200 }).total, 200);
});

test('linkMetrics 正确聚合平台平均/P95耗时、缓存命中率、QQ上传失败率、失败排行与群排行', t => {
  const dir = mkdtempSync(join(tmpdir(), 'runtime-logs-metrics-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const now = Date.parse('2026-12-12T10:00:00Z');
  const store = new RuntimeLogStore(join(dir, 'metrics.sqlite'), { now: () => now });
  t.after(() => store.close());

  const samples = [
    { id: '1', group: '10001', platform: '微博', duration: 1000, mediaBytes: 200_000, replyStatus: 'sent', cacheSource: 'miss', parseDuration: 600, sendDuration: 400, parts: [{ stage: 'card', status: 'sent' }] },
    { id: '2', group: '10001', platform: '微博', duration: 5000, mediaBytes: 200_000, replyStatus: 'sent', cacheSource: 'hit', parseDuration: 5, sendDuration: 4995, parts: [{ stage: 'card', status: 'sent' }] },
    { id: '3', group: '10002', platform: '哔哩哔哩', duration: 8000, mediaBytes: 5_000_000, replyStatus: 'partial_sent', cacheSource: 'miss', parseDuration: 3000, sendDuration: 5000, message: 'QQ 视频发送失败', parts: [{ stage: 'card', status: 'sent' }, { stage: 'video', status: 'failed', kind: 'media_transfer' }] },
    { id: '4', group: '10002', platform: 'X / Twitter', duration: 2000, mediaBytes: 0, replyStatus: 'failed', cacheSource: 'miss', message: '无法连接上游（未配置 X / Twitter SOCKS5 代理）', parts: [] }
  ];
  for (const [idx, s] of samples.entries()) {
    store.upsert(
      { id: s.id, time: new Date(now - idx * 60_000).toISOString(), level: s.replyStatus === 'sent' ? 'success' : 'error', source: 'social_link', group: s.group, platform: s.platform, message: s.message || 'ok', duration: s.duration, mediaBytes: s.mediaBytes },
      { source: 'social_link', platform: s.platform, replyStatus: s.replyStatus, cacheSource: s.cacheSource, parseDuration: s.parseDuration, sendDuration: s.sendDuration, deliveryParts: s.parts }
    );
  }

  const metrics = store.linkMetrics({ days: 7, cache: { bytes: 512_000, maxBytes: 10_000_000, entries: 2 }, sendQueue: { activeMedia: 0, mediaLimit: 2, degraded: false } });
  assert.equal(metrics.summary.total, 4);
  assert.equal(metrics.summary.sent, 2);
  assert.equal(metrics.summary.partial, 1);
  assert.equal(metrics.summary.failed, 1);
  assert.equal(metrics.summary.successRate, 0.5);
  assert.equal(metrics.summary.cacheHits, 1);
  assert.equal(metrics.summary.cacheHitRate, 0.25);
  assert.equal(metrics.summary.qqUploadTotal, 4);
  assert.equal(metrics.summary.qqUploadFailed, 1);
  assert.equal(metrics.summary.qqUploadFailureRate, 0.25);
  // 命中缓存的样本 2 不重复计入下载流量
  assert.equal(metrics.summary.totalMediaBytes, 5_200_000);
  assert.equal(metrics.summary.cacheBytes, 512_000);

  const weibo = metrics.platforms.find(p => p.platform === '微博');
  assert.equal(weibo.count, 2);
  assert.equal(weibo.avgDurationMs, 3000);
  assert.equal(weibo.p95DurationMs, 5000);
  assert.equal(weibo.avgParseMs, 600);

  assert.equal(metrics.topFailureReasons.length, 2);
  assert.equal(metrics.topGroups[0].total, 2);
  assert.equal(metrics.byGroup['10001'].successRate, 1);
  assert.equal(metrics.byGroup['10002'].successRate, 0);

  // 语音试听（record）段应计入 QQ 媒体上传统计
  store.upsert(
    { id: '5', time: new Date(now - 10_000).toISOString(), level: 'warn', source: 'social_link', group: '10001', platform: '网易云音乐', message: 'QQ 语音试听发送失败', duration: 1200, mediaBytes: 300_000 },
    { source: 'social_link', platform: '网易云音乐', replyStatus: 'partial_sent', cacheSource: 'miss', deliveryParts: [{ stage: 'card', status: 'sent' }, { stage: 'record', status: 'failed', kind: 'media_transfer' }] }
  );
  const metrics2 = store.linkMetrics({ days: 7 });
  assert.equal(metrics2.summary.qqUploadTotal, 6);
  assert.equal(metrics2.summary.qqUploadFailed, 2);
});
