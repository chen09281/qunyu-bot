import { computeDailyTargets } from './nutrition.mjs';
import { collectVitalDaysMap, hasAppleMealNutrition } from './store.mjs';

const TIMEZONE = 'Asia/Shanghai';
const PROFILE_KEYS = ['sex', 'age', 'heightCm', 'weightKg', 'bodyFatPct', 'goal', 'activityLevel', 'dietStyle'];
const MEAL_KEYS = ['id', 'mealType', 'summary', 'calories', 'proteinG', 'carbsG', 'fatG', 'source', 'loggedAt'];
const ITEM_KEYS = ['name', 'grams', 'portionText', 'calories', 'proteinG', 'carbsG', 'fatG'];
const APPLE_KEYS = ['steps', 'activeEnergyKcal', 'restingEnergyKcal', 'dietaryEnergyKcal', 'proteinG', 'weightKg', 'bodyFatPct'];
const DAILY_COLUMNS = [['day', '日期'], ['mealCount', '餐次'], ['calories', '饮食热量(kcal)'], ['proteinG', '饮食蛋白质(g)'], ['carbsG', '碳水(g)'], ['fatG', '脂肪(g)'], ['steps', '步数'], ['activeEnergyKcal', '活动消耗(kcal)'], ['restingEnergyKcal', '静息消耗(kcal)'], ['dietaryEnergyKcal', 'Apple 饮食热量(kcal)'], ['appleProteinG', 'Apple 蛋白质(g)'], ['weightKg', '体重(kg)'], ['bodyFatPct', '体脂率(%)']];
const MEAL_COLUMNS = [['day', '日期'], ['loggedAt', '记录时间（北京时间）'], ['mealType', '餐别'], ['summary', '内容'], ['calories', '热量(kcal)'], ['proteinG', '蛋白质(g)'], ['carbsG', '碳水(g)'], ['fatG', '脂肪(g)'], ['source', '来源'], ['id', '记录 ID']];
const PROFILE_COLUMNS = [['day', '日期'], ['recordedAt', '记录时间（北京时间）'], ['source', '来源'], ['sex', '性别'], ['age', '年龄'], ['heightCm', '身高(cm)'], ['weightKg', '体重(kg)'], ['bodyFatPct', '体脂率(%)'], ['goal', '目标'], ['activityLevel', '活动度'], ['dietStyle', '饮食方式'], ['dislikes', '忌口'], ['mealRatios', '餐次比例']];

function inputError(message, status = 400) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function pick(source, keys) {
  const result = {};
  for (const key of keys) {
    if (!source || !Object.hasOwn(source, key)) continue;
    const value = source[key];
    if (typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value)) || value === null) result[key] = value;
  }
  return result;
}

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function timestamp(value) {
  const time = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(time) ? time : null;
}

function profileView(profile) {
  if (!profile || typeof profile !== 'object') return null;
  const result = pick(profile, PROFILE_KEYS);
  if (Array.isArray(profile.dislikes)) result.dislikes = profile.dislikes.filter(x => typeof x === 'string');
  if (profile.mealRatios && typeof profile.mealRatios === 'object') {
    result.mealRatios = Object.fromEntries(['breakfast', 'lunch', 'dinner']
      .filter(key => finite(profile.mealRatios[key]) !== null)
      .map(key => [key, profile.mealRatios[key]]));
  }
  return result;
}

function timestampDay(value) {
  const time = timestamp(value);
  if (time === null) return null;
  const date = new Date(time);
  return Number.isFinite(date.valueOf())
    ? new Intl.DateTimeFormat('en-CA', { timeZone: TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date)
    : null;
}

function validDay(value) {
  if (value === '') return true;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 10) === value;
}

function inRange(day, from, to) {
  return day && (!from || day >= from) && (!to || day <= to);
}

function dayTargets(profile, dayData = null) {
  if (!profile || !['male', 'female'].includes(profile.sex)) return null;
  const age = finite(profile.age);
  const heightCm = finite(profile.heightCm);
  const bodyFatPct = finite(dayData?.bodyFatPct) !== null && finite(dayData.bodyFatPct) > 2 && finite(dayData.bodyFatPct) < 60
    ? finite(dayData.bodyFatPct)
    : finite(profile.bodyFatPct);
  const weightKg = finite(dayData?.weightKg) > 29 ? finite(dayData.weightKg) : finite(profile.weightKg);
  if (age === null || age < 12 || heightCm === null || heightCm < 100 || weightKg === null || weightKg < 30) return null;
  const effectiveProfile = { ...profile, ...(bodyFatPct !== null ? { bodyFatPct } : {}) };
  const computed = computeDailyTargets(effectiveProfile, dayData || null);
  if (!Number.isFinite(computed?.targetCalories) || !Number.isFinite(computed?.tdee)) return null;
  return {
    weightKg: computed.weightKg,
    bmr: computed.bmr,
    tdee: computed.tdee,
    tdeeSource: String(computed.tdeeSource || ''),
    tdeeNote: String(computed.tdeeNote || ''),
    goal: typeof effectiveProfile.goal === 'string' && effectiveProfile.goal ? effectiveProfile.goal : 'maintain',
    goalLabel: String(computed.goalLabel || ''),
    targetCalories: computed.targetCalories,
    proteinG: computed.proteinG,
    carbsG: computed.carbsG,
    fatG: computed.fatG,
    fiberG: computed.fiberG
  };
}

function resolveDailyProfile(snapshotsAsc, baseProfile, day) {
  let matched = null;
  for (const snap of snapshotsAsc) {
    if (!snap.day || snap.day <= day) matched = snap.profile;
    else break;
  }
  if (!matched && !baseProfile) return null;
  return { ...(baseProfile || {}), ...(matched || {}) };
}

function average(values, digits = 0) {
  if (!values.length) return null;
  const sum = values.reduce((total, value) => total + value, 0);
  const factor = 10 ** digits;
  return Math.round((sum / values.length) * factor) / factor;
}

function buildSummary(dailyRows, meals, selectedUser) {
  const chronological = [...dailyRows].reverse();
  const mealCalories = chronological.map(r => r.calories).filter(v => v !== null);
  const mealProtein = chronological.map(r => r.proteinG).filter(v => v !== null);
  const mealCarbs = chronological.map(r => r.carbsG).filter(v => v !== null);
  const mealFat = chronological.map(r => r.fatG).filter(v => v !== null);
  const mealTargets = chronological.filter(r => r.calories !== null && r.targets).map(r => r.targets);
  const allTargets = chronological.map(r => r.targets).filter(Boolean);
  const stepsList = chronological.map(r => r.steps).filter(v => v !== null);
  const burnList = chronological.map(r => r.burnKcal).filter(v => v !== null);
  const balanceList = chronological.map(r => r.energyBalanceKcal).filter(v => v !== null);
  const evaluated = chronological.map(r => r.calorieTargetPct).filter(v => v !== null);
  const weights = chronological.map(r => r.weightKg).filter(v => v !== null);
  const bodyFats = chronological.map(r => r.bodyFatPct).filter(v => v !== null);
  const targetPool = mealTargets.length ? mealTargets : allTargets;
  return {
    totalDays: dailyRows.length,
    mealDays: chronological.filter(r => r.mealCount > 0 || r.calories !== null).length,
    totalMeals: meals.length,
    appleSyncDays: chronological.filter(r => r.appleSynced).length,
    avgCalories: average(mealCalories, 0),
    avgProteinG: average(mealProtein, 1),
    avgCarbsG: average(mealCarbs, 1),
    avgFatG: average(mealFat, 1),
    avgTargetCalories: average(targetPool.map(t => t.targetCalories), 0) ?? selectedUser?.targets?.targetCalories ?? null,
    avgTargetProteinG: average(targetPool.map(t => t.proteinG), 1) ?? selectedUser?.targets?.proteinG ?? null,
    avgSteps: average(stepsList, 0),
    avgBurnKcal: average(burnList, 0),
    avgEnergyBalanceKcal: average(balanceList, 0),
    targetEvaluatedDays: evaluated.length,
    targetHitDays: evaluated.filter(pct => pct >= 85 && pct <= 115).length,
    weightRecordCount: weights.length,
    weightStartKg: weights.length ? weights[0] : null,
    weightEndKg: weights.length ? weights.at(-1) : null,
    weightDeltaKg: weights.length >= 2 ? Math.round((weights.at(-1) - weights[0]) * 10) / 10 : null,
    bodyFatRecordCount: bodyFats.length,
    bodyFatStartPct: bodyFats.length ? bodyFats[0] : null,
    bodyFatEndPct: bodyFats.length ? bodyFats.at(-1) : null,
    bodyFatDeltaPct: bodyFats.length >= 2 ? Math.round((bodyFats.at(-1) - bodyFats[0]) * 10) / 10 : null
  };
}

function userView(user) {
  const days = [...Object.keys(user.mealLogs || {}), ...Object.keys(user.appleHealth?.days || {}),
    ...(Array.isArray(user.profileHistory) ? user.profileHistory.map(row => timestampDay(row.recordedAt)).filter(Boolean) : [])];
  const profile = profileView(user.profile);
  return {
    userId: String(user.userId ?? ''),
    userName: String(user.userName ?? ''),
    groupId: String(user.groupId ?? ''),
    profile,
    targets: dayTargets(profile, null),
    lastSyncAt: finite(user.appleHealth?.lastSyncAt),
    updatedAt: finite(user.updatedAt),
    mealCount: Object.values(user.mealLogs || {}).reduce((total, logs) => total + (Array.isArray(logs) ? logs.length : 0), 0),
    lastRecordDay: days.sort().at(-1) || null
  };
}

function sanitizePendingAppleSync(list) {
  if (!Array.isArray(list)) return [];
  const items = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (!id) continue;
    const clean = { id };
    if (typeof item.day === 'string' && validDay(item.day)) clean.day = item.day;
    if (typeof item.mealType === 'string') clean.mealType = item.mealType.slice(0, 32);
    if (typeof item.summary === 'string') clean.summary = item.summary.slice(0, 120);
    for (const key of ['calories', 'proteinG', 'carbsG', 'fatG', 'weightKg', 'bodyFatPct']) {
      const val = finite(item[key]);
      if (val !== null) clean[key] = val;
    }
    if (typeof item.loggedAtIso === 'string' && item.loggedAtIso.trim()) clean.loggedAtIso = item.loggedAtIso.slice(0, 64);
    items.push(clean);
  }
  return items;
}

export function buildHealthMonitorReport(store, searchParams = new URLSearchParams()) {
  const params = searchParams instanceof URLSearchParams ? searchParams : new URLSearchParams(searchParams);
  const from = params.get('from') ?? '';
  const to = params.get('to') ?? '';
  if (!validDay(from) || !validDay(to) || (from && to && from > to)) throw inputError('日期范围无效');
  const rawUsers = Object.values(store.state?.users || {});
  const users = rawUsers.map(userView);
  const requestedId = params.get('userId');
  const selectedIndex = requestedId === null || requestedId === '' ? (users.length ? 0 : -1) : users.findIndex(user => user.userId === requestedId);
  if (requestedId && selectedIndex < 0) throw inputError('用户不存在', 404);
  const user = rawUsers[selectedIndex];
  const selectedUser = users[selectedIndex] || null;
  const pendingAppleSync = sanitizePendingAppleSync(user?.pendingAppleSync);
  if (selectedUser) selectedUser.pendingAppleSync = pendingAppleSync;
  const pendingIds = new Set(pendingAppleSync.map(item => item.id));
  const meals = [];
  const profiles = [];
  const allSnapshotsAsc = [];
  const byDay = new Map();
  const appleTimes = new Map();
  let unsyncedMealsCount = 0;
  let unsyncedVitalsCount = 0;
  function dailyRow(day) {
    if (!byDay.has(day)) byDay.set(day, { day, mealCount: 0, appleSynced: false, appleVitalSyncedAt: null, appleVitalQueued: pendingIds.has(`vital-${day}`), hasVitalSyncData: false,
      appleMealsSyncableCount: 0, appleMealsSyncedCount: 0, appleMealsQueuedCount: 0, appleWritebackTotal: 0, appleWritebackSyncedCount: 0, appleWritebackSynced: false,
      calories: null, proteinG: null, carbsG: null, fatG: null,
      steps: null, activeEnergyKcal: null, restingEnergyKcal: null, dietaryEnergyKcal: null, appleProteinG: null, weightKg: null, bodyFatPct: null });
    return byDay.get(day);
  }
  if (user) {
    for (const [day, logs] of Object.entries(user.mealLogs || {})) {
      if (!validDay(day) || !Array.isArray(logs)) continue;
      for (const log of logs) {
        if (!log || typeof log !== 'object') continue;
        const syncableMeal = hasAppleMealNutrition(log);
        if (syncableMeal && !(Number(log.appleSyncedAt) > 0)) unsyncedMealsCount++;
        if (!inRange(day, from, to)) continue;
        const meal = {
          day,
          ...pick(log, MEAL_KEYS),
          appleSyncedAt: finite(log.appleSyncedAt),
          appleQueued: typeof log.id === 'string' && pendingIds.has(log.id)
        };
        meal.items = Array.isArray(log.items) ? log.items.filter(item => item && typeof item === 'object').map(item => pick(item, ITEM_KEYS)) : [];
        meals.push(meal);
        const row = dailyRow(day);
        row.mealCount++;
        if (syncableMeal) {
          row.appleMealsSyncableCount++;
          if (meal.appleSyncedAt > 0) row.appleMealsSyncedCount++;
        }
        if (meal.appleQueued) row.appleMealsQueuedCount++;
        for (const key of ['calories', 'proteinG', 'carbsG', 'fatG']) {
          const amount = finite(log[key]);
          if (amount !== null) row[key] = Math.round(((row[key] ?? 0) + amount) * 100) / 100;
        }
      }
    }
    for (const [day, data] of Object.entries(user.appleHealth?.days || {})) {
      if (!inRange(day, from, to) || !validDay(day) || !data || typeof data !== 'object') continue;
      const row = dailyRow(day);
      for (const key of APPLE_KEYS) {
        const val = finite(data[key]);
        row[key === 'proteinG' ? 'appleProteinG' : key] = val;
        if (val !== null) row.appleSynced = true;
      }
      row.appleVitalSyncedAt = finite(data.appleVitalSyncedAt);
      appleTimes.set(day, timestamp(data.updatedAt));
    }
    const vitalDaysMap = collectVitalDaysMap(user);
    for (const [day, vital] of vitalDaysMap.entries()) {
      if (!(vital.appleVitalSyncedAt > 0)) unsyncedVitalsCount++;
      if (inRange(day, from, to) && byDay.has(day)) {
        const row = byDay.get(day);
        row.hasVitalSyncData = true;
        if (row.appleVitalSyncedAt === null && vital.appleVitalSyncedAt > 0) {
          row.appleVitalSyncedAt = vital.appleVitalSyncedAt;
        }
      }
    }
    for (const item of Array.isArray(user.profileHistory) ? user.profileHistory : []) {
      if (!item || typeof item !== 'object') continue;
      const day = timestampDay(item.recordedAt);
      const profile = profileView(item.profile);
      if (!profile) continue;
      const recordedAt = timestamp(item.recordedAt);
      allSnapshotsAsc.push({ day, recordedAt, profile });
      if (!inRange(day, from, to)) continue;
      profiles.push({ day, recordedAt, source: ['profile', 'apple_health', 'legacy'].includes(item.source) ? item.source : 'legacy', profile });
      const row = dailyRow(day);
      if (vitalDaysMap.has(day)) {
        row.hasVitalSyncData = true;
        const vital = vitalDaysMap.get(day);
        if (row.appleVitalSyncedAt === null && vital.appleVitalSyncedAt > 0) {
          row.appleVitalSyncedAt = vital.appleVitalSyncedAt;
        }
      }
    }
    allSnapshotsAsc.sort((a, b) => (a.day || '').localeCompare(b.day || '') || (a.recordedAt ?? 0) - (b.recordedAt ?? 0));
    profiles.sort((a, b) => b.day.localeCompare(a.day) || (timestamp(b.recordedAt) ?? 0) - (timestamp(a.recordedAt) ?? 0));
    const latestProfileByDay = new Map();
    for (const item of profiles) {
      if (item.source === 'profile' && !latestProfileByDay.has(item.day)) latestProfileByDay.set(item.day, item);
    }
    for (const item of latestProfileByDay.values()) {
      const row = dailyRow(item.day);
      const profileTime = timestamp(item.recordedAt);
      const appleTime = appleTimes.get(item.day);
      for (const key of ['weightKg', 'bodyFatPct']) {
        if (finite(item.profile[key]) !== null && (row[key] === null || (profileTime !== null && appleTime !== null && profileTime > appleTime))) row[key] = item.profile[key];
      }
    }
  }
  if (selectedUser) {
    selectedUser.unsyncedCounts = {
      meals: unsyncedMealsCount,
      vitals: unsyncedVitalsCount,
      total: unsyncedMealsCount + unsyncedVitalsCount
    };
  }
  meals.sort((a, b) => b.day.localeCompare(a.day) || Number(b.loggedAt ?? 0) - Number(a.loggedAt ?? 0));
  const daily = [...byDay.values()].sort((a, b) => b.day.localeCompare(a.day));
  const baseProfile = selectedUser?.profile || null;
  for (const row of daily) {
    row.appleWritebackTotal = row.appleMealsSyncableCount + (row.hasVitalSyncData ? 1 : 0);
    row.appleWritebackSyncedCount = row.appleMealsSyncedCount + (row.hasVitalSyncData && row.appleVitalSyncedAt > 0 ? 1 : 0);
    row.appleWritebackSynced = row.appleWritebackTotal > 0 && row.appleWritebackSyncedCount === row.appleWritebackTotal;
    if (row.mealCount === 0 && row.calories === null && row.dietaryEnergyKcal !== null && row.dietaryEnergyKcal > 0) {
      row.calories = Math.round(row.dietaryEnergyKcal * 100) / 100;
      row.intakeSource = 'apple_health';
      if (row.proteinG === null && row.appleProteinG !== null && row.appleProteinG > 0) {
        row.proteinG = Math.round(row.appleProteinG * 100) / 100;
      }
    } else if (row.mealCount > 0) {
      row.intakeSource = 'meal_logs';
    }
    const effective = resolveDailyProfile(allSnapshotsAsc, baseProfile, row.day);
    const targets = dayTargets(effective, row);
    row.targets = targets;
    let burnKcal = null;
    let burnSource = null;
    if (row.activeEnergyKcal !== null && row.restingEnergyKcal !== null && row.restingEnergyKcal > 0) {
      burnKcal = Math.round(row.activeEnergyKcal + row.restingEnergyKcal);
      burnSource = 'apple_measured';
    } else if (targets?.tdee) {
      burnKcal = targets.tdee;
      burnSource = targets.tdeeSource;
    }
    row.burnKcal = burnKcal;
    row.burnSource = burnSource;
    row.calorieTargetPct = row.calories !== null && targets?.targetCalories > 0
      ? Math.round((row.calories / targets.targetCalories) * 100)
      : null;
    row.calorieDeltaKcal = row.calories !== null && targets?.targetCalories > 0
      ? Math.round(row.calories - targets.targetCalories)
      : null;
    row.energyBalanceKcal = row.calories !== null && burnKcal !== null
      ? Math.round(row.calories - burnKcal)
      : null;
  }
  const summary = buildSummary(daily, meals, selectedUser);
  return { users, selectedUser, daily, meals, profiles, summary,
    range: { from, to }, generatedAt: new Date(store.now?.() ?? Date.now()).toISOString(), timezone: TIMEZONE };
}

function csvCell(value) {
  let text = value === null || value === undefined ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value);
  if (/^[\s\u0000-\u001f\u007f]*[=+\-@]/u.test(text)) text = `'${text}`;
  return `"${text.replaceAll('"', '""')}"`;
}

function beijingTime(value) {
  const time = timestamp(value);
  if (time === null) return '';
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
  }).format(new Date(time));
}

function csvValue(row, kind, key) {
  if (key === 'loggedAt' || key === 'recordedAt') return beijingTime(row[key]);
  if (kind !== 'profiles') return row[key];
  if (key === 'dislikes') return Array.isArray(row.profile?.dislikes) ? row.profile.dislikes.join('、') : '';
  if (key === 'mealRatios') {
    const ratios = row.profile?.mealRatios;
    return ratios ? [['breakfast', '早'], ['lunch', '午'], ['dinner', '晚']]
      .filter(([field]) => finite(ratios[field]) !== null)
      .map(([field, label]) => `${label}:${ratios[field]}`).join(' / ') : '';
  }
  return key in (row.profile || {}) ? row.profile[key] : row[key];
}

export function exportHealthMonitorReport(report, { format = 'csv', kind = 'daily' } = {}) {
  if (!['csv', 'json'].includes(format) || !['daily', 'meals', 'profiles'].includes(kind)) throw inputError('导出格式无效');
  const userId = String(report.selectedUser?.userId || 'all').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 60);
  const stamp = beijingTime(report.generatedAt || Date.now()).slice(0, 10) || String(report.generatedAt || new Date().toISOString()).slice(0, 10);
  if (format === 'json') {
    const { users, ...selectedReport } = report;
    return { body: JSON.stringify(selectedReport, null, 2), contentType: 'application/json; charset=utf-8', filename: `health-${userId}-${stamp}.json` };
  }
  const columns = kind === 'daily' ? DAILY_COLUMNS : kind === 'meals' ? MEAL_COLUMNS : PROFILE_COLUMNS;
  const rows = Array.isArray(report[kind]) ? report[kind] : [];
  const body = '\uFEFF' + [
    [['userId', '用户 QQ'], ['userName', '用户姓名'], ...columns].map(([, title]) => csvCell(title)).join(','),
    ...rows.map(row => [report.selectedUser?.userId, report.selectedUser?.userName, ...columns.map(([key]) => csvValue(row, kind, key))].map(csvCell).join(','))
  ].join('\r\n') + '\r\n';
  return { body, contentType: 'text/csv; charset=utf-8', filename: `health-${userId}-${kind}-${stamp}.csv` };
}
