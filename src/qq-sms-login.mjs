const trimUrl = value => String(value || '').trim().replace(/\/+$/, '');
const validHttpUrl = value => {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash;
  } catch { return false; }
};
const safeVerifyUrl = value => {
  if (typeof value !== 'string' || value.length > 2048) return '';
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    return url.protocol === 'https:' && !url.username && !url.password && (host === 'qq.com' || host.endsWith('.qq.com')) ? url.href : '';
  } catch { return ''; }
};

export class QQSmsLogin {
  constructor({ url = '', token = '', onebotUrl = '', fetchImpl = fetch, timeoutMs = 10000 } = {}) {
    this.url = trimUrl(url);
    this.token = String(token || '');
    this.onebotUrl = trimUrl(onebotUrl);
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  get available() {
    return validHttpUrl(this.url) && this.token.length >= 32 && validHttpUrl(this.onebotUrl);
  }

  assertReady(config) {
    if (!this.available) {
      const error = new Error('未配置 QQ 短信登录辅助服务');
      error.code = 'QQ_SMS_UNAVAILABLE';
      throw error;
    }
    if (trimUrl(config?.onebotUrl) !== this.onebotUrl) {
      const error = new Error(`请先将 OneBot HTTP 服务端地址保存为 ${this.onebotUrl}，并确认只启用一个 QQ 协议端`);
      error.code = 'ONEBOT_PROVIDER_MISMATCH';
      throw error;
    }
  }

  async request(path, { method = 'GET', input, timeoutMs = this.timeoutMs } = {}) {
    this.assertAvailableOnly();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    try {
      response = await this.fetch(this.url + path, {
        method,
        headers: { Authorization: `Bearer ${this.token}`, ...(input === undefined ? {} : { 'Content-Type': 'application/json' }) },
        body: input === undefined ? undefined : JSON.stringify(input),
        signal: controller.signal
      });
    } catch (error) {
      if (error?.name === 'AbortError' || error?.name === 'TimeoutError') throw new Error('QQ 短信登录辅助服务响应超时');
      throw new Error('无法连接 QQ 短信登录辅助服务');
    } finally { clearTimeout(timer); }
    const text = await response.text();
    if (text.length > 65536) throw new Error('QQ 短信登录辅助服务响应异常');
    let data;
    try { data = text ? JSON.parse(text) : {}; } catch { throw new Error('QQ 短信登录辅助服务返回格式异常'); }
    if (!response.ok) {
      const message = typeof data?.error === 'string' && data.error.length <= 300 ? data.error : `辅助服务请求失败（HTTP ${response.status}）`;
      const error = new Error(message);
      error.status = response.status;
      throw error;
    }
    return data;
  }

  assertAvailableOnly() {
    if (!this.available) {
      const error = new Error('未配置 QQ 短信登录辅助服务');
      error.code = 'QQ_SMS_UNAVAILABLE';
      throw error;
    }
  }

  sanitize(data = {}) {
    const phases = ['idle', 'starting', 'awaiting_sms_request', 'sending_sms', 'awaiting_sms_code', 'ticket_required', 'verifying', 'online', 'error'];
    return {
      phase: phases.includes(data.phase) ? data.phase : 'error',
      detail: typeof data.detail === 'string' ? data.detail.slice(0, 300) : '辅助服务状态未知',
      account: typeof data.account === 'string' && /^\d{5,20}$/.test(data.account) ? data.account : '',
      maskedPhone: typeof data.maskedPhone === 'string' ? data.maskedPhone.replace(/[^0-9+*]/g, '').slice(0, 24) : '',
      verifyUrl: safeVerifyUrl(data.verifyUrl),
      online: data.online === true,
      updatedAt: Number.isFinite(data.updatedAt) ? data.updatedAt : 0
    };
  }

  async status() { return this.sanitize(await this.request('/v1/status')); }
  async start(uin, password) {
    if (typeof uin !== 'string' || !/^\d{5,20}$/.test(uin)) throw new Error('QQ 号格式不正确');
    if (typeof password !== 'string' || !password || password.length > 256 || /[\r\n]/.test(password)) throw new Error('QQ 密码长度或格式不正确');
    return this.sanitize(await this.request('/v1/login', { method: 'POST', input: { uin, password }, timeoutMs: 15000 }));
  }
  async requestSms() { return this.sanitize(await this.request('/v1/sms/request', { method: 'POST', input: {} })); }
  async submitSms(code) {
    if (typeof code !== 'string' || !/^\d{6}$/.test(code)) throw new Error('请输入 6 位短信验证码');
    return this.sanitize(await this.request('/v1/sms/verify', { method: 'POST', input: { code }, timeoutMs: 15000 }));
  }
  async submitTicket(ticket) {
    if (typeof ticket !== 'string' || !ticket || ticket.length > 4096 || /[\r\n]/.test(ticket)) throw new Error('ticket 长度或格式不正确');
    return this.sanitize(await this.request('/v1/ticket', { method: 'POST', input: { ticket }, timeoutMs: 15000 }));
  }
  async cancel() { return this.sanitize(await this.request('/v1/cancel', { method: 'POST', input: {} })); }
}

export function createQQSmsLogin(options = {}, env = process.env) {
  return new QQSmsLogin({
    url: options.url ?? env.QQ_SMS_LOGIN_URL ?? '',
    token: options.token ?? env.QQ_SMS_LOGIN_TOKEN ?? '',
    onebotUrl: options.onebotUrl ?? env.QQ_SMS_ONEBOT_URL ?? '',
    fetchImpl: options.fetchImpl ?? fetch,
    timeoutMs: options.timeoutMs ?? 10000
  });
}
