import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSSRApp } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { createApplication } from '../src/server.mjs';
import { useConsole } from '../frontend/src/composables/useConsole.js';

function createMockLolesports() {
  return {
    async discoverWorldsOverview() {
      return {
        live: [],
        upcoming: [{
          matchId: 'worlds-finals-1',
          startTime: '2026-11-14T19:00:00Z',
          state: 'unstarted',
          leagueSlug: 'worlds',
          tournamentName: 'Worlds 2026',
          bestOf: 5,
          blueCode: 'GEN',
          redCode: 'BLG',
          blueName: 'Gen.G',
          redName: 'Bilibili Gaming',
          scores: { blue: 0, red: 0 },
          games: [{ id: 'g1', number: 1, state: 'unstarted' }]
        }],
        completed: []
      };
    },
    async getEventDetails(id) {
      return {
        matchId: id,
        state: 'unstarted',
        bestOf: 5,
        blueCode: 'GEN',
        redCode: 'BLG',
        scores: { blue: 0, red: 0 },
        games: [{ id: 'g1', number: 1, state: 'unstarted' }]
      };
    },
    async getLiveMatches() { return []; },
    async getWindow() { return null; }
  };
}

async function createAppFixture(t) {
  const dataDir = await mkdtemp(join(tmpdir(), 'qqbot-worlds-api-'));
  const sent = [];
  const app = await createApplication({
    dataDir,
    initialPassword: 'test1234',
    worldsCommentaryAutoStart: false,
    worldsCommentaryLolesports: createMockLolesports(),
    healthPlannerAutoStart: false,
    checkinAutoStart: false,
    subscriptionAutoStart: false,
    scheduledChatAutoStart: false,
    bilibiliAutoStart: false,
    douyinAutoStart: false
  });
  app.store.save({ enabled: true, allowedGroups: [{ id: '10001', ds: true, video: false }], allowedPrivateUsers: ['1219853295'] });
  const privateSent = [];
  app.bot.onebot = async (action, params) => {
    if (action === 'send_group_msg') sent.push(params);
    if (action === 'send_private_msg') privateSent.push(params);
    return { message_id: sent.length + privateSent.length };
  };
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${app.server.address().port}`;
  t.after(async () => {
    app.bot.close();
    await new Promise(resolve => { app.server.close(resolve); app.server.closeAllConnections(); });
    await rm(dataDir, { recursive: true, force: true });
  });
  return { app, url, sent, privateSent };
}

async function loginCookie(url) {
  const res = await fetch(`${url}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Admin-Request': '1' },
    body: JSON.stringify({ username: 'admin', password: 'test1234' })
  });
  assert.equal(res.status, 200);
  const raw = res.headers.get('set-cookie');
  return raw ? raw.split(';')[0] : '';
}

test('世界赛实时解说后端 API (/api/worlds-commentary*) 鉴权、配置、群控与私聊限时测试联动关闭', async t => {
  const { app, url, sent, privateSent } = await createAppFixture(t);

  // 未登录拒绝访问
  assert.equal((await fetch(`${url}/api/worlds-commentary`)).status, 401);

  const cookie = await loginCookie(url);
  const headers = { Cookie: cookie, 'Content-Type': 'application/json', 'X-Admin-Request': '1' };

  const getRes = await fetch(`${url}/api/worlds-commentary`, { headers: { Cookie: cookie } });
  assert.equal(getRes.status, 200);
  const initial = await getRes.json();
  assert.equal(initial.settings.enabled, true);
  assert.equal(initial.overview.upcoming[0].blueCode, 'GEN');

  // 非法 QQ 校验返回 400
  const badPut = await fetch(`${url}/api/worlds-commentary`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ adminQqs: ['abc'] })
  });
  assert.equal(badPut.status, 400);

  // 添加管理员 QQ 并保存参数
  const putRes = await fetch(`${url}/api/worlds-commentary`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ adminQqs: ['12345678'], freeChatEnabled: true, allowGroupAdmins: false })
  });
  assert.equal(putRes.status, 200);
  const updated = await putRes.json();
  assert.deepEqual(updated.settings.adminQqs, ['12345678']);
  assert.equal(updated.settings.allowGroupAdmins, false);
  assert.equal(updated.stats.adminCount, 1);

  // 非白名单群启动应拒绝
  const unallowedStart = await fetch(`${url}/api/worlds-commentary/start`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ groupId: '99999', mode: 'live' })
  });
  assert.equal(unallowedStart.status, 400);

  // 白名单群启动进入守候并发送群通知
  const startRes = await fetch(`${url}/api/worlds-commentary/start`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ groupId: '10001', mode: 'live', query: 'BLG' })
  });
  assert.equal(startRes.status, 200);
  const started = await startRes.json();
  assert.equal(started.session.active, true);
  assert.equal(started.session.mode, 'waiting');
  assert.equal(sent.length, 1);

  // 将 10001 移出白名单 -> 会话自动关闭
  const cfgPut = await fetch(`${url}/api/config`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ allowedGroups: [] })
  });
  assert.equal(cfgPut.status, 200);
  assert.equal(app.worldsCommentaryStore.getSession('10001')?.active, false);

  // 未在私聊白名单中的 QQ 启动私聊测试应拒绝
  const unallowedPriv = await fetch(`${url}/api/worlds-commentary/start`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ targetKey: 'private:999999', mode: 'replay', durationSeconds: 120 })
  });
  assert.equal(unallowedPriv.status, 400);

  // 白名单私聊 1219853295 启动 120 秒等待/回放测试 -> 只发送私聊消息且保留测试时长
  const sentBeforePriv = sent.length;
  const privStart = await fetch(`${url}/api/worlds-commentary/start`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ targetKey: 'private:1219853295', mode: 'live', durationSeconds: 120 })
  });
  assert.equal(privStart.status, 200);
  const privBody = await privStart.json();
  assert.equal(privBody.session.groupId, 'private:1219853295');
  assert.equal(privBody.session.targetType, 'private');
  assert.equal(privBody.session.testDurationSeconds, 120);
  assert.equal(sent.length, sentBeforePriv);
  assert.equal(privateSent.length, 1);
  assert.equal(String(privateSent[0].user_id), '1219853295');

  // 将 1219853295 移出私聊白名单 -> 私聊会话同步关闭
  const privDisable = await fetch(`${url}/api/config`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ allowedPrivateUsers: [] })
  });
  assert.equal(privDisable.status, 200);
  assert.equal(app.worldsCommentaryStore.getSession('private:1219853295')?.active, false);
});

test('useConsole 前端管理世界赛解说页面路由、管理员增删与群控操作', async t => {
  const prevLoc = globalThis.location;
  const prevHist = globalThis.history;
  globalThis.location = { hash: '#overview', origin: 'http://127.0.0.1:3080' };
  globalThis.history = {
    replaceState(_s, _t, h) { globalThis.location.hash = h; },
    pushState(_s, _t, h) { globalThis.location.hash = h; }
  };
  t.after(() => {
    if (prevLoc === undefined) delete globalThis.location; else globalThis.location = prevLoc;
    if (prevHist === undefined) delete globalThis.history; else globalThis.history = prevHist;
  });

  let c;
  await renderToString(createSSRApp({ setup() { c = useConsole(); return () => null; } }));
  c.state.authenticated = true;

  let currentData = {
    settings: {
      enabled: true,
      adminQqs: [],
      allowGroupAdmins: true,
      pollIntervalSeconds: 15,
      commentaryCooldownSeconds: 35,
      idleSummaryMinutes: 8,
      freeChatEnabled: true,
      freeChatCooldownSeconds: 10,
      tavernToneEnabled: true,
      autoWatchLive: true,
      maxSessionHours: 6
    },
    stats: { adminCount: 0, activeSessionCount: 0, commentarySent: 0, freeChatReplies: 0, freeChatSilent: 0 },
    sessions: [],
    overview: { live: [], upcoming: [], completed: [] }
  };

  const startedPayloads = [];
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    const u = String(url);
    if (u.includes('worlds-commentary/start') && options.method === 'POST') {
      const payload = JSON.parse(options.body);
      startedPayloads.push(payload);
      currentData = {
        ...currentData,
        sessions: [{
          groupId: payload.targetKey || payload.groupId,
          active: true,
          mode: payload.mode === 'replay' ? 'replay' : 'waiting',
          matchTitle: 'BLG vs T1',
          scores: { blue: 0, red: 0 },
          gameNumber: 1,
          bestOf: 5,
          testDurationSeconds: payload.durationSeconds || 0
        }],
        stats: { ...currentData.stats, activeSessionCount: 1 }
      };
      return Response.json(currentData);
    }
    if (u.includes('worlds-commentary/stop') && options.method === 'POST') {
      const payload = JSON.parse(options.body);
      currentData = { ...currentData, sessions: [{ groupId: payload.targetKey || payload.groupId, active: false, mode: 'ended', matchTitle: 'BLG vs T1', scores: { blue: 0, red: 0 }, gameNumber: 1, bestOf: 5 }], stats: { ...currentData.stats, activeSessionCount: 0 } };
      return Response.json(currentData);
    }
    if (u.includes('worlds-commentary') && options.method === 'PUT') {
      const patch = JSON.parse(options.body);
      const nextSettings = { ...currentData.settings, ...patch };
      currentData = { ...currentData, settings: nextSettings, stats: { ...currentData.stats, adminCount: nextSettings.adminQqs.length } };
      return Response.json(currentData);
    }
    if (u.includes('worlds-commentary')) {
      return Response.json(currentData);
    }
    return Response.json({});
  });

  c.navigate('plugins/worlds');
  assert.equal(c.state.page, 'plugins');
  assert.equal(c.state.pluginDetail, 'worlds');
  assert.equal(globalThis.location.hash, '#plugins/worlds');

  for (let i = 0; i < 10 && c.state.busy.worldsStatus; i += 1) await Promise.resolve();
  if (!c.state.worldsCommentary) await c.loadWorldsCommentary();

  await c.addWorldsAdminQq('666888999');
  assert.deepEqual(c.state.worldsCommentary.settings.adminQqs, ['666888999']);

  await c.startWorldsSession({ targetKey: 'private:1219853295', mode: 'replay', query: 'BLG', durationSeconds: 120 });
  assert.equal(c.state.worldsCommentary.stats.activeSessionCount, 1);
  assert.equal(startedPayloads[0].targetKey, 'private:1219853295');
  assert.equal(startedPayloads[0].durationSeconds, 120);

  await c.stopWorldsSession('private:1219853295');
  assert.equal(c.state.worldsCommentary.stats.activeSessionCount, 0);

  await c.removeWorldsAdminQq('666888999');
  assert.deepEqual(c.state.worldsCommentary.settings.adminQqs, []);
});
