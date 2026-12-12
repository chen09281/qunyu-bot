import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writePrivate } from './config.mjs';
import { quarantineCorruptFile } from './security.mjs';
import { douyinChannelResult, douyinLoginHint, douyinNeedsAuth, douyinReadChannel } from './subscriptions/douyin-source.mjs';

const clean = (value, limit = 500) => String(value || '').replace(/[\r\n]+/g, ' ').trim().slice(0, limit);
const safeError = error => {
  const code = String(error?.code || '').toUpperCase();
  if (['EAUTH', 'EAUTHEN'].includes(code) || error?.responseCode === 535) return 'SMTP 认证失败，请检查账号和授权码';
  if (['ESOCKET', 'ECONNECTION', 'ETIMEDOUT', 'ECONNREFUSED'].includes(code)) return 'SMTP 连接失败，请检查主机、端口、TLS 和网络';
  if (['EENVELOPE', 'EADDRESS'].includes(code)) return '发件人或收件邮箱不被 SMTP 服务接受';
  return '邮件发送失败，请检查 SMTP 配置和服务状态';
};
const deliveryKinds = {
  media_transfer: '媒体传输失败',
  auth: '认证失败',
  timeout: '请求超时',
  unknown_result: '发送结果未知',
  rejected: '发送被拒绝',
  media_pending: '媒体尚未就绪',
  unreachable: '连接不可达'
};
const safeGroupId = value => typeof value === 'string' && /^\d{5,20}$/.test(value) ? value : '未知群';
const safeRetcode = value => {
  const code = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : typeof value === 'string' ? value : '';
  return /^-?\d{1,10}$/.test(code) ? code : null;
};
const deliveryFailureLine = failure => {
  const groupId = safeGroupId(failure?.groupId);
  const kind = typeof failure?.kind === 'string' && Object.hasOwn(deliveryKinds, failure.kind) ? deliveryKinds[failure.kind] : '未知错误';
  const retcode = safeRetcode(failure?.retcode);
  return `失败群：${groupId}；错误类别：${kind}${retcode === null ? '' : `；retcode：${retcode}`}`;
};
const readChannelLine = item => {
  if (!['official', 'rsshub'].includes(item?.transport) || typeof item.ok !== 'boolean') return null;
  if (item.channel === 'douyin') return `读取线路：${douyinChannelResult(item)}`;
  if (['video', 'dynamic'].includes(item.channel)) return `读取线路：B 站${item.channel === 'video' ? '投稿' : '动态'} ${item.transport === 'rsshub' ? 'RSSHub' : '官方'}：${item.ok ? '正常' : `失败${item.statusCode ? `，HTTP ${item.statusCode}` : ''}${item.code ? `，${item.code}` : ''}`}`;
  return null;
};
const beijingTime = value => {
  const timestamp = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN;
  const date = new Date(timestamp + 8 * 3600000);
  return Number.isFinite(date.getTime()) ? `${date.toISOString().slice(0, 16).replace('T', ' ')}（北京时间）` : '时间未知';
};
const phases = ['reading', 'preparing', 'sending'];
const states = new Set(['ok', 'degraded', 'error', 'unknown', 'blocked']);
const phaseLabel = { reading: '来源读取', preparing: '媒体准备', sending: 'QQ 发送' };
const incidentKey = (id, phase, dimensional) => dimensional ? `${id}::${phase}` : id;
const sourceOf = key => key.split('::')[0];
const safeCategory = value => {
  if (typeof value !== 'string') return '';
  const text = value.toLowerCase();
  if (/timeout|超时/.test(text)) return '读取或发送超时';
  if (/w21|认证|登录|auth/.test(text)) return '身份验证失败';
  if (/503|502|504|上游/.test(text)) return '上游服务不可用';
  if (/网络|连接|econn|socket/.test(text)) return '网络连接失败';
  if (/媒体|图片|视频/.test(text)) return '媒体处理失败';
  return value ? '请求失败' : '';
};
const safeReadChannel = item => {
  if (item.channel === 'douyin') return douyinReadChannel(item.transport, item.ok ? null : item);
  const codes = ['UPSTREAM_HTTP', 'FEED_FORMAT', 'FEED_HTML', 'ETIMEDOUT', 'BILIBILI_READ_FAILED'];
  return { channel: item.channel, transport: item.transport, ok: item.ok === true,
    ...(codes.includes(item.code) ? { code: item.code } : {}),
    ...(Number.isInteger(item.statusCode) && item.statusCode >= 100 && item.statusCode <= 599 ? { statusCode: item.statusCode } : {}) };
};
const safeSnapshot = (source, dimension = source) => ({
  id: String(source.id), name: clean(source.name || source.id, 80), type: clean(source.type, 30),
  checkedAt: clean(source.checkedAt, 40), nextCheckAt: typeof source.nextCheckAt === 'number' ? source.nextCheckAt : clean(source.nextCheckAt, 40),
  state: states.has(dimension.state) ? dimension.state : 'unknown',
  stage: phases.includes(dimension.stage) ? dimension.stage : phases.includes(source.stage) ? source.stage : 'reading',
  // Never persist upstream response bodies, arbitrary error strings, cookies, or URLs.
  error: safeCategory(dimension.error), warning: safeCategory(dimension.warning),
  readChannels: Array.isArray(dimension.readChannels) ? dimension.readChannels
    .filter(item => ['douyin', 'video', 'dynamic'].includes(item?.channel) && ['official', 'rsshub'].includes(item.transport))
    .map(safeReadChannel) : [],
  deliveryFailures: Array.isArray(dimension.deliveryFailures) ? dimension.deliveryFailures.map(item => ({
    groupId: safeGroupId(item?.groupId), kind: Object.hasOwn(deliveryKinds, item?.kind) ? item.kind : 'rejected', retcode: safeRetcode(item?.retcode)
  })) : [],
  fallbacks: Array.isArray(dimension.fallbacks) ? dimension.fallbacks.map(() => '备用通道') : []
});
const signatureFor = snapshot => JSON.stringify({
  read: snapshot.readChannels.map(item => [item.channel, item.transport, item.ok, item.code, item.statusCode]).sort(),
  delivery: [...new Set(snapshot.deliveryFailures.map(item => `${item.kind}:${item.retcode ?? ''}`))].sort(),
  // Use a bounded category for generic errors; free text can contain secrets.
  category: snapshot.readChannels.length || snapshot.deliveryFailures.length ? '' : snapshot.error
});
export function smtpOptions(config) {
  return { host: config.smtpHost, port: config.smtpPort, secure: config.smtpSecure,
    ...(!config.smtpSecure ? { requireTLS: true } : {}),
    auth: { user: config.smtpUser, pass: config.smtpPassword },
    connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 15000,
    tls: { minVersion: 'TLSv1.2' } };
}
export class EmailAlerts {
  constructor(dataDir, store, { sendMail = null, transportFactory = null, now = Date.now, reminderMs = 6 * 3600000, aggregationMs = 120000 } = {}) {
    this.store = store; this.path = join(dataDir, 'email-alerts.json'); this.sendMail = sendMail;
    this.transportFactory = transportFactory || null;
    this.now = now; this.reminderMs = reminderMs; this.aggregationMs = aggregationMs;
    this.incidents = new Map(); this.lastAlerts = new Map(); this.pending = new Map(); this.epochs = new Map(); this.transports = new Set(); this.queue = []; this.timer = null; this.flushing = null;
    this.inFlightAlerts = new Set();
    this.testing = false; this.closed = false; this.lastAlertAt = null; this.lastAlertError = '';
    if (existsSync(this.path)) {
      try {
        const saved = JSON.parse(readFileSync(this.path, 'utf8'));
        if (![1, 2, 3].includes(saved?.version) || typeof saved.incidents !== 'object' || !saved.incidents || Array.isArray(saved.incidents)) throw new Error('邮件告警状态读取失败');
        this.incidents = new Map(Object.entries(saved.incidents).filter(([, item]) => item && typeof item === 'object').map(([key, item]) => [key, {
          ...item, failures: saved.version === 1 && item.notifiedAt ? 3 : Math.min(3, Number(item.failures) || 0), successes: Math.min(3, Number(item.successes) || 0)
        }]));
        this.lastAlerts = new Map(Object.entries(saved.version >= 2 ? saved.lastAlerts || {} : {}));
        for (const [key, item] of this.incidents) if (item.notifiedAt && !this.lastAlerts.has(sourceOf(key))) this.lastAlerts.set(sourceOf(key), item.notifiedAt);
        if (saved.version === 3 && Array.isArray(saved.queue)) this.queue = saved.queue.filter(item => item && typeof item === 'object' && ['alert', 'recovery'].includes(item.type) && typeof item.key === 'string' && item.snapshot?.id && Number.isFinite(item.dueAt));
        this.lastAlertAt = saved.lastAlertAt || null;
      } catch (error) {
        const backup = quarantineCorruptFile(this.path);
        console.error(`[email-alerts] email-alerts.json 已损坏，已隔离至 ${backup || this.path}: ${error.message}`);
        this.lastAlertError = '邮件告警状态文件损坏，已重置';
      }
    }
    this.arm();
  }
  status() { return { lastAlertAt: this.lastAlertAt, lastAlertError: this.lastAlertError, activeIncidents: new Set([...this.incidents].filter(([, item]) => item.notifiedAt).map(([key]) => sourceOf(key))).size, testing: this.testing }; }
  persist() {
    try { writePrivate(this.path, { version: 3, incidents: Object.fromEntries(this.incidents), lastAlerts: Object.fromEntries(this.lastAlerts), lastAlertAt: this.lastAlertAt, queue: this.queue }); }
    catch { this.lastAlertError = '邮件告警状态保存失败，请检查数据目录'; }
  }
  config(required = false) {
    const config = this.store.config;
    if (!required && !config.emailAlertsEnabled) return null;
    if (!config.smtpHost || !config.smtpUser || !config.smtpPassword || !config.emailAlertRecipient) {
      const error = new Error('请先完整保存 SMTP 主机、账号、授权码和收件邮箱'); error.status = 400; throw error;
    }
    return config;
  }
  async deliver(subject, text, required = false) {
    const config = this.config(required);
    if (!config || (this.closed && !required)) return false;
    if (this.sendMail) { await this.sendMail({ from: config.smtpUser, to: config.emailAlertRecipient, subject, text }); return true; }
    const transportFactory = this.transportFactory || (await import('nodemailer')).default.createTransport;
    const transport = transportFactory(smtpOptions(config)); this.transports.add(transport);
    try {
      if ((!required && !this.store.config.emailAlertsEnabled) || (this.closed && !required)) return false;
      await transport.sendMail({ from: config.smtpUser, to: config.emailAlertRecipient, subject, text }); return true;
    }
    finally { this.transports.delete(transport); transport.close(); }
  }
  async testEmail() {
    if (this.testing) throw Object.assign(new Error('测试邮件正在发送，请稍候'), { status: 429 });
    this.config(true); this.testing = true;
    try {
      await this.deliver('QQ Bot SMTP 测试邮件', `这是一封来自 QQ Bot 管理后台的测试邮件。\n发送时间：${new Date(this.now()).toISOString()}\n仅用于验证 SMTP 配置。`, true);
      return { ok: true, sentAt: new Date(this.now()).toISOString() };
    } catch (error) { throw Object.assign(new Error(safeError(error)), { status: 502 }); }
    finally { this.testing = false; }
  }
  async notify(key, type, snapshot, epoch) {
    try {
      if (this.closed || this.epochs.get(sourceOf(key)) !== epoch || !this.config()) return false;
      const recovery = type === 'recovery', name = clean(snapshot.name || snapshot.id, 80);
      const fallback = snapshot.fallbacks?.length > 0;
      const stage = { reading: '来源读取', preparing: '媒体准备', sending: 'QQ 发送' }[snapshot.stage] || '订阅检查';
      const subject = `QQ Bot ${recovery ? '恢复通知' : '异常告警'}：${name}`;
      const lines = [recovery
        ? fallback ? '连续三次检查成功，备用通道可用；主通道仍需检查。' : snapshot.state === 'degraded' ? '连续三次检查成功，订阅已恢复可用，但仍存在降级或警告。' : '连续三次检查成功，订阅通道已恢复正常。'
        : `${stage}连续异常，请检查。`, `来源：${name}`, `类型：${clean(snapshot.type, 30)}`, `检查时间：${clean(snapshot.checkedAt || new Date(this.now()).toISOString(), 40)}`];
      const hasDeliveryFailures = Array.isArray(snapshot.deliveryFailures) && snapshot.deliveryFailures.length > 0;
      const readChannels = Array.isArray(snapshot.readChannels) ? snapshot.readChannels : [];
      const readLines = readChannels.map(readChannelLine).filter(Boolean);
      if (!recovery) {
        lines.push(`阶段：${stage}`);
        lines.push(...readLines);
        if (readChannels.some(item => item?.channel === 'douyin' && douyinNeedsAuth(item))) lines.push(`提示：${douyinLoginHint}`);
        if (hasDeliveryFailures) {
          for (const failure of snapshot.deliveryFailures) lines.push(deliveryFailureLine(failure));
          if (snapshot.deliveryFailures.some(failure => failure?.kind === 'auth')) {
            lines.push('提示：检测到 QQ 登录凭据或 OneBot 鉴权失效（常见为 w21），请前往后台「QQ 连接」退出后重新扫码登录。');
          }
        } else if (snapshot.error && (snapshot.stage !== 'reading' || !readLines.length)) lines.push(`错误：${clean(snapshot.error)}`);
        if (snapshot.nextCheckAt) lines.push(`下次重试：${beijingTime(snapshot.nextCheckAt)}`);
      } else lines.push(...readLines);
      if (snapshot.warning && (recovery || !hasDeliveryFailures)) lines.push(`警告：${clean(snapshot.warning)}`);
      if (recovery && fallback && !readLines.length) lines.push(`备用通道：${snapshot.fallbacks.map(item => clean(item, 80)).join('、')}`);
      if (!await this.deliver(subject, lines.join('\n'))) return false;
      // A removed/replaced source (or a stopped instance) must not be resurrected
      // by SMTP completing later. A delivered mail cannot itself be cancelled.
      if (this.closed || this.epochs.get(sourceOf(key)) !== epoch) return false;
      this.lastAlertError = '';
      if (!recovery) {
        const notifiedAt = new Date(this.now()).toISOString(); this.lastAlertAt = notifiedAt;
        this.lastAlerts.set(sourceOf(key), notifiedAt);
        this.incidents.set(key, { ...this.incidents.get(key), notifiedAt });
      }
      else this.incidents.delete(key);
      this.persist(); return true;
    } catch (error) { this.lastAlertError = safeError(error); return false; }
  }
  enqueue(key, type, snapshot) {
    if (this.queue.some(item => item.key === key && item.type === type)) return;
    this.queue = this.queue.filter(item => item.key !== key);
    const safe = safeSnapshot(snapshot), signature = signatureFor(safe);
    const group = this.queue.find(item => item.type === type && item.snapshot.stage === safe.stage && item.snapshot.type === safe.type && item.signature === signature && item.dueAt > this.now());
    this.queue.push({ key, type, snapshot: safe, dueAt: group?.dueAt ?? this.now() + this.aggregationMs, signature });
    this.persist(); this.arm();
  }
  arm() {
    if (this.timer) clearTimeout(this.timer);
    if (this.closed || !this.queue.length) return;
    const delay = Math.max(0, Math.min(...this.queue.map(item => item.dueAt)) - this.now());
    this.timer = setTimeout(() => { this.timer = null; void this.flush(); }, delay);
    this.timer.unref?.();
  }
  async flush() {
    if (this.closed || this.flushing) return this.flushing;
    this.flushing = this.flushNext();
    try { await this.flushing; } finally { this.flushing = null; this.arm(); }
  }
  async flushNext() {
    if (!this.store.config.emailAlertsEnabled) {
      for (const item of this.queue) item.dueAt = Math.max(item.dueAt, this.now() + 60000);
      this.persist(); return;
    }
    const ready = this.queue.filter(item => item.dueAt <= this.now());
    const groups = new Map();
    for (const item of ready) {
      const signature = `${item.type}|${item.snapshot.stage}|${item.snapshot.type}|${item.signature}`;
      if (!groups.has(signature)) groups.set(signature, []);
      groups.get(signature).push(item);
    }
    for (const items of groups.values()) {
      const epochs = new Map(items.map(item => [item.key, this.epochs.get(sourceOf(item.key))]));
      const valid = items.filter(item => {
        const incident = this.incidents.get(item.key);
        if (item.type === 'alert') {
          const last = Date.parse(this.lastAlerts.get(sourceOf(item.key)));
          return incident?.failures >= 3 && !incident?.successes && !incident?.notifiedAt
            && !(Number.isFinite(last) && this.now() - last < this.reminderMs);
        }
        return incident?.notifiedAt && incident.successes >= 3;
      });
      // Keep claimed entries on disk until SMTP finishes. A process crash can
      // then resume them, while reset() can still invalidate an in-flight send.
      this.queue = this.queue.filter(item => !items.includes(item) || valid.includes(item));
      if (!valid.length) { this.persist(); continue; }
      // Deduplicate a source within each grouped mail, retaining all distinct sources.
      const unique = [...new Map(valid.map(item => [sourceOf(item.key), item])).values()];
      const first = unique[0], recovery = first.type === 'recovery';
      const platform = clean(first.snapshot.type, 30) || '订阅';
      const label = phaseLabel[first.snapshot.stage] || '订阅检查';
      const subject = `QQ Bot ${recovery ? '恢复通知' : '异常告警'}：${platform} · ${label}（${unique.length} 个来源）`;
      const lines = [recovery ? `${label}连续三次检查成功。` : `${label}连续异常，请检查。`, `类型：${platform}`, `来源数：${unique.length}`];
      for (const item of unique) {
        const s = item.snapshot;
        lines.push('', `来源：${clean(s.name || s.id, 80)}`, `检查时间：${beijingTime(s.checkedAt || this.now())}`);
        const primary = s.type === 'douyin' ? 'official' : 'rsshub';
        const primaryAvailable = s.readChannels.some(channel => channel.transport === primary && channel.ok);
        if (recovery) lines.push(s.state === 'degraded' || s.fallbacks.length
          ? `状态：降级可用${s.fallbacks.length ? primaryAvailable ? '，部分线路使用备用通道' : '，仅备用线路可用' : '，仍有警告'}` : '状态：正常');
        lines.push(...new Set(s.readChannels.map(readChannelLine).filter(Boolean)));
        if (s.readChannels.some(channel => douyinNeedsAuth(channel))) lines.push(`提示：${douyinLoginHint}`);
        lines.push(...new Set(s.deliveryFailures.map(deliveryFailureLine)));
        if (!s.readChannels.length && !s.deliveryFailures.length && s.error) lines.push(`错误：${clean(s.error)}`);
        if (s.warning) lines.push(`警告：${clean(s.warning)}`);
        if (!recovery && s.nextCheckAt) lines.push(`下次重试：${beijingTime(s.nextCheckAt)}`);
      }
      if (!recovery) for (const item of valid) this.inFlightAlerts.add(item.key);
      try {
        if (!await this.deliver(subject, lines.join('\n'))) {
          for (const item of valid) if (this.queue.includes(item) && this.epochs.get(sourceOf(item.key)) === epochs.get(item.key)) item.dueAt = this.now() + 60000;
          this.persist(); continue;
        }
        if (this.closed) return;
        const notifiedAt = new Date(this.now()).toISOString();
        let committed = false;
        for (const item of valid) {
          if (!this.queue.includes(item) || this.epochs.get(sourceOf(item.key)) !== epochs.get(item.key)) continue;
          const incident = this.incidents.get(item.key);
          if (!incident) continue;
          if (recovery && !(incident.notifiedAt && incident.successes >= 3)) {
            this.queue = this.queue.filter(candidate => candidate !== item);
            continue;
          }
          if (recovery) this.incidents.delete(item.key);
          else {
            this.incidents.set(item.key, { ...incident, notifiedAt });
            this.lastAlerts.set(sourceOf(item.key), notifiedAt);
          }
          this.queue = this.queue.filter(candidate => candidate !== item);
          committed = true;
        }
        if (!committed) continue;
        if (!recovery) this.lastAlertAt = notifiedAt;
        this.lastAlertError = '';
      } catch (error) {
        this.lastAlertError = safeError(error);
        for (const item of valid) if (this.queue.includes(item) && this.epochs.get(sourceOf(item.key)) === epochs.get(item.key)) item.dueAt = this.now() + 60000;
      } finally {
        if (!recovery) for (const item of valid) this.inFlightAlerts.delete(item.key);
      }
      this.persist();
    }
  }
  async observe(snapshot) {
    if (this.closed || !this.store.config.emailAlertsEnabled || !snapshot?.id) return;
    const key = String(snapshot.id), epoch = this.epochs.get(key);
    // Serialize the entire transition, including streak updates and SMTP, per source.
    const task = (this.pending.get(key) || Promise.resolve()).catch(() => {}).then(async () => {
      if (this.closed || !this.store.config.emailAlertsEnabled || this.epochs.get(key) !== epoch) return;
      if (snapshot.dimensions && typeof snapshot.dimensions === 'object') {
        // v1/v2 incidents had one counter per source. Attach it to the last
        // known phase when the first dimensional check arrives.
        if (this.incidents.has(key)) {
          const previous = this.incidents.get(key);
          const phase = phases.includes(snapshot.legacyStage) ? snapshot.legacyStage
            : phases.includes(previous.stage) ? previous.stage : null;
          this.incidents.delete(key);
          if (phase && snapshot.dimensions[phase]) this.incidents.set(incidentKey(key, phase, true), previous);
          this.persist();
        }
        for (const phase of phases) if (snapshot.dimensions[phase]) {
          const dimension = snapshot.dimensions[phase];
          await this.observeNext(incidentKey(key, phase, true), {
            id: key, name: snapshot.name, type: snapshot.type, checkedAt: snapshot.checkedAt, nextCheckAt: snapshot.nextCheckAt,
            ...dimension, stage: phase,
            readChannels: phase === 'reading' ? dimension.readChannels ?? snapshot.readChannels : dimension.readChannels,
            deliveryFailures: phase === 'sending' ? dimension.deliveryFailures ?? snapshot.deliveryFailures : dimension.deliveryFailures,
            fallbacks: phase === 'reading' ? dimension.fallbacks ?? snapshot.fallbacks : dimension.fallbacks
          }, epoch);
        }
      } else await this.observeNext(key, snapshot, epoch);
    });
    this.pending.set(key, task);
    try { await task; } finally { if (this.pending.get(key) === task) this.pending.delete(key); }
  }
  async observeNext(key, snapshot, epoch) {
    if (this.closed || !this.store.config.emailAlertsEnabled || this.epochs.get(sourceOf(key)) !== epoch) return;
    let incident = this.incidents.get(key);
    const checkedAt = Date.parse(snapshot.checkedAt);
    if (Number.isFinite(checkedAt) && incident?.checkedAt && checkedAt <= incident.checkedAt) return;
    const healthy = ['ok', 'degraded'].includes(snapshot.state);
    if (!healthy && snapshot.state !== 'error') {
      if (incident) { incident.failures = 0; incident.successes = 0; incident.checkedAt = Number.isFinite(checkedAt) ? checkedAt : null; this.persist(); }
      return;
    }
    if (healthy) {
      if (!incident) return;
      incident.failures = 0; incident.successes = Math.min(3, (incident.successes || 0) + 1);
      incident.checkedAt = Number.isFinite(checkedAt) ? checkedAt : null;
      if (!incident.notifiedAt && !this.inFlightAlerts.has(key)) this.incidents.delete(key);
      this.persist();
      if (incident.notifiedAt && incident.successes >= 3) {
        if (this.aggregationMs > 0 && key.includes('::')) this.enqueue(key, 'recovery', snapshot);
        else await this.notify(key, 'recovery', snapshot, epoch);
      }
      return;
    }
    incident = { ...incident, failures: Math.min(3, (incident?.failures || 0) + 1), successes: 0,
      checkedAt: Number.isFinite(checkedAt) ? checkedAt : null };
    this.incidents.set(key, incident); this.persist();
    if (incident.failures < 3 || incident.notifiedAt) return;
    const lastAlert = Date.parse(this.lastAlerts.get(sourceOf(key)));
    if (Number.isFinite(lastAlert) && this.now() - lastAlert < this.reminderMs) return;
    if (this.aggregationMs > 0 && key.includes('::')) this.enqueue(key, 'alert', snapshot);
    else await this.notify(key, 'alert', snapshot, epoch);
  }
  reset(id) {
    const key = String(id); this.epochs.set(key, (this.epochs.get(key) || 0) + 1);
    for (const incident of this.incidents.keys()) if (sourceOf(incident) === key) this.incidents.delete(incident);
    this.queue = this.queue.filter(item => sourceOf(item.key) !== key);
    this.lastAlerts.delete(key); this.persist(); this.arm();
  }
  close() {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    for (const transport of this.transports) { try { transport.close(); } catch {} }
    this.transports.clear();
  }
}
