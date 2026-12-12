import { existsSync, lstatSync, mkdirSync, chmodSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { safeEqual } from '../config.mjs';
import { beijingDateParts, clamp, normalizeMealTag } from './nutrition.mjs';
import { WatchDayStore } from './watch-day-store.mjs';

const TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const SLOT_KEYS = ['morningOverview', 'breakfast', 'lunch', 'dinner', 'watchReport'];

const APPLE_METRIC_RULES = {
  steps: { round: v => Math.round(clamp(v, 0, 200000)), min: 0, max: 200000, label: '步数' },
  activeEnergyKcal: { round: v => Math.round(clamp(v, 0, 15000)), min: 0, max: 15000, label: '活动消耗' },
  restingEnergyKcal: { round: v => Math.round(clamp(v, 0, 10000)), min: 0, max: 10000, label: '静息消耗' },
  dietaryEnergyKcal: { round: v => Math.round(clamp(v, 0, 20000)), min: 0, max: 20000, label: 'Apple 饮食热量' },
  proteinG: { round: v => Math.round(clamp(v, 0, 1000) * 10) / 10, min: 0, max: 1000, label: 'Apple 蛋白质' },
  weightKg: { round: v => Math.round(v * 10) / 10, min: 30, max: 250, label: '体重' },
  bodyFatPct: { round: v => Math.round(v * 10) / 10, min: 0, max: 70, label: '体脂率' }
};

export function assertValidDayKey(day) {
  const clean = String(day || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(clean)) throw new Error('日期格式须为 YYYY-MM-DD');
  const d = new Date(`${clean}T00:00:00Z`);
  if (!Number.isFinite(d.valueOf()) || d.toISOString().slice(0, 10) !== clean) {
    throw new Error(`无效日期：${clean}`);
  }
  return clean;
}

export function formatBeijingIso(ms, fallbackDay = '') {
  if (Number.isFinite(Number(ms)) && Number(ms) > 0) {
    return `${new Date(Number(ms) + 8 * 3600000).toISOString().slice(0, 19)}+08:00`;
  }
  return fallbackDay ? `${fallbackDay}T12:00:00+08:00` : '';
}

export function hasAppleMealNutrition(log) {
  return ['calories', 'proteinG', 'carbsG', 'fatG'].some(key => Number(log?.[key]) > 0);
}

function buildMealSyncItem(day, log, { manualSync = false, queuedAt = 0 } = {}) {
  if (!hasAppleMealNutrition(log)) return null;
  const item = {
    id: log.id,
    day,
    mealType: log.mealType,
    summary: log.summary,
    calories: log.calories,
    proteinG: log.proteinG,
    carbsG: log.carbsG,
    fatG: log.fatG,
    loggedAtIso: formatBeijingIso(log.loggedAt, day)
  };
  if (manualSync) {
    item.manualSync = true;
    item.queuedAt = queuedAt || Date.now();
  }
  return item;
}

function buildVitalSyncItem(day, metrics, { queuedAt = 0 } = {}) {
  if (!metrics || typeof metrics !== 'object') return null;
  const weightKg = Number.isFinite(Number(metrics.weightKg)) && Number(metrics.weightKg) >= 30
    ? Math.round(Number(metrics.weightKg) * 10) / 10
    : null;
  const bodyFatPct = Number.isFinite(Number(metrics.bodyFatPct)) && Number(metrics.bodyFatPct) > 0
    ? Math.round(Number(metrics.bodyFatPct) * 10) / 10
    : null;
  if (weightKg === null && bodyFatPct === null) return null;
  return {
    id: `vital-${day}`,
    day,
    mealType: 'vitals',
    summary: '体重/体脂同步',
    ...(weightKg !== null ? { weightKg } : {}),
    ...(bodyFatPct !== null ? { bodyFatPct } : {}),
    loggedAtIso: `${day}T12:00:00+08:00`,
    manualSync: true,
    queuedAt: queuedAt || Date.now()
  };
}

function hasFiniteMetric(val) {
  return val !== null && val !== undefined && val !== '' && Number.isFinite(Number(val));
}

export function collectVitalDaysMap(user) {
  const vitalDays = new Set(Object.keys(user?.appleHealth?.days || {}));
  for (const snap of Array.isArray(user?.profileHistory) ? user.profileHistory : []) {
    if (snap?.source === 'legacy') continue;
    const d = beijingDateParts(Number(snap.recordedAt)).day;
    if (d) vitalDays.add(d);
  }
  const result = new Map();
  for (const day of [...vitalDays].sort()) {
    const dayApple = user?.appleHealth?.days?.[day] || {};
    let snapWeight;
    let snapBodyFat;
    for (const snap of user?.profileHistory || []) {
      if (snap?.source === 'legacy') continue;
      if (beijingDateParts(Number(snap.recordedAt)).day !== day) continue;
      if (Number.isFinite(snap.profile?.weightKg)) snapWeight = snap.profile.weightKg;
      if (Number.isFinite(snap.profile?.bodyFatPct)) snapBodyFat = snap.profile.bodyFatPct;
    }
    const weightKg = hasFiniteMetric(dayApple.weightKg) ? dayApple.weightKg : snapWeight;
    const bodyFatPct = hasFiniteMetric(dayApple.bodyFatPct) ? dayApple.bodyFatPct : snapBodyFat;
    const item = buildVitalSyncItem(day, { weightKg, bodyFatPct });
    if (!item) continue;
    result.set(day, {
      day,
      weightKg: item.weightKg ?? null,
      bodyFatPct: item.bodyFatPct ?? null,
      appleVitalSyncedAt: Number(dayApple.appleVitalSyncedAt) > 0 ? Number(dayApple.appleVitalSyncedAt) : 0
    });
  }
  return result;
}

function collectAppleSyncItems(user, {
  mealIds = [],
  days = [],
  from = '',
  to = '',
  includeMeals = true,
  includeVitals = false,
  onlyUnsynced = false,
  includeQueueMeta = true,
  now = Date.now()
} = {}) {
  const cleanFrom = from ? assertValidDayKey(from) : '';
  const cleanTo = to ? assertValidDayKey(to) : '';
  if (cleanFrom && cleanTo && cleanFrom > cleanTo) throw new Error('起始日期不能晚于结束日期');

  const idFilter = new Set((Array.isArray(mealIds) ? mealIds : []).map(x => String(x)).filter(Boolean));
  const dayFilter = new Set((Array.isArray(days) ? days : []).filter(Boolean).map(assertValidDayKey));
  const dayAllowed = d => {
    if (dayFilter.size && !dayFilter.has(d)) return false;
    if (cleanFrom && d < cleanFrom) return false;
    if (cleanTo && d > cleanTo) return false;
    return true;
  };

  const items = [];
  let mealCount = 0;
  let vitalCount = 0;
  if (includeMeals) {
    const sortedDays = Object.keys(user.mealLogs || {}).sort();
    for (const day of sortedDays) {
      if (!idFilter.size && !dayAllowed(day)) continue;
      for (const log of user.mealLogs[day] || []) {
        if (idFilter.size && !idFilter.has(String(log.id))) continue;
        if (onlyUnsynced && Number(log.appleSyncedAt) > 0) continue;
        const item = buildMealSyncItem(day, log, { manualSync: includeQueueMeta, queuedAt: now });
        if (item) {
          if (!includeQueueMeta) {
            delete item.manualSync;
            delete item.queuedAt;
          }
          items.push(item);
          mealCount++;
        }
      }
    }
  }

  if (includeVitals && (!idFilter.size || [...idFilter].some(id => id.startsWith('vital-')))) {
    for (const [day, vital] of collectVitalDaysMap(user)) {
      if (idFilter.size ? !idFilter.has(`vital-${day}`) : !dayAllowed(day)) continue;
      if (onlyUnsynced && vital.appleVitalSyncedAt > 0) continue;
      const item = buildVitalSyncItem(day, vital, { queuedAt: now });
      if (item) {
        if (!includeQueueMeta) {
          delete item.manualSync;
          delete item.queuedAt;
        }
        items.push(item);
        vitalCount++;
      }
    }
  }

  return {
    items,
    counts: { meals: mealCount, vitals: vitalCount, total: items.length }
  };
}

function roundMealMacro(val) {
  return Math.max(0, Math.round(Number(val || 0) * 10) / 10);
}

export function defaultHealthPlannerSettings() {
  return {
    enabled: true,
    renderCard: true,
    aiMenuEnhance: true,
    aiFoodVision: true,
    pushSlots: {
      morningOverview: '07:30',
      breakfast: '',
      lunch: '11:30',
      dinner: '17:30',
      watchReport: '12:30'
    }
  };
}

function privateWrite(path, data) {
  const temp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temp, data, { flag: 'wx', mode: 0o600 });
  renameSync(temp, path);
}

export class HealthPlannerStore {
  constructor(dataDir, { now = Date.now } = {}) {
    this.now = now;
    const dir = join(dataDir, 'health-planner');
    for (const path of [dir, join(dir, 'key'), join(dir, 'accounts.enc')]) {
      try {
        if (lstatSync(path).isSymbolicLink()) throw new Error('健康饮食插件数据不能是符号链接');
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    this.dir = dir;
    this.path = join(dir, 'accounts.enc');
    const keyPath = join(dir, 'key');
    if (!existsSync(keyPath)) {
      if (existsSync(this.path) || existsSync(join(dir, 'watch-days.sqlite'))) {
        throw new Error('健康饮食插件密钥缺失，请恢复原密钥');
      }
      writeFileSync(keyPath, randomBytes(32), { flag: 'wx', mode: 0o600 });
    }
    chmodSync(keyPath, 0o600);
    this.key = readFileSync(keyPath);
    this.watchDays = new WatchDayStore(dir, this.key);
    this.state = { version: 1, settings: defaultHealthPlannerSettings(), users: {} };

    if (existsSync(this.path)) {
      chmodSync(this.path, 0o600);
      try {
        const bytes = readFileSync(this.path);
        const decipher = createDecipheriv('aes-256-gcm', this.key, bytes.subarray(0, 12));
        decipher.setAuthTag(bytes.subarray(12, 28));
        const decoded = JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString());
        if (decoded?.version !== 1 || !decoded.settings || !decoded.users) throw new Error('invalid');
        this.state = {
          version: 1,
          settings: {
            ...defaultHealthPlannerSettings(),
            ...decoded.settings,
            pushSlots: {
              ...defaultHealthPlannerSettings().pushSlots,
              ...(decoded.settings.pushSlots || {})
            }
          },
          users: decoded.users
        };
      } catch {
        throw new Error('健康饮食插件数据无法解密，请检查数据和密钥备份');
      }
      // The old format has only a current profile. Preserve it as an explicitly
      // labelled migration snapshot, without inventing its measurement date.
      let migrated = false;
      for (const user of Object.values(this.state.users)) {
        if (!Array.isArray(user.profileHistory)) {
          user.profileHistory = [];
          this.recordProfileSnapshot(user, 'legacy');
          migrated = true;
        }
      }
      if (migrated) this.save();
    }
  }

  save() {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    const bytes = Buffer.concat([cipher.update(JSON.stringify(this.state)), cipher.final()]);
    privateWrite(this.path, Buffer.concat([iv, cipher.getAuthTag(), bytes]));
  }

  getSettings() {
    return structuredClone(this.state.settings);
  }

  configure(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new Error('健康饮食插件配置格式错误');
    }
    const allowedKeys = new Set(['enabled', 'renderCard', 'aiMenuEnhance', 'aiFoodVision', 'pushSlots']);
    for (const key of Object.keys(input)) {
      if (!allowedKeys.has(key)) throw new Error(`不支持的健康饮食配置项：${key}`);
    }
    const next = this.getSettings();
    for (const boolKey of ['enabled', 'renderCard', 'aiMenuEnhance', 'aiFoodVision']) {
      if (input[boolKey] !== undefined) {
        if (typeof input[boolKey] !== 'boolean') throw new Error(`${boolKey} 必须为布尔值`);
        next[boolKey] = input[boolKey];
      }
    }
    if (input.pushSlots !== undefined) {
      if (!input.pushSlots || typeof input.pushSlots !== 'object' || Array.isArray(input.pushSlots)) {
        throw new Error('推送时段配置格式错误');
      }
      for (const [slot, value] of Object.entries(input.pushSlots)) {
        if (!SLOT_KEYS.includes(slot)) throw new Error(`不支持的推送时段：${slot}`);
        const clean = typeof value === 'string' ? value.trim() : '';
        if (clean !== '' && !TIME_RE.test(clean)) {
          throw new Error(`推送时段 ${slot} 须为空或 HH:MM（24 小时制北京时间）`);
        }
        next.pushSlots[slot] = clean;
      }
    }
    const prev = this.state.settings;
    this.state.settings = next;
    try {
      this.save();
    } catch (error) {
      this.state.settings = prev;
      throw error;
    }
    return this.getSettings();
  }

  getUser(userId) {
    return this.state.users[String(userId)] || null;
  }

  ensureUser(userId, { userName = '', groupId = '' } = {}) {
    const uid = String(userId);
    if (!this.state.users[uid]) {
      if (Object.keys(this.state.users).length >= 500) {
        throw new Error('健康饮食档案数量已达上限（500 人），请联系管理员清理');
      }
      this.state.users[uid] = {
        userId: uid,
        userName: String(userName || '').slice(0, 60),
        groupId: String(groupId || ''),
        profile: null,
        profileHistory: [],
        push: { enabled: true, mode: 'all', channel: 'private', targetGroupId: String(groupId || '') },
        syncToken: randomBytes(24).toString('hex'),
        appleHealth: { days: {}, lastSyncAt: 0 },
        mealLogs: {},
        pendingAppleSync: [],
        pushedSlots: {},
        updatedAt: this.now()
      };
    }
    const user = this.state.users[uid];
    if (userName) user.userName = String(userName).slice(0, 60);
    if (groupId) user.groupId = String(groupId);
    return user;
  }

  upsertProfile(userId, { userName = '', groupId = '' }, profile) {
    const user = this.ensureUser(userId, { userName, groupId });
    const prev = user.profile;
    const now = this.now();
    const vitalChanged = Boolean(
      (Number.isFinite(Number(profile?.weightKg)) && prev?.weightKg !== profile?.weightKg)
      || (Number.isFinite(Number(profile?.bodyFatPct)) && prev?.bodyFatPct !== profile?.bodyFatPct)
    );
    user.profile = structuredClone(profile);
    user.updatedAt = now;
    if (vitalChanged) {
      const today = beijingDateParts(now).day;
      if (user.appleHealth?.days?.[today]?.appleVitalSyncedAt) {
        delete user.appleHealth.days[today].appleVitalSyncedAt;
      }
    }
    this.recordProfileSnapshot(user, 'profile');
    this.save();
    return user;
  }

  recordProfileSnapshot(user, source) {
    if (!user.profile) return;
    user.profileHistory ||= [];
    const previous = user.profileHistory.at(-1);
    if (previous && JSON.stringify(previous.profile) === JSON.stringify(user.profile)) return;
    user.profileHistory.push({ recordedAt: this.now(), source, profile: structuredClone(user.profile) });
  }

  updateUserPush(userId, patch) {
    const user = this.getUser(userId);
    if (!user) throw new Error('尚未录入健康档案');
    const previousPush = user.push;
    const previousUpdate = user.updatedAt;
    user.push = { ...user.push, ...patch };
    user.updatedAt = this.now();
    try {
      this.save();
    } catch (error) {
      user.push = previousPush;
      user.updatedAt = previousUpdate;
      throw error;
    }
    return user;
  }

  rotateSyncToken(userId, meta = {}) {
    const user = this.ensureUser(userId, meta);
    user.syncToken = randomBytes(24).toString('hex');
    user.updatedAt = this.now();
    this.save();
    return user.syncToken;
  }

  deleteUser(userId) {
    const uid = String(userId);
    if (!this.state.users[uid]) return false;
    this.watchDays.deleteUser(uid);
    delete this.state.users[uid];
    this.save();
    return true;
  }

  findUserByToken(token) {
    const candidate = String(token || '').trim();
    if (!candidate || candidate.length < 16 || candidate.length > 128) return null;
    let matched = null;
    for (const user of Object.values(this.state.users)) {
      if (user.syncToken && safeEqual(candidate, user.syncToken)) matched = user;
    }
    return matched;
  }

  pruneOldData(user) {
    const cutoff3 = beijingDateParts(this.now() - 3 * 86400000).day;
    // Keep health history and unacknowledged Apple writes until they are
    // confirmed or explicitly removed. Only transient push deduplication expires.
    if (user.pushedSlots) {
      const kept = {};
      for (const [k, v] of Object.entries(user.pushedSlots)) {
        const day = k.split('|')[0];
        if (day >= cutoff3) kept[k] = v;
      }
      user.pushedSlots = kept;
    }
  }

  upsertPendingItem(user, item) {
    if (!item || !item.id) return null;
    user.pendingAppleSync ||= [];
    const idx = user.pendingAppleSync.findIndex(existing => String(existing.id) === String(item.id));
    if (idx >= 0) user.pendingAppleSync[idx] = item;
    else user.pendingAppleSync.push(item);
    return item;
  }

  recordAppleHealth(userId, day, payload) {
    const user = this.getUser(userId);
    if (!user) throw new Error('用户档案不存在');
    user.appleHealth ||= { days: {}, lastSyncAt: 0 };
    const existing = user.appleHealth.days[day] || {};
    const nextDay = { ...existing, updatedAt: this.now() };
    let appleVitalSynced = false;
    let updatedLatestProfile = false;
    for (const [key, rule] of Object.entries(APPLE_METRIC_RULES)) {
      const val = payload[key];
      if (!Number.isFinite(val)) continue;
      if (key === 'weightKg' || key === 'bodyFatPct') {
        if (val >= rule.min && val <= rule.max) {
          nextDay[key] = rule.round(val);
          const hasNewerAppleDay = Object.keys(user.appleHealth.days || {}).some(
            otherDay => otherDay > day && Number.isFinite(user.appleHealth.days[otherDay]?.[key])
          );
          if (user.profile && !hasNewerAppleDay) {
            user.profile[key] = nextDay[key];
            updatedLatestProfile = true;
          }
          appleVitalSynced = true;
        }
      } else if (val >= 0) {
        nextDay[key] = rule.round(val);
      }
    }
    if (appleVitalSynced) nextDay.appleVitalSyncedAt = this.now();
    user.appleHealth.days[day] = nextDay;
    user.appleHealth.lastSyncAt = this.now();
    user.updatedAt = this.now();
    if (updatedLatestProfile || !Object.keys(user.appleHealth.days || {}).some(otherDay => otherDay > day)) {
      this.recordProfileSnapshot(user, 'apple_health');
    }
    this.pruneOldData(user);
    this.save();
    return nextDay;
  }

  upsertDailyMetrics(userId, day, payload = {}, { queueApple = false, syncCurrentProfile = false, appleSynced } = {}) {
    const user = this.getUser(userId);
    if (!user) throw new Error('用户档案不存在');
    const validDay = assertValidDayKey(day);
    user.appleHealth ||= { days: {}, lastSyncAt: 0 };
    const existing = user.appleHealth.days[validDay] || {};
    const nextDay = { ...existing };

    for (const [key, rule] of Object.entries(APPLE_METRIC_RULES)) {
      if (!Object.hasOwn(payload, key)) continue;
      const raw = payload[key];
      if (raw === null || raw === '') {
        delete nextDay[key];
        continue;
      }
      const num = Number(raw);
      if (!Number.isFinite(num) || num < rule.min || num > rule.max) {
        throw new Error(`${rule.label}需在 ${rule.min}–${rule.max} 之间`);
      }
      nextDay[key] = rule.round(num);
    }

    const now = this.now();
    const vitalEdited = ['weightKg', 'bodyFatPct'].some(
      k => Object.hasOwn(payload, k) && nextDay[k] !== existing[k]
    );
    if (vitalEdited && typeof appleSynced !== 'boolean') delete nextDay.appleVitalSyncedAt;
    const hasMetrics = Object.keys(APPLE_METRIC_RULES).some(k => Number.isFinite(nextDay[k]));
    if (hasMetrics) {
      nextDay.updatedAt = now;
      user.appleHealth.days[validDay] = nextDay;
    } else {
      delete user.appleHealth.days[validDay];
    }

    if (syncCurrentProfile && user.profile) {
      let profileChanged = false;
      for (const key of ['weightKg', 'bodyFatPct']) {
        if (Object.hasOwn(payload, key)) {
          const val = nextDay[key];
          if (val !== undefined && user.profile[key] !== val) {
            user.profile[key] = val;
            profileChanged = true;
          } else if (key === 'bodyFatPct' && (payload[key] === null || payload[key] === '') && user.profile.bodyFatPct !== null) {
            user.profile.bodyFatPct = null;
            profileChanged = true;
          }
        }
      }
      if (profileChanged) this.recordProfileSnapshot(user, 'profile');
    }

    let appleSyncItem = null;
    if (appleSynced === true) {
      const vitalDay = collectVitalDaysMap(user).get(validDay);
      if (hasMetrics || vitalDay) {
        user.appleHealth.days[validDay] = { ...(user.appleHealth.days[validDay] || nextDay), appleVitalSyncedAt: now };
      }
      if (Array.isArray(user.pendingAppleSync)) {
        user.pendingAppleSync = user.pendingAppleSync.filter(item => item.id !== `vital-${validDay}`);
      }
    } else {
      if (appleSynced === false && user.appleHealth.days[validDay]?.appleVitalSyncedAt) {
        delete user.appleHealth.days[validDay].appleVitalSyncedAt;
        if (!hasMetrics) delete user.appleHealth.days[validDay];
      }
      if (queueApple) {
        const vitalSource = hasMetrics ? nextDay : collectVitalDaysMap(user).get(validDay);
        appleSyncItem = buildVitalSyncItem(validDay, vitalSource, { queuedAt: now });
        if (appleSyncItem) {
          this.upsertPendingItem(user, appleSyncItem);
        } else if (Array.isArray(user.pendingAppleSync)) {
          user.pendingAppleSync = user.pendingAppleSync.filter(item => item.id !== `vital-${validDay}`);
        }
      }
    }

    user.updatedAt = now;
    this.pruneOldData(user);
    this.save();
    return { day: validDay, metrics: user.appleHealth.days[validDay] || null, appleSyncItem };
  }

  addMealLog(userId, day, entry, queueApple = true, { manualSync = false, appleSynced } = {}) {
    const user = this.getUser(userId);
    if (!user) throw new Error('尚未录入健康档案');
    user.mealLogs ||= {};
    user.mealLogs[day] ||= [];
    const customTs = Number(entry.loggedAt);
    const now = this.now();
    const log = {
      id: randomUUID().slice(0, 8),
      mealType: normalizeMealTag(entry.mealType) || 'lunch',
      summary: String(entry.summary || '').trim().slice(0, 140),
      items: Array.isArray(entry.items) ? entry.items.slice(0, 12) : [],
      calories: Math.max(0, Math.round(Number(entry.calories || 0))),
      proteinG: roundMealMacro(entry.proteinG),
      carbsG: roundMealMacro(entry.carbsG),
      fatG: roundMealMacro(entry.fatG),
      source: entry.source || 'text',
      loggedAt: Number.isFinite(customTs) && customTs > 0 ? Math.round(customTs) : now
    };
    if (appleSynced === true) {
      log.appleSyncedAt = now;
    }
    user.mealLogs[day].push(log);
    let appleSyncItem = null;
    if (queueApple && appleSynced !== true) {
      appleSyncItem = buildMealSyncItem(day, log, { manualSync, queuedAt: now });
      if (appleSyncItem) this.upsertPendingItem(user, appleSyncItem);
    }
    user.updatedAt = now;
    this.pruneOldData(user);
    this.save();
    return { log, appleSyncItem };
  }

  updateMealLog(userId, { day, mealId, targetDay = '', patch = {}, queueApple = false, appleSynced } = {}) {
    const user = this.getUser(userId);
    if (!user) throw new Error('用户档案不存在');
    const srcDay = assertValidDayKey(day);
    const list = user.mealLogs?.[srcDay];
    const index = Array.isArray(list) ? list.findIndex(item => String(item.id) === String(mealId)) : -1;
    if (index < 0) throw new Error('未找到对应的饮食记录');

    const destDay = targetDay ? assertValidDayKey(targetDay) : srcDay;
    const prev = list[index];
    const nextMealType = Object.hasOwn(patch, 'mealType')
      ? normalizeMealTag(patch.mealType)
      : (normalizeMealTag(prev.mealType) || String(prev.mealType || '').trim() || 'lunch');
    if (!nextMealType) throw new Error('餐别标签不能为空');

    const summary = Object.hasOwn(patch, 'summary') ? String(patch.summary || '').trim().slice(0, 140) : prev.summary;
    if (!summary) throw new Error('餐食内容不能为空');

    const calories = Object.hasOwn(patch, 'calories') ? Math.max(0, Math.round(Number(patch.calories))) : prev.calories;
    if (!Number.isFinite(calories) || calories > 20000) throw new Error('热量需在 0–20000 kcal 之间');

    let loggedAt = prev.loggedAt;
    if (Object.hasOwn(patch, 'loggedAt')) {
      const ts = Number(patch.loggedAt);
      if (!Number.isFinite(ts) || ts <= 0) throw new Error('记录时间无效');
      loggedAt = Math.round(ts);
    } else if (destDay !== srcDay) {
      const hhmm = beijingDateParts(prev.loggedAt || this.now()).time || '12:00';
      loggedAt = Date.parse(`${destDay}T${hhmm}:00+08:00`) || prev.loggedAt;
    }

    const updated = {
      ...prev,
      mealType: nextMealType,
      summary,
      calories,
      proteinG: Object.hasOwn(patch, 'proteinG') ? roundMealMacro(patch.proteinG) : prev.proteinG,
      carbsG: Object.hasOwn(patch, 'carbsG') ? roundMealMacro(patch.carbsG) : prev.carbsG,
      fatG: Object.hasOwn(patch, 'fatG') ? roundMealMacro(patch.fatG) : prev.fatG,
      items: Array.isArray(patch.items) ? patch.items.slice(0, 12) : prev.items,
      ...(Object.hasOwn(patch, 'source') && patch.source ? { source: String(patch.source).slice(0, 32) } : {}),
      loggedAt
    };
    for (const [k, label] of [['proteinG', '蛋白质'], ['carbsG', '碳水'], ['fatG', '脂肪']]) {
      if (!Number.isFinite(updated[k]) || updated[k] > 2000) throw new Error(`${label}数值无效`);
    }

    if (destDay === srcDay) {
      list[index] = updated;
    } else {
      list.splice(index, 1);
      if (!list.length) delete user.mealLogs[srcDay];
      user.mealLogs[destDay] ||= [];
      user.mealLogs[destDay].push(updated);
    }

    const now = this.now();
    if (appleSynced === true) {
      updated.appleSyncedAt = now;
    } else if (appleSynced === false) {
      delete updated.appleSyncedAt;
    }
    const existingQueue = Array.isArray(user.pendingAppleSync)
      ? user.pendingAppleSync.find(item => String(item.id) === String(updated.id))
      : null;
    let appleSyncItem = null;
    if (appleSynced === true) {
      if (Array.isArray(user.pendingAppleSync)) {
        user.pendingAppleSync = user.pendingAppleSync.filter(item => String(item.id) !== String(updated.id));
      }
    } else if (queueApple || existingQueue) {
      appleSyncItem = buildMealSyncItem(destDay, updated, {
        manualSync: Boolean(queueApple || existingQueue?.manualSync),
        queuedAt: now
      });
      if (appleSyncItem) {
        this.upsertPendingItem(user, appleSyncItem);
      } else {
        user.pendingAppleSync = (user.pendingAppleSync || []).filter(item => String(item.id) !== String(updated.id));
      }
    }

    user.updatedAt = now;
    this.pruneOldData(user);
    this.save();
    return { day: destDay, log: updated, appleSyncItem };
  }

  deleteMealLog(userId, { day, mealId } = {}) {
    const user = this.getUser(userId);
    if (!user) throw new Error('用户档案不存在');
    const validDay = assertValidDayKey(day);
    const list = user.mealLogs?.[validDay];
    const index = Array.isArray(list) ? list.findIndex(item => String(item.id) === String(mealId)) : -1;
    if (index < 0) throw new Error('未找到对应的饮食记录');

    const [removed] = list.splice(index, 1);
    if (!list.length) delete user.mealLogs[validDay];
    if (Array.isArray(user.pendingAppleSync)) {
      user.pendingAppleSync = user.pendingAppleSync.filter(item => String(item.id) !== String(removed.id));
    }
    user.updatedAt = this.now();
    this.save();
    return removed;
  }

  undoLastMealLog(userId, day) {
    const user = this.getUser(userId);
    if (!user || !Array.isArray(user.mealLogs?.[day]) || !user.mealLogs[day].length) return null;
    const removed = user.mealLogs[day].pop();
    if (!user.mealLogs[day].length) delete user.mealLogs[day];
    if (Array.isArray(user.pendingAppleSync)) {
      user.pendingAppleSync = user.pendingAppleSync.filter(item => item.id !== removed.id);
    }
    this.save();
    return removed;
  }

  pullPendingAppleSync(userId, limit) {
    const user = this.getUser(userId);
    if (!user) return [];
    const items = user.pendingAppleSync || [];
    return structuredClone(limit === undefined ? items : items.slice(0, limit));
  }

  enqueueAppleSync(userId, {
    mealIds = [],
    days = [],
    from = '',
    to = '',
    includeMeals = true,
    includeVitals = false,
    onlyUnsynced = false
  } = {}) {
    const user = this.getUser(userId);
    if (!user) throw new Error('用户档案不存在');
    const now = this.now();
    const { items } = collectAppleSyncItems(user, {
      mealIds,
      days,
      from,
      to,
      includeMeals,
      includeVitals,
      onlyUnsynced,
      includeQueueMeta: true,
      now
    });
    for (const item of items) {
      this.upsertPendingItem(user, item);
    }
    this.pruneOldData(user);
    this.save();
    return { queuedCount: items.length, totalPending: (user.pendingAppleSync || []).length };
  }

  buildUnsyncedApplePacket(userId, {
    mealIds = [],
    days = [],
    from = '',
    to = '',
    includeMeals = true,
    includeVitals = true,
    onlyUnsynced = true
  } = {}) {
    const user = this.getUser(userId);
    if (!user) throw new Error('用户档案不存在');
    const now = this.now();
    const { items, counts } = collectAppleSyncItems(user, {
      mealIds,
      days,
      from,
      to,
      includeMeals,
      includeVitals,
      onlyUnsynced,
      includeQueueMeta: false,
      now
    });
    items.sort((a, b) => String(a.day || '').localeCompare(String(b.day || ''))
      || String(a.loggedAtIso || '').localeCompare(String(b.loggedAtIso || '')));
    return {
      version: 1,
      userId: user.userId,
      userName: String(user.userName || user.userId).trim() || user.userId,
      generatedAtIso: formatBeijingIso(now),
      counts,
      items
    };
  }

  removePendingAppleSync(userId, { ids = [], clearAll = false } = {}) {
    const user = this.getUser(userId);
    if (!user) throw new Error('用户档案不存在');
    const before = (user.pendingAppleSync || []).length;
    if (clearAll) {
      user.pendingAppleSync = [];
    } else {
      const removeSet = new Set((Array.isArray(ids) ? ids : []).map(id => String(id)));
      user.pendingAppleSync = (user.pendingAppleSync || []).filter(item => !removeSet.has(String(item.id)));
    }
    const removed = before - user.pendingAppleSync.length;
    if (removed > 0) this.save();
    return { removed, remaining: user.pendingAppleSync.length };
  }

  applyAppleSyncMarks(user, ids, { now = this.now(), removeFromQueue = true } = {}) {
    const markSet = new Set((Array.isArray(ids) ? ids : []).map(id => String(id || '').trim()).filter(Boolean));
    if (!markSet.size) return { removedFromQueue: 0, mealsMarked: 0, vitalsMarked: 0, markedIds: [], changed: false };

    let removedFromQueue = 0;
    if (removeFromQueue && Array.isArray(user.pendingAppleSync)) {
      const before = user.pendingAppleSync.length;
      user.pendingAppleSync = user.pendingAppleSync.filter(item => !markSet.has(String(item.id)));
      removedFromQueue = before - user.pendingAppleSync.length;
    }

    const markedIds = [];
    let mealsMarked = 0;
    let changed = removedFromQueue > 0;
    for (const logs of Object.values(user.mealLogs || {})) {
      if (!Array.isArray(logs)) continue;
      for (const log of logs) {
        if (markSet.has(String(log.id))) {
          if (!(Number(log.appleSyncedAt) > 0)) mealsMarked++;
          log.appleSyncedAt = now;
          markedIds.push(String(log.id));
          changed = true;
        }
      }
    }

    let vitalsMarked = 0;
    const vitalDays = collectVitalDaysMap(user);
    for (const id of markSet) {
      const match = /^vital-(\d{4}-\d{2}-\d{2})$/.exec(id);
      if (!match) continue;
      const day = match[1];
      try {
        assertValidDayKey(day);
      } catch {
        continue;
      }
      if (!vitalDays.has(day) && !user.appleHealth?.days?.[day]) continue;
      user.appleHealth ||= { days: {}, lastSyncAt: 0 };
      const existingDay = user.appleHealth.days[day] || {};
      if (!(Number(existingDay.appleVitalSyncedAt) > 0)) vitalsMarked++;
      user.appleHealth.days[day] = { ...existingDay, appleVitalSyncedAt: now };
      markedIds.push(id);
      changed = true;
    }

    return { removedFromQueue, mealsMarked, vitalsMarked, markedIds, changed };
  }

  markAppleSynced(userId, {
    ids = [],
    days = [],
    from = '',
    to = '',
    includeMeals = true,
    includeVitals = true,
    onlyUnsynced = true,
    removeFromQueue = true
  } = {}) {
    const user = this.getUser(userId);
    if (!user) throw new Error('用户档案不存在');
    const now = this.now();
    const cleanIds = (Array.isArray(ids) ? ids : []).map(id => String(id || '').trim()).filter(Boolean);
    const targetIds = cleanIds.length
      ? cleanIds
      : collectAppleSyncItems(user, {
        days,
        from,
        to,
        includeMeals,
        includeVitals,
        onlyUnsynced,
        includeQueueMeta: false,
        now
      }).items.map(item => item.id);
    const { changed, ...summary } = this.applyAppleSyncMarks(user, targetIds, { now, removeFromQueue });
    if (changed) this.save();
    return {
      ...summary,
      totalPending: (user.pendingAppleSync || []).length
    };
  }

  setAppleSyncStatus(userId, {
    synced,
    ids = [],
    mealIds = [],
    days = [],
    from = '',
    to = '',
    includeMeals = true,
    includeVitals = true,
    onlyUnsynced = false,
    removeFromQueue = true,
    queueWhenUnsynced = false
  } = {}) {
    if (typeof synced !== 'boolean') throw new Error('synced 必须为布尔值');
    const user = this.getUser(userId);
    if (!user) throw new Error('用户档案不存在');
    const now = this.now();

    const explicitIds = [
      ...(Array.isArray(ids) ? ids : []),
      ...(Array.isArray(mealIds) ? mealIds : [])
    ].map(id => String(id || '').trim()).filter(Boolean);

    const targetIds = explicitIds.length
      ? [...new Set(explicitIds)]
      : collectAppleSyncItems(user, {
        days,
        from,
        to,
        includeMeals,
        includeVitals,
        onlyUnsynced: synced ? onlyUnsynced : false,
        includeQueueMeta: false,
        now
      }).items.map(item => item.id);

    if (synced) {
      const { changed, ...summary } = this.applyAppleSyncMarks(user, targetIds, { now, removeFromQueue });
      if (changed) {
        user.updatedAt = now;
        this.save();
      }
      return {
        synced: true,
        ...summary,
        mealsUnmarked: 0,
        vitalsUnmarked: 0,
        queuedCount: 0,
        totalPending: (user.pendingAppleSync || []).length
      };
    }

    const targetSet = new Set(targetIds);
    const updatedIds = [];
    let mealsUnmarked = 0;
    let vitalsUnmarked = 0;
    let queuedCount = 0;
    let removedFromQueue = 0;
    let changed = false;

    if (targetSet.size) {
      for (const [day, logs] of Object.entries(user.mealLogs || {})) {
        if (!Array.isArray(logs)) continue;
        for (const log of logs) {
          const id = String(log?.id || '');
          if (!id || !targetSet.has(id)) continue;
          if (Number(log.appleSyncedAt) > 0) {
            delete log.appleSyncedAt;
            mealsUnmarked++;
            changed = true;
          }
          updatedIds.push(id);
          if (queueWhenUnsynced) {
            const item = buildMealSyncItem(day, log, { manualSync: true, queuedAt: now });
            if (item) {
              this.upsertPendingItem(user, item);
              queuedCount++;
              changed = true;
            }
          }
        }
      }

      const vitalDays = collectVitalDaysMap(user);
      for (const id of targetSet) {
        const match = /^vital-(\d{4}-\d{2}-\d{2})$/.exec(id);
        if (!match) continue;
        const day = match[1];
        try {
          assertValidDayKey(day);
        } catch {
          continue;
        }
        const existingDay = user.appleHealth?.days?.[day];
        const vital = vitalDays.get(day);
        if (!existingDay && !vital) continue;
        if (existingDay && Number(existingDay.appleVitalSyncedAt) > 0) {
          delete existingDay.appleVitalSyncedAt;
          vitalsUnmarked++;
          changed = true;
          const hasMetrics = Object.keys(APPLE_METRIC_RULES).some(k => Number.isFinite(existingDay[k]));
          if (!hasMetrics) delete user.appleHealth.days[day];
        }
        updatedIds.push(id);
        if (queueWhenUnsynced && vital) {
          const item = buildVitalSyncItem(day, vital, { queuedAt: now });
          if (item) {
            this.upsertPendingItem(user, item);
            queuedCount++;
            changed = true;
          }
        }
      }

      if (!queueWhenUnsynced && removeFromQueue && Array.isArray(user.pendingAppleSync)) {
        const before = user.pendingAppleSync.length;
        user.pendingAppleSync = user.pendingAppleSync.filter(item => !targetSet.has(String(item.id)));
        removedFromQueue = before - user.pendingAppleSync.length;
        if (removedFromQueue > 0) changed = true;
      }

      if (changed) {
        user.updatedAt = now;
        this.pruneOldData(user);
        this.save();
      }
    }

    return {
      synced: false,
      removedFromQueue,
      mealsMarked: 0,
      vitalsMarked: 0,
      mealsUnmarked,
      vitalsUnmarked,
      queuedCount,
      markedIds: updatedIds,
      totalPending: (user.pendingAppleSync || []).length
    };
  }

  ackAppleSync(userId, ids) {
    const user = this.getUser(userId);
    if (!user) return 0;
    const now = this.now();
    const { removedFromQueue, changed } = this.applyAppleSyncMarks(user, ids, { now, removeFromQueue: true });
    if (changed) {
      user.appleHealth ||= { days: {}, lastSyncAt: 0 };
      user.appleHealth.lastSyncAt = now;
      this.save();
    }
    return removedFromQueue;
  }

  claimPushSlot(userId, day, slotKey) {
    const user = this.getUser(userId);
    if (!user) return false;
    const key = `${day}|${slotKey}`;
    user.pushedSlots ||= {};
    if (Object.hasOwn(user.pushedSlots, key)) return false;
    user.pushedSlots[key] = this.now();
    this.pruneOldData(user);
    try {
      this.save();
    } catch (error) {
      delete user.pushedSlots[key];
      throw error;
    }
    return true;
  }

  releasePushSlot(userId, day, slotKey) {
    const slots = this.getUser(userId)?.pushedSlots;
    const key = `${day}|${slotKey}`;
    if (!slots || !Object.hasOwn(slots, key)) return;
    const claimedAt = slots[key];
    delete slots[key];
    try {
      this.save();
    } catch (error) {
      slots[key] = claimedAt;
      throw error;
    }
  }

  publicSummary() {
    const today = beijingDateParts(this.now()).day;
    const users = Object.values(this.state.users);
    let withProfile = 0, appleBoundCount = 0, pushEnabledCount = 0, mealsLoggedToday = 0, pushesToday = 0, pendingAppleItems = 0;
    for (const u of users) {
      if (u.profile) withProfile++;
      if (u.appleHealth?.lastSyncAt > 0) appleBoundCount++;
      if (u.profile && u.push?.enabled !== false) pushEnabledCount++;
      mealsLoggedToday += (u.mealLogs?.[today] || []).length;
      pendingAppleItems += (u.pendingAppleSync || []).length;
      pushesToday += Object.entries(u.pushedSlots || {}).filter(([key, at]) =>
        key.endsWith('|watchReport') ? beijingDateParts(at).day === today : key.startsWith(`${today}|`)
      ).length;
    }
    return {
      settings: this.getSettings(),
      timezone: 'Asia/Shanghai',
      stats: {
        userCount: withProfile,
        appleBoundCount,
        pushEnabledCount,
        mealsLoggedToday,
        pushesToday,
        pendingAppleItems
      }
    };
  }
}
