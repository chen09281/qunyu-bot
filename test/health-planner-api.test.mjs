import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSSRApp } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { createApplication } from '../src/server.mjs';
import { HealthPlannerStore } from '../src/health-planner/store.mjs';
import { useConsole } from '../frontend/src/composables/useConsole.js';

const built = existsSync(resolve(dirname(fileURLToPath(import.meta.url)), '../dist/index.html'));

async function fixture(t) {
  const dataDir = await mkdtemp(join(tmpdir(), 'qqbot-hp-api-'));
  const app = await createApplication({
    dataDir,
    initialPassword: 'test1234',
    healthPlannerAutoStart: false,
    checkinAutoStart: false,
    subscriptionAutoStart: false,
    scheduledChatAutoStart: false,
    bilibiliAutoStart: false,
    douyinAutoStart: false
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${app.server.address().port}`;
  t.after(async () => {
    app.bot.close();
    await new Promise(resolve => { app.server.close(resolve); app.server.closeAllConnections(); });
    await rm(dataDir, { recursive: true, force: true });
  });
  return { app, url };
}

test('Apple Watch 日数据按 Token 和本地日隔离，补传后可从磁盘查询', async t => {
  const { app, url } = await fixture(t);
  const store = app.healthPlannerStore;
  store.now = () => Date.parse('2026-11-26T02:00:00Z');
  const owner = store.ensureUser('51001');
  const other = store.ensureUser('51002');
  store.save();
  const endpoint = url + '/bridge/health/watch-day';
  const get = (query = '', token = owner.syncToken) => fetch(endpoint + query, {
    headers: { Authorization: 'Bearer ' + token }
  });
  const post = (data, token = owner.syncToken, mime = 'application/json') => fetch(endpoint, {
    method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': mime },
    body: JSON.stringify(data)
  });
  const sample = { start: '2026-11-25T08:00:00-08:00', end: '2026-11-25T08:05:00-08:00', value: 256, source: 'My Watch' };
  const data = {
    schemaVersion: 1, date: '2026-11-25', timeZone: 'America/Los_Angeles', collectedAt: '2026-11-25T17:00:00-08:00',
    metrics: { stepCount: { unit: 'count', samples: [sample] } },
    sleep: [{ start: '2026-11-24T23:00:00-08:00', end: '2026-11-25T02:00:00-08:00', stage: 'asleepCore', source: 'My Watch' }]
  };
  assert.equal((await fetch(endpoint)).status, 401);
  assert.equal((await post({}, 'invalid')).status, 401);
  assert.equal((await post(data, owner.syncToken, 'text/plain')).status, 415);
  assert.equal((await get('?date=2026-02-30')).status, 400);
  assert.equal((await get('?date=')).status, 400);
  assert.deepEqual(await (await post(data)).json(), { ok: true, date: data.date });
  assert.equal((await post(data)).status, 200);
  assert.equal((await get('?date=' + data.date + '&userId=51001', other.syncToken)).status, 404);
  const read = await get();
  assert.equal(read.status, 200, '当地是 25 日，UTC 已经是 26 日');
  assert.equal(read.headers.get('cache-control'), 'no-store');
  const first = await read.json();
  assert.equal(first.summary.metrics.stepCount.sum, 256);
  assert.equal(first.summary.sleep.totalAsleepMin, 180);
  assert.equal(first.data.metrics.stepCount.samples.length, 1);
  assert.equal((await get('?date=2026-11-26')).status, 404);

  const later = { ...data, collectedAt: '2026-11-25T17:30:00-08:00', sleep: [], metrics: {
    stepCount: { unit: 'count', samples: [] },
    heartRate: { unit: 'bpm', samples: [{ ...sample, value: 72, end: sample.start }] }
  } };
  assert.equal((await post(later)).status, 200);
  assert.equal((await post(data)).status, 409, '旧采集不能回滚新记录');
  assert.equal((await post({ ...later, timeZone: 'America/Vancouver' })).status, 409);
  assert.equal((await post({ ...later, metrics: {} })).status, 400);
  assert.equal((await post({ ...later, metrics: { heartRate: { unit: 'ms', samples: [sample] } } })).status, 400);
  assert.equal((await post({
    ...later, format: 'shortcut-columns', rawMetrics: {
      stepCount: { starts: sample.start, values: '300', units: 'count', sources: sample.source, grouped: 'hour' },
      heartRate: { starts: ' ', values: ' ', units: ' ', sources: ' ' }
    }
  })).status, 200);
  const saved = await (await get('?date=' + data.date)).json();
  assert.equal(saved.summary.metrics.stepCount.sum, 300);
  assert.equal(saved.summary.metrics.heartRate.avg, 72);
  assert.deepEqual(saved.data.sleep, first.data.sleep);
  const bytes = await readFile(store.watchDays.path);
  assert.equal(bytes.includes(Buffer.from(sample.source)), false);
  assert.equal(bytes.includes(Buffer.from(data.timeZone)), false);
  const reloaded = new HealthPlannerStore(app.dataDir);
  try {
    assert.deepEqual(reloaded.watchDays.get(owner.userId, data.date), saved.data);
  } finally {
    reloaded.watchDays.close();
  }
  const oldToken = owner.syncToken;
  store.rotateSyncToken(owner.userId);
  assert.equal((await get('', oldToken)).status, 401);
  assert.equal((await get()).status, 200);

  // Relative date queries (today / yesterday / latest) + shortcut-columns upload + admin /api/health-monitor/watch-day
  store.now = () => Date.parse('2026-11-26T12:00:00+08:00');
  const colPost = await post({
    schemaVersion: 1,
    format: 'shortcut-columns',
    date: '2026-11-25',
    timeZone: 'America/Los_Angeles',
    collectedAt: '2026-11-26T12:00:00+08:00',
    watchSource: 'My Watch',
    rawMetrics: {
      oxygenSaturation: {
        starts: '2026-11-25T06:00:00-08:00',
        ends: '2026-11-25T06:00:00-08:00',
        values: '0.99',
        units: '%',
        sources: 'My Watch'
      }
    }
  });
  assert.equal(colPost.status, 200);
  const latestRes = await get('?date=latest');
  assert.equal(latestRes.status, 200);
  const latestJson = await latestRes.json();
  assert.equal(latestJson.summary.metrics.oxygenSaturation.latest, 99);
  assert.equal((await get('?date=today')).status, 200, '2026-11-26 12:00+08:00 在洛杉矶仍是 2026-11-25 20:00');
  store.now = () => Date.parse('2026-11-26T20:00:00-08:00');
  assert.equal((await get('?date=yesterday')).status, 200);
  assert.equal((await get('?date=today')).status, 404);

  // Admin /api/health-monitor/watch-day requires admin cookie, never leaks syncToken
  assert.equal((await fetch(`${url}/api/health-monitor/watch-day?userId=51001&date=latest`)).status, 401);
  const loginRes = await fetch(`${url}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-admin-request': '1' },
    body: JSON.stringify({ username: 'admin', password: 'test1234' })
  });
  const cookie = loginRes.headers.get('set-cookie').split(';')[0];
  const adminWatchRes = await fetch(`${url}/api/health-monitor/watch-day?userId=51001&date=yesterday`, {
    headers: { Cookie: cookie }
  });
  assert.equal(adminWatchRes.status, 200);
  assert.equal(adminWatchRes.headers.get('cache-control'), 'no-store');
  const adminWatchRaw = await adminWatchRes.text();
  assert.equal(adminWatchRaw.includes(owner.syncToken), false);
  const adminWatch = JSON.parse(adminWatchRaw);
  assert.equal(adminWatch.userId, '51001');
  assert.equal(adminWatch.date, '2026-11-25');
  assert.deepEqual(adminWatch.availableDays, ['2026-11-25']);
  assert.equal(adminWatch.summary.metrics.oxygenSaturation.latest, 99);
  const adminMissingDay = await fetch(`${url}/api/health-monitor/watch-day?userId=51001&date=today`, {
    headers: { Cookie: cookie }
  });
  assert.equal(adminMissingDay.status, 404);
  assert.deepEqual((await adminMissingDay.json()).availableDays, ['2026-11-25']);

  store.deleteUser(owner.userId);
  store.ensureUser(owner.userId);
  assert.equal((await get('?date=' + data.date, store.getUser(owner.userId).syncToken)).status, 404);
});

test('Apple 健康桥接 API (/bridge/health/*) 鉴权与读写闭环，不被后台同源拦截或返回 HTML', { skip: built ? false : '需要先 npm run build' }, async t => {
  const { app, url } = await fixture(t);
  const user = app.healthPlannerStore.upsertProfile('50001', { userName: '小张', groupId: '10001' }, {
    sex: 'male', age: 27, heightCm: 178, weightKg: 76, bodyFatPct: null,
    goal: 'cut', activityLevel: 'moderate', dietStyle: 'balanced', dislikes: [], mealRatios: { breakfast: 0.3, lunch: 0.4, dinner: 0.3 }
  });
  const { log: firstMeal } = app.healthPlannerStore.addMealLog('50001', '2026-11-13', {
    mealType: 'lunch', summary: '轻食鸡胸肉沙拉', calories: 480, proteinG: 38, carbsG: 35, fatG: 16
  }, true);
  const { log: macroOnly } = app.healthPlannerStore.addMealLog('50001', '2026-11-13', {
    mealType: 'lunch', summary: '手动录入营养素', calories: 0, proteinG: 6, carbsG: 3, fatG: 2,
    loggedAt: Date.parse('2026-11-13T12:45:00+08:00')
  }, true, { manualSync: true });
  const { log: historical } = app.healthPlannerStore.addMealLog('50001', '2026-11-13', {
    mealType: 'lunch', summary: '未加入同步队列的历史餐食', calories: 500
  }, false);

  // 1. Missing or invalid token returns 401 JSON
  const unauthSync = await fetch(`${url}/bridge/health/sync`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ steps: 5000 })
  });
  assert.equal(unauthSync.status, 401);

  const badPending = await fetch(`${url}/bridge/health/pending`, {
    headers: { Authorization: 'Bearer wrong-token' }
  });
  assert.equal(badPending.status, 401);
  assert.match(badPending.headers.get('content-type'), /application\/json/);

  // 2. Unknown /bridge/ path returns JSON 404 (not SPA index.html)
  const missingBridge = await fetch(`${url}/bridge/health/nonexistent`);
  assert.equal(missingBridge.status, 404);
  assert.match(missingBridge.headers.get('content-type'), /application\/json/);

  // 3. Valid Apple Health sync updates weight & TDEE
  const syncRes = await fetch(`${url}/bridge/health/sync`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${user.syncToken}`
    },
    body: JSON.stringify({
      date: '2026-11-13',
      steps: 10500,
      activeEnergyKcal: 520,
      weightKg: 74.8
    })
  });
  assert.equal(syncRes.status, 200);
  const syncBody = await syncRes.json();
  assert.equal(syncBody.ok, true);
  assert.equal(syncBody.metrics.activeEnergyKcal, 520);
  assert.equal(syncBody.dailyTargets.tdeeSource, 'apple_active_energy');
  assert.equal(app.healthPlannerStore.getUser('50001').profile.weightKg, 74.8);

  // 4. Pull pending items and acknowledge completion
  const pendingRes = await fetch(`${url}/bridge/health/pending`, {
    headers: { Authorization: `Bearer ${user.syncToken}` }
  });
  assert.equal(pendingRes.status, 200);
  const pendingBody = await pendingRes.json();
  assert.equal(pendingBody.count, 2);
  const recorded = pendingBody.items.find(item => item.id !== macroOnly.id);
  assert.deepEqual([recorded.calories, recorded.proteinG, recorded.carbsG, recorded.fatG], [480, 38, 35, 16]);
  const pendingMacros = pendingBody.items.find(item => item.id === macroOnly.id);
  assert.deepEqual([pendingMacros.calories, pendingMacros.proteinG, pendingMacros.carbsG, pendingMacros.fatG], [0, 6, 3, 2]);
  assert.equal(pendingMacros.loggedAtIso, '2026-11-13T12:45:00+08:00');
  const bridgeHeaders = { Authorization: `Bearer ${user.syncToken}` };
  const pullPage = () => fetch(`${url}/bridge/health/pending?limit=1`, { headers: bridgeHeaders }).then(r => r.json());
  assert.deepEqual((await pullPage()).items.map(item => item.id), [firstMeal.id]);
  assert.equal((await fetch(`${url}/bridge/health/pending?limit=0`, { headers: bridgeHeaders })).status, 400);
  assert.equal((await fetch(`${url}/bridge/health/pending?limit=101`, { headers: bridgeHeaders })).status, 400);

  const acknowledge = ids => fetch(`${url}/bridge/health/ack`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${user.syncToken}`
    },
    body: JSON.stringify({ ids })
  });
  const ackFirst = await acknowledge([recorded.id]);
  assert.deepEqual(await ackFirst.json(), { ok: true, acked: 1, remaining: 1 });
  assert.deepEqual((await pullPage()).items.map(item => item.id), [macroOnly.id]);
  const ackRes = await acknowledge(`${macroOnly.id}\n`);
  assert.equal(ackRes.status, 200);
  const ackBody = await ackRes.json();
  assert.equal(ackBody.acked, 1);
  assert.equal(ackBody.remaining, 0);
  const meals = app.healthPlannerStore.getUser('50001').mealLogs['2026-11-13'];
  assert.ok(meals.find(meal => meal.id === macroOnly.id).appleSyncedAt > 0);
  assert.equal(meals.find(meal => meal.id === historical.id).appleSyncedAt, undefined);

  // 5. Admin /api/health-planner requires session and omits PII/syncToken
  assert.equal((await fetch(`${url}/api/health-planner`)).status, 401);
  const loginRes = await fetch(`${url}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-admin-request': '1' },
    body: JSON.stringify({ username: 'admin', password: 'test1234' })
  });
  assert.equal(loginRes.status, 200);
  const cookie = loginRes.headers.get('set-cookie').split(';')[0];

  const adminGet = await fetch(`${url}/api/health-planner`, { headers: { Cookie: cookie } });
  assert.equal(adminGet.status, 200);
  const summaryText = await adminGet.text();
  assert.equal(summaryText.includes('74.8'), false, '后台汇总接口不应暴露个人体重明细');
  assert.equal(summaryText.includes(user.syncToken), false, '后台汇总接口不应暴露个人同步 Token');
  const summary = JSON.parse(summaryText);
  assert.equal(summary.stats.userCount, 1);
  assert.equal(summary.stats.appleBoundCount, 1);

  const adminPut = await fetch(`${url}/api/health-planner`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'x-admin-request': '1', Cookie: cookie },
    body: JSON.stringify({
      enabled: true,
      renderCard: false,
      pushSlots: { morningOverview: '08:00', breakfast: '', lunch: '12:00', dinner: '18:00' }
    })
  });
  assert.equal(adminPut.status, 200);
  const updated = await adminPut.json();
  assert.equal(updated.settings.renderCard, false);
  assert.equal(updated.settings.pushSlots.morningOverview, '08:00');
});

test('前端控制台 useConsole 支持 health-planner 插件导航、加载与保存', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const prevLoc = globalThis.location, prevHist = globalThis.history;
  globalThis.location = { hash: '#overview' };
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

  const sample = {
    settings: { enabled: true, renderCard: true, aiMenuEnhance: true, aiFoodVision: true, pushSlots: { morningOverview: '07:30', breakfast: '', lunch: '11:30', dinner: '17:30' } },
    stats: { userCount: 2, appleBoundCount: 1, pushEnabledCount: 2, mealsLoggedToday: 1, pushesToday: 1, pendingAppleItems: 0 }
  };
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    if (String(url).includes('health-planner') && options.method === 'PUT') {
      const body = JSON.parse(options.body);
      return Response.json({ ...sample, settings: { ...sample.settings, ...body } });
    }
    return Response.json(String(url).includes('health-planner') ? sample : {});
  });

  c.navigate('plugins/health-planner');
  assert.equal(c.state.page, 'plugins');
  assert.equal(c.state.pluginDetail, 'health-planner');
  assert.equal(globalThis.location.hash, '#plugins/health-planner');

  for (let i = 0; i < 10 && c.state.busy.healthPlannerStatus; i += 1) await Promise.resolve();
  if (!c.state.healthPlanner) await c.loadHealthPlanner();
  assert.equal(c.state.healthPlanner.stats.userCount, 2);

  c.state.healthPlannerSettings.renderCard = false;
  await c.saveHealthPlannerSettings(false);
  assert.equal(c.state.healthPlanner.settings.renderCard, false);
});

test('Apple Shortcuts 安装页 (/tools/health/*) 与快捷记餐端到端 API (/bridge/health/log)', async t => {
  const { app, url } = await fixture(t);

  // 1. Public shortcuts portal redirect, HTML page, external CSP assets, manifest, and signed .shortcut files
  const redirect = await fetch(`${url}/tools/health`, { redirect: 'manual' });
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.get('location'), '/tools/health/');

  const pageRes = await fetch(`${url}/tools/health/`);
  assert.equal(pageRes.status, 200);
  assert.match(pageRes.headers.get('content-type'), /text\/html/);
  const html = await pageRes.text();
  assert.match(html, /\/tools\/health\/health\.css/);
  assert.match(html, /\/tools\/health\/health\.js/);
  assert.match(html, /health-meals-bot-to-apple\.shortcut/);
  assert.match(html, /health-watch-yesterday-to-bot\.shortcut/);
  assert.match(html, /health-quick-log-meal\.shortcut/);
  assert.match(html, /health-import-unsynced-to-apple\.shortcut/);
  assert.doesNotMatch(html, /health-sync-apple-to-bot\.shortcut/);

  const cssRes = await fetch(`${url}/tools/health/health.css`);
  assert.equal(cssRes.status, 200);
  assert.match(cssRes.headers.get('content-type'), /text\/css/);

  const jsRes = await fetch(`${url}/tools/health/health.js`);
  assert.equal(jsRes.status, 200);
  assert.match(jsRes.headers.get('content-type'), /javascript/);

  const manifestRes = await fetch(`${url}/tools/health/manifest.json`);
  assert.equal(manifestRes.status, 200);
  const manifest = await manifestRes.json();
  assert.equal(manifest.files.length, 4);
  assert.equal((await fetch(`${url}/downloads/health-sync-apple-to-bot.shortcut`)).status, 404);
  for (const file of manifest.files) {
    assert.equal(file.available, true);
    assert.ok(file.bytes > 1000);
    assert.match(file.sha256, /^[a-f0-9]{64}$/);

    const headRes = await fetch(`${url}${file.url}`, { method: 'HEAD' });
    assert.equal(headRes.status, 200);
    assert.equal(Number(headRes.headers.get('content-length')), file.bytes);
    assert.equal((await headRes.arrayBuffer()).byteLength, 0);

    const binRes = await fetch(`${url}${file.url}`);
    assert.equal(binRes.status, 200);
    assert.equal(binRes.headers.get('content-type'), 'application/octet-stream');
    const disposition = binRes.headers.get('content-disposition');
    assert.match(disposition, /filename\*=UTF-8''/);
    if (file.name === 'health-import-unsynced-to-apple.shortcut') {
      assert.equal(decodeURIComponent(disposition.split("filename*=UTF-8''")[1]), '导入未同步记录到Apple健康.shortcut');
    }
    if (file.name === 'health-watch-yesterday-to-bot.shortcut') {
      assert.equal(decodeURIComponent(disposition.split("filename*=UTF-8''")[1]), '上传昨日AppleWatch健康.shortcut');
    }
    const bytes = Buffer.from(await binRes.arrayBuffer());
    assert.equal(bytes.subarray(0, 4).toString('ascii'), 'AEA1', `${file.name} 应为 Apple 已签名快捷指令`);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), file.sha256);
  }

  assert.equal((await fetch(`${url}/tools/health/`, { method: 'POST' })).status, 405);
  assert.equal((await fetch(`${url}/tools/health/nonexistent`)).status, 404);

  // 2. POST /bridge/health/log end-to-end auth, paused 503 guard, validation, text AI log, PNG vision log, and string ack
  const user = app.healthPlannerStore.upsertProfile('50002', { userName: '阿强', groupId: '10001' }, {
    sex: 'male', age: 29, heightCm: 175, weightKg: 74, bodyFatPct: null,
    goal: 'cut', activityLevel: 'moderate', dietStyle: 'balanced', dislikes: [], mealRatios: { breakfast: 0.3, lunch: 0.4, dinner: 0.3 }
  });

  const pausedRes = await fetch(`${url}/bridge/health/log`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user.syncToken}` },
    body: JSON.stringify({ text: '全麦面包2片' })
  });
  assert.equal(pausedRes.status, 503);

  app.store.save({ enabled: true, deepseekKey: 'test-ds-key' });

  const unauthLog = await fetch(`${url}/bridge/health/log`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: '全麦面包2片' })
  });
  assert.equal(unauthLog.status, 401);

  t.mock.method(app.bot, 'askAuxModel', async ({ images = [] }) => JSON.stringify(images.length ? {
    mealType: 'dinner',
    summary: '照片识别三文鱼poke碗',
    calories: 620,
    proteinG: 39,
    carbsG: 65,
    fatG: 20
  } : {
    mealType: 'lunch',
    summary: '牛肉面配卤蛋',
    calories: 680,
    proteinG: 32,
    carbsG: 86,
    fatG: 21
  }));

  const badImgRes = await fetch(`${url}/bridge/health/log`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user.syncToken}` },
    body: JSON.stringify({ imageBase64: Buffer.from('not-png').toString('base64') })
  });
  assert.equal(badImgRes.status, 400);

  const textLogRes = await fetch(`${url}/bridge/health/log`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user.syncToken}` },
    body: JSON.stringify({ mealType: 'auto', text: '牛肉面配卤蛋' })
  });
  assert.equal(textLogRes.status, 200);
  const textLog = await textLogRes.json();
  assert.equal(textLog.ok, true);
  assert.equal(textLog.source, 'ai_text');
  assert.equal(textLog.calories, 680);
  assert.match(textLog.notificationText, /DeepSeek\/AI 模型估算/);

  const tinyPng = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de', 'hex');
  const visionLogRes = await fetch(`${url}/bridge/health/log`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user.syncToken}` },
    body: JSON.stringify({ mealType: 'dinner', imageBase64: tinyPng.toString('base64') })
  });
  assert.equal(visionLogRes.status, 200);
  const visionLog = await visionLogRes.json();
  assert.equal(visionLog.source, 'vision');
  assert.equal(visionLog.calories, 620);

  const ackRes = await fetch(`${url}/bridge/health/ack`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user.syncToken}` },
    body: JSON.stringify({ ids: `${textLog.id}\n${visionLog.id}` })
  });
  assert.equal(ackRes.status, 200);
  const ackBody = await ackRes.json();
  assert.equal(ackBody.acked, 2);
  assert.equal(ackBody.remaining, 0);

  // Double-slash bridge URLs caused by a trailing slash in server base URL still route cleanly.
  const doubleSlashRes = await fetch(`${url}//bridge/health/pending`, {
    headers: { Authorization: `Bearer ${user.syncToken}` }
  });
  assert.equal(doubleSlashRes.status, 200);
  assert.deepEqual(await doubleSlashRes.json(), { ok: true, count: 0, items: [] });
});
