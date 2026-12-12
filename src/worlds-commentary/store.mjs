import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteJson, quarantineCorruptFile, sanitizeJsonValue } from '../security.mjs';

const VALID_QQ = /^\d{5,20}$/;
const VALID_GROUP_ID = /^\d{4,20}$/;

/**
 * 解析会话目标键：群聊沿用纯数字群号（兼容旧数据），私聊使用 `private:<QQ号>`。
 */
export function parseTargetKey(input) {
  const raw = String(input ?? '').trim();
  if (!raw) return null;
  const priv = /^private:(\d{5,20})$/.exec(raw);
  if (priv) {
    return { targetKey: raw, isPrivate: true, targetType: 'private', targetId: priv[1], groupId: '', userId: priv[1] };
  }
  if (VALID_GROUP_ID.test(raw)) {
    return { targetKey: raw, isPrivate: false, targetType: 'group', targetId: raw, groupId: raw, userId: '' };
  }
  return null;
}

export function targetKeyForEvent(event) {
  if (!event || typeof event !== 'object') return '';
  if (event.message_type === 'private') {
    const uid = String(event.user_id ?? '').trim();
    return VALID_QQ.test(uid) ? `private:${uid}` : '';
  }
  if (event.message_type === 'group') {
    const gid = String(event.group_id ?? '').trim();
    return VALID_GROUP_ID.test(gid) ? gid : '';
  }
  return '';
}

export function formatTargetLabel(targetKey) {
  const parsed = parseTargetKey(targetKey);
  if (!parsed) return String(targetKey || '');
  return parsed.isPrivate ? `私聊 ${parsed.userId}` : `群 ${parsed.groupId}`;
}

function assertNotSymlink(filePath) {
  if (existsSync(filePath) && lstatSync(filePath).isSymbolicLink()) {
    throw new Error(`拒绝读写符号链接路径: ${filePath}`);
  }
}

function clampInt(value, fallback, min, max) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

export function defaultWorldsSettings() {
  return {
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
  };
}

export function normalizeAdminQqList(input, { strict = false } = {}) {
  const rawList = Array.isArray(input)
    ? input
    : typeof input === 'string'
      ? input.split(/[\s,，;；]+/)
      : [];
  const seen = new Set();
  const result = [];
  for (const item of rawList) {
    const qq = String(item ?? '').trim();
    if (!qq) continue;
    if (!VALID_QQ.test(qq)) {
      if (strict) throw new Error(`无效的 QQ 号: ${qq}`);
      continue;
    }
    if (seen.has(qq)) continue;
    seen.add(qq);
    result.push(qq);
    if (result.length >= 50) break;
  }
  return result;
}

export function normalizeWorldsSettings(input = {}, base = defaultWorldsSettings(), { strict = false } = {}) {
  const merged = { ...defaultWorldsSettings(), ...base };
  if (!input || typeof input !== 'object') return merged;

  const boolKeys = ['enabled', 'allowGroupAdmins', 'freeChatEnabled', 'tavernToneEnabled', 'autoWatchLive'];
  for (const key of boolKeys) {
    if (Object.hasOwn(input, key)) merged[key] = Boolean(input[key]);
  }
  if (Object.hasOwn(input, 'adminQqs')) {
    merged.adminQqs = normalizeAdminQqList(input.adminQqs, { strict });
  }
  if (Object.hasOwn(input, 'pollIntervalSeconds')) {
    merged.pollIntervalSeconds = clampInt(input.pollIntervalSeconds, merged.pollIntervalSeconds, 10, 120);
  }
  if (Object.hasOwn(input, 'commentaryCooldownSeconds')) {
    merged.commentaryCooldownSeconds = clampInt(input.commentaryCooldownSeconds, merged.commentaryCooldownSeconds, 10, 180);
  }
  if (Object.hasOwn(input, 'idleSummaryMinutes')) {
    merged.idleSummaryMinutes = clampInt(input.idleSummaryMinutes, merged.idleSummaryMinutes, 3, 30);
  }
  if (Object.hasOwn(input, 'freeChatCooldownSeconds')) {
    merged.freeChatCooldownSeconds = clampInt(input.freeChatCooldownSeconds, merged.freeChatCooldownSeconds, 5, 120);
  }
  if (Object.hasOwn(input, 'maxSessionHours')) {
    merged.maxSessionHours = clampInt(input.maxSessionHours, merged.maxSessionHours, 1, 12);
  }
  return merged;
}

function normalizeHighlight(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const text = String(entry.text || '').trim();
  if (!text) return null;
  return {
    at: Number.isFinite(Number(entry.at)) ? Number(entry.at) : Date.now(),
    kind: String(entry.kind || 'commentary').slice(0, 40),
    gameNumber: clampInt(entry.gameNumber, 1, 1, 7),
    clock: String(entry.clock || '').slice(0, 16),
    text: text.slice(0, 400)
  };
}

function normalizeSession(groupId, raw) {
  if (!raw || typeof raw !== 'object') return null;
  const parsed = parseTargetKey(groupId || raw.groupId || raw.targetKey);
  if (!parsed) return null;
  const gid = parsed.targetKey;
  const highlights = Array.isArray(raw.recentHighlights)
    ? raw.recentHighlights.map(normalizeHighlight).filter(Boolean).slice(-15)
    : [];
  const mode = ['waiting', 'live', 'replay', 'ended'].includes(raw.mode) ? raw.mode : 'waiting';
  return {
    groupId: gid,
    targetType: parsed.targetType,
    targetId: parsed.targetId,
    sessionId: typeof raw.sessionId === 'string' && raw.sessionId.trim() ? raw.sessionId.trim().slice(0, 64) : randomUUID(),
    active: Boolean(raw.active),
    mode,
    matchId: String(raw.matchId || '').slice(0, 64),
    matchTitle: String(raw.matchTitle || '').slice(0, 120),
    tournamentName: String(raw.tournamentName || '').slice(0, 120),
    blueCode: String(raw.blueCode || '').slice(0, 16),
    redCode: String(raw.redCode || '').slice(0, 16),
    blueName: String(raw.blueName || '').slice(0, 64),
    redName: String(raw.redName || '').slice(0, 64),
    bestOf: clampInt(raw.bestOf, 5, 1, 7),
    scores: {
      blue: clampInt(raw.scores?.blue, 0, 0, 7),
      red: clampInt(raw.scores?.red, 0, 0, 7)
    },
    scheduledStartTime: String(raw.scheduledStartTime || '').slice(0, 40),
    currentGameId: String(raw.currentGameId || '').slice(0, 64),
    gameNumber: clampInt(raw.gameNumber, 1, 1, 7),
    gameState: String(raw.gameState || 'unstarted').slice(0, 32),
    replayCursorIso: String(raw.replayCursorIso || '').slice(0, 40),
    replayStepSeconds: clampInt(raw.replayStepSeconds, 150, 30, 600),
    replayCooldownOverrideSeconds: clampInt(raw.replayCooldownOverrideSeconds, 0, 0, 180),
    testDurationSeconds: clampInt(raw.testDurationSeconds, 0, 0, 3600),
    commentaryCount: clampInt(raw.commentaryCount, highlights.length, 0, 100_000),
    paused: Boolean(raw.paused),
    startedByQq: String(raw.startedByQq || '').slice(0, 24),
    startedByName: String(raw.startedByName || '').slice(0, 64),
    startedAt: Number.isFinite(Number(raw.startedAt)) ? Number(raw.startedAt) : Date.now(),
    expiresAt: Number.isFinite(Number(raw.expiresAt)) ? Number(raw.expiresAt) : Date.now() + 6 * 3600_000,
    endedAt: Number.isFinite(Number(raw.endedAt)) ? Number(raw.endedAt) : 0,
    lastPollAt: Number.isFinite(Number(raw.lastPollAt)) ? Number(raw.lastPollAt) : 0,
    lastCommentaryAt: Number.isFinite(Number(raw.lastCommentaryAt)) ? Number(raw.lastCommentaryAt) : 0,
    lastFreeChatAt: Number.isFinite(Number(raw.lastFreeChatAt)) ? Number(raw.lastFreeChatAt) : 0,
    lastFrameTime: String(raw.lastFrameTime || '').slice(0, 40),
    lastSnapshot: raw.lastSnapshot && typeof raw.lastSnapshot === 'object' ? sanitizeJsonValue(raw.lastSnapshot) : null,
    tracker: raw.tracker && typeof raw.tracker === 'object' ? sanitizeJsonValue(raw.tracker) : {},
    recentHighlights: highlights
  };
}

/**
 * 持久化世界赛解说插件配置、管理员 QQ 名单与各群实时会话状态。
 */
export class WorldsCommentaryStore {
  constructor(dataDir) {
    this.dir = join(dataDir, 'worlds-commentary');
    this.file = join(this.dir, 'state.json');
    this.state = {
      settings: defaultWorldsSettings(),
      sessions: {},
      stats: {
        commentarySent: 0,
        freeChatReplies: 0,
        freeChatSilent: 0
      }
    };
    this.load();
  }

  ensureDir() {
    if (!existsSync(this.dir)) {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    }
    assertNotSymlink(this.dir);
    assertNotSymlink(this.file);
  }

  load() {
    this.ensureDir();
    if (!existsSync(this.file)) return;
    try {
      const parsed = sanitizeJsonValue(JSON.parse(readFileSync(this.file, 'utf8')));
      if (!parsed || typeof parsed !== 'object') return;
      this.state.settings = normalizeWorldsSettings(parsed.settings || {}, defaultWorldsSettings());
      const sessions = {};
      for (const [groupId, rawSession] of Object.entries(parsed.sessions || {})) {
        const normalized = normalizeSession(groupId, rawSession);
        if (normalized) sessions[normalized.groupId] = normalized;
      }
      this.state.sessions = sessions;
      this.state.stats = {
        commentarySent: clampInt(parsed.stats?.commentarySent, 0, 0, 10_000_000),
        freeChatReplies: clampInt(parsed.stats?.freeChatReplies, 0, 0, 10_000_000),
        freeChatSilent: clampInt(parsed.stats?.freeChatSilent, 0, 0, 10_000_000)
      };
    } catch {
      quarantineCorruptFile(this.file);
      this.state = {
        settings: defaultWorldsSettings(),
        sessions: {},
        stats: { commentarySent: 0, freeChatReplies: 0, freeChatSilent: 0 }
      };
    }
  }

  save() {
    this.ensureDir();
    atomicWriteJson(this.file, this.state);
  }

  getSettings() {
    return { ...this.state.settings, adminQqs: [...this.state.settings.adminQqs] };
  }

  updateSettings(input = {}) {
    this.state.settings = normalizeWorldsSettings(input, this.state.settings, { strict: true });
    this.save();
    return this.getSettings();
  }

  addAdminQq(qq) {
    const clean = String(qq ?? '').trim();
    if (!VALID_QQ.test(clean)) throw new Error('请输入 5–20 位纯数字 QQ 号');
    const next = normalizeAdminQqList([...this.state.settings.adminQqs, clean], { strict: true });
    this.state.settings.adminQqs = next;
    this.save();
    return [...next];
  }

  removeAdminQq(qq) {
    const clean = String(qq ?? '').trim();
    const next = this.state.settings.adminQqs.filter(item => item !== clean);
    this.state.settings.adminQqs = next;
    this.save();
    return [...next];
  }

  isConfiguredAdmin(userId) {
    const clean = String(userId ?? '').trim();
    return Boolean(clean && this.state.settings.adminQqs.includes(clean));
  }

  getSession(groupId) {
    const gid = String(groupId || '').trim();
    return gid ? this.state.sessions[gid] || null : null;
  }

  listSessions({ activeOnly = false } = {}) {
    const list = Object.values(this.state.sessions);
    return (activeOnly ? list.filter(item => item.active) : list)
      .sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
  }

  upsertSession(groupId, patch = {}) {
    const parsed = parseTargetKey(groupId);
    if (!parsed) throw new Error(`无效会话目标: ${groupId}`);
    const gid = parsed.targetKey;
    const existing = this.state.sessions[gid] || {};
    const next = normalizeSession(gid, { ...existing, ...patch, groupId: gid });
    this.state.sessions[gid] = next;
    this.save();
    return next;
  }

  appendHighlight(groupId, highlight) {
    const session = this.getSession(groupId);
    if (!session) return null;
    const item = normalizeHighlight(highlight);
    if (!item) return session;
    session.recentHighlights = [...session.recentHighlights, item].slice(-15);
    session.commentaryCount = clampInt((session.commentaryCount || 0) + 1, 1, 0, 100_000);
    this.save();
    return session;
  }

  deactivateSession(groupId, reasonMode = 'ended') {
    const session = this.getSession(groupId);
    if (!session) return null;
    session.active = false;
    if (reasonMode) session.mode = reasonMode;
    session.endedAt = Date.now();
    this.save();
    return session;
  }

  recordStat(key, delta = 1) {
    if (!Object.hasOwn(this.state.stats, key)) return;
    this.state.stats[key] = Math.max(0, (this.state.stats[key] || 0) + delta);
    this.save();
  }

  snapshot() {
    const sessions = this.listSessions();
    return {
      settings: this.getSettings(),
      stats: {
        ...this.state.stats,
        adminCount: this.state.settings.adminQqs.length,
        activeSessionCount: sessions.filter(item => item.active).length,
        totalSessionCount: sessions.length
      },
      sessions: sessions.map(item => ({
        groupId: item.groupId,
        targetType: item.targetType,
        targetId: item.targetId,
        sessionId: item.sessionId,
        active: item.active,
        mode: item.mode,
        matchId: item.matchId,
        matchTitle: item.matchTitle,
        tournamentName: item.tournamentName,
        blueCode: item.blueCode,
        redCode: item.redCode,
        bestOf: item.bestOf,
        scores: { ...item.scores },
        scheduledStartTime: item.scheduledStartTime,
        currentGameId: item.currentGameId,
        gameNumber: item.gameNumber,
        gameState: item.gameState,
        testDurationSeconds: item.testDurationSeconds,
        commentaryCount: item.commentaryCount,
        paused: item.paused,
        startedByQq: item.startedByQq,
        startedByName: item.startedByName,
        startedAt: item.startedAt,
        expiresAt: item.expiresAt,
        endedAt: item.endedAt,
        lastPollAt: item.lastPollAt,
        lastCommentaryAt: item.lastCommentaryAt,
        lastFreeChatAt: item.lastFreeChatAt,
        lastSnapshot: item.lastSnapshot,
        recentHighlights: item.recentHighlights.slice(-6)
      }))
    };
  }
}
