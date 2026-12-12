import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { extractCommandText } from './images.mjs';
import { atomicWriteJson, quarantineCorruptFile, sanitizeJsonValue } from './security.mjs';

const TRIGGER_PATTERN = /^[/#][^\s]{1,32}$/;
const GROUP_PATTERN = /^\d{5,20}$/;
const MATCH_TYPES = new Set(['exact', 'prefix']);
const ACTION_TYPES = new Set(['reply', 'ai_prompt']);
const MAX_RULES = 100;
const MAX_GROUPS = 500;
const MAX_CONTENT_LENGTH = 4000;
const SEEN_TTL_MS = 10 * 60 * 1000;

function fail(message) {
  throw new Error(message);
}

function normalizeBoolean(value, fallback) {
  return value === undefined ? fallback : Boolean(value);
}

function normalizeCooldown(value, label) {
  if (value === undefined) return 0;
  const seconds = Number(value);
  if (!Number.isInteger(seconds) || seconds < 0 || seconds > 3600) {
    fail(`${label} cooldownSeconds 必须是 0–3600 的整数`);
  }
  return seconds;
}

function normalizeGroups(value, label) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) fail(`${label} groups 必须是数组`);
  if (value.length > MAX_GROUPS) fail(`${label} groups 最多 ${MAX_GROUPS} 个群`);
  const seen = new Set();
  const groups = [];
  for (const item of value) {
    const groupId = typeof item === 'string' ? item.trim() : '';
    if (!GROUP_PATTERN.test(groupId)) fail(`${label} groups 每项必须是 5–20 位群号`);
    if (seen.has(groupId)) continue;
    seen.add(groupId);
    groups.push(groupId);
  }
  return groups;
}

/**
 * 校验并规范化单条自定义指令规则；id 缺失时可按需生成。
 */
function normalizeRule(input, index, { generateId = false } = {}) {
  const label = `第 ${index + 1} 条规则`;
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail(`${label}必须是对象`);

  let id = typeof input.id === 'string' ? input.id.trim() : '';
  if (!id) {
    if (!generateId) fail(`${label}缺少 id`);
    id = randomUUID().replaceAll('-', '').slice(0, 12);
  }
  if (id.length > 64) fail(`${label} id 长度不能超过 64`);

  const trigger = typeof input.trigger === 'string' ? input.trigger : '';
  if (!TRIGGER_PATTERN.test(trigger)) {
    fail(`${label} trigger 必须以 / 或 # 开头，且不含空白、长度 2–33`);
  }

  const matchType = input.matchType === undefined ? 'exact' : String(input.matchType);
  if (!MATCH_TYPES.has(matchType)) fail(`${label} matchType 必须是 exact 或 prefix`);

  const actionType = input.actionType === undefined ? 'reply' : String(input.actionType);
  if (!ACTION_TYPES.has(actionType)) fail(`${label} actionType 必须是 reply 或 ai_prompt`);

  const content = typeof input.content === 'string' ? input.content.trim() : '';
  if (!content) fail(`${label} content 不能为空`);
  if (content.length > MAX_CONTENT_LENGTH) fail(`${label} content 不能超过 ${MAX_CONTENT_LENGTH} 字`);

  return {
    id,
    trigger,
    matchType,
    actionType,
    content,
    groups: normalizeGroups(input.groups, label),
    allowPrivate: normalizeBoolean(input.allowPrivate, false),
    cooldownSeconds: normalizeCooldown(input.cooldownSeconds, label),
    enabled: normalizeBoolean(input.enabled, true)
  };
}

/**
 * 校验规则数组：数量、字段格式、case-insensitive trigger 与 id 唯一性。
 */
export function validateCustomCommandRules(rules) {
  if (!Array.isArray(rules)) fail('自定义指令规则必须是数组');
  if (rules.length > MAX_RULES) fail(`自定义指令规则最多 ${MAX_RULES} 条`);

  const normalized = rules.map((rule, index) => normalizeRule(rule, index));
  const triggers = new Set();
  const ids = new Set();
  for (const rule of normalized) {
    const triggerKey = rule.trigger.toLowerCase();
    if (triggers.has(triggerKey)) fail(`trigger 重复：${rule.trigger}`);
    triggers.add(triggerKey);
    if (ids.has(rule.id)) fail(`id 重复：${rule.id}`);
    ids.add(rule.id);
  }
  return normalized;
}

function assertNotSymlink(path) {
  if (existsSync(path) && lstatSync(path).isSymbolicLink()) {
    throw new Error(`自定义指令数据不能是符号链接：${path}`);
  }
}

function cloneRule(rule) {
  return { ...rule, groups: [...rule.groups] };
}

/**
 * 自定义指令规则持久化：单文件 JSON，原子写入，损坏时隔离备份。
 */
export class CustomCommandStore {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.path = join(dataDir, 'custom-commands.json');
    this.corruptBackup = '';
    this.ensureDir();
    this.rules = this.load();
  }

  ensureDir() {
    mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    assertNotSymlink(this.dataDir);
    assertNotSymlink(this.path);
  }

  load() {
    if (!existsSync(this.path)) return [];
    try {
      const parsed = sanitizeJsonValue(JSON.parse(readFileSync(this.path, 'utf8')));
      const rawRules = Array.isArray(parsed) ? parsed : parsed?.rules;
      if (!Array.isArray(rawRules)) throw new Error('自定义指令数据格式错误');
      return validateCustomCommandRules(rawRules);
    } catch {
      this.corruptBackup = quarantineCorruptFile(this.path);
      return [];
    }
  }

  save() {
    this.ensureDir();
    atomicWriteJson(this.path, { version: 1, rules: this.rules });
  }

  list() {
    return this.rules.map(cloneRule);
  }

  replaceAll(rules) {
    this.rules = validateCustomCommandRules(rules);
    this.save();
    return this.list();
  }

  addRule(rule) {
    const normalized = normalizeRule(rule, this.rules.length, { generateId: true });
    if (this.rules.length >= MAX_RULES) fail(`自定义指令规则最多 ${MAX_RULES} 条`);
    const triggerKey = normalized.trigger.toLowerCase();
    if (this.rules.some(item => item.trigger.toLowerCase() === triggerKey)) {
      fail(`trigger 重复：${normalized.trigger}`);
    }
    if (this.rules.some(item => item.id === normalized.id)) fail(`id 重复：${normalized.id}`);
    this.rules.push(normalized);
    this.save();
    return cloneRule(normalized);
  }

  deleteRule(id) {
    const key = String(id ?? '');
    const before = this.rules.length;
    this.rules = this.rules.filter(rule => rule.id !== key);
    if (this.rules.length === before) return false;
    this.save();
    return true;
  }
}

function groupAllowed(config, groupId) {
  const id = String(groupId);
  for (const item of Array.isArray(config?.allowedGroups) ? config.allowedGroups : []) {
    if (typeof item === 'string') {
      if (item === id) return true;
      continue;
    }
    if (item && String(item.id) === id) return true;
  }
  return false;
}

function privateAllowed(config, userId) {
  return Array.isArray(config?.allowedPrivateUsers) && config.allowedPrivateUsers.includes(String(userId));
}

function renderContent(template, input) {
  if (template.includes('{{input}}')) return template.split('{{input}}').join(input);
  if (!input) return template;
  return `${template}${/\s$/.test(template) ? '' : ' '}${input}`;
}

/**
 * 自定义指令分发：reply 直接发固定文本（不消耗模型 tokens），ai_prompt 交由回调处理。
 */
export class CustomCommandDispatcher {
  constructor(store, cmdStore, { onebot, log = () => {}, onAiPrompt = async () => {}, now = () => Date.now() } = {}) {
    this.store = store;
    this.cmdStore = cmdStore;
    this.onebot = onebot;
    this.log = log;
    this.onAiPrompt = onAiPrompt;
    this.now = now;
    this.seen = new Map();
    this.cooldowns = new Map();
    this.jobs = new Set();
    this.closed = false;
  }

  prune(now) {
    for (const map of [this.seen, this.cooldowns]) {
      for (const [key, at] of map) {
        if (now - at > SEEN_TTL_MS) map.delete(key);
      }
    }
  }

  eligibleRules(event, isGroup) {
    const groupId = String(event.group_id ?? '');
    return this.cmdStore.list().filter(rule => {
      if (!rule.enabled) return false;
      if (!isGroup) return rule.allowPrivate;
      return rule.groups.length === 0 || rule.groups.includes(groupId);
    });
  }

  selectRule(rules, text) {
    const lower = text.toLowerCase();
    const exact = rules.find(rule => rule.matchType === 'exact' && rule.trigger.toLowerCase() === lower);
    if (exact) return { rule: exact, input: '' };

    let best = null;
    for (const rule of rules) {
      if (rule.matchType !== 'prefix') continue;
      const trigger = rule.trigger.toLowerCase();
      if (!lower.startsWith(trigger)) continue;
      if (!best || trigger.length > best.trigger.length) best = rule;
    }
    if (!best) return null;
    return { rule: best, input: text.slice(best.trigger.length).trim() };
  }

  receive(event) {
    if (this.closed) return null;
    const extracted = extractCommandText(event?.message, event?.self_id, { allowMedia: true, allowAtOther: false });
    if (!extracted || !extracted.text) return null;

    const config = this.store?.config || {};
    if (!config.enabled || config.customCommandsEnabled === false) return null;
    if (
      !event || event.post_type !== 'message'
      || !['group', 'private'].includes(event.message_type)
      || !GROUP_PATTERN.test(String(event.self_id ?? ''))
      || !GROUP_PATTERN.test(String(event.user_id ?? ''))
      || String(event.self_id) === String(event.user_id)
      || event.message_id == null
    ) {
      return null;
    }

    const isGroup = event.message_type === 'group';
    if (isGroup) {
      if (!GROUP_PATTERN.test(String(event.group_id ?? '')) || !groupAllowed(config, event.group_id)) return null;
    } else if (!privateAllowed(config, event.user_id)) {
      return null;
    }

    const selected = this.selectRule(this.eligibleRules(event, isGroup), extracted.text);
    if (!selected) return null;

    const now = this.now();
    this.prune(now);
    const dedupKey = `${event.self_id}:${event.message_type}:${event.group_id || ''}:${event.message_id}`;
    if (this.seen.has(dedupKey)) return { ignored: 'duplicate' };

    const { rule, input } = selected;
    const cooldownKey = `${rule.id}:${event.user_id}`;
    if (rule.cooldownSeconds > 0) {
      const last = this.cooldowns.get(cooldownKey);
      if (last !== undefined && now - last < rule.cooldownSeconds * 1000) {
        return { ignored: 'cooldown', ruleId: rule.id };
      }
    }

    this.seen.set(dedupKey, now);
    this.cooldowns.set(cooldownKey, now);

    const rendered = renderContent(rule.content, input);
    const job = this.dispatch(event, rule, rendered, isGroup)
      .catch(error => {
        this.log('error', `自定义指令 ${rule.trigger} 执行失败：${error?.message || error}`, {
          source: 'custom_commands',
          userId: String(event.user_id)
        });
      })
      .finally(() => this.jobs.delete(job));
    this.jobs.add(job);

    return { accepted: true, plugin: 'custom-commands', ruleId: rule.id, actionType: rule.actionType };
  }

  async dispatch(event, rule, rendered, isGroup) {
    if (rule.actionType === 'reply') {
      const action = isGroup ? 'send_group_msg' : 'send_private_msg';
      const target = isGroup ? { group_id: event.group_id } : { user_id: event.user_id };
      await this.onebot?.(action, {
        ...target,
        message: [{ type: 'text', data: { text: rendered } }]
      }, this.store?.config, 45);
    } else {
      await this.onAiPrompt(event, rendered, rule);
    }
  }

  close() {
    this.closed = true;
    this.jobs.clear();
    this.seen.clear();
    this.cooldowns.clear();
  }
}
