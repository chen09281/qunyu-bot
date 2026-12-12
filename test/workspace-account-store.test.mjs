import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { AdminSessions, sessionSeconds } from '../src/admin-sessions.mjs';
import { WorkspaceAccounts } from '../src/workspace-accounts.mjs';
import { verifyPassword } from '../src/config.mjs';

test('子账号密码、权限和会话独立持久化，修改仅撤销对应账号会话', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-workspace-account-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'sessions.sqlite'); let now = 1000;
  let owner = new AdminSessions(path, { now: () => now });
  let accounts = new WorkspaceAccounts(owner.db, { now: () => now });
  const ownerSession = owner.create({ username: 'admin', salt: 'salt', hash: 'hash' });
  const alice = await accounts.create({ username: 'alice', password: 'password8', role: 'operator' }, 'admin');
  const bob = await accounts.create({ username: 'bob', password: 'password9', role: 'viewer' }, 'admin');
  assert.deepEqual(Object.keys(alice).sort(), ['enabled', 'id', 'role', 'username']);
  assert.equal(await verifyPassword('password8', accounts.findByUsername('alice')), true);
  assert.equal(readFileSync(path).includes(Buffer.from('password8')), false);
  const aliceSession = accounts.createSession(accounts.findByUsername('alice'));
  const bobSession = accounts.createSession(accounts.findByUsername('bob'));
  const peer = new AdminSessions(path, { now: () => now });
  const peerAccounts = new WorkspaceAccounts(peer.db, { now: () => now });
  assert.equal(peerAccounts.session(aliceSession.id).username, 'alice');
  peer.close();
  owner.close();
  owner = new AdminSessions(path, { now: () => now });
  accounts = new WorkspaceAccounts(owner.db, { now: () => now });
  t.after(() => owner.close());
  assert.equal(accounts.session(aliceSession.id).username, 'alice');
  assert.equal(accounts.session(bobSession.id).username, 'bob');
  const stale = accounts.findByUsername('alice');
  await accounts.update(alice.id, { role: 'viewer' }, 'admin');
  assert.equal(accounts.session(aliceSession.id), null);
  assert.equal(accounts.createSession(stale), null);
  assert.equal(accounts.session(bobSession.id).username, 'bob');
  assert.equal(owner.valid(ownerSession.id, { username: 'admin', salt: 'salt', hash: 'hash' }), true);
  const newAliceSession = accounts.createSession(accounts.findByUsername('alice'));
  now += sessionSeconds * 1000;
  assert.equal(accounts.session(newAliceSession.id), null);
  assert.equal(accounts.session(bobSession.id), null);
  assert.equal(accounts.list().length, 2);
  assert.deepEqual(bob, accounts.list().find(item => item.id === bob.id));
});

test('子账号输入、重名和并发版本校验', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-workspace-account-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const owner = new AdminSessions(join(dir, 'sessions.sqlite'));
  t.after(() => owner.close());
  const accounts = new WorkspaceAccounts(owner.db);
  await assert.rejects(accounts.create({ username: 'admin', password: 'password8', role: 'viewer' }, 'admin'), { status: 409 });
  await assert.rejects(accounts.create({ username: ' alice ', password: 'password8', role: 'viewer' }, 'admin'), { status: 400 });
  await assert.rejects(accounts.create({ username: 'alice', password: 'short', role: 'viewer' }, 'admin'), { status: 400 });
  const alice = await accounts.create({ username: 'alice', password: 'password8', role: 'viewer' }, 'admin');
  await assert.rejects(accounts.create({ username: 'alice', password: 'password8', role: 'viewer' }, 'admin'), { status: 409 });
  const snapshot = accounts.findByUsername('alice');
  await accounts.update(alice.id, { enabled: false }, 'admin');
  await assert.rejects(accounts.update(alice.id, { password: 'password9' }, 'admin', snapshot.revision), { status: 409 });
  assert.equal(accounts.createSession(snapshot), null);
  assert.equal(accounts.findByUsername('alice').enabled, false);
});

test('支持旧表平滑迁移、会话统计、强制下线以及并发安全删除', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-workspace-migrate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'sessions.sqlite');

  // 模拟不含时间戳列的早期 workspace_accounts 表结构
  const legacyDb = new DatabaseSync(dbPath);
  legacyDb.exec(`CREATE TABLE workspace_accounts (
    id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, role TEXT NOT NULL,
    enabled INTEGER NOT NULL CHECK(enabled IN (0, 1)), salt TEXT NOT NULL, hash TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1,
    CONSTRAINT valid_role CHECK(role IN ('operator', 'viewer'))
  );`);
  legacyDb.prepare('INSERT INTO workspace_accounts VALUES (?, ?, ?, 1, ?, ?, 1)').run('legacy-1', 'legacy_user', 'viewer', 's', 'h');
  legacyDb.close();

  let now = 5000;
  const owner = new AdminSessions(dbPath, { now: () => now });
  t.after(() => owner.close());
  const accounts = new WorkspaceAccounts(owner.db, { now: () => now });
  assert.equal(accounts.findByUsername('legacy_user').created_at, 0);

  const carol = await accounts.create({ username: 'carol', password: 'password8', role: 'operator' }, 'admin');
  let meta = accounts.listMeta();
  assert.equal(meta[carol.id].revision, 1);
  assert.equal(meta[carol.id].createdAt, 5000);
  assert.equal(meta[carol.id].lastLoginAt, 0);
  assert.equal(meta[carol.id].activeSessions, 0);

  now = 9000;
  const carolRow = accounts.findByUsername('carol');
  const s1 = accounts.createSession(carolRow);
  const s2 = accounts.createSession(carolRow, true);
  meta = accounts.listMeta();
  assert.equal(meta[carol.id].activeSessions, 2);
  assert.equal(meta[carol.id].lastLoginAt, 9000);

  const revoked = accounts.revokeSessions(carol.id);
  assert.equal(revoked.revoked, 2);
  assert.equal(accounts.session(s1.id), null);
  assert.equal(accounts.session(s2.id), null);
  assert.equal(accounts.listMeta()[carol.id].activeSessions, 0);
  assert.equal(accounts.findByUsername('carol').enabled, true);

  const s3 = accounts.createSession(accounts.findByUsername('carol'));
  assert.throws(() => accounts.delete(carol.id, 99), { status: 409 });
  assert.throws(() => accounts.delete('missing-id'), { status: 404 });
  const removed = accounts.delete(carol.id, 1);
  assert.equal(removed.username, 'carol');
  assert.equal(accounts.findByUsername('carol'), null);
  assert.equal(accounts.session(s3.id), null);
  assert.equal(accounts.list().some(item => item.id === carol.id), false);
});

test('旧双角色 CHECK 约束库自动迁移并支持五级角色与既有会话保留', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-workspace-role-migrate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'sessions.sqlite');

  const legacyDb = new DatabaseSync(dbPath);
  legacyDb.exec(`CREATE TABLE workspace_accounts (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE,
    role TEXT NOT NULL,
    enabled INTEGER NOT NULL CHECK(enabled IN (0, 1)),
    salt TEXT NOT NULL,
    hash TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0,
    last_login_at INTEGER NOT NULL DEFAULT 0,
    CONSTRAINT valid_role CHECK(role IN ('operator', 'viewer'))
  );`);
  legacyDb.exec(`CREATE TABLE workspace_account_sessions (
    digest TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    FOREIGN KEY (account_id) REFERENCES workspace_accounts(id)
  );`);
  legacyDb.prepare('INSERT INTO workspace_accounts (id, username, role, enabled, salt, hash, revision, created_at, updated_at, last_login_at) VALUES (?, ?, ?, 1, ?, ?, 2, 100, 200, 300)')
    .run('legacy-op', 'old_op', 'operator', 'salt1', 'hash1');
  const legacyToken = 'a'.repeat(64);
  const legacyDigest = createHash('sha256').update(legacyToken).digest('hex');
  legacyDb.prepare('INSERT INTO workspace_account_sessions (digest, account_id, revision, created_at, expires_at) VALUES (?, ?, 2, ?, ?)')
    .run(legacyDigest, 'legacy-op', 1000, Date.now() + 86400_000);
  legacyDb.close();

  const owner = new AdminSessions(dbPath);
  t.after(() => owner.close());
  const accounts = new WorkspaceAccounts(owner.db);

  // 既有账号及会话在迁移后保持完整
  assert.equal(accounts.findByUsername('old_op')?.role, 'operator');
  assert.equal(accounts.session(legacyToken)?.username, 'old_op');

  // 新建 L3 maintainer 与 L4 admin 不再被旧 CHECK 约束拦截
  const maint = await accounts.create({ username: 'maint1', password: 'password8', role: 'maintainer' }, 'admin');
  const adm = await accounts.create({ username: 'adm1', password: 'password8', role: 'admin' }, 'admin');
  assert.equal(maint.role, 'maintainer');
  assert.equal(adm.role, 'admin');
  await assert.rejects(accounts.create({ username: 'badrole', password: 'password8', role: 'superuser' }, 'admin'), { status: 400 });
});
