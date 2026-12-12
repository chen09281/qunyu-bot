import { DatabaseSync } from 'node:sqlite';
import { chmodSync, closeSync, lstatSync, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { groupRule, privateAllowed } from './bot.mjs';
import { extractCommandText } from './images.mjs';

const scopePattern = /^\d{5,20}$/;
const entryLimit = 4000, titleLimit = 120, tagLimit = 200;

function normalizeScope(value) {
  const scope = String(value ?? 'all').trim();
  if (scope === 'all' || scopePattern.test(scope)) return scope;
  throw new Error('知识库范围需为 all 或 5-20 位群号');
}
function normalizeTitle(value) {
  const title = String(value ?? '').trim();
  if (!title || title.length > titleLimit) throw new Error(`知识条目标题需为 1-${titleLimit} 个字符`);
  return title;
}
function normalizeContent(value) {
  const content = String(value ?? '').trim();
  if (!content || content.length > entryLimit) throw new Error(`知识条目正文需为 1-${entryLimit} 个字符`);
  return content;
}
function normalizeTags(value) {
  const tags = String(value ?? '').trim();
  if (tags.length > tagLimit) throw new Error(`知识条目标签不能超过 ${tagLimit} 个字符`);
  return tags;
}
const escapeLike = value => String(value).replace(/[\\%_]/g, char => `\\${char}`);
const toEntry = row => row ? {
  id: Number(row.id), scopeId: row.scope_id, title: row.title, tags: row.tags,
  content: row.content, enabled: Boolean(row.enabled), createdAt: Number(row.created_at), updatedAt: Number(row.updated_at)
} : null;

export class KnowledgeBase {
  constructor(dataDir = ':memory:') {
    this.closed = false;
    let path = ':memory:';
    if (dataDir !== ':memory:') {
      path = join(dataDir, 'knowledge.sqlite');
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      for (const name of [path, `${path}-wal`, `${path}-shm`]) {
        try { if (lstatSync(name).isSymbolicLink()) throw new Error('知识库不能是符号链接'); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      closeSync(openSync(path, 'a', 0o600)); chmodSync(path, 0o600);
    }
    this.path = path;
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS kb_entries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        scope_id TEXT NOT NULL DEFAULT 'all',
        title TEXT NOT NULL,
        tags TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS kb_entries_scope ON kb_entries(scope_id, enabled, updated_at DESC);
    `);
    // 外部内容 FTS5 表由触发器保持同步；trigram 支持中文子串检索。
    this.fts = true;
    try {
      this.db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS kb_fts USING fts5(
        title, tags, content, content='kb_entries', content_rowid='id', tokenize='trigram'
      );`);
    } catch { this.fts = false; }
    if (this.fts) {
      this.db.exec(`
        CREATE TRIGGER IF NOT EXISTS kb_entries_ai AFTER INSERT ON kb_entries BEGIN
          INSERT INTO kb_fts(rowid, title, tags, content) VALUES (new.id, new.title, new.tags, new.content);
        END;
        CREATE TRIGGER IF NOT EXISTS kb_entries_ad AFTER DELETE ON kb_entries BEGIN
          INSERT INTO kb_fts(kb_fts, rowid, title, tags, content) VALUES ('delete', old.id, old.title, old.tags, old.content);
        END;
        CREATE TRIGGER IF NOT EXISTS kb_entries_au AFTER UPDATE ON kb_entries BEGIN
          INSERT INTO kb_fts(kb_fts, rowid, title, tags, content) VALUES ('delete', old.id, old.title, old.tags, old.content);
          INSERT INTO kb_fts(rowid, title, tags, content) VALUES (new.id, new.title, new.tags, new.content);
        END;
      `);
    }
  }
  addEntry({ scopeId = 'all', title, tags = '', content, enabled = true } = {}) {
    if (this.closed) throw new Error('知识库已关闭');
    const now = Date.now();
    const result = this.db.prepare(`INSERT INTO kb_entries(scope_id, title, tags, content, enabled, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(normalizeScope(scopeId), normalizeTitle(title), normalizeTags(tags),
      normalizeContent(content), enabled ? 1 : 0, now, now);
    return this.entry(Number(result.lastInsertRowid));
  }
  entry(id) {
    if (this.closed) return null;
    return toEntry(this.db.prepare('SELECT * FROM kb_entries WHERE id = ?').get(Number(id)));
  }
  updateEntry(id, patch = {}) {
    if (this.closed) return null;
    const entryId = Number(id);
    if (!Number.isSafeInteger(entryId) || entryId <= 0) return null;
    const sets = [], params = [];
    if (patch.title !== undefined) { sets.push('title = ?'); params.push(normalizeTitle(patch.title)); }
    if (patch.tags !== undefined) { sets.push('tags = ?'); params.push(normalizeTags(patch.tags)); }
    if (patch.content !== undefined) { sets.push('content = ?'); params.push(normalizeContent(patch.content)); }
    if (patch.scopeId !== undefined) { sets.push('scope_id = ?'); params.push(normalizeScope(patch.scopeId)); }
    if (patch.enabled !== undefined) { sets.push('enabled = ?'); params.push(patch.enabled ? 1 : 0); }
    if (!sets.length) return this.entry(entryId);
    sets.push('updated_at = ?'); params.push(Date.now(), entryId);
    const result = this.db.prepare(`UPDATE kb_entries SET ${sets.join(', ')} WHERE id = ?`).run(...params);
    return result.changes ? this.entry(entryId) : null;
  }
  deleteEntry(id) {
    if (this.closed) return false;
    const entryId = Number(id);
    if (!Number.isSafeInteger(entryId) || entryId <= 0) return false;
    return Boolean(this.db.prepare('DELETE FROM kb_entries WHERE id = ?').run(entryId).changes);
  }
  listEntries({ scopeId = '', query = '', limit = 50, offset = 0 } = {}) {
    if (this.closed) return { total: 0, items: [] };
    const where = [], params = [], scope = String(scopeId ?? '').trim();
    if (scope) { where.push('scope_id = ?'); params.push(normalizeScope(scope)); }
    const text = String(query ?? '').trim();
    if (text) {
      const like = `%${escapeLike(text.slice(0, 80))}%`;
      where.push("(title LIKE ? ESCAPE '\\' OR tags LIKE ? ESCAPE '\\' OR content LIKE ? ESCAPE '\\')");
      params.push(like, like, like);
    }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = Number(this.db.prepare(`SELECT count(*) AS total FROM kb_entries ${clause}`).get(...params).total);
    const size = Math.min(200, Math.max(1, Number.isSafeInteger(limit) ? limit : 50));
    const start = Math.max(0, Number.isSafeInteger(offset) ? offset : 0);
    const items = this.db.prepare(`SELECT * FROM kb_entries ${clause} ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?`)
      .all(...params, size, start).map(toEntry);
    return { total, items };
  }
  searchRelevant({ groupId = '', query, limit = 3, maxChars = 1800 } = {}) {
    if (this.closed) return [];
    const gid = scopePattern.test(String(groupId ?? '')) ? String(groupId) : '';
    const text = String(query ?? '').trim().slice(0, 120);
    const charLimit = Number.isFinite(maxChars) ? Math.max(0, Math.floor(maxChars)) : 1800;
    const max = Number.isSafeInteger(limit) ? Math.min(20, Math.max(1, limit)) : 3;
    if (!text || !charLimit) return [];
    const scopes = gid ? [gid, 'all'] : ['all'];
    const scopeMarks = scopes.map(() => '?').join(', ');
    // 空白分词与短标题子串匹配优先，未命中时再对长中文无空格问句启用三字滑窗兜底，避免短词更新误命中。
    const tokens = [...new Set(text.split(/\s+/u).filter(Boolean))].slice(0, 8);
    const scores = new Map();
    const bump = (id, amount = 1) => scores.set(id, (scores.get(id) || 0) + amount);
    const matchToken = (token, weight = 1) => {
      let matchedByFts = false;
      if ([...token].length >= 3 && this.fts) {
        try {
          const pattern = `"${token.replace(/"/g, '""')}"`;
          for (const row of this.db.prepare('SELECT rowid AS id FROM kb_fts WHERE kb_fts MATCH ?').all(pattern)) bump(Number(row.id), weight);
          matchedByFts = true;
        } catch { matchedByFts = false; }
      }
      if (matchedByFts) return;
      const like = `%${escapeLike(token)}%`;
      const rows = this.db.prepare(`SELECT id FROM kb_entries WHERE enabled = 1 AND scope_id IN (${scopeMarks})
        AND (title LIKE ? ESCAPE '\\' OR tags LIKE ? ESCAPE '\\' OR content LIKE ? ESCAPE '\\')`)
        .all(...scopes, like, like, like);
      for (const row of rows) bump(Number(row.id), weight);
    };
    for (const token of tokens) matchToken(token, 2);
    // 短标题（如「报销」「请假」）常出现在自然语言问句中部，标题子串命中给固定加权，避免长句漏检。
    const titleRows = this.db.prepare(`SELECT id FROM kb_entries WHERE enabled = 1 AND scope_id IN (${scopeMarks})
      AND length(trim(title)) >= 2 AND instr(lower(?), lower(trim(title))) > 0`).all(...scopes, text);
    for (const row of titleRows) bump(Number(row.id), 4);
    if (!scores.size) {
      const extras = [];
      for (const run of text.match(/\p{Script=Han}{5,}/gu) || []) {
        const chars = [...run];
        for (let i = 0; i + 3 <= chars.length && extras.length < 16; i++) {
          const trigram = chars.slice(i, i + 3).join('');
          if (!tokens.includes(trigram) && !extras.includes(trigram)) extras.push(trigram);
        }
        if (extras.length >= 16) break;
      }
      for (const token of extras) matchToken(token, 1);
    }
    if (!scores.size) return [];
    const ids = [...scores.keys()];
    const marks = ids.map(() => '?').join(', ');
    const rows = this.db.prepare(`SELECT * FROM kb_entries WHERE enabled = 1 AND id IN (${marks}) AND scope_id IN (${scopeMarks})`)
      .all(...ids, ...scopes);
    rows.sort((a, b) => (a.scope_id === gid ? 0 : 1) - (b.scope_id === gid ? 0 : 1)
      || (scores.get(Number(b.id)) || 0) - (scores.get(Number(a.id)) || 0)
      || Number(b.updated_at) - Number(a.updated_at) || Number(b.id) - Number(a.id));
    const result = []; let size = 0;
    for (const row of rows) {
      if (result.length >= max) break;
      const entry = toEntry(row), cost = entry.title.length + entry.tags.length + entry.content.length;
      if (size + cost > charLimit) {
        if (!result.length) { entry.content = entry.content.slice(0, charLimit); result.push(entry); }
        break;
      }
      result.push(entry); size += cost;
    }
    return result;
  }
  buildPromptNote(groupId, query) {
    const entries = this.searchRelevant({ groupId, query, limit: 3, maxChars: 1800 });
    if (!entries.length) return '';
    return ['[群知识库参考资料（如适用请优先依据回答）]',
      ...entries.map(entry => `【${entry.title}】${entry.tags ? `（${entry.tags}）` : ''}\n${entry.content}`)].join('\n\n');
  }
  close() {
    if (this.closed) return;
    try { this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } catch {}
    this.db.close(); this.closed = true;
  }
}

export function parseKnowledgeCommand(event) {
  const extracted = extractCommandText(event?.message, event?.self_id, { allowMedia: false, allowAtOther: false });
  if (!extracted || !extracted.text) return null;
  const match = /^\s*[/#](?:知识库|kb)(?=$|\s)([\s\S]*)$/i.exec(extracted.text);
  if (!match) return null;
  const arg = String(match[1] || '').trim();
  if (!arg || /^(?:帮助|help)$/i.test(arg)) return { action: 'help' };
  if (/^列表(?:\s+\d+)?$/.test(arg)) return { action: 'list' };
  const search = /^查(?:询|找)?\s+([\s\S]+)$/.exec(arg);
  if (search) return { action: 'search', query: search[1].trim() };
  if (arg === '查' || arg === '查询' || arg === '查找') return { action: 'search', query: '' };
  const add = /^添加\s+([\s\S]*)$/.exec(arg);
  if (add) {
    const body = add[1], separator = body.indexOf('|');
    if (separator < 0) return { action: 'add', title: body.trim(), content: '' };
    return { action: 'add', title: body.slice(0, separator).trim(), content: body.slice(separator + 1).trim() };
  }
  const remove = /^删(?:除)?(?:\s+(\d+))?$/.exec(arg);
  if (remove) return { action: 'delete', id: remove[1] ? Number(remove[1]) : null };
  return { action: 'unknown', arg };
}

const helpText = () => [
  '知识库指令：',
  '• /知识库 列表 — 查看本群与全局知识条目',
  '• /知识库 查 <关键词> — 检索知识库',
  '• /知识库 添加 <标题>|<正文> — 添加条目（群内需群主或管理员）',
  '• /知识库 删 <编号> — 删除条目（群内需群主或管理员）',
  '• 全局条目在所有群生效；群条目只在本群与全局条目一起被检索。',
].join('\n');
const scopeLabel = entry => entry.scopeId === 'all' ? '全局' : '本群';

export class KnowledgeCommands {
  constructor(store, kb, { onebot, log = () => {} } = {}) {
    Object.assign(this, { store, kb, onebot, log });
    this.jobs = new Set(); this.closed = false;
  }
  canSend(event) {
    if (this.closed || !this.kb || !this.store?.config?.enabled) return false;
    const config = this.store.config;
    if (event?.post_type !== 'message' || !['group', 'private'].includes(event.message_type)) return false;
    if (!/^\d{5,20}$/.test(String(event.self_id)) || !/^\d{5,20}$/.test(String(event.user_id))) return false;
    if (String(event.user_id) === String(event.self_id)) return false;
    if (event.message_id == null) return false;
    return event.message_type === 'group'
      ? /^\d{5,20}$/.test(String(event.group_id)) && groupRule(config, event.group_id).allowed
      : privateAllowed(config, event.user_id);
  }
  async reply(event, text) {
    if (!this.onebot) return;
    const group = event.message_type === 'group';
    await this.onebot(group ? 'send_group_msg' : 'send_private_msg', {
      ...(group ? { group_id: event.group_id } : { user_id: event.user_id }),
      message: [...(group ? [{ type: 'at', data: { qq: String(event.user_id) } }] : []),
        { type: 'text', data: { text: group ? ` ${text}` : text } }],
    }, this.store?.config, 30);
  }
  receive(event) {
    const parsed = parseKnowledgeCommand(event);
    if (!parsed) return null;
    const config = this.store?.config || {};
    if (!this.canSend(event)) return { ignored: config.enabled ? 'knowledge_unauthorized' : 'disabled' };
    if (config.knowledgeBaseEnabled === false) return { ignored: 'knowledge_base_disabled' };
    const job = this.handle(event, parsed)
      .catch(error => this.log('warn', `知识库指令处理失败：${error.message}`, { source: 'knowledge-base' }))
      .finally(() => this.jobs.delete(job));
    this.jobs.add(job);
    return { accepted: true, plugin: 'knowledge-base' };
  }
  async handle(event, parsed) {
    const group = event.message_type === 'group', scopeId = group ? String(event.group_id) : 'all';
    const admin = !group || ['admin', 'owner'].includes(String(event.sender?.role || ''));
    if (parsed.action === 'help') return this.reply(event, helpText());
    if (parsed.action === 'list') {
      const local = group ? this.kb.listEntries({ scopeId, limit: 20 }) : { items: [] };
      const global = this.kb.listEntries({ scopeId: 'all', limit: 20 });
      const items = [...local.items, ...global.items];
      if (!items.length) return this.reply(event, '知识库还是空的。管理员可发送「/知识库 添加 <标题>|<正文>」添加条目。');
      return this.reply(event, `知识库条目（本群 ${local.items.length} 条 · 全局 ${global.items.length} 条）：\n\n${items
        .map(entry => `#${entry.id} [${scopeLabel(entry)}] ${entry.title.slice(0, 60)}${entry.enabled ? '' : '（已停用）'}`)
        .join('\n')}`);
    }
    if (parsed.action === 'search') {
      if (!parsed.query) return this.reply(event, '检索格式：/知识库 查 <关键词>');
      const entries = this.kb.searchRelevant({ groupId: group ? scopeId : '', query: parsed.query, limit: 5, maxChars: 2000 });
      if (!entries.length) return this.reply(event, `知识库中没有找到与「${parsed.query.slice(0, 40)}」相关的内容。`);
      return this.reply(event, `知识库检索「${parsed.query.slice(0, 40)}」：\n\n${entries
        .map(entry => `#${entry.id}【${entry.title}】\n${entry.content.slice(0, 400)}`).join('\n\n')}`);
    }
    if (parsed.action === 'add') {
      if (!admin) return this.reply(event, '添加知识条目需要群主或管理员权限。');
      if (!parsed.title || !parsed.content) return this.reply(event, '添加格式：/知识库 添加 <标题>|<正文>，例如「/知识库 添加 群规|每周六晚八点活动」。');
      try {
        const entry = this.kb.addEntry({ scopeId, title: parsed.title, content: parsed.content });
        return this.reply(event, `已添加知识条目 #${entry.id}：${entry.title}（${scopeLabel(entry)}）`);
      } catch (error) { return this.reply(event, `添加失败：${error.message}`); }
    }
    if (parsed.action === 'delete') {
      if (!admin) return this.reply(event, '删除知识条目需要群主或管理员权限。');
      if (!Number.isSafeInteger(parsed.id) || parsed.id <= 0) return this.reply(event, '删除格式：/知识库 删 <编号>，编号可从「/知识库 列表」查看。');
      const entry = this.kb.entry(parsed.id);
      if (!entry) return this.reply(event, `没有找到编号 #${parsed.id} 的知识条目。`);
      if (group && entry.scopeId !== scopeId) return this.reply(event, '只能删除本群的知识条目；全局条目请由白名单成员私聊删除。');
      return this.reply(event, this.kb.deleteEntry(parsed.id)
        ? `已删除知识条目 #${entry.id}：${entry.title}`
        : `删除编号 #${parsed.id} 失败，请稍后重试。`);
    }
    return this.reply(event, `未识别的知识库指令「${String(parsed.arg || '').slice(0, 40)}」。发送「/知识库 帮助」查看用法。`);
  }
  close() { this.closed = true; }
}
