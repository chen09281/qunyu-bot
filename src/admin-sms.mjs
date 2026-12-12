import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

const SEND_WINDOW_MS = 60 * 60_000;
const VERIFY_WINDOW_MS = 15 * 60_000;
const OTP_TTL_MS = 5 * 60_000;
const COOLDOWN_MS = 60_000;
const MAX_ACTIVE = 1000;

export class AdminSmsError extends Error {
  constructor(status, message, retryAfterSeconds = 0) {
    super(message);
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export function normalizeSmsPhone(value) {
  if (typeof value !== 'string') return '';
  const phone = value.trim();
  if (/^1[3-9]\d{9}$/.test(phone)) return `+86${phone}`;
  if (/^\+861[3-9]\d{9}$/.test(phone)) return phone;
  if (phone.startsWith('+86')) return '';
  return /^\+[1-9]\d{7,14}$/.test(phone) ? phone : '';
}

export function maskSmsPhone(phone) {
  const normalized = normalizeSmsPhone(phone);
  return normalized ? `${normalized.slice(0, -8)}****${normalized.slice(-4)}` : '';
}

export class AdminSms {
  constructor(db, { secret, provider, now = Date.now, sendTimeoutMs = 10_000, onDeliveryFailure = () => {} } = {}) {
    if (typeof secret !== 'string' || Buffer.byteLength(secret, 'utf8') < 32) throw new Error('短信验证码服务密钥至少需要 32 字节');
    if (!db || typeof db.prepare !== 'function') throw new Error('短信验证码需要管理员会话数据库');
    if (!provider || typeof provider.send !== 'function') throw new Error('短信服务商未配置');
    this.db = db;
    this.secret = secret;
    this.provider = provider;
    this.now = now;
    this.sendTimeoutMs = sendTimeoutMs;
    this.onDeliveryFailure = onDeliveryFailure;
    this.otps = new Map();
    this.challenges = new Map();
    this.db.exec(`CREATE TABLE IF NOT EXISTS admin_sms_limits (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      bucket TEXT NOT NULL,
      subject_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS admin_sms_limits_lookup ON admin_sms_limits (bucket, subject_hash, created_at);
    CREATE INDEX IF NOT EXISTS admin_sms_limits_expiry ON admin_sms_limits (created_at);`);
  }

  digest(...parts) {
    return createHmac('sha256', this.secret).update(JSON.stringify(parts)).digest('hex');
  }

  prune(now = this.now()) {
    for (const [key, entry] of this.otps) if (entry.expiresAt <= now) this.otps.delete(key);
    for (const [key, entry] of this.challenges) if (entry.expiresAt <= now) this.challenges.delete(key);
  }

  reserve(bucket, phone, ip) {
    const now = this.now();
    const send = bucket === 'send';
    const windowMs = send ? SEND_WINDOW_MS : VERIFY_WINDOW_MS;
    const phoneHash = phone ? this.digest('phone', phone) : '';
    const ipHash = this.digest('ip', ip || 'unknown');
    this.db.exec('BEGIN IMMEDIATE');
    let committed = false;
    try {
      this.db.prepare('DELETE FROM admin_sms_limits WHERE created_at <= ?').run(now - SEND_WINDOW_MS);
      if (this.db.prepare('SELECT count(*) AS count FROM admin_sms_limits').get().count >= 20_000) {
        throw new AdminSmsError(429, '请求过于频繁，请稍后再试', 60);
      }
      const count = (part, hash, since) => this.db.prepare(
        'SELECT count(*) AS count, min(created_at) AS oldest, max(created_at) AS latest FROM admin_sms_limits WHERE bucket = ? AND subject_hash = ? AND created_at > ?'
      ).get(`${bucket}:${part}`, hash, since);
      const phoneRecord = phone ? count('phone', phoneHash, now - windowMs) : { count: 0, latest: null };
      const ipRecord = count('ip', ipHash, now - windowMs);
      const blockedUntil = Math.max(
        phoneRecord.count >= (send ? 5 : 10) ? phoneRecord.oldest + windowMs : 0,
        ipRecord.count >= (send ? 10 : 20) ? ipRecord.oldest + windowMs : 0,
        send && phoneRecord.latest != null ? phoneRecord.latest + COOLDOWN_MS : 0
      );
      if (blockedUntil > now) {
        this.db.exec('COMMIT');
        committed = true;
        throw new AdminSmsError(429, '请求过于频繁，请稍后再试', Math.ceil((blockedUntil - now) / 1000));
      }
      const insert = this.db.prepare('INSERT INTO admin_sms_limits (bucket, subject_hash, created_at) VALUES (?, ?, ?)');
      if (phone) insert.run(`${bucket}:phone`, phoneHash, now);
      insert.run(`${bucket}:ip`, ipHash, now);
      this.db.exec('COMMIT');
      committed = true;
    } catch (error) {
      if (!committed) this.db.exec('ROLLBACK');
      throw error;
    }
  }

  async send({ phone, ip, purpose, context, deliver = true, background = false, isCurrent = () => true }) {
    const normalized = normalizeSmsPhone(phone);
    if (!normalized) {
      this.reserve('send', '', ip);
      throw new AdminSmsError(400, '手机号格式无效');
    }
    if (!purpose || (deliver && !context)) throw new Error('短信验证码用途和账号上下文必填');
    this.prune();
    this.reserve('send', normalized, ip);
    if (!deliver) return { retryAfterSeconds: 60 };
    const key = this.digest('otp-key', purpose, normalized);
    this.otps.delete(key);
    if (this.otps.size >= MAX_ACTIVE) throw new AdminSmsError(429, '请求过于频繁，请稍后再试', 60);
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const createdAt = this.now();
    const nonce = randomBytes(16).toString('hex');
    const record = { hash: this.digest('otp', purpose, normalized, context, nonce, code), nonce,
      context, expiresAt: createdAt + OTP_TTL_MS, attempts: 0, pending: true };
    this.otps.set(key, record);
    const submit = async () => {
      if (this.otps.get(key) !== record || this.now() >= record.expiresAt || !isCurrent()) {
        if (this.otps.get(key) === record) this.otps.delete(key);
        throw new AdminSmsError(503, '短信发送失败，请稍后再试');
      }
      const controller = new AbortController();
      let timer;
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error('SMS timeout'));
        }, this.sendTimeoutMs);
        timer.unref?.();
      });
      try {
        const acknowledgement = await Promise.race([this.provider.send({ phone: normalized, code, purpose, signal: controller.signal }), timeout]);
        if (acknowledgement?.accepted !== true) throw new Error('SMS rejected');
        if (!isCurrent() || this.otps.get(key) !== record || this.now() >= record.expiresAt) {
          if (this.otps.get(key) === record) this.otps.delete(key);
          throw new Error('SMS no longer current');
        }
        record.pending = false;
        return { retryAfterSeconds: 60 };
      } catch {
        if (this.otps.get(key) === record) this.otps.delete(key);
        throw new AdminSmsError(503, '短信发送失败，请稍后再试');
      } finally { clearTimeout(timer); }
    };
    if (background) {
      setImmediate(() => {
        void submit().catch(() => { try { this.onDeliveryFailure(); } catch {} });
      });
      return { retryAfterSeconds: 60 };
    }
    return submit();
  }

  verify({ phone, ip, purpose, context, code, confirm = () => true }) {
    const normalized = normalizeSmsPhone(phone);
    if (!normalized) {
      this.reserve('verify', '', ip);
      return false;
    }
    this.prune();
    this.reserve('verify', normalized, ip);
    const key = this.digest('otp-key', purpose, normalized);
    const record = this.otps.get(key);
    if (!record || record.pending || record.context !== context || record.expiresAt <= this.now()) return false;
    record.attempts++;
    const codeValid = typeof code === 'string' && /^\d{6}$/.test(code) && timingSafeEqual(
      Buffer.from(record.hash, 'hex'), Buffer.from(this.digest('otp', purpose, normalized, context, record.nonce, code), 'hex')
    );
    const valid = codeValid && confirm() === true;
    if (valid || record.attempts >= 5) this.otps.delete(key);
    return valid;
  }

  createTotpChallenge({ phone, ip, context, rememberMe = false }) {
    this.prune();
    if (this.challenges.size >= MAX_ACTIVE) throw new AdminSmsError(429, '请求过于频繁，请稍后再试');
    const challenge = randomBytes(32).toString('hex');
    this.challenges.set(this.digest('challenge', challenge), { phone: normalizeSmsPhone(phone), ip,
      context, rememberMe, expiresAt: this.now() + OTP_TTL_MS, attempts: 0 });
    return challenge;
  }

  verifyTotpChallenge({ challenge, ip, context, verify }) {
    this.prune();
    if (typeof challenge !== 'string' || !/^[a-f0-9]{64}$/.test(challenge)) {
      this.reserve('verify', '', ip);
      return null;
    }
    const key = this.digest('challenge', challenge);
    const entry = this.challenges.get(key);
    if (!entry || entry.ip !== ip || entry.context !== context) {
      this.reserve('verify', '', ip);
      return null;
    }
    this.reserve('verify', entry.phone, ip);
    entry.attempts++;
    if (entry.attempts >= 5) this.challenges.delete(key);
    if (!verify()) return null;
    this.challenges.delete(key);
    return { phone: entry.phone, rememberMe: entry.rememberMe };
  }

  clear() {
    this.otps.clear();
    this.challenges.clear();
  }
}
