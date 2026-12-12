import {reportEmail,createReportEmail} from './billing-report.mjs';
export {reportEmail} from './billing-report.mjs';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writePrivate } from './config.mjs';
import { beijingClock } from './token-usage.mjs';
import { quarantineCorruptFile } from './security.mjs';
import { toCny } from './api-billing.mjs';
import { smtpOptions } from './email-alerts.mjs';
import { buildOfflineLogExcerpt } from './qq-alert-logs.mjs';
const dateShift = (day, n) => new Date(Date.parse(day) + n * 86400000).toISOString().slice(0,10);
const REPORT_RETRY_BASE_MS = 5 * 60000;
const REPORT_RETRY_MAX_MS = 60 * 60000;
const REPORT_MAX_ATTEMPTS = 12;
const REPORT_RETRY_MAX_AGE_MS = 24 * 3600000;
const DEFAULT_RECOVERY_MAX_ATTEMPTS = 2;
const DEFAULT_RECOVERY_WINDOW_MS = 6 * 3600000;
const reportRetryDelay = attempts => Math.min(REPORT_RETRY_BASE_MS * (2 ** Math.max(0, attempts - 1)), REPORT_RETRY_MAX_MS);
const escHtml = value => String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
function normalizeRecoveryState(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    attempts: Array.isArray(src.attempts) ? src.attempts.filter(ts => Number.isFinite(ts)) : [],
    circuitOpen: Boolean(src.circuitOpen),
    circuitKind: src.circuitOpen ? src.circuitKind === 'budget' ? 'budget' : 'manual' : null,
    deliveryBlocked: src.deliveryBlocked === true,
    sendFaultAt: Number.isFinite(src.sendFaultAt) ? src.sendFaultAt : null,
    faultAccountId: /^\d{5,20}$/.test(String(src.faultAccountId || '')) ? String(src.faultAccountId) : null,
    faultAt: Number.isFinite(src.faultAt) ? src.faultAt : null,
    restoredAt: Number.isFinite(src.restoredAt) ? src.restoredAt : null,
    observedOfflineAt: Number.isFinite(src.observedOfflineAt) ? src.observedOfflineAt : null,
    faultKind: ['session_invalid', 'kicked', 'send_link', 'confirmed_offline', 'transport'].includes(src.faultKind) ? src.faultKind : null,
    generation: Number.isSafeInteger(src.generation) && src.generation >= 0 ? src.generation : 0,
    lastReason: typeof src.lastReason === 'string' ? src.lastReason.slice(0, 300) : '',
    lastAttemptAt: Number.isFinite(src.lastAttemptAt) ? src.lastAttemptAt : null
  };
}
function buildOfflineAlertHtml({ statusText, details, consoleUrl, hasQr, logExcerpt, emptyLogText }) {
  let safeUrl = '';
  try {
    const url = new URL(consoleUrl);
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) safeUrl = url.href;
  } catch { /* Show the location in the console when a link is unavailable. */ }
  const detailLines = details.filter(Boolean).map(line =>
    `<p style="margin:8px 0 0;color:#60492e;font-size:14px;line-height:1.65;overflow-wrap:anywhere;">${escHtml(line)}</p>`
  ).join('');
  const logWindow = escHtml(logExcerpt.window).replace(/（北京时间）$/, ' <span style="white-space:nowrap;">（北京时间）</span>');
  const logRows = logExcerpt.lines.map(line => `<tr>
    <td width="82" valign="top" style="padding:10px 0 10px 12px;border-top:1px solid #e3e9f3;color:#425779;font-family:Consolas,Menlo,monospace;font-size:12px;line-height:20px;white-space:nowrap;">${escHtml(line.slice(0, 8))}</td>
    <td valign="top" style="padding:10px 12px 10px 4px;border-top:1px solid #e3e9f3;color:#243652;font-size:13px;line-height:20px;overflow-wrap:anywhere;">${escHtml(line.slice(9))}</td>
  </tr>`).join('') || `<tr><td colspan="2" style="padding:12px;color:#496080;font-size:13px;">${escHtml(emptyLogText)}</td></tr>`;
  const qrBlock = hasQr
    ? `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin-top:18px;border:1px solid #dce5f2;border-radius:10px;background:#f8faff;">
        <tr><td align="center" style="padding:16px;">
          <p style="margin:0 0 12px;color:#243652;font-weight:700;font-size:14px;">使用手机 QQ 扫码并确认登录</p>
          <img src="cid:qq-login-qr" alt="QQ 登录二维码" width="200" height="200" style="display:block;width:200px;max-width:100%;height:auto;background:#ffffff;border:1px solid #dce5f2;">
          <p style="margin:10px 0 0;color:#496080;font-size:12px;line-height:1.6;">二维码约 2 分钟内有效，过期后请在后台刷新。</p>
        </td></tr>
      </table>`
    : '';
  const linkBlock = safeUrl
    ? `<table role="presentation" cellspacing="0" cellpadding="0" style="margin-top:16px;"><tr><td bgcolor="#355899" style="border-radius:8px;">
        <a href="${escHtml(safeUrl)}" style="display:inline-block;padding:12px 17px;color:#ffffff;text-decoration:none;font-size:14px;font-weight:700;">打开管理后台「QQ 连接」</a>
      </td></tr></table>`
    : `<p style="margin:16px 0 0;color:#496080;font-size:13px;line-height:1.6;">在管理后台打开「QQ 连接」检查账号状态。</p>`;
  return `<!doctype html>
  <html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
  <body style="margin:0;background:#edf1f8;font-family:-apple-system,BlinkMacSystemFont,'PingFang SC','Microsoft YaHei',sans-serif;">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" bgcolor="#edf1f8">
      <tr><td align="center" style="padding:24px 12px;">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" bgcolor="#ffffff" style="max-width:600px;border:1px solid #dce5f2;border-radius:14px;">
          <tr><td bgcolor="#26395d" style="padding:22px;border-radius:13px 13px 0 0;border-top:4px solid #e6aa55;">
            <p style="margin:0 0 6px;color:#d6e3f9;font-size:13px;font-weight:600;">群屿 · 运维告警</p>
            <h1 style="margin:0;color:#ffffff;font-size:24px;line-height:1.3;">QQ 连接异常</h1>
          </td></tr>
          <tr><td style="padding:20px 20px 24px;">
            <table role="presentation" width="100%" cellspacing="0" cellpadding="0" bgcolor="#fff4df" style="border-left:4px solid #cf801e;border-radius:6px;">
              <tr><td style="padding:12px 14px;">
                <p style="margin:0 0 4px;color:#805315;font-size:12px;font-weight:700;">当前状态</p>
                <h2 style="margin:0;color:#5b330a;font-size:18px;line-height:1.45;">${escHtml(statusText)}</h2>
                ${detailLines}
              </td></tr>
            </table>
            ${linkBlock}
            ${qrBlock}
            <h2 style="margin:24px 0 4px;color:#243652;font-size:16px;">${escHtml(logExcerpt.title)}</h2>
            <p style="margin:0 0 10px;color:#496080;font-size:12px;line-height:1.55;">${logWindow}</p>
            <table role="presentation" width="100%" cellspacing="0" cellpadding="0" bgcolor="#f4f7fc" style="border:1px solid #dce5f2;border-radius:8px;">${logRows}</table>
          </td></tr>
        </table>
      </td></tr>
    </table>
  </body></html>`;
}
function parseWeeklyWindow(key) {
  const match = /^weekly:(\d{4}-\d{2}-\d{2})$/.exec(String(key || ''));
  if (!match) return null;
  const day = match[1], parsed = Date.parse(`${day}T00:00:00Z`);
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString().slice(0, 10) !== day) return null;
  return { key, start: dateShift(day, -7), end: dateShift(day, -1) };
}
function nextReportRetryAt(now, firstAttemptAt, attempts) {
  if (attempts >= REPORT_MAX_ATTEMPTS) return null;
  const candidate = now + reportRetryDelay(attempts);
  return candidate - firstAttemptAt <= REPORT_RETRY_MAX_AGE_MS ? candidate : null;
}
export function reportWindow(now, config) {
  const clock = beijingClock(now), time = config.billReportTime || '08:00';
  const target = Date.parse(`${clock.day}T${time}:00+08:00`);
  if (now < target || now - target > 15 * 60000) return null;
  if ( new Date(`${clock.day}T00:00:00Z`).getUTCDay() !== 1) return null;
  return { key: `weekly:${clock.day}`, start: dateShift(clock.day, -7), end: dateShift(clock.day,-1) };
}
export function billSummary(meter, window) {
  const snapshot=meter.status({start:window.start,end:window.end,detailed:true});
  const channels=new Map(),series=[],models=new Map(),details={input:0,output:0,cached:0,unknown:0};
  let cost=0,tokens=0,calls=0;
  for(const day of [...snapshot.byDay].sort((a,b)=>a.day.localeCompare(b.day))) {
    const point={day:day.day,calls:0,tokens:0,uncached:0,cached:0,output:0,unknown:0};
    for(const row of day.models) {
      if(window.provider && row.provider!==window.provider)continue;
      const c=channels.get(row.provider)||{provider:row.provider,cost:0,tokens:0,calls:0};
      c.cost+=toCny(row.cost,row.currency);c.tokens+=row.totalTokens;c.calls+=row.calls;channels.set(row.provider,c);
      models.set(row.model,(models.get(row.model)||0)+row.totalTokens);
      point.calls+=row.calls;point.tokens+=row.totalTokens;
      point.cached+=row.cachedTokens||0;point.uncached+=Math.max(0,(row.promptTokens||0)-(row.cachedTokens||0));point.output+=row.completionTokens||0;point.unknown+=row.unknownBreakdownTokens||0;
    }
    if((!window.provider || window.provider==='deepseek') && day.toolCalls) {
      const c=channels.get('deepseek')||{provider:'deepseek',cost:0,tokens:0,calls:0};c.cost+=day.toolCost;c.calls+=day.toolCalls;channels.set('deepseek',c);point.calls+=day.toolCalls;
    }
    series.push(point);details.input+=point.cached+point.uncached;details.cached+=point.cached;details.output+=point.output;details.unknown+=point.unknown;
  }
  for(const c of channels.values()){cost+=c.cost;tokens+=c.tokens;calls+=c.calls;}
  const calibratedAt=Object.entries(meter.state?.apiBilling||{}).filter(([provider])=>!window.provider||provider===window.provider).map(([,row])=>row.at).filter(Boolean).sort().at(-1)||null;
  return {cost,tokens,calls,top:[...models].sort((a,b)=>b[1]-a[1])[0]?.[0]||'暂无',...window,channels:[...channels.values()].sort((a,b)=>b.cost-a.cost),series,details,updatedAt:snapshot.updatedAt,calibratedAt};
}
export function manualWindow(now,period,filters={}) {
  if(!['week','last-week','custom'].includes(period))throw Object.assign(Error('账单周期无效'),{status:400});
  if(filters.provider && !['deepseek','openai','kimi','anthropic','unknown'].includes(filters.provider))throw Object.assign(Error('API 渠道无效'),{status:400});
  const day=beijingClock(now).day,dow=new Date(day+'T00:00:00Z').getUTCDay()||7,monday=dateShift(day,1-dow);
  let window=period==='week'?{start:monday,end:day}:{start:dateShift(monday,-7),end:dateShift(monday,-1)};
  if(period==='custom') {
    const {start,end}=filters;
    for(const date of [start,end])if(typeof date!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(date)||!Number.isFinite(Date.parse(date))||new Date(date).toISOString().slice(0,10)!==date)throw Object.assign(Error('请选择有效的开始和结束日期'),{status:400});
    if(start>end||end>day||Date.parse(end)-Date.parse(start)>92*86400000)throw Object.assign(Error('日期需按先后排列、不晚于今天且最多 93 天'),{status:400});
    window={start,end};
  }
  return {...window,...(filters.provider?{provider:filters.provider}:{})};
}
export class Operations {
  constructor(dataDir, store, bot, napcat, meter, {
    now = Date.now,
    sendMail,
    renderChart,
    renderQr,
    onOnline,
    onDeliveryVerify,
    onQqOffline, onQqAvailable,
    autoRecovery = process.env.NAPCAT_AUTO_RECOVERY !== 'false',
    recoveryMaxAttempts = DEFAULT_RECOVERY_MAX_ATTEMPTS,
    recoveryWindowMs = DEFAULT_RECOVERY_WINDOW_MS,
    qrRetryAttempts = 2,
    qrRetryDelayMs = 1500
  } = {}) {
    Object.assign(this, { store, bot, napcat, meter, now, renderChart, onOnline, onDeliveryVerify, onQqOffline, onQqAvailable, autoRecovery, recoveryMaxAttempts, recoveryWindowMs, qrRetryAttempts, qrRetryDelayMs });
    this.deliveryAccountId = '';
    this.lastOnlineAccountId = '';
    this.path = join(dataDir, 'operations.json');
    this.state = { reports: {}, recovery: normalizeRecoveryState(null) };
    if (existsSync(this.path)) {
      try { this.state = JSON.parse(readFileSync(this.path, 'utf8')) || { reports: {} }; }
      catch (error) {
        const backup = quarantineCorruptFile(this.path);
        console.error(`[operations] operations.json 已损坏，已隔离至 ${backup || this.path}: ${error.message}`);
      }
    }
    this.state.reports ||= {};
    this.state.recovery = normalizeRecoveryState(this.state.recovery);
    this.failures = 0; this.confirmedOfflineStreak = 0; this.closed = false; this.busy = false; this.pendingImmediateOffline = null; this.transports = new Set(); this.lastAlertError = '';
    this.normalizeReports();
    this.renderQr = renderQr || (async url => {
      const { default: QRCode } = await import('qrcode');
      return QRCode.toBuffer(url, { type: 'png', width: 320, margin: 2 });
    });
    this.sendMail = sendMail || (async (config, subject, text, html, attachments) => {
      const { default: nodemailer } = await import('nodemailer');
      const transport = nodemailer.createTransport(smtpOptions(config));
      this.transports.add(transport);
      let timer;
      try {
        await Promise.race([
          transport.sendMail({ from: config.smtpUser, to: config.emailAlertRecipient, subject, text, html, attachments }),
          new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('SMTP 发送总超时'), { code: 'ETIMEDOUT' })), 30000); timer.unref?.(); })
        ]);
      } finally {
        clearTimeout(timer);
        this.transports.delete(transport);
        transport.close();
      }
    });
  }
  save(){writePrivate(this.path,this.state);}
  status(){
    const now = this.now();
    const rec = normalizeRecoveryState(this.state.recovery);
    const attemptsInWindow = rec.attempts.filter(ts => now - ts >= 0 && now - ts < this.recoveryWindowMs).length;
    return {
      lastAlert:this.state.lastAlert||null,
      lastAlertError:this.lastAlertError,
      reports:this.state.reports,
      busy:this.busy,
      manualSending:Boolean(this.manualSending),
      lastManualReport:this.state.lastManualReport||null,
      recovery:{ attemptsInWindow, maxAttempts: this.recoveryMaxAttempts, circuitOpen: rec.circuitOpen, circuitKind: rec.circuitKind,
        sendFaultAt: rec.sendFaultAt, faultAt: rec.faultAt, restoredAt: rec.restoredAt, faultKind: rec.faultKind,
        faultAccountId: rec.faultAccountId, deliveryState: this.qqDeliveryState(),
        lastReason: rec.lastReason, lastAttemptAt: rec.lastAttemptAt }
    };
  }
  qqDeliveryState(){
    const recovery = this.state.recovery;
    if (!recovery.deliveryBlocked && recovery.circuitKind !== 'manual') return 'ready';
    return this.deliveryAccountId ? 'verify' : 'blocked';
  }
  describeConnection(rawStatus){
    const rec = normalizeRecoveryState(this.state.recovery);
    const recovery = this.status().recovery;
    if (!rec.circuitOpen && !rec.deliveryBlocked && rec.sendFaultAt === null) return { ...rawStatus, recovery };
    if (rawStatus?.qq?.state !== 'online') return { ...rawStatus, recovery };
    const label = rec.circuitOpen ? 'OneBot 在线，等待实际发送确认' : 'QQ 发送故障待实际发送确认';
    return { ...rawStatus, qq: { ...rawStatus.qq, state: 'offline', label,
      detail: [label, rawStatus.qq.detail].filter(Boolean).join('；') }, recovery };
  }
  async sendReport(period = 'last-week', filters = {}) {
    const window=manualWindow(this.now(),period,filters);
    if (this.closed || this.busy) throw Object.assign(Error('通知任务正在处理，请稍后重试'), {status:409});
    const c={...this.store.config};
    if (!c.smtpHost || !c.smtpUser || !c.smtpPassword || !c.emailAlertRecipient) throw Object.assign(Error('请先保存完整邮箱和 SMTP 配置'), {status:400});
    if (this.state.lastManualAttempt && this.now()-this.state.lastManualAttempt < 30000) throw Object.assign(Error('请等待 30 秒后再次发送'), {status:429});
    this.busy=true; this.manualSending=true;
    try {
      this.state.lastManualAttempt=this.now(); this.save();
      const mail=await createReportEmail(billSummary(this.meter,window),{renderChart:this.renderChart});
      this.state.lastManualReport={...window,recipient:c.emailAlertRecipient,status:'sending',at:new Date(this.now()).toISOString()};this.save();
      await this.sendMail(c,mail.subject,mail.text,mail.html,mail.attachments);
      this.state.lastManualReport.status='sent';this.save();
      return {...this.state.lastManualReport};
    } catch(error) {
      if(this.state.lastManualReport?.status==='sending'){this.state.lastManualReport.status='failed';this.save();}
      this.bot.log('warn','手动账单邮件发送失败，请检查 SMTP 配置');
      throw Object.assign(Error('账单邮件发送失败，请检查 SMTP 配置或邮箱服务状态'), {status:502});
    } finally {this.busy=false;this.manualSending=false;}
  }
  /** Recover interrupted sends and backfill retry metadata on loaded weekly report records. */
  normalizeReports(){
    const now = this.now(), next = {};
    let dirty = false;
    for (const [key, row] of Object.entries(this.state.reports || {})) {
      if (!row || typeof row !== 'object') { dirty = true; continue; }
      const fallback = parseWeeklyWindow(key);
      const start = row.start || fallback?.start;
      const end = row.end || fallback?.end;
      if (row.status === 'sent') {
        const cleaned = { ...(start ? { start } : {}), ...(end ? { end } : {}), ...row, status: 'sent' };
        delete cleaned.nextRetryAt;
        next[key] = cleaned;
        if ('nextRetryAt' in row || (start && !row.start) || (end && !row.end)) dirty = true;
        continue;
      }
      if (row.status === 'sending' || (row.status === 'failed' && !Number.isInteger(row.attempts))) {
        const attempts = Number.isInteger(row.attempts) && row.attempts >= 0 ? row.attempts : 1;
        const at = Number.isFinite(row.at) ? row.at : now;
        const firstAttemptAt = Number.isFinite(row.firstAttemptAt) ? row.firstAttemptAt : at;
        const retryAt = nextReportRetryAt(at, firstAttemptAt, attempts);
        next[key] = {
          ...(start ? { start } : {}), ...(end ? { end } : {}),
          at, firstAttemptAt, status: 'failed', attempts,
          ...(retryAt ? { nextRetryAt: retryAt } : {})
        };
        dirty = true;
        continue;
      }
      next[key] = row;
    }
    this.state.reports = next;
    if (dirty) this.save();
  }
  canRetryReport(record, now){
    if (!record || record.status !== 'failed') return false;
    const attempts = Number.isInteger(record.attempts) ? record.attempts : 1;
    const firstAttemptAt = Number.isFinite(record.firstAttemptAt) ? record.firstAttemptAt : (Number.isFinite(record.at) ? record.at : now);
    if (attempts >= REPORT_MAX_ATTEMPTS) return false;
    if (now - firstAttemptAt > REPORT_RETRY_MAX_AGE_MS) return false;
    return Number.isFinite(record.nextRetryAt) && now >= record.nextRetryAt;
  }
  reportTarget(now, config){
    const current = reportWindow(now, config);
    if (current) {
      const record = this.state.reports[current.key];
      if (!record) return current;
      return this.canRetryReport(record, now) ? current : null;
    }
    for (const [key, record] of Object.entries(this.state.reports).reverse()) {
      if (!this.canRetryReport(record, now)) continue;
      const fallback = parseWeeklyWindow(key);
      const start = record.start || fallback?.start;
      const end = record.end || fallback?.end;
      if (start && end) return { key, start, end };
    }
    return null;
  }
  async sendScheduledReport(c){
    const now = this.now(), window = this.reportTarget(now, c);
    if (!window) return;
    const previous = this.state.reports[window.key] ? { ...this.state.reports[window.key] } : null;
    const firstAttemptAt = Number.isFinite(previous?.firstAttemptAt) ? previous.firstAttemptAt : (Number.isFinite(previous?.at) ? previous.at : now);
    const attempts = (Number.isInteger(previous?.attempts) && previous.attempts >= 0 ? previous.attempts : 0) + 1;
    this.state.reports[window.key] = { start: window.start, end: window.end, at: now, firstAttemptAt, status: 'sending', attempts };
    this.state.reports = Object.fromEntries(Object.entries(this.state.reports).slice(-40));
    this.save();
    try {
      const mail = await createReportEmail(billSummary(this.meter, window), { renderChart: this.renderChart });
      if (this.closed) {
        this.state.reports[window.key] = {
          start: window.start, end: window.end, at: now, firstAttemptAt,
          status: 'failed', attempts: previous?.attempts || 0, nextRetryAt: now
        };
        this.save();
        return;
      }
      await this.sendMail(c, mail.subject, mail.text, mail.html, mail.attachments);
      this.state.reports[window.key] = { start: window.start, end: window.end, at: this.now(), firstAttemptAt, status: 'sent', attempts };
    } catch {
      const failedAt = this.now();
      const retryAt = nextReportRetryAt(failedAt, firstAttemptAt, attempts);
      this.state.reports[window.key] = {
        start: window.start, end: window.end, at: failedAt, firstAttemptAt, status: 'failed', attempts,
        ...(retryAt ? { nextRetryAt: retryAt } : {})
      };
      this.bot.log('warn', retryAt
        ? `每周账单邮件发送失败（第 ${attempts} 次），将在 ${Math.max(1, Math.round((retryAt - failedAt) / 60000))} 分钟后重试，请检查 SMTP 配置`
        : '每周账单邮件多次发送失败，已停止自动重试，请检查 SMTP 配置');
    }
    this.save();
  }
  async tick(){
    if(this.closed||this.busy)return;this.busy=true;
    try {
      const c={...this.store.config};
      if(typeof this.napcat?.status === 'function') {
        await this.checkOffline(c);
      }
      if(c.billReportEnabled && c.smtpHost && c.smtpUser && c.smtpPassword && c.emailAlertRecipient) {
        await this.sendScheduledReport(c);
      }
    } finally {
      this.busy=false;
      this.drainPendingImmediateOffline();
    }
  }
  drainPendingImmediateOffline(){
    if (this.closed || this.busy || !this.pendingImmediateOffline) return;
    const queued = this.pendingImmediateOffline;
    this.pendingImmediateOffline = null;
    this.notifyImmediateOffline(queued.detail, queued.logExcerpt).catch(() => this.bot?.log?.('warn', '实时离线处理任务执行失败'));
  }
  async notifyImmediateOffline(detail = {}, logExcerpt = null){
    if (this.closed || typeof this.napcat?.status !== 'function') return;
    logExcerpt ??= buildOfflineLogExcerpt(this.bot?.logs, this.now());
    const kind = detail?.kind;
    if (['session_invalid', 'kicked', 'lifecycle_offline'].includes(kind)) this.onQqOffline?.();
    if (['session_invalid', 'kicked', 'send_link'].includes(kind)) {
      this.deliveryAccountId = '';
      const recovery = this.state.recovery = normalizeRecoveryState(this.state.recovery);
      const reportedId = String(detail.accountId || this.lastOnlineAccountId || this.bot?.selfId || '');
      const faultAccountId = /^\d{5,20}$/.test(reportedId) ? reportedId : null;
      recovery.faultAccountId ??= faultAccountId;
      if (recovery.sendFaultAt === null && !recovery.circuitOpen) {
        recovery.faultAt = this.now();
        recovery.restoredAt = null;
      }
      recovery.faultKind = kind; recovery.generation++;
      if (kind === 'send_link') recovery.sendFaultAt ??= this.now();
      else { recovery.circuitOpen = true; recovery.circuitKind = 'manual'; recovery.observedOfflineAt = null;
        recovery.lastReason = 'QQ 登录态失效，等待人工重新授权'; }
      this.save();
    }
    if (this.busy) {
      this.pendingImmediateOffline = { detail, logExcerpt };
      return;
    }
    this.busy = true;
    try {
      const c = { ...this.store.config };
      await this.checkOffline(c, { immediate: true, offlineDetail: detail, logExcerpt });
    } finally {
      this.busy = false;
      this.drainPendingImmediateOffline();
    }
  }
  async notifySessionVerified(detail = {}){
    if (this.closed) return;
    const recovery = this.state.recovery = normalizeRecoveryState(this.state.recovery);
    if (recovery.sendFaultAt === null && !recovery.circuitOpen && !recovery.deliveryBlocked) return;
    if (detail.kind !== 'send_success' || !Number.isFinite(detail.at)
      || detail.at < Math.max(recovery.faultAt || 0, recovery.sendFaultAt || 0)) return;
    const suppliedId = detail.accountId == null ? '' : String(detail.accountId);
    if (suppliedId && !/^\d{5,20}$/.test(suppliedId)) return;
    let probe; try { probe = await this.napcat.status(true); } catch { return; }
    if (this.closed || probe.qq?.state !== 'online' || probe.onebot?.reachable !== true || probe.onebot?.online !== true
      || probe.account?.fromOnebot !== true || probe.qq?.sessionExpired || probe.webhook?.unhealthy) return;
    const actualId = String(probe.account.userId || '');
    if (!/^\d{5,20}$/.test(actualId) || (suppliedId && suppliedId !== actualId)) return;
    const current = normalizeRecoveryState(this.state.recovery);
    if (current.generation !== recovery.generation
      || detail.at < Math.max(current.faultAt || 0, current.sendFaultAt || 0)) return;
    const switchedAccount = Boolean(current.faultAccountId && current.faultAccountId !== actualId);
    if (current.sendFaultAt !== null || current.circuitOpen || current.deliveryBlocked) {
      this.onQqAvailable?.();
      this.lastOnlineAccountId = actualId;
      this.deliveryAccountId = actualId;
      this.state.recovery = { ...normalizeRecoveryState(null), attempts: switchedAccount ? [] : current.attempts, faultAt: current.faultAt,
        faultKind: current.faultKind, generation: current.generation, restoredAt: this.now() };
      this.failures = 0; this.confirmedOfflineStreak = 0; this.state.alerted = false; this.lastAlertError = ''; this.save(); this.onOnline?.();
    }
  }
  async checkOffline(c, { immediate = false, offlineDetail = null, logExcerpt = null } = {}){
    logExcerpt ??= buildOfflineLogExcerpt(this.bot?.logs, this.now());
    const { generation, restoredAt } = this.state.recovery;
    let status;try{status=await this.napcat.status(true);}catch{status={qq:{state:'unknown'}};}
    if (this.closed || this.state.recovery.generation !== generation || this.state.recovery.restoredAt !== restoredAt) return;
    const previousDeliveryState = this.qqDeliveryState();
    const onebotDown = Boolean(status.onebot && status.onebot.reachable === false);
    const webhookDown = Boolean(status.webhook?.unhealthy);
    const healthy = status.qq?.state==='online' && status.onebot?.reachable===true && status.onebot?.online===true
      && status.account?.fromOnebot===true && !status.qq?.sessionExpired && !webhookDown;
    const confirmedOffline = status.qq?.confirmedOffline === true;
    this.confirmedOfflineStreak = confirmedOffline ? this.confirmedOfflineStreak + (immediate ? 0 : 1) : 0;
    const recovery = this.state.recovery = normalizeRecoveryState(this.state.recovery);
    const onebotId = status.account?.fromOnebot ? String(status.account.userId || '') : '';
    if (healthy && /^\d{5,20}$/.test(onebotId)) this.lastOnlineAccountId = onebotId;
    if (status.qq?.requiresManualRecovery === true && !recovery.circuitOpen) {
      recovery.circuitOpen = true; recovery.circuitKind = 'manual'; recovery.faultAt = this.now();
      recovery.restoredAt = null;
      recovery.faultKind = 'session_invalid'; recovery.generation++;
      const fallbackId = String(this.lastOnlineAccountId || this.bot?.selfId || '');
      recovery.faultAccountId ??= /^\d{5,20}$/.test(onebotId) ? onebotId
        : /^\d{5,20}$/.test(fallbackId) ? fallbackId : null;
      recovery.lastReason = 'QQ 登录态需人工重新授权'; this.save();
    }
    if (confirmedOffline && recovery.observedOfflineAt === null) { recovery.observedOfflineAt = this.now(); this.save(); }
    if (!healthy && (recovery.faultAt === null || recovery.restoredAt !== null)) {
      recovery.faultAt = this.now(); recovery.restoredAt = null;
      recovery.faultKind = confirmedOffline ? 'confirmed_offline' : 'transport'; recovery.generation++; this.save();
    }
    const outboundUnavailable = confirmedOffline || status.onebot?.online === false ||
      (onebotDown && ['unreachable', 'auth', 'network'].includes(status.onebot?.errorKind));
    if (outboundUnavailable && !recovery.deliveryBlocked) {
      recovery.deliveryBlocked = true;
      const lastKnownId = onebotId || String(this.deliveryAccountId || this.lastOnlineAccountId || this.bot?.selfId || '');
      recovery.faultAccountId ??= /^\d{5,20}$/.test(lastKnownId) ? lastKnownId : null;
      this.save();
    }
    const switchedAccount = Boolean(healthy && /^\d{5,20}$/.test(onebotId) && recovery.faultAccountId && onebotId !== recovery.faultAccountId);
    // An expired session may still report online. After an observed outage, permit one
    // actual delivery through to verify the same account rather than trusting the flag.
    this.deliveryAccountId = !outboundUnavailable && !webhookDown && status.onebot?.reachable === true && status.onebot?.online === true &&
      /^\d{5,20}$/.test(onebotId) && (!status.qq?.sessionExpired || recovery.deliveryBlocked) ? onebotId : '';
    if (outboundUnavailable || (status.qq?.requiresManualRecovery && !this.deliveryAccountId)) this.onQqOffline?.();
    else if (healthy || this.qqDeliveryState() === 'verify') this.onQqAvailable?.();
    if (!switchedAccount && previousDeliveryState === 'blocked' && this.qqDeliveryState() === 'verify') this.onDeliveryVerify?.();
    const pendingVerification = !switchedAccount && (recovery.deliveryBlocked || recovery.sendFaultAt !== null || recovery.circuitKind === 'manual');
    if(healthy && !pendingVerification){
      const recovered = this.failures > 0 || this.state.alerted || recovery.circuitOpen || recovery.deliveryBlocked || recovery.sendFaultAt !== null
        || switchedAccount || (recovery.faultAt !== null && recovery.restoredAt === null);
      this.failures=0;this.confirmedOfflineStreak=0;this.lastAlertError='';
      if (recovered) {
        this.state.recovery = { ...normalizeRecoveryState(null), attempts: switchedAccount ? [] : recovery.attempts, faultAt: recovery.faultAt,
          faultKind: recovery.faultKind, generation: recovery.generation, restoredAt: this.now() };
        this.state.alerted = false;
        this.save();
        this.onOnline?.();
      }
      return;
    }
    if(status.webui?.configured===false&&!status.onebot?.reachable&&!status.onebot?.wsEverConnected)return;
    this.failures = immediate && ['session_invalid', 'kicked', 'send_link'].includes(offlineDetail?.kind) ? Math.max(this.failures + 1, 3) : this.failures + 1;
    if(this.failures<3)return;
    let recoveryOutcome = null;
    if (this.autoRecovery && confirmedOffline && this.confirmedOfflineStreak >= 3 && (!recovery.circuitOpen || recovery.circuitKind === 'budget') && recovery.sendFaultAt === null
      && typeof this.napcat?.attemptAutoRecovery === 'function' && !status.qq.sessionExpired) {
      this.state.recovery = normalizeRecoveryState(this.state.recovery);
      try {
        recoveryOutcome = await this.napcat.attemptAutoRecovery({
          maxAttempts: this.recoveryMaxAttempts,
          windowMs: this.recoveryWindowMs,
          state: this.state.recovery,
          saveState: () => this.save(),
          reason: offlineDetail?.reason || ''
        });
      } catch {
        recoveryOutcome = { attempted: false, recovered: false, circuitOpen: true, circuitKind: 'manual', reason: '受控自动恢复调用异常，已熔断转人工扫码' };
      }
      if (this.closed) return;
      if (recoveryOutcome?.circuitOpen) { this.state.recovery.circuitOpen = true;
        this.state.recovery.circuitKind = recoveryOutcome.circuitKind === 'budget' ? 'budget' : 'manual'; this.save(); }
      if (recoveryOutcome?.recovered) {
        this.failures = 0;
        this.lastAlertError = '';
        if (!this.state.recovery.deliveryBlocked) {
          if (this.state.alerted) { this.state.alerted = false; this.save(); }
          this.onOnline?.();
        }
        return;
      }
    }
    if (!c.emailAlertsEnabled || this.state.alerted || this.now()-(this.state.lastAttempt||0)<300000) return;
    this.state.lastAttempt=this.now();this.save();
    const consoleUrl = c.consolePublicUrl ? `${c.consolePublicUrl}/#connection` : '';
    const link = consoleUrl || '请打开后台“QQ 连接”页面获取登录二维码。';
    const statusText = status.qq.state==='online'
      ? (pendingVerification ? recovery.circuitKind === 'manual' ? 'OneBot 在线，等待发送确认' : 'QQ 发送故障待实际发送确认'
        : onebotDown ? 'OneBot 消息接口异常' : 'OneBot 上报鉴权失败')
      : (status.qq.state==='unknown'?'连接状态未知':status.qq.label||status.qq.state);
    const extra=status.qq.sessionExpired
      ?(status.qq.sessionReason==='network'
        ?'\n原因：OneBot 发送消息返回网络连接异常（1006514），NapCat 可能仍显示“在线”；请复查发送链路，等待实际发送成功后确认恢复。'
        :'\n原因：OneBot 报告 QQ 登录鉴权失效（如 w21）。请在后台检查状态并重新扫码。持续无法获取二维码时，可手动点击「退出 QQ 登录」后重试。')
      :status.qq.stalled
        ?'\n原因：NapCat 登录核心长时间未就绪，可能因进程卡死或本地 QQ 会话缓存异常导致；可在后台尝试「重启 NapCat 服务」或点击「退出 QQ 登录」清理旧缓存后再扫码。'
      :status.qq.state==='online' && onebotDown
        ?`\n原因：NapCat 管理状态仍为在线，但 OneBot HTTP 消息接口不可用（${status.onebot?.error || '连接或 Token 异常'}），机器人无法正常收发 QQ 消息。`
      :status.qq.state==='online' && webhookDown
        ?'\n原因：OneBot /onebot/events 上报鉴权连续失败，请检查 Webhook Token 配置。'
        :'';
    const offlineNote = immediate && offlineDetail?.reason ? `\n实时离线事件：${offlineDetail.reason}` : '';
    const recoveryNote = recoveryOutcome?.reason ? `\n自动恢复状态：${recoveryOutcome.reason}` : '';
    const emptyLogText = '这段时间没有可附送的 Bot 运行日志。';
    const logText = [logExcerpt.window, ...(logExcerpt.lines.length ? logExcerpt.lines : [emptyLogText])].join('\n');
    let attachments, qrNote = '';
    if (confirmedOffline && !status.qq.sessionExpired && typeof this.napcat?.qrcode === 'function') {
      let qr = null;
      const maxQrTries = Math.max(1, Number(this.qrRetryAttempts || 1));
      for (let attempt = 0; attempt < maxQrTries; attempt++) {
        try {
          if (attempt > 0 && this.qrRetryDelayMs > 0) {
            await new Promise(r => { const t = setTimeout(r, this.qrRetryDelayMs); t.unref?.(); });
            if (this.closed) return;
          }
          qr = await this.napcat.qrcode(false);
          if (qr?.url) break;
        } catch {}
      }
      if (qr?.url) {
        try {
          const png = await this.renderQr(qr.url);
          if (Buffer.isBuffer(png) && png.length > 0) {
            attachments = [{ filename: 'qq-login-qrcode.png', content: png, cid: 'qq-login-qr', contentType: 'image/png' }];
            qrNote = '\n已随本邮件附上最新登录二维码图片（约 2 分钟有效），可使用手机 QQ 直接扫码重登。';
          }
        } catch {
          /* 生成二维码失败时仍发送带后台入口的告警。 */
        }
      }
    }
    const lead = immediate ? '检测到 QQ 实时掉线或连接异常。' : '连续三次检查 QQ 连接异常。';
    const text = `${lead}状态：${statusText}${extra}${offlineNote}${recoveryNote}${qrNote}\n${link}\n请登录后台检查；自动恢复触发熔断后不会循环重启 NapCat。\n\n${logExcerpt.title}\n${logText}`;
    const html = buildOfflineAlertHtml({
      statusText,
      details: [extra.trim(), offlineNote.trim(), recoveryNote.trim()],
      consoleUrl,
      hasQr: Boolean(attachments?.length),
      logExcerpt,
      emptyLogText
    });
    try {
      await this.sendMail(c, '群屿：QQ 离线或连接异常', text, html, attachments);
      this.lastAlertError='';this.state.alerted=true;this.state.lastAlert=new Date(this.now()).toISOString();this.save();
    } catch {this.lastAlertError='QQ 离线邮件发送失败，请检查 SMTP 配置';this.bot.log('warn','QQ 离线邮件发送失败，请检查 SMTP 配置');}
  }
  start(){this.timer=setInterval(()=>this.tick().catch(()=>this.bot.log('warn','运维定时任务执行失败')),60000);this.timer.unref();}
  close(){this.closed=true;clearInterval(this.timer);for(const t of this.transports)try{t.close();}catch{}this.transports.clear();}
}
