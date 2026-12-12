import { spawn } from 'node:child_process';
import { lookup as dnsLookup } from 'node:dns/promises';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromiumPath } from './douyin-browser.mjs';

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const BLOCKED_HOST_RE = /^(?:localhost|.*\.localhost|.*\.local|.*\.internal|.*\.lan|.*\.home\.arpa|metadata\.google\.internal|metadata)$/i;
const SENSITIVE_FIELD_RE = /pass(?:word|wd)?|pwd|secret|token|cvv|cvc|card|bank|pin|验证码|密码|卡号|支付/i;
const CAPTCHA_GATE_RE = /verify you are human|just a moment|attention required|cloudflare turnstile|g-recaptcha|hcaptcha|人机验证|滑块验证|安全验证|完成验证|请完成安全验证|拖动滑块/i;
const LOGIN_GATE_RE = /请先登录|登录后查看|扫码登录|立即登录|sign in to continue|log in to continue/i;

function isPrivateIpv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  return a === 0 || a === 10 || a === 127
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 0 && parts[2] === 0)
    || (a === 192 && b === 0 && parts[2] === 2)
    || (a === 192 && b === 168)
    || (a === 198 && (b === 18 || b === 19))
    || (a === 198 && b === 51 && parts[2] === 100)
    || (a === 203 && b === 0 && parts[2] === 113)
    || a >= 224;
}

export function isPrivateIp(rawIp) {
  const ip = String(rawIp || '').trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  const family = isIP(ip);
  if (!family) return true;
  if (family === 4) return isPrivateIpv4(ip);
  if (ip === '::' || ip === '::1') return true;
  if (ip.startsWith('::ffff:')) {
    const tail = ip.slice(7);
    if (isIP(tail) === 4) return isPrivateIpv4(tail);
    const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail);
    if (hex) {
      const hi = parseInt(hex[1], 16), lo = parseInt(hex[2], 16);
      return isPrivateIpv4(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
    }
    return true;
  }
  const first = parseInt(ip.split(':')[0] || '0', 16);
  if (Number.isNaN(first)) return true;
  // ULA fc00::/7, link-local fe80::/10, multicast ff00::/8, documentation 2001:db8::/32
  if ((first & 0xfe00) === 0xfc00) return true;
  if ((first & 0xffc0) === 0xfe80) return true;
  if ((first & 0xff00) === 0xff00) return true;
  if (ip.startsWith('2001:db8:') || ip.startsWith('2001:0db8:')) return true;
  return false;
}

export function validatePublicNavigationUrl(value) {
  let url;
  try { url = new URL(String(value || '').trim()); } catch { throw new Error('网页地址格式无效'); }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('仅支持访问 HTTP/HTTPS 公网网页');
  if (url.username || url.password) throw new Error('网页地址不支持携带账号或密码');
  if (url.port && !['80', '443'].includes(url.port)) throw new Error('网页地址端口不受支持（仅支持 80/443）');
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!host || BLOCKED_HOST_RE.test(host)) throw new Error('禁止访问本机或内网地址');
  if (isIP(host) && isPrivateIp(host)) throw new Error('禁止访问内网或保留 IP 地址');
  if (!isIP(host) && !host.includes('.')) throw new Error('禁止访问非公网主机名');
  return url;
}

export async function assertPublicHost(value, { lookup = dnsLookup, cache = null } = {}) {
  const url = validatePublicNavigationUrl(value);
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (isIP(host)) return url;
  const now = Date.now();
  if (cache?.has(host) && now - cache.get(host) < 60_000) return url;
  let records;
  try { records = await lookup(host, { all: true }); }
  catch { throw new Error(`域名解析失败：${host}`); }
  if (!Array.isArray(records) || !records.length) throw new Error(`域名未解析到有效地址：${host}`);
  if (records.some(item => isPrivateIp(item.address))) throw new Error(`域名 ${host} 指向内网或保留地址，已拦截`);
  if (cache) {
    cache.set(host, now);
    if (cache.size > 200) cache.delete(cache.keys().next().value);
  }
  return url;
}

export function detectPageGate({ title = '', url = '', text = '' } = {}) {
  const head = `${title}\n${text.slice(0, 1500)}`;
  if (CAPTCHA_GATE_RE.test(head)) return 'captcha';
  let path = '';
  try { path = new URL(url).pathname; } catch {}
  if (/(?:^|\/)(?:captcha|challenge|verify)(?:\/|$)/i.test(path)) return 'captcha';
  if (text.trim().length < 600 && (LOGIN_GATE_RE.test(head) || /(?:^|\/)(?:login|passport|signin)(?:\/|$)/i.test(path))) return 'login';
  return '';
}

export class BrowserSlotPool {
  constructor(maxConcurrent = 1) {
    this.maxConcurrent = Math.max(1, maxConcurrent);
    this.active = 0;
    this.waiters = [];
  }
  async acquire({ signal = null, timeoutMs = 15000 } = {}) {
    signal?.throwIfAborted?.();
    if (this.active < this.maxConcurrent) {
      this.active++;
      return this.#releaseHandle();
    }
    return new Promise((resolve, reject) => {
      const waiter = { resolve: null, reject: null, timer: null, onAbort: null };
      const cleanup = () => {
        if (waiter.timer) clearTimeout(waiter.timer);
        if (waiter.onAbort) signal?.removeEventListener?.('abort', waiter.onAbort);
        const index = this.waiters.indexOf(waiter);
        if (index !== -1) this.waiters.splice(index, 1);
      };
      waiter.resolve = () => { cleanup(); this.active++; resolve(this.#releaseHandle()); };
      waiter.reject = err => { cleanup(); reject(err); };
      waiter.timer = setTimeout(() => waiter.reject(new Error('浏览器资源正忙，请稍后重试')), timeoutMs);
      waiter.timer.unref?.();
      if (signal) {
        waiter.onAbort = () => waiter.reject(Object.assign(new Error('浏览器任务已取消'), { cancelled: true }));
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      this.waiters.push(waiter);
    });
  }
  #releaseHandle() {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active = Math.max(0, this.active - 1);
      const next = this.waiters.shift();
      if (next) next.resolve();
    };
  }
}

export const sharedBrowserPool = new BrowserSlotPool(1);

const SNAPSHOT_SCRIPT = `((maxTextChars) => {
  const visible = el => {
    if (!el || el.nodeType !== 1) return false;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
    const rect = el.getBoundingClientRect();
    return rect.width >= 4 && rect.height >= 4 && rect.bottom >= 0 && rect.top <= innerHeight + 400;
  };
  const clean = s => String(s || '').replace(/\\s+/g, ' ').trim();
  for (const old of document.querySelectorAll('[data-qunyu-ref]')) old.removeAttribute('data-qunyu-ref');
  const selector = 'a[href],button,input,textarea,select,[role="button"],[role="link"],[role="tab"],[role="menuitem"]';
  const elements = [];
  let idx = 0;
  for (const el of document.querySelectorAll(selector)) {
    if (elements.length >= 60) break;
    if (!visible(el)) continue;
    const tag = el.tagName.toLowerCase();
    const type = tag === 'input' ? String(el.type || 'text').toLowerCase() : '';
    if (type === 'hidden' || type === 'password' || type === 'file') continue;
    const label = clean(el.innerText || el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('placeholder') || el.value || '').slice(0, 80);
    const href = tag === 'a' ? String(el.href || '').slice(0, 260) : '';
    if (!label && tag !== 'input' && tag !== 'textarea' && !href) continue;
    const ref = 'e' + (++idx);
    el.setAttribute('data-qunyu-ref', ref);
    const item = { ref, tag };
    if (type) item.type = type;
    const role = el.getAttribute('role');
    if (role) item.role = role.slice(0, 24);
    if (label) item.text = label;
    if (href && /^https?:/i.test(href)) item.href = href;
    if ((tag === 'input' || tag === 'textarea') && el.placeholder) item.placeholder = clean(el.placeholder).slice(0, 60);
    elements.push(item);
  }
  const root = document.querySelector('main, article, [role="main"]') || document.body;
  const rawText = (root?.innerText || document.body?.innerText || '')
    .split('\\n').map(line => line.replace(/[ \\t\\f\\v]+/g, ' ').trim()).filter(Boolean).join('\\n');
  return {
    url: location.href,
    title: clean(document.title).slice(0, 200),
    text: Array.from(rawText).slice(0, maxTextChars).join(''),
    scrollY: Math.round(scrollY || 0),
    scrollHeight: Math.round(document.documentElement?.scrollHeight || document.body?.scrollHeight || 0),
    viewportHeight: Math.round(innerHeight || 900),
    elements
  };
})`;

export class SandboxBrowser {
  constructor({
    executable = chromiumPath(),
    lookup = dnsLookup,
    pool = sharedBrowserPool,
    blockImages = false,
    allowScreenshot = true,
    maxSteps = 6,
    sessionTimeoutMs = 45000,
    signal = null
  } = {}) {
    this.executable = executable;
    this.lookup = lookup;
    this.pool = pool;
    this.blockImages = blockImages;
    this.allowScreenshot = allowScreenshot;
    this.maxSteps = Math.max(1, Math.min(12, Number(maxSteps) || 6));
    this.sessionTimeoutMs = Math.max(5000, Math.min(90000, Number(sessionTimeoutMs) || 45000));
    this.signal = signal;
    this.steps = 0;
    this.startedAt = 0;
    this.closed = false;
    this.started = false;
    this.pending = new Map();
    this.serial = 0;
    this.dnsCache = new Map();
    this.releaseSlot = null;
    this.sessionTimer = null;
    this.onAbort = null;
  }

  #ensureActive(consumeStep = false) {
    if (this.closed) throw new Error('沙箱浏览器会话已结束');
    if (this.signal?.aborted) throw Object.assign(new Error('浏览器任务已取消'), { cancelled: true });
    if (this.startedAt && Date.now() - this.startedAt > this.sessionTimeoutMs) {
      this.close();
      throw new Error('浏览器浏览总耗时已达上限，已自动停止');
    }
    if (consumeStep) {
      if (this.steps >= this.maxSteps) throw new Error(`已达到单次浏览步数上限（${this.maxSteps} 步），请根据已获取内容直接总结`);
      this.steps++;
    }
  }

  async ensureStarted() {
    if (this.started) return;
    if (this.closed) throw new Error('沙箱浏览器会话已关闭');
    if (!this.executable) throw new Error('当前环境未检测到 Chromium，无法启动沙箱浏览器');
    this.releaseSlot = await this.pool.acquire({ signal: this.signal, timeoutMs: 15000 });
    this.startedAt = Date.now();
    this.sessionTimer = setTimeout(() => this.close(), this.sessionTimeoutMs);
    this.sessionTimer.unref?.();
    if (this.signal) {
      this.onAbort = () => this.close();
      this.signal.addEventListener('abort', this.onAbort, { once: true });
    }
    this.directory = mkdtempSync(join(tmpdir(), 'qqbot-browser-'));
    const child = this.child = spawn(this.executable, [
      '--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu',
      '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
      '--disable-extensions', '--disable-sync', '--mute-audio',
      '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
      '--window-size=1280,900', `--user-data-dir=${this.directory}`, 'about:blank'
    ], { detached: process.platform !== 'win32', stdio: ['ignore', 'ignore', 'pipe'] });
    try {
      const endpoint = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('沙箱浏览器启动超时')), 15000);
        timer.unref();
        let tail = '';
        const finish = (err, value) => {
          clearTimeout(timer);
          child.stderr.off('data', onData);
          child.stderr.resume();
          err ? reject(err) : resolve(value);
        };
        const onData = chunk => {
          tail = (tail + chunk.toString()).slice(-4096);
          const match = /DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[\w-]+)/.exec(tail);
          if (match) finish(null, match[1]);
        };
        child.stderr.on('data', onData);
        child.once('error', () => finish(new Error('沙箱浏览器启动失败')));
        child.once('exit', () => finish(new Error('沙箱浏览器意外退出')));
      });
      if (this.closed) throw new Error('沙箱浏览器已停止');
      const socket = this.socket = new WebSocket(endpoint);
      socket.addEventListener('message', event => this.#onMessage(event.data));
      socket.addEventListener('close', () => this.#failPending('沙箱浏览器连接已断开'));
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('沙箱浏览器连接超时')), 10000);
        timer.unref();
        socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
        socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('沙箱浏览器连接失败')); }, { once: true });
      });
      const { targetId } = await this.call('Target.createTarget', { url: 'about:blank' });
      this.sessionId = (await this.call('Target.attachToTarget', { targetId, flatten: true })).sessionId;
      await this.call('Page.enable');
      await this.call('Network.enable');
      await this.call('Network.setBlockedURLs', { urls: ['*.mp4*', '*.m3u8*', '*.m4s*', '*.flv*', '*.webm*', '*.zip', '*.exe', '*.dmg', '*.apk'] });
      await this.call('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
      await this.call('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
      this.started = true;
    } catch (error) {
      this.close();
      throw error;
    }
  }

  call(method, params = {}, sessionId = this.sessionId, timeoutMs = 12000) {
    if (this.closed || this.socket?.readyState !== 1) return Promise.reject(new Error('沙箱浏览器未就绪'));
    const id = ++this.serial;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`浏览器操作超时（${method}）`)); }, timeoutMs);
      timer.unref();
      this.pending.set(id, { resolve, reject, timer });
      this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  #onMessage(raw) {
    let data;
    try { data = JSON.parse(raw); } catch { return; }
    if (data.id) {
      const pending = this.pending.get(data.id);
      if (!pending) return;
      this.pending.delete(data.id);
      clearTimeout(pending.timer);
      return data.error ? pending.reject(new Error(data.error.message || '浏览器执行失败')) : pending.resolve(data.result || {});
    }
    if (data.sessionId !== this.sessionId) return;
    if (data.method === 'Fetch.requestPaused') {
      void this.#handlePausedRequest(data.params);
    }
  }

  async #handlePausedRequest(params) {
    const { requestId, request, resourceType } = params || {};
    const url = String(request?.url || '');
    const fail = () => this.call('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }).catch(() => {});
    const cont = () => this.call('Fetch.continueRequest', { requestId }).catch(() => {});
    if (url === 'about:blank') return cont();
    if (['Media', 'Font', 'WebSocket', 'EventSource'].includes(resourceType)) return fail();
    if (this.blockImages && resourceType === 'Image') return fail();
    if (url.startsWith('data:') && resourceType === 'Image' && !this.blockImages) return cont();
    try {
      await assertPublicHost(url, { lookup: this.lookup, cache: this.dnsCache });
      await cont();
    } catch {
      await fail();
    }
  }

  async evaluate(expression, awaitPromise = false) {
    const res = await this.call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise });
    if (res?.exceptionDetails) throw new Error('页面脚本执行异常');
    return res?.result?.value;
  }

  async #waitReady(settleMs = 900, maxWaitMs = 9000) {
    const deadline = Date.now() + maxWaitMs;
    while (!this.closed && Date.now() < deadline) {
      const state = await this.evaluate('document.readyState').catch(() => '');
      if (state === 'complete') break;
      await pause(200);
    }
    if (!this.closed && settleMs > 0) await pause(settleMs);
  }

  async open(url, { includeScreenshot = false, maxTextChars = 4500 } = {}) {
    this.#ensureActive(true);
    const safe = await assertPublicHost(url, { lookup: this.lookup, cache: this.dnsCache });
    await this.ensureStarted();
    const nav = await this.call('Page.navigate', { url: safe.href }, this.sessionId, 15000);
    if (nav?.errorText && !/ERR_ABORTED/.test(nav.errorText)) {
      throw new Error(`页面打开失败（${nav.errorText}）`);
    }
    await this.#waitReady(1000, 10000);
    return this.snapshot({ includeScreenshot, maxTextChars, consumeStep: false });
  }

  async snapshot({ includeScreenshot = false, maxTextChars = 4500, consumeStep = true } = {}) {
    this.#ensureActive(consumeStep);
    if (!this.started) throw new Error('尚未打开任何网页，请先调用 browser_open');
    const state = await this.evaluate(`${SNAPSHOT_SCRIPT}(${Math.max(500, Math.min(12000, Number(maxTextChars) || 4500))})`);
    if (!state || typeof state !== 'object') throw new Error('无法读取当前网页内容');
    if (state.url && state.url !== 'about:blank') {
      await assertPublicHost(state.url, { lookup: this.lookup, cache: this.dnsCache });
    }
    const gate = detectPageGate(state);
    let screenshot = '';
    if (includeScreenshot && this.allowScreenshot && !this.blockImages) {
      const shot = await this.call('Page.captureScreenshot', { format: 'jpeg', quality: 60, captureBeyondViewport: false }, this.sessionId, 8000).catch(() => null);
      if (shot?.data && shot.data.length <= 520_000 && /^[A-Za-z0-9+/=]+$/.test(shot.data)) {
        screenshot = `data:image/jpeg;base64,${shot.data}`;
      }
    }
    return {
      ...state,
      ...(gate ? { gate, blockedByGate: true } : {}),
      stepsUsed: this.steps,
      stepsRemaining: Math.max(0, this.maxSteps - this.steps),
      ...(screenshot ? { screenshot } : {})
    };
  }

  async click(ref, { includeScreenshot = false } = {}) {
    this.#ensureActive(true);
    if (!this.started) throw new Error('尚未打开任何网页，请先调用 browser_open');
    const cleanRef = String(ref || '').trim();
    if (!/^e\d{1,3}$/.test(cleanRef)) throw new Error('元素编号格式无效，请使用快照中的 e1、e2 等编号');
    const result = await this.evaluate(`(() => {
      const el = document.querySelector('[data-qunyu-ref="${cleanRef}"]');
      if (!el) return { ok: false, reason: 'not_found' };
      const tag = el.tagName.toLowerCase();
      const type = tag === 'input' ? String(el.type || '').toLowerCase() : '';
      if (type === 'file' || type === 'password') return { ok: false, reason: 'forbidden_input' };
      if (tag === 'a') {
        const href = String(el.getAttribute('href') || '').trim();
        if (/^(?:javascript|data|file|vbscript):/i.test(href)) return { ok: false, reason: 'forbidden_href' };
        if (el.target && el.target !== '_self') el.target = '_self';
      }
      el.scrollIntoView({ block: 'center', inline: 'center' });
      el.click();
      return { ok: true };
    })()`);
    if (!result?.ok) {
      const map = { not_found: '未找到指定页面元素，请先重新获取页面快照', forbidden_input: '安全策略禁止操作密码或文件上传控件', forbidden_href: '安全策略禁止触发危险协议链接' };
      throw new Error(map[result?.reason] || '页面点击失败');
    }
    await this.#waitReady(900, 6000);
    return this.snapshot({ includeScreenshot, consumeStep: false });
  }

  async type(ref, text, { submit = false, includeScreenshot = false } = {}) {
    this.#ensureActive(true);
    if (!this.started) throw new Error('尚未打开任何网页，请先调用 browser_open');
    const cleanRef = String(ref || '').trim();
    if (!/^e\d{1,3}$/.test(cleanRef)) throw new Error('输入框编号格式无效');
    const value = String(text ?? '').slice(0, 300);
    const meta = await this.evaluate(`(() => {
      const el = document.querySelector('[data-qunyu-ref="${cleanRef}"]');
      if (!el) return { ok: false, reason: 'not_found' };
      const tag = el.tagName.toLowerCase();
      if (tag !== 'input' && tag !== 'textarea') return { ok: false, reason: 'not_input' };
      const type = String(el.type || 'text').toLowerCase();
      if (type === 'password' || type === 'file' || type === 'hidden') return { ok: false, reason: 'forbidden_input' };
      const hint = [el.name, el.id, el.placeholder, el.autocomplete, el.getAttribute('aria-label')].filter(Boolean).join(' ');
      return { ok: true, hint, tag };
    })()`);
    if (!meta?.ok) {
      const map = { not_found: '未找到指定输入框，请重新获取快照', not_input: '该元素不是可输入的文本框', forbidden_input: '安全策略禁止在密码或文件框中输入内容' };
      throw new Error(map[meta?.reason] || '无法输入文本');
    }
    if (SENSITIVE_FIELD_RE.test(meta.hint || '')) {
      throw new Error('安全策略禁止向登录/密码/支付相关输入框填写内容');
    }
    await this.evaluate(`(() => {
      const el = document.querySelector('[data-qunyu-ref="${cleanRef}"]');
      if (!el) return false;
      el.scrollIntoView({ block: 'center', inline: 'center' });
      el.focus();
      const proto = el.tagName.toLowerCase() === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(el, ${JSON.stringify(value)});
      else el.value = ${JSON.stringify(value)};
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
    if (submit) {
      const params = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
      await this.call('Input.dispatchKeyEvent', { type: 'keyDown', ...params, text: '\r', unmodifiedText: '\r' });
      await this.call('Input.dispatchKeyEvent', { type: 'keyUp', ...params });
      await this.#waitReady(1100, 7000);
    } else {
      await pause(350);
    }
    return this.snapshot({ includeScreenshot, consumeStep: false });
  }

  async scroll(direction = 'down', { includeScreenshot = false } = {}) {
    this.#ensureActive(true);
    if (!this.started) throw new Error('尚未打开任何网页，请先调用 browser_open');
    const dir = ['down', 'up', 'top'].includes(direction) ? direction : 'down';
    await this.evaluate(dir === 'top'
      ? 'window.scrollTo(0, 0)'
      : `window.scrollBy(0, ${dir === 'up' ? -1 : 1} * Math.round(innerHeight * 0.8))`);
    await pause(450);
    return this.snapshot({ includeScreenshot, consumeStep: false });
  }

  async back({ includeScreenshot = false } = {}) {
    this.#ensureActive(true);
    if (!this.started) throw new Error('尚未打开任何网页，请先调用 browser_open');
    await this.evaluate('history.back()');
    await this.#waitReady(900, 6000);
    return this.snapshot({ includeScreenshot, consumeStep: false });
  }

  #failPending(message) {
    for (const item of this.pending.values()) {
      clearTimeout(item.timer);
      item.reject(new Error(message));
    }
    this.pending.clear();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    if (this.sessionTimer) { clearTimeout(this.sessionTimer); this.sessionTimer = null; }
    if (this.onAbort) { this.signal?.removeEventListener?.('abort', this.onAbort); this.onAbort = null; }
    this.#failPending('沙箱浏览器已停止');
    try { this.socket?.close(); } catch {}
    const directory = this.directory, child = this.child;
    const cleanup = () => {
      if (!directory) return;
      try { rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); }
      catch { const retry = setTimeout(() => { try { rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {} }, 2000); retry.unref(); }
    };
    const killProcess = sig => {
      try {
        if (process.platform !== 'win32') process.kill(-child.pid, sig);
        else child.kill(sig);
      } catch { try { child.kill(sig); } catch {} }
    };
    if (child && child.exitCode === null && child.signalCode === null && child.pid) {
      child.once('exit', cleanup);
      killProcess('SIGTERM');
      const timer = setTimeout(() => killProcess('SIGKILL'), 1500);
      timer.unref();
      child.once('exit', () => clearTimeout(timer));
    } else {
      cleanup();
    }
    if (this.releaseSlot) {
      const release = this.releaseSlot;
      this.releaseSlot = null;
      release();
    }
  }
}

export async function readDynamicWebpage(url, {
  executable = chromiumPath(),
  lookup = dnsLookup,
  pool = sharedBrowserPool,
  signal = null,
  timeoutMs = 22000
} = {}) {
  const browser = new SandboxBrowser({
    executable,
    lookup,
    pool,
    blockImages: true,
    allowScreenshot: false,
    maxSteps: 1,
    sessionTimeoutMs: timeoutMs,
    signal
  });
  try {
    const snap = await browser.open(url, { includeScreenshot: false, maxTextChars: 12000 });
    const links = (snap.elements || [])
      .filter(el => el.href && el.text)
      .slice(0, 15)
      .map(el => ({ text: el.text, url: el.href }));
    return {
      url: snap.url,
      title: snap.title,
      text: snap.text,
      links,
      ...(snap.gate ? { gate: snap.gate, blockedByGate: true } : {})
    };
  } finally {
    browser.close();
  }
}

export async function uploadFileAndReadPage(url, fileBuffer, fileName = 'query.jpg', {
  inputSelector = 'input[type="file"]',
  executable = chromiumPath(),
  lookup = dnsLookup,
  pool = sharedBrowserPool,
  signal = null,
  timeoutMs = 28000
} = {}) {
  if (!Buffer.isBuffer(fileBuffer) || !fileBuffer.length) {
    throw new Error('缺少待上传的文件内容');
  }
  const safeName = String(fileName || 'query.jpg').replace(/[^a-zA-Z0-9._-]/g, '_') || 'query.jpg';
  const browser = new SandboxBrowser({
    executable,
    lookup,
    pool,
    blockImages: true,
    allowScreenshot: false,
    maxSteps: 4,
    sessionTimeoutMs: timeoutMs,
    signal
  });
  try {
    let snap = await browser.open(url, { includeScreenshot: false, maxTextChars: 12000 });
    if (snap.gate || snap.blockedByGate) {
      return { url: snap.url, title: snap.title, text: snap.text, links: [], gate: snap.gate || 'captcha', blockedByGate: true };
    }
    const tmpFile = join(browser.directory, safeName);
    writeFileSync(tmpFile, fileBuffer);
    await browser.call('DOM.enable');
    const doc = await browser.call('DOM.getDocument', { depth: 1 });
    const target = await browser.call('DOM.querySelector', {
      nodeId: doc?.root?.nodeId,
      selector: inputSelector
    });
    if (!target?.nodeId) {
      throw new Error('页面未找到文件上传控件');
    }
    const startUrl = snap.url;
    await browser.call('DOM.setFileInputFiles', { nodeId: target.nodeId, files: [tmpFile] });
    const deadline = Date.now() + Math.min(12000, Math.max(4000, timeoutMs - 8000));
    while (!browser.closed && Date.now() < deadline) {
      await pause(600);
      const currentUrl = await browser.evaluate('location.href').catch(() => '');
      const ready = await browser.evaluate('document.readyState').catch(() => '');
      if (currentUrl && currentUrl !== startUrl && ready === 'complete') {
        await pause(900);
        break;
      }
    }
    snap = await browser.snapshot({ includeScreenshot: false, maxTextChars: 12000, consumeStep: false });
    const links = (snap.elements || [])
      .filter(el => el.href && el.text)
      .slice(0, 15)
      .map(el => ({ text: el.text, url: el.href }));
    return {
      url: snap.url,
      title: snap.title,
      text: snap.text,
      links,
      ...(snap.gate ? { gate: snap.gate, blockedByGate: true } : {})
    };
  } finally {
    browser.close();
  }
}
