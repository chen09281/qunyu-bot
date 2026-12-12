import test from 'node:test';
import assert from 'node:assert/strict';
import { buildOfflineLogExcerpt } from '../src/qq-alert-logs.mjs';

const end = Date.parse('2026-11-21T04:00:00.000Z');
const entry = (offset, message, fields = {}) => ({
  time: new Date(end + offset).toISOString(), level: 'warn', message, ...fields
});

test('uses the inclusive two-minute window and Beijing timestamps in chronological order', () => {
  const result = buildOfflineLogExcerpt([
    entry(0, 'OneBot 反向 WebSocket 心跳超时，主动断开死链'),
    entry(-120001, 'OneBot 反向 WebSocket 连接已断开（closed）'),
    entry(-60000, 'OneBot 反向 WebSocket 已建立连接（QQ：123456789）', { level: 'info' }),
    entry(-120000, '收到 NapCat 实时离线事件：KickedOffLine', { source: 'napcat_offline' }),
    entry(1, '检测到 QQ 登录凭据失效（send_group_msg）')
  ], end);
  assert.equal(result.title, '最近两分钟 Bot 运行日志');
  assert.equal(result.window, '2026-11-21 11:58:00 至 2026-11-21 12:00:00（北京时间）');
  assert.deepEqual(result.lines, [
    '11:58:00 NapCat 上报 QQ 离线事件',
    '11:59:00 OneBot 消息链路已连接',
    '12:00:00 OneBot 消息链路心跳超时'
  ]);
});

test('handles missing and malformed data without leaking it', () => {
  assert.deepEqual(buildOfflineLogExcerpt(null, end).lines, []);
  assert.deepEqual(buildOfflineLogExcerpt([{ time: 'no time', message: 'bad' }, null], end).lines, []);
  assert.deepEqual(buildOfflineLogExcerpt([], NaN), {
    title: '最近两分钟 Bot 运行日志', window: '时间未知', lines: []
  });
});

test('never forwards raw messages or arbitrary fields into mail', () => {
  const secret = 'Cookie=secret123 token=abc123 https://private.example/qr/123456789 群791091086';
  const result = buildOfflineLogExcerpt([
    entry(-1000, `收到 NapCat 实时离线事件：${secret}`, { source: 'napcat_offline', group: '791091086' }),
    entry(-2000, `检测到 QQ 登录凭据失效（${secret}）`),
    entry(-3000, `OneBot 反向 WebSocket 连接已断开（${secret}）`),
    entry(-4000, secret, { level: 'error', rawResponse: secret }),
    entry(-5000, secret, { level: 'info', source: secret })
  ], end);
  assert.equal(result.lines.length, 4);
  const mailText = JSON.stringify(result);
  for (const value of ['secret123', 'abc123', 'private.example', '123456789', '791091086', 'Cookie=', 'token=']) {
    assert.equal(mailText.includes(value), false, value);
  }
  assert.match(mailText, /未分类错误，详情已省略/);
});

test('keeps only the latest twenty recognized events, including numeric times', () => {
  const logs = Array.from({ length: 27 }, (_, i) => ({
    time: end - (26 - i) * 1000,
    level: 'warn',
    message: 'OneBot 反向 WebSocket 心跳超时，主动断开死链'
  }));
  const result = buildOfflineLogExcerpt(logs.reverse(), end);
  assert.equal(result.lines.length, 20);
  assert.equal(result.lines[0], '11:59:41 OneBot 消息链路心跳超时');
  assert.equal(result.lines.at(-1), '12:00:00 OneBot 消息链路心跳超时');
});
