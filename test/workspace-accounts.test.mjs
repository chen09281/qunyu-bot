import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AdminSessions } from '../src/admin-sessions.mjs';
import { openStore } from '../src/config.mjs';
import { createApplication } from '../src/server.mjs';

const ownerPassword = 'owner-password';
const memberPassword = 'member-password';

async function fixture(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'qqbot-workspace-test-'));
  let app, baseUrl;
  async function stop() {
    if (!app) return;
    app.server.closeAllConnections();
    await new Promise(resolve => app.server.close(resolve));
    app = null;
  }
  t.after(async () => {
    try { await stop(); }
    finally { rmSync(dataDir, { recursive: true, force: true }); }
  });

  const store = await openStore(dataDir, ownerPassword);
  const existingSessions = new AdminSessions(join(dataDir, 'admin-sessions.sqlite'));
  const owner = `qqbot_session=${existingSessions.create(store.admin, true).id}`;
  existingSessions.close();

  async function start() {
    app = await createApplication({ dataDir, initialPassword: '', bilibiliAutoStart: false, douyinAutoStart: false,
      checkinAutoStart: false, healthPlannerAutoStart: false, gameCalendarAutoStart: false, worldsCommentaryAutoStart: false,
      subscriptionAutoStart: false, scheduledChatAutoStart: false, serverStatusAutoStart: false, operationsAutoStart: false,
      autoBackupAutoStart: false, remindersAutoStart: false });
    await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${app.server.address().port}/api/`;
  }
  await start();

  const request = (path, { cookie, method = 'GET', data, headers } = {}) => fetch(`${baseUrl}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Admin-Request': '1', ...(cookie ? { Cookie: cookie } : {}), ...headers },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  const login = async (username, password = memberPassword, previousCookie) => {
    const response = await request('login', { method: 'POST', cookie: previousCookie, data: { username, password, rememberMe: true } });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('Set-Cookie'), /HttpOnly; SameSite=Strict/);
    return response.headers.get('Set-Cookie').split(';')[0];
  };
  const create = async (username, role) => {
    const response = await request('accounts', { cookie: owner, method: 'POST', data: { username, role, enabled: true, password: memberPassword } });
    assert.equal(response.status, 201);
    const { account } = await response.json();
    assert.deepEqual(account, { id: account.id, username, role, enabled: true });
    return account;
  };
  return { owner, request, login, create, restart: async () => { await stop(); await start(); } };
}

test('主账户延用已有会话，成员权限由服务端按路由和请求方法限制', async t => {
  const f = await fixture(t);
  assert.deepEqual(await (await f.request('session', { cookie: f.owner })).json(),
    { authenticated: true, username: 'admin', role: 'owner', totpEnabled: false });
  assert.equal((await f.request('accounts')).status, 401);

  const operatorAccount = await f.create('operator1', 'operator');
  await f.create('viewer1', 'viewer');
  const list = await (await f.request('accounts', { cookie: f.owner })).json();
  assert.equal(list.accounts.length, 3);
  assert.deepEqual(list.accounts[0], { id: 'owner', username: 'admin', role: 'owner', enabled: true });
  assert.equal(list.accounts.some(account => 'hash' in account || 'salt' in account), false);
  for (const data of [
    { username: 'fakeowner', role: 'owner', password: memberPassword },
    { username: 'admin', role: 'viewer', password: memberPassword },
    { username: 'operator1', role: 'viewer', password: memberPassword },
  ]) {
    const response = await f.request('accounts', { cookie: f.owner, method: 'POST', data });
    assert.ok([400, 409].includes(response.status), `${data.username}: ${response.status}`);
  }
  assert.equal((await f.request('accounts/owner', { cookie: f.owner, method: 'PUT', data: { enabled: false } })).status, 403);

  const op = await f.login('operator1'), view = await f.login('viewer1');
  for (const [cookie, role] of [[op, 'operator'], [view, 'viewer']]) {
    const session = await (await f.request('session', { cookie })).json();
    assert.equal(session.role, role);
    const status = await (await f.request('workspace/status', { cookie })).json();
    assert.deepEqual(Object.keys(status).sort(), ['active', 'enabled', 'lastEventAt', 'queued', 'startedAt']);
    for (const path of [
      'accounts', 'config', 'status', 'napcat/status', 'conversations/search',
      'health-monitor', 'health-monitor/export', 'health-planner', 'backup/list', 'future-private-route',
      ...(role === 'viewer' ? ['live-tasks'] : [])
    ]) {
      assert.equal((await f.request(path, { cookie })).status, 403, `${role}: ${path}`);
    }
    if (role === 'operator') {
      assert.equal((await f.request('live-tasks', { cookie })).status, 200);
    }
    assert.equal((await f.request(`accounts/${operatorAccount.id}`, { cookie, method: 'PUT', data: { role: 'owner' } })).status, 403);
  }

  assert.equal((await f.request('workspace/status', { cookie: view, method: 'PUT', data: { enabled: true } })).status, 403);
  assert.equal((await f.request('workspace/status', { cookie: op, method: 'PUT', data: { enabled: true }, headers: { Origin: 'https://other.example' } })).status, 403);
  assert.equal((await f.request('workspace/status', { cookie: op, method: 'PUT', data: { enabled: true, webhookToken: 'ignored' } })).status, 400);
  assert.equal((await f.request('config', { cookie: op, method: 'PUT', data: { enabled: true } })).status, 403);
  const enabled = await f.request('workspace/status', { cookie: op, method: 'PUT', data: { enabled: true } });
  assert.equal(enabled.status, 200);
  assert.equal((await enabled.json()).enabled, true);
  assert.equal((await (await f.request('config', { cookie: f.owner })).json()).enabled, true);
});

test('成员和会话跨重启保留，调权、停用、改密撤销对应成员的会话', async t => {
  const f = await fixture(t);
  const account = await f.create('ops1', 'operator');
  await f.create('view1', 'viewer');
  const oldOp = await f.login('ops1'), observer = await f.login('view1');
  const update = data => f.request(`accounts/${account.id}`, { cookie: f.owner, method: 'PUT', data });

  await f.restart();
  assert.equal((await f.request('session', { cookie: oldOp })).status, 200);
  assert.equal((await update({ username: 'ops2', role: 'viewer' })).status, 200);
  assert.equal((await f.request('session', { cookie: oldOp })).status, 401);
  const renamed = await f.login('ops2');
  assert.equal((await (await f.request('session', { cookie: renamed })).json()).role, 'viewer');

  assert.equal((await update({ enabled: false })).status, 200);
  assert.equal((await f.request('session', { cookie: renamed })).status, 401);
  assert.equal((await f.request('login', { method: 'POST', data: { username: 'ops2', password: memberPassword } })).status, 401);
  assert.equal((await update({ enabled: true, password: 'reset-member-password' })).status, 200);
  const reset = await f.login('ops2', 'reset-member-password');
  assert.equal((await f.request('password', { cookie: reset, method: 'POST', data: { currentPassword: 'wrong', newPassword: 'changed-member-password' } })).status, 400);
  const changed = await f.request('password', { cookie: reset, method: 'POST', data: { currentPassword: 'reset-member-password', newPassword: 'changed-member-password' } });
  assert.equal(changed.status, 200);
  assert.match(changed.headers.get('Set-Cookie'), /Max-Age=0/);
  assert.equal((await f.request('session', { cookie: reset })).status, 401);
  const fresh = await f.login('ops2', 'changed-member-password');

  assert.equal((await f.request('session', { cookie: f.owner })).status, 200);
  assert.equal((await f.request('session', { cookie: observer })).status, 200);
  assert.equal((await f.request('logout', { cookie: fresh, method: 'POST', data: {} })).status, 200);
  assert.equal((await f.request('session', { cookie: fresh })).status, 401);
  assert.equal((await f.request('session', { cookie: observer })).status, 200);
});

test('账户列表元信息、并发版本锁、强制下线与永久删除流程及权限边界', async t => {
  const f = await fixture(t);
  const ownerPeer = await f.login('admin', ownerPassword);
  const member = await f.create('member1', 'operator');
  const memberCookie1 = await f.login('member1');
  const memberCookie2 = await f.login('member1');

  const listed = await (await f.request('accounts', { cookie: f.owner })).json();
  assert.equal(listed.summary.total, 2);
  assert.equal(listed.summary.operators, 1);
  assert.equal(listed.meta.owner.activeSessions, 2);
  assert.equal(listed.meta[member.id].activeSessions, 2);
  assert.equal(listed.meta[member.id].revision, 1);
  assert.ok(listed.meta[member.id].lastLoginAt > 0);

  // 非主账户不能访问强制下线与删除接口
  assert.equal((await f.request(`accounts/${member.id}/revoke-sessions`, { cookie: memberCookie1, method: 'POST', data: {} })).status, 403);
  assert.equal((await f.request(`accounts/${member.id}`, { cookie: memberCookie1, method: 'DELETE' })).status, 403);

  // 并发版本校验：错误版本返回 409，正确版本成功推进 revision
  assert.equal((await f.request(`accounts/${member.id}`, {
    cookie: f.owner, method: 'PUT', data: { role: 'viewer', expectedRevision: 99 }
  })).status, 409);
  assert.equal((await f.request(`accounts/${member.id}`, {
    cookie: f.owner, method: 'PUT', data: { role: 'viewer', expectedRevision: 1 }
  })).status, 200);

  // 强制下线成员全部会话后立即失效，仍可使用原密码重新登录
  const freshMember = await f.login('member1');
  const revokeMemberRes = await f.request(`accounts/${member.id}/revoke-sessions`, {
    cookie: f.owner, method: 'POST', data: {}
  });
  assert.equal(revokeMemberRes.status, 200);
  assert.equal((await revokeMemberRes.json()).revoked, 1);
  assert.equal((await f.request('session', { cookie: freshMember })).status, 401);
  assert.equal((await f.request('session', { cookie: memberCookie1 })).status, 401);
  assert.equal((await f.request('session', { cookie: memberCookie2 })).status, 401);
  const reLoggedIn = await f.login('member1');
  assert.equal((await f.request('session', { cookie: reLoggedIn })).status, 200);

  // 主账户下线其他设备：peer 会话立即失效，当前主账户会话不受影响
  const revokeOwnerRes = await f.request('accounts/owner/revoke-sessions', {
    cookie: f.owner, method: 'POST', data: {}
  });
  assert.equal(revokeOwnerRes.status, 200);
  assert.equal((await revokeOwnerRes.json()).revoked, 1);
  assert.equal((await f.request('session', { cookie: f.owner })).status, 200);
  assert.equal((await f.request('session', { cookie: ownerPeer })).status, 401);

  // 删除账户：主账户禁止删除；成员按版本锁校验后永久删除并清理会话
  assert.equal((await f.request('accounts/owner', { cookie: f.owner, method: 'DELETE' })).status, 403);
  assert.equal((await f.request(`accounts/${member.id}`, {
    cookie: f.owner, method: 'DELETE', data: { expectedRevision: 1 }
  })).status, 409);
  const delRes = await f.request(`accounts/${member.id}`, {
    cookie: f.owner, method: 'DELETE', data: { expectedRevision: 2 }
  });
  assert.equal(delRes.status, 200);
  assert.equal((await f.request('session', { cookie: reLoggedIn })).status, 401);
  assert.equal((await f.request('login', { method: 'POST', data: { username: 'member1', password: memberPassword } })).status, 401);
  const afterDelete = await (await f.request('accounts', { cookie: f.owner })).json();
  assert.equal(afterDelete.accounts.length, 1);
  assert.equal(afterDelete.accounts[0].id, 'owner');
});

test('五级权限矩阵：admin 与 maintainer 边界隔离，且健康管理严格仅限主账户', async t => {
  const f = await fixture(t);
  await f.create('admin1', 'admin');
  await f.create('maint1', 'maintainer');
  await f.create('op1', 'operator');
  await f.create('view1', 'viewer');

  const summary = (await (await f.request('accounts', { cookie: f.owner })).json()).summary;
  assert.equal(summary.total, 5);
  assert.equal(summary.admins, 1);
  assert.equal(summary.maintainers, 1);
  assert.equal(summary.operators, 1);
  assert.equal(summary.viewers, 1);

  const adminCookie = await f.login('admin1');
  const maintCookie = await f.login('maint1');
  const opCookie = await f.login('op1');
  const viewCookie = await f.login('view1');

  // 所有非 owner 角色（含 L4 业务管理员、L3 运维专员）均完全禁止访问健康管理与健康监看接口
  for (const [role, cookie] of [
    ['admin', adminCookie],
    ['maintainer', maintCookie],
    ['operator', opCookie],
    ['viewer', viewCookie]
  ]) {
    assert.equal((await f.request('health-planner', { cookie })).status, 403, `${role} GET health-planner`);
    assert.equal((await f.request('health-planner', { cookie, method: 'PUT', data: { enabled: true } })).status, 403, `${role} PUT health-planner`);
    assert.equal((await f.request('health-monitor', { cookie })).status, 403, `${role} GET health-monitor`);
    assert.equal((await f.request('health-monitor/watch-day?userKey=41001&date=2026-03-08', { cookie })).status, 403, `${role} GET watch-day`);
    assert.equal((await f.request('health-monitor/export', { cookie })).status, 403, `${role} GET health-monitor/export`);
  }
  assert.equal((await f.request('health-planner', { cookie: f.owner })).status, 200);
  assert.equal((await f.request('health-monitor', { cookie: f.owner })).status, 200);

  // L3 maintainer：仅可查看连接与脱敏日志/状态并做非破坏性重启或扫码状态检查，不能修改配置/私聊/退出 QQ
  const maintConfig = await f.request('workspace/config', { cookie: maintCookie });
  assert.equal(maintConfig.status, 200);
  assert.deepEqual(Object.keys(await maintConfig.json()).sort(), ['enabled', 'napcatTokenConfigured', 'onebotTokenConfigured']);
  assert.equal((await f.request('workspace/config', { cookie: maintCookie, method: 'PUT', data: { enabled: false } })).status, 403);
  const maintHealth = await f.request('health', { cookie: maintCookie });
  assert.equal(maintHealth.status, 200);
  assert.deepEqual(Object.keys((await maintHealth.json()).email), ['enabled']);
  const maintStatus = await f.request('status', { cookie: maintCookie });
  assert.equal(maintStatus.status, 200);
  assert.equal((await f.request('live-tasks', { cookie: maintCookie })).status, 200);
  assert.equal((await f.request('napcat/status', { cookie: maintCookie })).status, 200);
  assert.notEqual((await f.request('test-onebot', { cookie: maintCookie, method: 'POST', data: {} })).status, 403);
  for (const blocked of [
    ['napcat/logout', 'POST', {}],
    ['napcat/connect', 'POST', { totpCode: '123456' }],
    ['qq-sms/status', 'GET'],
    ['webhook-token', 'GET'],
    ['test-deepseek', 'POST', {}],
    ['config', 'GET'],
    ['conversations', 'GET'],
    ['tavern/config', 'GET'],
    ['reminders', 'GET'],
    ['accounts', 'GET']
  ]) {
    assert.equal((await f.request(blocked[0], { cookie: maintCookie, method: blocked[1], data: blocked[2] })).status, 403, `maintainer blocked ${blocked[0]}`);
  }

  // L4 admin：可管理群白名单、群酒馆绑定、群插件与群提醒；屏蔽所有密钥/URL、私聊资源、记忆与账号安全
  const adminCfgRes = await f.request('workspace/config', { cookie: adminCookie });
  assert.equal(adminCfgRes.status, 200);
  const adminCfg = await adminCfgRes.json();
  assert.equal('allowedPrivateUsers' in adminCfg, false);
  assert.equal('deepseekKeyConfigured' in adminCfg, false);
  assert.equal('asrApiKeyConfigured' in adminCfg, false);
  assert.equal((await f.request('workspace/config', {
    cookie: adminCookie, method: 'PUT',
    data: { allowedGroups: [{ id: '123456', ds: true, video: false, scheduledChat: true }], musicEnabled: false }
  })).status, 200);
  for (const forbiddenPatch of [
    { allowedPrivateUsers: ['10001'] },
    { deepseekKey: 'sk-test' },
    { napcatUrl: 'http://127.0.0.1:6099' },
    { smtpHost: 'smtp.example.com' },
    { asrApiKey: 'sk-asr' },
    { adminAlertQq: '10001' }
  ]) {
    assert.equal((await f.request('workspace/config', { cookie: adminCookie, method: 'PUT', data: forbiddenPatch })).status, 403);
  }

  // admin 酒馆与私聊隔离、提醒/世界赛私聊目标拦截
  const tavernGet = await f.request('tavern/config', { cookie: adminCookie });
  assert.equal(tavernGet.status, 200);
  assert.deepEqual((await tavernGet.json()).userBindings, {});
  const tavernChars = (await (await f.request('tavern/characters', { cookie: adminCookie })).json()).characters || [];
  assert.equal((await f.request('tavern/config', { cookie: adminCookie, method: 'PUT', data: { userBindings: { '10001': tavernChars[0]?.id || 'char-1' } } })).status, 403);
  const validGroupBindings = tavernChars[0]?.id ? { '123456': tavernChars[0].id } : {};
  assert.equal((await f.request('tavern/config', { cookie: adminCookie, method: 'PUT', data: { groupBindings: validGroupBindings } })).status, 200);
  assert.equal((await f.request('reminders', { cookie: adminCookie })).status, 200);
  assert.equal((await f.request('reminders', { cookie: adminCookie, method: 'POST', data: { targetType: 'private', userId: '10001', content: '私聊提醒', runAt: Date.now() + 60_000 } })).status, 403);
  assert.equal((await f.request('worlds-commentary/sessions/start', { cookie: adminCookie, method: 'POST', data: { targetKey: 'private:10001' } })).status, 403);
  for (const blocked of [
    'memories', 'conversations', 'links/status', 'checkin', 'backup/list', 'admin/phone', 'accounts', 'webhook-token', 'qq-sms/status', 'config'
  ]) {
    assert.equal((await f.request(blocked, { cookie: adminCookie })).status, 403, `admin blocked ${blocked}`);
  }
  assert.equal((await f.request('napcat/logout', { cookie: adminCookie, method: 'POST', data: {} })).status, 403);
  assert.equal((await f.request('test-deepseek', { cookie: adminCookie, method: 'POST', data: {} })).status, 403);
  assert.equal((await f.request('subscriptions', { cookie: adminCookie })).status, 200);
  assert.equal((await f.request('game-calendar', { cookie: adminCookie })).status, 200);
  assert.equal((await f.request('fun', { cookie: adminCookie })).status, 200);
  assert.equal((await f.request('custom-commands', { cookie: adminCookie })).status, 200);
  assert.equal((await f.request('knowledge', { cookie: adminCookie })).status, 200);
});
