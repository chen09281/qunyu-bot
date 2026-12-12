import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { onebotFailureInfo } from './onebot-errors.mjs';

class NapcatError extends Error {
  constructor(message, kind = 'upstream') { super(message); this.kind = kind; }
}
const identity = config => createHash('sha256').update(JSON.stringify([config.napcatUrl, config.napcatToken, config.onebotUrl, config.onebotToken])).digest('hex');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const phases = {
  qrcode: ['waiting_scan', '等待扫码'], qrcode_ready: ['waiting_scan', '等待扫码'],
  generating_qrcode: ['waiting_scan', '正在生成二维码'], waiting_qrcode: ['waiting_scan', '等待扫码'],
  qrcode_scanned: ['scanned', '已扫码，等待确认'], initializing: ['initializing', '正在登录'],
  reconnecting: ['reconnecting', '正在重连'], offline: ['offline', 'QQ 登录已失效']
};
const qrFailure = (status, error) => status?.qq?.stalled
  ? 'NapCat 登录服务持续未就绪，无法生成二维码；请先点击「重启 NapCat 服务」，若仍失败请点击「退出 QQ 登录」清理旧缓存后再扫码'
  : error?.timeout
    ? 'NapCat 等待二维码生成超时，请检查当前登录状态后重试；若持续失败，请手动检查 NapCat 登录服务'
    : 'NapCat 尚未准备好登录二维码，请稍后重试；若持续失败，请检查 NapCat 登录服务';
const webuiErrorKind = error => ['unconfigured', 'auth', 'twoFactor', 'timeout', 'connection', 'response', 'qrcode'].includes(error?.kind) ? error.kind : 'upstream';
const SESSION_VERIFY_ACTIONS = new Set(['send_group_msg', 'send_private_msg', 'send_group_forward_msg', 'send_private_forward_msg', 'send_msg', 'upload_group_file', 'upload_private_file']);
const FATAL_RECOVERY_REASON_RE = /登录态已失效|当前登录已失效|登录已失效|凭证失效|凭据已失效|验证码|滑块|新设备|冻结|安全验证|禁止登录|账号异常|w21/i;
const qqAccountId = value => /^\d{5,20}$/.test(String(value ?? '')) ? String(value) : '';

export class Napcat {
  constructor(store, bot, { dataDir = process.env.DATA_DIR || 'data', onebotWs = null, now = Date.now, recoveryWaitMs = 90000, recoveryPollMs = 2500, initializingStallMs = 45000, restartReadyWaitMs = 15000, autoRecoveryWaitMs = 30000, autoRecoveryPollMs = 2000 } = {}) {
    Object.assign(this, { store, bot, onebotWs, now, recoveryWaitMs, recoveryPollMs, initializingStallMs, restartReadyWaitMs, autoRecoveryWaitMs, autoRecoveryPollMs });
    this.qqDataDir = join(resolve(dataDir), 'napcat', 'qq');
    if (this.bot && typeof this.bot === 'object') {
      const prevErr = typeof this.bot.onOnebotResponseError === 'function' ? this.bot.onOnebotResponseError.bind(this.bot) : null;
      const prevOk = typeof this.bot.onOnebotSuccess === 'function' ? this.bot.onOnebotSuccess.bind(this.bot) : null;
      this.bot.onOnebotResponseError = (action, error, config) => { prevErr?.(action, error, config); this.noteOnebotResponseError(action, error, config); };
      this.bot.onOnebotSuccess = (action, data, config) => { prevOk?.(action, data, config); this.noteOnebotSuccess(action, data, config); };
    }
  }
  context() {
    const config = { ...this.store.config }, key = identity(config);
    if (this.current?.key !== key) this.current = { key, config, credential: '', expiresAt: 0, retryAfter: 0, cache: null, pending: null, sessionAuthInvalid: null, initializingSince: 0, lastOfflineEvent: null, lastLoginError: '' };
    return this.current;
  }
  noteKickedOffLine(detail = {}) {
    const context = this.context();
    context.lastOfflineEvent = {
      at: this.now(),
      kind: String(detail?.kind || 'kicked'),
      tag: String(detail?.tag || '').slice(0, 120),
      reason: String(detail?.reason || 'QQ 账号被服务端踢下线').slice(0, 300)
    };
    context.cache = null;
  }
  noteTransportDisconnected(detail = {}) {
    const context = this.context();
    context.lastOfflineEvent = {
      at: this.now(),
      kind: 'transport_disconnect',
      tag: 'OneBot 反向 WS 断开',
      reason: String(detail?.reason || 'OneBot 反向 WebSocket 连接已断开').slice(0, 300)
    };
    context.cache = null;
  }
  noteOnebotResponseError(action, error, config = this.store.config) {
    if (!SESSION_VERIFY_ACTIONS.has(action)) return;
    if (!error?.qqSessionInvalid && !error?.qqAuthInvalid) return;
    const context = this.context();
    if (config && identity(config) !== context.key) return;
    const reason = error.qqSessionReason || 'auth';
    const previousFault = context.sessionAuthInvalid;
    const first = !previousFault || previousFault.reason !== reason || context.sendConfirmedFor?.fault === previousFault;
    const accountId = previousFault?.accountId || qqAccountId(this.bot?.selfId) || context.verifiedAccountId || '';
    context.sessionAuthInvalid = { reason, accountId };
    context.sendConfirmedFor = null;
    context.cache = null;
    if (first) {
      this.bot?.log?.('warn', reason === 'network'
        ? `检测到 QQ 发送连接异常（${action}，1006514），等待发送成功以确认恢复`
        : `检测到 QQ 登录凭据失效（${action}），请前往「QQ 连接」检查登录状态`);
      this.onSessionInvalid?.({ kind: reason === 'network' ? 'send_link' : 'session_invalid', reason: reason === 'network' ? 'QQ 发送连接异常' : 'QQ 登录凭据失效', accountId, at: this.now() });
    }
  }
  noteOnebotSuccess(action, _data, config = this.store.config) {
    if (!SESSION_VERIFY_ACTIONS.has(action)) return;
    const context = this.context();
    if (config && identity(config) !== context.key) return;
    const accountId = qqAccountId(this.bot?.selfId);
    const detail = { kind: 'send_success', accountId, at: this.now() };
    if (!context.sessionAuthInvalid) { this.onSessionVerified?.(detail); return; }
    if (context.sessionAuthInvalid.accountId && accountId && accountId !== context.sessionAuthInvalid.accountId) {
      context.sessionAuthInvalid = null;
      context.sendConfirmedFor = null;
      context.cache = null;
    } else {
      context.sendConfirmedFor = { fault: context.sessionAuthInvalid, accountId };
      context.cache = null;
    }
    // A probe started before this send cannot verify recovery. Wait for it before requesting a fresh one.
    if (context.pending) {
      const notify = () => this.onSessionVerified?.(detail);
      void context.pending.then(notify, notify);
    } else this.onSessionVerified?.(detail);
  }
  async raw(context, route, params = {}, credential = '', timeout = 5) {
    let result;
    try { result = await this.bot.request(`${context.config.napcatUrl}/api/${route}`, params, credential, timeout); }
    catch (error) {
      const message = String(error?.message || '');
      if (['TimeoutError', 'AbortError'].includes(error?.name) || /请求超时/.test(message)) throw new NapcatError('NapCat 响应超时，请稍后重试；二维码刷新可能需要等待登录服务恢复', 'timeout');
      const httpStatus = /^上游 HTTP (\d{3})$/.exec(message)?.[1];
      if (httpStatus) {
        const error = new NapcatError(`NapCat 管理接口返回异常状态（HTTP ${httpStatus}），请检查 NapCat 服务是否正常运行`, 'connection');
        error.httpStatus = Number(httpStatus);
        throw error;
      }
      if (/有效 JSON|响应过大/.test(message)) throw new NapcatError('NapCat 管理接口返回了无法识别的数据，请检查管理地址是否指向 NapCat WebUI', 'response');
      throw new NapcatError('无法连接 NapCat 管理接口，请检查地址及服务是否启动', 'connection');
    }
    if (Number(result.code) !== 0 || result.code == null) {
      const message = String(result.message || '');
      if (/unauthorized|authorization failed/i.test(message)) throw new NapcatError('NapCat 管理会话已失效', 'auth');
      if (/token is invalid/i.test(message)) throw new NapcatError('NapCat WebUI Token 不正确', 'auth');
      if (/login rate/i.test(message)) throw new NapcatError('NapCat 登录过于频繁，请一分钟后重试', 'auth');
      if (/is logined/i.test(message)) throw new NapcatError('QQ 已登录，无需再次获取二维码');
      if (/qrcode (?:refresh|get) error/i.test(message)) {
        const error = new NapcatError('QQ 登录服务暂未生成二维码，请稍后重试；若持续失败，请重启 NapCat 登录服务', 'qrcode');
        // NapCat 的二维码接口超时不能证明 QQ 会话已失效。
        error.timeout = /超时|timeout/i.test(message);
        throw error;
      }
      if (/invalid or expired code/i.test(message)) throw new NapcatError('二次验证代码错误或已过期', 'twoFactor');
      const error = new NapcatError('NapCat 接口暂不可用，请检查 NapCat 版本及管理配置');
      if (/not found/i.test(message)) error.notFound = true;
      throw error;
    }
    return result.data;
  }
  async authenticate(context, totpCode) {
    if (context.credential && Date.now() < context.expiresAt) return context.credential;
    if (!context.config.napcatToken) throw new NapcatError('请先保存 NapCat WebUI Token', 'unconfigured');
    if (!totpCode && context.authError?.kind === 'twoFactor') throw context.authError;
    if (Date.now() < context.retryAfter) throw context.authError || new NapcatError('NapCat 连接暂不可用，请稍后重试');
    if (context.authPending) return context.authPending;
    context.authPending = (async () => {
      try {
        const hash = createHash('sha256').update(context.config.napcatToken + '.napcat').digest('hex');
        const data = await this.raw(context, 'auth/login', { hash, ...(totpCode ? { totpCode } : {}) });
        if (data?.require2FA) throw new NapcatError('NapCat 已启用二次验证，请输入动态验证码连接', 'twoFactor');
        if (typeof data?.Credential !== 'string' || !data.Credential || /[\r\n]/.test(data.Credential)) throw new NapcatError('NapCat 返回的管理凭据无效', 'response');
        context.credential = data.Credential; context.expiresAt = Date.now() + 50 * 60000;
        context.authError = null; context.retryAfter = 0;
        return context.credential;
      } catch (error) {
        context.authError = error;
        // 仅鉴权拒绝或异常响应退避 60 秒以防触发 NapCat 登录频率限制；连接失败或超时允许后续重试。
        context.retryAfter = ['twoFactor', 'connection', 'timeout'].includes(error.kind) ? 0 : Date.now() + 60000;
        throw error;
      }
    })();
    try { return await context.authPending; } finally { context.authPending = null; }
  }
  async webui(context, route, params = {}, timeout = 5) {
    const credential = await this.authenticate(context);
    try { return await this.raw(context, route, params, credential, timeout); }
    catch (error) {
      if (error.kind !== 'auth') throw error;
      context.credential = ''; context.expiresAt = 0;
      return this.raw(context, route, params, await this.authenticate(context), timeout);
    }
  }
  async connect(totpCode) {
    const context = this.context();
    await this.authenticate(context, totpCode);
    return this.status(true);
  }
  async status(force = false) {
    const context = this.context();
    if (context.pending) return context.pending;
    if (!force && context.cache && !context.cache.webui?.recovering && Date.now() - context.cache.checkedAt < 5000) return context.cache;
    context.pending = this.probe(context);
    try { context.cache = await context.pending; return context.cache; }
    finally { context.pending = null; }
  }
  async probe(context) {
    const config = context.config;
    const sentForFault = context.sendConfirmedFor;
    const [web, obStatus, obInfo] = await Promise.allSettled([
      config.napcatToken ? this.webui(context, 'QQLogin/CheckLoginStatus') : Promise.reject(new NapcatError('请配置 NapCat 管理连接', 'unconfigured')),
      this.bot.onebot('get_status', {}, config), this.bot.onebot('get_login_info', {}, config)
    ]);
    const webui = { configured: Boolean(config.napcatToken), reachable: web.status === 'fulfilled', authenticated: web.status === 'fulfilled', error: '', errorKind: '', requires2FA: false };
    if (web.status === 'rejected') {
      webui.errorKind = webuiErrorKind(web.reason);
      webui.error = web.reason instanceof NapcatError ? web.reason.message : 'NapCat 管理接口暂不可用，请稍后重试';
      webui.requires2FA = webui.errorKind === 'twoFactor';
      webui.reachable = !['connection', 'unconfigured'].includes(webui.errorKind);
    }
    const lifecycleAction = context.loggingOut ? 'logout' : context.restarting ? 'restart' : '';
    const restarting = Boolean(lifecycleAction && web.status === 'rejected' && ['connection', 'timeout'].includes(web.reason?.kind));
    if (restarting) {
      webui.recovering = true;
      webui.error = lifecycleAction === 'logout' ? '正在退出 QQ 登录并重启 NapCat，请稍候…' : '正在重启 NapCat 登录服务，请稍候…';
    }
    const wsStatus = this.onebotWs?.status?.() || null;
    const wsConnected = Boolean(this.onebotWs?.isConnected?.());
    const wsEverConnected = Boolean(wsStatus?.everConnected);
    const onebotFailure = obStatus.status === 'rejected' ? this.onebotError(obStatus.reason) : { error: '', errorKind: '' };
    const onebot = {
      reachable: obStatus.status === 'fulfilled',
      online: obStatus.status === 'fulfilled' && typeof obStatus.value?.online === 'boolean' ? obStatus.value.online : null,
      transport: wsConnected ? 'ws' : 'http',
      wsConnected,
      ...(wsEverConnected ? { wsEverConnected: true } : {}),
      ...onebotFailure
    };
    const webhookFailureAt = this.bot?.lastWebhookAuthFailureAt || 0;
    const webhook = {
      unhealthy: Boolean(webhookFailureAt && Date.now() - webhookFailureAt < 300000),
      lastEventAt: this.bot?.lastEventAt || null,
      lastMessageAt: this.bot?.lastMessageAt || null
    };
    const login = web.status === 'fulfilled' && web.value && typeof web.value === 'object' ? web.value : {};
    if (web.status === 'fulfilled') {
      context.lastLoginError = typeof login.loginError === 'string' ? login.loginError.slice(0, 300) : '';
    }
    const fromOnebot = obInfo.status === 'fulfilled' && Boolean(qqAccountId(obInfo.value?.user_id ?? obInfo.value?.uin));
    let info = fromOnebot ? obInfo.value : null;
    if (!info && web.status === 'fulfilled' && login.isLogin) {
      try { info = await this.webui(context, 'QQLogin/GetQQLoginInfo'); } catch { /* Account status can remain available without profile details. */ }
    }
    const account = { userId: qqAccountId(info?.user_id ?? info?.uin), nickname: String(info?.nickname ?? info?.nick ?? '').slice(0, 100), fromOnebot };
    const claimOnline = onebot.online === true && account.fromOnebot && Boolean(account.userId);
    const confirmedOffline = Boolean(!restarting && onebot.online === false && webui.authenticated && login.coreReady !== false &&
      (login.isOffline === true || ['offline', 'qrcode', 'qrcode_ready', 'waiting_qrcode', 'generating_qrcode', 'qrcode_scanned'].includes(login.loginPhase)));
    if (claimOnline && context.sessionAuthInvalid) {
      const switchedAccount = Boolean(context.sessionAuthInvalid.accountId && context.sessionAuthInvalid.accountId !== account.userId);
      const verifiedSame = Boolean(sentForFault && sentForFault.fault === context.sessionAuthInvalid
        && (!sentForFault.fault.accountId || sentForFault.fault.accountId === account.userId)
        && (!sentForFault.accountId || sentForFault.accountId === account.userId));
      if (switchedAccount || verifiedSame) {
        context.sessionAuthInvalid = null;
        context.sendConfirmedFor = null;
      }
    }
    if (claimOnline && !context.sessionAuthInvalid) {
      context.verifiedAccountId = account.userId;
      if (this.bot && typeof this.bot === 'object') this.bot.selfId = account.userId;
    }
    const requiresManualRecovery = Boolean(webui.authenticated && context.lastLoginError && FATAL_RECOVERY_REASON_RE.test(context.lastLoginError));
    const sessionExpired = Boolean(!restarting && context.sessionAuthInvalid && (claimOnline || onebot.reachable || webui.authenticated));
    const sessionReason = sessionExpired ? (context.sessionAuthInvalid?.reason || 'auth') : '';
    let state = 'unknown', label = '状态未知', detail = webui.error || onebot.error, stalled = false;
    if (restarting) {
      context.initializingSince = 0;
      state = 'reconnecting';
      label = lifecycleAction === 'logout' ? '正在退出 QQ 登录' : '正在重启 NapCat';
      detail = lifecycleAction === 'logout'
        ? '正在清理 QQ 登录会话并重启 NapCat 登录服务（通常需要 10–30 秒），请勿重复操作'
        : '正在重启 NapCat 登录服务并保留当前会话缓存（通常需要 10–30 秒），请勿重复操作';
    }
    else if (sessionExpired) {
      context.initializingSince = 0;
      state = 'offline';
      label = sessionReason === 'network' ? 'QQ 发送故障待验证' : 'QQ 登录凭据已失效';
      detail = sessionReason === 'network'
        ? 'QQ 发送返回网络连接异常（1006514），等待同一账号成功发送以确认恢复'
        : confirmedOffline ? 'QQ 登录凭据已失效（w21），请在此获取二维码重新扫码'
          : 'QQ 登录凭据已失效（w21）。可先检查状态，若仍无法发送且无法获取二维码，再手动退出并扫码';
    }
    else if (claimOnline) {
      context.initializingSince = 0;
      context.lastOfflineEvent = null;
      state = 'online';
      label = 'QQ 在线';
      detail = wsConnected && !webui.authenticated ? 'QQ 已通过反向 WebSocket 在线连接（远程 NapCat 模式）' : 'QQ 已登录，账号在线';
    }
    else if (wsEverConnected && !wsConnected && !webui.configured) {
      context.initializingSince = 0;
      state = 'offline';
      label = '远程 NapCat 已断开';
      detail = '远程 NapCat 反向 WebSocket 连接已断开，请检查家宽设备网络或 NapCat 运行状态';
    }
    else if (login.isOffline === true || (onebot.online === false && (web.status === 'rejected' || login.isLogin === true || ['online', 'ready'].includes(login.loginPhase)))) {
      context.initializingSince = 0; state = 'offline'; label = 'QQ 登录已失效'; detail = 'QQ 登录会话已失效或账号已离线，请获取新二维码并重新扫码登录；若二维码无法生成，请重启 NapCat 登录服务';
    }
    else if (web.status === 'fulfilled') {
      const qrPresent = typeof login.qrcodeurl === 'string' && Boolean(login.qrcodeurl.trim());
      const uninitialized = login.isOffline !== true && login.isLogin !== true && login.coreReady === false
        && (login.loginPhase === 'offline' || (!qrPresent && ['waiting_qrcode', 'generating_qrcode', 'qrcode', 'qrcode_ready'].includes(login.loginPhase)));
      if (uninitialized) {
        if (!context.initializingSince) context.initializingSince = Date.now();
        stalled = Date.now() - context.initializingSince >= this.initializingStallMs;
        state = 'initializing';
        label = stalled ? '登录服务未就绪（已超时）' : '登录服务尚未就绪';
        detail = stalled
          ? 'NapCat 登录核心长时间未就绪（常见于进程卡死或本地 QQ 会话缓存异常），请先点击「重启 NapCat 服务」；若仍卡住，请点击「退出 QQ 登录」清理旧缓存后再扫码'
          : 'NapCat 登录服务正在初始化，请稍后检查状态并重试获取二维码';
      } else {
        context.initializingSince = 0;
        [state, label] = Object.hasOwn(phases, login.loginPhase) ? phases[login.loginPhase] : ['unknown', '状态未知'];
        detail = state === 'unknown' ? 'NapCat 返回了未知登录状态，请稍后检查状态或查看 NapCat 日志' : login.loginPhase === 'offline' ? 'QQ 登录会话已失效或登录服务未就绪，请获取新二维码并重新扫码登录；若二维码无法生成，请重启 NapCat 登录服务' : login.loginError ? 'NapCat 报告登录异常，请刷新二维码或在 NapCat 中检查登录状态' : '使用手机 QQ 扫码，并在手机上确认登录';
      }
    }
    else context.initializingSince = 0;
    if (context === this.context()) {
      if (confirmedOffline || onebot.online === false) this.onLoginRequired?.();
      else if (claimOnline && state === 'online' && !webhook.unhealthy) this.onLoginVerified?.();
    }
    if (webhook.unhealthy) detail += '；OneBot 上报鉴权失败，请检查 Webhook Token';
    return { checkedAt: Date.now(), webui, onebot, webhook, account, qq: { state, label, detail, confirmedOffline, requiresManualRecovery, ...(stalled ? { stalled: true } : {}), ...(sessionExpired ? { sessionExpired: true, sessionReason } : {}) }, phase: sessionExpired ? 'offline' : Object.hasOwn(phases, login.loginPhase) ? login.loginPhase : 'unknown' };
  }
  onebotError(error) {
    if (error?.qqSessionInvalid) {
      return {
        errorKind: error.qqSessionReason === 'network' ? 'network' : 'auth',
        error: error.qqSessionReason === 'network' ? 'QQ 网络连接异常（1006514），等待发送链路复核' : 'QQ 登录凭据已失效（w21），请检查登录状态并按需扫码',
        sessionInvalid: true
      };
    }
    const message = String(error?.message || '');
    if (error?.code === 'ONEBOT_FAILURE') {
      const { kind } = onebotFailureInfo(error);
      if (kind === 'auth') return { errorKind: 'auth', error: 'OneBot 接口鉴权失败，请检查 Access Token' };
      if (kind === 'unreachable') return { errorKind: 'unreachable', error: '无法建立 OneBot 连接，请检查 NapCat 与网络' };
      if (kind === 'timeout') return { errorKind: 'timeout', error: 'OneBot 接口响应超时，请稍后重试' };
      if (kind === 'unknown_result') return { errorKind: 'connection', error: 'OneBot 接口未连接，请检查 NapCat 是否已启动及接口配置' };
      return { errorKind: 'upstream', error: 'OneBot 接口调用失败，请检查 NapCat 运行状态' };
    }
    if (/^上游 HTTP (401|403)$/.test(message)) return { errorKind: 'auth', error: 'OneBot 接口鉴权失败，请检查 Access Token' };
    if (/请求超时|TimeoutError|AbortError/.test(message)) return { errorKind: 'timeout', error: 'OneBot 接口响应超时，请稍后重试' };
    if (/^OneBot 调用失败/.test(message)) return { errorKind: 'upstream', error: 'OneBot 接口调用失败，请检查 NapCat 运行状态' };
    if (/有效 JSON|响应过大/.test(message)) return { errorKind: 'response', error: 'OneBot 接口返回了无法识别的数据，请检查接口地址' };
    return { errorKind: 'connection', error: 'OneBot 接口未连接，请检查 NapCat 是否已启动及接口配置' };
  }
  async qrcode(refresh = false) {
    const context = this.context();
    for (const inflight of [context.loggingOut, context.restarting]) {
      if (!inflight) continue;
      try { await inflight; } catch { /* Previous lifecycle operation finished; continue fetching QR code. */ }
    }
    return this.fetchQrcode(refresh);
  }
  resetSessionContext(context, { clearQr = true } = {}) {
    context.credential = ''; context.expiresAt = 0; context.authError = null; context.retryAfter = 0; context.cache = null; context.initializingSince = 0;
    if (clearQr) context.qr = null;
  }
  verifyWebuiStatus(status) {
    if (status.webui.requires2FA) throw new NapcatError('NapCat 已启用二次验证，请输入动态验证码连接', 'twoFactor');
    if (status.webui.error && /Token 不正确/.test(status.webui.error)) throw new NapcatError('NapCat WebUI Token 不正确', 'auth');
    return status.webui.authenticated;
  }
  async runLifecycleAction(context, field, task) {
    context[field] = task();
    try { return await context[field]; } finally { context[field] = null; context.cache = null; }
  }
  // 备份并清空 QQ 登录缓存。仅由明确的退出登录操作调用。
  // 用同目录改名而非复制，几百 MB 的缓存也能瞬间让位；只保留最近两份备份。
  resetLoginCache() {
    const dir = this.qqDataDir;
    if (!existsSync(dir)) throw new NapcatError('找不到 NapCat 登录数据目录，请确认 data/napcat/qq 已挂载', 'unconfigured');
    const entries = readdirSync(dir);
    if (!entries.length) return '';
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    let backup = `${dir}.auto-${stamp}`;
    if (existsSync(backup)) backup = `${backup}-${Date.now().toString(36)}`;
    mkdirSync(backup, { recursive: true });
    for (const entry of entries) renameSync(join(dir, entry), join(backup, entry));
    const parent = dirname(dir);
    const older = readdirSync(parent).filter(name => /^qq\.auto-/.test(name)).sort()
      .slice(0, -2);
    for (const name of older) rmSync(join(parent, name), { recursive: true, force: true });
    return backup;
  }
  async restartAndPoll(context, { checkReady, onTimeout }) {
    try { await this.webui(context, 'QQLogin/RestartNapCat', {}, 10); }
    // 重启会先断开容器内的 QQ 进程（容器随后按策略重建），管理接口短暂不可用属于预期。
    catch { /* 等待重启完成后重新鉴权即可。 */ }
    this.resetSessionContext(context, { clearQr: true });
    const deadline = Date.now() + this.recoveryWaitMs;
    while (Date.now() < deadline) {
      await sleep(this.recoveryPollMs);
      this.resetSessionContext(context, { clearQr: false });
      try {
        const result = await checkReady();
        if (result) return result;
      } catch (error) {
        // 若管理鉴权无效、需要二次验证或重启后登录核心仍确认卡死，则立即停止轮询。
        if (error.fatal || error.kind === 'twoFactor' || (error.kind === 'auth' && /Token 不正确/.test(error.message))) throw error;
        /* 容器重启期间接口不可达或登录服务尚未就绪，继续轮询。 */
      }
    }
    throw onTimeout();
  }
  /** 重启 NapCat 登录服务，保留现有本地 QQ 会话缓存，用于登录服务卡住或二维码异常时无损恢复。 */
  async restart() {
    const context = this.context();
    if (context.loggingOut) return context.loggingOut;
    if (context.restarting) return context.restarting;
    if (!context.config.napcatToken) throw new NapcatError('请先保存 NapCat WebUI Token', 'unconfigured');
    return this.runLifecycleAction(context, 'restarting', async () => {
      this.bot?.log?.('info', '正在重启 NapCat 登录服务（保留现有会话缓存）');
      let lastStatus = null, authenticatedAt = 0;
      return this.restartAndPoll(context, {
        checkReady: async () => {
          const status = await this.probe(context);
          lastStatus = status;
          if (!this.verifyWebuiStatus(status)) return null;
          if (status.qq.state !== 'initializing') return status;
          if (!authenticatedAt) authenticatedAt = Date.now();
          if (Date.now() - authenticatedAt >= this.restartReadyWaitMs) {
            context.initializingSince = Date.now() - this.initializingStallMs;
            throw Object.assign(new NapcatError('已重启 NapCat 服务，但登录服务仍未就绪（本地 QQ 会话缓存可能已卡死）；请点击「退出 QQ 登录」备份并清理缓存后再重新扫码', 'qrcode'), { fatal: true });
          }
          return null;
        },
        onTimeout: () => {
          if (lastStatus?.webui?.authenticated && lastStatus?.qq?.state === 'initializing') {
            context.initializingSince = Date.now() - this.initializingStallMs;
            return new NapcatError('已重启 NapCat 服务，但登录服务仍未就绪（本地 QQ 会话缓存可能已卡死）；请点击「退出 QQ 登录」备份并清理缓存后再重新扫码', 'qrcode');
          }
          return new NapcatError(`已请求重启 NapCat，但 ${Math.round(this.recoveryWaitMs / 1000)} 秒内登录服务仍未恢复，请稍后点击“检查状态”`, 'qrcode');
        }
      });
    });
  }
  /** 调用 NapCat 快速登录接口：优先使用新版 SetQuickLogin，404/未定义时回退旧版 QuickLogin。 */
  async invokeQuickLogin(context, uin) {
    try {
      return await this.webui(context, 'QQLogin/SetQuickLogin', { uin }, 12);
    } catch (error) {
      if (error?.httpStatus === 404 || error?.notFound) {
        return await this.webui(context, 'QQLogin/QuickLogin', { uin }, 12);
      }
      throw error;
    }
  }
  /** 获取容器或宿主机缓存目录中已授信且可用于快速登录的 QQ 账号列表。 */
  async quickLoginList() {
    const context = this.context();
    if (!context.config.napcatToken) return { accounts: [] };
    let listRes;
    try {
      listRes = await this.webui(context, 'QQLogin/GetQuickLoginListNew', {}, 6);
    } catch (error) {
      if (!(error?.httpStatus === 404 || error?.notFound)) throw error;
      listRes = null;
    }
    let rawList = Array.isArray(listRes) ? listRes : Array.isArray(listRes?.list) ? listRes.list : [];
    if (!rawList.length) {
      const legacyRes = await this.webui(context, 'QQLogin/GetQuickLoginList', {}, 6);
      rawList = Array.isArray(legacyRes) ? legacyRes : Array.isArray(legacyRes?.list) ? legacyRes.list : [];
    }
    const seen = new Set();
    const accounts = [];
    for (const item of rawList) {
      const uin = qqAccountId(typeof item === 'object' && item ? item.uin ?? item.user_id : item);
      if (!uin || seen.has(uin)) continue;
      seen.add(uin);
      const rawNick = typeof item === 'object' && item ? item.nickName ?? item.nickname ?? item.nick ?? '' : '';
      accounts.push({ uin, nickname: String(rawNick).slice(0, 100) });
      if (accounts.length >= 20) break;
    }
    return { accounts };
  }
  /** 触发指定已授信 QQ 号的快速登录，并在 autoRecoveryWaitMs 内复核 OneBot 真实在线状态。 */
  async quickLogin(uin) {
    const targetUin = qqAccountId(uin);
    if (!targetUin) throw new NapcatError('QQ 号格式不正确', 'response');
    const context = this.context();
    for (const inflight of [context.loggingOut, context.restarting]) {
      if (!inflight) continue;
      try { await inflight; } catch { /* 之前的生命周期操作已结束，继续检查状态。 */ }
    }
    if (!context.config.napcatToken) throw new NapcatError('请先保存 NapCat WebUI Token', 'unconfigured');
    const current = await this.status(true);
    if (current.qq?.state === 'online' && current.account?.userId === targetUin) return current;
    if (current.qq?.state === 'online') throw new NapcatError(`当前已有 QQ（${current.account?.userId || '未知'}）在线，请先退出登录再切换账号`);
    try {
      await this.invokeQuickLogin(context, targetUin);
      this.onLoginRequired?.();
    } catch (error) {
      if (error instanceof NapcatError && ['unconfigured', 'auth', 'twoFactor', 'timeout'].includes(error.kind)) throw error;
      throw new NapcatError('NapCat 拒绝或无法启动快速登录，可先在服务器运行官方图形授信（ubuntu.sh qq-gui-auth）或重新扫码');
    }
    context.lastLoginError = '';
    const started = Date.now();
    let lastProbe = null;
    while (true) {
      lastProbe = await this.probe(context);
      const verifiedOnline = Boolean(
        lastProbe.onebot?.reachable === true
        && lastProbe.onebot?.online === true
        && lastProbe.account?.fromOnebot === true
        && lastProbe.account?.userId === targetUin
        && !lastProbe.qq?.sessionExpired
      );
      if (verifiedOnline) {
        context.sessionAuthInvalid = null;
        context.sendConfirmedFor = null;
        context.verifiedAccountId = targetUin;
        context.cache = lastProbe;
        if (this.bot && typeof this.bot === 'object') this.bot.selfId = targetUin;
        this.bot?.log?.('success', `QQ 快速登录成功并已验证 OneBot 在线（账号 ${targetUin}）`);
        return lastProbe;
      }
      if (context.lastLoginError && FATAL_RECOVERY_REASON_RE.test(context.lastLoginError)) {
        throw new NapcatError('快速登录提示登录凭据失效或需要安全验证，请在服务器执行方案 A 图形授信或改用扫码登录');
      }
      if (Date.now() - started >= this.autoRecoveryWaitMs) break;
      await sleep(Math.min(this.autoRecoveryPollMs, Math.max(10, this.autoRecoveryWaitMs - (Date.now() - started))));
    }
    const fakeSuccess = Boolean(lastProbe?.webui?.authenticated === true && lastProbe?.onebot?.online !== true);
    throw new NapcatError(
      fakeSuccess
        ? '快速登录后 WebUI 似已连接，但 OneBot 接口尚未确认上线，请稍后点击「检查状态」；如缓存已过期请重新授信或扫码'
        : '快速登录超时且尚未确认 OneBot 在线，请检查服务器日志或重新执行图形授信/扫码登录'
    );
  }
  /** 退出当前 QQ 登录：清除自动登录标记、备份清理会话缓存并重启 NapCat 登录服务。 */
  async logout() {
    const context = this.context();
    if (context.loggingOut) return context.loggingOut;
    if (!context.config.napcatToken) throw new NapcatError('请先保存 NapCat WebUI Token', 'unconfigured');
    if (!existsSync(this.qqDataDir)) throw new NapcatError('找不到 NapCat 登录数据目录，请确认 data/napcat/qq 已挂载', 'unconfigured');
    return this.runLifecycleAction(context, 'loggingOut', async () => {
      if (context.restarting) {
        try { await context.restarting; } catch { /* Proceed with explicit cache reset if a non-destructive restart failed. */ }
      }
      try { await this.webui(context, 'QQLogin/SetQuickLoginQQ', { uin: '' }, 5); }
      catch (error) {
        if (error.kind === 'twoFactor' || (error.kind === 'auth' && /Token 不正确/.test(error.message))) throw error;
      }
      const backup = this.resetLoginCache();
      this.onLoginRequired?.();
      context.sessionAuthInvalid = null;
      context.sendConfirmedFor = null;
      context.verifiedAccountId = '';
      this.bot.log?.('info', backup ? `正在退出 QQ 登录并清理会话缓存（${backup}）` : '正在退出 QQ 登录并重启 NapCat 登录服务');
      if (this.bot && 'selfId' in this.bot) this.bot.selfId = '';
      let lastStatus = null;
      return this.restartAndPoll(context, {
        checkReady: async () => {
          const status = await this.probe(context);
          lastStatus = status;
          if (this.verifyWebuiStatus(status) && status.qq.state !== 'online') return status;
          return null;
        },
        onTimeout: () => lastStatus?.qq?.state === 'online'
          ? new NapcatError('已清理缓存并重启 NapCat，但 QQ 仍处于在线状态，请检查是否配置了自动登录环境变量', 'upstream')
          : new NapcatError(`已退出 QQ 登录并重启 NapCat，但 ${Math.round(this.recoveryWaitMs / 1000)} 秒内登录服务仍未就绪，请稍后点击“检查状态”`, 'qrcode')
      });
    });
  }
  async tryQrEndpoint(context, route, timeout, remember) {
    try { return await this.webui(context, route, {}, timeout); }
    catch (error) {
      if (error.kind === 'timeout') {
        const timeoutError = new NapcatError('NapCat 等待二维码生成超时，请检查当前登录状态后重试', 'qrcode');
        timeoutError.timeout = true;
        remember(timeoutError);
        return undefined;
      }
      if (error.kind !== 'qrcode') throw error;
      remember(error);
      return undefined;
    }
  }
  async fetchQrcode(refresh = false) {
    const context = this.context();
    if (context.qrPending) return context.qrPending;
    if (!refresh && context.qr && Date.now() - context.qr.generatedAt < 3000) return context.qr;
    context.qrPending = (async () => {
      let status = await this.status(true);
      if (status.qq.state === 'online') throw new NapcatError('QQ 已登录，无需再次获取二维码');
      if (status.qq.sessionExpired && !status.qq.confirmedOffline) throw new NapcatError(status.qq.sessionReason === 'network'
        ? 'QQ 网络连接异常（1006514），请先检查连接状态并等待实际发送验证'
        : 'QQ 登录凭据已失效（w21）。若仍无法发送，可先点击「退出 QQ 登录」再获取二维码');
      const readQr = data => [data?.qrcode, data?.qrcodeurl].find(value => typeof value === 'string' && value.trim())?.trim() || '';
      let data, failure = null;
      // 保留超时原因，之后重新探测登录状态，避免把在线会话当成二维码失败。
      const remember = error => { if (!failure || (error.timeout && !failure.timeout)) failure = error; };
      if (!refresh) data = await this.tryQrEndpoint(context, 'QQLogin/GetQQLoginQrcode', 10, remember);
      let value = readQr(data);
      if (!value && data?.restarting) throw new NapcatError('NapCat 正在重连，请稍后再获取二维码');
      // 获取二维码为空或报错时自动触发一次 RefreshQRcode；刷新二维码时直接请求 RefreshQRcode（预留 13 秒等待登录服务）。
      if (!value) {
        data = await this.tryQrEndpoint(context, 'QQLogin/RefreshQRcode', 13, remember);
        value = readQr(data);
      }
      if (!value && data?.restarting) throw new NapcatError('NapCat 正在重连，请稍后再获取二维码');
      // 刷新后回读一次，避免把仍然可用的旧二维码误判为失败。
      if (!value) value = readQr(await this.tryQrEndpoint(context, 'QQLogin/GetQQLoginQrcode', 5, remember));
      if (failure?.timeout) {
        const current = await this.status(true);
        if (current.qq.state === 'online') throw new NapcatError('QQ 已登录，无需再次获取二维码');
        status = current;
      }
      if (!value) {
        const error = new NapcatError(qrFailure(status, failure), 'qrcode');
        error.timeout = Boolean(failure?.timeout);
        throw error;
      }
      let url;
      try { url = new URL(value); } catch { throw new NapcatError('NapCat 尚未准备好登录二维码，请稍后重试'); }
      if (!['https:', 'http:'].includes(url.protocol) || url.href.length > 8192 || url.username || url.password) throw new NapcatError('NapCat 返回的二维码格式不支持');
      this.onLoginRequired?.();
      context.qr = { url: url.href, generatedAt: Date.now() }; context.cache = null;
      return context.qr;
    })();
    try { return await context.qrPending; } finally { context.qrPending = null; }
  }
  /**
   * 受控熔断式掉线自动恢复：
   * - 滑动窗口（默认 6 小时）最多自动尝试 2 次，状态由调用方持久化到 operations.json；
   * - 等待发送链路复核期间跳过快速登录，明确吊销或安全验证则熔断；
   * - 仅调用 QuickLogin 后在 verifyWaitMs 内同时校验 OneBot reachable + online === true + userId，
   *   识别“WebUI 声称在线但 OneBot 假死”的假成功并立即熔断。
   */
  async attemptAutoRecovery({
    maxAttempts = 2,
    windowMs = 6 * 3600000,
    verifyWaitMs = this.autoRecoveryWaitMs,
    verifyPollMs = this.autoRecoveryPollMs,
    state = null,
    saveState = null,
    reason = ''
  } = {}) {
    const context = this.context();
    const now = this.now();
    const recovery = state && typeof state === 'object'
      ? state
      : (context.recoveryState ||= { attempts: [], circuitOpen: false, lastReason: '', lastAttemptAt: null });
    recovery.attempts = (Array.isArray(recovery.attempts) ? recovery.attempts : [])
      .filter(ts => Number.isFinite(ts) && now - ts >= 0 && now - ts < windowMs);
    if (recovery.circuitOpen && !['manual', 'budget'].includes(recovery.circuitKind)) recovery.circuitKind = 'manual';
    if (recovery.circuitOpen && recovery.circuitKind === 'budget' && recovery.attempts.length < maxAttempts) {
      recovery.circuitOpen = false; recovery.circuitKind = null; saveState?.();
    }
    if (recovery.circuitOpen) return { attempted: false, recovered: false, circuitOpen: true, circuitKind: recovery.circuitKind, skipped: true,
      reason: recovery.lastReason || '自动恢复已熔断', attemptsInWindow: recovery.attempts.length };
    const openCircuit = (why, extra = {}, circuitKind = 'manual') => {
      recovery.circuitOpen = true;
      recovery.circuitKind = circuitKind;
      recovery.lastReason = why;
      saveState?.();
      return { attempted: false, recovered: false, circuitOpen: true, circuitKind, reason: why, attemptsInWindow: recovery.attempts.length, ...extra };
    };
    if (context.loggingOut || context.restarting) {
      return { attempted: false, recovered: false, circuitOpen: Boolean(recovery.circuitOpen), skipped: true, reason: 'NapCat 正在执行重启或退出操作', attemptsInWindow: recovery.attempts.length };
    }
    if (!context.config.napcatToken) {
      return { attempted: false, recovered: false, circuitOpen: false, skipped: true, reason: '未配置 NapCat 管理接口，跳过自动快速重登', attemptsInWindow: recovery.attempts.length };
    }
    if (context.sessionAuthInvalid?.reason === 'network') {
      return { attempted: false, recovered: false, circuitOpen: false, skipped: true, reason: 'QQ 发送链路待验证，已跳过自动快速登录', attemptsInWindow: recovery.attempts.length };
    }
    if (context.sessionAuthInvalid) {
      return openCircuit('检测到 QQ 登录凭据失效，已熔断自动恢复，请检查登录状态并按需扫码');
    }
    const recentOfflineReason = context.lastOfflineEvent && now - context.lastOfflineEvent.at < 15 * 60000
      ? `${context.lastOfflineEvent.tag} ${context.lastOfflineEvent.reason}`.trim()
      : '';
    const combinedReason = [reason, recentOfflineReason, context.lastLoginError].filter(Boolean).join(' | ');
    if (combinedReason && FATAL_RECOVERY_REASON_RE.test(combinedReason)) {
      this.bot?.log?.('warn', '检测到服务端吊销型下线或风控安全验证，跳过自动重登并触发熔断以保护账号');
      return openCircuit('检测到登录态失效或安全验证要求，已触发熔断以防账号冻结，请人工扫码登录');
    }
    if (recovery.attempts.length >= maxAttempts) {
      const hours = Math.max(1, Math.round(windowMs / 3600000));
      return openCircuit(`近 ${hours} 小时内自动恢复已尝试 ${recovery.attempts.length}/${maxAttempts} 次，已触发熔断停止重试`, {}, 'budget');
    }
    const targetUin = context.verifiedAccountId;
    if (!targetUin) {
      return { attempted: false, recovered: false, circuitOpen: false, skipped: true, reason: '尚未确认当前登录的 QQ 号，已跳过自动快速登录', attemptsInWindow: recovery.attempts.length };
    }
    let listRes;
    try {
      listRes = await this.webui(context, 'QQLogin/GetQuickLoginList', {}, 8);
    } catch {
      return openCircuit('无法读取 NapCat 快速登录列表，已转人工扫码登录');
    }
    const rawList = Array.isArray(listRes) ? listRes : Array.isArray(listRes?.list) ? listRes.list : [];
    const matches = rawList.some(item => qqAccountId(typeof item === 'object' ? item?.uin ?? item?.user_id : item) === targetUin);
    if (!matches) {
      return openCircuit('未找到可匹配的快速登录 QQ 账号，请使用二维码重新登录');
    }
    const current = await this.status(true);
    if (this.context() !== context || context.loggingOut || context.restarting || !current.qq?.confirmedOffline || current.qq?.sessionExpired) {
      return { attempted: false, recovered: false, circuitOpen: false, skipped: true, reason: '复查时未确认 QQ 仍离线，已跳过快速登录', attemptsInWindow: recovery.attempts.length };
    }
    if (current.qq.requiresManualRecovery) return openCircuit('复查发现登录态失效或需要安全验证，已转人工扫码登录');
    recovery.attempts.push(now);
    recovery.lastAttemptAt = now;
    recovery.lastReason = `正在尝试快速登录 QQ ${targetUin}`;
    saveState?.();
    const hours = Math.max(1, Math.round(windowMs / 3600000));
    this.bot?.log?.('info', `检测到 QQ 离线，启动受控自动恢复（近 ${hours} 小时第 ${recovery.attempts.length}/${maxAttempts} 次，账号 ${targetUin}）`);
    try {
      await this.invokeQuickLogin(context, targetUin);
    } catch {
      return openCircuit('快速登录请求失败或被拒绝，已触发熔断转人工扫码', { attempted: true, uin: targetUin });
    }
    const started = Date.now();
    let lastProbe = null;
    while (true) {
      lastProbe = await this.probe(context);
      const verifiedOnline = Boolean(
        lastProbe.onebot?.reachable === true
        && lastProbe.onebot?.online === true
        && lastProbe.account?.fromOnebot === true
        && lastProbe.account?.userId === targetUin
        && !lastProbe.qq?.sessionExpired
      );
      if (verifiedOnline) {
        recovery.circuitOpen = false;
        recovery.circuitKind = null;
        recovery.lastReason = '';
        saveState?.();
        context.cache = lastProbe;
        this.bot?.log?.('success', `QQ 受控自动恢复成功并已验证 OneBot 在线（账号 ${lastProbe.account.userId}）`);
        return { attempted: true, recovered: true, circuitOpen: false, uin: lastProbe.account.userId, status: lastProbe, attemptsInWindow: recovery.attempts.length };
      }
      if (context.lastLoginError && FATAL_RECOVERY_REASON_RE.test(context.lastLoginError)) {
        this.bot?.log?.('warn', '自动恢复过程中触发风控验证或登录态失效，立即熔断并转人工扫码');
        return openCircuit('快速登录返回登录态失效或安全验证要求，已触发熔断转人工扫码', { attempted: true, uin: targetUin });
      }
      if (Date.now() - started >= verifyWaitMs) break;
      await sleep(Math.min(verifyPollMs, Math.max(10, verifyWaitMs - (Date.now() - started))));
    }
    const fakeSuccess = Boolean(
      lastProbe?.webui?.authenticated === true && lastProbe?.onebot?.online !== true
    );
    const timeoutReason = fakeSuccess
      ? '自动快速登录后 WebUI 似已登录但 OneBot 消息接口未真正上线（假成功），已触发熔断转人工扫码'
      : `自动快速登录后 ${Math.max(1, Math.round(verifyWaitMs / 1000))} 秒内未验证到 OneBot 真实在线，已触发熔断转人工扫码`;
    this.bot?.log?.('warn', timeoutReason);
    return openCircuit(timeoutReason, { attempted: true, fakeSuccess, uin: targetUin });
  }
}
