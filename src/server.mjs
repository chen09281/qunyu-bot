import { Operations } from './operations.mjs';
import { createServer } from 'node:http';
import { closeSync, constants, createReadStream, existsSync, fstatSync, lstatSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join, dirname, extname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash, createHmac } from 'node:crypto';
import { filterAdminConfigPatch, normalizeGroups, openStore, publicConfig, safeEqual, token, verifyPassword, workspacePublicConfig } from './config.mjs';
import { modelConfig, profileConfig } from './model-provider.mjs';
import { publicModelLibrary, libraryRevision, importLegacyModels, validateModelProfiles } from './model-library.mjs';
import { Bot, groupRule } from './bot.mjs';
import { RuntimeLogStore } from './runtime-logs.mjs';
import { GroupHealthService } from './group-health.mjs';
import { ScheduledChat } from './scheduled-chat.mjs';
import { ScheduledGC } from './scheduled-gc.mjs';
import { ServerStatus } from './server-status.mjs';
import { Conversations } from './conversations.mjs';
import { Napcat } from './napcat.mjs';
import { createQQSmsLogin } from './qq-sms-login.mjs';
import { OnebotWsServer } from './onebot-ws.mjs';
import { registerRuntime } from './runtime.mjs';
import { LinkParser, socialLink } from './social-links.mjs';
import { BilibiliSession } from './bilibili-session.mjs';
import { DouyinSession } from './douyin-session.mjs';
import { DouyinBrowser } from './douyin-browser.mjs';
import { DouyinChallengeCoordinator } from './douyin-lookup.mjs';
import { AdminSessions, sessionSeconds } from './admin-sessions.mjs';
import { ROLE_LEVEL, WorkspaceAccounts, hasMinRole } from './workspace-accounts.mjs';
import { AdminSms, AdminSmsError, maskSmsPhone, normalizeSmsPhone } from './admin-sms.mjs';
import { DocumentGenerator } from './documents.mjs';
import { CheckinService } from './checkin/service.mjs';
import { SubscriptionService } from './subscriptions/service.mjs';
import { SubscriptionCommands } from './subscriptions/commands.mjs';
import { readBilibiliFeed } from './subscriptions/bilibili-feed.mjs';
import { readDouyinFeed } from './subscriptions/douyin-feed.mjs';
import { HealthCenter } from './subscriptions/health.mjs';
import { EmailAlerts } from './email-alerts.mjs';
import { MusicService } from './music.mjs';
import { TokenUsageService } from './token-usage.mjs';
import { GameCalendarService } from './game-calendar/service.mjs';
import { GameCalendarCommands } from './game-calendar/commands.mjs';
import { tokenToolResponse } from './checkin/token-tool/downloads.mjs';
import { healthToolResponse } from './health-planner/tool-downloads.mjs';
import { TavernManager } from './tavern/tavern-manager.mjs';
import { TavernCommands } from './tavern/commands.mjs';
import { normalizeCardData } from './tavern/card-parser.mjs';
import { DEFAULT_EMOTION_STATE, EMOTION_METRICS, EMOTION_TRIGGER_TEMPLATES } from './tavern/emotions.mjs';
import { CardRenderer } from './card-renderer.mjs';
import { FunStore, defaultFunSettings } from './fun/store.mjs';
import { FunService } from './fun/service.mjs';
import { FunCommands } from './fun/commands.mjs';
import { HealthPlannerStore, assertValidDayKey } from './health-planner/store.mjs';
import { normalizeWatchDayPayload, summarizeWatchDay } from './health-planner/watch-day.mjs';
import { HealthPlannerService } from './health-planner/service.mjs';
import { HealthPlannerCommands } from './health-planner/commands.mjs';
import { beijingDateParts, normalizeMealTag, normalizeProfile } from './health-planner/nutrition.mjs';
import { buildHealthMonitorReport, exportHealthMonitorReport } from './health-planner/monitor-report.mjs';
import { WorldsCommentaryStore, parseTargetKey } from './worlds-commentary/store.mjs';
import { LoLEsportsClient } from './worlds-commentary/lolesports.mjs';
import { WorldsCommentaryService } from './worlds-commentary/service.mjs';
import { WorldsCommentaryCommands } from './worlds-commentary/commands.mjs';
import { AuthAttemptGuard, quarantineCorruptFile, redactSecrets, sanitizeJsonValue, validHostHeader } from './security.mjs';
import { createEncryptedBackup, inspectEncryptedBackup } from './backup.mjs';
import { MemoryStore, MemoryCommands } from './memory-store.mjs';
import { KnowledgeBase, KnowledgeCommands } from './knowledge-base.mjs';
import { ReminderService, ReminderCommands, parseReminderTime } from './reminders.mjs';
import { CustomCommandStore, CustomCommandDispatcher } from './custom-commands.mjs';
import { OnebotEventHandler } from './onebot-events.mjs';
import { WebSummaryCommands } from './web-summary.mjs';
import { AutoBackupService } from './auto-backup.mjs';
import { generateRecoveryCodes, generateTotpSecret, totpUri, verifyTotpCode } from './totp.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }
function parseHealthUserId(value) {
  const userId = String(value ?? '').trim();
  if (!userId || userId.length > 64) throw new HttpError(400, 'userId 无效');
  return userId;
}
function normalizeAdminMealType(raw, fallback = '') {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const tag = normalizeMealTag(raw);
  if (!tag) throw new HttpError(400, '餐次标签不能为空');
  return tag;
}
function parseNonNegNumber(value, label, { required = false, max = 50000 } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) throw new HttpError(400, `${label} 不能为空`);
    return undefined;
  }
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0 || num > max) throw new HttpError(400, `${label} 需在 0–${max} 之间`);
  return num;
}
function parseBeijingLoggedAt(day, loggedAtInput, timeInput) {
  if (loggedAtInput !== undefined && loggedAtInput !== null && loggedAtInput !== '') {
    const ms = Number(loggedAtInput);
    if (Number.isFinite(ms) && ms > 0) return ms;
    const parsed = Date.parse(String(loggedAtInput));
    if (Number.isFinite(parsed)) return parsed;
    throw new HttpError(400, '记录时间格式无效');
  }
  const cleanTime = String(timeInput ?? '').trim();
  if (!cleanTime) return undefined;
  if (!/^([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/.test(cleanTime)) throw new HttpError(400, '时间格式需为 HH:mm');
  const sec = cleanTime.length === 5 ? `${cleanTime}:00` : cleanTime;
  return Date.parse(`${day}T${sec}+08:00`);
}
function sanitizeMealItemsInput(items) {
  if (!Array.isArray(items)) return undefined;
  return items.filter(item => item && typeof item === 'object').slice(0, 40).map(item => ({
    name: String(item.name || '').trim().slice(0, 60) || '食物',
    grams: Number.isFinite(Number(item.grams)) ? Math.max(0, Number(item.grams)) : 0,
    ...(item.portionText ? { portionText: String(item.portionText).trim().slice(0, 40) } : {}),
    calories: Number.isFinite(Number(item.calories)) ? Math.max(0, Math.round(Number(item.calories))) : 0,
    proteinG: Number.isFinite(Number(item.proteinG)) ? Math.max(0, Math.round(Number(item.proteinG) * 10) / 10) : 0,
    ...(Number.isFinite(Number(item.carbsG)) ? { carbsG: Math.max(0, Math.round(Number(item.carbsG) * 10) / 10) } : {}),
    ...(Number.isFinite(Number(item.fatG)) ? { fatG: Math.max(0, Math.round(Number(item.fatG) * 10) / 10) } : {})
  }));
}
function runHealthMutation(fn) {
  try { return fn(); }
  catch (error) {
    if (error instanceof HttpError) throw error;
    const msg = String(error?.message || '健康数据操作失败');
    throw new HttpError(msg.includes('不存在') ? 404 : 400, msg);
  }
}
function modelTestError(error) {
  const message = redactSecrets(String(error?.message || '未知错误')).slice(0, 300), status = /^上游 HTTP (\d{3})$/.exec(message)?.[1];
  if (status === '404') return '模型不存在或当前账号无权限，请检查模型 ID、渠道映射和账号权限';
  if (['401', '403'].includes(status)) return 'API Key 无效或当前渠道没有访问权限';
  if (status === '429') return '模型额度不足或触发上游限流，请检查账户额度和限流设置';
  return message;
}
async function body(req, limit = 128 * 1024) {
  let size = 0; const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, '请求体过大');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
function parseJSON(raw) {
  try {
    const value = JSON.parse(raw.toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return sanitizeJsonValue(value);
  } catch { throw new HttpError(400, '请求必须为 JSON 对象'); }
}
function initializeAdminSetupCode(path) {
  try {
    writeFileSync(path, token() + '\n', { mode: 0o600, flag: 'wx' });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size !== 65 || (stat.mode & 0o077) !== 0) throw new Error('管理员初始化码文件无效');
    const code = readFileSync(fd, 'utf8').trim();
    if (!/^[a-f0-9]{64}$/.test(code)) throw new Error('管理员初始化码文件无效');
    return code;
  } finally { closeSync(fd); }
}
export async function createApplication(options = {}) {
  const dataDir = resolve(options.dataDir || process.env.DATA_DIR || join(root, 'data'));
  const store = await openStore(dataDir, options.initialPassword ?? process.env.ADMIN_PASSWORD ?? '');
  const adminSetupCodePath = join(dataDir, 'admin-setup-code.txt');
  const adminSetupCode = store.setupRequired ? initializeAdminSetupCode(adminSetupCodePath) : '';
  const sessions = new AdminSessions(join(dataDir, 'admin-sessions.sqlite'), options.sessionOptions);
  const workspaceAccounts = new WorkspaceAccounts(sessions.db, options.sessionOptions);
  const smsOptions = options.smsOptions || {};
  const smsSecret = smsOptions.secret ?? process.env.ADMIN_SMS_OTP_SECRET ?? '';
  const douyinChallenge = options.douyinChallenge || new DouyinChallengeCoordinator({ dataDir, ...options.douyinChallengeOptions });
  const runtimeLogs = new RuntimeLogStore(join(dataDir, 'runtime-logs.sqlite'), options.runtimeLogsOptions);
  const bot = new Bot(store, new Conversations(join(dataDir, 'conversations.sqlite')), new LinkParser(dataDir), new DocumentGenerator(dataDir), { dataDir, douyinChallenge, runtimeLogs }), authGuard = new AuthAttemptGuard(), pwdGuard = new AuthAttemptGuard({ ipMaxAttempts: 20 }), actionRate = new Map(), pendingTotp = new Map();
  const groupHealth = new GroupHealthService(store, bot, { runtimeLogs, ...options.groupHealthOptions });
  bot.groupHealth = groupHealth;
  bot.onAccountChanged = (next, prev) => groupHealth.onAccountChanged(next, prev);
  const sms = typeof smsOptions.provider?.send === 'function' && typeof smsSecret === 'string' && Buffer.byteLength(smsSecret) >= 32
    ? new AdminSms(sessions.db, { onDeliveryFailure: () => bot.log('warn', '管理员短信投递失败'), ...smsOptions, secret: smsSecret })
    : null;
  if (!options.douyinChallenge && !options.douyinChallengeOptions?.log) douyinChallenge.log = (level, message) => bot.log(level, message);
  const limitAction = (key, maxPerMinute = 20) => {
    const now = Date.now();
    for (const [k, rec] of actionRate) if (now - rec.start > 60_000) actionRate.delete(k);
    if (!actionRate.has(key) && actionRate.size >= 1000) throw new HttpError(429, '操作请求过多，请稍后再试');
    const rec = actionRate.get(key) || { start: now, count: 0 };
    rec.count++;
    actionRate.set(key, rec);
    if (rec.count > maxPerMinute) throw new HttpError(429, '操作过于频繁，请一分钟后重试');
  };
  async function assertCurrentPassword(req, currentPassword, errorMessage = '当前密码错误', account = store.admin) {
    const ip = req.socket.remoteAddress || '';
    const pwdKey = `pwd:${account.username}`;
    const pwdCheck = pwdGuard.check(ip, pwdKey);
    if (!pwdCheck.allowed) throw new HttpError(429, pwdCheck.message);
    if (typeof currentPassword !== 'string' || currentPassword.length > 256 || !await verifyPassword(currentPassword, account)) {
      pwdGuard.recordFailure(pwdKey, ip);
      throw new HttpError(400, errorMessage);
    }
    pwdGuard.reset(pwdKey, ip);
  }
  const tokenUsage = new TokenUsageService(dataDir, options.tokenUsageOptions);
  tokenUsage.importHistory(bot.conversations.usageHistory());
  const officialUsagePath = join(dataDir, 'official-usage.json');
  if (existsSync(officialUsagePath)) {
    try { tokenUsage.importOfficial(JSON.parse(readFileSync(officialUsagePath, 'utf8'))); }
    catch (error) {
      const backup = quarantineCorruptFile(officialUsagePath);
      console.error(`[server] official-usage.json 已损坏，已隔离至 ${backup || officialUsagePath}: ${error.message}`);
    }
  }
  tokenUsage.importScopeHistory(bot.conversations.scopeUsageHistory());
  bot.tokenUsage = tokenUsage;
  bot.music = new MusicService(dataDir, { linkParser: bot.links, linkConfig: store.config, ...options.musicOptions });
  bot.scheduledChat = new ScheduledChat(dataDir, store, bot, options.scheduledChatOptions);
  const gameCalendar = new GameCalendarService(dataDir, store, { ...options.gameCalendarOptions, log: (level, message, fields) => bot.log(level, message, fields) });
  bot.gameCalendar = gameCalendar;
  bot.gameCalendarCommands = new GameCalendarCommands(store, gameCalendar, { ...options.gameCalendarCommandOptions,
    onebot: (...args) => bot.onebot(...args), log: (level, message, fields) => bot.log(level, message, fields) });
  const secureCookie = options.secureCookie ?? process.env.COOKIE_SECURE === 'true';
  const publicOrigin = options.publicOrigin ?? process.env.PUBLIC_ORIGIN ?? '';
  const onebotWs = new OnebotWsServer(store, {
    dataDir,
    napcatMediaDir: process.env.NAPCAT_MEDIA_DIR ?? '',
    publicOrigin,
    onEvent: event => bot.receive(event),
    onConnect: info => {
      if (info?.selfId) bot.setActiveSelfId(info.selfId);
      options.onebotWsOptions?.onConnect?.(info);
    },
    onAuthFailure: () => bot.noteWebhookAuthFailure?.(),
    log: (level, message, fields) => bot.log(level, message, fields),
    ...options.onebotWsOptions
  });
  bot.onebotWs = onebotWs;
  const napcat = new Napcat(store, bot, { dataDir, onebotWs, ...options.napcatOptions });
  const qqSmsLogin = createQQSmsLogin(options.qqSmsLoginOptions, process.env);
  const qqSmsFailure = error => {
    if (error instanceof HttpError) return error;
    const status = error.code === 'ONEBOT_PROVIDER_MISMATCH'
      ? 400
      : error.code === 'QQ_SMS_UNAVAILABLE'
        ? 503
        : (error.status === 409 || error.status === 429 ? error.status : 502);
    return new HttpError(status, error.message);
  };
  const napcatOnline = async () => {
    try { return (await napcat.status()).qq?.state === 'online'; } catch { return false; }
  };
  const qqSmsBusy = async () => {
    if (!qqSmsLogin.available) return false;
    try { return !['idle', 'error'].includes((await qqSmsLogin.status()).phase); } catch { return false; }
  };
  async function describeQQSms(helperOverride = null, { checkOnebot = true } = {}) {
    const helper = helperOverride || await qqSmsLogin.status();
    const onebotMatched = String(store.config.onebotUrl || '').replace(/\/+$/, '') === qqSmsLogin.onebotUrl;
    const result = {
      ...helper,
      online: false,
      onebotMatched,
      onebot: { reachable: false, online: null },
      account: helper.account ? { userId: helper.account, nickname: '' } : {}
    };
    if (!onebotMatched || !checkOnebot) return result;
    const [statusResult, infoResult] = await Promise.allSettled([bot.onebot('get_status'), bot.onebot('get_login_info')]);
    if (statusResult.status === 'fulfilled') {
      result.onebot = { reachable: true, online: statusResult.value?.online === true };
      const userId = String(infoResult.status === 'fulfilled' ? infoResult.value?.user_id ?? '' : '');
      result.account = {
        userId: userId || helper.account || '',
        nickname: String(infoResult.status === 'fulfilled' ? infoResult.value?.nickname ?? '' : '').slice(0, 100)
      };
      result.online = helper.phase === 'online' && result.onebot.online && /^\d{5,20}$/.test(userId) && (!helper.account || helper.account === userId);
      if (result.online) subscriptions?.resumeAfterQqLogin();
      if (helper.phase === 'online' && !result.online) result.detail = '协议端已报告登录，正在等待 OneBot 真实在线复核';
    } else if (statusResult.status === 'rejected') {
      result.onebot = { reachable: false, online: null, ...napcat.onebotError(statusResult.reason) };
    }
    return result;
  }
  let subscriptions;
  const wakeSubscriptions = () => subscriptions?.resetSendingBackoff();
  const operations = new Operations(dataDir, store, bot, napcat, tokenUsage, {
    onQqOffline: () => subscriptions?.noteQqOffline(), onQqAvailable: () => subscriptions?.resumeAfterQqLogin(),
    onOnline: wakeSubscriptions, onDeliveryVerify: wakeSubscriptions, ...options.operationsOptions
  });
  napcat.onLoginRequired = () => subscriptions?.noteQqOffline();
  napcat.onLoginVerified = () => {
    subscriptions?.resumeAfterQqLogin();
    if (options.groupHealthAutoSync !== false) groupHealth.triggerAutoSync();
  };
  napcat.onSessionInvalid = detail => {
    operations.notifyImmediateOffline(detail).catch(() => bot.log('warn', 'QQ 发送故障复核失败'));
  };
  napcat.onSessionVerified = detail => {
    operations.notifySessionVerified(detail).catch(() => bot.log('warn', 'QQ 发送恢复复核失败'));
  };
  onebotWs.onConnect = info => {
    napcat.context().cache = null;
    if (info?.selfId) bot.setActiveSelfId(info.selfId);
    if (options.groupHealthAutoSync !== false) groupHealth.triggerAutoSync();
    options.onebotWsOptions?.onConnect?.(info);
  };
  onebotWs.onDisconnect = detail => {
    napcat.noteTransportDisconnected(detail);
    operations.notifyImmediateOffline({ kind: 'transport_disconnect', reason: detail?.reason || 'OneBot 反向 WebSocket 连接已断开' })
      .catch(() => bot.log('warn', '反向 WebSocket 断线处理失败'));
  };
  bot.onNapcatOfflineEvent = detail => {
    napcat.noteKickedOffLine(detail);
    operations.notifyImmediateOffline(detail)
      .catch(() => bot.log('warn', 'NapCat 实时离线处理失败'));
  };
  const checkin = new CheckinService(dataDir, store, { ...options.checkinOptions,
    isQqOnline: () => !bot.closed && !bot.accountLoggedOut && operations.qqDeliveryState() !== 'blocked',
    onebot: (...args) => bot.onebot(...args), log: (level, message) => bot.log(level, message) });
  bot.checkin = checkin;
  let emailAlerts;
  subscriptions = new SubscriptionService(dataDir, store, { qqDeliveryState: () => operations.qqDeliveryState(), ...options.subscriptionOptions,
    onHealthChange: snapshot => emailAlerts?.observe(snapshot), onHealthReset: id => emailAlerts?.reset(id),
    cookies: bot.links.cookies,
    readDouyinDirect: (source, readOptions) => readDouyinFeed(source, { ...readOptions, cookies: bot.links.cookies, proxyUrl: '' }),
    readBilibili: (source, readOptions) => readBilibiliFeed(source, { ...readOptions, parser: bot.links, config: store.config }),
    downloadVideo: (url, parseOptions) => {
      const link = socialLink(url);
      if (!link) throw new Error('订阅视频链接不受支持');
      return bot.links.parse(link, store.config, { ...parseOptions, includeLocalFiles: true });
    },
    selfId: async () => String(bot.selfId || (await bot.onebot('get_login_info')).user_id),
    onebot: (...args) => bot.onebot(...args), log: (level, message, fields) => bot.log(level, message, fields) });
  // Older installations may restart in the middle of an already recorded outage.
  const recovery = operations.state.recovery;
  if (subscriptions.state.awaitingQqLogin === undefined && recovery.restoredAt === null
    && (recovery.deliveryBlocked || recovery.observedOfflineAt !== null || recovery.circuitKind === 'manual' || recovery.faultKind === 'confirmed_offline')) subscriptions.noteQqOffline();
  emailAlerts = new EmailAlerts(dataDir, store, { sendMail: mail => operations.sendMail({ ...store.config, smtpUser: mail.from, emailAlertRecipient: mail.to }, mail.subject, mail.text), ...options.emailAlertOptions });
  const health = new HealthCenter(subscriptions, bot.links, emailAlerts, options.healthOptions);
  bot.subscriptionCommands = new SubscriptionCommands(dataDir, store, subscriptions, { ...options.subscriptionCommandOptions,
    onebot: (...args) => bot.onebot(...args), log: (level, message, fields) => bot.log(level, message, fields) });
  const cardRenderer = options.cardRenderer || new CardRenderer(options.cardRendererOptions);
  bot.cardRenderer = cardRenderer;
  const tavern = new TavernManager(dataDir);
  if (tavern.corruptBackup) bot.log('warn', `酒馆配置文件损坏已隔离至 ${tavern.corruptBackup}`);
  const funStore = new FunStore(dataDir);
  if (funStore.corruptBackup) bot.log('warn', `娱乐数据文件损坏已隔离至 ${funStore.corruptBackup}`);
  const funService = new FunService(funStore, {
    cardRenderer,
    tavernManager: tavern,
    askModel: opts => bot.askAuxModel(opts)
  });
  bot.tavernManager = tavern;
  bot.tavernCommands = new TavernCommands(tavern, bot.conversations, {
    ...options.tavernCommandOptions,
    dataDir,
    onebot: (...args) => bot.onebot(...args),
    log: (level, message, fields) => bot.log(level, message, fields),
    store,
    askModel: opts => bot.askAuxModel(opts),
    onRetry: (event, prompt) => bot.retryFromCommand(event, prompt),
    renderEmotionCard: payload => funService.renderEmotionCard(payload)
  });
  bot.funService = funService;
  bot.funCommands = new FunCommands(store, funService, {
    ...options.funCommandOptions,
    onebot: (...args) => bot.onebot(...args),
    log: (level, message, fields) => bot.log(level, message, fields)
  });
  const healthPlannerStore = new HealthPlannerStore(dataDir, options.healthPlannerOptions);
  const healthPlanner = new HealthPlannerService(healthPlannerStore, store, {
    ...options.healthPlannerOptions,
    cardRenderer,
    onebot: (...args) => bot.onebot(...args),
    log: (level, message, fields) => bot.log(level, message, fields),
    askModel: opts => bot.askAuxModel(opts),
    askVisionModel: opts => bot.askAuxModel({ ...opts, purpose: 'health_vision', modelPurpose: 'image' }),
    prepareInputImages: urls => bot.prepareInputImages(urls)
  });
  bot.healthPlannerCommands = new HealthPlannerCommands(store, healthPlanner, {
    dataDir,
    napcatMediaDir: process.env.NAPCAT_MEDIA_DIR ?? '',
    publicOrigin,
    ...options.healthPlannerCommandOptions,
    onebot: (...args) => bot.onebot(...args),
    log: (level, message, fields) => bot.log(level, message, fields)
  });
  const worldsCommentaryStore = new WorldsCommentaryStore(dataDir);
  const worldsLolesports = options.worldsCommentaryLolesports || new LoLEsportsClient(options.worldsCommentaryClientOptions);
  const worldsCommentary = new WorldsCommentaryService({
    store: worldsCommentaryStore,
    lolesports: worldsLolesports,
    bot,
    configStore: store,
    tavernManager: tavern,
    ...options.worldsCommentaryOptions
  });
  bot.worldsCommentary = worldsCommentary;
  bot.worldsCommentaryCommands = new WorldsCommentaryCommands({
    store: worldsCommentaryStore,
    service: worldsCommentary,
    bot,
    configStore: store
  });
  const memoryStore = new MemoryStore(dataDir);
  const knowledgeBase = new KnowledgeBase(dataDir);
  const reminderService = new ReminderService(dataDir, store, { ...options.reminderOptions,
    onebot: (...args) => bot.onebot(...args), getBotId: async () => String((await bot.onebot('get_login_info'))?.user_id || ''),
    log: (level, message, fields) => bot.log(level, message, fields) });
  const customCommandStore = new CustomCommandStore(dataDir);
  const autoBackup = new AutoBackupService(dataDir, store, { ...options.autoBackupOptions,
    log: (level, message, fields) => bot.log(level, message, fields) });
  bot.memoryStore = memoryStore;
  bot.knowledgeBase = knowledgeBase;
  bot.memoryCommands = new MemoryCommands(store, memoryStore, {
    onebot: (...args) => bot.onebot(...args), log: (level, message, fields) => bot.log(level, message, fields) });
  bot.knowledgeCommands = new KnowledgeCommands(store, knowledgeBase, {
    onebot: (...args) => bot.onebot(...args), log: (level, message, fields) => bot.log(level, message, fields) });
  bot.reminderCommands = new ReminderCommands(store, reminderService, {
    onebot: (...args) => bot.onebot(...args), log: (level, message, fields) => bot.log(level, message, fields) });
  bot.customCommandDispatcher = new CustomCommandDispatcher(store, customCommandStore, {
    onebot: (...args) => bot.onebot(...args),
    log: (level, message, fields) => bot.log(level, message, fields),
    onAiPrompt: (event, renderedPrompt, rule) => bot.dispatchSyntheticPrompt(event, renderedPrompt, { source: `custom:${rule.id}` })
  });
  bot.onebotEventHandler = new OnebotEventHandler(store, {
    ...options.onebotEventOptions,
    onebot: (...args) => bot.onebot(...args),
    log: (level, message, fields) => bot.log(level, message, fields),
    funService,
    askModel: async ({ event, prompt, purpose }) => (await bot.askAuxModel({
      event, messages: [{ role: 'user', content: prompt }], purpose, maxTokens: 200
    })) || ''
  });
  bot.webSummaryCommands = new WebSummaryCommands(store, {
    ...options.webSummaryOptions,
    onebot: (...args) => bot.onebot(...args),
    cardRenderer,
    log: (level, message, fields) => bot.log(level, message, fields),
    askModel: async ({ prompt, systemPrompt, purpose }) => (await bot.askAuxModel({
      messages: [
        ...(systemPrompt ? [{ role: 'system', content: systemPrompt }] : []),
        { role: 'user', content: prompt }
      ],
      purpose: purpose || 'web_summary',
      maxTokens: 900
    })) || ''
  });
  const bilibili = new BilibiliSession(dataDir, bot.links.cookies, { ...options.bilibiliOptions,
    onUpdate: () => { bot.resetLinkCache('bilibili'); subscriptions.resetSourceBackoff?.('bilibili'); }, log: (level, message) => bot.log(level, message) });
  const douyin = new DouyinSession(dataDir, bot.links.cookies, {
    browserFactory: () => new DouyinBrowser({ proxyUrl: store.config.linkDouyinProxyUrl || '' }),
    onClearProfile: () => douyinChallenge.cancel(),
    ...options.douyinOptions,
    onUpdate: () => { bot.resetLinkCache('douyin'); subscriptions.resetSourceBackoff?.('douyin'); }, log: (level, message) => bot.log(level, message) });
  subscriptions.onAuthFailure = platform => {
    if (platform === 'bilibili') bilibili.scheduleEarlyCheck?.();
    if (platform === 'douyin') douyin.scheduleEarlyCheck?.();
  };
  let lastConversationPruneAt = 0;
  const maintenancePrune = () => {
    bot.pruneTransientCaches();
    const retentionDays = Number(store.config.conversationRetentionDays || 0);
    if (retentionDays > 0 && Date.now() - lastConversationPruneAt >= 24 * 3600 * 1000) {
      lastConversationPruneAt = Date.now();
      const pruned = bot.conversations.pruneOlderThan(retentionDays);
      if (pruned.turns || pruned.conversations) {
        bot.log('info', `已按保留策略清理 ${pruned.turns} 条历史对话（${pruned.conversations} 个会话）`);
      }
    }
  };
  const gc = new ScheduledGC({ busy: () => bot.active > 0 || bot.queue.length > 0 || checkin.active.size > 0
      || healthPlanner.scheduled || worldsCommentary.inFlight.size > 0 || subscriptions.busy || subscriptions.previews > 0 || subscriptions.probeBusy > 0 || bilibili.busy || douyin.busy,
    prune: maintenancePrune, log: (level, message) => bot.log(level, message), ...options.gcOptions });
  const maintenanceTimer = !gc.status().available || !gc.intervalMs
    ? setInterval(() => { if (!gc.busy()) maintenancePrune(); }, 15 * 60000)
    : null;
  maintenanceTimer?.unref();
  const resources = new ServerStatus(dataDir, { ...options.serverStatusOptions, gc });
  const instanceId = token();
  const cookie = (value, maxAge) => `qqbot_session=${value}; HttpOnly; SameSite=Strict; Path=/${maxAge === undefined ? '' : `; Max-Age=${maxAge}`}${secureCookie ? '; Secure' : ''}`;
  const sessionCookieId = req => /(?:^|;\s*)qqbot_session=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie || '')?.[1];
  function session(req) {
    const id = sessionCookieId(req);
    if (id && sessions.valid(id, store.admin)) return { id, username: store.admin.username, role: 'owner' };
    const account = id && workspaceAccounts.session(id);
    if (account) return { id, username: account.username, role: account.role, account };
    throw new HttpError(401, '请先登录管理后台');
  }
  function revokeSession(id) {
    sessions.delete(id);
    workspaceAccounts.deleteSession(id);
    pendingTotp.delete(id);
  }
  function loginCookie(req, rememberMe, account = null) {
    const active = account ? workspaceAccounts.createSession(account, rememberMe) : sessions.create(store.admin, rememberMe);
    if (!active) throw new HttpError(401, '用户名或密码错误');
    if (!account) {
      const initialFile = join(dataDir, 'initial-password.txt');
      if (existsSync(initialFile)) { try { unlinkSync(initialFile); } catch {} }
    }
    const previous = sessionCookieId(req);
    if (previous) revokeSession(previous);
    return { 'Set-Cookie': cookie(active.id, rememberMe ? active.maxAge : undefined) };
  }
  const workspaceStatus = () => ({ enabled: store.config.enabled === true, active: bot.active, queued: bot.queue.length,
    startedAt: bot.startedAt, lastEventAt: bot.lastEventAt });
  async function saveConsoleConfig(input) {
    let result;
    try { result = store.save(input); }
    catch (error) { if (error.code) throw error; throw new HttpError(400, error.message); }
    if (!store.config.enabled || !store.config.linkParsingEnabled) bot.cancelPendingLinks();
    if (!store.config.enabled || !store.config.documentGenerationEnabled) bot.documents.cancel();
    if (!store.config.enabled || Object.hasOwn(input, 'allowedGroups')) checkin.cancel();
    if (!store.config.enabled || Object.hasOwn(input, 'allowedGroups')) subscriptions.cancel();
    if (!store.config.enabled || Object.hasOwn(input, 'allowedGroups') || Object.hasOwn(input, 'allowedPrivateUsers')) await worldsCommentary.deactivateDisabledTargets();
    bot.groupChat.sync(store.config);
    if (Object.hasOwn(input, 'allowedGroups') || input.groupContextWindowEnabled === false) {
      bot.groupChat.sync(store.config, group => groupRule(store.config, group).ds);
    }
    return result;
  }
  const phoneStatus = () => ({ available: Boolean(sms), maskedPhone: maskSmsPhone(store.admin?.smsPhone?.phone) });
  function smsContext(sessionId = '') {
    const admin = store.admin;
    if (!admin || admin.disabled) return '';
    return createHash('sha256').update(JSON.stringify([
      admin.username, admin.salt, admin.hash, admin.smsPhone?.revision ?? '', admin.totp?.enabled ? admin.totp.secret : '', sessionId
    ])).digest('hex');
  }
  const smsLoginError = () => new HttpError(401, '登录验证失败，请检查输入或重新获取验证码');
  function checkRememberMe(input) {
    if (input.rememberMe !== undefined && typeof input.rememberMe !== 'boolean') throw new HttpError(400, '保持登录选项必须为布尔值');
  }
  function verifyAdminTotp(value) {
    const code = typeof value === 'string' ? value.trim() : '';
    return Boolean(code && code.length <= 32 && (verifyTotpCode(store.admin.totp.secret, code) || store.consumeRecoveryCode(code)));
  }
  async function checkPhoneManagement(req, id, currentPassword) {
    const context = smsContext(id);
    if (!context) throw new HttpError(403, '当前账号无法管理登录手机号');
    await assertCurrentPassword(req, currentPassword);
    if (context !== smsContext(id) || !sessions.valid(id, store.admin)) throw new HttpError(409, '账号安全设置已变化，请重新登录后再试');
    return context;
  }
  function resolveBackupBuffer(input) {
    if (typeof input.fileName === 'string' && input.fileName) {
      if (!/^[a-zA-Z0-9_.-]{1,120}\.qqbak\.enc$/.test(input.fileName)) throw new HttpError(400, '备份文件名无效');
      const target = join(autoBackup.backupDir, input.fileName);
      if (!existsSync(target)) throw new HttpError(404, '备份文件不存在');
      if (lstatSync(target).isSymbolicLink()) throw new HttpError(400, '备份文件无效');
      return readFileSync(target);
    }
    if (typeof input.backupBase64 === 'string' && input.backupBase64.trim()) {
      const buffer = Buffer.from(input.backupBase64.replace(/\s+/g, ''), 'base64');
      if (!buffer.length || buffer.length > 25 * 1024 * 1024) throw new HttpError(400, '备份内容无效或过大');
      return buffer;
    }
    throw new HttpError(400, '请上传 .qqbak.enc 备份文件或选择已有自动备份');
  }
  const withAccountTask = task => bot.withAccountTask(task);
  const handleRequest = async (req, res) => {
    const send = (status, data, headers = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...headers });
      res.end(JSON.stringify(data));
    };
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    if (secureCookie) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    try {
      const normalizedUrl = String(req.url || '/').replace(/^\/+/, '/');
      const requestUrl = new URL(normalizedUrl, 'http://localhost'), path = requestUrl.pathname;
      if (path === '/health' && req.method === 'GET') return send(200, { ok: true, app: 'qq-deepseek-bot', instanceId });
      if (path === '/health-monitor' || path.startsWith('/health-monitor/')) {
        if (!['GET', 'HEAD'].includes(req.method)) throw new HttpError(405, '不支持的请求方法');
        // Public shell contains no health data; every data/export API requires
        // the same administrator session as the main console.
        if (path === '/health-monitor') {
          res.writeHead(302, { Location: '/health-monitor/' }); res.end(); return;
        }
        const files = {
          '/health-monitor/': ['index.html', 'text/html'],
          '/health-monitor/monitor.css': ['monitor.css', 'text/css'],
          '/health-monitor/monitor.js': ['monitor.js', 'text/javascript']
        };
        const asset = files[path];
        if (!asset) throw new HttpError(404, '页面不存在');
        const content = readFileSync(join(root, 'src/health-planner/monitor', asset[0]));
        res.writeHead(200, { 'Content-Type': `${asset[1]}; charset=utf-8` });
        res.end(req.method === 'HEAD' ? undefined : content); return;
      }
      const toolDownload = tokenToolResponse(path, req.method, { androidApkPath: join(dataDir, 'downloads', 'kuro-token-android.apk') });
      if (toolDownload) {
        res.writeHead(toolDownload.status, toolDownload.headers);
        res.end(req.method === 'HEAD' ? undefined : toolDownload.body); return;
      }
      const healthDownload = healthToolResponse(path, req.method, {
        publicUrl: publicOrigin || store.config.consolePublicUrl || ''
      });
      if (healthDownload) {
        res.writeHead(healthDownload.status, healthDownload.headers);
        res.end(req.method === 'HEAD' ? undefined : healthDownload.body); return;
      }
      if (path.startsWith('/onebot/media/') && ['GET', 'HEAD'].includes(req.method)) {
        const media = onebotWs.resolveMediaRequest(path);
        if (!media) throw new HttpError(404, '临时媒体链接无效或已过期');
        res.writeHead(200, {
          'Content-Type': media.contentType,
          'Content-Length': String(media.size),
          'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(media.filename)}`,
          'Cache-Control': 'private, no-store'
        });
        if (req.method === 'HEAD') { res.end(); return; }
        await new Promise((resolveStream, rejectStream) => {
          const stream = createReadStream(media.filePath);
          stream.on('error', rejectStream);
          res.on('close', () => stream.destroy());
          stream.on('end', resolveStream);
          stream.pipe(res);
        });
        return;
      }
      if (path === '/onebot/events' && req.method === 'POST') {
        const config = store.config;
        const bearerValid = safeEqual(req.headers.authorization, `Bearer ${config.webhookToken}`);
        // NapCat HTTP Client uses Bearer token; standard OneBot HTTP POST also supports HMAC.
        if (!bearerValid && !req.headers['x-signature']) { bot.noteWebhookAuthFailure?.(); throw new HttpError(401, '上报鉴权失败'); }
        const raw = await body(req, 1024 * 1024);
        if (!bearerValid) {
          const signature = 'sha1=' + createHmac('sha1', config.webhookToken).update(raw).digest('hex');
          if (!safeEqual(req.headers['x-signature'], signature)) { bot.noteWebhookAuthFailure?.(); throw new HttpError(401, '上报签名错误'); }
        }
        bot.receive(parseJSON(raw));
        return send(200, {}); // Acknowledge immediately, do not let NapCat retry slow model calls.
      }
      const bridgePath = path.replace(/^\/+/, '/');
      if (bridgePath.startsWith('/bridge/health/')) {
        const ip = req.socket.remoteAddress || '';
        limitAction(`health-bridge:${ip}`, 60);
        const bearer = /^\s*Bearer\s+(\S+)\s*$/i.exec(req.headers.authorization || '')?.[1] || '';
        if (bridgePath === '/bridge/health/watch-day') {
          const user = healthPlannerStore.findUserByToken(bearer);
          if (!user) throw new HttpError(401, '同步令牌无效或已重置');
          if (req.method === 'GET') {
            const rawDay = requestUrl.searchParams.get('date');
            const day = rawDay === null
              ? null
              : ['today', 'yesterday', 'latest'].includes(rawDay)
                ? rawDay
                : runHealthMutation(() => assertValidDayKey(rawDay));
            const data = healthPlannerStore.watchDays.get(user.userId, day, healthPlannerStore.now());
            if (!data) throw new HttpError(404, '该日尚未上传 Apple Watch 数据');
            return send(200, { ok: true, data, summary: summarizeWatchDay(data) });
          }
          if (req.method !== 'POST') {
            res.setHeader('Allow', 'GET, POST');
            throw new HttpError(405, '手表日数据仅支持 GET 和 POST');
          }
          if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
            throw new HttpError(415, '请使用 application/json');
          }
          const raw = await body(req, 16 * 1024 * 1024);
          // The account can be deleted or its token rotated while receiving a large body.
          if (healthPlannerStore.findUserByToken(bearer) !== user) throw new HttpError(401, '同步令牌已失效');
          const data = runHealthMutation(() => normalizeWatchDayPayload(parseJSON(raw)));
          healthPlannerStore.watchDays.put(user.userId, data);
          return send(200, { ok: true, date: data.date });
        }
        if (bridgePath === '/bridge/health/sync' && req.method === 'POST') {
          if (!req.headers['content-type']?.startsWith('application/json')) throw new HttpError(415, '请使用 application/json');
          const result = healthPlanner.ingestAppleHealth(bearer, parseJSON(await body(req, 64 * 1024)));
          return send(result.status, result.body);
        }
        if (bridgePath === '/bridge/health/pending' && req.method === 'GET') {
          const result = healthPlanner.pullPendingAppleNutrition(bearer, requestUrl.searchParams.get('limit'));
          return send(result.status, result.body);
        }
        if (bridgePath === '/bridge/health/ack' && req.method === 'POST') {
          if (!req.headers['content-type']?.startsWith('application/json')) throw new HttpError(415, '请使用 application/json');
          const result = healthPlanner.ackPendingAppleNutrition(bearer, parseJSON(await body(req, 64 * 1024)));
          return send(result.status, result.body);
        }
        if (bridgePath === '/bridge/health/log' && req.method === 'POST') {
          if (!req.headers['content-type']?.startsWith('application/json')) throw new HttpError(415, '请使用 application/json');
          const result = await healthPlanner.logMealFromBridge(bearer, parseJSON(await body(req, 5 * 1024 * 1024)));
          return send(result.status, result.body);
        }
        throw new HttpError(404, '接口不存在');
      }
      if (path.startsWith('/api/')) {
        if (!['GET', 'POST', 'PUT', 'DELETE'].includes(req.method)) throw new HttpError(405, '不支持的请求方法');
        if (req.method !== 'GET') {
          if (!publicOrigin && !validHostHeader(req.headers.host)) throw new HttpError(400, '请求 Host 头无效');
          const expectedOrigin = publicOrigin || `${secureCookie ? 'https' : 'http'}://${req.headers.host}`;
          if (req.headers['x-admin-request'] !== '1' || (req.headers.origin && req.headers.origin !== expectedOrigin)
            || req.headers['sec-fetch-site'] === 'cross-site') throw new HttpError(403, '同源校验失败，请从后台页面操作');
          if (!req.headers['content-type']?.startsWith('application/json')) throw new HttpError(415, '请使用 application/json');
        }
        if (path === '/api/setup' && req.method === 'GET') return send(200, { required: store.setupRequired, ...(sms ? { smsLoginAvailable: true } : {}) });
        if (path === '/api/setup-admin' && req.method === 'POST') {
          if (!store.setupRequired) throw new HttpError(409, '管理账号已创建，请使用已设置的账号登录');
          const input = parseJSON(await body(req, 4096));
          if (typeof input.setupCode !== 'string' || !safeEqual(input.setupCode.trim(), adminSetupCode)) {
            limitAction(`admin-setup:${req.socket.remoteAddress || ''}`, 10);
            throw new HttpError(403, '管理员初始化码无效，请从服务器的私有数据目录获取');
          }
          if (input.password !== input.confirmPassword) throw new HttpError(400, '两次输入的密码不一致');
          try { await store.setupAdmin(input.username, input.password); }
          catch (error) { throw new HttpError(error.code === 'ADMIN_EXISTS' ? 409 : 400, error.code && error.code !== 'ADMIN_EXISTS' ? '账号保存失败，请检查数据目录权限' : error.message); }
          try { unlinkSync(adminSetupCodePath); }
          catch (error) { if (error.code !== 'ENOENT') bot.log('warn', '未能移除已失效的管理员初始化码文件'); }
          const { id } = sessions.create(store.admin);
          bot.log('success', '首次管理员账号已创建');
          return send(201, { ok: true }, { 'Set-Cookie': cookie(id, sessionSeconds) });
        }
        if (path === '/api/login' && req.method === 'POST') {
          if (store.setupRequired) throw new HttpError(409, '请先创建管理账号');
          const ip = req.socket.remoteAddress || '';
          const input = parseJSON(await body(req, 4096));
          checkRememberMe(input);
          const subject = typeof input.username === 'string' ? input.username.trim().slice(0, 128) : '';
          const guardCheck = authGuard.check(ip, subject || store.admin.username);
          if (!guardCheck.allowed) throw new HttpError(429, guardCheck.message);
          const isOwner = input.username === store.admin.username;
          const hasUsername = typeof input.username === 'string' && input.username.length <= 128;
          const account = isOwner ? store.admin : hasUsername ? workspaceAccounts.findByUsername(input.username) : null;
          const passwordValid = typeof input.password === 'string' && input.password.length <= 256
            && await verifyPassword(input.password, account || store.admin);
          const currentOwnerPassword = !isOwner || (account.salt === store.admin.salt && account.hash === store.admin.hash);
          if (!account || !passwordValid || !currentOwnerPassword || (!isOwner && !account.enabled)) {
            authGuard.recordFailure(subject || store.admin.username, ip);
            throw new HttpError(401, '用户名或密码错误');
          }
          if (isOwner && store.admin.totp?.enabled) {
            const totpCode = typeof input.totpCode === 'string' ? input.totpCode.trim() : '';
            if (!totpCode) return send(200, { requiresTotp: true });
            if (!verifyAdminTotp(totpCode)) {
              authGuard.recordFailure(subject || store.admin.username, ip);
              throw new HttpError(401, '动态验证码或恢复码错误');
            }
          }
          const headers = loginCookie(req, input.rememberMe === true, isOwner ? null : account);
          authGuard.reset(account.username, ip);
          return send(200, { ok: true }, headers);
        }
        if (['/api/login/sms/send', '/api/login/sms', '/api/login/sms/totp'].includes(path) && req.method === 'POST') {
          if (!sms) throw new HttpError(503, '短信登录暂不可用');
          const input = parseJSON(await body(req, 4096));
          const ip = req.socket.remoteAddress || '';
          const context = smsContext();
          if (path === '/api/login/sms/totp') {
            const result = sms.verifyTotpChallenge({ challenge: input.challenge, ip, context,
              verify: () => Boolean(store.admin?.totp?.enabled && verifyAdminTotp(input.totpCode)) });
            if (!result) throw smsLoginError();
            return send(200, { ok: true }, loginCookie(req, result.rememberMe));
          }
          const phone = normalizeSmsPhone(input.phone);
          const bound = Boolean(context && phone && safeEqual(phone, store.admin.smsPhone?.phone));
          if (path === '/api/login/sms/send') {
            const receipt = await sms.send({ phone, ip, purpose: 'login', context, deliver: bound, background: true,
              isCurrent: () => context === smsContext() });
            return send(202, { accepted: true, ...receipt });
          }
          checkRememberMe(input);
          const verified = sms.verify({ phone, ip, purpose: 'login', context, code: input.code });
          if (!verified || !bound) throw smsLoginError();
          const rememberMe = input.rememberMe === true;
          if (store.admin.totp?.enabled) {
            const challenge = sms.createTotpChallenge({ phone, ip, context, rememberMe });
            return send(200, { requiresTotp: true, challenge });
          }
          return send(200, { ok: true }, loginCookie(req, rememberMe));
        }
        const { id, username, role, account } = session(req);
        const roleLabels = { owner: '主账户', admin: '业务管理员', maintainer: '运维专员', operator: '运营员', viewer: '只读成员' };
        const isOwnerAccount = () => role === 'owner' && !account && Boolean(store.admin) && username === store.admin.username;
        const assertHealthOwner = () => {
          if (!isOwnerAccount()) throw new HttpError(403, '健康管理仅限主账户访问');
        };
        const sanitizeTaskForMember = task => {
          if (!task || task.messageType !== 'private') return task;
          return { ...task, user: '', userName: '', question: '[私聊任务已隐藏]', reasoning: '', answer: '' };
        };
        const sanitizeStatusForMember = () => {
          const rawStatus = bot.status();
          const { billingCost, billingCostUSD, totalCost, totalCostUSD, todayCost, savedCost, billingTokens, ...rest } = rawStatus;
          const logs = (rest.logs || []).map(entry => entry.messageType === 'private' ? { ...entry, user: '私聊用户' } : entry);
          return { ...rest, logs, server: resources.status() };
        };

        // L1: 全部已登录账户（viewer+）
        if (path === '/api/session' && req.method === 'GET') {
          return send(200, { authenticated: true, username, role, totpEnabled: role === 'owner' && Boolean(store.admin.totp?.enabled) });
        }
        if (path === '/api/logout' && req.method === 'POST') {
          revokeSession(id);
          return send(200, { ok: true }, { 'Set-Cookie': cookie('', 0) });
        }
        if (path === '/api/workspace/status') {
          if (req.method === 'GET') return send(200, workspaceStatus());
          if (req.method !== 'PUT') throw new HttpError(405, '不支持的请求方法');
          if (!hasMinRole(role, 'operator')) throw new HttpError(403, '当前账户只有查看权限');
          const input = parseJSON(await body(req, 4096));
          if (Object.keys(input).length !== 1 || typeof input.enabled !== 'boolean') throw new HttpError(400, '机器人开关必须为布尔值');
          const current = session(req);
          if (!hasMinRole(current.role, 'operator')) throw new HttpError(403, '当前账户只有查看权限');
          if (store.config.enabled !== input.enabled) {
            await saveConsoleConfig(input);
            bot.log('info', `工作空间账户 ${current.username} 已${input.enabled ? '启用' : '暂停'}机器人`, { source: 'workspace' });
          }
          return send(200, workspaceStatus());
        }
        if (path === '/api/workspace/config' && req.method === 'GET') {
          return send(200, workspacePublicConfig(store.config, role));
        }
        if (account && path === '/api/password' && req.method === 'POST') {
          const input = parseJSON(await body(req, 4096));
          if (typeof input.newPassword !== 'string') throw new HttpError(400, '请输入新密码');
          await assertCurrentPassword(req, input.currentPassword, '原密码错误', account);
          session(req);
          await workspaceAccounts.update(account.id, { password: input.newPassword }, store.admin.username, account.revision);
          bot.log('info', `工作空间账户 ${account.username} 已修改登录密码`, { source: 'workspace' });
          return send(200, { ok: true }, { 'Set-Cookie': cookie('', 0) });
        }

        // L2: 运营员及以上（operator+）
        if (!hasMinRole(role, 'operator')) throw new HttpError(403, '当前账户无权访问此功能');
        if (path === '/api/live-tasks' && req.method === 'GET') {
          const data = bot.liveTasks.status(requestUrl.searchParams.get('id'));
          if (role === 'owner') return send(200, data);
          return send(200, {
            tasks: (data.tasks || []).map(sanitizeTaskForMember),
            selected: sanitizeTaskForMember(data.selected)
          });
        }
        if (path === '/api/health' && req.method === 'GET') {
          const data = await health.status({ refreshParser: requestUrl.searchParams.get('refresh') === '1' });
          if (role === 'owner') return send(200, data);
          const { email, ...rest } = data;
          return send(200, { ...rest, email: { enabled: Boolean(email?.enabled) } });
        }

        // L3: 运维专员及以上（maintainer+）
        if (!hasMinRole(role, 'maintainer')) throw new HttpError(403, '当前账户无权访问此功能');
        if (path === '/api/status' && req.method === 'GET') {
          return send(200, role === 'owner' ? { ...bot.status(), server: resources.status() } : sanitizeStatusForMember());
        }
        if (path === '/api/logs' && req.method === 'GET') {
          const level = requestUrl.searchParams.get('level') || 'all';
          const source = requestUrl.searchParams.get('source') || '';
          const group = requestUrl.searchParams.get('group') || '';
          const q = requestUrl.searchParams.get('q') || '';
          const rawLimit = requestUrl.searchParams.get('limit') || '100';
          const rawOffset = requestUrl.searchParams.get('offset') || '0';
          if (!/^\d{1,4}$/.test(rawLimit) || !/^\d{1,9}$/.test(rawOffset)) throw new HttpError(400, '日志分页参数无效');
          return send(200, bot.queryLogs({
            level, source, group, q,
            limit: Number(rawLimit), offset: Number(rawOffset),
            includePrivate: role === 'owner'
          }));
        }
        if (path === '/api/groups/health' && req.method === 'GET') {
          if (requestUrl.searchParams.get('refresh') === '1') {
            try { return send(200, await groupHealth.syncGroups({ checkMute: false })); }
            catch { return send(200, groupHealth.status()); }
          }
          return send(200, groupHealth.status());
        }
        if (path === '/api/groups/health/check' && req.method === 'POST') {
          limitAction(`group-health-check:${id}`, 20);
          try { return send(200, await groupHealth.syncGroups({ checkMute: true })); }
          catch (error) { throw new HttpError(502, `群聊健康检查失败：${error.message}`); }
        }
        if (path === '/api/links/metrics' && req.method === 'GET') {
          const rawDays = requestUrl.searchParams.get('days') || '7';
          if (!/^\d{1,2}$/.test(rawDays)) throw new HttpError(400, '统计天数参数无效');
          return send(200, bot.linkMetrics(Number(rawDays)));
        }
        const logMatch = /^\/api\/logs\/([a-f0-9-]{36})$/.exec(path);
        if (logMatch && req.method === 'GET') {
          const detail = bot.logDetail(logMatch[1]);
          if (!detail) throw new HttpError(404, '这条日志已过期或不存在，请刷新日志列表');
          if (role !== 'owner' && (detail.messageType === 'private' || detail.source === 'model_test')) {
            throw new HttpError(403, '该条日志详情仅限主账户查看');
          }
          if (role !== 'owner') {
            const { rootDiagnostics: _rd, toolTrace: _tt, finishReason: _fr, reasoningChars: _rc, modelProtocol: _mp, ...memberDetail } = detail;
            return send(200, memberDetail);
          }
          return send(200, detail);
        }
        if (path === '/api/napcat/status' && req.method === 'GET') return send(200, operations.describeConnection(await napcat.status()));
        if (path === '/api/napcat/refresh' && req.method === 'POST') return send(200, operations.describeConnection(await napcat.status(true)));
        if (path === '/api/napcat/qrcode' && req.method === 'POST') {
          const input = parseJSON(await body(req));
          if (input.refresh !== undefined && typeof input.refresh !== 'boolean') throw new HttpError(400, '二维码刷新参数错误');
          if (await qqSmsBusy()) throw new HttpError(409, '短信协议端正在登录或已在线，请先取消该流程再使用 NapCat 扫码');
          try { return send(200, await napcat.qrcode(input.refresh === true)); } catch (error) { throw new HttpError(502, error.message); }
        }
        if (path === '/api/napcat/quick-login' && req.method === 'GET') {
          try { return send(200, await napcat.quickLoginList()); }
          catch (error) { throw new HttpError(error.kind === 'unconfigured' ? 400 : 502, error.message); }
        }
        if (path === '/api/napcat/quick-login' && req.method === 'POST') {
          const input = parseJSON(await body(req));
          if (typeof input.uin !== 'string' || !/^\d{5,20}$/.test(input.uin)) throw new HttpError(400, 'QQ 号格式不正确');
          limitAction(`napcat-quick-login:${id}`, 6);
          if (await qqSmsBusy()) throw new HttpError(409, '短信协议端正在登录或已在线，请先取消该流程再使用快速登录');
          try { return send(200, operations.describeConnection(await napcat.quickLogin(input.uin))); }
          catch (error) { throw new HttpError(error.kind === 'unconfigured' ? 400 : 502, error.message); }
        }
        if (path === '/api/napcat/restart' && req.method === 'POST') {
          try { return send(200, await napcat.restart()); }
          catch (error) { throw new HttpError(error.kind === 'unconfigured' ? 400 : 502, error.message); }
        }
        if (path === '/api/test-onebot' && req.method === 'POST') {
          try {
            const data = await bot.onebot('get_login_info');
            if (!data?.user_id) throw new Error('NapCat 尚未登录 QQ');
            bot.log('success', 'NapCat 连接测试成功');
            return send(200, { userId: String(data.user_id), nickname: data.nickname || '' });
          } catch (error) { throw new HttpError(502, error.message); }
        }
        const subscriptionProbeMatch = /^\/api\/subscriptions\/([a-f0-9-]{36})\/probe$/.exec(path);
        if (subscriptionProbeMatch && req.method === 'POST') {
          try { return send(200, await subscriptions.probe(subscriptionProbeMatch[1])); }
          catch (error) { if (error.code) throw error; throw new HttpError(error.status || 400, error.message); }
        }

        // L4: 业务管理员及以上（admin+），不包含健康管理、聊天记录、私聊数据与任何密钥
        if (!hasMinRole(role, 'admin')) throw new HttpError(403, '当前账户无权访问此功能');
        if (path === '/api/workspace/config' && req.method === 'PUT') {
          const input = parseJSON(await body(req));
          if (role === 'owner') {
            await saveConsoleConfig(input);
            bot.log('info', '配置已保存');
            return send(200, workspacePublicConfig(store.config, role));
          }
          const filtered = filterAdminConfigPatch(store.config, input);
          if (!filtered.ok) throw new HttpError(filtered.status, filtered.message);
          await saveConsoleConfig(filtered.patch);
          bot.log('info', `工作空间账户 ${username} 已更新群务配置`, { source: 'workspace' });
          return send(200, workspacePublicConfig(store.config, role));
        }
        const scheduledChatGroup = /^\/api\/scheduled-chat\/groups\/(\d{5,20})$/.exec(path);
        if (scheduledChatGroup && req.method === 'PUT') {
          const input = parseJSON(await body(req)), group = scheduledChatGroup[1];
          if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== 1 || typeof input.enabled !== 'boolean') throw new HttpError(400, '定时聊天群开关必须为布尔值');
          const rules = normalizeGroups(store.config.allowedGroups);
          if (!rules.some(rule => rule.id === group)) throw new HttpError(404, '该群已移出白名单，请刷新后重试');
          store.save({ allowedGroups: rules.map(rule => rule.id === group ? { ...rule, scheduledChat: input.enabled } : rule) });
          bot.groupChat.sync(store.config);
          bot.log('info', `群定时聊天已${input.enabled ? '开启' : '关闭'}`, { group, source: 'scheduled_chat' });
          return send(200, workspacePublicConfig(store.config, role));
        }
        if (path === '/api/knowledge' && req.method === 'GET') {
          const params = requestUrl.searchParams;
          try {
            return send(200, knowledgeBase.listEntries({
              scopeId: params.get('scopeId') || '', query: params.get('query') || '',
              limit: Number(params.get('limit') || 50), offset: Number(params.get('offset') || 0)
            }));
          } catch (error) { throw new HttpError(400, error.message); }
        }
        if (path === '/api/knowledge' && req.method === 'POST') {
          const input = parseJSON(await body(req));
          try { return send(201, { ok: true, item: knowledgeBase.addEntry(input) }); }
          catch (error) { throw new HttpError(400, error.message); }
        }
        const knowledgeMatch = /^\/api\/knowledge\/(\d{1,12})$/.exec(path);
        if (knowledgeMatch && req.method === 'PUT') {
          const input = parseJSON(await body(req));
          let item;
          try { item = knowledgeBase.updateEntry(Number(knowledgeMatch[1]), input); }
          catch (error) { throw new HttpError(400, error.message); }
          if (!item) throw new HttpError(404, '知识条目不存在');
          return send(200, { ok: true, item });
        }
        if (knowledgeMatch && req.method === 'DELETE') {
          if (!knowledgeBase.deleteEntry(Number(knowledgeMatch[1]))) throw new HttpError(404, '知识条目不存在');
          return send(200, { ok: true });
        }
        if (path === '/api/reminders' && req.method === 'GET') {
          const params = requestUrl.searchParams, groupId = params.get('groupId') || '', userId = params.get('userId') || '';
          const items = reminderService.listReminders({
            ...(groupId ? { groupId } : {}), ...(role === 'owner' && userId ? { userId } : {}),
            limit: Number(params.get('limit') || 50), offset: Number(params.get('offset') || 0)
          });
          return send(200, { items: role === 'owner' ? items : items.filter(item => item.targetType === 'group') });
        }
        if (path === '/api/reminders' && req.method === 'POST') {
          const input = parseJSON(await body(req));
          if (role !== 'owner' && input.targetType !== 'group') throw new HttpError(403, '当前账户仅可创建群聊定时提醒');
          let triggerAt = Number(input.triggerAt);
          let repeat = input.repeat;
          if (!triggerAt) {
            const parsed = parseReminderTime(String(input.time || ''), Date.now());
            if (!parsed) throw new HttpError(400, '提醒时间格式无效');
            triggerAt = parsed.triggerAt;
            repeat ??= parsed.repeat;
          }
          try {
            const item = reminderService.addReminder({ ...input, botId: input.botId || bot.selfId || '', triggerAt, repeat: repeat || 'none' });
            return send(201, { ok: true, item });
          } catch (error) { throw new HttpError(400, error.message); }
        }
        const reminderMatch = /^\/api\/reminders\/(\d{1,12})$/.exec(path);
        if (reminderMatch && req.method === 'DELETE') {
          const filter = role === 'owner' ? {} : { targetType: 'group' };
          if (!reminderService.cancelReminder(Number(reminderMatch[1]), filter)) throw new HttpError(404, '提醒不存在');
          return send(200, { ok: true });
        }
        if (path === '/api/custom-commands' && req.method === 'GET') {
          return send(200, { rules: customCommandStore.list() });
        }
        if (path === '/api/custom-commands' && req.method === 'PUT') {
          const input = parseJSON(await body(req));
          try { return send(200, { rules: customCommandStore.replaceAll(input.rules) }); }
          catch (error) { throw new HttpError(400, error.message); }
        }
        if (path === '/api/tavern/config' && req.method === 'GET') {
          return send(200, role === 'owner' ? tavern.state : { ...tavern.state, userBindings: {} });
        }
        if (path === '/api/tavern/config' && req.method === 'PUT') {
          const input = parseJSON(await body(req));
          const allowedKeys = new Set(['enabled', 'defaultCharacterId', 'emotionScopeMode', 'groupBindings', 'userBindings', 'characterParams', 'pendingOocNotes']);
          if (Object.keys(input).some(k => !allowedKeys.has(k))) throw new HttpError(400, '酒馆配置包含不支持的字段');
          if (Object.hasOwn(input, 'enabled') && typeof input.enabled !== 'boolean') throw new HttpError(400, 'enabled 必须为布尔值');
          if (Object.hasOwn(input, 'defaultCharacterId')) {
            if (typeof input.defaultCharacterId !== 'string') throw new HttpError(400, 'defaultCharacterId 必须为字符串');
            if (input.defaultCharacterId && !tavern.getCharacter(input.defaultCharacterId)) {
              throw new HttpError(400, `默认角色卡不存在：${input.defaultCharacterId}`);
            }
          }
          if (Object.hasOwn(input, 'emotionScopeMode') && !['group', 'group-member'].includes(input.emotionScopeMode)) {
            throw new HttpError(400, 'emotionScopeMode 必须为 group 或 group-member');
          }
          for (const mapKey of ['groupBindings', 'userBindings', 'characterParams', 'pendingOocNotes']) {
            if (Object.hasOwn(input, mapKey) && (!input[mapKey] || typeof input[mapKey] !== 'object' || Array.isArray(input[mapKey]))) {
              throw new HttpError(400, `${mapKey} 必须为对象`);
            }
          }
          if (role !== 'owner' && Object.hasOwn(input, 'userBindings') && Object.keys(input.userBindings).length > 0) {
            throw new HttpError(403, '当前账户无权修改私聊角色绑定');
          }
          if (Object.hasOwn(input, 'groupBindings')) {
            for (const [gid, cid] of Object.entries(input.groupBindings)) {
              if (!/^\d{5,20}$/.test(String(gid))) throw new HttpError(400, '群号格式无效');
              if (typeof cid !== 'string' || !tavern.getCharacter(cid)) throw new HttpError(400, `群绑定了不存在的角色卡：${cid}`);
            }
          }
          if (role === 'owner' && Object.hasOwn(input, 'userBindings')) {
            for (const [uid, cid] of Object.entries(input.userBindings)) {
              if (!/^\d{5,20}$/.test(String(uid))) throw new HttpError(400, '用户 QQ 号格式无效');
              if (typeof cid !== 'string' || !tavern.getCharacter(cid)) throw new HttpError(400, `用户绑定了不存在的角色卡：${cid}`);
            }
          }
          const nextInput = role === 'owner' ? input : { ...input, userBindings: tavern.state.userBindings || {} };
          tavern.saveConfig({ ...tavern.state, ...nextInput });
          return send(200, role === 'owner' ? tavern.state : { ...tavern.state, userBindings: {} });
        }
        if (path === '/api/tavern/characters' && req.method === 'GET') return send(200, { characters: tavern.listCharacters() });
        const tavernCharMatch = /^\/api\/tavern\/characters\/([a-zA-Z0-9_-]{1,64})$/.exec(path);
        if (tavernCharMatch && req.method === 'GET') {
          const char = tavern.getCharacter(tavernCharMatch[1]);
          if (!char) throw new HttpError(404, '未找到该角色卡');
          return send(200, char);
        }
        if (tavernCharMatch && req.method === 'PUT') {
          const input = parseJSON(await body(req, 2 * 1024 * 1024));
          try {
            const normalized = normalizeCardData(input);
            const updated = tavern.saveCharacter(tavernCharMatch[1], normalized);
            return send(200, updated);
          } catch (error) {
            throw new HttpError(400, error.message);
          }
        }
        if (tavernCharMatch && req.method === 'DELETE') {
          const ok = tavern.deleteCharacter(tavernCharMatch[1]);
          return send(200, { success: ok });
        }
        const tavernAvatarMatch = /^\/api\/tavern\/characters\/([a-zA-Z0-9_-]{1,64})\/avatar$/.exec(path);
        if (tavernAvatarMatch && req.method === 'GET') {
          const avatarBuf = tavern.getAvatar(tavernAvatarMatch[1]);
          if (!avatarBuf) throw new HttpError(404, '该角色没有独立头像');
          res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'private, max-age=86400' });
          return res.end(avatarBuf);
        }
        const tavernEmotionsMatch = /^\/api\/tavern\/characters\/([a-zA-Z0-9_-]{1,64})\/emotions$/.exec(path);
        if (tavernEmotionsMatch && req.method === 'GET') {
          const char = tavern.getCharacter(tavernEmotionsMatch[1]);
          if (!char) throw new HttpError(404, '未找到该角色卡');
          return send(200, {
            characterId: char.id,
            characterName: char.name,
            metrics: EMOTION_METRICS,
            defaults: DEFAULT_EMOTION_STATE,
            sessions: tavern.emotions.listByCharacter(char.id),
            triggers: tavern.getEmotionTriggers(char.id),
            triggerTemplates: EMOTION_TRIGGER_TEMPLATES
          });
        }
        const tavernTriggersMatch = /^\/api\/tavern\/characters\/([a-zA-Z0-9_-]{1,64})\/triggers$/.exec(path);
        if (tavernTriggersMatch && req.method === 'PUT') {
          const char = tavern.getCharacter(tavernTriggersMatch[1]);
          if (!char) throw new HttpError(404, '未找到该角色卡');
          const input = parseJSON(await body(req));
          try {
            const triggers = tavern.setEmotionTriggers(char.id, input?.triggers || []);
            return send(200, { characterId: char.id, triggers });
          } catch (error) {
            throw new HttpError(400, error.message);
          }
        }
        const tavernStickerUploadMatch = /^\/api\/tavern\/characters\/([a-zA-Z0-9_-]{1,64})\/triggers\/([a-zA-Z0-9_-]{1,64})\/sticker$/.exec(path);
        if (tavernStickerUploadMatch && req.method === 'POST') {
          const char = tavern.getCharacter(tavernStickerUploadMatch[1]);
          if (!char) throw new HttpError(404, '未找到该角色卡');
          const raw = await body(req, 6 * 1024 * 1024);
          const input = parseJSON(raw);
          const b64 = typeof input?.base64 === 'string' ? input.base64.replace(/^data:[^;]+;base64,/, '') : '';
          if (!b64) throw new HttpError(400, '请提供图片内容');
          const mimeType = typeof input?.mimeType === 'string' ? input.mimeType : 'image/png';
          try {
            const sticker = tavern.saveTriggerSticker(char.id, tavernStickerUploadMatch[2], Buffer.from(b64, 'base64'), mimeType);
            return send(200, { sticker, triggers: tavern.getEmotionTriggers(char.id) });
          } catch (error) {
            throw new HttpError(400, error.message);
          }
        }
        if (tavernStickerUploadMatch && req.method === 'DELETE') {
          const char = tavern.getCharacter(tavernStickerUploadMatch[1]);
          if (!char) throw new HttpError(404, '未找到该角色卡');
          const triggers = tavern.deleteTriggerSticker(char.id, tavernStickerUploadMatch[2]);
          return send(200, { triggers });
        }
        const tavernStickerFileMatch = /^\/api\/tavern\/stickers\/([a-zA-Z0-9_.-]{1,120})$/.exec(path);
        if (tavernStickerFileMatch && req.method === 'GET') {
          const filename = tavernStickerFileMatch[1];
          const buf = tavern.readTriggerSticker(filename);
          if (!buf) throw new HttpError(404, '表情包不存在');
          const mime = filename.endsWith('.gif') ? 'image/gif' : filename.endsWith('.webp') ? 'image/webp' : filename.endsWith('.jpg') ? 'image/jpeg' : 'image/png';
          res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'private, max-age=86400' });
          return res.end(buf);
        }
        const tavernEmotionResetMatch = /^\/api\/tavern\/characters\/([a-zA-Z0-9_-]{1,64})\/emotions\/reset$/.exec(path);
        if (tavernEmotionResetMatch && req.method === 'POST') {
          const char = tavern.getCharacter(tavernEmotionResetMatch[1]);
          if (!char) throw new HttpError(404, '未找到该角色卡');
          const input = parseJSON(await body(req));
          const scopeKey = typeof input?.scopeKey === 'string' ? input.scopeKey.trim() : '';
          tavern.emotions.reset(char.id, scopeKey);
          return send(200, {
            characterId: char.id,
            sessions: tavern.emotions.listByCharacter(char.id)
          });
        }
        if (path === '/api/tavern/characters/upload' && req.method === 'POST') {
          limitAction(`upload:${id}`, 20);
          const raw = await body(req, 15 * 1024 * 1024);
          let buffer;
          try {
            const json = JSON.parse(raw.toString('utf8'));
            if (json.base64) buffer = Buffer.from(json.base64, 'base64');
            else buffer = raw;
          } catch {
            buffer = raw;
          }
          try {
            const imported = tavern.importCharacter(buffer);
            return send(200, imported);
          } catch (e) {
            throw new HttpError(400, `角色卡导入失败: ${e.message}`);
          }
        }
        if (path === '/api/fun' && req.method === 'GET') {
          return send(200, {
            settings: funStore.getSettings(),
            quotesCount: funStore.state.quotes.length
          });
        }
        if (path === '/api/fun' && req.method === 'PUT') {
          const input = parseJSON(await body(req));
          const allowed = new Set(Object.keys(defaultFunSettings()));
          for (const [k, v] of Object.entries(input)) {
            if (!allowed.has(k)) throw new HttpError(400, `不支持的娱乐配置项：${k}`);
            if (typeof v !== 'boolean') throw new HttpError(400, `${k} 必须为布尔值`);
          }
          const settings = funStore.updateSettings(input);
          return send(200, { settings, quotesCount: funStore.state.quotes.length });
        }
        if (path === '/api/fun/quotes' && req.method === 'GET') {
          const groupId = requestUrl.searchParams.get('groupId') || '';
          const keyword = requestUrl.searchParams.get('keyword') || '';
          return send(200, { quotes: funStore.listQuotes({ groupId, keyword, limit: 100 }) });
        }
        const funQuoteMatch = /^\/api\/fun\/quotes\/([a-zA-Z0-9_-]{1,32})$/.exec(path);
        if (funQuoteMatch && req.method === 'DELETE') {
          if (!funStore.deleteQuote(funQuoteMatch[1])) throw new HttpError(404, '语录不存在');
          return send(200, { ok: true, quotesCount: funStore.state.quotes.length });
        }
        const worldsSnapshot = () => {
          const snap = worldsCommentaryStore.snapshot();
          if (role === 'owner') return snap;
          return {
            ...snap,
            sessions: (snap.sessions || []).filter(s => s.targetType !== 'private' && !String(s.groupId || '').startsWith('private:'))
          };
        };
        if (path === '/api/worlds-commentary' && req.method === 'GET') {
          const forceRefresh = requestUrl.searchParams.get('refresh') === '1';
          const overview = await worldsCommentary.getOverview({ force: forceRefresh }).catch(error => ({
            live: [], upcoming: [], completed: [], error: error.message
          }));
          return send(200, { ...worldsSnapshot(), overview });
        }
        if (path === '/api/worlds-commentary' && req.method === 'PUT') {
          try {
            const input = parseJSON(await body(req));
            worldsCommentaryStore.updateSettings(input);
            if (!worldsCommentaryStore.getSettings().enabled) {
              await worldsCommentary.deactivateDisabledGroups();
            }
            const overview = await worldsCommentary.getOverview().catch(() => ({ live: [], upcoming: [], completed: [] }));
            return send(200, { ...worldsSnapshot(), overview });
          } catch (error) {
            throw new HttpError(400, error.message);
          }
        }
        if (path === '/api/worlds-commentary/start' && req.method === 'POST') {
          const input = parseJSON(await body(req));
          const targetKey = String(input.targetKey || input.groupId || '').trim();
          const parsedTarget = parseTargetKey(targetKey);
          if (role !== 'owner' && parsedTarget?.isPrivate) throw new HttpError(403, '当前账户仅可控制群聊解说');
          const mode = input.mode === 'replay' ? 'replay' : 'live';
          const query = String(input.query || '').trim();
          const durationSeconds = Number(input.durationSeconds || 0);
          if (!parsedTarget || !worldsCommentary.isTargetUsable(parsedTarget.targetKey)) {
            throw new HttpError(400, parsedTarget?.isPrivate
              ? '请先启用机器人并确保该 QQ 在私聊白名单中'
              : '请先启用机器人并确保所选群在白名单中开启了模型回复');
          }
          try {
            const { session } = await worldsCommentary.startSession({
              targetKey: parsedTarget.targetKey,
              mode,
              query,
              actor: { userId: 'console', userName: role === 'owner' ? '后台管理员' : username },
              durationSeconds
            });
            const settings = worldsCommentaryStore.getSettings();
            const freeNote = parsedTarget.isPrivate
              ? '私聊可直接随时发消息与我交流本场赛况！'
              : settings.freeChatEnabled
                ? '本群已解除 @ 限制，大家可以直接发消息聊比赛或接我话茬。'
                : '免 @ 互动当前关闭，群友仍需 @ 我提问。';
            const modeText = session.testDurationSeconds > 0
              ? `${session.testDurationSeconds} 秒回放测试（${session.matchTitle} 第 ${session.gameNumber} 局）`
              : session.mode === 'replay'
                ? `回放试播（${session.matchTitle} 第 ${session.gameNumber} 局）`
                : session.mode === 'waiting'
                  ? `赛前自动守候（${session.matchTitle}）`
                  : `实时解说（${session.matchTitle} 第 ${session.gameNumber} 局）`;
            const durationHint = session.testDurationSeconds > 0 ? `\n（${session.testDurationSeconds} 秒后自动结束，也可发「/解说 停」提前收工）` : '';
            await worldsCommentary.sendTargetMessage(
              parsedTarget.targetKey,
              `管理后台已开启英雄联盟世界赛${modeText}！\n${freeNote}${durationHint}`
            ).catch(() => {});
            if (session.mode === 'live' || session.mode === 'replay') {
              await worldsCommentary.pollGroup(parsedTarget.targetKey, { force: true }).catch(() => {});
            }
            const overview = await worldsCommentary.getOverview().catch(() => ({ live: [], upcoming: [], completed: [] }));
            return send(200, { ok: true, session, ...worldsSnapshot(), overview });
          } catch (error) {
            throw new HttpError(400, error.message);
          }
        }
        if (path === '/api/worlds-commentary/stop' && req.method === 'POST') {
          const input = parseJSON(await body(req));
          const targetKey = String(input.targetKey || input.groupId || '').trim();
          if (!targetKey) throw new HttpError(400, '缺少目标 targetKey / groupId');
          if (role !== 'owner' && targetKey.startsWith('private:')) throw new HttpError(403, '当前账户仅可控制群聊解说');
          await worldsCommentary.stopSession(targetKey, { reason: 'manual', notifyGroup: input.notifyGroup !== false });
          const overview = await worldsCommentary.getOverview().catch(() => ({ live: [], upcoming: [], completed: [] }));
          return send(200, { ok: true, ...worldsSnapshot(), overview });
        }
        if (path === '/api/game-calendar' && req.method === 'GET') return send(200, gameCalendar.status());
        if (path === '/api/game-calendar' && req.method === 'PUT') {
          try { return send(200, gameCalendar.configure(parseJSON(await body(req)))); }
          catch (error) { throw new HttpError(400, error.message); }
        }
        const gameCalendarSub = /^\/api\/game-calendar\/(codes|activities|sync|preview)(?:\/([a-zA-Z0-9_-]{1,64})(?:\/(remove))?)?$/.exec(path);
        if (gameCalendarSub && ['POST', 'PUT'].includes(req.method)) {
          const [, kind, itemId, action] = gameCalendarSub, input = parseJSON(await body(req));
          try {
            if (kind === 'sync' && !itemId && req.method === 'POST') return send(200, await gameCalendar.syncOfficial(input.game || ''));
            if (kind === 'preview' && !itemId && req.method === 'POST') return send(200, await gameCalendar.preview(input.mode || 'codes', input.game || ''));
            if (kind === 'codes') {
              if (!itemId && req.method === 'POST') return send(201, gameCalendar.upsertCode(input));
              if (itemId && !action && req.method === 'PUT') return send(200, gameCalendar.upsertCode(input, itemId));
              if (itemId && action === 'remove' && req.method === 'POST') return send(200, gameCalendar.removeCode(itemId));
            }
            if (kind === 'activities') {
              if (!itemId && req.method === 'POST') return send(201, gameCalendar.upsertActivity(input));
              if (itemId && !action && req.method === 'PUT') return send(200, gameCalendar.upsertActivity(input, itemId));
              if (itemId && action === 'remove' && req.method === 'POST') return send(200, gameCalendar.removeActivity(itemId));
            }
          } catch (error) { if (error.code) throw error; throw new HttpError(error.status || 400, error.message); }
          throw new HttpError(405, '不支持的游戏日历操作');
        }
        if (path === '/api/subscriptions' && req.method === 'GET') return send(200, subscriptions.status());
        const subscriptionMatch = /^\/api\/subscriptions(?:\/([a-f0-9-]{36})(?:\/(preview|check|probe|remove))?)?$/.exec(path);
        if (subscriptionMatch && ['POST', 'PUT'].includes(req.method)) {
          const [, entryId, action] = subscriptionMatch, input = parseJSON(await body(req));
          try {
            if (!entryId && req.method === 'PUT') return send(200, subscriptions.configure(input));
            if (!entryId && req.method === 'POST') return send(201, subscriptions.upsert(input));
            if (entryId && !action && req.method === 'PUT') return send(200, subscriptions.upsert(input, entryId));
            if (action && req.method === 'POST') {
              const result = action === 'preview' ? await subscriptions.preview(entryId, { renderCard: true }) : action === 'check' ? await subscriptions.check(entryId) : action === 'probe' ? await subscriptions.probe(entryId) : subscriptions.remove(entryId);
              return send(200, result);
            }
          } catch (error) { if (error.code) throw error; throw new HttpError(error.status || 400, error.message); }
          throw new HttpError(405, '不支持的订阅操作');
        }
        if (path === '/api/music/search' && req.method === 'POST') return send(200, { tracks: await bot.music.search(parseJSON(await body(req)).term) });
        if (path === '/api/music/tracks' && req.method === 'POST') { bot.music.addTrack(parseJSON(await body(req))); return send(200, bot.music.status()); }
        if (path === '/api/music/tracks/remove' && req.method === 'POST') { bot.music.removeTrack(parseJSON(await body(req)).title); return send(200, bot.music.status()); }
        if (path === '/api/music' && req.method === 'GET') return send(200, bot.music.status());
        if (path === '/api/music/check' && req.method === 'POST') return send(200, await bot.music.checkSources());

        // L5: 仅主账户（owner）独占敏感管理、安全中心、密钥库、私聊、备份与健康管理
        if (!isOwnerAccount()) throw new HttpError(403, '当前账户无权访问此功能');
        const decodeAccountId = rawId => {
          try { return decodeURIComponent(rawId); }
          catch { throw new HttpError(400, '账号参数无效'); }
        };
        const parseExpectedRevision = raw => {
          if (raw === undefined || raw === null || raw === '') return undefined;
          const parsed = typeof raw === 'number' ? raw : (/^\d+$/.test(String(raw)) ? Number(raw) : NaN);
          if (!Number.isInteger(parsed) || parsed < 1) throw new HttpError(400, '账户版本参数无效');
          return parsed;
        };
        if (path === '/api/accounts' && req.method === 'GET') {
          const members = workspaceAccounts.list();
          const memberMeta = workspaceAccounts.listMeta();
          const ownerStats = sessions.activeStats(store.admin);
          const accounts = [{ id: 'owner', username, role, enabled: true }, ...members];
          const meta = {
            owner: { revision: 1, createdAt: 0, updatedAt: 0, lastLoginAt: ownerStats.lastLoginAt, activeSessions: ownerStats.activeSessions },
            ...memberMeta
          };
          const summary = {
            total: accounts.length,
            enabled: accounts.filter(item => item.enabled).length,
            disabled: accounts.filter(item => !item.enabled).length,
            admins: members.filter(item => item.role === 'admin').length,
            maintainers: members.filter(item => item.role === 'maintainer').length,
            operators: members.filter(item => item.role === 'operator').length,
            viewers: members.filter(item => item.role === 'viewer').length,
            activeSessions: Object.values(meta).reduce((sum, item) => sum + (item.activeSessions || 0), 0)
          };
          return send(200, { accounts, meta, summary });
        }
        if (path === '/api/accounts' && req.method === 'POST') {
          limitAction(`workspace-accounts:${id}`);
          const input = parseJSON(await body(req, 4096));
          const created = await workspaceAccounts.create(input, store.admin.username);
          bot.log('info', `已创建工作空间账户 ${created.username}（${roleLabels[created.role] || created.role}）`, { source: 'workspace' });
          return send(201, { account: created });
        }
        const revokeAccountSessionsPath = /^\/api\/accounts\/([^/]+)\/revoke-sessions$/.exec(path);
        if (revokeAccountSessionsPath && req.method === 'POST') {
          const accountId = decodeAccountId(revokeAccountSessionsPath[1]);
          limitAction(`workspace-accounts:${id}`);
          if (accountId === 'owner') {
            const revoked = sessions.revokeOthers(id);
            bot.log('info', `主账户已下线其他设备会话（共 ${revoked} 个）`, { source: 'workspace' });
            return send(200, { ok: true, revoked, scope: 'others' });
          }
          const result = workspaceAccounts.revokeSessions(accountId);
          bot.log('info', `已强制下线工作空间账户 ${result.account.username}（撤销 ${result.revoked} 个会话）`, { source: 'workspace' });
          return send(200, { ok: true, revoked: result.revoked, scope: 'all' });
        }
        const workspaceAccountPath = /^\/api\/accounts\/([^/]+)$/.exec(path);
        if (workspaceAccountPath && req.method === 'PUT') {
          const accountId = decodeAccountId(workspaceAccountPath[1]);
          if (accountId === 'owner') throw new HttpError(403, '请在账号安全中管理主账户');
          limitAction(`workspace-accounts:${id}`);
          const input = parseJSON(await body(req, 4096));
          const { expectedRevision, ...patch } = input;
          const revision = parseExpectedRevision(expectedRevision);
          const updated = await workspaceAccounts.update(accountId, patch, store.admin.username, revision);
          const changes = [
            'username' in patch ? '用户名' : '',
            'role' in patch ? `角色=${roleLabels[updated.role] || updated.role}` : '',
            'enabled' in patch ? (updated.enabled ? '已启用' : '已停用') : '',
            'password' in patch ? '已重置密码' : ''
          ].filter(Boolean).join('、');
          bot.log('info', `已更新工作空间账户 ${updated.username}${changes ? `（${changes}）` : ''}`, { source: 'workspace' });
          return send(200, { account: updated });
        }
        if (workspaceAccountPath && req.method === 'DELETE') {
          const accountId = decodeAccountId(workspaceAccountPath[1]);
          if (accountId === 'owner') throw new HttpError(403, '主账户不能删除');
          limitAction(`workspace-accounts:${id}`);
          const raw = await body(req, 4096);
          const input = raw.length ? parseJSON(raw) : {};
          const revision = parseExpectedRevision(input.expectedRevision ?? requestUrl.searchParams.get('expectedRevision') ?? undefined);
          const removed = workspaceAccounts.delete(accountId, revision);
          bot.log('info', `已删除工作空间账户 ${removed.username}`, { source: 'workspace' });
          return send(200, { ok: true, id: removed.id });
        }
        if (path === '/api/security/phone' && req.method === 'GET') return send(200, phoneStatus());
        if ((path === '/api/security/phone/send' && req.method === 'POST')
          || (path === '/api/security/phone' && ['PUT', 'DELETE'].includes(req.method))) {
          if (!sms && req.method !== 'DELETE') throw new HttpError(503, '短信服务暂不可用');
          const input = parseJSON(await body(req, 4096));
          const ip = req.socket.remoteAddress || '';
          if (req.method === 'DELETE') limitAction(`sms-unbind:${ip}`, 5);
          const context = await checkPhoneManagement(req, id, input.currentPassword);
          const phone = req.method === 'DELETE' ? '' : normalizeSmsPhone(input.phone);
          if (req.method === 'POST') {
            const receipt = await sms.send({ phone, ip, purpose: 'bind', context,
              isCurrent: () => context === smsContext(id) && sessions.valid(id, store.admin) });
            return send(200, { ok: true, ...receipt });
          }
          const confirm = () => !store.admin.totp?.enabled || verifyAdminTotp(input.totpCode);
          const verified = req.method === 'PUT' ? sms.verify({ phone, ip, purpose: 'bind', context, code: input.code, confirm }) : confirm();
          if (!verified) {
            throw new HttpError(400, '验证失败，请检查输入或重新获取验证码');
          }
          store.setSmsPhone(phone);
          sms?.clear();
          pendingTotp.clear();
          sessions.clear();
          const next = sessions.create(store.admin);
          return send(200, { ok: true, ...phoneStatus() }, { 'Set-Cookie': cookie(next.id) });
        }
        if (path === '/api/memory' && req.method === 'GET') {
          const params = requestUrl.searchParams;
          try {
            return send(200, memoryStore.listAllFacts({
              botId: params.get('botId') || '', scopeType: params.get('scopeType') || '',
              scopeId: params.get('scopeId') || '', query: params.get('query') || '',
              limit: Number(params.get('limit') || 50), offset: Number(params.get('offset') || 0)
            }));
          } catch (error) { throw new HttpError(400, error.message); }
        }
        if (path === '/api/memory' && req.method === 'POST') {
          const input = parseJSON(await body(req));
          try { return send(201, { ok: true, item: memoryStore.addFact({ ...input, botId: input.botId || bot.selfId || '' }) }); }
          catch (error) { throw new HttpError(400, error.message); }
        }
        const memoryMatch = /^\/api\/memory\/(\d{1,12})$/.exec(path);
        if (memoryMatch && req.method === 'DELETE') {
          if (!memoryStore.deleteFact(Number(memoryMatch[1]))) throw new HttpError(404, '记忆不存在');
          return send(200, { ok: true });
        }
        if (path === '/api/backup/settings' && req.method === 'GET') {
          return send(200, { settings: autoBackup.getSettings(), backups: autoBackup.listBackups() });
        }
        if (path === '/api/backup/settings' && req.method === 'PUT') {
          const input = parseJSON(await body(req));
          try { autoBackup.saveSettings(input); }
          catch (error) { throw new HttpError(400, error.message); }
          return send(200, { settings: autoBackup.getSettings(), backups: autoBackup.listBackups() });
        }
        if (path === '/api/backup/list' && req.method === 'GET') {
          return send(200, { backups: autoBackup.listBackups() });
        }
        if (path === '/api/backup/run' && req.method === 'POST') {
          limitAction(`backup:${id}`, 5);
          const input = parseJSON(await body(req));
          try {
            const result = autoBackup.runBackup(typeof input.backupPassword === 'string' ? input.backupPassword : '');
            return send(200, { ok: true, result, settings: autoBackup.getSettings(), backups: autoBackup.listBackups() });
          } catch (error) { throw new HttpError(400, error.message); }
        }
        if (path === '/api/backup/inspect' && req.method === 'POST') {
          const input = parseJSON(await body(req, 36 * 1024 * 1024));
          const buffer = resolveBackupBuffer(input);
          if (typeof input.backupPassword !== 'string' || !input.backupPassword) throw new HttpError(400, '请提供备份密码');
          try { return send(200, { ok: true, info: inspectEncryptedBackup(buffer, input.backupPassword) }); }
          catch (error) { throw new HttpError(400, error.message); }
        }
        if (path === '/api/backup/restore' && req.method === 'POST') {
          limitAction(`backup:${id}`, 5);
          const input = parseJSON(await body(req, 36 * 1024 * 1024));
          await assertCurrentPassword(req, input.currentPassword);
          const buffer = resolveBackupBuffer(input);
          if (typeof input.backupPassword !== 'string' || !input.backupPassword) throw new HttpError(400, '请提供备份密码');
          try {
            inspectEncryptedBackup(buffer, input.backupPassword);
          } catch (error) { throw new HttpError(400, error.message); }
          throw new HttpError(409, '备份校验成功。恢复必须先停止服务，再在服务器运行离线恢复命令；在线恢复会破坏运行中的数据库。');
        }
        if (path === '/api/conversations/search' && req.method === 'GET') {
          const params = requestUrl.searchParams;
          const numeric = name => {
            const raw = params.get(name);
            if (raw === null || raw === '') return null;
            if (!/^\d{1,16}$/.test(raw)) throw new HttpError(400, '查询参数无效');
            return Number(raw);
          };
          const limit = numeric('limit'), offset = numeric('offset');
          return send(200, bot.conversations.searchMessages({
            query: params.get('query') || '', scope: params.get('scope') || '', groupId: params.get('groupId') || '',
            userId: params.get('userId') || '', model: params.get('model') || '', status: params.get('status') || '',
            dateFrom: numeric('dateFrom'), dateTo: numeric('dateTo'),
            ...(limit === null ? {} : { limit }), ...(offset === null ? {} : { offset })
          }));
        }
        const conversationExport = /^\/api\/conversations\/([a-f0-9-]{36})\/export$/.exec(path);
        if (conversationExport && req.method === 'GET') {
          const format = requestUrl.searchParams.get('format') || 'markdown';
          const scope = requestUrl.searchParams.get('scope') || 'thread';
          if (!['markdown', 'json'].includes(format) || !['thread', 'detail'].includes(scope)) throw new HttpError(400, '导出参数无效');
          const exported = bot.conversations.exportConversation(conversationExport[1], { format, scope });
          if (!exported) throw new HttpError(404, '会话不存在');
          res.writeHead(200, {
            'Content-Type': exported.contentType,
            'Content-Disposition': `attachment; filename="${exported.filename}"`
          });
          res.end(exported.content);
          return;
        }
        if (path.startsWith('/api/health-monitor')) assertHealthOwner();
        if (path === '/api/health-monitor/profile') {
          if (req.method !== 'PUT') throw new HttpError(405, '档案编辑仅支持 PUT 请求');
          const input = parseJSON(await body(req));
          const userId = parseHealthUserId(input.userId);
          const existing = healthPlannerStore.state.users[userId] || null;
          const rawProfile = input.profile && typeof input.profile === 'object' && !Array.isArray(input.profile) ? input.profile : input;
          const merged = { ...(existing?.profile || {}) };
          for (const key of ['sex', 'age', 'heightCm', 'weightKg', 'bodyFatPct', 'goal', 'activityLevel', 'dietStyle', 'dislikes', 'mealRatios']) {
            if (Object.hasOwn(rawProfile, key) && rawProfile[key] !== undefined) merged[key] = rawProfile[key];
          }
          const normalized = runHealthMutation(() => normalizeProfile(merged));
          const hasUserName = Object.hasOwn(input, 'userName');
          const cleanUserName = hasUserName ? String(input.userName ?? '').trim().slice(0, 60) : (existing?.userName || '');
          const user = healthPlannerStore.upsertProfile(userId, { userName: cleanUserName, groupId: existing?.groupId || '' }, normalized);
          if (hasUserName && cleanUserName === '') {
            user.userName = '';
            healthPlannerStore.save();
          }
          return send(200, { ok: true, userId, userName: user.userName, profile: user.profile });
        }
        if (path === '/api/health-monitor/meals') {
          if (!['POST', 'PUT', 'DELETE'].includes(req.method)) throw new HttpError(405, '餐食管理仅支持 POST/PUT/DELETE 请求');
          const input = parseJSON(await body(req));
          const userId = parseHealthUserId(input.userId);
          const existingUser = healthPlannerStore.state.users[userId];
          if (!existingUser) throw new HttpError(404, '用户不存在');
          if (req.method === 'POST') {
            const day = runHealthMutation(() => assertValidDayKey(input.day));
            const summary = String(input.summary ?? '').trim().slice(0, 160);
            if (!summary) throw new HttpError(400, '请填写餐食名称/摘要');
            const mealType = normalizeAdminMealType(input.mealType, 'lunch');
            const calories = parseNonNegNumber(input.calories, '热量', { required: true, max: 20000 });
            const proteinG = parseNonNegNumber(input.proteinG, '蛋白质', { max: 5000 }) ?? 0;
            const carbsG = parseNonNegNumber(input.carbsG, '碳水', { max: 5000 }) ?? 0;
            const fatG = parseNonNegNumber(input.fatG, '脂肪', { max: 5000 }) ?? 0;
            const today = beijingDateParts(healthPlannerStore.now()).day;
            const loggedAt = parseBeijingLoggedAt(day, input.loggedAt, input.time)
              ?? (day === today ? healthPlannerStore.now() : Date.parse(`${day}T12:00:00+08:00`));
            const items = sanitizeMealItemsInput(input.items) || [];
            const source = typeof input.source === 'string' && input.source.trim() ? input.source.trim().slice(0, 32) : 'manual';
            if (Object.hasOwn(input, 'appleSynced') && input.appleSynced !== undefined && typeof input.appleSynced !== 'boolean') {
              throw new HttpError(400, 'appleSynced 必须为布尔值');
            }
            const appleSynced = typeof input.appleSynced === 'boolean' ? input.appleSynced : undefined;
            const result = runHealthMutation(() => healthPlannerStore.addMealLog(
              userId,
              day,
              { mealType, summary, calories, proteinG, carbsG, fatG, items, source, loggedAt },
              appleSynced === true ? false : input.queueApple === true,
              { manualSync: true, appleSynced }
            ));
            return send(201, { ok: true, day, meal: result.log, appleSyncItem: result.appleSyncItem });
          }
          if (req.method === 'PUT') {
            const day = runHealthMutation(() => assertValidDayKey(input.day));
            const targetDay = input.targetDay !== undefined && input.targetDay !== ''
              ? runHealthMutation(() => assertValidDayKey(input.targetDay))
              : '';
            const mealId = String(input.mealId ?? input.id ?? '').trim();
            if (!mealId) throw new HttpError(400, 'mealId 不能为空');
            const patch = {};
            if (Object.hasOwn(input, 'summary')) {
              const summary = String(input.summary ?? '').trim().slice(0, 160);
              if (!summary) throw new HttpError(400, '请填写餐食名称/摘要');
              patch.summary = summary;
            }
            if (Object.hasOwn(input, 'mealType') && input.mealType !== undefined) {
              patch.mealType = normalizeAdminMealType(input.mealType);
            }
            if (Object.hasOwn(input, 'calories') && input.calories !== undefined) {
              patch.calories = parseNonNegNumber(input.calories, '热量', { required: true, max: 20000 });
            }
            if (Object.hasOwn(input, 'proteinG') && input.proteinG !== undefined) {
              patch.proteinG = parseNonNegNumber(input.proteinG, '蛋白质', { required: true, max: 5000 });
            }
            if (Object.hasOwn(input, 'carbsG') && input.carbsG !== undefined) {
              patch.carbsG = parseNonNegNumber(input.carbsG, '碳水', { required: true, max: 5000 });
            }
            if (Object.hasOwn(input, 'fatG') && input.fatG !== undefined) {
              patch.fatG = parseNonNegNumber(input.fatG, '脂肪', { required: true, max: 5000 });
            }
            if (Object.hasOwn(input, 'source') && typeof input.source === 'string' && input.source.trim()) {
              patch.source = input.source.trim().slice(0, 32);
            }
            if (Object.hasOwn(input, 'items') && input.items !== undefined) {
              patch.items = sanitizeMealItemsInput(input.items) || [];
            }
            const effectiveDay = targetDay || day;
            const hasTimeInput = (input.loggedAt !== undefined && input.loggedAt !== null && input.loggedAt !== '')
              || (input.time !== undefined && String(input.time).trim() !== '');
            if (hasTimeInput) {
              patch.loggedAt = parseBeijingLoggedAt(effectiveDay, input.loggedAt, input.time);
            } else if (targetDay && targetDay !== day) {
              const cur = (existingUser.mealLogs?.[day] || []).find(m => m?.id === mealId);
              const hhmm = cur?.loggedAt ? beijingDateParts(cur.loggedAt).time : '12:00';
              patch.loggedAt = Date.parse(`${targetDay}T${hhmm}:00+08:00`);
            }
            if (Object.hasOwn(input, 'appleSynced') && input.appleSynced !== undefined && typeof input.appleSynced !== 'boolean') {
              throw new HttpError(400, 'appleSynced 必须为布尔值');
            }
            const appleSynced = typeof input.appleSynced === 'boolean' ? input.appleSynced : undefined;
            const result = runHealthMutation(() => healthPlannerStore.updateMealLog(
              userId,
              { day, mealId, targetDay, patch, queueApple: appleSynced === true ? false : input.queueApple === true, appleSynced }
            ));
            return send(200, { ok: true, day: result.day, meal: result.log, appleSyncItem: result.appleSyncItem });
          }
          const day = runHealthMutation(() => assertValidDayKey(input.day));
          const mealId = String(input.mealId ?? input.id ?? '').trim();
          if (!mealId) throw new HttpError(400, 'mealId 不能为空');
          const removed = runHealthMutation(() => healthPlannerStore.deleteMealLog(userId, { day, mealId }));
          return send(200, { ok: true, day, removed });
        }
        if (path === '/api/health-monitor/daily') {
          if (req.method !== 'PUT') throw new HttpError(405, '每日指标编辑仅支持 PUT 请求');
          const input = parseJSON(await body(req));
          const userId = parseHealthUserId(input.userId);
          if (!healthPlannerStore.state.users[userId]) throw new HttpError(404, '用户不存在');
          const day = runHealthMutation(() => assertValidDayKey(input.day));
          const raw = input.metrics && typeof input.metrics === 'object' && !Array.isArray(input.metrics) ? input.metrics : input;
          const payload = {};
          for (const key of ['steps', 'activeEnergyKcal', 'restingEnergyKcal', 'dietaryEnergyKcal', 'proteinG', 'weightKg', 'bodyFatPct']) {
            if (!Object.hasOwn(raw, key) || raw[key] === undefined) continue;
            if (raw[key] === null || raw[key] === '') payload[key] = null;
            else {
              const num = Number(raw[key]);
              if (!Number.isFinite(num)) throw new HttpError(400, `${key} 必须为有效数字`);
              payload[key] = num;
            }
          }
          if (Object.hasOwn(input, 'appleSynced') && input.appleSynced !== undefined && typeof input.appleSynced !== 'boolean') {
            throw new HttpError(400, 'appleSynced 必须为布尔值');
          }
          const appleSynced = typeof input.appleSynced === 'boolean' ? input.appleSynced : undefined;
          const result = runHealthMutation(() => healthPlannerStore.upsertDailyMetrics(
            userId,
            day,
            payload,
            { queueApple: appleSynced === true ? false : input.queueApple === true, syncCurrentProfile: input.syncCurrentProfile === true, appleSynced }
          ));
          return send(200, { ok: true, day: result.day, metrics: result.metrics, appleSyncItem: result.appleSyncItem });
        }
        if (path === '/api/health-monitor/apple-sync') {
          if (req.method !== 'POST') throw new HttpError(405, 'Apple 同步队列操作仅支持 POST 请求');
          const input = parseJSON(await body(req));
          const userId = parseHealthUserId(input.userId);
          if (!healthPlannerStore.state.users[userId]) throw new HttpError(404, '用户不存在');
          const action = String(input.action || 'enqueue').trim();
          const parseSyncScope = () => {
            const from = input.from ? runHealthMutation(() => assertValidDayKey(input.from)) : '';
            const to = input.to ? runHealthMutation(() => assertValidDayKey(input.to)) : '';
            if (from && to && from > to) throw new HttpError(400, '日期范围无效');
            const days = Array.isArray(input.days) ? runHealthMutation(() => input.days.map(d => assertValidDayKey(d))) : [];
            const mealIds = Array.isArray(input.mealIds) ? input.mealIds.map(x => String(x || '').trim()).filter(Boolean) : [];
            return { mealIds, days, from, to };
          };
          if (action === 'enqueue') {
            const scope = parseSyncScope();
            const result = runHealthMutation(() => healthPlannerStore.enqueueAppleSync(userId, {
              ...scope,
              includeMeals: input.includeMeals !== false,
              includeVitals: input.includeVitals === true,
              onlyUnsynced: input.onlyUnsynced === true
            }));
            return send(200, { ok: true, action, ...result });
          }
          if (action === 'packet') {
            const scope = parseSyncScope();
            const packet = runHealthMutation(() => healthPlannerStore.buildUnsyncedApplePacket(userId, {
              ...scope,
              includeMeals: input.includeMeals !== false,
              includeVitals: input.includeVitals !== false,
              onlyUnsynced: input.onlyUnsynced !== false
            }));
            return send(200, { ok: true, action, packet });
          }
          if (action === 'mark-synced') {
            const scope = parseSyncScope();
            const ids = Array.isArray(input.ids) ? input.ids.map(x => String(x || '').trim()).filter(Boolean) : [];
            const result = runHealthMutation(() => healthPlannerStore.markAppleSynced(userId, {
              ids,
              ...scope,
              includeMeals: input.includeMeals !== false,
              includeVitals: input.includeVitals !== false,
              onlyUnsynced: input.onlyUnsynced !== false,
              removeFromQueue: input.removeFromQueue !== false
            }));
            return send(200, { ok: true, action, ...result });
          }
          if (action === 'set-sync-status') {
            if (typeof input.synced !== 'boolean') throw new HttpError(400, '请提供布尔类型的 synced 同步状态');
            const scope = parseSyncScope();
            const ids = Array.isArray(input.ids) ? input.ids.map(x => String(x || '').trim()).filter(Boolean) : [];
            const result = runHealthMutation(() => healthPlannerStore.setAppleSyncStatus(userId, {
              synced: input.synced,
              ids,
              ...scope,
              includeMeals: input.includeMeals !== false,
              includeVitals: input.includeVitals !== false,
              onlyUnsynced: input.onlyUnsynced === true,
              removeFromQueue: input.removeFromQueue !== false,
              queueWhenUnsynced: input.queueWhenUnsynced === true
            }));
            return send(200, { ok: true, action, ...result });
          }
          if (action === 'remove') {
            const ids = Array.isArray(input.ids) ? input.ids.map(x => String(x || '').trim()).filter(Boolean) : [];
            if (!ids.length) throw new HttpError(400, '请提供要移除的队列项 ID');
            const result = runHealthMutation(() => healthPlannerStore.removePendingAppleSync(userId, { ids }));
            return send(200, { ok: true, action, ...result });
          }
          if (action === 'clear') {
            const result = runHealthMutation(() => healthPlannerStore.removePendingAppleSync(userId, { clearAll: true }));
            return send(200, { ok: true, action, ...result });
          }
          throw new HttpError(400, '不支持的同步队列操作');
        }
        if (path === '/api/health-monitor/watch-day') {
          if (req.method !== 'GET') throw new HttpError(405, 'Apple Watch 日数据仅支持 GET 读取');
          const rawUserId = requestUrl.searchParams.get('userId');
          const allUserIds = Object.keys(healthPlannerStore.state.users || {});
          const userId = rawUserId !== null
            ? parseHealthUserId(rawUserId)
            : (allUserIds.find(uid => healthPlannerStore.watchDays.listDays(uid, 1).length > 0) || allUserIds[0] || '');
          if (!userId || !healthPlannerStore.state.users[userId]) {
            throw new HttpError(404, '用户不存在');
          }
          const rawDay = requestUrl.searchParams.get('date');
          const day = rawDay === null
            ? null
            : ['today', 'yesterday', 'latest'].includes(rawDay)
              ? rawDay
              : runHealthMutation(() => assertValidDayKey(rawDay));
          const availableDays = healthPlannerStore.watchDays.listDays(userId, 60);
          const data = healthPlannerStore.watchDays.get(userId, day, healthPlannerStore.now());
          if (!data) {
            return send(404, { error: '该日尚未上传 Apple Watch 数据', userId, availableDays });
          }
          return send(200, { ok: true, userId, date: data.date, availableDays, data, summary: summarizeWatchDay(data) });
        }
        if (path === '/api/health-monitor' || path === '/api/health-monitor/export') {
          if (req.method !== 'GET') throw new HttpError(405, '健康监看仅支持读取');
          const report = buildHealthMonitorReport(healthPlannerStore, requestUrl.searchParams);
          if (path.endsWith('/export')) {
            const exported = exportHealthMonitorReport(report, {
              format: requestUrl.searchParams.get('format') || 'csv',
              kind: requestUrl.searchParams.get('kind') || 'daily'
            });
            res.writeHead(200, {
              'Content-Type': exported.contentType,
              'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(exported.filename)}`
            });
            res.end(exported.body); return;
          }
          return send(200, report);
        }
        const initialFile = join(dataDir, 'initial-password.txt');
        if (existsSync(initialFile)) {
          try { if (Date.now() - statSync(initialFile).mtimeMs > 24 * 3600 * 1000) unlinkSync(initialFile); } catch {}
        }
        if (path === '/api/model-library' && req.method === 'GET') return send(200, publicModelLibrary(store.config));
        if (path === '/api/model-library' && req.method === 'PUT') {
          const input = parseJSON(await body(req));
          if (input.revision !== libraryRevision(store.config)) throw new HttpError(409, '模型库已在其他页面更新，请刷新后再保存');
          try { store.save({ modelProfiles: input.profiles, modelRoutes: input.routes, ...(input.fallbackEnabled !== undefined ? {modelFallbackEnabled:input.fallbackEnabled}:{}), ...(input.fallbackProfileId !== undefined ? {modelFallbackProfileId:input.fallbackProfileId}: {}) }); }
          catch (error) { if (error.code) throw error; throw new HttpError(400, error.message); }
          return send(200, publicModelLibrary(store.config));
        }
        if (path === '/api/model-library/import' && req.method === 'POST') {
          const input = parseJSON(await body(req));
          if (input.revision !== libraryRevision(store.config)) throw new HttpError(409, '模型库已更新，请刷新后重试');
          try { store.save({ modelProfiles: importLegacyModels(store.config) }); }
          catch (error) { throw new HttpError(400, error.message); }
          return send(200, publicModelLibrary(store.config));
        }
        const runLibraryAction = async (config, action) => {
          if (action === 'models') {
            try { return send(200, { models: await bot.models(config) }); }
            catch (error) { throw new HttpError(502, `获取模型列表失败：${modelTestError(error)}`); }
          }
          if (bot.testing) throw new HttpError(429, '模型测试正在进行，请稍候');
          bot.testing = true;
          try {
            const answer = await bot.completion('请只回复“连接成功”。', { ...config, webSearchEnabled: false, documentGenerationEnabled: false, maxTokens: 4096, maxTokensUnlimited: false, timeoutSeconds: 60, timeoutUnlimited: false });
            return send(200, { text: answer.text.slice(0, 500), model: config.model, provider: config.apiProvider });
          } catch (error) { throw new HttpError(502, `模型测试失败：${modelTestError(error)}`); }
          finally { bot.testing = false; }
        };
        if (['/api/model-library/models', '/api/model-library/test'].includes(path) && req.method === 'POST') {
          limitAction(`model:${id}`, 20);
          const input = parseJSON(await body(req));
          let profiles;
          try { profiles = validateModelProfiles([input.profile], store.config.modelProfiles); }
          catch (error) { throw new HttpError(400, error.message); }
          const config = profileConfig({ ...store.config, modelProfiles: profiles }, profiles[0].id);
          return await runLibraryAction(config, path.endsWith('/models') ? 'models' : 'test');
        }
        const libraryAction = /^\/api\/model-library\/([a-zA-Z0-9_-]{1,64})\/(models|test)$/.exec(path);
        if (libraryAction && req.method === 'POST') {
          limitAction(`model:${id}`, 20);
          const config = profileConfig(store.config, libraryAction[1]);
          return await runLibraryAction(config, libraryAction[2]);
        }
        if (path === '/api/health-planner' && req.method === 'GET') {
          assertHealthOwner();
          return send(200, healthPlanner.status());
        }
        if (path === '/api/health-planner' && req.method === 'PUT') {
          assertHealthOwner();
          try {
            healthPlanner.configure(parseJSON(await body(req)));
            return send(200, healthPlanner.status());
          } catch (error) {
            throw new HttpError(400, error.message);
          }
        }
        if (path === '/api/config' && req.method === 'GET') return send(200, { ...publicConfig(store.config), qqSmsLoginAvailable: qqSmsLogin.available });
        if (path === '/api/setup-api-key' && req.method === 'POST') {
          const input = parseJSON(await body(req));
          // First-use binding never overwrites a key saved by another tab or session.
          if (modelConfig(store.config).deepseekKey) return send(200, publicConfig(store.config));
          if (typeof input.key !== 'string' || !input.key.trim() || input.key.length > 2048 || /[\r\n]/.test(input.key)) {
            throw new HttpError(400, '请填写有效的 API Key（不超过 2048 个字符，不能包含换行）');
          }
          const provider = input.provider ?? 'deepseek';
          if (!['deepseek', 'openai'].includes(provider)) throw new HttpError(400, '不支持的 API 服务商');
          const config = store.save({ apiProvider: provider, [provider === 'openai' ? 'openaiKey' : 'deepseekKey']: input.key.trim() });
          bot.log('success', '首次 API Key 绑定完成');
          return send(200, config);
        }
        if (path === '/api/config' && req.method === 'PUT') {
          const result = await saveConsoleConfig(parseJSON(await body(req)));
          bot.log('info', '配置已保存'); return send(200, result);
        }
        if (path === '/api/usage-scopes' && req.method === 'GET') {
          try { return send(200, tokenUsage.scopeStatus(Object.fromEntries(requestUrl.searchParams))); }
          catch(error) { throw new HttpError(400,error.message); }
        }
        if (path === '/api/operations' && req.method === 'GET') return send(200, { ...operations.status(), config: Object.fromEntries(['billReportEnabled','billReportTime','billReportFrequency','consolePublicUrl','emailAlertsEnabled','smtpHost','smtpPort','smtpSecure','smtpUser','emailAlertRecipient'].map(k=>[k,store.config[k]])), smtpPasswordConfigured:Boolean(store.config.smtpPassword) });
        if (path === '/api/operations/report' && req.method === 'POST') {
          const input = parseJSON(await body(req));
          if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(k => !['period','provider','start','end'].includes(k))) throw new HttpError(400,'手动账单只使用已保存的邮箱配置');
          try { return send(200, await operations.sendReport(input.period, input)); }
          catch(error) { throw new HttpError(error.status || 502,error.message); }
        }
        if (path === '/api/operations' && req.method === 'PUT') {
          const input = parseJSON(await body(req));
          const allowed = ['billReportEnabled','billReportTime','billReportFrequency','consolePublicUrl','emailAlertsEnabled','smtpHost','smtpPort','smtpSecure','smtpUser','smtpPassword','emailAlertRecipient'];
          if (!input || Object.keys(input).some(k=>!allowed.includes(k))) throw new HttpError(400,'运维设置字段无效');
          try { store.save(input); return send(200,{ok:true}); } catch(error){throw new HttpError(400,error.message);}
        }
        if (path === '/api/api-billing' && req.method === 'GET') return send(200, tokenUsage.apiStatus());
        if (path === '/api/api-billing/calibrate' && req.method === 'POST') {
          try { return send(200, tokenUsage.calibrateApi(parseJSON(await body(req)))); }
          catch (error) { throw new HttpError(400, error.message); }
        }
        if (path === '/api/token-usage' && req.method === 'GET') {
          try { return send(200, tokenUsage.status({ ...Object.fromEntries(requestUrl.searchParams), detailed: requestUrl.searchParams.get('detailed') === '1' })); }
          catch (error) { throw new HttpError(400, error.message); }
        }
        if (path === '/api/token-usage/prices/sync' && req.method === 'POST') {
          await body(req);
          return send(200, await tokenUsage.syncPrices());
        }
        if (path === '/api/token-usage/pricing' && req.method === 'PUT') {
          try {
            const result = tokenUsage.configurePricing(parseJSON(await body(req)));
            bot.log('info', 'Token 计费规则已更新');
            return send(200, result);
          } catch (error) { throw new HttpError(400, error.message); }
        }
        if (path === '/api/token-usage/clear' && req.method === 'POST') {
          await body(req);
          const result = tokenUsage.clear();
          bot.log('info', 'Token 累计用量与账单记录已清空');
          return send(200, result);
        }
        if (path === '/api/test-email' && req.method === 'POST') {
          const input = parseJSON(await body(req));
          if (Object.keys(input).length) throw new HttpError(400, '测试邮件只使用已保存的 SMTP 配置');
          try { return send(200, await emailAlerts.testEmail()); }
          catch (error) { throw new HttpError(error.status || 502, error.message); }
        }
        if (path === '/api/checkin' && req.method === 'GET') return send(200, checkin.status());
        if (path === '/api/checkin' && req.method === 'PUT') {
          try { return send(200, checkin.configure(parseJSON(await body(req)))); }
          catch (error) { if (error.code) throw error; throw new HttpError(400, error.message); }
        }
        if (path === '/api/links' && req.method === 'GET') return send(200, await bot.links.status());
        if (path === '/api/links/douyin' && req.method === 'GET') return send(200, { ...douyin.status(), qr: douyin.qrPublic(), challenge: douyinChallenge.status() });
        if (/^\/api\/links\/douyin\/challenge(?:\/interact)?$/.test(path) && req.method === 'POST') {
          const input = parseJSON(await body(req));
          try {
            const result = path.endsWith('/interact')
              ? await douyinChallenge.interact(input)
              : await douyinChallenge.view();
            return send(200, result);
          } catch (error) { throw new HttpError(400, error.message); }
        }
        if (/^\/api\/links\/douyin\/(qrcode|poll|check|settings|cancel|verification|interact)$/.test(path) && req.method === 'POST') {
          const action = path.split('/').at(-1), input = parseJSON(await body(req));
          try {
            const result = action === 'qrcode' ? await douyin.generateQr() : action === 'poll' ? await douyin.pollQr()
              : action === 'check' ? await douyin.check() : action === 'cancel' ? douyin.cancel()
                : action === 'verification' ? await douyin.verification() : action === 'interact' ? await douyin.verification(input) : douyin.configure(input.autoCheck);
            return send(200, result);
          } catch (error) { throw new HttpError(400, error.message); }
        }
        if (path === '/api/links/bilibili' && req.method === 'GET') return send(200, bilibili.status());
        if (/^\/api\/links\/bilibili\/(qrcode|poll|check|settings)$/.test(path) && req.method === 'POST') {
          const action = path.split('/').at(-1), input = parseJSON(await body(req));
          try {
            const result = action === 'qrcode' ? await bilibili.generateQr() : action === 'poll' ? await bilibili.pollQr()
              : action === 'check' ? await bilibili.check() : bilibili.configure(input.autoRefresh);
            return send(200, result);
          } catch (error) { throw new HttpError(400, error.message); }
        }
        if (['/api/links/cookies', '/api/links/cookies/clear'].includes(path) && req.method === 'POST') {
          const input = parseJSON(await body(req));
          let result;
          try {
            if (input.platform === 'bilibili') {
              if (!path.endsWith('/clear') && (typeof input.content !== 'string' || !input.content.trim())) throw new Error('请填写 Cookie');
              result = { platform: 'bilibili', ...bilibili.importCookie(path.endsWith('/clear') ? '' : input.content) };
            } else if (input.platform === 'douyin') {
              if (!path.endsWith('/clear') && (typeof input.content !== 'string' || !input.content.trim())) throw new Error('请填写 Cookie');
              result = douyin.importCookie(path.endsWith('/clear') ? '' : input.content);
            } else result = path.endsWith('/clear') ? bot.links.cookies.clear(input.platform) : bot.links.cookies.save(input.platform, input.content);
          }
          catch (error) { throw new HttpError(400, error.message); }
          bot.resetLinkCache(input.platform);
          bot.log('info', path.endsWith('/clear') ? '链接解析平台登录态已清除' : '链接解析平台登录态已保存');
          return send(200, result);
        }
        if (['/api/conversations', '/api/chat-threads'].includes(path) && req.method === 'GET') {
          const rawOffset = requestUrl.searchParams.get('offset') || '0';
          if (!/^\d{1,9}$/.test(rawOffset)) throw new HttpError(400, '会话分页参数无效');
          return send(200, bot.conversations[path === '/api/chat-threads' ? 'threads' : 'list']({ search: requestUrl.searchParams.get('search') || '', offset: Number(rawOffset) }));
        }
        if (path === '/api/conversations/prune' && req.method === 'POST') {
          const input = parseJSON(await body(req));
          try {
            if (input.groupId !== undefined || input.userId !== undefined) {
              if (input.groupId && !/^(?:private|\d{5,20})$/.test(String(input.groupId))) throw new HttpError(400, '群号格式无效');
              if (input.userId && !/^\d{5,20}$/.test(String(input.userId))) throw new HttpError(400, 'QQ 号格式无效');
              return send(200, bot.conversations.deleteByScope({ groupId: input.groupId || '', userId: input.userId || '' }));
            }
            const days = Number(input.days);
            if (!Number.isInteger(days) || days < 1 || days > 3650) throw new HttpError(400, '清理天数需为 1–3650 的整数');
            return send(200, bot.conversations.pruneOlderThan(days));
          } catch (error) {
            if (error.status) throw error;
            throw new HttpError(400, error.message);
          }
        }
        const conversationMatch = /^\/api\/(conversations|chat-threads)\/([a-f0-9-]{36})(\/reset)?$/.exec(path);
        if (conversationMatch) {
          if (conversationMatch[1] === 'conversations' && !conversationMatch[3] && req.method === 'DELETE') {
            if (!bot.conversations.deleteConversation(conversationMatch[2])) throw new HttpError(404, '会话不存在');
            return send(200, { ok: true });
          }
          if (conversationMatch[1] === 'conversations' && conversationMatch[3] && req.method === 'POST') {
            if (!bot.conversations.reset(conversationMatch[2])) throw new HttpError(404, '会话不存在');
            return send(200, { ok: true });
          }
          if (!conversationMatch[3] && req.method === 'GET') {
            const before = requestUrl.searchParams.get('before');
            if (before !== null && (!/^\d{1,16}$/.test(before) || !Number.isSafeInteger(Number(before)) || Number(before) < 1)) throw new HttpError(400, '消息分页参数无效');
            const detail = bot.conversations[conversationMatch[1] === 'chat-threads' ? 'thread' : 'detail'](conversationMatch[2], before === null ? null : Number(before));
            if (!detail) throw new HttpError(404, '会话不存在');
            return send(200, detail);
          }
        }
        if (path === '/api/models' && req.method === 'GET') {
          const legacy = modelConfig({ ...store.config, modelRoutes: {} });
          try { return send(200, { models: await bot.models(legacy), savedModel: legacy.model }); }
          catch (error) { throw new HttpError(502, error.message); }
        }
        if (path === '/api/qq-sms/status' && req.method === 'GET') {
          try { return send(200, await describeQQSms()); } catch (error) { throw qqSmsFailure(error); }
        }
        if (path === '/api/qq-sms/login' && req.method === 'POST') {
          const input = parseJSON(await body(req));
          if (typeof input.uin !== 'string' || !/^\d{5,20}$/.test(input.uin)) throw new HttpError(400, 'QQ 号格式不正确');
          if (typeof input.password !== 'string' || !input.password || input.password.length > 256 || /[\r\n]/.test(input.password)) throw new HttpError(400, 'QQ 密码长度或格式不正确');
          limitAction(`qq-sms-login:${id}`, 5);
          try {
            qqSmsLogin.assertReady(store.config);
            if (await napcatOnline()) throw new HttpError(409, 'NapCat 当前已登录 QQ，请先退出后再使用短信协议端');
            const helperState = await qqSmsLogin.start(input.uin, input.password);
            if (helperState.phase !== 'error') subscriptions.noteQqOffline();
            return send(202, await describeQQSms(helperState, { checkOnebot: helperState.phase === 'online' }));
          } catch (error) { throw qqSmsFailure(error); }
          finally { input.password = ''; }
        }
        if (path === '/api/qq-sms/sms/request' && req.method === 'POST') {
          limitAction(`qq-sms-request:${id}`, 2);
          try {
            qqSmsLogin.assertReady(store.config);
            const helperState = await qqSmsLogin.requestSms();
            return send(202, await describeQQSms(helperState, { checkOnebot: helperState.phase === 'online' }));
          } catch (error) { throw qqSmsFailure(error); }
        }
        if (path === '/api/qq-sms/sms/verify' && req.method === 'POST') {
          const input = parseJSON(await body(req));
          if (typeof input.code !== 'string' || !/^\d{6}$/.test(input.code)) throw new HttpError(400, '请输入 6 位短信验证码');
          limitAction(`qq-sms-verify:${id}`, 10);
          try {
            qqSmsLogin.assertReady(store.config);
            const helperState = await qqSmsLogin.submitSms(input.code);
            return send(202, await describeQQSms(helperState, { checkOnebot: helperState.phase === 'online' }));
          } catch (error) { throw qqSmsFailure(error); }
          finally { input.code = ''; }
        }
        if (path === '/api/qq-sms/ticket' && req.method === 'POST') {
          const input = parseJSON(await body(req));
          if (typeof input.ticket !== 'string' || !input.ticket || input.ticket.length > 4096 || /[\r\n]/.test(input.ticket)) throw new HttpError(400, 'ticket 长度或格式不正确');
          limitAction(`qq-sms-ticket:${id}`, 10);
          try {
            qqSmsLogin.assertReady(store.config);
            const helperState = await qqSmsLogin.submitTicket(input.ticket);
            return send(202, await describeQQSms(helperState, { checkOnebot: helperState.phase === 'online' }));
          } catch (error) { throw qqSmsFailure(error); }
          finally { input.ticket = ''; }
        }
        if (path === '/api/qq-sms/cancel' && req.method === 'POST') {
          limitAction(`qq-sms-cancel:${id}`, 10);
          try {
            qqSmsLogin.assertAvailableOnly();
            const helperState = await qqSmsLogin.cancel();
            return send(200, await describeQQSms(helperState, { checkOnebot: false }));
          } catch (error) { throw qqSmsFailure(error); }
        }
        if (path === '/api/napcat/connect' && req.method === 'POST') {
          const input = parseJSON(await body(req));
          if (input.totpCode && (typeof input.totpCode !== 'string' || !/^\d{6}$/.test(input.totpCode))) throw new HttpError(400, '动态验证码需为 6 位数字');
          try { return send(200, operations.describeConnection(await napcat.connect(input.totpCode))); } catch (error) { throw new HttpError(502, error.message); }
        }
        if (path === '/api/napcat/logout' && req.method === 'POST') {
          try { return send(200, await napcat.logout()); }
          catch (error) { throw new HttpError(error.kind === 'unconfigured' ? 400 : 502, error.message); }
        }
        if (path === '/api/webhook-token' && req.method === 'POST') return send(200, { token: store.config.webhookToken });
        if (path === '/api/test-deepseek' && req.method === 'POST') {
          if (bot.testing) throw new HttpError(429, '模型测试正在进行，请稍候');
          bot.testing = true;
          const detail = { receivedMessage: '请只回复“连接成功”。', replyMessage: '', replyStatus: 'generating', model: modelConfig(store.config).model, source: 'model_test' };
          const start = Date.now(), entry = bot.log('info', '正在测试模型 API 连接', { deepseekCalled: false, promptTokens: 0, completionTokens: 0, tokens: 0 }, detail);
          try {
            const answer = await bot.completion('请只回复“连接成功”。', { ...store.config, timeoutSeconds: Math.min(Number(store.config.timeoutSeconds) || 90, 90), timeoutUnlimited: false }, entry);
            Object.assign(detail, { replyMessage: answer.text.slice(0, 20000), replyStatus: 'test_completed' });
            Object.assign(entry, { level: 'success', message: '模型 API 连接测试成功' });
            return send(200, { text: answer.text.slice(0, 1000), tokens: answer.tokens });
          } catch (error) { detail.replyStatus = 'failed'; Object.assign(entry, { level: 'error', message: `模型 API 连接测试失败：${error.message}` }); throw new HttpError(502, error.message); }
          finally { entry.duration = Date.now() - start; bot.testing = false; }
        }
        if (path === '/api/totp/setup' && req.method === 'POST') {
          if (store.admin.totp?.enabled) throw new HttpError(400, '已启用两步验证，如需更换密钥请先关闭');
          limitAction(`totp:${id}`, 10);
          const now = Date.now();
          for (const [k, entry] of pendingTotp) if (entry.expiresAt <= now) pendingTotp.delete(k);
          if (!pendingTotp.has(id) && pendingTotp.size >= 32) throw new HttpError(429, '待绑定会话过多，请稍后重试');
          const secret = generateTotpSecret();
          const otpauthUrl = totpUri({ secret, username: store.admin.username });
          pendingTotp.set(id, { secret, expiresAt: now + 10 * 60 * 1000 });
          return send(200, { secret, otpauthUrl });
        }
        if (path === '/api/totp/enable' && req.method === 'POST') {
          const input = parseJSON(await body(req));
          await assertCurrentPassword(req, input.currentPassword);
          const pending = pendingTotp.get(id);
          if (!pending || pending.expiresAt <= Date.now()) {
            pendingTotp.delete(id);
            throw new HttpError(400, 'TOTP 绑定已过期，请重新生成二维码');
          }
          const code = typeof input.code === 'string' ? input.code.trim() : '';
          if (!verifyTotpCode(pending.secret, code)) throw new HttpError(400, '动态验证码无效，请核对手机时间后重试');
          const { codes, hashes } = generateRecoveryCodes(6);
          store.enableTotp(pending.secret, hashes);
          sms?.clear();
          pendingTotp.delete(id);
          sessions.clear();
          const next = sessions.create(store.admin, false);
          bot.log('success', '管理员已启用两步验证（TOTP）');
          return send(200, { ok: true, totpEnabled: true, recoveryCodes: codes }, { 'Set-Cookie': cookie(next.id) });
        }
        if (path === '/api/totp/disable' && req.method === 'POST') {
          const input = parseJSON(await body(req));
          await assertCurrentPassword(req, input.currentPassword);
          if (!store.admin.totp?.enabled) throw new HttpError(400, '当前未启用两步验证');
          const code = typeof input.code === 'string' ? input.code.trim() : '';
          if (!code || code.length > 32 || (!verifyTotpCode(store.admin.totp.secret, code) && !store.consumeRecoveryCode(code))) {
            throw new HttpError(400, '动态验证码或恢复码错误');
          }
          store.disableTotp();
          sms?.clear();
          sessions.clear();
          const next = sessions.create(store.admin, false);
          bot.log('warn', '管理员已关闭两步验证（TOTP）');
          return send(200, { ok: true, totpEnabled: false }, { 'Set-Cookie': cookie(next.id) });
        }
        if (path === '/api/backup/export' && req.method === 'POST') {
          limitAction(`backup:${id}`, 5);
          const input = parseJSON(await body(req));
          await assertCurrentPassword(req, input.currentPassword);
          const backupPassword = typeof input.backupPassword === 'string' ? input.backupPassword : '';
          if (backupPassword.length < 8 || backupPassword.length > 256) throw new HttpError(400, '备份加密口令需为 8–256 个字符');
          const tempDir = mkdtempSync(join(tmpdir(), 'qqbot-export-'));
          try {
            const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
            const filename = `qunyu-backup-${stamp}.qqbak.enc`;
            const outPath = join(tempDir, filename);
            createEncryptedBackup(dataDir, backupPassword, outPath);
            const payload = readFileSync(outPath);
            bot.log('info', '管理员已在线导出加密备份');
            res.writeHead(200, {
              'Content-Type': 'application/octet-stream',
              'Content-Disposition': `attachment; filename="${filename}"`,
              'Content-Length': payload.length
            });
            res.end(payload);
            return;
          } finally {
            rmSync(tempDir, { recursive: true, force: true });
          }
        }
        if (path === '/api/password' && req.method === 'POST') {
          const input = parseJSON(await body(req));
          await assertCurrentPassword(req, input.currentPassword, '原密码错误');
          try { await store.changePassword(input.newPassword); } catch (error) { throw new HttpError(400, error.message); }
          sms?.clear();
          sessions.clear(); return send(200, { ok: true }, { 'Set-Cookie': cookie('', 0) });
        }
        throw new HttpError(404, '接口不存在');
      }
      const mimeTypes = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.woff': 'font/woff', '.woff2': 'font/woff2' };
      const isAsset = /^\/assets\/[a-zA-Z0-9_.-]+\.(?:js|css|svg|png|jpg|webp|woff2?)$/.test(path);
      if (req.method === 'GET' && (path === '/favicon.svg' || isAsset)) {
        const file = join(root, 'dist', path.slice(1));
        if (!existsSync(file)) throw new HttpError(404, '资源不存在');
        res.writeHead(200, { 'Content-Type': `${mimeTypes[extname(file)]}; charset=utf-8` }); res.end(readFileSync(file)); return;
      }
      // 后台是 hash 路由的单页应用：刷新 /index.html 或不带扩展名的地址（如 /chats）时返回入口页，
      // 而不是 JSON 格式的 404，避免页面直接显示 {"error":"页面不存在"}。
      if (req.method === 'GET' && !path.startsWith('/onebot/') && !path.startsWith('/bridge/') && (path === '/' || path === '/index.html' || !extname(path))) {
        const file = join(root, 'dist', 'index.html');
        if (!existsSync(file)) throw new HttpError(503, '请先运行 npm run build 构建 Vue 后台');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(readFileSync(file)); return;
      }
      throw new HttpError(404, '页面不存在');
    } catch (error) {
      if (!res.headersSent && !res.destroyed) {
        if (error instanceof AdminSmsError && error.retryAfterSeconds) {
          send(error.status, { error: error.message, retryAfterSeconds: error.retryAfterSeconds }, { 'Retry-After': error.retryAfterSeconds });
        } else send(error.status || 500, { error: error.status ? error.message : '服务内部错误，请检查数据目录或服务日志' });
      }
      if (!error.status) console.error('[server]', error.code || error.name);
    }
  };
  const server = createServer((req, res) => withAccountTask(() => handleRequest(req, res)));
  server.on('upgrade', (req, socket, head) => {
    if (!onebotWs.handleUpgrade(req, socket, head)) {
      try { socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); } catch {}
      socket.destroy();
    }
  });
  server.requestTimeout = 90000;
  server.headersTimeout = 15000;
  server.setMaxListeners(Math.max(server.getMaxListeners(), 20));
  let reminderTimer = null;
  if (options.remindersAutoStart !== false) {
    server.once('listening', () => {
      reminderTimer = setInterval(() => {
        withAccountTask(() => reminderService.tick()).catch(error => bot.log('warn', `定时提醒巡检失败：${error.message}`));
      }, 30000);
      reminderTimer.unref?.();
    });
  }
  if (options.autoBackupAutoStart !== false) server.once('listening', () => autoBackup.start());
  if (options.bilibiliAutoStart !== false) server.once('listening', () => bilibili.start());
  if (options.douyinAutoStart !== false) server.once('listening', () => douyin.start());
  if (options.checkinAutoStart !== false) server.once('listening', () => checkin.start(withAccountTask));
  if (options.healthPlannerAutoStart !== false) server.once('listening', () => healthPlanner.start(withAccountTask));
  server.on('close', () => healthPlannerStore.watchDays.close());
  if (options.gameCalendarAutoStart !== false) server.once('listening', () => gameCalendar.start());
  if (options.worldsCommentaryAutoStart !== false) server.once('listening', () => worldsCommentary.start(withAccountTask));
  if (options.subscriptionAutoStart !== false) server.once('listening', () => subscriptions.start(withAccountTask));
  if (options.scheduledChatAutoStart !== false) server.once('listening', () => bot.scheduledChat.start());
  if (options.serverStatusAutoStart !== false) server.once('listening', () => resources.start());
  if (options.operationsAutoStart !== false) server.once('listening', () => operations.start());
  server.on('close', () => { clearInterval(reminderTimer); clearInterval(maintenanceTimer); groupHealth.close(); onebotWs.close(); autoBackup.close(); reminderService.close(); knowledgeBase.close(); memoryStore.close(); emailAlerts.close(); operations.close(); resources.close(); subscriptions.close(); bilibili.close(); douyin.close(); douyinChallenge.close(); funStore.close(); healthPlanner.close(); gameCalendar.close(); worldsCommentary.close(); bot.close(); sessions.close(); });
  return { server, store, bot, runtimeLogs, groupHealth, napcat, qqSmsLogin, onebotWs, operations, bilibili, douyin, douyinChallenge, checkin, healthPlanner, healthPlannerStore, worldsCommentary, worldsCommentaryStore, subscriptions, health, emailAlerts, gameCalendar, tokenUsage, tavern, fun: funService, funStore, sessions, resources, memoryStore, knowledgeBase, reminderService, customCommandStore, autoBackup, dataDir, instanceId };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const app = await createApplication();
    const host = process.env.HOST || '127.0.0.1', port = Number(process.env.PORT || 3080);
    app.server.on('error', error => {
      if (error.code === 'EADDRINUSE') {
        console.error(`启动失败：端口 ${port} 已被占用，已有程序在使用该端口。`);
        console.error(`如果机器人后台已在运行，请直接打开 http://${host}:${port}。`);
        console.error('如需在当前终端运行，请先在原终端按 Ctrl+C 停止已有后台，再执行 npm start。');
      } else {
        console.error('启动失败：', error.code || error.message);
      }
      app.onebotWs?.close(); app.resources.close(); app.subscriptions.close(); app.bilibili.close(); app.douyin.close(); app.douyinChallenge?.close(); app.worldsCommentary?.close(); app.bot.close(); app.sessions.close();
      process.exitCode = 1;
    });
    app.server.listen(port, host, () => {
      const listeningPort = app.server.address().port;
      app.server.once('close', registerRuntime(app.dataDir, listeningPort, app.instanceId));
      console.log(`QQ Bot 管理后台：http://${host}:${listeningPort}`);
      console.log(app.store.setupRequired ? '首次使用：打开后台页面，设置管理员账号和密码。' : '使用已设置的管理员账号和密码登录。');
    });
    const stop = () => { app.onebotWs?.close(); app.resources.close(); app.subscriptions.close(); app.bilibili.close(); app.douyin.close(); app.douyinChallenge?.close(); app.worldsCommentary?.close(); app.bot.close(); app.server.close(); app.server.closeIdleConnections(); setTimeout(() => process.exit(0), 5000).unref(); };
    process.on('SIGINT', stop); process.on('SIGTERM', stop);
  } catch (error) { console.error('启动失败：', error.message); process.exitCode = 1; }
}
