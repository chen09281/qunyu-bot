import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createApplication } from '../src/server.mjs';
import { HealthPlannerStore } from '../src/health-planner/store.mjs';

const profile = { sex: 'male', age: 30, heightCm: 175, weightKg: 72, bodyFatPct: 21,
  goal: 'maintain', activityLevel: 'moderate', dietStyle: 'balanced', dislikes: [],
  mealRatios: { breakfast: 0.3, lunch: 0.4, dinner: 0.3 } };

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-health-monitor-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('个人分支保留长期历史、独立档案快照和待写回队列，仍清理推送去重记录', t => {
  const dir = temp(t);
  let now = Date.parse('2026-01-01T12:00:00+08:00');
  const store = new HealthPlannerStore(dir, { now: () => now });
  const user = store.upsertProfile('90001', { userName: '测试成员' }, profile);
  const { log } = store.addMealLog('90001', '2026-01-01', { summary: '长期记录', calories: 500 });
  store.claimPushSlot('90001', '2026-01-01', 'lunch');
  store.recordAppleHealth('90001', '2026-01-01', { weightKg: 71, bodyFatPct: 20, steps: 0 });
  assert.equal(user.profileHistory[0].profile.weightKg, 72, '后续同步不能修改过去的档案');
  assert.equal(user.profileHistory[1].source, 'apple_health');
  now = Date.parse('2026-11-14T12:00:00+08:00');
  store.claimPushSlot('90001', '2026-11-14', 'lunch');
  const loaded = new HealthPlannerStore(dir, { now: () => now }).getUser('90001');
  assert.equal(loaded.mealLogs['2026-01-01'][0].summary, '长期记录');
  assert.equal(loaded.appleHealth.days['2026-01-01'].bodyFatPct, 20);
  assert.equal(loaded.appleHealth.days['2026-01-01'].steps, 0);
  assert.deepEqual(loaded.pendingAppleSync.map(item => item.id), [log.id]);
  assert.deepEqual(Object.keys(loaded.pushedSlots), ['2026-11-14|lunch']);
  assert.equal(loaded.profileHistory.length, 2);
  assert.equal(readFileSync(store.path).includes(Buffer.from('长期记录')), false);
  store.deleteUser('90001');
  assert.equal(new HealthPlannerStore(dir).getUser('90001'), null);
});

test('旧加密档案升级只建立明确标记的现状快照，不伪造早期历史', t => {
  const dir = temp(t);
  const store = new HealthPlannerStore(dir);
  const user = store.upsertProfile('90002', {}, profile);
  delete user.profileHistory;
  user.updatedAt = Date.parse('2025-01-01T00:00:00Z');
  store.save();
  const now = Date.parse('2026-11-14T00:00:00Z');
  const migrated = new HealthPlannerStore(dir, { now: () => now });
  assert.deepEqual(migrated.getUser('90002').profileHistory, [{ recordedAt: now, source: 'legacy', profile }]);
  assert.equal(new HealthPlannerStore(dir).getUser('90002').profileHistory.length, 1);
});

test('健康监看页面、管理员鉴权、筛选、导出与注销闭环', async t => {
  const dataDir = temp(t);
  const now = Date.parse('2026-11-14T12:00:00+08:00');
  const app = await createApplication({ dataDir, initialPassword: 'test1234',
    healthPlannerOptions: { now: () => now }, healthPlannerAutoStart: false,
    checkinAutoStart: false, subscriptionAutoStart: false, scheduledChatAutoStart: false,
    bilibiliAutoStart: false, douyinAutoStart: false });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    app.bot.close();
    await new Promise(resolve => { app.server.close(resolve); app.server.closeAllConnections(); });
  });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const user = app.healthPlannerStore.upsertProfile('90001', { userName: '=危险姓名' }, profile);
  app.healthPlannerStore.addMealLog('90001', '2026-11-13', { summary: '=HYPERLINK("bad")', calories: 500, proteinG: 30 });
  app.healthPlannerStore.addMealLog('90001', '2026-11-14', { summary: '今日午餐', calories: 650, proteinG: 40 });
  const other = app.healthPlannerStore.upsertProfile('90002', { userName: '另一位成员' }, profile);
  assert.equal((await fetch(`${base}/api/health-monitor`)).status, 401);
  assert.equal((await fetch(`${base}/api/health-monitor/export?format=json`)).status, 401);
  assert.equal((await fetch(`${base}/api/health-monitor`, { headers: { Authorization: `Bearer ${user.syncToken}` } })).status, 401);
  const shell = await fetch(`${base}/health-monitor/`);
  assert.equal(shell.status, 200);
  assert.equal(shell.headers.get('cache-control'), 'no-store');
  assert.match(shell.headers.get('content-security-policy'), /script-src 'self'/);
  const html = await shell.text();
  assert.match(html, /\/health-monitor\/monitor.js/);
  assert.equal(html.includes('90001'), false);
  for (const asset of ['monitor.css', 'monitor.js']) assert.equal((await fetch(`${base}/health-monitor/${asset}`)).status, 200);
  assert.equal((await fetch(`${base}/health-monitor/missing`)).status, 404);
  const login = await fetch(`${base}/api/login`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-admin-request': '1' },
    body: JSON.stringify({ username: 'admin', password: 'test1234' }) });
  assert.equal(login.status, 200);
  const headers = { Cookie: login.headers.get('set-cookie').split(';')[0] };
  const query = 'userId=90001&from=2026-11-13&to=2026-11-13';
  const response = await fetch(`${base}/api/health-monitor?${query}`, { headers });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const raw = await response.text();
  assert.equal(raw.includes(user.syncToken), false);
  assert.equal(raw.includes(other.syncToken), false);
  const report = JSON.parse(raw);
  assert.equal(report.selectedUser.userId, '90001');
  assert.ok(report.selectedUser.targets?.targetCalories > 0);
  assert.ok(report.summary);
  assert.equal(report.meals.length, 1);
  assert.equal(report.daily[0].calories, 500);
  assert.ok(report.daily[0].calorieTargetPct > 0);
  assert.equal(typeof report.daily[0].burnKcal, 'number');
  for (const invalid of ['from=2026-02-30', 'from=2026-11-15&to=2026-11-01', 'format=xml']) {
    const route = invalid.startsWith('format') ? '/api/health-monitor/export' : '/api/health-monitor';
    assert.equal((await fetch(`${base}${route}?${invalid}`, { headers })).status, 400);
  }
  assert.equal((await fetch(`${base}/api/health-monitor?userId=missing`, { headers })).status, 404);
  const csv = await fetch(`${base}/api/health-monitor/export?${query}&format=csv&kind=meals`, { headers });
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get('content-disposition'), /attachment/);
  const csvText = await csv.text();
  assert.match(csvText, /'=HYPERLINK/);
  assert.equal(csvText.includes('今日午餐'), false);
  const json = await fetch(`${base}/api/health-monitor/export?${query}&format=json`, { headers });
  const exported = await json.text();
  assert.equal(exported.includes('另一位成员'), false);
  assert.equal(exported.includes('syncToken'), false);
  assert.equal(JSON.parse(exported).meals.length, 1);
  const sync = await fetch(`${base}/bridge/health/sync`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user.syncToken}` },
    body: JSON.stringify({ date: '2026-11-14', bodyFatPct: 19.5 }) });
  assert.equal(sync.status, 200);
  assert.equal(app.healthPlannerStore.getUser('90001').appleHealth.days['2026-11-14'].bodyFatPct, 19.5);
  const writeHeaders = { ...headers, 'Content-Type': 'application/json', 'x-admin-request': '1' };
  assert.equal((await fetch(`${base}/api/health-monitor`, { method: 'POST', headers: writeHeaders, body: '{}' })).status, 405);
  await fetch(`${base}/api/logout`, { method: 'POST', headers: writeHeaders, body: '{}' });
  assert.equal((await fetch(`${base}/api/health-monitor/export?format=json`, { headers })).status, 401);

  // CSP compliance check for static monitor shell and client script (style-src 'self', script-src 'self')
  const jsSource = readFileSync(join(process.cwd(), 'src/health-planner/monitor/monitor.js'), 'utf8');
  assert.equal(html.includes('style='), false);
  assert.equal(/\.style\s*[.=]/.test(jsSource), false);
  assert.equal(/setAttribute\(['"]style['"]/.test(jsSource), false);
});

test('健康监看后台编辑接口（档案、餐食、每日指标、历史 Apple 同步补写与 Bridge 确认）', async t => {
  const dataDir = temp(t);
  const now = Date.parse('2026-11-15T12:00:00+08:00');
  const app = await createApplication({ dataDir, initialPassword: 'test1234',
    healthPlannerOptions: { now: () => now }, healthPlannerAutoStart: false,
    checkinAutoStart: false, subscriptionAutoStart: false, scheduledChatAutoStart: false,
    bilibiliAutoStart: false, douyinAutoStart: false });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    app.bot.close();
    await new Promise(resolve => { app.server.close(resolve); app.server.closeAllConnections(); });
  });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const user = app.healthPlannerStore.upsertProfile('91001', { userName: '原名' }, profile);
  // Seed legacy pending item without loggedAtIso to verify pullPendingAppleNutrition normalization
  app.healthPlannerStore.state.users['91001'].pendingAppleSync = [{
    id: 'legacy-1', day: '2026-09-20', mealType: 'dinner', summary: '旧餐食', calories: 480, proteinG: 25, carbsG: 50, fatG: 14, queuedAt: now, manualSync: true
  }];
  app.healthPlannerStore.save();

  // Unauthenticated & CSRF checks
  assert.equal((await fetch(`${base}/api/health-monitor/profile`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json', 'x-admin-request': '1' }, body: '{}'
  })).status, 401);

  const login = await fetch(`${base}/api/login`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-admin-request': '1' },
    body: JSON.stringify({ username: 'admin', password: 'test1234' }) });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const headers = { Cookie: cookie, 'Content-Type': 'application/json', 'x-admin-request': '1' };

  assert.equal((await fetch(`${base}/api/health-monitor/profile`, {
    method: 'PUT', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: '{}'
  })).status, 403);
  assert.equal((await fetch(`${base}/api/health-monitor/daily`, { method: 'GET', headers: { Cookie: cookie } })).status, 405);

  // 1. Edit profile
  const profRes = await fetch(`${base}/api/health-monitor/profile`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ userId: '91001', userName: '新名称', weightKg: 70.5, bodyFatPct: 18.2, goal: 'cut', dislikes: ['香菜', '芹菜'] })
  });
  assert.equal(profRes.status, 200);
  const profJson = await profRes.json();
  assert.equal(profJson.userName, '新名称');
  assert.equal(profJson.profile.weightKg, 70.5);
  assert.equal(profJson.profile.goal, 'cut');

  // 2. Add historical (>40 days ago) meal with explicit time + queueApple
  const addMeal = await fetch(`${base}/api/health-monitor/meals`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ userId: '91001', day: '2026-10-01', time: '08:20', mealType: 'breakfast', summary: '燕麦鸡蛋牛奶', calories: 420, proteinG: 24, carbsG: 48, fatG: 13, queueApple: true })
  });
  assert.equal(addMeal.status, 201);
  const added = await addMeal.json();
  assert.equal(added.meal.calories, 420);
  assert.match(added.appleSyncItem.loggedAtIso, /^2026-10-01T08:20:00\+08:00$/);

  // 3. Move & edit that meal to 2026-10-02
  const editMeal = await fetch(`${base}/api/health-monitor/meals`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ userId: '91001', day: '2026-10-01', targetDay: '2026-10-02', mealId: added.meal.id, time: '12:15', mealType: 'lunch', summary: '鸡腿杂粮饭', calories: 610, proteinG: 39, carbsG: 62, fatG: 18, queueApple: true })
  });
  assert.equal(editMeal.status, 200);
  const edited = await editMeal.json();
  assert.equal(edited.day, '2026-10-02');
  assert.equal(edited.appleSyncItem.day, '2026-10-02');
  assert.match(edited.appleSyncItem.loggedAtIso, /^2026-10-02T12:15:00\+08:00$/);

  // 4. Edit daily vitals + Apple metrics & queue vital backfill
  const dailyRes = await fetch(`${base}/api/health-monitor/daily`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ userId: '91001', day: '2026-10-02', metrics: { weightKg: 71.2, bodyFatPct: 19.1, steps: 10500, activeEnergyKcal: 430 }, queueApple: true, syncCurrentProfile: false })
  });
  assert.equal(dailyRes.status, 200);
  const dailyJson = await dailyRes.json();
  assert.equal(dailyJson.metrics.steps, 10500);
  assert.equal(dailyJson.appleSyncItem.id, 'vital-2026-10-02');
  assert.equal(app.healthPlannerStore.getUser('91001').profile.weightKg, 70.5); // syncCurrentProfile=false kept profile weight

  // 5. Batch enqueue + remove + Apple Bridge pull/ack round-trip
  const pendingRes = await fetch(`${base}/bridge/health/pending`, { headers: { Authorization: `Bearer ${user.syncToken}` } });
  assert.equal(pendingRes.status, 200);
  const pendingJson = await pendingRes.json();
  assert.equal(pendingJson.count, 3); // legacy-1 + edited meal + vital-2026-10-02
  for (const item of pendingJson.items) {
    assert.match(item.loggedAtIso, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+08:00$/);
  }
  const removeLegacy = await fetch(`${base}/api/health-monitor/apple-sync`, {
    method: 'POST', headers, body: JSON.stringify({ action: 'remove', userId: '91001', ids: ['legacy-1'] })
  });
  assert.equal((await removeLegacy.json()).remaining, 2);

  const ackRes = await fetch(`${base}/bridge/health/ack`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user.syncToken}` },
    body: JSON.stringify({ ids: [added.meal.id, 'vital-2026-10-02'] })
  });
  assert.equal(ackRes.status, 200);
  assert.equal((await ackRes.json()).remaining, 0);

  // Report shows appleSyncedAt stamped and onlyUnsynced skips acked meal
  const repRes = await fetch(`${base}/api/health-monitor?userId=91001`, { headers: { Cookie: cookie } });
  const rep = await repRes.json();
  assert.equal(rep.selectedUser.pendingAppleSync.length, 0);
  assert.equal(rep.meals[0].appleSyncedAt, now);
  assert.equal(rep.meals[0].appleQueued, false);
  assert.equal(rep.daily.find(d => d.day === '2026-10-02').appleVitalSyncedAt, now);
  assert.deepEqual(rep.selectedUser.unsyncedCounts, { meals: 0, vitals: 1, total: 1 });

  // Zero-config unsynced packet generation + mark-synced endpoints
  const packetRes = await fetch(`${base}/api/health-monitor/apple-sync`, {
    method: 'POST', headers, body: JSON.stringify({ action: 'packet', userId: '91001' })
  });
  assert.equal(packetRes.status, 200);
  const packetJson = await packetRes.json();
  assert.equal(packetJson.packet.counts.total, 1);
  assert.equal(packetJson.packet.items[0].id, 'vital-2026-11-15');

  const markRes = await fetch(`${base}/api/health-monitor/apple-sync`, {
    method: 'POST', headers, body: JSON.stringify({ action: 'mark-synced', userId: '91001', ids: ['vital-2026-11-15'] })
  });
  assert.equal(markRes.status, 200);
  const markJson = await markRes.json();
  assert.equal(markJson.vitalsMarked, 1);

  const emptyPacketRes = await fetch(`${base}/api/health-monitor/apple-sync`, {
    method: 'POST', headers, body: JSON.stringify({ action: 'packet', userId: '91001' })
  });
  assert.equal((await emptyPacketRes.json()).packet.counts.total, 0);

  const forcePacketRes = await fetch(`${base}/api/health-monitor/apple-sync`, {
    method: 'POST', headers, body: JSON.stringify({ action: 'packet', userId: '91001', onlyUnsynced: false })
  });
  assert.equal((await forcePacketRes.json()).packet.counts.total, 3);

  const reEnqSkip = await fetch(`${base}/api/health-monitor/apple-sync`, {
    method: 'POST', headers, body: JSON.stringify({ action: 'enqueue', userId: '91001', includeMeals: true, includeVitals: false, onlyUnsynced: true })
  });
  assert.equal((await reEnqSkip.json()).queuedCount, 0);

  // Force re-enqueue across full history (1 meal + 2 vital days: 2026-10-02 & 2026-11-15 profile snapshot) + date filter + clear
  const reEnqRange = await fetch(`${base}/api/health-monitor/apple-sync`, {
    method: 'POST', headers, body: JSON.stringify({ action: 'enqueue', userId: '91001', from: '2026-10-01', to: '2026-10-31', includeMeals: true, includeVitals: true, onlyUnsynced: false })
  });
  assert.equal((await reEnqRange.json()).queuedCount, 2);
  const reEnqForce = await fetch(`${base}/api/health-monitor/apple-sync`, {
    method: 'POST', headers, body: JSON.stringify({ action: 'enqueue', userId: '91001', includeMeals: true, includeVitals: true, onlyUnsynced: false })
  });
  assert.equal((await reEnqForce.json()).queuedCount, 3);
  const cleared = await fetch(`${base}/api/health-monitor/apple-sync`, {
    method: 'POST', headers, body: JSON.stringify({ action: 'clear', userId: '91001' })
  });
  assert.equal((await cleared.json()).remaining, 0);

  // 6. Delete meal & verify custom mealType tags across store and API
  const customAddRes = await fetch(`${base}/api/health-monitor/meals`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ userId: '91001', day: '2026-10-03', time: '22:10', mealType: '夜宵', summary: '烤冷面', calories: 380, proteinG: 14, carbsG: 52, fatG: 12 })
  });
  assert.equal(customAddRes.status, 201);
  const customAdded = await customAddRes.json();
  assert.equal(customAdded.meal.mealType, '夜宵');

  const customEditRes = await fetch(`${base}/api/health-monitor/meals`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ userId: '91001', day: '2026-10-03', mealId: customAdded.meal.id, mealType: '(练后餐)' })
  });
  assert.equal(customEditRes.status, 200);
  assert.equal((await customEditRes.json()).meal.mealType, '练后餐');

  const delCustom = await fetch(`${base}/api/health-monitor/meals`, {
    method: 'DELETE',
    headers,
    body: JSON.stringify({ userId: '91001', day: '2026-10-03', mealId: customAdded.meal.id })
  });
  assert.equal(delCustom.status, 200);

  const delRes = await fetch(`${base}/api/health-monitor/meals`, {
    method: 'DELETE',
    headers,
    body: JSON.stringify({ userId: '91001', day: '2026-10-02', mealId: added.meal.id })
  });
  assert.equal(delRes.status, 200);
  const afterDel = await (await fetch(`${base}/api/health-monitor?userId=91001`, { headers: { Cookie: cookie } })).json();
  assert.equal(afterDel.meals.length, 0);

  // 7. Custom Apple sync status toggle API (set-sync-status + meals/daily appleSynced)
  const badSyncStatus = await fetch(`${base}/api/health-monitor/apple-sync`, {
    method: 'POST', headers, body: JSON.stringify({ action: 'set-sync-status', userId: '91001', synced: 'yes' })
  });
  assert.equal(badSyncStatus.status, 400);

  const syncedMealRes = await fetch(`${base}/api/health-monitor/meals`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      userId: '91001', day: '2026-10-05', time: '12:00', mealType: 'lunch',
      summary: '已手填到Apple的午饭', calories: 520, proteinG: 35, carbsG: 50, fatG: 15,
      appleSynced: true, queueApple: true
    })
  });
  assert.equal(syncedMealRes.status, 201);
  const syncedMeal = (await syncedMealRes.json()).meal;
  assert.ok(syncedMeal.appleSyncedAt > 0);
  assert.equal(app.healthPlannerStore.pullPendingAppleSync('91001').some(i => i.id === syncedMeal.id), false);

  // Toggle meal OFF (unsynced + enqueue) then back ON (synced + dequeue)
  const unmarkMeal = await fetch(`${base}/api/health-monitor/apple-sync`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ action: 'set-sync-status', userId: '91001', ids: [syncedMeal.id], synced: false, queueWhenUnsynced: true })
  });
  assert.equal(unmarkMeal.status, 200);
  const unmarkMealJson = await unmarkMeal.json();
  assert.equal(unmarkMealJson.synced, false);
  assert.equal(unmarkMealJson.mealsUnmarked, 1);
  assert.equal(unmarkMealJson.queuedCount, 1);
  assert.equal(app.healthPlannerStore.pullPendingAppleSync('91001').some(i => i.id === syncedMeal.id), true);

  const repUnsynced = await (await fetch(`${base}/api/health-monitor?userId=91001&from=2026-10-05&to=2026-10-05`, { headers: { Cookie: cookie } })).json();
  assert.equal(repUnsynced.meals[0].appleSyncedAt, null);
  assert.equal(repUnsynced.meals[0].appleQueued, true);
  assert.equal(repUnsynced.daily[0].appleWritebackTotal, 1);
  assert.equal(repUnsynced.daily[0].appleWritebackSynced, false);

  const markDayRes = await fetch(`${base}/api/health-monitor/apple-sync`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ action: 'set-sync-status', userId: '91001', days: ['2026-10-05'], synced: true, removeFromQueue: true })
  });
  assert.equal(markDayRes.status, 200);
  assert.equal((await markDayRes.json()).mealsMarked, 1);
  const repSynced = await (await fetch(`${base}/api/health-monitor?userId=91001&from=2026-10-05&to=2026-10-05`, { headers: { Cookie: cookie } })).json();
  assert.ok(repSynced.meals[0].appleSyncedAt > 0);
  assert.equal(repSynced.meals[0].appleQueued, false);
  assert.equal(repSynced.daily[0].appleWritebackSynced, true);

  // PUT /api/health-monitor/meals and /daily accept custom appleSynced boolean
  const putMealUnsync = await fetch(`${base}/api/health-monitor/meals`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ userId: '91001', day: '2026-10-05', mealId: syncedMeal.id, appleSynced: false, queueApple: false })
  });
  assert.equal(putMealUnsync.status, 200);
  assert.equal((await putMealUnsync.json()).meal.appleSyncedAt, undefined);

  const putDailySync = await fetch(`${base}/api/health-monitor/daily`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ userId: '91001', day: '2026-10-05', metrics: { weightKg: 70.1 }, appleSynced: true })
  });
  assert.equal(putDailySync.status, 200);
  assert.ok((await putDailySync.json()).metrics.appleVitalSyncedAt > 0);

  const unmarkVital = await fetch(`${base}/api/health-monitor/apple-sync`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ action: 'set-sync-status', userId: '91001', ids: ['vital-2026-10-05'], synced: false, queueWhenUnsynced: true })
  });
  assert.equal(unmarkVital.status, 200);
  assert.equal((await unmarkVital.json()).vitalsUnmarked, 1);
  assert.equal(app.healthPlannerStore.pullPendingAppleSync('91001').some(i => i.id === 'vital-2026-10-05'), true);
});
