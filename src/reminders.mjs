import { DatabaseSync } from 'node:sqlite';
import { chmodSync, closeSync, lstatSync, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { extractCommandText } from './images.mjs';
import { onebotFailureInfo } from './onebot-errors.mjs';

const BEIJING_OFFSET = 8 * 3600000;
const DAY = 86400000;
const MAX_SEND_ATTEMPTS = 3;
const RETRY_DELAYS = [60_000, 5 * 60_000];
const repeats = new Set(['none', 'daily', 'workdays', 'weekly']);
const weekdayNumber = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 0, 天: 0 };
const qq = value => /^\d{5,20}$/.test(String(value));
const beijing = ms => new Date(ms + BEIJING_OFFSET);
const beijingToUtc = (year, month, day, hour, minute) => Date.UTC(year, month, day, hour, minute, 0, 0) - BEIJING_OFFSET;
const timeOf = (hour, minute) => Number.isInteger(hour) && hour >= 0 && hour <= 23
  && Number.isInteger(minute) && minute >= 0 && minute <= 59;

export function formatBeijingTime(ms) {
  return new Date(ms + BEIJING_OFFSET).toISOString().slice(0, 16).replace('T', ' ');
}

export function computeNextTriggerAt(triggerAt, repeat, nowMs) {
  if (!Number.isFinite(triggerAt) || !Number.isFinite(nowMs)) return null;
  if (repeat === 'none') return triggerAt;
  if (!repeats.has(repeat)) return triggerAt;
  let at = triggerAt;
  if (repeat === 'daily') {
    while (at <= nowMs) at += DAY;
    return at;
  }
  if (repeat === 'weekly') {
    while (at <= nowMs) at += 7 * DAY;
    return at;
  }
  // workdays: skip Saturday and Sunday while keeping the same Beijing wall clock.
  while (at <= nowMs) {
    at += DAY;
    const weekday = beijing(at).getUTCDay();
    if (weekday === 6) at += 2 * DAY;
    else if (weekday === 0) at += DAY;
  }
  return at;
}

function parseAbsolute(expr, nowMs) {
  const match = /^(\d{4})-(\d{1,2})-(\d{1,2})\s+(\d{1,2}):(\d{2})$/.exec(expr);
  if (!match) return null;
  const [year, month, day, hour, minute] = match.slice(1).map(Number);
  if (!timeOf(hour, minute) || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const triggerAt = beijingToUtc(year, month - 1, day, hour, minute);
  const check = beijing(triggerAt);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return null;
  return triggerAt > nowMs ? { triggerAt, repeat: 'none' } : null;
}

function parseRelative(expr, nowMs) {
  const match = /^(\d+)\s*(秒|分钟|小时|天)后$/.exec(expr);
  if (!match) return null;
  const amount = Number(match[1]);
  if (!Number.isSafeInteger(amount) || amount < 1) return null;
  const unit = { 秒: 1000, 分钟: 60000, 小时: 3600000, 天: DAY }[match[2]];
  const duration = amount * unit;
  if (!Number.isSafeInteger(duration) || duration > 365 * DAY) return null;
  return { triggerAt: nowMs + duration, repeat: 'none' };
}

function parseRecurring(expr, nowMs) {
  const match = /^(每天|工作日|每周([一二三四五六日天]))\s*(\d{1,2}):(\d{2})$/.exec(expr);
  if (!match) return null;
  const hour = Number(match[3]), minute = Number(match[4]);
  if (!timeOf(hour, minute)) return null;
  const today = beijing(nowMs);
  const todayAt = beijingToUtc(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate(), hour, minute);
  if (match[1] === '每天') {
    return { triggerAt: computeNextTriggerAt(todayAt, 'daily', nowMs), repeat: 'daily' };
  }
  if (match[1] === '工作日') {
    return { triggerAt: computeNextTriggerAt(todayAt, 'workdays', nowMs), repeat: 'workdays' };
  }
  const target = weekdayNumber[match[2]];
  const delta = (target - today.getUTCDay() + 7) % 7;
  const anchor = beijingToUtc(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + delta, hour, minute);
  return { triggerAt: computeNextTriggerAt(anchor, 'weekly', nowMs), repeat: 'weekly' };
}

function parseDayBoundTime(expr, nowMs) {
  const match = /^(今天|明天|后天|)\s*(\d{1,2}):(\d{2})$/.exec(expr);
  if (!match) return null;
  const hour = Number(match[2]), minute = Number(match[3]);
  if (!timeOf(hour, minute)) return null;
  const today = beijing(nowMs);
  const dayOffset = { 今天: 0, 明天: 1, 后天: 2, '': 0 }[match[1]];
  const triggerAt = beijingToUtc(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + dayOffset, hour, minute);
  if (match[1] === '') return { triggerAt: triggerAt > nowMs ? triggerAt : triggerAt + DAY, repeat: 'none' };
  return triggerAt > nowMs ? { triggerAt, repeat: 'none' } : null;
}

// Parse a Beijing-time reminder expression into an absolute trigger timestamp and repeat rule.
export function parseReminderTime(expr, nowMs = Date.now()) {
  if (typeof expr !== 'string' || !Number.isFinite(nowMs)) return null;
  const value = expr.trim();
  if (!value) return null;
  return parseAbsolute(value, nowMs)
    || parseRelative(value, nowMs)
    || parseRecurring(value, nowMs)
    || parseDayBoundTime(value, nowMs);
}

const groupAllowed = (config, group) => (Array.isArray(config?.allowedGroups) ? config.allowedGroups : [])
  .some(item => String(typeof item === 'string' ? item : item?.id) === String(group));
const privateAllowed = (config, user) => Array.isArray(config?.allowedPrivateUsers) && config.allowedPrivateUsers.includes(String(user));

const reminderRow = row => row && ({
  id: Number(row.id), botId: row.bot_id, targetType: row.target_type, groupId: row.group_id,
  userId: row.user_id, userName: row.user_name, content: row.content, triggerAt: Number(row.trigger_at),
  repeat: row.repeat, enabled: Boolean(row.enabled),
  lastSentAt: row.last_sent_at === null || row.last_sent_at === undefined ? null : Number(row.last_sent_at),
  retryCount: Number(row.retry_count || 0),
  lastAttemptAt: row.claimed_at == null ? null : Number(row.claimed_at),
  createdAt: Number(row.created_at),
});

export class ReminderService {
  constructor(dataDir = ':memory:', store, { onebot, getBotId = null, log = () => {}, now = () => Date.now() } = {}) {
    this.store = store || {}; this.onebot = onebot; this.getBotId = getBotId; this.log = log; this.now = now; this.closed = false; this.running = false;
    let path = ':memory:';
    if (dataDir !== ':memory:') {
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      path = join(dataDir, 'reminders.sqlite');
      for (const name of [path, `${path}-wal`, `${path}-shm`]) {
        try { if (lstatSync(name).isSymbolicLink()) throw new Error('提醒数据库不能是符号链接'); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      closeSync(openSync(path, 'a', 0o600)); chmodSync(path, 0o600);
    }
    this.path = path;
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS reminders (
        id INTEGER PRIMARY KEY AUTOINCREMENT, bot_id TEXT NOT NULL DEFAULT '', target_type TEXT NOT NULL,
        group_id TEXT NOT NULL DEFAULT '', user_id TEXT NOT NULL, user_name TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL, trigger_at INTEGER NOT NULL, repeat TEXT NOT NULL DEFAULT 'none',
        enabled INTEGER NOT NULL DEFAULT 1, last_sent_at INTEGER, created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS reminder_due ON reminders(enabled, trigger_at);
    `);
    const columns = new Set(this.db.prepare('PRAGMA table_info(reminders)').all().map(row => row.name));
    if (!columns.has('retry_count')) this.db.exec('ALTER TABLE reminders ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0');
    if (!columns.has('retry_due_at')) this.db.exec('ALTER TABLE reminders ADD COLUMN retry_due_at INTEGER');
    if (!columns.has('claimed_at')) this.db.exec('ALTER TABLE reminders ADD COLUMN claimed_at INTEGER');
  }
  addReminder({ botId = '', targetType, groupId = '', userId, userName = '', content, triggerAt, repeat = 'none' } = {}) {
    if (this.closed) throw new Error('提醒服务已关闭');
    if (!['group', 'private'].includes(targetType)) throw new Error('提醒目标类型无效');
    if (!qq(userId)) throw new Error('提醒用户账号无效');
    if (targetType === 'group' && !qq(groupId)) throw new Error('提醒群号无效');
    if (typeof content !== 'string' || !content.trim() || content.trim().length > 500) throw new Error('提醒内容应为 1-500 字');
    if (!Number.isSafeInteger(triggerAt) || triggerAt <= 0) throw new Error('提醒时间无效');
    if (!repeats.has(repeat)) throw new Error('提醒重复规则无效');
    const result = this.db.prepare(`INSERT INTO reminders(bot_id, target_type, group_id, user_id, user_name, content, trigger_at, repeat, enabled, created_at)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`).run(String(botId || ''), targetType,
      targetType === 'group' ? String(groupId) : '', String(userId), String(userName || '').slice(0, 100),
      content.trim(), triggerAt, repeat, this.now());
    return reminderRow(this.db.prepare('SELECT * FROM reminders WHERE id = ?').get(Number(result.lastInsertRowid)));
  }
  listReminders({ botId, groupId, userId, limit = 20, offset = 0 } = {}) {
    const where = [], values = [];
    if (botId !== undefined) { where.push('bot_id = ?'); values.push(String(botId)); }
    if (groupId !== undefined) { where.push('group_id = ?'); values.push(String(groupId)); }
    if (userId !== undefined) { where.push('user_id = ?'); values.push(String(userId)); }
    const size = Math.max(1, Math.min(100, Number(limit) || 20));
    const skip = Math.max(0, Number(offset) || 0);
    const sql = `SELECT * FROM reminders${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY trigger_at, id LIMIT ? OFFSET ?`;
    return this.db.prepare(sql).all(...values, size, skip).map(reminderRow);
  }
  cancelReminder(id, requesterFilter = {}) {
    const reminderId = Number(id);
    if (!Number.isSafeInteger(reminderId) || reminderId <= 0) return false;
    const where = ['id = ?'], values = [reminderId];
    if (requesterFilter?.botId !== undefined) { where.push('bot_id = ?'); values.push(String(requesterFilter.botId)); }
    if (requesterFilter?.targetType !== undefined) { where.push('target_type = ?'); values.push(String(requesterFilter.targetType)); }
    if (requesterFilter?.groupId !== undefined) { where.push('group_id = ?'); values.push(String(requesterFilter.groupId)); }
    if (requesterFilter?.userId !== undefined) { where.push('user_id = ?'); values.push(String(requesterFilter.userId)); }
    return this.db.prepare(`DELETE FROM reminders WHERE ${where.join(' AND ')}`).run(...values).changes > 0;
  }
  // Claim each row immediately before sending. A crash can then strand only the in-flight delivery.
  async tick() {
    if (this.closed || this.running) return 0;
    this.running = true;
    try {
      let config = this.store.config || {};
      if (!config.enabled || config.remindersEnabled === false) return 0;
      const now = this.now();
      if (!this.db.prepare(`SELECT 1 FROM reminders WHERE enabled = 1
        AND (retry_due_at <= ? OR (retry_due_at IS NULL AND trigger_at <= ?)) LIMIT 1`).get(now, now)) return 0;
      // Never use a stale self_id from a previous webhook delivery for scheduled sends.
      let botId = '';
      if (this.getBotId) {
        try { botId = String(await this.getBotId() || ''); }
        catch (error) { this.log('warn', `提醒账号复核失败：${error?.message || '未知错误'}`); return 0; }
        if (!qq(botId)) return 0;
      }
      if (this.closed) return 0;
      const due = this.db.prepare(`SELECT * FROM reminders WHERE enabled = 1
        AND (retry_due_at <= ? OR (retry_due_at IS NULL AND trigger_at <= ?))
        AND bot_id = ? ORDER BY COALESCE(retry_due_at, trigger_at), id LIMIT 50`).all(now, now, botId);
      let sent = 0;
      for (const row of due) {
        if (this.closed) break;
        let accountMatches = true;
        if (this.getBotId) {
          try { accountMatches = String(await this.getBotId() || '') === botId; }
          catch { accountMatches = false; }
        }
        config = this.store.config || {};
        if (!config.enabled || config.remindersEnabled === false || !accountMatches || this.closed) break;
        const group = row.target_type === 'group';
        if (group ? !groupAllowed(config, row.group_id) : !privateAllowed(config, row.user_id)) {
          this.log('warn', `提醒目标已不在白名单，跳过发送 #${row.id}`);
          continue;
        }
        const attemptAt = this.now();
        const guard = `id = ? AND bot_id = ? AND enabled = 1 AND trigger_at = ?
          AND (retry_due_at <= ? OR (retry_due_at IS NULL AND trigger_at <= ?))`;
        const values = [row.id, botId, row.trigger_at, attemptAt, attemptAt];
        const changed = row.repeat === 'none'
          ? this.db.prepare(`UPDATE reminders SET enabled = 0, retry_due_at = NULL, claimed_at = ? WHERE ${guard}`).run(attemptAt, ...values).changes
          : this.db.prepare(`UPDATE reminders SET trigger_at = ?, retry_due_at = NULL, claimed_at = ? WHERE ${guard}`)
            .run(computeNextTriggerAt(Number(row.trigger_at), row.repeat, attemptAt), attemptAt, ...values).changes;
        if (!changed) continue;
        const message = group
          ? [{ type: 'at', data: { qq: String(row.user_id) } }, { type: 'text', data: { text: ` ${row.content}` } }]
          : row.content;
        try {
          if (!this.onebot) throw new Error('未配置发送接口');
          await this.onebot(group ? 'send_group_msg' : 'send_private_msg',
            group ? { group_id: row.group_id, message } : { user_id: row.user_id, message }, config, 30);
          sent++;
          if (!this.closed) this.db.prepare(`UPDATE reminders SET retry_count = 0, claimed_at = NULL, last_sent_at = ?
            WHERE id = ? AND claimed_at = ?`).run(attemptAt, row.id, attemptAt);
        } catch (error) {
          const { kind, retcode } = onebotFailureInfo(error);
          const attempts = Number(row.retry_count || 0) + 1;
          const definitelyUnsent = ['auth', 'unreachable'].includes(kind)
            || (kind === 'rejected' && retcode !== 1006514 && error?.qqSessionReason !== 'network');
          if (definitelyUnsent && attempts < MAX_SEND_ATTEMPTS && !this.closed) {
            const retryAt = attemptAt + RETRY_DELAYS[attempts - 1];
            this.db.prepare(`UPDATE reminders SET enabled = 1, trigger_at = ?, retry_due_at = ?, retry_count = ?, claimed_at = NULL
              WHERE id = ? AND claimed_at = ?`).run(row.trigger_at, retryAt, attempts, row.id, attemptAt);
          } else if (row.retry_count && !this.closed) {
            this.db.prepare('UPDATE reminders SET retry_count = 0 WHERE id = ? AND claimed_at = ?').run(row.id, attemptAt);
          }
          this.log('error', `提醒 #${row.id} 发送失败（${kind}）：${error?.message || '未知错误'}`);
        }
      }
      return sent;
    } finally {
      this.running = false;
    }
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    try { this.db.close(); } catch { /* already closed */ }
  }
}

const commandTimePatterns = [
  /^(\d{4}-\d{1,2}-\d{1,2}\s+\d{1,2}:\d{2})\s+([\s\S]+)$/,
  /^(\d+\s*(?:秒钟?|分钟|小时|天)后)\s+([\s\S]+)$/,
  /^((?:今天|明天|后天|每天|工作日|每周[一二三四五六日天])\s*\d{1,2}:\d{2})\s+([\s\S]+)$/,
  /^(\d{1,2}:\d{2})\s+([\s\S]+)$/,
];

export function parseReminderCommand(event) {
  const extracted = extractCommandText(event?.message, event?.self_id, { allowMedia: false, allowAtOther: false });
  if (!extracted) return null;
  const match = /^\s*[/#]提醒(?=$|\s)([\s\S]*)$/.exec(extracted.text);
  if (!match) return null;
  const arg = match[1].trim();
  if (!arg) return null;
  if (arg === '列表' || arg.toLowerCase() === 'list') return { mode: 'list' };
  const cancel = /^取消\s*#?(\d+)$/.exec(arg);
  if (cancel) return { mode: 'cancel', id: Number(cancel[1]) };
  for (const pattern of commandTimePatterns) {
    const parts = pattern.exec(arg);
    if (parts) {
      const content = parts[2].trim();
      if (content) return { mode: 'add', time: parts[1].replace(/\s+/g, ' ').replace(/^(今天|明天|后天|每天|工作日|每周[一二三四五六日天]) /, '$1'), content };
    }
  }
  return null;
}

const repeatLabel = repeat => ({ daily: '（每天）', workdays: '（工作日）', weekly: '（每周）' }[repeat] || '');
const usage = '发送「/提醒 5分钟后 喝水」「/提醒 明天08:30 开会」「/提醒 每天09:00 吃药」「/提醒 2026-12-01 18:00 交报告」；查看「/提醒 列表」；取消「/提醒 取消 编号」。';

export class ReminderCommands {
  constructor(store, reminderService, { onebot, log = () => {}, now = Date.now } = {}) {
    this.store = store; this.service = reminderService; this.onebot = onebot; this.log = log; this.now = now;
    this.closed = false; this.jobs = new Set(); this.seen = new Map();
  }
  authorized(event) {
    const config = this.store?.config || {};
    if (this.closed || !config.enabled || config.remindersEnabled === false) return false;
    return event.message_type === 'group' ? groupAllowed(config, event.group_id) : privateAllowed(config, event.user_id);
  }
  async reply(event, text) {
    const group = event.message_type === 'group';
    await this.onebot(group ? 'send_group_msg' : 'send_private_msg', {
      ...(group ? { group_id: event.group_id } : { user_id: event.user_id }),
      message: [...(group ? [{ type: 'at', data: { qq: String(event.user_id) } }] : []), { type: 'text', data: { text } }],
    }, this.store.config, 30);
  }
  receive(event) {
    const parsed = parseReminderCommand(event);
    if (!parsed) return null;
    if (!event || event.post_type !== 'message' || !['group', 'private'].includes(event.message_type)
      || !qq(event.self_id) || !qq(event.user_id) || String(event.self_id) === String(event.user_id)
      || (event.message_type === 'group' && !qq(event.group_id)) || event.message_id == null) {
      return { ignored: 'reminders_unauthorized' };
    }
    if (!this.authorized(event)) return { ignored: 'reminders_unauthorized' };
    const group = event.message_type === 'group';
    const now = this.now();
    const key = `${event.self_id}:${group ? `group:${event.group_id}` : `private:${event.user_id}`}:${event.message_id}`;
    for (const [id, at] of this.seen) if (now - at > 600000) this.seen.delete(id);
    if (this.seen.has(key)) return { ignored: 'duplicate' };
    this.seen.set(key, now);
    if (this.seen.size > 2000) this.seen.delete(this.seen.keys().next().value);
    const job = this.handle(event, parsed).catch(error => {
      this.log('error', `提醒命令处理失败：${error?.message || '未知错误'}`);
    }).finally(() => this.jobs.delete(job));
    this.jobs.add(job);
    return { accepted: true, plugin: 'reminders' };
  }
  async handle(event, parsed) {
    const group = event.message_type === 'group';
    const scope = group ? { botId: String(event.self_id), groupId: String(event.group_id), userId: String(event.user_id) }
      : { botId: String(event.self_id), groupId: '', userId: String(event.user_id) };
    try {
      if (parsed.mode === 'list') {
        const items = this.service.listReminders({ ...scope, limit: 100 }).filter(item => item.enabled).slice(0, 20);
        const body = items.length
          ? `待发送的提醒：\n${items.map(item => `#${item.id} ${formatBeijingTime(item.triggerAt)}${repeatLabel(item.repeat)}：${item.content}`).join('\n')}`
          : '当前没有待发送的提醒。';
        await this.reply(event, body);
        return { mode: 'list', count: items.length };
      }
      if (parsed.mode === 'cancel') {
        const admin = group && ['admin', 'owner'].includes(event.sender?.role);
        const filter = admin ? { botId: String(event.self_id), groupId: String(event.group_id) } : scope;
        const ok = this.service.cancelReminder(parsed.id, filter);
        await this.reply(event, ok ? `已取消提醒 #${parsed.id}。` : `没有找到可取消的提醒 #${parsed.id}。`);
        return { mode: 'cancel', id: parsed.id, cancelled: ok };
      }
      const timing = parseReminderTime(parsed.time, this.service.now());
      if (!timing) {
        await this.reply(event, `无法识别提醒时间「${parsed.time}」。\n${usage}`);
        return { mode: 'add', error: 'invalid_time' };
      }
      const reminder = this.service.addReminder({
        botId: String(event.self_id), targetType: group ? 'group' : 'private', groupId: group ? String(event.group_id) : '',
        userId: String(event.user_id), userName: String(event.sender?.card || event.sender?.nickname || ''),
        content: parsed.content, triggerAt: timing.triggerAt, repeat: timing.repeat,
      });
      await this.reply(event, `已设置提醒 #${reminder.id}：${formatBeijingTime(reminder.triggerAt)}${repeatLabel(reminder.repeat)}提醒你「${reminder.content}」。`);
      return { mode: 'add', reminder };
    } catch (error) {
      this.log('error', `提醒命令处理失败：${error?.message || '未知错误'}`);
      await this.reply(event, '提醒操作失败，请稍后重试。').catch(() => {});
      return { mode: parsed.mode, error: 'failed' };
    }
  }
  close() { this.closed = true; }
}
