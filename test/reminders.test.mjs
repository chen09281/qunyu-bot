import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  parseReminderTime, computeNextTriggerAt, formatBeijingTime,
  ReminderService, parseReminderCommand, ReminderCommands,
} from '../src/reminders.mjs';

// 2026-11-18 is a Wednesday; 02:00Z is 10:00 in Beijing.
const NOW = Date.parse('2026-11-18T02:00:00Z');
const at = iso => Date.parse(iso);

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-reminders-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fixture(t, { enabled = true, allowedGroups = ['10003'], allowedPrivateUsers = ['10002'] } = {}) {
  const dataDir = tempDir(t), calls = [], logs = [];
  let clock = NOW;
  const store = { config: { enabled, allowedGroups: [...allowedGroups], allowedPrivateUsers: [...allowedPrivateUsers] } };
  const onebot = async (action, params) => { calls.push({ action, params }); };
  const service = new ReminderService(dataDir, store, { onebot, getBotId: async () => '10001', now: () => clock, log: (...args) => logs.push(args) });
  t.after(() => service.close());
  return {
    service, store, calls, logs, dataDir, onebot,
    now: () => clock,
    setNow(value) { clock = value; },
    advance(ms) { clock += ms; },
  };
}

const groupEvent = (text, extra = {}) => ({
  self_id: 10001, post_type: 'message', message_type: 'group', group_id: 10003,
  user_id: 10002, message_id: 1, sender: { card: '小明', nickname: '小明' },
  message: [{ type: 'text', data: { text } }], ...extra,
});
const privateEvent = (text, extra = {}) => ({
  self_id: 10001, post_type: 'message', message_type: 'private', user_id: 10002,
  message_id: 2, sender: { nickname: '小明' }, message: [{ type: 'text', data: { text } }], ...extra,
});
const replyText = call => call.params.message.filter(part => part.type === 'text').map(part => part.data.text).join('');

test('相对时间按北京时间解析，拒绝越界与非法整数', () => {
  assert.deepEqual(parseReminderTime('30秒后', NOW), { triggerAt: NOW + 30000, repeat: 'none' });
  assert.deepEqual(parseReminderTime('5分钟后', NOW), { triggerAt: NOW + 300000, repeat: 'none' });
  assert.deepEqual(parseReminderTime('2小时后', NOW), { triggerAt: NOW + 7200000, repeat: 'none' });
  assert.deepEqual(parseReminderTime('3天后', NOW), { triggerAt: NOW + 3 * 86400000, repeat: 'none' });
  assert.deepEqual(parseReminderTime('365天后', NOW), { triggerAt: NOW + 365 * 86400000, repeat: 'none' });
  assert.equal(parseReminderTime('366天后', NOW), null);
  assert.equal(parseReminderTime('0分钟后', NOW), null);
  assert.equal(parseReminderTime('1.5小时后', NOW), null);
  assert.equal(parseReminderTime('-5分钟后', NOW), null);
  assert.equal(parseReminderTime('五分钟后', NOW), null);
  assert.equal(parseReminderTime('', NOW), null);
  assert.equal(parseReminderTime(null, NOW), null);
});

test('今天/明天/后天与裸 HH:mm 使用北京时间', () => {
  assert.equal(parseReminderTime('今天12:00', NOW).triggerAt, at('2026-11-18T04:00:00Z'));
  assert.equal(parseReminderTime('今天18:30', NOW).triggerAt, at('2026-11-18T10:30:00Z'));
  assert.equal(parseReminderTime('今天9:30', NOW), null, '已过去的时间不能当天触发');
  assert.equal(parseReminderTime('今天09:00', NOW), null, '已过去的时间不能当天触发');
  assert.equal(parseReminderTime('明天08:30', NOW).triggerAt, at('2026-11-19T00:30:00Z'));
  assert.equal(parseReminderTime('后天08:30', NOW).triggerAt, at('2026-11-20T00:30:00Z'));
  assert.equal(parseReminderTime('12:00', NOW).triggerAt, at('2026-11-18T04:00:00Z'));
  assert.equal(parseReminderTime('09:30', NOW).triggerAt, at('2026-11-19T01:30:00Z'));
  assert.equal(parseReminderTime('10:00', NOW).triggerAt, at('2026-11-19T02:00:00Z'), '同一时刻视为已过');
  assert.equal(parseReminderTime('24:00', NOW), null);
  assert.equal(parseReminderTime('9:60', NOW), null);
});

test('绝对日期校验真实日历日期且必须是未来', () => {
  assert.equal(parseReminderTime('2026-12-01 18:30', NOW).triggerAt, at('2026-12-01T10:30:00Z'));
  assert.equal(parseReminderTime('2026-11-18 09:00', NOW), null);
  assert.equal(parseReminderTime('2026-02-30 10:00', NOW), null);
  assert.equal(parseReminderTime('2026-13-01 10:00', NOW), null);
  assert.equal(parseReminderTime('2026-11-18 24:00', NOW), null);
});

test('每天/工作日/每周解析为下一次北京时间', () => {
  assert.deepEqual(parseReminderTime('每天09:00', NOW), { triggerAt: at('2026-11-19T01:00:00Z'), repeat: 'daily' });
  assert.deepEqual(parseReminderTime('每天12:00', NOW), { triggerAt: at('2026-11-18T04:00:00Z'), repeat: 'daily' });
  assert.deepEqual(parseReminderTime('工作日12:00', NOW), { triggerAt: at('2026-11-18T04:00:00Z'), repeat: 'workdays' });
  assert.deepEqual(parseReminderTime('工作日09:00', NOW), { triggerAt: at('2026-11-19T01:00:00Z'), repeat: 'workdays' });
  // Friday 10:00 Beijing: next workday 09:00 is Monday.
  const friday = at('2026-11-20T02:00:00Z');
  assert.deepEqual(parseReminderTime('工作日09:00', friday), { triggerAt: at('2026-11-23T01:00:00Z'), repeat: 'workdays' });
  assert.deepEqual(parseReminderTime('每周三09:00', NOW), { triggerAt: at('2026-11-25T01:00:00Z'), repeat: 'weekly' });
  assert.deepEqual(parseReminderTime('每周五12:00', NOW), { triggerAt: at('2026-11-20T04:00:00Z'), repeat: 'weekly' });
  assert.deepEqual(parseReminderTime('每周日10:00', NOW), { triggerAt: at('2026-11-22T02:00:00Z'), repeat: 'weekly' });
  assert.deepEqual(parseReminderTime('每周天10:00', NOW), { triggerAt: at('2026-11-22T02:00:00Z'), repeat: 'weekly' });
  assert.deepEqual(parseReminderTime('每周一10:00', NOW), { triggerAt: at('2026-11-23T02:00:00Z'), repeat: 'weekly' });
  assert.equal(parseReminderTime('每周八10:00', NOW), null);
  assert.equal(parseReminderTime('每天25:00', NOW), null);
});

test('computeNextTriggerAt 只向前推进且保留北京时间', () => {
  const daily = at('2026-11-18T01:00:00Z');
  assert.equal(computeNextTriggerAt(daily, 'none', NOW), daily);
  assert.equal(computeNextTriggerAt(daily, 'daily', NOW), at('2026-11-19T01:00:00Z'));
  assert.equal(computeNextTriggerAt(at('2026-11-18T01:00:00Z'), 'daily', at('2026-11-21T00:00:00Z')), at('2026-11-21T01:00:00Z'));
  assert.equal(computeNextTriggerAt(at('2026-11-20T01:00:00Z'), 'workdays', at('2026-11-20T02:00:00Z')), at('2026-11-23T01:00:00Z'));
  assert.equal(computeNextTriggerAt(daily, 'weekly', NOW), at('2026-11-25T01:00:00Z'));
  assert.equal(computeNextTriggerAt(daily, 'unknown', NOW), daily);
  // Recurring rules already in the future stay unchanged.
  assert.equal(computeNextTriggerAt(at('2026-11-19T01:00:00Z'), 'daily', NOW), at('2026-11-19T01:00:00Z'));
});

test('formatBeijingTime 输出北京时间', () => {
  assert.equal(formatBeijingTime(NOW), '2026-11-18 10:00');
  assert.equal(formatBeijingTime(at('2026-11-18T16:05:00Z')), '2026-11-19 00:05');
});

test('数据库使用 0o600、WAL 且拒绝符号链接', t => {
  const dataDir = tempDir(t);
  const store = { config: { enabled: true } };
  const service = new ReminderService(dataDir, store);
  t.after(() => service.close());
  const file = join(dataDir, 'reminders.sqlite');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(service.db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');

  const target = join(dataDir, 'real.sqlite');
  writeFileSync(target, '');
  const linkDir = tempDir(t);
  symlinkSync(target, join(linkDir, 'reminders.sqlite'));
  assert.throws(() => new ReminderService(linkDir, store), /符号链接/);
  assert.ok(existsSync(target));
});

test('添加、列表与取消遵守请求者范围', t => {
  const f = fixture(t);
  const first = f.service.addReminder({ botId: '10001', targetType: 'group', groupId: '10003', userId: '10002',
    userName: '小明', content: '喝水', triggerAt: NOW + 60000, repeat: 'none' });
  const second = f.service.addReminder({ botId: '10001', targetType: 'group', groupId: '10003', userId: '10002',
    userName: '小明', content: '开会', triggerAt: NOW + 120000, repeat: 'daily' });
  const other = f.service.addReminder({ botId: '10001', targetType: 'private', userId: '10002',
    content: '吃药', triggerAt: NOW + 30000, repeat: 'none' });
  assert.equal(first.id, 1);
  assert.equal(first.content, '喝水');
  assert.equal(first.enabled, true);
  assert.equal(second.repeat, 'daily');

  const listed = f.service.listReminders({ groupId: '10003', userId: '10002' });
  assert.deepEqual(listed.map(item => item.id), [1, 2]);
  assert.deepEqual(f.service.listReminders({ userId: '10002' }).map(item => item.id), [3, 1, 2]);
  assert.deepEqual(f.service.listReminders({ limit: 1, offset: 1 }).map(item => item.id), [1]);

  assert.equal(f.service.cancelReminder(other.id, { userId: '99999' }), false);
  assert.equal(f.service.cancelReminder(other.id, { userId: '10002' }), true);
  assert.deepEqual(f.service.listReminders({}).map(item => item.id), [1, 2]);
  assert.equal(f.service.cancelReminder(999, { userId: '10002' }), false);
});

test('到期提醒先认领再发送，连续与并发 tick 都不重复发送', async t => {
  const f = fixture(t);
  const reminder = f.service.addReminder({ botId: '10001', targetType: 'group', groupId: '10003', userId: '10002',
    content: '喝水', triggerAt: NOW - 1000, repeat: 'none' });
  assert.equal(await Promise.all([f.service.tick(), f.service.tick()]).then(values => values.reduce((a, b) => a + b, 0)), 1);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].action, 'send_group_msg');
  assert.equal(f.calls[0].params.group_id, '10003');
  assert.deepEqual(f.calls[0].params.message, [
    { type: 'at', data: { qq: '10002' } },
    { type: 'text', data: { text: ' 喝水' } },
  ]);
  assert.equal(await f.service.tick(), 0);
  const saved = f.service.listReminders({}).find(item => item.id === reminder.id);
  assert.equal(saved.enabled, false);
  assert.equal(saved.lastSentAt, NOW);
});

test('发送失败后也不会重发，重启后同样不重复', async t => {
  const f = fixture(t);
  f.service.addReminder({ botId: '10001', targetType: 'group', groupId: '10003', userId: '10002', content: '喝水', triggerAt: NOW - 1000 });
  let attempts = 0;
  const failing = async () => { attempts++; throw new Error('网络中断'); };
  const service = new ReminderService(f.dataDir, f.store, { onebot: failing, getBotId: async () => '10001', now: () => NOW });
  assert.equal(await service.tick(), 0);
  assert.equal(attempts, 1);
  assert.equal(service.listReminders({})[0].lastSentAt, null);
  assert.equal(await service.tick(), 0);
  assert.equal(attempts, 1);
  service.close();
  const restarted = new ReminderService(f.dataDir, f.store, { onebot: f.onebot, getBotId: async () => '10001', now: () => NOW });
  t.after(() => restarted.close());
  assert.equal(await restarted.tick(), 0);
});

test('关闭提醒插件后保留到期项，重新启用才发送', async t => {
  const f = fixture(t);
  f.service.addReminder({ botId: '10001', targetType: 'private', userId: '10002', content: '喝水', triggerAt: NOW - 1000 });
  f.store.config.remindersEnabled = false;
  assert.equal(await f.service.tick(), 0);
  assert.equal(f.service.listReminders({})[0].enabled, true);
  f.store.config.remindersEnabled = true;
  assert.equal(await f.service.tick(), 1);
});

test('定时发送只认当前已复核 QQ，旧账号和无归属数据均不发送', async t => {
  const f = fixture(t);
  f.service.addReminder({ botId: '99999', targetType: 'private', userId: '10002', content: '旧账号', triggerAt: NOW - 1000 });
  f.service.addReminder({ targetType: 'private', userId: '10002', content: '旧版无归属', triggerAt: NOW - 1000 });
  f.service.addReminder({ botId: '10001', targetType: 'private', userId: '10002', content: '当前账号', triggerAt: NOW - 1000 });
  assert.equal(await f.service.tick(), 1);
  assert.equal(f.calls[0].params.message, '当前账号');
  assert.equal(f.service.listReminders({ botId: '10001' }).length, 1);
  assert.equal(f.service.cancelReminder(1, { botId: '10001', userId: '10002' }), false);
  assert.equal(f.service.listReminders({}).filter(row => row.enabled).length, 2);
});

test('确定拒绝按有限次数延后重试，未知结果不重发', async t => {
  const f = fixture(t);
  const row = f.service.addReminder({ botId: '10001', targetType: 'private', userId: '10002', content: '重试', triggerAt: NOW - 1000 });
  let attempts = 0;
  const reject = async () => { attempts++; throw Object.assign(new Error('明确拒绝'), { code: 'ONEBOT_FAILURE', errorKind: 'rejected' }); };
  const service = new ReminderService(f.dataDir, f.store, { onebot: reject, getBotId: async () => '10001', now: f.now });
  t.after(() => service.close());
  assert.equal(await service.tick(), 0);
  assert.equal(service.listReminders({})[0].retryCount, 1);
  assert.equal(service.listReminders({})[0].lastSentAt, null);
  assert.equal(await service.tick(), 0);
  assert.equal(attempts, 1);
  f.advance(60_000);
  assert.equal(await service.tick(), 0);
  assert.equal(attempts, 2);
  f.advance(5 * 60_000);
  assert.equal(await service.tick(), 0);
  assert.equal(attempts, 3);
  assert.equal(service.listReminders({})[0].enabled, false);
  assert.equal(await service.tick(), 0);
  assert.equal(attempts, 3);
  assert.equal(row.id, 1);
});

test('账号复核失败时不认领到期提醒', async t => {
  const f = fixture(t);
  f.service.addReminder({ botId: '10001', targetType: 'private', userId: '10002', content: '喝水', triggerAt: NOW - 1000 });
  const service = new ReminderService(f.dataDir, f.store, {
    onebot: f.onebot, getBotId: async () => { throw new Error('QQ 离线'); }, now: f.now,
  });
  t.after(() => service.close());
  assert.equal(await service.tick(), 0);
  assert.equal(service.listReminders({})[0].enabled, true);
  assert.equal(service.listReminders({})[0].lastAttemptAt, null);
});

test('OneBot 网络状态不明确时不重发以免重复提醒', async t => {
  const f = fixture(t);
  f.service.addReminder({ botId: '10001', targetType: 'private', userId: '10002', content: '喝水', triggerAt: NOW - 1000 });
  let attempts = 0;
  const service = new ReminderService(f.dataDir, f.store, {
    onebot: async () => { attempts++; throw Object.assign(new Error('网络状态不明确'), {
      code: 'ONEBOT_FAILURE', errorKind: 'rejected', retcode: 1006514, qqSessionReason: 'network',
    }); },
    getBotId: async () => '10001', now: f.now,
  });
  t.after(() => service.close());
  assert.equal(await service.tick(), 0);
  assert.equal(service.listReminders({})[0].enabled, false);
  f.advance(600_000);
  assert.equal(await service.tick(), 0);
  assert.equal(attempts, 1);
});

test('批量发送中账号切换时其余提醒保持待发', async t => {
  const f = fixture(t);
  for (const content of ['第一条', '第二条']) {
    f.service.addReminder({ botId: '10001', targetType: 'private', userId: '10002', content, triggerAt: NOW - 1000 });
  }
  let checks = 0;
  const service = new ReminderService(f.dataDir, f.store, {
    onebot: f.onebot, getBotId: async () => ++checks <= 2 ? '10001' : '99999', now: f.now,
  });
  t.after(() => service.close());
  assert.equal(await service.tick(), 1);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].params.message, '第一条');
  assert.deepEqual(service.listReminders({}).map(row => row.enabled), [false, true]);
  assert.equal(service.listReminders({})[1].lastAttemptAt, null);
});

test('周期提醒发送后推进到下一次时间', async t => {
  const f = fixture(t);
  const timing = parseReminderTime('每天09:00', NOW);
  const reminder = f.service.addReminder({ botId: '10001', targetType: 'group', groupId: '10003', userId: '10002',
    content: '吃药', triggerAt: timing.triggerAt - 86400000, repeat: 'daily' });
  assert.equal(await f.service.tick(), 1);
  const saved = f.service.listReminders({}).find(item => item.id === reminder.id);
  assert.equal(saved.enabled, true);
  assert.equal(saved.triggerAt, timing.triggerAt);
  assert.equal(saved.lastSentAt, NOW);
  assert.equal(await f.service.tick(), 0);
  assert.equal(f.calls.length, 1);
});

test('配置停用或目标被移出白名单时跳过发送', async t => {
  const f = fixture(t);
  f.service.addReminder({ botId: '10001', targetType: 'group', groupId: '10003', userId: '10002', content: '群提醒', triggerAt: NOW - 1000 });
  f.service.addReminder({ botId: '10001', targetType: 'private', userId: '10002', content: '私聊提醒', triggerAt: NOW - 1000 });
  f.store.config.allowedGroups = [];
  f.store.config.allowedPrivateUsers = [];
  assert.equal(await f.service.tick(), 0);
  assert.equal(f.calls.length, 0);
  assert.ok(f.logs.some(args => String(args[1]).includes('白名单')));

  f.store.config.allowedGroups = ['10003'];
  f.store.config.allowedPrivateUsers = ['10002'];
  f.store.config.enabled = false;
  assert.equal(await f.service.tick(), 0);
  assert.equal(f.calls.length, 0);
});

test('私聊提醒只发送正文，群提醒带 CQ @', async t => {
  const f = fixture(t);
  f.service.addReminder({ botId: '10001', targetType: 'private', userId: '10002', content: '该休息了', triggerAt: NOW - 1 });
  assert.equal(await f.service.tick(), 1);
  assert.equal(f.calls[0].action, 'send_private_msg');
  assert.equal(f.calls[0].params.user_id, '10002');
  assert.equal(f.calls[0].params.message, '该休息了');
});

test('parseReminderCommand 识别列表、取消与三种添加写法', () => {
  assert.deepEqual(parseReminderCommand(groupEvent('/提醒 列表')), { mode: 'list' });
  assert.deepEqual(parseReminderCommand(groupEvent('#提醒 列表')), { mode: 'list' });
  assert.deepEqual(parseReminderCommand(groupEvent('/提醒 取消 12')), { mode: 'cancel', id: 12 });
  assert.deepEqual(parseReminderCommand(groupEvent('/提醒 取消#3')), { mode: 'cancel', id: 3 });
  assert.deepEqual(parseReminderCommand(groupEvent('/提醒 5分钟后 喝水')), { mode: 'add', time: '5分钟后', content: '喝水' });
  assert.deepEqual(parseReminderCommand(groupEvent('/提醒 明天8:00 开会')), { mode: 'add', time: '明天8:00', content: '开会' });
  assert.deepEqual(parseReminderCommand(groupEvent('/提醒 2026-12-01 18:30 交报告')), { mode: 'add', time: '2026-12-01 18:30', content: '交报告' });
  assert.deepEqual(parseReminderCommand(groupEvent('/提醒 每周三 09:00 例会')), { mode: 'add', time: '每周三09:00', content: '例会' });
  assert.equal(parseReminderCommand(groupEvent('提醒 明天8:00 开会')), null, '必须有 / 或 # 前缀');
  assert.equal(parseReminderCommand(groupEvent('提醒 列表')), null, '裸「提醒」不匹配');
  assert.equal(parseReminderCommand(groupEvent('提醒 明天8:00')), null, '缺少前缀');
  assert.equal(parseReminderCommand(groupEvent('/提醒')), null);
  assert.equal(parseReminderCommand(groupEvent('今天天气不错')), null);
});

test('ReminderCommands 完成设置、列表与取消并回复', async t => {
  const f = fixture(t);
  const commands = new ReminderCommands(f.store, f.service, { onebot: f.onebot });
  t.after(() => commands.close());

  const fenced = await (async () => {
    const result = commands.receive(groupEvent('/提醒 5分钟后 喝水'));
    await Promise.all([...commands.jobs]);
    return result;
  })();
  assert.deepEqual(fenced, { accepted: true, plugin: 'reminders' });
  assert.equal(f.service.listReminders({}).length, 1);
  assert.equal(f.service.listReminders({})[0].triggerAt, NOW + 300000);
  assert.match(replyText(f.calls.at(-1)), /已设置提醒 #1：2026-11-18 10:05/);
  assert.equal(f.calls.at(-1).params.message[0].type, 'at');

  const result = commands.receive(groupEvent('/提醒 列表', { message_id: 2 }));
  assert.deepEqual(result, { accepted: true, plugin: 'reminders' });
  await Promise.all([...commands.jobs]);
  assert.match(replyText(f.calls.at(-1)), /#1 2026-11-18 10:05：喝水/);

  const cancelled = commands.receive(groupEvent('/提醒 取消 1', { message_id: 3 }));
  assert.deepEqual(cancelled, { accepted: true, plugin: 'reminders' });
  await Promise.all([...commands.jobs]);
  assert.match(replyText(f.calls.at(-1)), /已取消提醒 #1/);
  assert.equal(f.service.listReminders({}).length, 0);

  const invalid = commands.receive(groupEvent('/提醒 366天后 太久', { message_id: 4 }));
  assert.deepEqual(invalid, { accepted: true, plugin: 'reminders' });
  await Promise.all([...commands.jobs]);
  assert.match(replyText(f.calls.at(-1)), /无法识别提醒时间/);
});

test('ReminderCommands 拒绝未授权、停用与重复消息', async t => {
  const f = fixture(t);
  const commands = new ReminderCommands(f.store, f.service, { onebot: f.onebot });
  t.after(() => commands.close());

  assert.equal(commands.receive(groupEvent('/提醒 5分钟后 喝水', { message_id: 90 })).accepted, true);
  await Promise.all([...commands.jobs]);
  assert.equal(commands.receive(groupEvent('/提醒 5分钟后 喝水', { message_id: 90 })).ignored, 'duplicate');

  f.store.config.allowedGroups = [];
  assert.deepEqual(commands.receive(groupEvent('/提醒 列表', { message_id: 91 })), { ignored: 'reminders_unauthorized' });
  f.store.config.allowedGroups = ['10003'];
  f.store.config.remindersEnabled = false;
  assert.deepEqual(commands.receive(groupEvent('/提醒 列表', { message_id: 92 })), { ignored: 'reminders_unauthorized' });
  f.store.config.remindersEnabled = true;
  assert.equal(commands.receive(groupEvent('普通聊天', { message_id: 93 })), null);
});

test('ReminderCommands 不允许取消他人的提醒，管理员可以', async t => {
  const f = fixture(t);
  const commands = new ReminderCommands(f.store, f.service, { onebot: f.onebot });
  t.after(() => commands.close());
  f.service.addReminder({ botId: '10001', targetType: 'group', groupId: '10003', userId: '10002', content: '喝水', triggerAt: NOW + 60000 });
  const denied = commands.receive(groupEvent('/提醒 取消 1', { user_id: 10004, message_id: 2 }));
  await Promise.all([...commands.jobs]);
  assert.deepEqual(denied, { accepted: true, plugin: 'reminders' });
  assert.match(replyText(f.calls.at(-1)), /没有找到可取消的提醒 #1/);
  assert.equal(f.service.listReminders({}).length, 1);

  const admin = commands.receive(groupEvent('/提醒 取消 1', { user_id: 10004, message_id: 3, sender: { role: 'admin' } }));
  await Promise.all([...commands.jobs]);
  assert.deepEqual(admin, { accepted: true, plugin: 'reminders' });
  assert.match(replyText(f.calls.at(-1)), /已取消提醒 #1/);
  assert.equal(f.service.listReminders({}).length, 0);
});

test('私聊提醒命令不能查看或取消同用户的群提醒', async t => {
  const f = fixture(t);
  const commands = new ReminderCommands(f.store, f.service, { onebot: f.onebot });
  t.after(() => commands.close());
  f.service.addReminder({ botId: '10001', targetType: 'group', groupId: '10003', userId: '10002', content: '群内事项', triggerAt: NOW + 60000 });
  commands.receive(privateEvent('/提醒 列表', { message_id: 201 }));
  await Promise.all([...commands.jobs]);
  assert.match(replyText(f.calls.at(-1)), /当前没有待发送的提醒/);
  commands.receive(privateEvent('/提醒 取消 1', { message_id: 202 }));
  await Promise.all([...commands.jobs]);
  assert.match(replyText(f.calls.at(-1)), /没有找到可取消的提醒/);
  assert.equal(f.service.listReminders({})[0].enabled, true);
});
