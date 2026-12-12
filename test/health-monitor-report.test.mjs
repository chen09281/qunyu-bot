import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { HealthPlannerStore } from '../src/health-planner/store.mjs';
import { buildHealthMonitorReport, exportHealthMonitorReport } from '../src/health-planner/monitor-report.mjs';

const time = date => Date.parse(date);
function fixture() {
  return { now: () => time('2026-11-14T02:00:00Z'), state: { users: {
    a: {
      userId: 'a', userName: '甲', groupId: '1', profile: { weightKg: 65, sex: 'female', secret: 'hidden' },
      syncToken: 'sensitive', pendingAppleSync: [{ secret: 'hidden' }], updatedAt: 123,
      appleHealth: { lastSyncAt: 111, days: {
        '2026-11-10': { steps: 0, weightKg: 62, bodyFatPct: 18, updatedAt: time('2026-11-10T10:00:00Z'), unknown: 'hidden' },
        '2026-11-09': { steps: 333, bodyFatPct: 17 }
      } },
      mealLogs: { '2026-11-10': [{ id: 'm1', mealType: 'lunch', summary: '=2+2', items: [{ name: '@bad', calories: 0, secret: 'hidden' }], calories: 0, proteinG: 0, carbsG: 0, fatG: 0, loggedAt: 100, secret: 'hidden' }] },
      profileHistory: [
        { recordedAt: time('2026-11-08T12:00:00Z'), source: 'legacy', profile: { weightKg: 58, secret: 'hidden' } },
        { recordedAt: time('2026-11-10T09:00:00Z'), source: 'profile', profile: { weightKg: 61, bodyFatPct: 20 } },
        { recordedAt: time('2026-11-10T11:00:00Z'), source: 'profile', profile: { weightKg: 63, bodyFatPct: 19 } },
        { recordedAt: time('2026-11-09T12:00:00Z'), source: 'apple_health', profile: { weightKg: 59 } }
      ]
    },
    b: { userId: 'b', userName: '乙', groupId: '2', profile: null, mealLogs: {}, appleHealth: { days: {}, lastSyncAt: 0 }, syncToken: 'other-secret' }
  } } };
}

test('selects user, filters history, preserves zero, and never exposes private or unknown fields', () => {
  const report = buildHealthMonitorReport(fixture());
  assert.equal(report.selectedUser.userId, 'a');
  assert.equal(report.users.length, 2);
  assert.equal(report.users[0].mealCount, 1);
  assert.equal(report.users[0].lastRecordDay, '2026-11-10');
  assert.deepEqual(report.daily.map(row => row.day), ['2026-11-10', '2026-11-09', '2026-11-08']);
  assert.equal(report.daily[0].calories, 0);
  assert.equal(report.daily[0].steps, 0);
  assert.equal(report.daily[0].weightKg, 63);
  assert.equal(report.daily[0].bodyFatPct, 19);
  assert.equal(report.daily[1].weightKg, null);
  assert.equal(report.daily[1].bodyFatPct, 17);
  assert.equal(report.daily[1].calories, null);
  assert.equal(report.daily[2].weightKg, null);
  assert.equal(report.meals[0].items[0].name, '@bad');
  assert.equal(JSON.stringify(report).includes('hidden'), false);
  assert.equal(JSON.stringify(report).includes('sensitive'), false);
  const ranged = buildHealthMonitorReport(fixture(), new URLSearchParams('userId=b&from=2026-11-10&to=2026-11-12'));
  assert.equal(ranged.selectedUser.userId, 'b');
  assert.deepEqual(ranged.daily, []);
  assert.deepEqual(ranged.meals, []);
  assert.deepEqual(ranged.profiles, []);
  const recordedRange = buildHealthMonitorReport(fixture(), new URLSearchParams('userId=a&from=2026-11-09&to=2026-11-09'));
  assert.deepEqual(recordedRange.daily.map(row => row.day), ['2026-11-09']);
  assert.equal(recordedRange.meals.length, 0);
  assert.equal(recordedRange.profiles.length, 1);
  assert.equal(recordedRange.daily[0].steps, 333);
});

test('accepts only scalar profile and meal fields, and rounds meal totals', () => {
  const store = fixture();
  const user = store.state.users.a;
  user.profile.goal = { secret: 'hidden' };
  user.profile.mealRatios = { breakfast: 0.2, lunch: { secret: 'hidden' }, dinner: 0.8, extra: 'hidden' };
  user.mealLogs['2026-11-10'] = [
    { summary: { secret: 'hidden' }, calories: 0.1, proteinG: 0.1, carbsG: 0, fatG: 0 },
    { summary: 'second', calories: 0.2, proteinG: 0.2, carbsG: 0, fatG: 0 }
  ];
  const report = buildHealthMonitorReport(store);
  assert.equal(report.daily[0].proteinG, 0.3);
  assert.equal(report.daily[0].calories, 0.3);
  assert.equal(report.meals[0].summary, undefined);
  assert.equal(report.selectedUser.profile.goal, undefined);
  assert.deepEqual(report.selectedUser.profile.mealRatios, { breakfast: 0.2, dinner: 0.8 });
  assert.equal(JSON.stringify(report).includes('hidden'), false);
  user.appleHealth.days['2026-11-10'].updatedAt = time('2026-11-10T12:00:00Z');
  const laterApple = buildHealthMonitorReport(store);
  assert.equal(laterApple.daily[0].weightKg, 62);
  assert.equal(laterApple.daily[0].bodyFatPct, 18);
});

test('rejects missing users and invalid date ranges', () => {
  for (const query of ['from=2026-02-30', 'to=not-a-date', 'from=2026-11-11&to=2026-11-10']) {
    assert.throws(() => buildHealthMonitorReport(fixture(), new URLSearchParams(query)), error => error.status === 400);
  }
  assert.throws(() => buildHealthMonitorReport(fixture(), new URLSearchParams('userId=missing')), error => error.status === 404);
  const empty = buildHealthMonitorReport({ state: { users: {} } });
  assert.equal(empty.selectedUser, null);
  assert.deepEqual(empty.daily, []);
});

test('exports selected-user JSON and safe BOM CSV with CRLF quoting', () => {
  const store = fixture();
  store.state.users.a.profileHistory[2].profile.dislikes = ['花生', '牛奶'];
  store.state.users.a.profileHistory[2].profile.mealRatios = { breakfast: 0.3, lunch: 0.4, dinner: 0.3, private: 'hidden' };
  const report = buildHealthMonitorReport(store);
  const json = exportHealthMonitorReport(report, { format: 'json' });
  const parsed = JSON.parse(json.body);
  assert.equal(parsed.users, undefined);
  assert.equal(parsed.selectedUser.userId, 'a');
  assert.equal(json.body.includes('other-secret'), false);
  report.meals[0].summary = ' \t=SUM(1,2)\n"quoted"';
  const csv = exportHealthMonitorReport(report, { kind: 'meals' });
  assert.ok(csv.body.startsWith('\uFEFF"用户 QQ","用户姓名","日期"'));
  assert.ok(csv.body.includes('"a","甲"'));
  assert.ok(csv.body.includes('"1970-01-01 08:00:00"') || csv.body.includes('"1970-01-01 08:01:40"'));
  assert.ok(csv.body.includes('"\' \t=SUM(1,2)\n""quoted"""'));
  assert.ok(csv.body.endsWith('\r\n'));
  assert.ok(csv.body.includes('\r\n'));
  const profiles = exportHealthMonitorReport(report, { kind: 'profiles' });
  assert.ok(profiles.body.includes('"忌口","餐次比例"'));
  assert.ok(profiles.body.includes('"2026-11-10 19:00:00"'));
  assert.ok(profiles.body.includes('"花生、牛奶"'));
  assert.ok(profiles.body.includes('"早:0.3 / 午:0.4 / 晚:0.3"'));
  assert.throws(() => exportHealthMonitorReport(report, { format: 'xml' }), error => error.status === 400);
});

test('computes daily nutrition targets, energy balance, and interval summary safely', () => {
  const store = {
    now: () => time('2026-11-14T12:00:00Z'),
    state: {
      users: {
        u1: {
          userId: 'u1',
          userName: '测试减脂成员',
          groupId: '100',
          profile: {
            sex: 'male', age: 30, heightCm: 175, weightKg: 70, bodyFatPct: 20,
            goal: 'cut', activityLevel: 'moderate', dietStyle: 'balanced',
            dislikes: [], mealRatios: { breakfast: 0.3, lunch: 0.4, dinner: 0.3 },
            secret: 'hidden'
          },
          appleHealth: {
            lastSyncAt: time('2026-11-13T10:00:00Z'),
            days: {
              '2026-11-12': { steps: 9500, activeEnergyKcal: 420, restingEnergyKcal: 1580, weightKg: 71.0, bodyFatPct: 20.5 },
              '2026-11-13': { steps: 0, weightKg: 70.2, bodyFatPct: 20.1 }
            }
          },
          mealLogs: {
            '2026-11-12': [
              { id: 'm1', mealType: 'lunch', summary: '鸡胸糙米', calories: 800, proteinG: 60, carbsG: 80, fatG: 20, loggedAt: time('2026-11-12T04:00:00Z') },
              { id: 'm2', mealType: 'dinner', summary: '牛肉时蔬', calories: 850, proteinG: 65, carbsG: 75, fatG: 25, loggedAt: time('2026-11-12T10:00:00Z') }
            ],
            '2026-11-13': [
              { id: 'm3', mealType: 'breakfast', summary: '黑咖啡', calories: 0, proteinG: 0, carbsG: 0, fatG: 0, loggedAt: time('2026-11-13T01:00:00Z') }
            ]
          },
          profileHistory: [
            { recordedAt: time('2026-11-11T08:00:00Z'), source: 'profile', profile: { sex: 'male', age: 30, heightCm: 175, weightKg: 72.0, goal: 'cut', activityLevel: 'moderate', secret: 'hidden' } }
          ]
        }
      }
    }
  };

  const report = buildHealthMonitorReport(store, new URLSearchParams('userId=u1&from=2026-11-12&to=2026-11-13'));
  assert.ok(report.selectedUser.targets);
  assert.ok(report.selectedUser.targets.targetCalories > 0);
  assert.equal(report.daily.length, 2);

  // 2026-11-13 (latest first): 0 kcal logged, 0 steps synced
  const d13 = report.daily[0];
  assert.equal(d13.day, '2026-11-13');
  assert.equal(d13.appleSynced, true);
  assert.equal(d13.calories, 0);
  assert.equal(d13.calorieTargetPct, 0);
  assert.equal(d13.burnSource, 'profile_activity');
  assert.equal(d13.burnKcal, d13.targets.tdee);
  assert.equal(d13.energyBalanceKcal, -d13.burnKcal);

  // 2026-11-12: active + resting measured burn = 420 + 1580 = 2000; intake = 1650 => balance -350
  const d12 = report.daily[1];
  assert.equal(d12.day, '2026-11-12');
  assert.equal(d12.burnSource, 'apple_measured');
  assert.equal(d12.burnKcal, 2000);
  assert.equal(d12.calories, 1650);
  assert.equal(d12.energyBalanceKcal, -350);
  assert.ok(d12.targets.tdeeSource === 'apple_active_energy');

  // Summary checks (preserving 0 values in averages)
  assert.equal(report.summary.mealDays, 2);
  assert.equal(report.summary.appleSyncDays, 2);
  assert.equal(report.summary.avgCalories, 825); // (1650 + 0) / 2
  assert.equal(report.summary.avgSteps, 4750);   // (9500 + 0) / 2
  assert.equal(report.summary.weightStartKg, 71);
  assert.equal(report.summary.weightEndKg, 70.2);
  assert.equal(report.summary.weightDeltaKg, -0.8);
  assert.equal(report.summary.bodyFatDeltaPct, -0.4);
  assert.equal(JSON.stringify(report).includes('hidden'), false);
});

test('handles empty or incomplete profiles without producing NaN targets', () => {
  const report = buildHealthMonitorReport(fixture());
  assert.equal(report.selectedUser.targets, null);
  assert.equal(report.daily[0].targets, null);
  assert.equal(report.daily[0].appleSynced, true);
  assert.equal(report.daily[2].appleSynced, false);
  assert.equal(report.summary.avgCalories, 0);
  assert.equal(report.summary.avgSteps, 167);
  assert.equal(JSON.stringify(report).includes('NaN'), false);
});

test('supports meal/daily CRUD, historical >14d Apple queue retention, ack stamping, and sanitized queue output', t => {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-hm-crud-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let now = Date.parse('2026-11-15T10:00:00+08:00');
  const store = new HealthPlannerStore(dir, { now: () => now });
  const baseProfile = { sex: 'male', age: 29, heightCm: 176, weightKg: 74, bodyFatPct: 20, goal: 'cut', activityLevel: 'moderate', dietStyle: 'high_protein' };
  store.upsertProfile('10001', { userName: '历史测试' }, baseProfile);

  // Add >30-day historical meal & metrics
  const m1 = store.addMealLog('10001', '2026-10-01', {
    mealType: 'breakfast',
    summary: '全麦三明治',
    calories: 410,
    proteinG: 26,
    carbsG: 42,
    fatG: 12,
    loggedAt: Date.parse('2026-10-01T08:15:00+08:00')
  }, false);
  assert.equal(m1.log.calories, 410);
  store.upsertDailyMetrics('10001', '2026-10-01', { weightKg: 75.2, bodyFatPct: 21.1, steps: 9200 }, { queueApple: false, syncCurrentProfile: false });

  // Historical enqueue retains manualSync items past 14-day cutoff
  const enq = store.enqueueAppleSync('10001', { from: '2026-10-01', to: '2026-10-01', includeMeals: true, includeVitals: true, onlyUnsynced: true });
  assert.equal(enq.queuedCount, 2);
  assert.equal(enq.totalPending, 2);
  const reloaded = new HealthPlannerStore(dir, { now: () => now });
  assert.equal(reloaded.pullPendingAppleSync('10001').length, 2);

  // Report exposes sanitized pendingAppleSync + appleQueued without leaking secrets
  reloaded.state.users['10001'].pendingAppleSync[0].secret = 'hidden';
  const r1 = buildHealthMonitorReport(reloaded);
  assert.equal(r1.selectedUser.pendingAppleSync.length, 2);
  assert.equal(JSON.stringify(r1).includes('hidden'), false);
  assert.equal(r1.meals[0].appleQueued, true);
  assert.equal(r1.meals[0].appleSyncedAt, null);

  // Update meal across days & verify queue item moves and keeps manualSync retention
  const updated = reloaded.updateMealLog('10001', {
    day: '2026-10-01',
    mealId: m1.log.id,
    targetDay: '2026-10-02',
    patch: { summary: '牛排沙拉', calories: 520, proteinG: 45, loggedAt: Date.parse('2026-10-02T12:30:00+08:00') },
    queueApple: true
  });
  assert.equal(updated.day, '2026-10-02');
  assert.equal(updated.appleSyncItem.day, '2026-10-02');
  assert.equal(reloaded.pullPendingAppleSync('10001').length, 2);

  // Acking stamps appleSyncedAt on the historical meal log and removes queue items
  now += 60000;
  const acked = reloaded.ackAppleSync('10001', [m1.log.id, 'vital-2026-10-01']);
  assert.equal(acked, 2);
  assert.equal(reloaded.pullPendingAppleSync('10001').length, 0);
  const r2 = buildHealthMonitorReport(reloaded);
  assert.equal(r2.meals[0].appleQueued, false);
  assert.equal(r2.meals[0].appleSyncedAt, now);

  // Re-enqueue with onlyUnsynced=true skips already-acked meal
  const enq2 = reloaded.enqueueAppleSync('10001', { includeMeals: true, includeVitals: false, onlyUnsynced: true });
  assert.equal(enq2.queuedCount, 0);

  // A macro-only meal remains queued until all nutrition values are cleared.
  reloaded.updateMealLog('10001', { day: '2026-10-02', mealId: m1.log.id, patch: { calories: 300 }, queueApple: true });
  assert.equal(reloaded.pullPendingAppleSync('10001').length, 1);
  reloaded.updateMealLog('10001', { day: '2026-10-02', mealId: m1.log.id, patch: { calories: 0 }, queueApple: false });
  const [pendingMacros] = reloaded.pullPendingAppleSync('10001');
  assert.equal(pendingMacros.calories, 0);
  assert.equal(pendingMacros.proteinG, 45);
  reloaded.updateMealLog('10001', {
    day: '2026-10-02', mealId: m1.log.id, patch: { proteinG: 0, carbsG: 0, fatG: 0 }
  });
  assert.equal(reloaded.pullPendingAppleSync('10001').length, 0);

  reloaded.deleteMealLog('10001', { day: '2026-10-02', mealId: m1.log.id });
  assert.equal(buildHealthMonitorReport(reloaded).meals.length, 0);

  // Clearing a daily metric removes field cleanly
  reloaded.upsertDailyMetrics('10001', '2026-10-01', { steps: null, weightKg: 74.8 }, { syncCurrentProfile: false });
  const d1 = buildHealthMonitorReport(reloaded).daily.find(d => d.day === '2026-10-01');
  assert.equal(d1.steps, null);
  assert.equal(d1.weightKg, 74.8);
  assert.equal(d1.appleVitalSyncedAt, null);

  // Unsynced packet export + manual markAppleSynced + vital onlyUnsynced deduplication
  const m2 = reloaded.addMealLog('10001', '2026-10-03', {
    mealType: 'dinner',
    summary: '清蒸鲈鱼',
    calories: 380,
    proteinG: 36,
    carbsG: 12,
    fatG: 16,
    loggedAt: Date.parse('2026-10-03T18:40:00+08:00')
  }, false);
  const packet = reloaded.buildUnsyncedApplePacket('10001');
  assert.equal(packet.version, 1);
  assert.deepEqual(packet.counts, { meals: 1, vitals: 2, total: 3 });
  assert.deepEqual(packet.items.map(i => i.id), ['vital-2026-10-01', m2.log.id, 'vital-2026-11-15']);
  assert.equal('manualSync' in packet.items[0], false);
  assert.equal('queuedAt' in packet.items[0], false);

  const reportUnsynced = buildHealthMonitorReport(reloaded);
  assert.deepEqual(reportUnsynced.selectedUser.unsyncedCounts, { meals: 1, vitals: 2, total: 3 });

  const enqUnsyncedVitals = reloaded.enqueueAppleSync('10001', { includeMeals: true, includeVitals: true, onlyUnsynced: true });
  assert.equal(enqUnsyncedVitals.queuedCount, 3);

  now += 60000;
  const marked = reloaded.markAppleSynced('10001', { ids: packet.items.map(i => i.id) });
  assert.equal(marked.mealsMarked, 1);
  assert.equal(marked.vitalsMarked, 2);
  assert.equal(marked.totalPending, 0);
  assert.equal(reloaded.buildUnsyncedApplePacket('10001').items.length, 0);
  const afterMarkReport = buildHealthMonitorReport(reloaded);
  assert.deepEqual(afterMarkReport.selectedUser.unsyncedCounts, { meals: 0, vitals: 0, total: 0 });
  assert.equal(afterMarkReport.daily.find(d => d.day === '2026-10-01').appleVitalSyncedAt, now);

  // Incoming Apple Health weight/bodyFat counts as already in Apple Health (not re-exported)
  reloaded.recordAppleHealth('10001', '2026-10-04', { weightKg: 74.5, steps: 8200 });
  assert.equal(reloaded.buildUnsyncedApplePacket('10001').items.length, 0);

  // Custom setAppleSyncStatus can toggle profile-only vital days and meals back to unsynced or synced
  const resetVital = reloaded.setAppleSyncStatus('10001', {
    ids: ['vital-2026-11-15'],
    synced: false,
    queueWhenUnsynced: true
  });
  assert.equal(resetVital.vitalsUnmarked, 1);
  assert.equal(resetVital.queuedCount, 1);
  assert.equal(reloaded.getUser('10001').appleHealth.days['2026-11-15'], undefined, '仅存同步时间戳的空日期记录应干净清理');
  const rAfterReset = buildHealthMonitorReport(reloaded);
  assert.equal(rAfterReset.selectedUser.unsyncedCounts.vitals, 1);
  const dProfile = rAfterReset.daily.find(d => d.day === '2026-11-15');
  assert.equal(dProfile.hasVitalSyncData, true);
  assert.equal(dProfile.appleVitalSyncedAt, null);
  assert.equal(dProfile.appleVitalQueued, true);
  assert.equal(dProfile.appleWritebackSynced, false);

  const reMark = reloaded.setAppleSyncStatus('10001', {
    days: ['2026-11-15'],
    synced: true,
    removeFromQueue: true
  });
  assert.equal(reMark.vitalsMarked, 1);
  assert.equal(reMark.removedFromQueue, 1);
  assert.equal(buildHealthMonitorReport(reloaded).daily.find(d => d.day === '2026-11-15').appleWritebackSynced, true);
});

test('historical Apple writes survive time and batch size until acknowledged', t => {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-hm-pending-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let now = time('2026-11-15T10:00:00+08:00');
  const store = new HealthPlannerStore(dir, { now: () => now });
  store.ensureUser('10001');
  const historicDay = '2026-10-01';
  const legacy = store.addMealLog('10001', historicDay, {
    summary: '旧版自动入队', calories: 120, loggedAt: time('2026-10-01T09:00:00+08:00')
  });
  assert.equal(store.pullPendingAppleSync('10001').length, 1);
  now += 20 * 86400000;
  store.claimPushSlot('10001', '2026-12-05', 'breakfast');
  assert.equal(store.pullPendingAppleSync('10001')[0].id, legacy.log.id);

  const logs = store.getUser('10001').mealLogs[historicDay];
  for (let index = 0; index < 520; index++) {
    logs.push({
      id: `historical-${index}`, summary: `历史餐食 ${index}`, mealType: 'lunch',
      calories: 0, proteinG: 10, carbsG: 0, fatG: 0,
      loggedAt: time('2026-10-01T12:00:00+08:00')
    });
  }
  const queued = store.enqueueAppleSync('10001', {
    from: historicDay, to: historicDay, includeVitals: false, onlyUnsynced: true
  });
  assert.equal(queued.queuedCount, 521);
  assert.equal(queued.totalPending, 521);
  assert.equal(buildHealthMonitorReport(store).selectedUser.unsyncedCounts.meals, 521);

  now += 20 * 86400000;
  store.claimPushSlot('10001', '2026-12-25', 'breakfast');
  const reloaded = new HealthPlannerStore(dir, { now: () => now });
  assert.equal(reloaded.pullPendingAppleSync('10001').length, 521);
  assert.equal(reloaded.pullPendingAppleSync('10001')[0].id, legacy.log.id);
  assert.equal(reloaded.ackAppleSync('10001', [legacy.log.id]), 1);
  assert.equal(reloaded.pullPendingAppleSync('10001').length, 520);
});

test('健康统计在无 Bot 记餐时回退纳入 Apple 健康膳食热量并输出北京时间导出文件名，且历史同步不倒灌当前档案', t => {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-hm-apple-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const now = Date.parse('2026-11-18T17:00:00Z'); // 北京时间 2026-11-19 01:00
  const store = new HealthPlannerStore(dir, { now: () => now });
  store.upsertProfile('80001', { userName: '苹果回退' }, {
    sex: 'female', age: 25, heightCm: 165, weightKg: 54.0, bodyFatPct: 22.0,
    goal: 'maintain', activityLevel: 'light', dietStyle: 'balanced', dislikes: []
  });
  store.recordAppleHealth('80001', '2026-11-19', {
    steps: 9000, weightKg: 65.0
  });
  store.recordAppleHealth('80001', '2026-11-18', {
    steps: 8000, activeEnergyKcal: 350, restingEnergyKcal: 1350,
    dietaryEnergyKcal: 1450, proteinG: 88, weightKg: 59.9
  });
  assert.equal(store.getUser('80001').profile.weightKg, 65.0, '历史日期 Apple 同步不能覆盖最新体重档案');

  const report = buildHealthMonitorReport(store, new URLSearchParams('userId=80001&from=2026-11-18&to=2026-11-18'));
  assert.equal(report.daily[0].calories, 1450);
  assert.equal(report.daily[0].proteinG, 88);
  assert.equal(report.daily[0].intakeSource, 'apple_health');
  assert.equal(report.daily[0].energyBalanceKcal, -250);
  assert.equal(report.summary.avgCalories, 1450);
  assert.equal(report.summary.avgProteinG, 88);
  const exported = exportHealthMonitorReport(report, { format: 'csv', kind: 'daily' });
  assert.match(exported.filename, /^health-80001-daily-2026-11-19\.csv$/);
});
