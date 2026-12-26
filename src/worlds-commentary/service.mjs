import { randomUUID } from 'node:crypto';
import { PromptAssembler } from '../tavern/prompt-assembler.mjs';
import {
  alignIsoTo10s,
  diffTelemetryFrames,
  formatSnapshotSummary,
  normalizeTelemetrySnapshot
} from './lolesports.mjs';
import { parseTargetKey } from './store.mjs';
import { cleanGroupReply } from '../reply.mjs';

const FILLER_NOISE_RE = /^(?:6+|1+|233+|哈哈+|呵呵+|嘿嘿+|草+|xs+|awsl|nb|牛逼?|确实|对对对|\+1|\?+|？+|!+|！+|\.{2,}|。+)$/i;

function extractSegments(message) {
  if (Array.isArray(message)) return message;
  if (typeof message === 'string') return [{ type: 'text', data: { text: message } }];
  return [];
}

function extractPlainText(segments) {
  return segments
    .filter(s => s?.type === 'text')
    .map(s => String(s.data?.text || ''))
    .join('')
    .trim();
}

function sanitizeCommentaryReply(text) {
  return String(text || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/\r\n/g, '\n')
    .trim()
    .slice(0, 600);
}

function formatBeijingTime(iso) {
  const ms = Date.parse(String(iso || ''));
  if (!Number.isFinite(ms)) return '待定';
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).format(new Date(ms));
}

function matchesQuery(match, query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return true;
  const hay = [
    match.matchId,
    match.blueCode,
    match.redCode,
    match.blueName,
    match.redName,
    match.blockName,
    match.tournamentName
  ].join(' ').toLowerCase();
  return hay.includes(q);
}

/**
 * 世界赛实时解说服务：负责赛程追踪、遥测帧 Diff、酒馆语气生成与群聊免 @ 接话守卫。
 */
export class WorldsCommentaryService {
  constructor({ store, lolesports, bot, configStore, tavernManager = null } = {}) {
    this.store = store;
    this.lolesports = lolesports;
    this.bot = bot;
    this.configStore = configStore;
    this.tavernManager = tavernManager;
    this.timer = null;
    this.inFlight = new Set();
    this.overviewCache = { fetchedAt: 0, data: null };
    this.closed = false;
  }

  start(withAccountTask = task => task()) {
    if (this.timer || this.closed) return;
    this.timer = setInterval(() => {
      void withAccountTask(() => this.tick());
    }, 5000);
    this.timer.unref?.();
  }

  close() {
    this.closed = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  isTargetUsable(targetKey) {
    const parsed = parseTargetKey(targetKey);
    const cfg = this.configStore?.config;
    if (!parsed || !cfg || !cfg.enabled) return false;
    if (parsed.isPrivate) {
      return Array.isArray(cfg.allowedPrivateUsers) && cfg.allowedPrivateUsers.includes(parsed.userId);
    }
    const list = Array.isArray(cfg.allowedGroups) ? cfg.allowedGroups : [];
    const rule = list.find(item => String(typeof item === 'string' ? item : item?.id || '').trim() === parsed.groupId);
    if (!rule) return false;
    return typeof rule === 'string' ? true : rule.ds !== false;
  }

  isGroupUsable(groupId) {
    return this.isTargetUsable(groupId);
  }

  async sendTargetMessage(targetKey, text) {
    const parsed = parseTargetKey(targetKey);
    const cleanText = cleanGroupReply(text);
    if (!parsed || !this.bot?.onebot || !cleanText) return null;
    if (parsed.isPrivate) {
      return this.bot.onebot('send_private_msg', {
        user_id: parsed.userId,
        message: [{ type: 'text', data: { text: cleanText } }]
      }, this.configStore?.config, 10);
    }
    return this.bot.onebot('send_group_msg', {
      group_id: parsed.groupId,
      message: [{ type: 'text', data: { text: cleanText } }]
    }, this.configStore?.config, 10);
  }

  async getOverview({ force = false } = {}) {
    const now = Date.now();
    if (!force && this.overviewCache.data && now - this.overviewCache.fetchedAt < 20_000) {
      return this.overviewCache.data;
    }
    const data = await this.lolesports.discoverWorldsOverview();
    this.overviewCache = { fetchedAt: now, data };
    return data;
  }

  async startSession({ groupId, targetKey, mode = 'live', query = '', actor = {}, durationSeconds = 0 } = {}) {
    const rawTarget = String(targetKey || groupId || '').trim();
    const parsed = parseTargetKey(rawTarget);
    if (!parsed) throw new Error('缺少有效会话目标（群号或 private:<QQ号>）');
    const gid = parsed.targetKey;
    const settings = this.store.getSettings();
    if (!settings.enabled) throw new Error('世界赛实时解说插件已关闭，请先在控制台启用');

    const rawDuration = Number(durationSeconds);
    const testDurationSeconds = Number.isFinite(rawDuration) && rawDuration > 0
      ? Math.max(30, Math.min(3600, Math.round(rawDuration)))
      : 0;
    const compactTest = testDurationSeconds > 0 && testDurationSeconds <= 300;
    const sessionDurationMs = testDurationSeconds > 0
      ? testDurationSeconds * 1000
      : settings.maxSessionHours * 3600_000;

    const overview = await this.getOverview({ force: true });
    const reqMode = mode === 'replay' ? 'replay' : 'live';

    if (reqMode === 'replay') {
      const pool = overview.completed || [];
      const picked = pool.find(item => matchesQuery(item, query)) || (query ? null : pool[0]);
      if (!picked) {
        throw new Error(query ? `未找到匹配「${query}」的已完成世界赛回放` : '暂未查询到近期已完成的世界赛回放场次');
      }
      const detail = (await this.lolesports.getEventDetails(picked.matchId).catch(() => null)) || picked;
      const games = detail.games?.length ? detail.games : picked.games || [];
      const game = games.find(g => g.state === 'completed' || g.state === 'finished') || games[0];
      if (!game?.id) throw new Error('所选世界赛场次缺少可用的对局遥测 ID');

      const openingWindow = await this.lolesports.getWindow(game.id);
      const firstTs = openingWindow?.frames?.[0]?.rfc460Timestamp || '';
      const firstMs = Date.parse(firstTs) || 0;
      const now = Date.now();
      const session = this.store.upsertSession(gid, {
        sessionId: randomUUID(),
        active: true,
        mode: 'replay',
        matchId: detail.matchId,
        matchTitle: `${detail.blueCode} vs ${detail.redCode}`,
        tournamentName: detail.tournamentName || '全球总决赛',
        blueCode: detail.blueCode,
        redCode: detail.redCode,
        blueName: detail.blueName,
        redName: detail.redName,
        bestOf: detail.bestOf || 5,
        scores: detail.scores || { blue: 0, red: 0 },
        scheduledStartTime: detail.startTime || '',
        currentGameId: game.id,
        gameNumber: game.number || 1,
        gameState: 'in_game',
        replayCursorIso: firstTs ? alignIsoTo10s(firstMs) : '',
        replayStepSeconds: compactTest ? 240 : 150,
        replayCooldownOverrideSeconds: compactTest ? 8 : 0,
        testDurationSeconds,
        commentaryCount: 0,
        startedByQq: String(actor.userId || ''),
        startedByName: String(actor.userName || ''),
        startedAt: now,
        expiresAt: now + sessionDurationMs,
        endedAt: 0,
        lastPollAt: 0,
        lastCommentaryAt: 0,
        lastFreeChatAt: 0,
        lastSnapshot: null,
        tracker: { gameId: game.id, gameStartMs: firstMs, emptySteps: 0 },
        recentHighlights: []
      });
      return { session, match: detail };
    }

    const livePool = overview.live || [];
    const liveMatch = livePool.find(item => matchesQuery(item, query)) || (query ? null : livePool[0]);
    if (liveMatch) {
      const detail = (await this.lolesports.getEventDetails(liveMatch.matchId).catch(() => null)) || liveMatch;
      const games = detail.games?.length ? detail.games : [];
      const activeGame = games.find(g => g.state === 'inProgress') || games.find(g => g.state !== 'completed') || games[0];
      const now = Date.now();
      let gameStartMs = 0;
      if (activeGame?.id) {
        const opening = await this.lolesports.getWindow(activeGame.id).catch(() => null);
        gameStartMs = Date.parse(opening?.frames?.[0]?.rfc460Timestamp || '') || 0;
      }
      const session = this.store.upsertSession(gid, {
        sessionId: randomUUID(),
        active: true,
        mode: 'live',
        matchId: detail.matchId,
        matchTitle: `${detail.blueCode} vs ${detail.redCode}`,
        tournamentName: detail.tournamentName || '全球总决赛',
        blueCode: detail.blueCode,
        redCode: detail.redCode,
        blueName: detail.blueName,
        redName: detail.redName,
        bestOf: detail.bestOf || 5,
        scores: detail.scores || { blue: 0, red: 0 },
        scheduledStartTime: detail.startTime || '',
        currentGameId: activeGame?.id || '',
        gameNumber: activeGame?.number || 1,
        gameState: activeGame ? 'in_game' : 'unstarted',
        replayCooldownOverrideSeconds: 0,
        testDurationSeconds,
        commentaryCount: 0,
        startedByQq: String(actor.userId || ''),
        startedByName: String(actor.userName || ''),
        startedAt: now,
        expiresAt: now + sessionDurationMs,
        endedAt: 0,
        lastPollAt: 0,
        lastCommentaryAt: 0,
        lastFreeChatAt: 0,
        lastSnapshot: null,
        tracker: { gameId: activeGame?.id || '', gameStartMs },
        recentHighlights: []
      });
      return { session, match: detail };
    }

    if (!settings.autoWatchLive) {
      throw new Error('当前没有正在进行的世界赛直播（可在设置开启「赛前自动守候」，或发送 /解说 回放 试播近期比赛）');
    }

    const upcomingPool = overview.upcoming || [];
    const nextMatch = upcomingPool.find(item => matchesQuery(item, query)) || (query ? null : upcomingPool[0]);
    if (!nextMatch) {
      throw new Error(query ? `当前未找到匹配「${query}」的直播或待开赛世界赛；可改用 /解说 回放 试播` : '当前没有进行中或近期将开赛的世界赛；可发送 /解说 回放 试播近期已完结场次');
    }

    const now = Date.now();
    const session = this.store.upsertSession(gid, {
      sessionId: randomUUID(),
      active: true,
      mode: 'waiting',
      matchId: nextMatch.matchId,
      matchTitle: `${nextMatch.blueCode} vs ${nextMatch.redCode}`,
      tournamentName: nextMatch.tournamentName || '全球总决赛',
      blueCode: nextMatch.blueCode,
      redCode: nextMatch.redCode,
      blueName: nextMatch.blueName,
      redName: nextMatch.redName,
      bestOf: nextMatch.bestOf || 5,
      scores: nextMatch.scores || { blue: 0, red: 0 },
      scheduledStartTime: nextMatch.startTime || '',
      currentGameId: '',
      gameNumber: 1,
      gameState: 'unstarted',
      replayCooldownOverrideSeconds: 0,
      testDurationSeconds,
      commentaryCount: 0,
      startedByQq: String(actor.userId || ''),
      startedByName: String(actor.userName || ''),
      startedAt: now,
      expiresAt: now + sessionDurationMs,
      endedAt: 0,
      lastPollAt: 0,
      lastCommentaryAt: 0,
      lastFreeChatAt: 0,
      lastSnapshot: null,
      tracker: {},
      recentHighlights: []
    });
    return { session, match: nextMatch };
  }

  async stopSession(groupId, { reason = 'manual', notifyGroup = false } = {}) {
    const gid = String(groupId || '').trim();
    const session = this.store.getSession(gid);
    if (!session || !session.active) return null;
    const sentCount = Number(session.commentaryCount ?? session.recentHighlights?.length ?? 0);
    const deactivated = this.store.deactivateSession(gid, 'ended');
    if (notifyGroup && this.bot?.onebot && this.isTargetUsable(gid)) {
      const parsed = parseTargetKey(gid);
      let msg;
      if (reason === 'test_finished') {
        msg = `【${session.testDurationSeconds || 120} 秒世界赛回放测试结束】「${session.matchTitle || '世界赛'}」第 ${session.gameNumber || 1} 局共播报 ${sentCount} 条解说，${parsed?.isPrivate ? '私聊测试已自动收工。' : '测试已自动收工，已恢复需要 @ 我才回复~'}`;
      } else if (reason === 'expired') {
        msg = parsed?.isPrivate
          ? '本次世界赛私聊解说守候已达到最大时长限制并自动收工。'
          : '本次世界赛解说守候已达到最大时长限制并自动收工，已恢复需要 @ 我才回复~';
      } else {
        msg = parsed?.isPrivate
          ? '世界赛私聊解说已关闭。'
          : '世界赛实时解说已关闭，已恢复需要 @ 我才回复。';
      }
      try {
        await this.sendTargetMessage(gid, msg);
      } catch {}
    }
    return deactivated;
  }

  async deactivateDisabledGroups() {
    for (const session of this.store.listSessions({ activeOnly: true })) {
      if (!this.isTargetUsable(session.groupId)) {
        this.store.deactivateSession(session.groupId, 'ended');
      }
    }
  }

  async deactivateDisabledTargets() {
    return this.deactivateDisabledGroups();
  }

  async tick({ force = false } = {}) {
    if (this.closed) return;
    const settings = this.store.getSettings();
    const activeSessions = this.store.listSessions({ activeOnly: true });
    if (!activeSessions.length) return;
    if (!settings.enabled) {
      for (const s of activeSessions) this.store.deactivateSession(s.groupId, 'ended');
      return;
    }
    await Promise.allSettled(activeSessions.map(s => this.pollGroup(s.groupId, { force })));
  }

  async pollGroup(groupId, { force = false } = {}) {
    const gid = String(groupId || '').trim();
    if (!gid || this.inFlight.has(gid) || this.closed) return null;
    const session = this.store.getSession(gid);
    const settings = this.store.getSettings();
    if (!session || !session.active) return null;

    if (!settings.enabled || !this.isTargetUsable(gid)) {
      return this.store.deactivateSession(gid, 'ended');
    }

    const now = Date.now();
    if (now >= (session.expiresAt || 0)) {
      const reason = session.testDurationSeconds > 0 ? 'test_finished' : 'expired';
      return this.stopSession(gid, { reason, notifyGroup: true });
    }

    const basePollSec = session.testDurationSeconds > 0 && session.testDurationSeconds <= 300
      ? Math.min(settings.pollIntervalSeconds, 15)
      : settings.pollIntervalSeconds;
    const intervalMs = session.mode === 'waiting'
      ? Math.max(basePollSec, 30) * 1000
      : basePollSec * 1000;
    if (!force && session.lastPollAt && now - session.lastPollAt < intervalMs) {
      return null;
    }

    const parsed = parseTargetKey(gid);
    this.inFlight.add(gid);
    try {
      if (session.mode === 'waiting') return await this.pollWaitingSession(session, settings);
      if (session.mode === 'replay') return await this.pollReplaySession(session, settings);
      return await this.pollLiveSession(session, settings);
    } catch (error) {
      const targetFields = parsed?.isPrivate
        ? { source: 'worlds_commentary', messageType: 'private', user: parsed.userId }
        : { source: 'worlds_commentary', group: gid };
      this.bot?.log?.('warn', `世界赛解说轮询异常（${parsed?.isPrivate ? `私聊 ${parsed.userId}` : `群 ${gid}`}）：${error.message}`, targetFields);
      this.store.upsertSession(gid, { lastPollAt: Date.now() });
      return null;
    } finally {
      this.inFlight.delete(gid);
    }
  }

  async pollWaitingSession(session, settings) {
    const gid = session.groupId;
    const liveList = await this.lolesports.getLiveMatches().catch(() => []);
    const matched = session.matchId
      ? liveList.find(m => m.matchId === session.matchId)
      : liveList.find(m => m.leagueSlug === 'worlds');

    if (!matched) {
      const detail = session.matchId ? await this.lolesports.getEventDetails(session.matchId).catch(() => null) : null;
      if (detail?.state === 'inProgress' || detail?.games?.some(game => game.state === 'inProgress')) {
        return this.transitionWaitingToLive(session, detail, settings);
      }
      this.store.upsertSession(gid, { lastPollAt: Date.now() });
      return null;
    }
    const detail = (await this.lolesports.getEventDetails(matched.matchId).catch(() => null)) || matched;
    return this.transitionWaitingToLive(session, detail, settings);
  }

  async transitionWaitingToLive(session, detail, settings) {
    const games = detail.games || [];
    const activeGame = games.find(g => g.state === 'inProgress') || games.find(g => g.state !== 'completed') || games[0];
    let gameStartMs = 0;
    if (activeGame?.id) {
      const opening = await this.lolesports.getWindow(activeGame.id).catch(() => null);
      gameStartMs = Date.parse(opening?.frames?.[0]?.rfc460Timestamp || '') || 0;
    }
    const updated = this.store.upsertSession(session.groupId, {
      mode: 'live',
      matchId: detail.matchId,
      matchTitle: `${detail.blueCode} vs ${detail.redCode}`,
      blueCode: detail.blueCode,
      redCode: detail.redCode,
      blueName: detail.blueName,
      redName: detail.redName,
      bestOf: detail.bestOf || 5,
      scores: detail.scores || { blue: 0, red: 0 },
      currentGameId: activeGame?.id || '',
      gameNumber: activeGame?.number || 1,
      gameState: activeGame ? 'in_game' : 'unstarted',
      lastPollAt: Date.now(),
      tracker: { gameId: activeGame?.id || '', gameStartMs }
    });
    await this.emitCommentary(updated, updated.lastSnapshot, [{
      kind: 'match_live',
      priority: 95,
      headline: `${detail.blueCode} vs ${detail.redCode} 正式开赛！`,
      detail: `大家等的世界赛 BO${detail.bestOf || 5}「${detail.blueCode} 对阵 ${detail.redCode}」已经进入赛场画面，准备迎接第 1 局 BP 与对线！`
    }], settings, { forceSpeak: true });
    return updated;
  }

  async pollLiveSession(session, settings) {
    const gid = session.groupId;
    const detail = session.matchId ? await this.lolesports.getEventDetails(session.matchId).catch(() => null) : null;
    const scores = detail?.scores || session.scores;
    const bestOf = detail?.bestOf || session.bestOf || 5;

    let currentGameId = session.currentGameId;
    let gameNumber = session.gameNumber || 1;
    let tracker = session.tracker || {};

    if (detail?.games?.length) {
      const inProgress = detail.games.find(g => g.state === 'inProgress');
      if (inProgress && inProgress.id !== currentGameId) {
        currentGameId = inProgress.id;
        gameNumber = inProgress.number || gameNumber + 1;
        const opening = await this.lolesports.getWindow(currentGameId).catch(() => null);
        const gameStartMs = Date.parse(opening?.frames?.[0]?.rfc460Timestamp || '') || 0;
        tracker = { gameId: currentGameId, gameStartMs };
      } else if (!currentGameId && detail.state !== 'completed') {
        const nextGame = detail.games.find(g => g.state !== 'completed' && g.state !== 'finished') || detail.games[0];
        if (nextGame?.id && nextGame.state !== 'unstarted') {
          currentGameId = nextGame.id;
          gameNumber = nextGame.number || 1;
          tracker = { gameId: currentGameId, gameStartMs: 0 };
        }
      }
    }

    if (!currentGameId) {
      if (detail?.state === 'completed') {
        await this.emitCommentary(session, session.lastSnapshot, [{
          kind: 'series_end',
          priority: 100,
          headline: `BO${bestOf} 系列赛全胜收官！`,
          detail: `最终比分 ${session.blueCode} ${scores.blue}:${scores.red} ${session.redCode}。`
        }], settings, { forceSpeak: true });
        return this.stopSession(gid, { reason: 'ended', notifyGroup: false });
      }
      this.store.upsertSession(gid, { scores, bestOf, lastPollAt: Date.now() });
      return null;
    }

    if (!tracker.gameStartMs) {
      const opening = await this.lolesports.getWindow(currentGameId).catch(() => null);
      const startMs = Date.parse(opening?.frames?.[0]?.rfc460Timestamp || '') || 0;
      if (startMs) tracker = { ...tracker, gameStartMs: startMs };
    }

    // The live feed trails wall time: allow 60s rather than requesting future
    // telemetry. If still unavailable, fall back instead of stalling every poll.
    let window = await this.lolesports.getWindow(currentGameId, {
      startingTime: alignIsoTo10s(Date.now() - 60_000)
    }).catch(error => {
      if (error.status === 400) return null;
      throw error;
    });
    if (!window?.frames?.length) window = await this.lolesports.getWindow(currentGameId);

    const latestFrame = window?.frames?.[window.frames.length - 1];
    if (!latestFrame) {
      this.store.upsertSession(gid, { scores, bestOf, currentGameId, gameNumber, tracker, lastPollAt: Date.now() });
      return null;
    }

    const snapshot = normalizeTelemetrySnapshot(window.gameMetadata, latestFrame, {
      blueCode: session.blueCode,
      redCode: session.redCode,
      gameNumber,
      gameStartMs: tracker.gameStartMs || 0
    });
    const { nextTracker, events } = diffTelemetryFrames(tracker, snapshot, { scores, bestOf });

    const nextPatch = {
      scores,
      bestOf,
      currentGameId,
      gameNumber,
      gameState: snapshot.gameState,
      paused: snapshot.gameState === 'paused',
      lastFrameTime: snapshot.timestamp,
      lastSnapshot: snapshot,
      tracker: nextTracker,
      lastPollAt: Date.now()
    };
    const updated = this.store.upsertSession(gid, nextPatch);

    await this.maybeTriggerCommentary(updated, snapshot, events, settings);

    if (snapshot.gameState === 'finished') {
      const refreshedDetail = await this.lolesports.getEventDetails(session.matchId).catch(() => detail);
      if (refreshedDetail?.state === 'completed') {
        await this.emitCommentary(updated, snapshot, [{
          kind: 'series_end',
          priority: 100,
          headline: `系列赛完结！${updated.blueCode} ${refreshedDetail.scores.blue}:${refreshedDetail.scores.red} ${updated.redCode}`,
          detail: `整场 BO${bestOf} 正式收官！聊聊最终胜者表现和整场印象最深的一波吧。`
        }], settings, { forceSpeak: true });
        await this.stopSession(gid, { reason: 'ended', notifyGroup: false });
      } else {
        this.store.upsertSession(gid, { currentGameId: '', gameState: 'waiting_next_game' });
      }
    }
    return updated;
  }

  async pollReplaySession(session, settings) {
    const gid = session.groupId;
    const gameId = session.currentGameId;
    if (!gameId) return this.stopSession(gid, { reason: 'ended', notifyGroup: false });

    const tracker = session.tracker || {};
    const window = await this.lolesports.getWindow(gameId, {
      startingTime: session.replayCursorIso || ''
    });

    const latestFrame = window?.frames?.[window.frames.length - 1];
    if (!latestFrame) {
      const emptySteps = Number(tracker.emptySteps || 0) + 1;
      if (emptySteps >= 3 || !session.replayCursorIso) {
        await this.stopSession(gid, { reason: 'ended', notifyGroup: true });
        return null;
      }
      const nextCursor = alignIsoTo10s((Date.parse(session.replayCursorIso) || Date.now()) + (session.replayStepSeconds || 150) * 1000);
      this.store.upsertSession(gid, {
        replayCursorIso: nextCursor,
        lastPollAt: Date.now(),
        tracker: { ...tracker, emptySteps }
      });
      return null;
    }

    const frameMs = Date.parse(latestFrame.rfc460Timestamp || '') || Date.now();
    const gameStartMs = Number(tracker.gameStartMs || 0) || frameMs;
    const snapshot = normalizeTelemetrySnapshot(window.gameMetadata, latestFrame, {
      blueCode: session.blueCode,
      redCode: session.redCode,
      gameNumber: session.gameNumber || 1,
      gameStartMs
    });
    const { nextTracker, events } = diffTelemetryFrames(tracker, snapshot, {
      scores: session.scores,
      bestOf: session.bestOf || 5
    });

    const nextCursor = alignIsoTo10s(frameMs + (session.replayStepSeconds || 150) * 1000);
    const updated = this.store.upsertSession(gid, {
      gameState: snapshot.gameState,
      paused: snapshot.gameState === 'paused',
      replayCursorIso: nextCursor,
      lastFrameTime: snapshot.timestamp,
      lastSnapshot: snapshot,
      tracker: { ...nextTracker, gameStartMs, emptySteps: 0 },
      lastPollAt: Date.now()
    });

    await this.maybeTriggerCommentary(updated, snapshot, events, settings);

    if (snapshot.gameState === 'finished') {
      const parsed = parseTargetKey(gid);
      const endMsg = parsed?.isPrivate
        ? `【回放试播结束】本场「${updated.blueCode} vs ${updated.redCode}」第 ${updated.gameNumber} 局遥测演练已播完，私聊测试自动收工。`
        : `【回放试播结束】本场「${updated.blueCode} vs ${updated.redCode}」第 ${updated.gameNumber} 局遥测演练已播完，群聊已恢复常规 @ 提问模式。`;
      try {
        await this.sendTargetMessage(gid, endMsg);
      } catch {}
      this.store.deactivateSession(gid, 'ended');
    }
    return updated;
  }

  async maybeTriggerCommentary(session, snapshot, events, settings) {
    const now = Date.now();
    const sinceLast = now - (session.lastCommentaryAt || 0);
    const effectiveCooldownSec = session.replayCooldownOverrideSeconds > 0
      ? Math.min(settings.commentaryCooldownSeconds, session.replayCooldownOverrideSeconds)
      : settings.commentaryCooldownSeconds;
    const cooldownMs = effectiveCooldownSec * 1000;
    const idleMs = session.testDurationSeconds > 0 && session.testDurationSeconds <= 300
      ? Math.min(settings.idleSummaryMinutes * 60_000, 35_000)
      : settings.idleSummaryMinutes * 60_000;
    const topPriority = events[0]?.priority || 0;

    if (events.length > 0 && (topPriority >= 90 && sinceLast >= 6000 || sinceLast >= cooldownMs)) {
      await this.emitCommentary(session, snapshot, events, settings);
      return true;
    }

    if (snapshot?.gameState === 'in_game' && session.lastCommentaryAt > 0 && sinceLast >= idleMs) {
      await this.emitCommentary(session, snapshot, [{
        kind: 'periodic_recap',
        priority: 50,
        headline: '阶段局势点评',
        detail: '双方暂未爆发大规模团战，请结合当前补刀、经济差与后续龙团资源节奏聊两句局势走向。'
      }], settings);
      return true;
    }
    return false;
  }

  async emitCommentary(session, snapshot, events, settings, { forceSpeak = false } = {}) {
    if (!this.bot?.askAuxModel || !this.bot?.onebot) return null;
    if (!forceSpeak && !this.isTargetUsable(session.groupId)) return null;

    const parsed = parseTargetKey(session.groupId);
    const isPrivate = Boolean(parsed?.isPrivate);
    const scope = isPrivate
      ? { isPrivate: true, userId: parsed.userId }
      : { isPrivate: false, groupId: session.groupId };
    const useTavern = settings.tavernToneEnabled !== false && Boolean(this.tavernManager);
    const tavernChar = useTavern ? this.tavernManager.getActiveCharacter(scope) : null;
    const emotionMode = this.tavernManager?.state?.emotionScopeMode || 'group';
    const emotionState = (tavernChar && this.tavernManager?.emotions)
      ? this.tavernManager.emotions.get(tavernChar.id, scope, emotionMode)
      : null;

    const matchSummary = formatSnapshotSummary(snapshot, session);
    const messages = PromptAssembler.assembleMatchCommentaryMessages({
      card: tavernChar,
      emotionState,
      matchSummary,
      recentHighlights: session.recentHighlights || [],
      events,
      mode: session.mode,
      triggerReason: events[0]?.headline || ''
    });

    const raw = await this.bot.askAuxModel({
      event: isPrivate
        ? { message_type: 'private', user_id: parsed.userId }
        : { message_type: 'group', group_id: session.groupId, user_id: '0' },
      purpose: 'worlds_commentary',
      modelPurpose: 'chat',
      maxTokens: 320,
      thinkingEnabled: false,
      messages
    });

    const extracted = PromptAssembler.extractEmotionUpdate(raw);
    const liveSettings = this.store.getSettings();
    const latestSession = this.store.getSession(session.groupId);
    if (this.closed || !liveSettings.enabled || !latestSession || !latestSession.active || latestSession.sessionId !== session.sessionId) {
      return null;
    }
    if (!forceSpeak && !this.isTargetUsable(session.groupId)) return null;

    if (tavernChar && extracted.update && this.tavernManager?.emotions) {
      this.tavernManager.emotions.apply(tavernChar.id, scope, extracted.update, emotionMode);
    }

    const cleanText = sanitizeCommentaryReply(extracted.text);
    if (!cleanText || cleanText === '[[QQ_SILENT]]') return null;

    await this.sendTargetMessage(session.groupId, cleanText);

    const now = Date.now();
    this.store.upsertSession(session.groupId, { lastCommentaryAt: now });
    this.store.appendHighlight(session.groupId, {
      at: now,
      kind: events[0]?.kind || 'commentary',
      gameNumber: session.gameNumber || 1,
      clock: snapshot?.gameClock || '',
      text: cleanText
    });
    this.store.recordStat('commentarySent', 1);
    const logScope = isPrivate
      ? { source: 'worlds_commentary', messageType: 'private', user: parsed.userId, match: session.matchTitle }
      : { source: 'worlds_commentary', group: session.groupId, match: session.matchTitle };
    this.bot.log?.('info', '世界赛实时解说已发送', logScope, {
      matchTitle: session.matchTitle,
      mode: session.mode,
      eventKind: events[0]?.kind || 'commentary',
      replyMessage: cleanText
    });
    return cleanText;
  }

  /**
   * 校验当前会话是否仍在免 @ 解说有效期内。
   */
  isSessionValid(event, chat) {
    if (!event || !chat || chat.mode !== 'worlds_free') return false;
    const settings = this.store.getSettings();
    if (!settings.enabled || !settings.freeChatEnabled) return false;
    const session = this.store.getSession(event.group_id);
    if (!session || !session.active || session.sessionId !== chat.sessionId) return false;
    if (Date.now() >= (session.expiresAt || 0)) return false;
    return ['waiting', 'live', 'replay'].includes(session.mode);
  }

  /**
   * 群聊免 @ 接话入口：仅在世界赛解说开启且通过水贴与冷却过滤后路由进对话链路。
   */
  routeFreeChat(event, hasSocialLink = false) {
    if (!event || event.message_type !== 'group' || hasSocialLink) return null;
    const settings = this.store.getSettings();
    if (!settings.enabled || !settings.freeChatEnabled) return null;
    const session = this.store.getSession(event.group_id);
    if (!session || !session.active || Date.now() >= (session.expiresAt || 0)) return null;
    if (!['waiting', 'live', 'replay'].includes(session.mode)) return null;

    const segments = extractSegments(event.message);
    const hasAtOther = segments.some(s => s?.type === 'at' && String(s.data?.qq || '') !== String(event.self_id || ''));
    if (hasAtOther) return null;

    const plainText = extractPlainText(segments);
    if (!plainText || plainText.startsWith('/') || plainText.startsWith('#')) return null;
    if (/^https?:\/\/\S+$/i.test(plainText)) return null;
    if (plainText.length < 2 || FILLER_NOISE_RE.test(plainText)) return null;

    const now = Date.now();
    if (now - (session.lastFreeChatAt || 0) < settings.freeChatCooldownSeconds * 1000) {
      return null;
    }

    this.store.upsertSession(event.group_id, { lastFreeChatAt: now });
    return { mode: 'worlds_free', sessionId: session.sessionId };
  }

  /**
   * 为免 @ 讨论及群内 @ 提问构造只读的实时战报上下文提示。
   */
  buildMatchContextNote(groupId, { freeChat = false } = {}) {
    const session = this.store.getSession(groupId);
    if (!session || !session.active || Date.now() >= (session.expiresAt || 0)) return '';
    const parsed = parseTargetKey(groupId);
    const modeLabel = session.mode === 'replay' ? '回放试播' : session.mode === 'waiting' ? '赛前守候' : '实况解说';
    const parts = [
      parsed?.isPrivate
        ? `当前你正通过私聊向对方开启「英雄联盟全球总决赛（${session.matchTitle} · ${modeLabel}）」观赛解说。`
        : `当前群正开启「英雄联盟全球总决赛（${session.matchTitle} · ${modeLabel}）」联合观赛模式。`,
      formatSnapshotSummary(session.lastSnapshot, session)
    ];
    if (session.recentHighlights?.length) {
      parts.push('【你刚才的最新解说】\n' + session.recentHighlights.slice(-3).map(h => `- ${h.clock ? `[${h.clock}] ` : ''}${h.text}`).join('\n'));
    }
    if (freeChat && !parsed?.isPrivate) {
      parts.push('【免 @ 联合观赛规则】当前无需群友 @ 你。请自然结合上面的最新战况与刚才的解说，用当前角色身份接话回应（不要 @ 提问者）。若当前这条群友发言只是闲聊、刷梗或他人对话且完全无需你插嘴，请严格只输出 [[QQ_SILENT]] 保持安静。');
    } else {
      parts.push('回复时可结合上述最新实时赛况数据与当前角色口吻自然接话，严谨不编造。');
    }
    return parts.join('\n\n');
  }

  buildMatchStatusText(groupId, overview = null) {
    const session = this.store.getSession(groupId);
    const parsed = parseTargetKey(groupId);
    const lines = [];
    if (session?.active) {
      const modeText = session.mode === 'replay' ? '回放试播中' : session.mode === 'waiting' ? '赛前守候中' : '实时解说中';
      const scopeHint = parsed?.isPrivate
        ? `当前私聊解说状态：${modeText}`
        : `当前群解说状态：${modeText}（免 @ 互动：${this.store.getSettings().freeChatEnabled ? '已解除限制' : '未开启'}）`;
      lines.push(scopeHint);
      lines.push(formatSnapshotSummary(session.lastSnapshot, session));
      if (session.scheduledStartTime && session.mode === 'waiting') {
        lines.push(`预计开赛时间（北京时间）：${formatBeijingTime(session.scheduledStartTime)}`);
      }
      if (session.recentHighlights?.length) {
        lines.push(`最近解说：${session.recentHighlights[session.recentHighlights.length - 1].text}`);
      }
      return lines.join('\n');
    }

    lines.push(parsed?.isPrivate
      ? '当前私聊未开启世界赛解说（可发送「/解说 测试」或「/解说 回放」试播）。'
      : '当前本群未开启世界赛解说（如需开启，请解说管理员发送「/解说 开」或「/解说 回放」）。');
    if (overview?.live?.length) {
      lines.push('正在直播的世界赛：' + overview.live.map(m => `${m.blueCode} vs ${m.redCode} (${m.scores.blue}:${m.scores.red})`).join('；'));
    } else if (overview?.upcoming?.length) {
      const next = overview.upcoming[0];
      lines.push(`下一场世界赛：${next.blueCode} vs ${next.redCode} · 北京时间 ${formatBeijingTime(next.startTime)}`);
    } else if (overview?.completed?.length) {
      const prev = overview.completed[0];
      lines.push(`近期已完成场次：${prev.blueCode} vs ${prev.redCode} (${prev.scores.blue}:${prev.scores.red})，可发送「/解说 回放」试播。`);
    }
    return lines.join('\n');
  }
}
