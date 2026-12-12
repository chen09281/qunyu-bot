const GW_BASE = 'https://esports-api.lolesports.com/persisted/gw';
const FEED_BASE = 'https://feed.lolesports.com/livestats/v1';
const DEFAULT_API_KEY = process.env.LOLESPORTS_API_KEY || '0TvQnueqKa5mxJntVWt0w4LpLfEkrV1Ta8rQBb9Z';
export const WORLDS_LEAGUE_ID = '98767975604431411';

const DRAGON_NAMES = {
  fire: '炼狱亚龙（火龙）',
  infernal: '炼狱亚龙（火龙）',
  water: '海洋亚龙（水龙）',
  ocean: '海洋亚龙（水龙）',
  earth: '山脉亚龙（土龙）',
  mountain: '山脉亚龙（土龙）',
  wind: '云端亚龙（风龙）',
  cloud: '云端亚龙（风龙）',
  hextech: '海克斯科技亚龙',
  chemtech: '炼金科技亚龙',
  elder: '远古巨龙'
};

const ROLE_NAMES = {
  top: '上单',
  jungle: '打野',
  mid: '中单',
  middle: '中单',
  bottom: '下路',
  adc: '下路',
  support: '辅助',
  utility: '辅助'
};

const GOLD_BANDS = [2500, 5000, 8000, 12000];

export function translateDragon(type) {
  const key = String(type || '').trim().toLowerCase();
  return DRAGON_NAMES[key] || (key ? `${key}龙` : '元素亚龙');
}

export function translateRole(role) {
  const key = String(role || '').trim().toLowerCase();
  return ROLE_NAMES[key] || role || '选手';
}

export function alignIsoTo10s(input) {
  const ms = typeof input === 'number' ? input : Date.parse(String(input || ''));
  const validMs = Number.isFinite(ms) ? ms : Date.now();
  const aligned = Math.floor(validMs / 10_000) * 10_000;
  return new Date(aligned).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function formatGameClock(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '--:--';
  const total = Math.floor(seconds);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function formatGoldDiffText(goldDiff, blueCode = '蓝方', redCode = '红方') {
  const abs = Math.abs(Math.round(goldDiff || 0));
  if (abs < 300) return `双方经济基本持平（差距 ${abs}）`;
  const lead = goldDiff > 0 ? blueCode : redCode;
  const k = (abs / 1000).toFixed(1);
  return `${lead} 领先 ${k}k 金币`;
}

function teamCode(team, fallback) {
  return String(team?.code || team?.name || fallback).trim() || fallback;
}

export function normalizeScheduleEvent(raw, fallbackTournamentName = '') {
  if (!raw || typeof raw !== 'object') return null;
  const match = raw.match || {};
  const teams = Array.isArray(match.teams) ? match.teams : [];
  const blue = teams[0] || {};
  const red = teams[1] || {};
  // getEventDetails omits event.state; infer series state from games and wins.
  const games = Array.isArray(match.games) ? match.games : [];
  const winsNeeded = Math.floor(Number(match.strategy?.count || 5) / 2) + 1;
  const seriesFinished = teams.some(team => Number(team.result?.gameWins || 0) >= winsNeeded)
    || (games.length > 0 && games.every(game => ['completed', 'finished'].includes(game.state)));
  const inferredState = seriesFinished ? 'completed'
    : games.some(game => ['inProgress', 'completed', 'finished'].includes(game.state)) ? 'inProgress' : 'unstarted';
  return {
    matchId: String(match.id || raw.id || '').trim(),
    startTime: String(raw.startTime || ''),
    state: String(raw.state || inferredState),
    blockName: String(raw.blockName || ''),
    leagueSlug: String(raw.league?.slug || 'worlds'),
    leagueName: String(raw.league?.name || '全球总决赛'),
    tournamentName: String(raw.tournament?.name || fallbackTournamentName || 'Worlds'),
    bestOf: Number(match.strategy?.count || 5),
    blueCode: teamCode(blue, '蓝方'),
    redCode: teamCode(red, '红方'),
    blueName: String(blue.name || blue.code || '蓝方'),
    redName: String(red.name || red.code || '红方'),
    scores: {
      blue: Number(blue.result?.gameWins || 0),
      red: Number(red.result?.gameWins || 0)
    },
    games: Array.isArray(match.games) ? match.games.map(g => ({
      id: String(g.id || ''),
      number: Number(g.number || 1),
      state: String(g.state || 'unstarted')
    })) : []
  };
}

export function normalizeTelemetrySnapshot(metadata, frame, { blueCode = '蓝方', redCode = '红方', gameNumber = 1, gameStartMs = 0 } = {}) {
  if (!frame || typeof frame !== 'object') return null;
  const metaMap = new Map();
  for (const item of metadata?.blueTeamMetadata?.participantMetadata || []) {
    metaMap.set(Number(item.participantId), { ...item, team: 'blue' });
  }
  for (const item of metadata?.redTeamMetadata?.participantMetadata || []) {
    metaMap.set(Number(item.participantId), { ...item, team: 'red' });
  }

  const participants = {};
  const collectTeam = (teamData, side) => {
    const list = [];
    for (const p of teamData?.participants || []) {
      const id = Number(p.participantId);
      const meta = metaMap.get(id) || {};
      const entry = {
        participantId: id,
        team: side,
        role: String(meta.role || ''),
        roleCn: translateRole(meta.role),
        summonerName: String(meta.summonerName || `${side === 'blue' ? '蓝' : '红'}#${id}`),
        championId: String(meta.championId || ''),
        kills: Number(p.kills || 0),
        deaths: Number(p.deaths || 0),
        assists: Number(p.assists || 0),
        creepScore: Number(p.creepScore || 0),
        totalGold: Number(p.totalGold || 0),
        level: Number(p.level || 1),
        dead: Number(p.maxHealth || 0) > 0 && Number(p.currentHealth || 0) <= 0
      };
      participants[id] = entry;
      list.push(entry);
    }
    return list;
  };

  const bluePlayers = collectTeam(frame.blueTeam, 'blue');
  const redPlayers = collectTeam(frame.redTeam, 'red');
  const frameMs = Date.parse(String(frame.rfc460Timestamp || '')) || Date.now();
  const elapsedSeconds = gameStartMs > 0 ? Math.max(0, Math.round((frameMs - gameStartMs) / 1000)) : 0;
  const blueDragons = Array.isArray(frame.blueTeam?.dragons) ? frame.blueTeam.dragons.map(String) : [];
  const redDragons = Array.isArray(frame.redTeam?.dragons) ? frame.redTeam.dragons.map(String) : [];
  const blueGold = Number(frame.blueTeam?.totalGold || 0);
  const redGold = Number(frame.redTeam?.totalGold || 0);

  return {
    gameNumber,
    gameState: String(frame.gameState || 'in_game'),
    timestamp: String(frame.rfc460Timestamp || ''),
    frameMs,
    elapsedSeconds,
    gameClock: formatGameClock(elapsedSeconds),
    goldDiff: blueGold - redGold,
    blue: {
      code: blueCode,
      totalGold: blueGold,
      totalKills: Number(frame.blueTeam?.totalKills || 0),
      towers: Number(frame.blueTeam?.towers || 0),
      inhibitors: Number(frame.blueTeam?.inhibitors || 0),
      barons: Number(frame.blueTeam?.barons || 0),
      dragons: blueDragons,
      dragonsCn: blueDragons.map(translateDragon),
      players: bluePlayers
    },
    red: {
      code: redCode,
      totalGold: redGold,
      totalKills: Number(frame.redTeam?.totalKills || 0),
      towers: Number(frame.redTeam?.towers || 0),
      inhibitors: Number(frame.redTeam?.inhibitors || 0),
      barons: Number(frame.redTeam?.barons || 0),
      dragons: redDragons,
      dragonsCn: redDragons.map(translateDragon),
      players: redPlayers
    },
    participants
  };
}

function summarizeParticipantList(players = []) {
  return players
    .map(p => `${p.roleCn} ${p.summonerName}(${p.championId || '未知'} ${p.kills}/${p.deaths}/${p.assists})`)
    .join('，');
}

export function formatSnapshotSummary(snapshot, session = null) {
  if (!snapshot) {
    if (session?.mode === 'waiting') {
      return `赛事守候中：${session.matchTitle || `${session.blueCode || '蓝方'} vs ${session.redCode || '红方'}`}，暂未检测到开局对局数据。`;
    }
    return '暂无实时比赛帧数据。';
  }
  const boScore = session
    ? `BO${session.bestOf || 5} 大比分 ${session.blueCode || snapshot.blue.code} ${session.scores?.blue ?? 0}:${session.scores?.red ?? 0} ${session.redCode || snapshot.red.code}`
    : `${snapshot.blue.code} vs ${snapshot.red.code}`;
  const stateLabel = snapshot.gameState === 'finished' ? '本局已结束' : snapshot.gameState === 'paused' ? '比赛暂停中' : '激战中';
  const lines = [
    `【${boScore} · 第 ${snapshot.gameNumber} 局 (${stateLabel}${snapshot.gameClock !== '--:--' ? ` · ${snapshot.gameClock}` : ''})】`,
    `人头比：${snapshot.blue.code} ${snapshot.blue.totalKills} : ${snapshot.red.totalKills} ${snapshot.red.code} ｜ ${formatGoldDiffText(snapshot.goldDiff, snapshot.blue.code, snapshot.red.code)}`,
    `推塔/水晶/大龙：${snapshot.blue.code}(塔${snapshot.blue.towers}/水晶${snapshot.blue.inhibitors}/大龙${snapshot.blue.barons}) vs ${snapshot.red.code}(塔${snapshot.red.towers}/水晶${snapshot.red.inhibitors}/大龙${snapshot.red.barons})`,
    `小龙控制：${snapshot.blue.code}[${snapshot.blue.dragonsCn.join('、') || '无'}] ｜ ${snapshot.red.code}[${snapshot.red.dragonsCn.join('、') || '无'}]`,
    `蓝方(${snapshot.blue.code})：${summarizeParticipantList(snapshot.blue.players)}`,
    `红方(${snapshot.red.code})：${summarizeParticipantList(snapshot.red.players)}`
  ];
  return lines.join('\n');
}

/**
 * 对比前后两帧遥测状态，识别具备解说价值的高光节点。
 */
export function diffTelemetryFrames(prevTracker = {}, snapshot, { scores = null, bestOf = 5 } = {}) {
  if (!snapshot) return { nextTracker: prevTracker, events: [] };

  const events = [];
  const nextTracker = {
    gameId: prevTracker.gameId || '',
    gameStartedAnnounced: Boolean(prevTracker.gameStartedAnnounced),
    gameEndedAnnounced: Boolean(prevTracker.gameEndedAnnounced),
    firstBloodAnnounced: Boolean(prevTracker.firstBloodAnnounced),
    paused: Boolean(prevTracker.paused),
    blueKills: Number(prevTracker.blueKills ?? snapshot.blue.totalKills),
    redKills: Number(prevTracker.redKills ?? snapshot.red.totalKills),
    blueDragons: Number(prevTracker.blueDragons ?? snapshot.blue.dragons.length),
    redDragons: Number(prevTracker.redDragons ?? snapshot.red.dragons.length),
    blueBarons: Number(prevTracker.blueBarons ?? snapshot.blue.barons),
    redBarons: Number(prevTracker.redBarons ?? snapshot.red.barons),
    blueTowers: Number(prevTracker.blueTowers ?? snapshot.blue.towers),
    redTowers: Number(prevTracker.redTowers ?? snapshot.red.towers),
    blueInhibitors: Number(prevTracker.blueInhibitors ?? snapshot.blue.inhibitors),
    redInhibitors: Number(prevTracker.redInhibitors ?? snapshot.red.inhibitors),
    goldBand: Number(prevTracker.goldBand ?? 0),
    goldLeadTeam: String(prevTracker.goldLeadTeam || ''),
    participants: prevTracker.participants || {}
  };

  if (!nextTracker.gameStartedAnnounced && snapshot.gameState !== 'finished') {
    nextTracker.gameStartedAnnounced = true;
    events.push({
      kind: 'game_start',
      priority: 90,
      headline: `第 ${snapshot.gameNumber} 局正式开打`,
      detail: `蓝方 ${snapshot.blue.code}（${summarizeParticipantList(snapshot.blue.players)}）对阵 红方 ${snapshot.red.code}（${summarizeParticipantList(snapshot.red.players)}）。`
    });
  }

  if (snapshot.gameState === 'paused' && !nextTracker.paused) {
    nextTracker.paused = true;
    events.push({ kind: 'game_pause', priority: 60, headline: '比赛进入暂停', detail: `比赛在 ${snapshot.gameClock} 暂停。` });
  } else if (snapshot.gameState === 'in_game' && nextTracker.paused) {
    nextTracker.paused = false;
    events.push({ kind: 'game_resume', priority: 55, headline: '比赛恢复进行', detail: `暂停结束，${snapshot.blue.code} 与 ${snapshot.red.code} 恢复对局。` });
  }

  const prevTotalKills = nextTracker.blueKills + nextTracker.redKills;
  const currTotalKills = snapshot.blue.totalKills + snapshot.red.totalKills;
  const blueKillDelta = Math.max(0, snapshot.blue.totalKills - nextTracker.blueKills);
  const redKillDelta = Math.max(0, snapshot.red.totalKills - nextTracker.redKills);

  if (blueKillDelta > 0 || redKillDelta > 0) {
    const killers = [];
    const victims = [];
    for (const [id, curr] of Object.entries(snapshot.participants)) {
      const prev = nextTracker.participants[id];
      const kd = prev ? curr.kills - (prev.kills || 0) : curr.kills;
      const dd = prev ? curr.deaths - (prev.deaths || 0) : curr.deaths;
      if (kd > 0) killers.push(`${curr.summonerName}(${curr.championId}+${kd}杀)`);
      if (dd > 0) victims.push(`${curr.summonerName}(${curr.championId}阵亡)`);
    }
    const isFirstBlood = prevTotalKills === 0 && currTotalKills >= 1 && !nextTracker.firstBloodAnnounced;
    if (isFirstBlood) {
      nextTracker.firstBloodAnnounced = true;
      events.push({
        kind: 'first_blood',
        priority: 95,
        headline: '一血诞生！',
        detail: `${killers.join('、') || (blueKillDelta > 0 ? snapshot.blue.code : snapshot.red.code)} 拿下一血${victims.length ? `，击倒 ${victims.join('、')}` : ''}。`
      });
    } else {
      const totalDelta = blueKillDelta + redKillDelta;
      const sideDesc = [];
      if (blueKillDelta > 0) sideDesc.push(`${snapshot.blue.code} +${blueKillDelta}`);
      if (redKillDelta > 0) sideDesc.push(`${snapshot.red.code} +${redKillDelta}`);
      events.push({
        kind: totalDelta >= 2 ? 'teamfight' : 'kill',
        priority: totalDelta >= 3 ? 90 : totalDelta === 2 ? 78 : 68,
        headline: totalDelta >= 2 ? `爆发团战！（${sideDesc.join('，')}）` : `产生击杀（${sideDesc.join('，')}）`,
        detail: `${killers.length ? `击杀方：${killers.join('、')}` : sideDesc.join('，')}${victims.length ? `；阵亡方：${victims.join('、')}` : ''}，当前人头 ${snapshot.blue.code} ${snapshot.blue.totalKills}:${snapshot.red.totalKills} ${snapshot.red.code}。`
      });
    }
  }

  for (const [sideKey, team, prevDragonsKey] of [
    ['blue', snapshot.blue, 'blueDragons'],
    ['red', snapshot.red, 'redDragons']
  ]) {
    if (team.dragons.length > nextTracker[prevDragonsKey]) {
      const added = team.dragons.slice(nextTracker[prevDragonsKey]);
      const addedText = added.map(translateDragon).join('、');
      const nonElderCount = team.dragons.filter(d => String(d).toLowerCase() !== 'elder').length;
      const hasElder = added.some(d => String(d).toLowerCase() === 'elder');
      const soulHint = hasElder ? '关键远古龙斩获！' : nonElderCount >= 4 ? '成功拿下龙魂！' : nonElderCount === 3 ? '进入龙魂听牌！' : '';
      events.push({
        kind: hasElder || nonElderCount >= 4 ? 'dragon_major' : 'dragon',
        priority: hasElder || nonElderCount >= 4 ? 95 : 82,
        headline: `${team.code} 控下${addedText}`,
        detail: `${team.code} 在 ${snapshot.gameClock} 拿下 ${addedText}（累计 ${team.dragons.length} 条）。${soulHint}`.trim()
      });
    }
    nextTracker[prevDragonsKey] = team.dragons.length;
  }

  if (snapshot.blue.barons > nextTracker.blueBarons) {
    events.push({ kind: 'baron', priority: 95, headline: `${snapshot.blue.code} 拿下纳什男爵（大龙）`, detail: `${snapshot.blue.code} 成功 RUSH/控下大龙，准备展开推进！` });
  }
  if (snapshot.red.barons > nextTracker.redBarons) {
    events.push({ kind: 'baron', priority: 95, headline: `${snapshot.red.code} 拿下纳什男爵（大龙）`, detail: `${snapshot.red.code} 成功拿下纳什男爵，大龙 Buff 推进节奏已起！` });
  }

  const towerEvents = [];
  if (snapshot.blue.towers > nextTracker.blueTowers) towerEvents.push(`${snapshot.blue.code} 推掉 ${snapshot.blue.towers - nextTracker.blueTowers} 座防御塔（总计 ${snapshot.blue.towers}）`);
  if (snapshot.red.towers > nextTracker.redTowers) towerEvents.push(`${snapshot.red.code} 推掉 ${snapshot.red.towers - nextTracker.redTowers} 座防御塔（总计 ${snapshot.red.towers}）`);
  if (snapshot.blue.inhibitors > nextTracker.blueInhibitors) towerEvents.push(`${snapshot.blue.code} 攻破高地水晶`);
  if (snapshot.red.inhibitors > nextTracker.redInhibitors) towerEvents.push(`${snapshot.red.code} 攻破高地水晶`);
  if (towerEvents.length) {
    const hasInhib = snapshot.blue.inhibitors > nextTracker.blueInhibitors || snapshot.red.inhibitors > nextTracker.redInhibitors;
    events.push({
      kind: hasInhib ? 'inhibitor' : 'tower',
      priority: hasInhib ? 82 : 62,
      headline: hasInhib ? '高地水晶告破！' : '防御塔推进',
      detail: towerEvents.join('；')
    });
  }

  const absGold = Math.abs(snapshot.goldDiff);
  const leadTeam = absGold >= 1200 ? (snapshot.goldDiff > 0 ? snapshot.blue.code : snapshot.red.code) : '';
  const reachedBand = [...GOLD_BANDS].reverse().find(b => absGold >= b) || 0;
  if (nextTracker.goldLeadTeam && leadTeam && nextTracker.goldLeadTeam !== leadTeam) {
    events.push({
      kind: 'gold_swing',
      priority: 85,
      headline: '经济反超！',
      detail: `${leadTeam} 逆转此前劣势，当前${formatGoldDiffText(snapshot.goldDiff, snapshot.blue.code, snapshot.red.code)}。`
    });
  } else if (reachedBand > nextTracker.goldBand && leadTeam) {
    events.push({
      kind: 'gold_milestone',
      priority: 72,
      headline: `经济差突破 ${Math.round(reachedBand / 1000 * 10) / 10}k`,
      detail: `${formatGoldDiffText(snapshot.goldDiff, snapshot.blue.code, snapshot.red.code)}。`
    });
  }

  if (snapshot.gameState === 'finished' && !nextTracker.gameEndedAnnounced) {
    nextTracker.gameEndedAnnounced = true;
    const scoreHint = scores ? `（BO${bestOf} 暂报 ${snapshot.blue.code} ${scores.blue}:${scores.red} ${snapshot.red.code}）` : '';
    events.push({
      kind: 'game_end',
      priority: 100,
      headline: `第 ${snapshot.gameNumber} 局结束！`,
      detail: `基地水晶爆破！终局人头 ${snapshot.blue.code} ${snapshot.blue.totalKills}:${snapshot.red.totalKills} ${snapshot.red.code}，${formatGoldDiffText(snapshot.goldDiff, snapshot.blue.code, snapshot.red.code)}${scoreHint}。`
    });
  }

  nextTracker.blueKills = snapshot.blue.totalKills;
  nextTracker.redKills = snapshot.red.totalKills;
  nextTracker.blueBarons = snapshot.blue.barons;
  nextTracker.redBarons = snapshot.red.barons;
  nextTracker.blueTowers = snapshot.blue.towers;
  nextTracker.redTowers = snapshot.red.towers;
  nextTracker.blueInhibitors = snapshot.blue.inhibitors;
  nextTracker.redInhibitors = snapshot.red.inhibitors;
  nextTracker.goldBand = Math.max(nextTracker.goldBand, reachedBand);
  if (leadTeam) nextTracker.goldLeadTeam = leadTeam;

  const trimmedParticipants = {};
  for (const [id, p] of Object.entries(snapshot.participants)) {
    trimmedParticipants[id] = { kills: p.kills, deaths: p.deaths };
  }
  nextTracker.participants = trimmedParticipants;

  events.sort((a, b) => b.priority - a.priority);
  return { nextTracker, events };
}

/**
 * LoL Esports 官方网关与遥测 Feed 客户端。
 */
export class LoLEsportsClient {
  constructor({ fetchImpl = globalThis.fetch, apiKey = DEFAULT_API_KEY, timeoutMs = 12000 } = {}) {
    this.fetchImpl = fetchImpl;
    this.apiKey = apiKey;
    this.timeoutMs = timeoutMs;
  }

  async fetchJson(url, { withApiKey = false, signal } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    timer.unref?.();
    const onAbort = () => controller.abort();
    signal?.addEventListener?.('abort', onAbort, { once: true });
    try {
      const headers = { Accept: 'application/json' };
      if (withApiKey && this.apiKey) headers['x-api-key'] = this.apiKey;
      const res = await this.fetchImpl(url, { method: 'GET', headers, signal: controller.signal });
      if (res.status === 204 || res.status === 404) return null;
      if (!res.ok) {
        const error = new Error(`LoL Esports 请求失败 HTTP ${res.status}`);
        error.status = res.status;
        throw error;
      }
      const text = await res.text();
      if (!text.trim()) return null;
      return JSON.parse(text);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
    }
  }

  async getLiveMatches({ signal } = {}) {
    const data = await this.fetchJson(`${GW_BASE}/getLive?hl=zh-CN`, { withApiKey: true, signal });
    const events = data?.data?.schedule?.events || [];
    return events.map(e => normalizeScheduleEvent(e)).filter(Boolean);
  }

  async getWorldsTournaments({ signal } = {}) {
    const data = await this.fetchJson(`${GW_BASE}/getTournamentsForLeague?hl=zh-CN&leagueId=${WORLDS_LEAGUE_ID}`, { withApiKey: true, signal });
    const list = data?.data?.leagues?.[0]?.tournaments || [];
    return [...list].sort((a, b) => String(b.startDate || '').localeCompare(String(a.startDate || '')));
  }

  async getWorldsSchedule({ signal } = {}) {
    const data = await this.fetchJson(`${GW_BASE}/getSchedule?hl=zh-CN&leagueId=${WORLDS_LEAGUE_ID}`, { withApiKey: true, signal });
    const events = data?.data?.schedule?.events || [];
    return events.map(e => normalizeScheduleEvent(e)).filter(Boolean);
  }

  async getCompletedMatches(tournamentId, { signal } = {}) {
    if (!tournamentId) return [];
    const data = await this.fetchJson(`${GW_BASE}/getCompletedEvents?hl=zh-CN&tournamentId=${encodeURIComponent(tournamentId)}`, { withApiKey: true, signal });
    const events = data?.data?.schedule?.events || [];
    return events.map(e => normalizeScheduleEvent(e)).filter(Boolean);
  }

  async getEventDetails(matchId, { signal } = {}) {
    if (!matchId) return null;
    const data = await this.fetchJson(`${GW_BASE}/getEventDetails?hl=zh-CN&id=${encodeURIComponent(matchId)}`, { withApiKey: true, signal });
    const event = data?.data?.event;
    return event ? normalizeScheduleEvent(event) : null;
  }

  async getWindow(gameId, { startingTime = '', signal } = {}) {
    if (!gameId) return null;
    const qs = startingTime ? `?startingTime=${encodeURIComponent(alignIsoTo10s(startingTime))}` : '';
    return this.fetchJson(`${FEED_BASE}/window/${encodeURIComponent(gameId)}${qs}`, { withApiKey: false, signal });
  }

  /**
   * 发现当前正在进行的 Worlds 直播、最近即将开打的赛程与可供回放的近期完成场次。
   */
  async discoverWorldsOverview({ signal } = {}) {
    const [liveAll, schedule, tournaments] = await Promise.all([
      this.getLiveMatches({ signal }).catch(() => []),
      this.getWorldsSchedule({ signal }).catch(() => []),
      this.getWorldsTournaments({ signal }).catch(() => [])
    ]);
    const liveWorlds = liveAll.filter(e => e.leagueSlug === 'worlds' || /worlds|全球总决赛/i.test(e.leagueName || ''));
    const latestTournament = tournaments[0] || null;
    const nowMs = Date.now();
    const upcoming = schedule
      .filter(e => e.state === 'unstarted' && Date.parse(e.startTime || 0) >= nowMs - 6 * 3600_000)
      .sort((a, b) => Date.parse(a.startTime || 0) - Date.parse(b.startTime || 0));

    let completed = schedule.filter(e => e.state === 'completed');
    if (!completed.length && latestTournament?.id) {
      completed = await this.getCompletedMatches(latestTournament.id, { signal }).catch(() => []);
    }
    completed.sort((a, b) => Date.parse(b.startTime || 0) - Date.parse(a.startTime || 0));

    return {
      live: liveWorlds,
      upcoming: upcoming.slice(0, 8),
      completed: completed.slice(0, 8),
      latestTournament
    };
  }
}
