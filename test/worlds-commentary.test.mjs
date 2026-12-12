import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Bot } from '../src/bot.mjs';
import { defaultConfig } from '../src/config.mjs';
import { TavernManager } from '../src/tavern/tavern-manager.mjs';
import { PromptAssembler } from '../src/tavern/prompt-assembler.mjs';
import { WorldsCommentaryStore, parseTargetKey } from '../src/worlds-commentary/store.mjs';
import {
  alignIsoTo10s,
  diffTelemetryFrames,
  formatSnapshotSummary,
  normalizeTelemetrySnapshot
} from '../src/worlds-commentary/lolesports.mjs';
import { WorldsCommentaryService } from '../src/worlds-commentary/service.mjs';
import { WorldsCommentaryCommands } from '../src/worlds-commentary/commands.mjs';

const sampleMetadata = {
  patchVersion: '16.21',
  blueTeamMetadata: {
    participantMetadata: [
      { participantId: 1, summonerName: 'BLG Bin', championId: 'Jax', role: 'top' },
      { participantId: 2, summonerName: 'BLG Xun', championId: 'Skarner', role: 'jungle' },
      { participantId: 3, summonerName: 'BLG Knight', championId: 'Ahri', role: 'mid' },
      { participantId: 4, summonerName: 'BLG Elk', championId: 'KaiSa', role: 'bottom' },
      { participantId: 5, summonerName: 'BLG ON', championId: 'Rell', role: 'support' }
    ]
  },
  redTeamMetadata: {
    participantMetadata: [
      { participantId: 6, summonerName: 'GEN Kiin', championId: 'KSante', role: 'top' },
      { participantId: 7, summonerName: 'GEN Canyon', championId: 'Nidalee', role: 'jungle' },
      { participantId: 8, summonerName: 'GEN Chovy', championId: 'Orianna', role: 'mid' },
      { participantId: 9, summonerName: 'GEN Peyz', championId: 'Ashe', role: 'bottom' },
      { participantId: 10, summonerName: 'GEN Lehends', championId: 'Leona', role: 'support' }
    ]
  }
};

function makeFrame({
  ts = '2026-11-15T11:10:00Z',
  gameState = 'in_game',
  blueGold = 10000,
  redGold = 10000,
  blueKills = 0,
  redKills = 0,
  blueDragons = [],
  redDragons = [],
  blueBarons = 0,
  redBarons = 0,
  blueTowers = 0,
  redTowers = 0,
  blueInhibs = 0,
  redInhibs = 0,
  knightKills = 0,
  chovyDeaths = 0
} = {}) {
  return {
    rfc460Timestamp: ts,
    gameState,
    blueTeam: {
      totalGold: blueGold,
      totalKills: blueKills,
      dragons: blueDragons,
      barons: blueBarons,
      towers: blueTowers,
      inhibitors: blueInhibs,
      participants: [
        { participantId: 1, kills: 0, deaths: 0, assists: 0, creepScore: 100, totalGold: 3000, level: 9, currentHealth: 1200, maxHealth: 1200 },
        { participantId: 2, kills: 0, deaths: 0, assists: knightKills, creepScore: 80, totalGold: 2500, level: 8, currentHealth: 1100, maxHealth: 1100 },
        { participantId: 3, kills: knightKills, deaths: 0, assists: 0, creepScore: 110, totalGold: 3200, level: 9, currentHealth: 1000, maxHealth: 1000 },
        { participantId: 4, kills: 0, deaths: 0, assists: 0, creepScore: 105, totalGold: 2900, level: 8, currentHealth: 900, maxHealth: 900 },
        { participantId: 5, kills: 0, deaths: 0, assists: knightKills, creepScore: 20, totalGold: 1800, level: 7, currentHealth: 1000, maxHealth: 1000 }
      ]
    },
    redTeam: {
      totalGold: redGold,
      totalKills: redKills,
      dragons: redDragons,
      barons: redBarons,
      towers: redTowers,
      inhibitors: redInhibs,
      participants: [
        { participantId: 6, kills: 0, deaths: 0, assists: 0, creepScore: 98, totalGold: 2900, level: 9, currentHealth: 1300, maxHealth: 1300 },
        { participantId: 7, kills: 0, deaths: 0, assists: 0, creepScore: 82, totalGold: 2600, level: 8, currentHealth: 950, maxHealth: 950 },
        { participantId: 8, kills: 0, deaths: chovyDeaths, assists: 0, creepScore: 108, totalGold: 2900, level: 8, currentHealth: chovyDeaths ? 0 : 1000, maxHealth: 1000 },
        { participantId: 9, kills: 0, deaths: 0, assists: 0, creepScore: 102, totalGold: 2800, level: 8, currentHealth: 900, maxHealth: 900 },
        { participantId: 10, kills: 0, deaths: 0, assists: 0, creepScore: 22, totalGold: 1700, level: 7, currentHealth: 1000, maxHealth: 1000 }
      ]
    }
  };
}

test('diffTelemetryFrames 准确捕捉开局、一血、元素龙/龙魂、大龙、经济反超与终局', () => {
  const startMs = Date.parse('2026-11-15T11:00:00Z');
  assert.equal(alignIsoTo10s('2026-11-15T11:05:27.999Z'), '2026-11-15T11:05:20Z');

  // Frame 1: game start
  const s1 = normalizeTelemetrySnapshot(sampleMetadata, makeFrame({ ts: '2026-11-15T11:01:00Z', blueGold: 2500, redGold: 2500 }), {
    blueCode: 'BLG', redCode: 'GEN', gameNumber: 1, gameStartMs: startMs
  });
  let diff = diffTelemetryFrames({ gameId: 'g1' }, s1);
  assert.ok(diff.events.some(e => e.kind === 'game_start'));

  // Frame 2: First blood by Knight on Chovy + Red leads 2.8k gold earlier vs BLG catches up
  const s2 = normalizeTelemetrySnapshot(sampleMetadata, makeFrame({
    ts: '2026-11-15T11:08:00Z',
    blueGold: 15200, redGold: 18000,
    blueKills: 1, redKills: 0,
    knightKills: 1, chovyDeaths: 1,
    blueDragons: ['fire']
  }), { blueCode: 'BLG', redCode: 'GEN', gameNumber: 1, gameStartMs: startMs });
  diff = diffTelemetryFrames(diff.nextTracker, s2);
  const fb = diff.events.find(e => e.kind === 'first_blood');
  assert.ok(fb, '应检测到一血事件');
  assert.match(fb.detail, /BLG Knight.*Ahri/);
  assert.match(fb.detail, /GEN Chovy.*Orianna/);
  const dragon1 = diff.events.find(e => e.kind === 'dragon');
  assert.ok(dragon1);
  assert.match(dragon1.headline, /炼狱亚龙/);
  assert.ok(diff.events.some(e => e.kind === 'gold_milestone'));

  // Frame 3: BLG flips gold lead (+3200), claims 4th dragon soul & Baron, breaks tower & inhibitor
  const s3 = normalizeTelemetrySnapshot(sampleMetadata, makeFrame({
    ts: '2026-11-15T11:28:00Z',
    blueGold: 56200, redGold: 53000,
    blueKills: 5, redKills: 2,
    knightKills: 3, chovyDeaths: 2,
    blueDragons: ['fire', 'earth', 'hextech', 'chemtech'],
    blueBarons: 1,
    blueTowers: 7,
    blueInhibs: 1
  }), { blueCode: 'BLG', redCode: 'GEN', gameNumber: 1, gameStartMs: startMs });
  diff = diffTelemetryFrames(diff.nextTracker, s3);
  assert.ok(diff.events.some(e => e.kind === 'baron'));
  assert.ok(diff.events.some(e => e.kind === 'dragon_major' && /龙魂/.test(e.detail)));
  assert.ok(diff.events.some(e => e.kind === 'gold_swing' && /反超/.test(e.headline)));
  assert.ok(diff.events.some(e => e.kind === 'inhibitor'));
  assert.ok(diff.events.some(e => e.kind === 'teamfight'));

  // Frame 4: Game finished
  const s4 = normalizeTelemetrySnapshot(sampleMetadata, makeFrame({
    ts: '2026-11-15T11:33:00Z',
    gameState: 'finished',
    blueGold: 62000, redGold: 54000,
    blueKills: 5, redKills: 2,
    knightKills: 3, chovyDeaths: 2,
    blueDragons: ['fire', 'earth', 'hextech', 'chemtech'],
    blueBarons: 1,
    blueTowers: 10,
    blueInhibs: 2
  }), { blueCode: 'BLG', redCode: 'GEN', gameNumber: 1, gameStartMs: startMs });
  diff = diffTelemetryFrames(diff.nextTracker, s4, { scores: { blue: 1, red: 0 }, bestOf: 5 });
  assert.ok(diff.events.some(e => e.kind === 'game_end'));
  const summary = formatSnapshotSummary(s4);
  assert.match(summary, /BLG.*5 : 2.*GEN/);
  assert.match(summary, /炼金科技亚龙/);
});

test('WorldsCommentaryStore 原子持久化、QQ 校验、损坏隔离与会话数量上限', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-worlds-store-'));
  try {
    const store = new WorldsCommentaryStore(dir);
    assert.deepEqual(store.getSettings().adminQqs, []);
    assert.equal(store.getSettings().allowGroupAdmins, true);

    assert.throws(() => store.addAdminQq('not-a-qq'), /QQ/);
    const admins = store.addAdminQq('12345678');
    assert.deepEqual(admins, ['12345678']);
    assert.equal(store.isConfiguredAdmin('12345678'), true);

    store.updateSettings({ pollIntervalSeconds: 2, freeChatCooldownSeconds: 999 });
    assert.equal(store.getSettings().pollIntervalSeconds, 10);
    assert.equal(store.getSettings().freeChatCooldownSeconds, 120);

    const storeReloaded = new WorldsCommentaryStore(dir);
    assert.deepEqual(storeReloaded.getSettings().adminQqs, ['12345678']);

    // Corrupt file gets quarantined rather than throwing on boot
    writeFileSync(store.file, '{corrupt json', 'utf8');
    const recovered = new WorldsCommentaryStore(dir);
    assert.deepEqual(recovered.getSettings().adminQqs, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('管理员发话开启世界赛解说（融合酒馆语气 + 情绪引擎）并解除 @ 限制，[[QQ_SILENT]] 不污染情绪，关闭后恢复 @', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-worlds-bot-'));
  const prevFetch = globalThis.fetch;
  const sentMessages = [];
  const llmRequests = [];
  const nextModelReplies = [
    '哇哦！BLG 这阵容前中期好凶，Knight 选了阿狸是要和 Chovy 拼线了嘛！(搓手) [[TAVERN_EMOTION:{"affection":1,"joy":3,"trust":1,"tension":1,"depression":-1,"mood":"兴奋观赛中","reason":"开局阵容很燃"}]]',
    '哈哈对呀，Xun 的蝎子六级前肯定得护着中路线权的~ [[TAVERN_EMOTION:{"affection":1,"joy":2,"trust":0,"tension":0,"depression":0,"mood":"开心附和","reason":"群友搭话"}]]',
    '[[QQ_SILENT]][[TAVERN_EMOTION:{"affection":9,"joy":9,"trust":9,"tension":0,"depression":0,"mood":"BUG","reason":"不该写入"}]]'
  ];

  t.after(() => {
    globalThis.fetch = prevFetch;
    rmSync(dir, { recursive: true, force: true });
  });

  const store = {
    config: {
      ...defaultConfig(),
      enabled: true,
      botId: '90001',
      deepseekUrl: 'https://api.deepseek.com/v1',
      deepseekKey: 'sk-test-123456',
      model: 'deepseek-chat',
      webSearchEnabled: false,
      cooldownSeconds: 0,
      allowedGroups: [{ id: '10001', ds: true, video: false }],
      personaMode: 'tavern'
    }
  };

  const tavern = new TavernManager(dir);
  const card = tavern.saveCharacter('aemes', {
    name: '爱弥斯',
    personality: '活泼爱吐槽的游戏少女，看比赛喜欢激动拍桌子',
    description: '喜欢看英雄联盟全球总决赛的虚拟少女',
    scenario: '群里大家一起熬夜看 S 赛总决赛'
  });
  tavern.bindCharacter({ isPrivate: false, groupId: '10001' }, card.id);

  const bot = new Bot(store);
  bot.tavernManager = tavern;
  bot.onebot = async (action, params) => {
    if (action === 'send_group_msg') {
      sentMessages.push(params);
      return { message_id: sentMessages.length };
    }
    if (action === 'get_group_member_info') {
      return { role: params.user_id === '55555' ? 'admin' : 'member' };
    }
    return {};
  };

  globalThis.fetch = async (url, options = {}) => {
    if (String(url).includes('chat/completions')) {
      const body = JSON.parse(options.body);
      llmRequests.push(body);
      const reply = nextModelReplies.shift() || '收到！';
      return Response.json({
        id: 'chat-1',
        usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
        choices: [{ message: { content: reply }, finish_reason: 'stop' }]
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  const mockLolesports = {
    async discoverWorldsOverview() {
      return {
        live: [{
          matchId: 'm-live-1',
          startTime: '2026-11-15T11:00:00Z',
          state: 'inProgress',
          leagueSlug: 'worlds',
          tournamentName: 'Worlds 2026',
          bestOf: 5,
          blueCode: 'BLG',
          redCode: 'GEN',
          blueName: 'BLG',
          redName: 'GEN',
          scores: { blue: 0, red: 0 },
          games: [{ id: 'g-live-1', number: 1, state: 'inProgress' }]
        }],
        upcoming: [],
        completed: []
      };
    },
    async getEventDetails() {
      return {
        matchId: 'm-live-1',
        state: 'inProgress',
        bestOf: 5,
        blueCode: 'BLG',
        redCode: 'GEN',
        blueName: 'BLG',
        redName: 'GEN',
        scores: { blue: 0, red: 0 },
        games: [{ id: 'g-live-1', number: 1, state: 'inProgress' }]
      };
    },
    async getLiveMatches() {
      return [];
    },
    async getWindow() {
      return {
        gameMetadata: sampleMetadata,
        frames: [makeFrame({ ts: '2026-11-15T11:01:00Z', blueGold: 3000, redGold: 3000 })]
      };
    }
  };

  const worldsStore = new WorldsCommentaryStore(dir);
  worldsStore.addAdminQq('88888');
  worldsStore.updateSettings({ freeChatCooldownSeconds: 0, commentaryCooldownSeconds: 0 });
  const service = new WorldsCommentaryService({
    store: worldsStore,
    lolesports: mockLolesports,
    bot,
    configStore: store,
    tavernManager: tavern
  });
  const commands = new WorldsCommentaryCommands({
    store: worldsStore,
    service,
    bot,
    configStore: store
  });
  bot.worldsCommentary = service;
  bot.worldsCommentaryCommands = commands;

  // 1. 普通群友不 @bot 说话：此时必须被忽略
  const rBefore = bot.receive({
    post_type: 'message', message_type: 'group', group_id: 10001, user_id: 22222, self_id: 90001, message_id: 1,
    sender: { role: 'member', nickname: '路人甲' },
    message: [{ type: 'text', data: { text: '一会儿谁能赢啊' } }]
  });
  assert.equal(rBefore.ignored, 'not_mentioned');

  // 2. 普通群友自然语言尝试开启解说：静默忽略，状态不变；显式 /解说 开 被拒绝
  const rNonAdminNatural = bot.receive({
    post_type: 'message', message_type: 'group', group_id: 10001, user_id: 22222, self_id: 90001, message_id: 2,
    sender: { role: 'member', nickname: '路人甲' },
    message: [{ type: 'text', data: { text: '开启世界赛解说' } }]
  });
  assert.equal(rNonAdminNatural.ignored, 'not_mentioned');

  await bot.receive({
    post_type: 'message', message_type: 'group', group_id: 10001, user_id: 22222, self_id: 90001, message_id: 3,
    sender: { role: 'member', nickname: '路人甲' },
    message: [{ type: 'text', data: { text: '/解说 开' } }]
  });
  assert.match(sentMessages.at(-1).message[0].data.text, /仅限已设置的解说管理员/);
  assert.equal(worldsStore.getSession('10001'), null);

  // 3. 指定管理员 QQ 88888 发话自然唤醒解说
  await bot.receive({
    post_type: 'message', message_type: 'group', group_id: 10001, user_id: 88888, self_id: 90001, message_id: 4,
    sender: { role: 'member', nickname: '解说管理员' },
    message: [{ type: 'text', data: { text: '开启世界赛解说' } }]
  });
  assert.equal(worldsStore.getSession('10001')?.active, true);
  // 应先发开启通知，紧接着按酒馆角色（爱弥斯）发送首条比赛解说且清洗掉了 [[TAVERN_EMOTION]]
  assert.match(sentMessages[1].message[0].data.text, /已解除 @ 限制/);
  assert.match(sentMessages[2].message[0].data.text, /Knight 选了阿狸/);
  assert.doesNotMatch(sentMessages[2].message[0].data.text, /TAVERN_EMOTION/);
  // LLM system prompt 确实包含了酒馆人设与实时战况
  assert.match(llmRequests[0].messages[0].content, /爱弥斯/);
  assert.match(llmRequests[0].messages[1].content, /BLG.*GEN/);
  // 酒馆情绪引擎被更新 (+3 joy -> 53 default 50)
  const emoAfterStart = tavern.emotions.get(card.id, { isPrivate: false, groupId: '10001' }, 'group');
  assert.equal(emoAfterStart.mood, '兴奋观赛中');

  // 4. 水贴 ("666") 不触发表演，不调用 LLM
  const llmCountBeforeSpam = llmRequests.length;
  const rSpam = bot.receive({
    post_type: 'message', message_type: 'group', group_id: 10001, user_id: 22222, self_id: 90001, message_id: 5,
    sender: { role: 'member', nickname: '路人甲' },
    message: [{ type: 'text', data: { text: '666' } }]
  });
  assert.equal(rSpam.ignored, 'not_mentioned');
  assert.equal(llmRequests.length, llmCountBeforeSpam);

  // 5. 开启期间普通群友不 @bot 直接聊比赛 -> 免 @ 自动回复，且回复消息不带 @，携带实时战况与酒馆人设！
  const rFree = bot.receive({
    post_type: 'message', message_type: 'group', group_id: 10001, user_id: 22222, self_id: 90001, message_id: 6,
    sender: { role: 'member', nickname: '路人甲' },
    message: [{ type: 'text', data: { text: '感觉这把中路线权很关键啊，打野要不要先保中' } }]
  });
  assert.equal(rFree.accepted, true);
  for (let i = 0; i < 30 && bot.active > 0; i += 1) await new Promise(r => setTimeout(r, 10));
  const freeReply = sentMessages.at(-1);
  assert.equal(freeReply.message.some(s => s.type === 'at'), false, '免 @ 回复不应强行 @ 群友');
  assert.match(freeReply.message[0].data.text, /Xun 的蝎子/);
  const freeReqPrompt = llmRequests[1].messages.map(m => m.content).join('\n');
  assert.match(freeReqPrompt, /免 @ 联合观赛规则/);
  assert.match(freeReqPrompt, /爱弥斯/);

  const emoBeforeSilent = { ...tavern.emotions.get(card.id, { isPrivate: false, groupId: '10001' }, 'group') };

  // 5b. 最小冷却（5 秒）窗口内连续刷话应直接被冷却拦截，不额外调模型
  const rTooFast = bot.receive({
    post_type: 'message', message_type: 'group', group_id: 10001, user_id: 33333, self_id: 90001, message_id: 70,
    sender: { role: 'member', nickname: '路人乙' },
    message: [{ type: 'text', data: { text: '确实这波视野好重要' } }]
  });
  assert.equal(rTooFast.ignored, 'not_mentioned');

  // 清除冷却，验证模型判断无需插话并返回 [[QQ_SILENT]] 时：不发送群消息、不污染酒馆情绪值
  worldsStore.upsertSession('10001', { lastFreeChatAt: 0 });
  const sentCountBeforeSilent = sentMessages.length;
  const rSilent = bot.receive({
    post_type: 'message', message_type: 'group', group_id: 10001, user_id: 33333, self_id: 90001, message_id: 7,
    sender: { role: 'member', nickname: '路人乙' },
    message: [{ type: 'text', data: { text: '今晚外卖点点什么好呢' } }]
  });
  assert.equal(rSilent.accepted, true);
  for (let i = 0; i < 30 && bot.active > 0; i += 1) await new Promise(r => setTimeout(r, 10));
  assert.equal(sentMessages.length, sentCountBeforeSilent);
  const emoAfterSilent = tavern.emotions.get(card.id, { isPrivate: false, groupId: '10001' }, 'group');
  assert.equal(emoAfterSilent.mood, emoBeforeSilent.mood);
  assert.equal(emoAfterSilent.joy, emoBeforeSilent.joy);
  assert.equal(worldsStore.snapshot().stats.freeChatSilent, 1);

  // 7. 管理员发「/解说 停」或 QQ 群管理停掉后，立刻恢复 @ 限制
  await bot.receive({
    post_type: 'message', message_type: 'group', group_id: 10001, user_id: 55555, self_id: 90001, message_id: 8,
    sender: { role: 'admin', nickname: '群管理' },
    message: [{ type: 'text', data: { text: '/解说 停' } }]
  });
  assert.equal(worldsStore.getSession('10001')?.active, false);

  const rAfterStop = bot.receive({
    post_type: 'message', message_type: 'group', group_id: 10001, user_id: 22222, self_id: 90001, message_id: 9,
    sender: { role: 'member', nickname: '路人甲' },
    message: [{ type: 'text', data: { text: '还有下一把不' } }]
  });
  assert.equal(rAfterStop.ignored, 'not_mentioned');

  bot.close();
  service.close();
});

test('未开赛自动进入 waiting 守候并于开赛切换 live，以及 /解说 回放 完整试播链路', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-worlds-wait-'));
  const sentMessages = [];
  let isLiveNow = false;
  let frameStep = 0;
  const replayFrames = [
    makeFrame({ ts: '2026-11-08T22:01:00Z', blueGold: 2500, redGold: 2500 }),
    makeFrame({ ts: '2026-11-08T22:08:00Z', blueGold: 15000, redGold: 13000, blueKills: 1, knightKills: 1, chovyDeaths: 1, blueDragons: ['fire'] }),
    makeFrame({ ts: '2026-11-08T22:32:00Z', gameState: 'finished', blueGold: 61000, redGold: 52000, blueKills: 10, redKills: 4, blueBarons: 1, blueTowers: 9 })
  ];

  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = {
    config: {
      ...defaultConfig(),
      enabled: true,
      botId: '90001',
      deepseekKey: 'sk-test',
      webSearchEnabled: false,
      allowedGroups: [{ id: '10002', ds: true }]
    }
  };
  const bot = new Bot(store);
  bot.onebot = async (action, params) => {
    if (action === 'send_group_msg') sentMessages.push(params.message[0].data.text);
    return {};
  };
  bot.askAuxModel = async ({ messages }) => `实时点评：${messages[1].content.slice(0, 24)}`;

  const mockApi = {
    async discoverWorldsOverview() {
      return {
        live: [],
        upcoming: [{
          matchId: 'finals-gen-blg',
          startTime: '2026-11-14T19:00:00Z',
          state: 'unstarted',
          leagueSlug: 'worlds',
          tournamentName: 'Worlds 2026',
          bestOf: 5,
          blueCode: 'GEN',
          redCode: 'BLG',
          scores: { blue: 0, red: 0 },
          games: [{ id: 'g-fin-1', number: 1, state: 'unstarted' }]
        }],
        completed: [{
          matchId: 'semi-blg-t1',
          startTime: '2026-11-08T22:00:00Z',
          state: 'completed',
          leagueSlug: 'worlds',
          tournamentName: 'Worlds 2026',
          bestOf: 5,
          blueCode: 'BLG',
          redCode: 'T1',
          scores: { blue: 3, red: 2 },
          games: [{ id: 'g-rep-1', number: 1, state: 'completed' }]
        }]
      };
    },
    async getLiveMatches() {
      return isLiveNow ? [{
        matchId: 'finals-gen-blg',
        state: 'inProgress',
        leagueSlug: 'worlds',
        bestOf: 5,
        blueCode: 'GEN',
        redCode: 'BLG',
        scores: { blue: 0, red: 0 }
      }] : [];
    },
    async getEventDetails(matchId) {
      if (matchId === 'finals-gen-blg') {
        return {
          matchId,
          state: isLiveNow ? 'inProgress' : 'unstarted',
          bestOf: 5,
          blueCode: 'GEN',
          redCode: 'BLG',
          scores: { blue: 0, red: 0 },
          games: [{ id: 'g-fin-1', number: 1, state: isLiveNow ? 'inProgress' : 'unstarted' }]
        };
      }
      return {
        matchId: 'semi-blg-t1',
        state: 'completed',
        bestOf: 5,
        blueCode: 'BLG',
        redCode: 'T1',
        scores: { blue: 3, red: 2 },
        games: [{ id: 'g-rep-1', number: 1, state: 'completed' }]
      };
    },
    async getWindow(_gameId, { startingTime = '' } = {}) {
      if (startingTime) {
        const frame = replayFrames[Math.min(frameStep++, replayFrames.length - 1)];
        return { gameMetadata: sampleMetadata, frames: [frame] };
      }
      return { gameMetadata: sampleMetadata, frames: [replayFrames[0]] };
    }
  };

  const worldsStore = new WorldsCommentaryStore(dir);
  worldsStore.updateSettings({ commentaryCooldownSeconds: 0 });
  const service = new WorldsCommentaryService({
    store: worldsStore,
    lolesports: mockApi,
    bot,
    configStore: store
  });

  // 1. Waiting -> Live transition
  await service.startSession({ groupId: '10002', mode: 'live', actor: { userId: '88888' } });
  assert.equal(worldsStore.getSession('10002').mode, 'waiting');
  assert.equal(worldsStore.getSession('10002').matchTitle, 'GEN vs BLG');

  isLiveNow = true;
  await service.pollGroup('10002', { force: true });
  assert.equal(worldsStore.getSession('10002').mode, 'live');
  assert.ok(sentMessages.some(t => /实时点评/.test(t)));

  // 2. Replay playback from frame 0 through finished
  await service.stopSession('10002');
  frameStep = 0;
  await service.startSession({ groupId: '10002', mode: 'replay', query: 'BLG', actor: { userId: '88888' } });
  assert.equal(worldsStore.getSession('10002').mode, 'replay');
  await service.pollGroup('10002', { force: true }); // step 0 -> game_start
  await service.pollGroup('10002', { force: true }); // step 1 -> first_blood + dragon
  await service.pollGroup('10002', { force: true }); // step 2 -> game_end & finish replay
  assert.equal(worldsStore.getSession('10002').active, false);
  assert.ok(sentMessages.some(t => /回放试播结束/.test(t)));

  bot.close();
  service.close();
});

test('私聊目标 (private:1219853295) 与 2 分钟回放测试：只发私聊、自动注入私聊战况上下文并于到期后自动收工', async t => {
  assert.deepEqual(parseTargetKey('10001'), {
    targetKey: '10001',
    isPrivate: false,
    targetType: 'group',
    targetId: '10001',
    groupId: '10001',
    userId: ''
  });
  assert.deepEqual(parseTargetKey('private:1219853295'), {
    targetKey: 'private:1219853295',
    isPrivate: true,
    targetType: 'private',
    targetId: '1219853295',
    groupId: '',
    userId: '1219853295'
  });
  assert.equal(parseTargetKey('private:abc'), null);

  const dir = mkdtempSync(join(tmpdir(), 'qqbot-worlds-priv-'));
  const prevFetch = globalThis.fetch;
  const privateSent = [];
  const groupSent = [];
  const llmRequests = [];
  const modelReplies = [
    '哇，BLG vs T1 第1局开打啦！Knight 阿狸这手对线超有压迫感~',
    '现在 BLG 小龙节奏领先，Chovy 还没完全发育起来哦！'
  ];

  t.after(() => {
    globalThis.fetch = prevFetch;
    rmSync(dir, { recursive: true, force: true });
  });

  const store = {
    config: {
      ...defaultConfig(),
      enabled: true,
      botId: '90001',
      deepseekUrl: 'https://api.deepseek.com/v1',
      deepseekKey: 'sk-test-private',
      model: 'deepseek-chat',
      webSearchEnabled: false,
      cooldownSeconds: 0,
      allowedGroups: [{ id: '10001', ds: true, video: false }],
      allowedPrivateUsers: ['1219853295', '99999'],
      personaMode: 'tavern'
    }
  };

  const tavern = new TavernManager(dir);
  const card = tavern.saveCharacter('aemes-priv', {
    name: '爱弥斯',
    personality: '爱看电竞直播的俏皮少女',
    description: '私聊陪看世界赛的虚拟搭档',
    scenario: '和管理员一对一私聊看 S 赛回放'
  });
  tavern.bindCharacter({ isPrivate: true, userId: '1219853295' }, card.id);

  const bot = new Bot(store);
  bot.tavernManager = tavern;
  bot.onebot = async (action, params) => {
    if (action === 'send_private_msg') {
      privateSent.push(params);
      return { message_id: privateSent.length };
    }
    if (action === 'send_group_msg') {
      groupSent.push(params);
      return { message_id: groupSent.length };
    }
    return {};
  };

  globalThis.fetch = async (url, options = {}) => {
    if (String(url).includes('chat/completions')) {
      const body = JSON.parse(options.body);
      llmRequests.push(body);
      const reply = modelReplies.shift() || '收到！';
      return Response.json({
        id: 'chat-priv-1',
        choices: [{ message: { content: reply }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 90, completion_tokens: 30, total_tokens: 120 }
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  const replayFrames = [
    makeFrame({ ts: '2026-11-08T22:14:10Z', gameState: 'in_game', blueGold: 2500, redGold: 2500 }),
    makeFrame({ ts: '2026-11-08T22:18:10Z', gameState: 'in_game', blueGold: 12500, redGold: 11200, blueKills: 1, knightKills: 1, chovyDeaths: 1 })
  ];
  const mockApi = {
    async discoverWorldsOverview() {
      return {
        live: [],
        upcoming: [],
        completed: [{
          matchId: '115660540726095121',
          startTime: '2026-11-08T22:00:00Z',
          state: 'completed',
          leagueSlug: 'worlds',
          tournamentName: 'Worlds 2026',
          bestOf: 5,
          blueCode: 'BLG',
          redCode: 'T1',
          scores: { blue: 3, red: 1 },
          games: [{ id: '115660540726095122', number: 1, state: 'completed' }]
        }]
      };
    },
    async getEventDetails() {
      return {
        matchId: '115660540726095121',
        state: 'completed',
        bestOf: 5,
        blueCode: 'BLG',
        redCode: 'T1',
        scores: { blue: 3, red: 1 },
        games: [{ id: '115660540726095122', number: 1, state: 'completed' }]
      };
    },
    async getLiveMatches() { return []; },
    async getWindow(_gameId, { startingTime = '' } = {}) {
      return {
        gameMetadata: sampleMetadata,
        frames: [startingTime ? replayFrames[1] : replayFrames[0]]
      };
    }
  };

  const worldsStore = new WorldsCommentaryStore(dir);
  worldsStore.addAdminQq('1219853295');
  const service = new WorldsCommentaryService({
    store: worldsStore,
    lolesports: mockApi,
    bot,
    configStore: store,
    tavernManager: tavern
  });
  const commands = new WorldsCommentaryCommands({
    store: worldsStore,
    service,
    bot,
    configStore: store
  });
  bot.worldsCommentary = service;
  bot.worldsCommentaryCommands = commands;

  // 非管理员私聊不可开启测试
  await bot.receive({
    post_type: 'message',
    message_type: 'private',
    self_id: 90001,
    user_id: 99999,
    message_id: 1,
    message: [{ type: 'text', data: { text: '/解说 测试 BLG 2' } }]
  });
  assert.equal(privateSent.length, 1);
  assert.match(privateSent[0].message[0].data.text, /解说管理员名单/);
  assert.equal(worldsStore.getSession('private:99999'), null);

  // 管理员私聊 1219853295 发送 /解说 测试 BLG 2
  await bot.receive({
    post_type: 'message',
    message_type: 'private',
    self_id: 90001,
    user_id: 1219853295,
    message_id: 2,
    sender: { nickname: '测试管理员' },
    message: [{ type: 'text', data: { text: '/解说 测试 BLG 2' } }]
  });

  const privSession = worldsStore.getSession('private:1219853295');
  assert.ok(privSession?.active);
  assert.equal(privSession.targetType, 'private');
  assert.equal(privSession.targetId, '1219853295');
  assert.equal(privSession.mode, 'replay');
  assert.equal(privSession.testDurationSeconds, 120);
  assert.equal(privSession.replayStepSeconds, 240);
  assert.equal(privSession.replayCooldownOverrideSeconds, 8);
  assert.equal(groupSent.length, 0, '私聊测试严禁向任何群发消息');
  assert.equal(privateSent.length, 3, '应收到开播提示 + 第 1 条解说');
  assert.match(privateSent[1].message[0].data.text, /120 秒回放测试模式/);
  assert.match(privateSent[2].message[0].data.text, /Knight/);

  // 测试期间私聊直接提问，应注入当前战况与酒馆角色上下文
  const rFollowUp = bot.receive({
    post_type: 'message',
    message_type: 'private',
    self_id: 90001,
    user_id: 1219853295,
    message_id: 3,
    sender: { nickname: '测试管理员' },
    message: [{ type: 'text', data: { text: '现在局势怎么样？' } }]
  });
  assert.equal(rFollowUp.accepted, true);
  for (let i = 0; i < 30 && bot.active > 0; i += 1) await new Promise(r => setTimeout(r, 10));
  assert.equal(privateSent.length, 4);
  assert.match(privateSent[3].message[0].data.text, /小龙节奏领先/);
  const followUpSys = llmRequests[1].messages.filter(m => m.role === 'system').map(m => m.content).join('\n');
  assert.match(followUpSys, /BLG vs T1/);

  // 模拟到达 2 分钟测试期限 -> 下一次 tick/poll 自动发送结束总结并关闭会话
  worldsStore.upsertSession('private:1219853295', { expiresAt: Date.now() - 100 });
  await service.pollGroup('private:1219853295');
  assert.equal(worldsStore.getSession('private:1219853295').active, false);
  assert.equal(groupSent.length, 0, '全程不能向群聊发消息');
  assert.equal(privateSent.length, 5);
  assert.match(privateSent[4].message[0].data.text, /120 秒世界赛回放测试结束.*共播报 1 条解说/);

  bot.close();
  service.close();
});

test('世界赛解说支持 CQ 字符串解析并在模型返回前停用时中止发送', async () => {
  const { parseWorldsCommand } = await import('../src/worlds-commentary/commands.mjs');
  const { WorldsCommentaryService } = await import('../src/worlds-commentary/service.mjs');
  assert.deepEqual(
    parseWorldsCommand({
      message_type: 'group',
      self_id: 10001,
      message: '[CQ:reply,id=123][CQ:at,qq=20002][CQ:face,id=14] /解说 赛况'
    }),
    { kind: 'status', natural: false }
  );

  let sentCount = 0;
  let session = { active: true, sessionId: 's1', groupId: '10003', blueCode: 'BLG', redCode: 'T1', gameNumber: 1, mode: 'live', matchTitle: 'BLG vs T1' };
  const svc = new WorldsCommentaryService({
    store: {
      getSettings: () => ({ enabled: true, tavernToneEnabled: false }),
      getSession: () => session,
      upsertSession() {},
      appendHighlight() {},
      recordStat() {}
    },
    lolesports: {},
    bot: {
      askAuxModel: async () => {
        session = { ...session, active: false }; // 模拟生成期间收到 /解说 停
        return '精彩的团战！';
      },
      onebot: async () => { sentCount += 1; },
      log() {}
    },
    configStore: { config: { enabled: true, allowedGroups: ['10003'] } }
  });
  await svc.emitCommentary(
    session,
    {
      gameState: 'in_game',
      gameClock: '10:00',
      goldDiff: 500,
      blue: { code: 'BLG', totalKills: 3, towers: 2, inhibitors: 0, barons: 0, dragonsCn: [], players: [] },
      red: { code: 'T1', totalKills: 2, towers: 1, inhibitors: 0, barons: 0, dragonsCn: [], players: [] }
    },
    [{ kind: 'kill', headline: '团战' }],
    { enabled: true }
  );
  assert.equal(sentCount, 0);
  svc.close();
});
