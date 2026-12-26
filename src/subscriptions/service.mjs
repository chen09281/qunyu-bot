import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { groupRule } from '../bot.mjs';
import { normalizeSource, parserSetupMessage, readFeed, rsshubBase, sourceTypes } from './feeds.mjs';
import { creatorName, creatorMatches, preferredDouyin, prioritySourceHealthy } from './creator-priority.mjs';
import { gameInfo } from './games.mjs';
import { internalRsshubBase } from './rsshub.mjs';
import { readDouyinFeed } from './douyin-feed.mjs';
import { douyinChannelResult, douyinLoginHint, douyinNeedsAuth, douyinReadChannel } from './douyin-source.mjs';
import { subscriptionContent, subscriptionMessage } from './message.mjs';
import { onebotFailureInfo } from '../onebot-errors.mjs';
import { staleSubscriptionReason } from './freshness.mjs';
import { quarantineCorruptFile } from '../security.mjs';

const defaults = () => ({ enabled: false, intervalMinutes: 10, rsshubUrl: 'https://rsshub.app' });
const cancelled = () => Object.assign(new Error('订阅任务已取消'), { cancelled: true });
function readFailureChannels(error, entry) {
  if (entry.type === 'bilibili') return error?.channels || [];
  if (entry.type !== 'douyin') return [];
  if (Array.isArray(error?.channels)) return error.channels
    .filter(channel => channel?.channel === 'douyin' && ['official', 'rsshub'].includes(channel.transport))
    .map(channel => douyinReadChannel(channel.transport, channel));
  return error?.code?.startsWith('DOUYIN_') ? [douyinReadChannel('official', error)] : [];
}
function readFailure(error, entry) {
  if (error.code === 'RSS_PARSER_MISSING') return parserSetupMessage;
  const channels = readFailureChannels(error, entry);
  if (entry.type === 'douyin' && channels.length) return [...channels.map(douyinChannelResult), ...(channels.some(douyinNeedsAuth) ? [douyinLoginHint] : [])].join('；');
  const reason = error.code === 'ETIMEDOUT' ? '读取超时' : error.code === 'UPSTREAM_HTTP' && Number.isInteger(error.statusCode) ? `上游返回 HTTP ${error.statusCode}`
    : error.code === 'FEED_HTML' ? '上游返回网页或登录页，未返回 RSS' : error.code === 'FEED_FORMAT' ? 'RSS / Atom 格式无效' : '消息源读取失败';
  return `${reason}；${entry.type === 'game' ? '请检查官网连通性及 RSSHub 的 B 站动态路由' : '请检查网络及 RSSHub 对应路由，登录态需在自建实例中配置'}`;
}
function readSuccessTimes(previous, channels, readAt) {
  const times = { ...previous };
  if (readAt) for (const attempt of channels || []) {
    if (!attempt.ok || !['rsshub', 'official'].includes(attempt.transport)) continue;
    // An official read over the direct fallback does not prove the configured proxy recovered.
    if (attempt.transport === 'official' && attempt.fallbackUsed) continue;
    times[attempt.transport] = readAt;
  }
  return times;
}
function lastReadSuccessByTransport(entry) {
  return entry.lastReadSuccessByTransport || readSuccessTimes({}, entry.lastChannels, entry.lastReadAt);
}
function object(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !keys.includes(k))) throw new Error('订阅配置格式无效');
}
function text(value, label, limit, empty = false) {
  if (typeof value !== 'string' || value.length > limit || !empty && !value.trim()) throw new Error(`${label}格式无效，最多 ${limit} 字符`);
  return value.trim();
}
const matches = (item, entry) => {
  const content = `${item.title}\n${item.summary}`.toLocaleLowerCase();
  const words = value => value.split(/[,，\n]/).map(s => s.trim().toLocaleLowerCase()).filter(Boolean);
  return (!entry.include || words(entry.include).some(w => content.includes(w))) && !words(entry.exclude).some(w => content.includes(w));
};
function appendWarning(entry, warning) {
  entry.lastWarning = [...new Set([...(entry.lastWarning || '').split('\n'), ...String(warning || '').split('\n')].filter(Boolean))].join('\n');
}
const textFallbackWarning = '部分订阅媒体传输失败，已降级为文字摘要和原文链接。';
const failureKinds = new Set(['media_transfer', 'auth', 'timeout', 'unknown_result', 'unreachable', 'rejected', 'media_pending']);
function deliveryFailuresFor(entry) {
  return (Array.isArray(entry.deliveryFailures) ? entry.deliveryFailures : [])
    .filter(f => /^\d{5,20}$/.test(f?.groupId) && entry.groups.includes(f.groupId))
    .map(f => ({ groupId: f.groupId, kind: failureKinds.has(f.kind) ? f.kind : 'unknown_result', retcode: Number.isSafeInteger(f.retcode) ? f.retcode : null }));
}

export class SubscriptionService {
  constructor(dataDir, store, { onebot, log = () => {}, fetchFeed = readFeed, prepareMessage = subscriptionMessage, preparePreview, downloadVideo, selfId, cookies, readDouyin = (source, options) => readDouyinFeed(source, { ...options, cookies, proxyUrl: store?.config?.linkDouyinProxyUrl || '' }), readDouyinDirect = null, readBilibili = null, onHealthChange = () => {}, onHealthReset = () => {}, onAuthFailure = () => {}, qqDeliveryState = () => 'ready', now = Date.now, rsshubInternalUrl = process.env.RSSHUB_INTERNAL_URL } = {}) {
    this.store = store; this.onebot = onebot; this.log = log; this.fetchFeed = fetchFeed; this.now = now;
    this.prepareMessage = prepareMessage; this.preparePreview = preparePreview || prepareMessage; this.downloadVideo = downloadVideo; this.selfId = selfId; this.readBilibili = readBilibili;
    this.douyinDirectTail = Promise.resolve();
    const queueDirect = (reader, source, options) => {
      const task = this.douyinDirectTail.then(() => {
        if (this.closed || options?.signal?.aborted) throw cancelled();
        return reader(source, options);
      });
      this.douyinDirectTail = task.catch(() => {});
      return task;
    };
    this.readDouyin = readDouyin && ((source, options) => this.store.config.linkDouyinProxyUrl
      ? readDouyin(source, options) : queueDirect(readDouyin, source, options));
    this.readDouyinDirect = readDouyinDirect ? (source, options) => queueDirect(readDouyinDirect, source, options) : null;
    this.onHealthChange = onHealthChange; this.onHealthReset = onHealthReset; this.onAuthFailure = onAuthFailure; this.qqDeliveryState = qqDeliveryState;
    this.lastVerificationAt = -Infinity;
    this.rsshubInternalUrl = internalRsshubBase(rsshubInternalUrl);
    this.activeReads = 0; this.readWaiters = []; this.diagnostics = new Map(); this.healthProbes = new Map();
    this.closed = false; this.busy = false; this.probeBusy = 0; this.revision = 0; this.controllers = new Set(); this.previews = 0;
    const dir = join(dataDir, 'subscriptions');
    this.path = join(dir, 'state.json');
    for (const path of [dir, this.path]) {
      try { if (lstatSync(path).isSymbolicLink()) throw new Error('订阅数据不能是符号链接'); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 }); chmodSync(dir, 0o700);
    this.state = { version: 1, deliveryVersion: 2, settings: defaults(), entries: [] };
    if (existsSync(this.path)) {
      let state = null;
      try {
        state = JSON.parse(readFileSync(this.path, 'utf8'));
        if (state.version !== 1 || !state.settings || !Array.isArray(state.entries) || state.entries.length > 100) throw new Error('格式校验失败');
      } catch (error) {
        const backup = quarantineCorruptFile(this.path);
        console.error(`[subscriptions] 订阅状态文件损坏，已隔离至 ${backup || this.path}: ${error.message}`);
        state = null;
      }
      if (state) {
        this.state = state; chmodSync(this.path, 0o600);
        if (this.state.deliveryVersion !== 2) {
          // New official Douyin reads and Bilibili dynamics should be checked on
          // upgrade, rather than waiting hours for the old failing route's backoff.
          for (const entry of this.state.entries) if (['douyin', 'bilibili'].includes(entry.type)) entry.nextCheckAt = 0;
          this.state.deliveryVersion = 2; this.save();
        }
      }
    }
    // Clean persisted historical deliveries on startup, even while the plugin
    // is disabled. Normal retry progress for current updates stays intact.
    if (this.state.entries.map(entry => this.pruneHistorical(entry)).some(Boolean)) this.save();
  }
  save() {
    const temp = `${this.path}.${randomUUID()}.tmp`;
    writeFileSync(temp, JSON.stringify(this.state, null, 2), { mode: 0o600, flag: 'wx' }); renameSync(temp, this.path);
  }
  diagnosticsFor(entry) {
    if (!this.diagnostics.has(entry.id)) this.diagnostics.set(entry.id, { reads: 0, readFailures: 0, lastReadMs: null,
      mediaPreparations: 0, mediaFailures: 0, cardFallbacks: 0, lastMediaPrepareMs: 0, qqUploads: 0, qqUploadFailures: 0, lastQqUploadMs: 0 });
    return this.diagnostics.get(entry.id);
  }
  mutate(change) {
    const before = structuredClone(this.state);
    try { change(); this.save(); } catch (error) { this.state = before; throw error; }
  }
  status() {
    return { settings: { ...this.state.settings }, managedRsshub: Boolean(this.rsshubInternalUrl), active: this.busy, entries: this.state.entries.map(entry => ({
      id: entry.id, name: entry.name, type: entry.type, source: entry.source, groups: [...entry.groups], enabled: entry.enabled,
      ...this.priority(entry),
      include: entry.include, exclude: entry.exclude, createdAt: entry.createdAt, initializedAt: entry.initializedAt,
      checkedAt: entry.checkedAt, lastSuccessAt: entry.lastSuccessAt, lastError: entry.lastError, lastTitle: entry.lastTitle,
      lastWarning: entry.lastWarning || '',
      deliveryFailures: deliveryFailuresFor(entry),
      skippedHistorical: entry.skippedHistorical || 0,
      lastReadAt: entry.lastReadAt || null, nextCheckAt: entry.nextCheckAt || null,
      lastReadSuccessByTransport: { ...lastReadSuccessByTransport(entry) },
      failures: entry.failures || 0, lastFailureStage: entry.lastFailureStage || '', lastReadFailed: Boolean(entry.lastReadFailed),
      dimensions: this.healthDimensions(entry), deliveryState: this.deliveryState(),
      lastFallbacks: [...(entry.lastFallbacks || [])], lastChannels: [...(entry.lastChannels || [])], probe: this.healthProbes.get(entry.id) || null,
      sent: entry.sent, pending: entry.pending.reduce((n, item) => n + item.groups.filter(g => !item.delivered.includes(g) && entry.groups.includes(g)).length, 0),
      unauthorizedGroups: entry.groups.filter(g => !groupRule(this.store.config, g).allowed),
      ...(this.diagnostics.has(entry.id) ? { diagnostics: { ...this.diagnostics.get(entry.id) } } : {}),
    })) };
  }
  configure(input) {
    object(input, ['enabled', 'intervalMinutes', 'rsshubUrl']);
    const next = { ...this.state.settings };
    if (input.enabled !== undefined) {
      if (typeof input.enabled !== 'boolean') throw new Error('订阅插件开关必须为布尔值'); next.enabled = input.enabled;
    }
    if (input.intervalMinutes !== undefined) {
      if (!Number.isInteger(input.intervalMinutes) || input.intervalMinutes < 5 || input.intervalMinutes > 1440) throw new Error('检查间隔需为 5–1440 分钟');
      next.intervalMinutes = input.intervalMinutes;
    }
    if (input.rsshubUrl !== undefined) next.rsshubUrl = rsshubBase(input.rsshubUrl);
    this.cancel();
    this.mutate(() => { this.state.settings = next; for (const entry of this.state.entries) entry.nextCheckAt = 0; });
    return this.status();
  }
  get(id) {
    const entry = this.state.entries.find(e => e.id === id);
    if (!entry) throw Object.assign(new Error('订阅不存在'), { status: 404 }); return entry;
  }
  validate(input, previous) {
    object(input, ['name', 'type', 'source', 'groups', 'enabled', 'include', 'exclude', 'crossPlatformMatch']);
    const entry = { crossPlatformMatch: true, ...(previous || { enabled: true, include: '', exclude: '' }), ...input };
    const type = text(entry.type, '订阅类型', 20), source = normalizeSource(type, entry.source), name = text(entry.name, '订阅名称', 80);
    if (typeof entry.enabled !== 'boolean') throw new Error('单条订阅开关必须为布尔值');
    if (typeof entry.crossPlatformMatch !== 'boolean') throw new Error('同名跨平台匹配开关必须为布尔值');
    if (!Array.isArray(entry.groups) || !entry.groups.length || entry.groups.length > 20 || entry.groups.some(g => typeof g !== 'string' || !/^\d{5,20}$/.test(g))) throw new Error('请选择 1–20 个授权群');
    const groups = [...new Set(entry.groups)];
    for (const group of groups) if (!groupRule(this.store.config, group).allowed && !previous?.groups.includes(group)) throw new Error('推送目标必须在群聊白名单中');
    if (this.state.entries.some(e => e.id !== previous?.id && e.type === type && e.source === source)) throw new Error('该来源已订阅，请编辑已有订阅的推送群');
    return { name, type, source, groups, enabled: entry.enabled, crossPlatformMatch: entry.crossPlatformMatch,
      include: text(entry.include, '包含关键词', 200, true), exclude: text(entry.exclude, '排除关键词', 200, true) };
  }
  upsert(input, id) {
    const previous = id ? this.get(id) : null, value = this.validate(input, previous);
    if (!id && this.state.entries.length >= 100) throw new Error('最多保存 100 条订阅');
    const changedSource = previous && (previous.type !== value.type || previous.source !== value.source);
    this.cancel();
    this.mutate(() => {
      const entry = previous || { id: randomUUID(), createdAt: new Date(this.now()).toISOString(), sent: 0 };
      if (!previous || changedSource) Object.assign(entry, { seen: [], pending: [], initializedAt: null, checkedAt: null,
        lastSuccessAt: null, lastReadAt: null, lastReadSuccessByTransport: {}, lastReadFailed: false, lastFailureStage: '', lastError: '', lastWarning: '', lastDeliveryWarning: '', deliveryFailures: [], lastFallbacks: [], lastChannels: [], lastTitle: '', failures: 0, gameBaselines: [], bilibiliBaselines: [], healthDimensions: null, uncertainRetryAt: 0 });
      if (changedSource) this.onHealthReset(id);
      Object.assign(entry, value, { nextCheckAt: 0 });
      // A removed target must never receive queued items if it is later added again.
      for (const item of entry.pending) item.groups = item.groups.filter(g => value.groups.includes(g));
      entry.pending = entry.pending.filter(item => item.groups.some(g => !item.delivered.includes(g)));
      if (!previous) this.state.entries.push(entry);
      this.pruneSuppressed();
    });
    return this.status();
  }
  remove(id) {
    this.get(id); this.cancel(); this.diagnostics.delete(id); this.healthProbes.delete(id); this.onHealthReset(id); this.mutate(() => { this.state.entries = this.state.entries.filter(e => e.id !== id); });
    return this.status();
  }
  subscribeGroup({ type, source }, group) {
    group = String(group); source = normalizeSource(type, source);
    if (!groupRule(this.store.config, group).allowed) throw new Error('当前群未获授权');
    const previous = this.state.entries.find(entry => entry.type === type && entry.source === source);
    if (previous?.groups.includes(group)) return { entry: previous, existing: true };
    const groups = [...(previous?.groups || []), group];
    this.upsert(previous ? { groups } : { type, source, groups, name: type === 'game' ? `${gameInfo(source).name} · 活动与前瞻` : `${sourceTypes[type]} · ${source}`.slice(0, 80) }, previous?.id);
    return { entry: this.state.entries.find(entry => entry.type === type && entry.source === source), existing: false };
  }
  unsubscribeGroup(id, group) {
    const entry = this.get(id); group = String(group);
    if (!groupRule(this.store.config, group).allowed || !entry.groups.includes(group)) throw new Error('当前群没有这条订阅');
    const groups = entry.groups.filter(value => value !== group);
    if (groups.length) this.upsert({ groups }, id); else this.remove(id);
  }
  enabled(entry) { return !this.closed && this.store.config.enabled && this.state.settings.enabled && entry.enabled && this.state.entries.includes(entry); }
  feedSettings() { return { ...this.state.settings, ...(this.rsshubInternalUrl ? { rsshubInternalUrl: this.rsshubInternalUrl } : {}) }; }
  async readSource(entry, signal) {
    signal.throwIfAborted();
    if (this.activeReads >= 2) await new Promise((resolve, reject) => {
      const waiting = { start: () => { signal.removeEventListener('abort', abort); this.activeReads++; resolve(); } };
      const abort = () => { this.readWaiters = this.readWaiters.filter(item => item !== waiting); reject(cancelled()); };
      signal.addEventListener('abort', abort, { once: true }); this.readWaiters.push(waiting);
    });
    else this.activeReads++;
    const metrics = this.diagnosticsFor(entry), started = Date.now(); metrics.reads++;
    try { return await this.fetchFeed(entry, this.feedSettings(), { signal, readDouyin: this.readDouyin,
      readDouyinDirect: this.store.config.linkDouyinProxyUrl ? this.readDouyinDirect : null, readBilibili: this.readBilibili }); }
    catch (error) { metrics.readFailures++; throw error; }
    finally { metrics.lastReadMs = Date.now() - started; this.activeReads--; this.readWaiters.shift()?.start(); }
  }
  priorityOptions() { return { now: this.now(), intervalMinutes: this.state.settings.intervalMinutes }; }
  priority(entry) {
    const matches = creatorMatches(entry, this.state.entries), groups = entry.groups.filter(g => groupRule(this.store.config, g).allowed);
    return { crossPlatformMatch: entry.crossPlatformMatch !== false, creatorName: creatorName(entry),
      matchedSubscriptions: matches.map(other => ({ id: other.id, type: other.type, name: creatorName(other),
        enabled: other.enabled, groups: other.groups.filter(g => entry.groups.includes(g)) })),
      suppressedGroups: entry.type === 'bilibili' && entry.enabled ? groups.filter(g => preferredDouyin(entry, this.state.entries, g, this.priorityOptions())) : [],
      fallbackGroups: entry.type === 'bilibili' && entry.enabled ? groups.filter(g => matches.some(other => other.enabled && other.groups.includes(g)) && !preferredDouyin(entry, this.state.entries, g, this.priorityOptions())) : [],
      preferredGroups: entry.type === 'douyin' && entry.enabled && prioritySourceHealthy(entry, this.priorityOptions()) ? groups.filter(g => matches.some(other => other.enabled && other.groups.includes(g))) : [] };
  }
  suppressed(entry, group, item) {
    if (entry.type === 'bilibili' && item?.channel === 'dynamic' && item.contentKind !== 'video') return false;
    return groupRule(this.store.config, group).allowed && Boolean(preferredDouyin(entry, this.state.entries, group, this.priorityOptions()));
  }
  pruneSuppressed() {
    for (const entry of this.state.entries) {
      if (entry.type !== 'bilibili') continue;
      for (const item of entry.pending) item.groups = item.groups.filter(g => !this.suppressed(entry, g, item));
      entry.pending = entry.pending.filter(item => item.groups.some(g => !item.delivered.includes(g)));
    }
  }
  pruneHistorical(entry) {
    const now = this.now(), before = entry.pending.length;
    entry.pending = entry.pending.filter(item => !staleSubscriptionReason(entry, item, now));
    const dropped = before - entry.pending.length;
    if (dropped) {
      entry.skippedHistorical = (entry.skippedHistorical || 0) + dropped;
      if (!entry.pending.length && ['sending', 'preparing'].includes(entry.lastFailureStage)) {
        entry.lastError = ''; entry.lastFailureStage = ''; entry.failures = 0; entry.deliveryFailures = [];
      }
    }
    return dropped;
  }
  async identify(entry, revision) {
    const controller = new AbortController(); this.controllers.add(controller);
    try {
      const feed = await this.readSource(entry, controller.signal);
      if (this.enabled(entry) && revision === this.revision && !controller.signal.aborted) {
        this.mutate(() => {
          const now = new Date(this.now()).toISOString();
          entry.lastReadSuccessByTransport = readSuccessTimes(lastReadSuccessByTransport(entry), feed.channels, now);
          entry.lastTitle = feed.title || ''; entry.lastReadAt = now;
          entry.lastReadFailed = false; entry.lastFailureStage = '';
          this.pruneSuppressed();
        });
      }
    } catch { if (this.enabled(entry) && revision === this.revision && !controller.signal.aborted) this.mutate(() => { entry.lastReadFailed = true; entry.lastFailureStage = 'reading'; }); }
    finally { this.controllers.delete(controller); }
  }
  async preview(id, { renderCard = false } = {}) {
    const entry = this.get(id);
    if (this.closed || this.previews >= 2) throw Object.assign(new Error('订阅源正在读取，请稍后重试'), { status: 409 });
    const controller = new AbortController(); this.controllers.add(controller); this.previews++;
    try {
      let feed;
      try { feed = await this.readSource(entry, controller.signal); }
      catch (error) { throw new Error(readFailure(error, entry)); }
      controller.signal.throwIfAborted();
      const result = { title: feed.title, items: feed.items.slice(0, 3), warnings: [...(feed.warnings || [])] };
      if (renderCard && result.items.length) {
        let prepared;
        try {
          prepared = await this.preparePreview(entry, result.items[0], { signal: controller.signal, cardOnly: true });
          controller.signal.throwIfAborted();
          const message = prepared.message || prepared.parts?.find(part => part.key === 'main')?.message || [];
          const file = message.find(part => part.type === 'image')?.data.file;
          if (/^base64:\/\/[A-Za-z0-9+/=]+$/.test(file || '')) result.card = 'data:image/png;base64,' + file.slice(9);
          result.text = message.filter(part => part.type === 'text').map(part => part.data.text).join('\n');
          if (prepared.warning) result.warnings.push(...prepared.warning.split('\n').filter(Boolean));
        } catch (error) {
          controller.signal.throwIfAborted();
          throw new Error('订阅卡片准备失败，请检查媒体下载、渲染器与字体');
        } finally { try { await prepared?.cleanup?.(); } catch {} }
      }
      return result;
    } finally { this.controllers.delete(controller); this.previews--; }
  }
  emitHealth(entry, legacyStage = '') {
    const state = entry.lastError || entry.lastReadFailed ? 'error' : entry.lastWarning || entry.lastFallbacks?.length ? 'degraded' : 'ok';
    const snapshot = { id: entry.id, name: entry.name, type: entry.type, state, error: entry.lastError || '', warning: entry.lastWarning || '',
      stage: entry.lastFailureStage || '', failures: entry.failures || 0, checkedAt: entry.checkedAt || null, nextCheckAt: entry.nextCheckAt || null,
      lastReadAt: entry.lastReadAt || null, fallbacks: [...(entry.lastFallbacks || [])] };
    snapshot.deliveryFailures = deliveryFailuresFor(entry);
    snapshot.dimensions = this.healthDimensions(entry);
    if (legacyStage && ['reading', 'preparing', 'sending'].includes(legacyStage)) snapshot.legacyStage = legacyStage;
    if (entry.type === 'douyin') snapshot.readChannels = [...(entry.lastChannels || [])];
    Promise.resolve(this.onHealthChange(snapshot)).catch(() => {});
  }
  deliveryState(runState = null) {
    if (this.state.awaitingQqLogin || runState?.qqOutage) return 'blocked';
    const state = this.qqDeliveryState();
    return ['ready', 'blocked', 'verify'].includes(state) ? state : 'ready';
  }
  healthDimensions(entry) {
    const saved = entry.healthDimensions || {};
    const reading = saved.reading || (entry.lastReadFailed ? { state: 'error', stage: 'reading', error: entry.lastFailureStage === 'reading' ? entry.lastError : '消息源读取失败' }
      : entry.lastReadAt ? { state: entry.lastFallbacks?.length ? 'degraded' : 'ok', stage: 'reading' } : { state: 'unknown', stage: 'reading' });
    const preparing = saved.preparing || (entry.lastFailureStage === 'preparing' ? { state: 'error', stage: 'preparing', error: entry.lastError }
      : { state: 'unknown', stage: 'preparing' });
    const sending = saved.sending || (entry.lastFailureStage === 'sending' ? { state: 'error', stage: 'sending', error: entry.lastError }
      : { state: 'unknown', stage: 'sending' });
    const delivery = this.deliveryState();
    return { reading, preparing, sending: delivery === 'blocked' ? { ...sending, state: 'blocked', stage: 'sending' } : sending };
  }
  async probe(id) {
    const entry = this.get(id);
    if (this.closed || this.probeBusy >= 2) throw Object.assign(new Error('只读健康检查正在进行，请稍后重试'), { status: 409 });
    const controller = new AbortController(), started = Date.now(); this.controllers.add(controller); this.probeBusy++;
    let result;
    try {
      const feed = await this.readSource(entry, controller.signal);
      controller.signal.throwIfAborted();
      result = { ok: true, checkedAt: new Date(this.now()).toISOString(), title: feed.title || '', itemCount: feed.items.length,
        warnings: [...(feed.warnings || [])], channels: [...(feed.channels || [])], durationMs: Date.now() - started, error: '' };
    } catch (error) {
      if (controller.signal.aborted) throw error;
      result = { ok: false, checkedAt: new Date(this.now()).toISOString(), title: '', itemCount: 0, warnings: [],
        channels: readFailureChannels(error, entry), durationMs: Date.now() - started, error: readFailure(error, entry) };
    } finally { this.controllers.delete(controller); this.probeBusy--; }
    this.healthProbes.set(id, result); return result;
  }
  async check(id) {
    if (this.busy) throw Object.assign(new Error('已有订阅任务执行中，请稍后重试'), { status: 409 });
    if (id) {
      const entry = this.get(id);
      if (!this.enabled(entry)) throw new Error('请先启用机器人、订阅插件和该条订阅');
      if (!entry.groups.some(g => groupRule(this.store.config, g).allowed)) throw new Error('该订阅没有已授权的目标群');
    }
    this.busy = true;
    try {
      const revision = this.revision;
      const selected = id ? this.get(id) : null;
      // A manual Bilibili check must also discover newly added Douyin accounts,
      // without sending updates or establishing their baseline as a side effect.
      if (selected?.type === 'bilibili' && selected.crossPlatformMatch !== false) {
        for (const other of [...this.state.entries]) {
          if (revision !== this.revision) break;
          if (other.type === 'douyin' && other.crossPlatformMatch !== false && this.enabled(other) && !creatorName(other)
            && other.groups.some(g => selected.groups.includes(g) && groupRule(this.store.config, g).allowed)) await this.identify(other, revision);
        }
      }
      const ordered = [...this.state.entries].sort((a, b) => Number(b.type === 'douyin') - Number(a.type === 'douyin'));
      const checkedAt = this.now(), blocked = this.deliveryState() === 'blocked';
      const readDueWhileBlocked = entry => blocked && entry.pending.length > 0 && !entry.lastReadFailed
        && entry.lastFailureStage === 'sending'
        && (Date.parse(entry.lastReadAt) || 0) + this.state.settings.intervalMinutes * 60000 <= checkedAt;
      const selectedEntries = ordered.filter(entry => !(id && entry.id !== id || !id && entry.nextCheckAt > checkedAt && !readDueWhileBlocked(entry) || !this.enabled(entry))
        && entry.groups.some(g => groupRule(this.store.config, g).allowed));
      const done = new Map(selectedEntries.map(entry => { let resolve; const promise = new Promise(r => { resolve = r; }); return [entry.id, { promise, resolve, finished: false }]; }));
      const remaining = [...selectedEntries], failures = [], runState = { qqOutage: false, verificationAttempted: false, sendTail: Promise.resolve(), manual: Boolean(id) };
      const worker = async () => {
        while (remaining.length) {
          // Waiting for a matching creator must not consume a work slot. Pick
          // another ready source first, and wait only when none can progress.
          const index = remaining.findIndex(entry => entry.type !== 'bilibili' || creatorMatches(entry, selectedEntries)
            .filter(other => other.type === 'douyin').every(other => done.get(other.id).finished));
          if (index < 0) { await Promise.race([...done.values()].filter(job => !job.finished).map(job => job.promise)); continue; }
          const [entry] = remaining.splice(index, 1);
          try {
            if (revision === this.revision && this.enabled(entry)) await this.poll(entry, revision, runState);
          } catch (error) { failures.push(error); }
          finally { const job = done.get(entry.id); job.finished = true; job.resolve(); }
        }
      };
      await Promise.all([worker(), worker()]);
      if (failures.length) throw failures[0];
    } finally { this.busy = false; }
    return this.status();
  }
  async poll(entry, revision, runState = null) {
    const controller = new AbortController(); this.controllers.add(controller);
    const metrics = this.diagnosticsFor(entry); metrics.lastMediaPrepareMs = 0; metrics.lastQqUploadMs = 0;
    const allowed = () => this.enabled(entry) && revision === this.revision && !controller.signal.aborted;
    const ensure = () => { if (!allowed()) throw cancelled(); };
    let stage = 'reading';
    const deliveryFailures = [];
    const legacyStage = entry.healthDimensions ? '' : entry.lastFailureStage || '';
    let deliveredNormally = false, deliveredAsText = false;
    try {
      let feed, readError;
      try { feed = await this.readSource(entry, controller.signal); }
      catch (error) {
        readError = error;
        if (entry.type === 'bilibili' && /登录|Cookie|-101|-352|login/i.test(`${error?.code || ''} ${error?.message || ''}`)) this.onAuthFailure('bilibili', error);
      }
      if (feed && entry.type === 'bilibili' && feed.channels?.some(ch => ch.channel === 'dynamic' && ch.ok === false)) {
        if (feed.warnings?.some(w => /官方接口|扫码/.test(w))) this.onAuthFailure('bilibili', new Error(feed.warnings.join('; ')));
      }
      ensure();
      const readChannels = feed?.channels || readFailureChannels(readError, entry);
      if (entry.type === 'douyin' && readChannels.some(douyinNeedsAuth)) this.onAuthFailure('douyin');
      const nowMs = this.now(), now = new Date(nowMs).toISOString();
      this.mutate(() => {
        entry.checkedAt = now; entry.lastReadFailed = Boolean(readError);
        if (!entry.uncertainRetryAt && entry.lastFailureStage === 'sending'
          && deliveryFailuresFor(entry).some(failure => ['timeout', 'unknown_result'].includes(failure.kind))) {
          entry.uncertainRetryAt = entry.nextCheckAt || 0;
        }
        entry.healthDimensions ??= {};
        entry.healthDimensions.reading = readError
          ? { state: 'error', stage: 'reading', error: readFailure(readError, entry), readChannels: [...readChannels], fallbacks: [], checkedAt: now }
          : { state: feed?.fallbacks?.length || feed?.warnings?.length ? 'degraded' : 'ok', stage: 'reading',
            warning: (feed?.warnings || []).join('\n'), readChannels: [...readChannels], fallbacks: [...(feed?.fallbacks || [])], checkedAt: now };
        entry.lastReadSuccessByTransport = readSuccessTimes(lastReadSuccessByTransport(entry), readChannels, feed ? now : null);
        if (feed) { entry.lastReadAt = now; entry.lastFailureStage = ''; entry.lastTitle = feed.title || ''; }
        else entry.lastFailureStage = 'reading';
        entry.lastWarning = [...(feed?.warnings || []), entry.lastDeliveryWarning].filter(Boolean).join('\n');
        entry.lastFallbacks = [...(feed?.fallbacks || [])];
        entry.lastChannels = [...readChannels];
        this.pruneSuppressed();
        this.pruneHistorical(entry);
        for (const item of entry.pending) {
          item.queuedAt ??= nowMs;
          item.groups = item.groups.filter(g => entry.groups.includes(g) && groupRule(this.store.config, g).allowed);
        }
        entry.pending = entry.pending.filter(item => item.groups.some(g => !item.delivered.includes(g))
          && !(!['bilibili', 'douyin'].includes(entry.type) && Number.isFinite(item.queuedAt) && nowMs - item.queuedAt > 7 * 86400000));
        // Delivery does not depend on a fresh source response: a temporary RSSHub
        // outage must not strand updates already persisted in the outbox.
        if (!feed) return;
        const seen = new Set(entry.seen);
        const baselines = new Set(entry.gameBaselines || []);
        // Existing Bilibili subscriptions already tracked videos. Initialize the
        // newly added dynamics separately without replaying historical posts.
        const biliBaselines = new Set(entry.bilibiliBaselines || (entry.initializedAt ? ['video'] : []));
        // Baseline every newly available channel before the bounded outbox loop.
        // Otherwise a full queue could leave historical items unseen, while the
        // channel is marked initialized, and replay them on the next check.
        if (entry.type === 'game') for (const item of feed.items) if (!baselines.has(item.channel)) seen.add(item.id);
        if (entry.type === 'bilibili') for (const item of feed.items) if (item.channel && !biliBaselines.has(item.channel)) seen.add(item.id);
        // Some RSS feeds omit dates. On the first successful snapshot of each
        // channel after login, remember its undated items before bounding the queue.
        if (entry.loginBaselineChannels) {
          const channels = new Set(entry.loginBaselineChannels);
          for (const item of feed.items) {
            if (!channels.has(item.channel || 'feed') && !Number.isFinite(Date.parse(item.publishedAt))) seen.add(item.id);
          }
          for (const channel of feed.successfulSources || ['feed']) channels.add(channel);
          if (entry.type !== 'game' || (channels.has('official') && channels.has('bilibili'))) delete entry.loginBaselineChannels;
          else entry.loginBaselineChannels = [...channels];
        }
        if (entry.initializedAt) {
          for (const item of [...feed.items].reverse()) {
            if (seen.has(item.id)) continue;
            if (entry.type === 'douyin' && seen.has(item.legacyId)) { seen.add(item.id); continue; }
            if (this.state.qqLoginAt != null && Date.parse(item.publishedAt) <= this.state.qqLoginAt) { seen.add(item.id); continue; }
            const stale = staleSubscriptionReason(entry, item, this.now());
            if (stale) {
              // Retry invalid/missing dates on later reads in case the source
              // corrects them; definitely old IDs can be safely remembered.
              if (stale === 'historical') seen.add(item.id);
              continue;
            }
            if (!matches(item, entry)) { seen.add(item.id); continue; }
            const groups = entry.groups.filter(g => groupRule(this.store.config, g).allowed && !this.suppressed(entry, g, item));
            if (!groups.length) { seen.add(item.id); continue; }
            if (entry.pending.length >= 100) break;
            entry.pending.push({ ...item, groups: [...groups], delivered: [], queuedAt: nowMs });
            seen.add(item.id);
          }
        } else { entry.initializedAt = now; for (const item of [...feed.items].reverse()) seen.add(item.id); }
        if (entry.type === 'game') entry.gameBaselines = [...new Set([...baselines, ...(feed.successfulSources || [])])];
        if (entry.type === 'bilibili') entry.bilibiliBaselines = [...new Set([...biliBaselines, ...(feed.successfulSources || [])])];
        entry.seen = [...seen].slice(-2000);
      });
      stage = 'sending'; let deliveryFailed = false, mediaPending = false, qqFailed = false, deliveryHeld = false;
      const canSend = (item, group, key) => {
        if (runState?.verificationAttempted) { deliveryHeld = true; return false; }
        const state = this.deliveryState(runState);
        if (state === 'blocked') { deliveryHeld = true; return false; }
        // A result that may already have reached QQ cannot safely be used as
        // a recovery probe. Legacy failure records cover pre-upgrade outboxes.
        const uncertain = item.uncertainParts?.[group]?.includes(key)
          || deliveryFailuresFor(entry).some(f => f.groupId === group && ['timeout', 'unknown_result'].includes(f.kind));
        if (state === 'ready') {
          if (uncertain && !runState?.manual && entry.uncertainRetryAt > this.now()) { deliveryHeld = true; return false; }
          return true;
        }
        if (uncertain || runState?.verificationAttempted || this.lastVerificationAt && this.now() - this.lastVerificationAt < 60000) { deliveryHeld = true; return false; }
        if (runState) runState.verificationAttempted = true;
        this.lastVerificationAt = this.now();
        return true;
      };
      const acquireSend = async (item, group, key) => {
        if (!runState) return canSend(item, group, key) ? () => {} : null;
        const previous = runState.sendTail;
        let unlock;
        runState.sendTail = new Promise(resolve => { unlock = resolve; });
        await previous;
        try {
          ensure();
          if (!canSend(item, group, key)) { unlock(); return null; }
          let released = false;
          return () => { if (!released) { released = true; unlock(); } };
        } catch (error) { unlock(); throw error; }
      };
      const recordFailure = (item, group, key, failure, error) => {
        const sessionInvalid = error?.qqAuthInvalid === true || error?.qqSessionReason === 'auth'
          || error?.qqSessionInvalid === true && !error?.qqSessionReason;
        if (!sessionInvalid && ['timeout', 'unknown_result'].includes(failure.kind)) this.mutate(() => {
          item.uncertainParts ??= {}; item.uncertainParts[group] ??= [];
          if (!item.uncertainParts[group].includes(key)) item.uncertainParts[group].push(key);
        });
        if (sessionInvalid || this.qqDeliveryState() === 'blocked') {
          if (runState) runState.qqOutage = true;
          deliveryHeld = true;
        }
      };
      const recordSuccess = (item, group, key) => {
        if (entry.deliveryFailures?.some(f => f.groupId === group)) entry.deliveryFailures = entry.deliveryFailures.filter(f => f.groupId !== group);
        if (item.uncertainParts?.[group]?.includes(key)) this.mutate(() => {
          item.uncertainParts[group] = item.uncertainParts[group].filter(part => part !== key);
        });
      };
      // Persist the outbox before calling QQ; successful targets are recorded individually.
      for (const item of entry.pending.slice(0, 3)) {
        if (this.deliveryState(runState) === 'blocked' || runState?.verificationAttempted) { deliveryHeld = true; break; }
        const targets = item.groups.filter(group => !item.delivered.includes(group) && entry.groups.includes(group) && groupRule(this.store.config, group).allowed
          && !this.suppressed(entry, group, item));
        if (!targets.length) continue;
        const prepareStarted = Date.now(); metrics.mediaPreparations++; stage = 'preparing';
        let prepared;
        const mediaTargets = targets.filter(group => !item.textFallbackGroups?.includes(group));
        try { prepared = mediaTargets.length ? await this.prepareMessage(entry, item, { signal: controller.signal, downloadVideo: this.downloadVideo, selfId: this.selfId, pendingGroups: mediaTargets }) : { parts: [] }; }
        catch (error) { metrics.mediaFailures++; this.mutate(() => { entry.healthDimensions ??= {}; entry.healthDimensions.preparing = { state: 'error', stage: 'preparing', error: '媒体准备失败', checkedAt: now }; }); throw error; }
        finally { metrics.lastMediaPrepareMs += Date.now() - prepareStarted; }
        stage = 'sending';
        entry.healthDimensions ??= {}; entry.healthDimensions.preparing = { state: prepared.warning ? 'degraded' : 'ok', stage: 'preparing', checkedAt: now };
        const unavailable = prepared.parts?.filter(part => part.unavailable) || [];
        const recovered = prepared.parts?.filter(part => !part.unavailable && (part.message?.length || part.messages?.length) && item.imageFailures?.[part.key] > 0) || [];
        const cardFallback = prepared.cardFallback === true;
        metrics.mediaFailures += unavailable.length + Number(cardFallback);
        if (cardFallback) metrics.cardFallbacks++;
        let uploadFailed = false;
        try {
          ensure();
          if (prepared.warning || unavailable.length || recovered.length) this.mutate(() => {
            if (prepared.warning) appendWarning(entry, prepared.warning);
            for (const part of recovered) delete item.imageFailures[part.key];
            if (unavailable.length) {
              item.imageFailures ??= {};
              for (const part of unavailable) item.imageFailures[part.key] = (item.imageFailures[part.key] || 0) + 1;
            }
          });
          for (const group of item.groups) {
            ensure();
            if (item.delivered.includes(group) || !entry.groups.includes(group) || !groupRule(this.store.config, group).allowed
              || this.suppressed(entry, group, item)) continue;
            let complete = true, groupMediaPending = false, groupFailure = null, groupSessionInvalid = false;
            const sendTextFallback = async () => {
              ensure();
              if (!entry.groups.includes(group) || !groupRule(this.store.config, group).allowed || this.suppressed(entry, group, item)) return false;
              const release = await acquireSend(item, group, 'text_fallback');
              if (!release) return false;
              const mainSent = item.sentParts?.[group]?.includes('main');
              const text = mainSent ? `媒体暂时无法发送，请通过原文链接查看：\n${item.link}` : subscriptionContent(entry, item).content;
              const started = Date.now(); metrics.qqUploads++;
              try { await this.onebot('send_group_msg', { group_id: group, message: [{ type: 'text', data: { text } }] }, undefined, 120); }
              catch (error) { metrics.qqUploadFailures++; groupFailure = onebotFailureInfo(error); recordFailure(item, group, 'text_fallback', groupFailure, error); groupSessionInvalid = Boolean(error?.qqSessionInvalid || groupFailure.kind === 'auth'); ensure(); return false; }
              finally { release(); metrics.lastQqUploadMs += Date.now() - started; }
              recordSuccess(item, group, 'text_fallback');
              if (this.state.entries.includes(entry) && entry.pending.includes(item)) this.mutate(() => {
                item.sentParts ??= {}; item.sentParts[group] ??= [];
                if (!item.sentParts[group].includes('text_fallback')) item.sentParts[group].push('text_fallback');
                if (!item.delivered.includes(group)) { item.delivered.push(group); entry.sent++; }
                entry.lastDeliveryWarning = textFallbackWarning; entry.lastDeliveryWarningAt = this.now(); appendWarning(entry, textFallbackWarning);
              });
              deliveredAsText = true;
              return true;
            };
            const parts = prepared.parts || [{ key: 'main', message: prepared.message }];
            if (item.textFallbackGroups?.includes(group)) complete = await sendTextFallback();
            else for (const [partIndex, part] of parts.entries()) {
              ensure();
              if (!entry.groups.includes(group) || !groupRule(this.store.config, group).allowed || this.suppressed(entry, group, item)) { complete = false; break; }
              if (item.sentParts?.[group]?.includes(part.key)) continue;
              if (part.unavailable && item.imageFailures[part.key] < 3) {
                complete = false; groupMediaPending = true; continue;
              }
              if (part.unavailable) this.mutate(() => { appendWarning(entry, '部分媒体连续读取失败，已跳过失效内容；请通过原文链接查看。'); });
              const legacyMessages = part.key === 'images' && Array.isArray(part.imageKeys)
                ? (part.messages || []).filter((_, index) => !item.sentParts?.[group]?.includes(part.imageKeys[index])) : null;
              const hasContent = legacyMessages ? legacyMessages.length : part.message || part.messages?.length;
              if (hasContent) {
                const release = await acquireSend(item, group, part.key);
                if (!release) { complete = false; break; }
                const uploadStarted = Date.now(); metrics.qqUploads++;
                let uploadMeasured = false;
                try {
                  const action = legacyMessages?.length === 1 ? 'send_group_msg' : part.action || 'send_group_msg';
                  const params = action === 'send_group_forward_msg' ? { group_id: group, messages: legacyMessages || part.messages }
                    : { group_id: group, message: legacyMessages?.length === 1 ? legacyMessages[0].data.content : part.message };
                  await this.onebot(action, params, undefined, 120);
                } catch (error) {
                  metrics.lastQqUploadMs += Date.now() - uploadStarted; uploadMeasured = true;
                  metrics.qqUploadFailures++; uploadFailed = true; ensure();
                  groupFailure = onebotFailureInfo(error);
                  recordFailure(item, group, part.key, groupFailure, error);
                  if (error?.qqSessionInvalid || groupFailure.kind === 'auth') groupSessionInvalid = true;
                  release();
                  const messages = legacyMessages || part.messages;
                  const hasMedia = part.message?.some(segment => ['image', 'video', 'record'].includes(segment.type))
                    || messages?.some(node => node.data?.content?.some(segment => ['image', 'video', 'record'].includes(segment.type)));
                  if (groupFailure.kind === 'media_transfer' && hasMedia) {
                    complete = await sendTextFallback();
                    if (complete || (groupFailure && !groupSessionInvalid)) {
                      this.mutate(() => { item.textFallbackGroups ??= []; if (!item.textFallbackGroups.includes(group)) item.textFallbackGroups.push(group); });
                    }
                    if (complete) { groupFailure = null; groupMediaPending = false; }
                  } else complete = false;
                  break;
                }
                finally { release(); if (!uploadMeasured) metrics.lastQqUploadMs += Date.now() - uploadStarted; }
              }
              recordSuccess(item, group, part.key);
              if (this.state.entries.includes(entry) && entry.pending.includes(item)) this.mutate(() => {
                item.sentParts ??= {}; item.sentParts[group] ??= []; item.sentParts[group].push(part.key);
                if (complete && partIndex === parts.length - 1) { item.delivered.push(group); entry.sent++; }
              });
            }
            if (!complete) {
              if (!groupFailure && !groupMediaPending && deliveryHeld) continue;
              deliveryFailed = true;
              if (groupMediaPending) { mediaPending = true; deliveryFailures.push({ groupId: group, kind: 'media_pending', retcode: null }); }
              if (groupFailure) { qqFailed = true; deliveryFailures.push({ groupId: group, ...groupFailure }); }
              continue;
            }
            if (!item.textFallbackGroups?.includes(group)) deliveredNormally = true;
            if (!item.delivered.includes(group) && this.state.entries.includes(entry) && entry.pending.includes(item)) this.mutate(() => { item.delivered.push(group); entry.sent++; });
            this.log('success', '订阅更新已推送', { source: 'subscription', group, subscriptionId: entry.id, subscriptionName: entry.name });
            entry.healthDimensions.sending = { state: deliveredAsText ? 'degraded' : 'ok', stage: 'sending',
              warning: deliveredAsText ? textFallbackWarning : '', checkedAt: now };
            ensure();
          }
        } finally {
          if (prepared.cleanup) {
            if (uploadFailed) setTimeout(prepared.cleanup, 300000).unref();
            else prepared.cleanup();
          }
        }
      }
      ensure();
      if (mediaPending) this.mutate(() => {
        entry.healthDimensions.preparing = { state: 'error', stage: 'preparing', error: '部分媒体下载未完成',
          deliveryFailures: deliveryFailures.filter(failure => failure.kind === 'media_pending'), checkedAt: now };
      });
      if (deliveryHeld) this.mutate(() => {
        entry.healthDimensions ??= {};
        entry.healthDimensions.sending = { state: 'blocked', stage: 'sending', checkedAt: now };
        if (deliveryFailures.length) entry.deliveryFailures = deliveryFailures;
      });
      if (deliveryFailed && !runState?.qqOutage) {
        if (mediaPending && !qqFailed) stage = 'preparing';
        throw Object.assign(new Error('Subscription delivery incomplete'), { code: mediaPending && qqFailed ? 'SUBSCRIPTION_MIXED_DELIVERY' : mediaPending ? 'SUBSCRIPTION_MEDIA_PENDING' : 'QQ_DELIVERY' });
      }
      if (readError) { stage = 'reading'; throw readError; }
      ensure(); this.mutate(() => {
        entry.pending = entry.pending.filter(item => item.groups.some(g => !item.delivered.includes(g)));
        if (!deliveryHeld) entry.lastSuccessAt = now;
        entry.lastError = ''; entry.lastFailureStage = ''; entry.failures = 0;
        if (!deliveryHeld) entry.deliveryFailures = [];
        const staleFallback = Boolean(entry.lastDeliveryWarning && !entry.pending.length && entry.lastDeliveryWarningAt && this.now() - entry.lastDeliveryWarningAt >= 24 * 3600000);
        if ((deliveredNormally || staleFallback) && !deliveredAsText) {
          entry.lastDeliveryWarning = ''; entry.lastDeliveryWarningAt = null;
          entry.lastWarning = (entry.lastWarning || '').split('\n').filter(warning => warning !== textFallbackWarning).join('\n');
        }
        entry.nextCheckAt = this.now() + this.state.settings.intervalMinutes * 60000;
        if (!deliveryHeld && !entry.pending.length && !entry.healthDimensions?.sending?.state?.match(/^(error|blocked)$/)) {
          entry.healthDimensions.sending = { state: entry.lastDeliveryWarning ? 'degraded' : 'ok', stage: 'sending',
            warning: entry.lastDeliveryWarning || '', checkedAt: now };
        }
        if (!entry.pending.length && ['ok', 'degraded'].includes(entry.healthDimensions.preparing?.state)) {
          entry.healthDimensions.preparing.checkedAt = now;
        }
      });
      this.emitHealth(entry, legacyStage);
    } catch (error) {
      if (error.cancelled || controller.signal.aborted || revision !== this.revision) return;
      entry = this.state.entries.find(candidate => candidate.id === entry.id);
      if (!entry || !this.enabled(entry)) return;
      // Never persist raw responses, feed credentials or upstream error bodies.
      const message = error.code === 'SUBSCRIPTION_MEDIA_PENDING' ? '部分媒体下载未完成，未确认的内容保留，下次检查重试；已发送内容不会重复'
        : stage === 'preparing' ? '媒体准备失败，待推送项保留，下次检查重试'
        : stage === 'sending' ? error.code === 'SUBSCRIPTION_MIXED_DELIVERY' ? '部分媒体下载未完成，且部分 QQ 推送失败或未确认；待推送项保留，下次检查重试'
          : error.code === 'SUBSCRIPTION_MEDIA_PENDING' ? '部分媒体下载未完成，未确认的内容保留，下次检查重试；已发送内容不会重复' : 'QQ 推送失败或未确认，待推送项保留，下次检查重试' : readFailure(error, entry);
      this.mutate(() => {
        entry.pending = entry.pending.filter(item => item.groups.some(g => !item.delivered.includes(g)));
        entry.checkedAt = new Date(this.now()).toISOString(); entry.lastError = message; entry.lastFailureStage = stage; entry.failures++;
        entry.deliveryFailures = deliveryFailures;
        entry.healthDimensions ??= {};
        entry.healthDimensions[stage] = { ...entry.healthDimensions[stage], state: 'error', stage, error: message, checkedAt: entry.checkedAt,
          ...(stage === 'sending' ? { deliveryFailures: deliveryFailures.filter(failure => failure.kind !== 'media_pending') } : {}) };
        entry.nextCheckAt = this.now() + Math.min(360, this.state.settings.intervalMinutes * 2 ** Math.min(entry.failures - 1, 5)) * 60000;
        if (stage === 'sending' && deliveryFailures.some(failure => ['timeout', 'unknown_result'].includes(failure.kind))) {
          entry.uncertainRetryAt = Math.max(entry.uncertainRetryAt || 0, entry.nextCheckAt);
        }
      });
      const readChannels = entry.lastReadFailed ? entry.lastChannels : undefined;
      this.log('warn', message, { source: 'subscription', subscriptionId: entry.id, subscriptionName: entry.name,
        ...(readChannels?.length ? { readChannels } : {}) });
      this.emitHealth(entry, legacyStage);
    } finally { this.controllers.delete(controller); }
  }
  start(withAccountTask = task => task()) {
    if (this.timer || this.closed) return;
    const tick = () => {
      if (!this.busy && this.store.config.enabled && this.state.settings.enabled) {
        void withAccountTask(() => this.check()).catch(() => this.log('error', '订阅任务保存失败，请检查数据目录'));
      }
    };
    this.timer = setInterval(tick, 30000); this.timer.unref(); tick();
  }
  noteQqOffline() {
    if (this.state.awaitingQqLogin) return;
    this.cancel();
    this.mutate(() => { this.state.awaitingQqLogin = true; });
  }
  resumeAfterQqLogin() {
    if (!this.state.awaitingQqLogin) return;
    this.cancel();
    this.mutate(() => {
      this.state.awaitingQqLogin = false;
      this.state.qqLoginAt = this.now();
      for (const entry of this.state.entries) {
        entry.seen = [...new Set([...entry.seen, ...entry.pending.map(item => item.id)])].slice(-2000);
        entry.skippedHistorical = (entry.skippedHistorical || 0) + entry.pending.length;
        entry.pending = [];
        if (['rss', 'github', 'game'].includes(entry.type)) entry.loginBaselineChannels = [];
        entry.deliveryFailures = [];
        entry.uncertainRetryAt = 0;
        if (!entry.lastReadFailed) {
          entry.failures = 0; entry.lastFailureStage = ''; entry.lastError = '';
          entry.nextCheckAt = 0;
        }
        if (entry.healthDimensions) {
          delete entry.healthDimensions.sending;
          delete entry.healthDimensions.preparing;
        }
      }
    });
  }
  resetSendingBackoff() {
    return this.resetBackoff(entry => entry.pending.length > 0 && !entry.lastReadFailed
      && (entry.healthDimensions?.sending?.state === 'blocked' || entry.lastFailureStage === 'sending')
      && !deliveryFailuresFor(entry).some(f => ['timeout', 'unknown_result'].includes(f.kind))
      && !entry.pending.some(item => item.groups.some(group => !item.delivered.includes(group) && item.uncertainParts?.[group]?.length)));
  }
  resetSourceBackoff(type) {
    return this.resetBackoff(entry => entry.type === type && (entry.failures > 0 || entry.nextCheckAt > this.now()));
  }
  resetBackoff(predicate) {
    const now = this.now();
    let changed = false;
    this.mutate(() => {
      for (const entry of this.state.entries) {
        if (predicate(entry)) {
          entry.nextCheckAt = Math.min(entry.nextCheckAt || 0, now);
          changed = true;
        }
      }
    });
    return changed;
  }
  cancel() { this.revision++; for (const controller of this.controllers) controller.abort(); }
  close() { if (this.closed) return; this.closed = true; clearInterval(this.timer); this.cancel(); }
}
