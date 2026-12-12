import { createHash, randomUUID } from 'node:crypto';
import { passwordHash, token, validateAdminUsername, validateAdminPassword } from './config.mjs';
import { rememberedSessionSeconds, sessionSeconds } from './admin-sessions.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const publicAccount = ({ id, username, role, enabled }) => ({ id, username, role, enabled: Boolean(enabled) });
const validToken = id => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id);
export const WORKSPACE_ROLES = ['viewer', 'operator', 'maintainer', 'admin'];
export const ROLE_LEVEL = { viewer: 1, operator: 2, maintainer: 3, admin: 4, owner: 5 };
export const hasMinRole = (role, required) => (ROLE_LEVEL[role] || 0) >= (ROLE_LEVEL[required] || 99);
const validRole = role => WORKSPACE_ROLES.includes(role);
const duplicateUsername = error => /UNIQUE constraint failed: workspace_accounts\.username/.test(error.message);

export class WorkspaceAccountError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function validateUsername(username, ownerUsername) {
  if (typeof username !== 'string' || username.trim() !== username) throw new WorkspaceAccountError(400, '账号格式无效');
  try { validateAdminUsername(username); }
  catch (error) { throw new WorkspaceAccountError(400, error.message); }
  if (username === ownerUsername) throw new WorkspaceAccountError(409, '账号已存在');
}

function validatePassword(password) {
  try { validateAdminPassword(password); }
  catch (error) { throw new WorkspaceAccountError(400, error.message); }
}

function transaction(db, work) {
  db.exec('BEGIN IMMEDIATE');
  try { const result = work(); db.exec('COMMIT'); return result; }
  catch (error) { db.exec('ROLLBACK'); throw error; }
}

export class WorkspaceAccounts {
  constructor(db, { now = Date.now } = {}) {
    this.db = db;
    this.now = now;
    db.exec(`CREATE TABLE IF NOT EXISTS workspace_accounts (
      id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, role TEXT NOT NULL,
      enabled INTEGER NOT NULL CHECK(enabled IN (0, 1)), salt TEXT NOT NULL, hash TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0, last_login_at INTEGER NOT NULL DEFAULT 0,
      CONSTRAINT valid_role CHECK(role IN ('admin', 'maintainer', 'operator', 'viewer'))
    );
    CREATE TABLE IF NOT EXISTS workspace_account_sessions (
      digest TEXT PRIMARY KEY, account_id TEXT NOT NULL, revision INTEGER NOT NULL,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      FOREIGN KEY (account_id) REFERENCES workspace_accounts(id)
    );
    CREATE INDEX IF NOT EXISTS workspace_account_sessions_account ON workspace_account_sessions(account_id);`);
    const columns = new Set(db.prepare('PRAGMA table_info(workspace_accounts)').all().map(col => col.name));
    const tableSql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'workspace_accounts'").get()?.sql || '';
    if (!tableSql.includes("'admin'") || !tableSql.includes("'maintainer'")) {
      const fkEnabled = Boolean(db.prepare('PRAGMA foreign_keys').get()?.foreign_keys);
      if (fkEnabled) db.exec('PRAGMA foreign_keys = OFF');
      try {
        transaction(db, () => {
          const selectTimestamp = col => columns.has(col) ? col : '0';
          db.exec(`CREATE TABLE workspace_accounts_next (
            id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, role TEXT NOT NULL,
            enabled INTEGER NOT NULL CHECK(enabled IN (0, 1)), salt TEXT NOT NULL, hash TEXT NOT NULL,
            revision INTEGER NOT NULL DEFAULT 1,
            created_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0, last_login_at INTEGER NOT NULL DEFAULT 0,
            CONSTRAINT valid_role CHECK(role IN ('admin', 'maintainer', 'operator', 'viewer'))
          );
          INSERT INTO workspace_accounts_next (id, username, role, enabled, salt, hash, revision, created_at, updated_at, last_login_at)
          SELECT id, username, role, enabled, salt, hash, revision,
            ${selectTimestamp('created_at')}, ${selectTimestamp('updated_at')}, ${selectTimestamp('last_login_at')}
          FROM workspace_accounts;
          DROP TABLE workspace_accounts;
          ALTER TABLE workspace_accounts_next RENAME TO workspace_accounts;`);
        });
      } finally {
        if (fkEnabled) db.exec('PRAGMA foreign_keys = ON');
      }
    } else {
      for (const column of ['created_at', 'updated_at', 'last_login_at']) {
        if (!columns.has(column)) db.exec(`ALTER TABLE workspace_accounts ADD COLUMN ${column} INTEGER NOT NULL DEFAULT 0`);
      }
    }
  }

  list() {
    return this.db.prepare('SELECT id, username, role, enabled FROM workspace_accounts ORDER BY username').all().map(publicAccount);
  }

  /**
   * 返回按账户 ID 索引的元数据，包含版本号、时间戳与当前未过期的活跃会话数。
   */
  listMeta() {
    const now = this.now();
    const rows = this.db.prepare(`SELECT a.id, a.revision, a.created_at, a.updated_at, a.last_login_at,
      COUNT(s.digest) AS active_sessions
      FROM workspace_accounts AS a
      LEFT JOIN workspace_account_sessions AS s
        ON s.account_id = a.id AND s.expires_at > ? AND s.revision = a.revision
      GROUP BY a.id`).all(now);
    const meta = {};
    for (const row of rows) {
      meta[row.id] = {
        revision: Number(row.revision || 1),
        createdAt: Number(row.created_at || 0),
        updatedAt: Number(row.updated_at || 0),
        lastLoginAt: Number(row.last_login_at || 0),
        activeSessions: Number(row.active_sessions || 0)
      };
    }
    return meta;
  }

  findByUsername(username) {
    const row = this.db.prepare('SELECT * FROM workspace_accounts WHERE username = ?').get(username);
    return row ? { ...row, enabled: Boolean(row.enabled) } : null;
  }

  async create(input, ownerUsername) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new WorkspaceAccountError(400, '账号参数无效');
    if (Object.keys(input).some(key => !['username', 'password', 'role', 'enabled'].includes(key))) throw new WorkspaceAccountError(400, '账号参数无效');
    validateUsername(input.username, ownerUsername);
    validatePassword(input.password);
    if (!validRole(input.role)) throw new WorkspaceAccountError(400, '账号角色无效');
    if (input.enabled !== undefined && typeof input.enabled !== 'boolean') throw new WorkspaceAccountError(400, '启用状态无效');
    const secret = await passwordHash(input.password);
    try {
      return transaction(this.db, () => {
        if (this.db.prepare('SELECT count(*) AS count FROM workspace_accounts').get().count >= 100) throw new WorkspaceAccountError(409, '账号数量已达上限');
        const now = this.now();
        const row = { id: randomUUID(), username: input.username, role: input.role, enabled: input.enabled !== false };
        this.db.prepare('INSERT INTO workspace_accounts (id, username, role, enabled, salt, hash, revision, created_at, updated_at, last_login_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, 0)')
          .run(row.id, row.username, row.role, Number(row.enabled), secret.salt, secret.hash, now, now);
        return row;
      });
    } catch (error) {
      if (duplicateUsername(error)) throw new WorkspaceAccountError(409, '账号已存在');
      throw error;
    }
  }

  async update(id, input, ownerUsername, expectedRevision) {
    if (typeof id !== 'string' || !id || !input || typeof input !== 'object' || Array.isArray(input)) throw new WorkspaceAccountError(400, '账号参数无效');
    if (expectedRevision !== undefined && (!Number.isInteger(expectedRevision) || expectedRevision < 1)) throw new WorkspaceAccountError(400, '账户版本参数无效');
    const keys = Object.keys(input);
    if (!keys.length || keys.some(key => !['username', 'role', 'enabled', 'password'].includes(key))) throw new WorkspaceAccountError(400, '账号参数无效');
    if ('username' in input) validateUsername(input.username, ownerUsername);
    if ('role' in input && !validRole(input.role)) throw new WorkspaceAccountError(400, '账号角色无效');
    if ('enabled' in input && typeof input.enabled !== 'boolean') throw new WorkspaceAccountError(400, '启用状态无效');
    if ('password' in input) validatePassword(input.password);
    const before = this.db.prepare('SELECT * FROM workspace_accounts WHERE id = ?').get(id);
    if (!before) throw new WorkspaceAccountError(404, '账号不存在');
    if (expectedRevision !== undefined && before.revision !== expectedRevision) throw new WorkspaceAccountError(409, '账号已被修改，请刷新后重试');
    const secret = 'password' in input ? await passwordHash(input.password) : null;
    try {
      return transaction(this.db, () => {
        const current = this.db.prepare('SELECT * FROM workspace_accounts WHERE id = ?').get(id);
        if (!current) throw new WorkspaceAccountError(404, '账号不存在');
        if (current.revision !== before.revision) throw new WorkspaceAccountError(409, '账号已被修改，请刷新后重试');
        const username = input.username ?? current.username, role = input.role ?? current.role;
        const enabled = input.enabled ?? Boolean(current.enabled);
        const changed = username !== current.username || role !== current.role || Number(enabled) !== current.enabled || Boolean(secret);
        if (changed) {
          this.db.prepare('UPDATE workspace_accounts SET username = ?, role = ?, enabled = ?, salt = ?, hash = ?, updated_at = ?, revision = revision + 1 WHERE id = ?')
            .run(username, role, Number(enabled), secret?.salt ?? current.salt, secret?.hash ?? current.hash, this.now(), id);
          this.db.prepare('DELETE FROM workspace_account_sessions WHERE account_id = ?').run(id);
        }
        return publicAccount({ id, username, role, enabled });
      });
    } catch (error) {
      if (duplicateUsername(error)) throw new WorkspaceAccountError(409, '账号已存在');
      throw error;
    }
  }

  /**
   * 撤销指定成员账户的所有登录会话（强制下线）。
   */
  revokeSessions(id) {
    if (typeof id !== 'string' || !id) throw new WorkspaceAccountError(400, '账号参数无效');
    return transaction(this.db, () => {
      const current = this.db.prepare('SELECT id, username, role, enabled FROM workspace_accounts WHERE id = ?').get(id);
      if (!current) throw new WorkspaceAccountError(404, '账号不存在');
      const result = this.db.prepare('DELETE FROM workspace_account_sessions WHERE account_id = ?').run(id);
      return { account: publicAccount(current), revoked: Number(result.changes || 0) };
    });
  }

  /**
   * 永久删除成员账户及其全部登录会话；可选校验版本号防止并发覆盖。
   */
  delete(id, expectedRevision) {
    if (typeof id !== 'string' || !id) throw new WorkspaceAccountError(400, '账号参数无效');
    if (expectedRevision !== undefined && (!Number.isInteger(expectedRevision) || expectedRevision < 1)) throw new WorkspaceAccountError(400, '账户版本参数无效');
    return transaction(this.db, () => {
      const current = this.db.prepare('SELECT id, username, role, enabled, revision FROM workspace_accounts WHERE id = ?').get(id);
      if (!current) throw new WorkspaceAccountError(404, '账号不存在');
      if (expectedRevision !== undefined && current.revision !== expectedRevision) throw new WorkspaceAccountError(409, '账号已被修改，请刷新后重试');
      this.db.prepare('DELETE FROM workspace_account_sessions WHERE account_id = ?').run(id);
      this.db.prepare('DELETE FROM workspace_accounts WHERE id = ?').run(id);
      return publicAccount(current);
    });
  }

  createSession(account, remember = false) {
    if (!account?.id || !Number.isInteger(account.revision)) return null;
    return transaction(this.db, () => {
      const current = this.db.prepare('SELECT enabled, revision FROM workspace_accounts WHERE id = ?').get(account.id);
      if (!current?.enabled || current.revision !== account.revision) return null;
      const id = token(), now = this.now(), maxAge = remember ? rememberedSessionSeconds : sessionSeconds;
      this.db.prepare('DELETE FROM workspace_account_sessions WHERE expires_at <= ?').run(now);
      if (this.db.prepare('SELECT count(*) AS count FROM workspace_account_sessions').get().count >= 1000) {
        this.db.exec('DELETE FROM workspace_account_sessions WHERE digest = (SELECT digest FROM workspace_account_sessions ORDER BY created_at, rowid LIMIT 1)');
      }
      this.db.prepare('INSERT INTO workspace_account_sessions VALUES (?, ?, ?, ?, ?)').run(digest(id), account.id, account.revision, now, now + maxAge * 1000);
      this.db.prepare('UPDATE workspace_accounts SET last_login_at = ? WHERE id = ?').run(now, account.id);
      return { id, maxAge };
    });
  }

  session(id) {
    if (!validToken(id)) return null;
    const row = this.db.prepare(`SELECT a.* FROM workspace_account_sessions AS s
      JOIN workspace_accounts AS a ON a.id = s.account_id
      WHERE s.digest = ? AND s.expires_at > ? AND a.enabled = 1 AND a.revision = s.revision`).get(digest(id), this.now());
    if (row) return { ...row, enabled: true };
    return null;
  }

  deleteSession(id) {
    if (validToken(id)) this.db.prepare('DELETE FROM workspace_account_sessions WHERE digest = ?').run(digest(id));
  }
}
