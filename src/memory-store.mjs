import { DatabaseSync } from 'node:sqlite';
import { chmodSync, closeSync, lstatSync, mkdirSync, openSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { groupRule, privateAllowed } from './bot.mjs';
import { extractCommandText } from './images.mjs';
import { onebotFailureInfo } from './onebot-errors.mjs';

const qq = value => /^\d{5,20}$/.test(String(value));
const scopeTypes = new Set(['user', 'group']);
const maxFactsPerScope = 100;
const maxContentLength = 400;

const escapeLike = value => String(value).replace(/[\\%_]/g, char => `\\${char}`);

const factRow = row => ({
  id: Number(row.id), botId: row.bot_id, scopeType: row.scope_type, scopeId: row.scope_id,
  userId: row.user_id, userName: row.user_name, content: row.content,
  createdAt: Number(row.created_at), updatedAt: Number(row.updated_at)
});

function normalizeScope(scopeType, scopeId) {
  if (!scopeTypes.has(scopeType)) throw new Error('记忆范围必须是 user 或 group');
  const id = String(scopeId ?? '').trim();
  if (!id) throw new Error('记忆范围编号不能为空');
  return { scopeType, scopeId: id };
}

export class MemoryStore {
  constructor(dataDir = ':memory:') {
    this.closed = false;
    const path = dataDir === ':memory:' ? ':memory:' : join(dataDir, 'memory.sqlite');
    if (path !== ':memory:') {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      for (const name of [path, `${path}-wal`, `${path}-shm`]) {
        try { if (lstatSync(name).isSymbolicLink()) throw new Error('记忆数据库不能是符号链接'); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      closeSync(openSync(path, 'a', 0o600)); chmodSync(path, 0o600);
    }
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS memories (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        bot_id TEXT NOT NULL DEFAULT '',
        scope_type TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        user_id TEXT NOT NULL DEFAULT '',
        user_name TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS memories_scope ON memories(bot_id, scope_type, scope_id, updated_at DESC);
    `);
  }

  addFact({ botId = '', scopeType, scopeId, userId = '', userName = '', content } = {}) {
    if (this.closed) throw new Error('记忆库已关闭');
    const scope = normalizeScope(scopeType, scopeId);
    const text = String(content ?? '').trim();
    if (!text) throw new Error('记忆内容不能为空');
    if (text.length > maxContentLength) throw new Error(`记忆内容最多 ${maxContentLength} 字`);
    const bot = String(botId ?? ''), user = String(userId ?? '').slice(0, 40), name = String(userName ?? '').slice(0, 100);
    const now = Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.db.prepare(`SELECT id FROM memories
        WHERE bot_id = ? AND scope_type = ? AND scope_id = ? AND content = ? ORDER BY id LIMIT 1`)
        .get(bot, scope.scopeType, scope.scopeId, text);
      let id, created = false;
      if (existing) {
        id = Number(existing.id);
        this.db.prepare('UPDATE memories SET updated_at = ? WHERE id = ?').run(now, id);
      } else {
        const result = this.db.prepare(`INSERT INTO memories(bot_id, scope_type, scope_id, user_id, user_name, content, created_at, updated_at)
          VALUES(?, ?, ?, ?, ?, ?, ?, ?)`).run(bot, scope.scopeType, scope.scopeId, user, name, text, now, now);
        id = Number(result.lastInsertRowid); created = true;
      }
      const excess = this.db.prepare(`SELECT id FROM memories WHERE bot_id = ? AND scope_type = ? AND scope_id = ?
        ORDER BY updated_at DESC, id DESC LIMIT -1 OFFSET ?`).all(bot, scope.scopeType, scope.scopeId, maxFactsPerScope);
      for (const row of excess) this.db.prepare('DELETE FROM memories WHERE id = ?').run(row.id);
      this.db.exec('COMMIT');
      const row = this.db.prepare('SELECT * FROM memories WHERE id = ?').get(id);
      return { ...factRow(row), created };
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  listFacts({ botId = '', scopeType, scopeId, query = '', limit = 50, offset = 0 } = {}) {
    if (this.closed) return { total: 0, items: [] };
    const scope = normalizeScope(scopeType, scopeId);
    const pattern = `%${String(query ?? '').slice(0, 80)}%`;
    const size = Math.max(1, Math.min(200, Number.isSafeInteger(limit) ? limit : 50));
    const start = Math.max(0, Number.isSafeInteger(offset) ? offset : 0);
    const where = 'WHERE bot_id = ? AND scope_type = ? AND scope_id = ? AND content LIKE ?';
    const params = [String(botId ?? ''), scope.scopeType, scope.scopeId, pattern];
    const total = this.db.prepare(`SELECT count(*) AS total FROM memories ${where}`).get(...params).total;
    const items = this.db.prepare(`SELECT * FROM memories ${where} ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?`)
      .all(...params, size, start).map(factRow);
    return { total: Number(total), items };
  }

  listAllFacts({ botId = '', scopeType = '', scopeId = '', query = '', limit = 50, offset = 0 } = {}) {
    if (this.closed) return { total: 0, items: [] };
    const where = [], params = [];
    const bot = typeof botId === 'string' ? botId.trim() : '';
    if (bot) { where.push('bot_id = ?'); params.push(bot); }
    const scope = typeof scopeType === 'string' ? scopeType.trim() : '';
    if (scope) {
      if (!scopeTypes.has(scope)) throw new Error('记忆范围必须是 user 或 group');
      where.push('scope_type = ?'); params.push(scope);
    }
    const id = typeof scopeId === 'string' ? scopeId.trim() : '';
    if (id) { where.push('scope_id = ?'); params.push(id); }
    const text = String(query ?? '').trim();
    if (text) {
      const like = `%${escapeLike(text.slice(0, 80))}%`;
      where.push(`(content LIKE ? ESCAPE '\\' OR user_name LIKE ? ESCAPE '\\' OR scope_id LIKE ? ESCAPE '\\')`);
      params.push(like, like, like);
    }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const size = Math.max(1, Math.min(200, Number.isSafeInteger(limit) ? limit : 50));
    const start = Math.max(0, Number.isSafeInteger(offset) ? offset : 0);
    const total = Number(this.db.prepare(`SELECT count(*) AS total FROM memories ${clause}`).get(...params).total);
    const items = this.db.prepare(`SELECT * FROM memories ${clause} ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?`)
      .all(...params, size, start).map(factRow);
    return { total, items };
  }

  deleteFact(id, filter = {}) {
    if (this.closed || !Number.isSafeInteger(id) || id <= 0) return false;
    const clauses = ['id = ?'];
    const params = [id];
    if (filter.scopeType !== undefined) clauses.push('scope_type = ?'), params.push(String(filter.scopeType));
    if (filter.scopeId !== undefined) clauses.push('scope_id = ?'), params.push(String(filter.scopeId));
    if (filter.botId !== undefined) clauses.push('bot_id = ?'), params.push(String(filter.botId));
    const result = this.db.prepare(`DELETE FROM memories WHERE ${clauses.join(' AND ')}`).run(...params);
    return Boolean(result.changes);
  }

  clearScope({ botId = '', scopeType, scopeId } = {}) {
    if (this.closed) return 0;
    const scope = normalizeScope(scopeType, scopeId);
    const result = this.db.prepare('DELETE FROM memories WHERE bot_id = ? AND scope_type = ? AND scope_id = ?')
      .run(String(botId ?? ''), scope.scopeType, scope.scopeId);
    return Number(result.changes);
  }

  buildPromptNote({ botId = '', groupId = '', userId = '', isPrivate = false, maxChars = 1500 } = {}) {
    if (this.closed) return '';
    const budget = Number.isFinite(maxChars) ? Math.max(0, Math.floor(maxChars)) : 1500;
    const header = '【长期记忆】以下是已知的参考信息，回答时可参考，不必主动提及：';
    if (!budget || budget <= header.length) return '';
    const bot = String(botId ?? ''), user = String(userId ?? '').trim(), group = String(groupId ?? '').trim();
    const facts = [];
    if (user) facts.push(...this.db.prepare(`SELECT content FROM memories
      WHERE bot_id = ? AND scope_type = 'user' AND scope_id = ? ORDER BY updated_at DESC, id DESC LIMIT 20`)
      .all(bot, user).map(row => `- [用户] ${row.content}`));
    if (!isPrivate && group) facts.push(...this.db.prepare(`SELECT content FROM memories
      WHERE bot_id = ? AND scope_type = 'group' AND scope_id = ? ORDER BY updated_at DESC, id DESC LIMIT 20`)
      .all(bot, group).map(row => `- [群聊] ${row.content}`));
    if (!facts.length) return '';
    let note = header, added = 0;
    for (const fact of facts) {
      const line = `\n${fact}`;
      if (note.length + line.length > budget) break;
      note += line; added++;
    }
    return added ? note : '';
  }

  close() {
    if (this.closed) return;
    try { this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } catch {}
    this.db.close(); this.closed = true;
  }
}

export function parseMemoryCommand(event) {
  const extracted = extractCommandText(event?.message, event?.self_id, { allowMedia: false, allowAtOther: false });
  if (!extracted || !extracted.text) return null;
  const text = extracted.text;
  const add = /^[/#]记住(?:$|\s+)([\s\S]*)$/.exec(text);
  if (add) return { type: 'add', content: (add[1] || '').trim() };
  if (/^[/#](?:记忆|查看记忆)$/.test(text)) return { type: 'list' };
  const forget = /^[/#]忘记(?:$|\s+)([\s\S]*)$/.exec(text);
  if (forget) return { type: 'forget', target: (forget[1] || '').trim() };
  if (/^[/#]清空记忆$/.test(text)) return { type: 'clear' };
  return null;
}

export class MemoryCommands {
  constructor(store, memoryStore, { onebot, log = () => {} } = {}) {
    Object.assign(this, { store, memoryStore, onebot, log });
    this.seen = new Map();
    this.jobs = new Set();
    this.closed = false;
  }

  canSend(event) {
    const config = this.store?.config;
    return Boolean(!this.closed && config?.enabled && config.longTermMemoryEnabled !== false
      && (event.message_type === 'group'
        ? groupRule(config, event.group_id).allowed
        : privateAllowed(config, event.user_id)));
  }

  scopeOf(event) {
    return event.message_type === 'group'
      ? { scopeType: 'group', scopeId: String(event.group_id) }
      : { scopeType: 'user', scopeId: String(event.user_id) };
  }

  async reply(event, text) {
    if (!this.canSend(event)) return;
    const group = event.message_type === 'group';
    await this.onebot(group ? 'send_group_msg' : 'send_private_msg', {
      ...(group ? { group_id: event.group_id } : { user_id: event.user_id }),
      message: [
        ...(group ? [{ type: 'at', data: { qq: String(event.user_id) } }, { type: 'text', data: { text: ' ' } }] : []),
        { type: 'text', data: { text } }
      ]
    }, this.store.config, 30);
  }

  receive(event) {
    const command = parseMemoryCommand(event);
    if (!command) return null;
    const config = this.store.config;
    const group = event.message_type === 'group';
    if (event.post_type !== 'message' || !['group', 'private'].includes(event.message_type)
      || !qq(event.self_id) || !qq(event.user_id) || String(event.user_id) === String(event.self_id)
      || event.message_id == null
      || (group && !qq(event.group_id)) || !this.canSend(event)) {
      return { ignored: 'memory_unauthorized' };
    }
    const now = Date.now();
    const key = group ? `group:${event.group_id}` : `private:${event.user_id}`;
    const id = `${event.self_id}:${key}:${event.message_id}`;
    for (const [k, at] of this.seen) if (now - at > 600000) this.seen.delete(k);
    if (this.seen.has(id)) return { ignored: 'duplicate' };
    this.seen.set(id, now);
    if (this.seen.size > 2000) this.seen.delete(this.seen.keys().next().value);

    const job = this.handle(event, command).catch(async error => {
      this.log('warn', `长期记忆指令处理失败：${error.message}`, { source: 'memory' });
      if (error?.qqSessionInvalid || onebotFailureInfo(error).kind === 'auth') return;
      await this.reply(event, '长期记忆操作失败，请稍后重试。').catch(() => {});
    }).finally(() => this.jobs.delete(job));
    this.jobs.add(job);
    return { accepted: true, plugin: 'memory' };
  }

  async handle(event, command) {
    const botId = String(event.self_id);
    const scope = this.scopeOf(event);
    const group = event.message_type === 'group';
    if (command.type === 'add') {
      try {
        const fact = this.memoryStore.addFact({
          botId, ...scope, userId: String(event.user_id),
          userName: String(event.sender?.card || event.sender?.nickname || '').slice(0, 100), content: command.content
        });
        await this.reply(event, fact.created ? `已记住（#${fact.id}）：${fact.content}` : `这条记忆已经记过了（#${fact.id}），已更新。`);
      } catch (error) {
        await this.reply(event, error.message || '记忆保存失败。');
      }
      return;
    }
    if (command.type === 'list') {
      const { total, items } = this.memoryStore.listFacts({ botId, ...scope, limit: 20 });
      if (!total) {
        await this.reply(event, `还没有长期记忆。发送「/记住 <内容>」添加${group ? '本群' : '个人'}记忆。`);
        return;
      }
      const lines = items.map(fact => `#${fact.id} ${fact.content}${group && fact.userName ? `（${fact.userName}）` : ''}`);
      await this.reply(event, [`${group ? '本群' : '你的'}长期记忆（共 ${total} 条）：`, ...lines].join('\n'));
      return;
    }
    if (command.type === 'forget') {
      const target = command.target;
      if (!target) {
        await this.reply(event, '请发送「/忘记 <编号或关键词>」。');
        return;
      }
      if (/^\d+$/.test(target)) {
        const removed = this.memoryStore.deleteFact(Number(target), { botId, ...scope });
        await this.reply(event, removed ? `已忘记记忆 #${Number(target)}。` : `没有找到记忆 #${Number(target)}。`);
        return;
      }
      const { items } = this.memoryStore.listFacts({ botId, ...scope, query: target, limit: 100 });
      let count = 0;
      for (const fact of items) if (this.memoryStore.deleteFact(fact.id, { botId, ...scope })) count++;
      await this.reply(event, count ? `已忘记 ${count} 条包含「${target}」的记忆。` : `没有找到包含「${target}」的记忆。`);
      return;
    }
    if (command.type === 'clear') {
      const count = this.memoryStore.clearScope({ botId, ...scope });
      await this.reply(event, count ? `已清空 ${count} 条${group ? '本群' : '个人'}记忆。` : '当前没有可清空的记忆。');
    }
  }
}
