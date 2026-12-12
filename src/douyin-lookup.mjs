import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromiumPath, douyinProxyArgs } from './douyin-browser.mjs';
import { sharedBrowserPool } from './browser-agent.mjs';
import {
  applyStealthToPage,
  buildChromiumArgs,
  cookieTextDigest,
  preparePersistentProfile,
  readProfileCookieHash,
  startXvfb,
  writeProfileCookieHash
} from './xvfb.mjs';

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const officialDouyinHost = host => {
  const clean = String(host || '').toLowerCase().replace(/\.$/, '');
  return ['douyin.com', 'iesdouyin.com'].some(root => clean === root || clean.endsWith(`.${root}`));
};
const cleanText = (value, max = 200) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const cleanIp = value => cleanText(value, 60).replace(/^IP属地[：:\s]*/i, '').trim();

const CAPTCHA_URL_RE = /(?:rc-verifycenter|rmc-nocaptcha|\/captcha\/|\/verify(?:\/|\?|$)|verifycenter)/i;
const LOGIN_URL_RE = /(?:^|\/)(?:login|passport)(?:\/|$)/i;
const CHALLENGE_TTL_MS = 180_000;
const OUTCOME_TTL_MS = 10 * 60_000;

export function parseDouyinUserQuery(raw) {
  const text = cleanText(raw, 300);
  if (!text) throw new Error('请提供要查询的抖音博主昵称、抖音号或主页链接');
  if (/^MS4wLjABAAAA[A-Za-z0-9_-]{8,200}$/.test(text)) {
    return { kind: 'sec_uid', secUid: text, url: `https://www.douyin.com/user/${text}` };
  }
  const urlMatch = /https?:\/\/[^\s<>"']+/i.exec(text);
  if (urlMatch) {
    let url;
    try { url = new URL(urlMatch[0]); } catch { throw new Error('抖音链接格式无效'); }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('抖音链接协议无效');
    if (url.username || url.password || (url.port && !['80', '443'].includes(url.port))) throw new Error('抖音链接格式不受支持');
    if (!officialDouyinHost(url.hostname)) throw new Error('仅支持访问抖音官方域名链接');
    const secMatch = /\/user\/(MS4wLjABAAAA[A-Za-z0-9_-]{8,200})/.exec(url.pathname);
    if (secMatch) {
      return { kind: 'sec_uid', secUid: secMatch[1], url: `https://www.douyin.com/user/${secMatch[1]}` };
    }
    url.protocol = 'https:';
    return { kind: 'url', url: url.href };
  }
  return {
    kind: 'search',
    keyword: text,
    url: `https://www.douyin.com/search/${encodeURIComponent(text)}?type=user`
  };
}

export function parseDouyinCookieLines(cookieText) {
  if (!cookieText || typeof cookieText !== 'string') return [];
  return cookieText.split('\n')
    .filter(line => line && (!line.startsWith('#') || line.startsWith('#HttpOnly_')))
    .map(line => {
      const [rawDomain, , path, secure, expiry, name, value] = line.split('\t');
      if (!rawDomain || !name) return null;
      return {
        domain: rawDomain.replace(/^#HttpOnly_/, ''),
        path: path || '/',
        secure: secure === 'TRUE',
        httpOnly: rawDomain.startsWith('#HttpOnly_'),
        ...(Number(expiry) > 0 ? { expires: Number(expiry) } : {}),
        name,
        value: value ?? ''
      };
    })
    .filter(item => item && officialDouyinHost(item.domain.replace(/^\./, '')));
}

export function normalizeDouyinProfile(user = {}) {
  if (!user || typeof user !== 'object') return null;
  const secUid = cleanText(user.sec_uid || user.secUid, 200);
  const nickname = cleanText(user.nickname, 100);
  if (!secUid && !nickname) return null;
  const ipLocation = cleanIp(user.ip_location || user.ipLocation || '');
  const followerRaw = user.follower_count ?? user.followerCount ?? user.mplatform_followers_count ?? user.mplatformFollowersCount;
  const favoritedRaw = user.total_favorited ?? user.totalFavorited;
  const awemeRaw = user.aweme_count ?? user.awemeCount;
  return {
    secUid,
    nickname,
    douyinId: cleanText(user.unique_id || user.uniqueId || user.short_id || user.shortId || user.douyinId, 80),
    signature: cleanText(user.signature ?? user.desc, 300),
    followerCount: followerRaw !== undefined && followerRaw !== null && Number.isFinite(Number(followerRaw)) ? Number(followerRaw) : null,
    totalFavorited: favoritedRaw !== undefined && favoritedRaw !== null && Number.isFinite(Number(favoritedRaw)) ? Number(favoritedRaw) : null,
    awemeCount: awemeRaw !== undefined && awemeRaw !== null && Number.isFinite(Number(awemeRaw)) ? Number(awemeRaw) : null,
    verify: cleanText(user.custom_verify || user.customVerify || user.enterprise_verify_reason || user.enterpriseVerifyReason || user.verify, 160),
    ipLocation,
    profileUrl: secUid ? `https://www.douyin.com/user/${secUid}` : ''
  };
}

export function mergeDouyinProfiles(primary = null, fallback = null) {
  if (!primary) return fallback || null;
  if (!fallback) return primary;
  return {
    secUid: primary.secUid || fallback.secUid || '',
    nickname: primary.nickname || fallback.nickname || '',
    douyinId: primary.douyinId || fallback.douyinId || '',
    signature: primary.signature || fallback.signature || '',
    followerCount: primary.followerCount ?? fallback.followerCount ?? null,
    totalFavorited: primary.totalFavorited ?? fallback.totalFavorited ?? null,
    awemeCount: primary.awemeCount ?? fallback.awemeCount ?? null,
    verify: primary.verify || fallback.verify || '',
    ipLocation: primary.ipLocation || fallback.ipLocation || '',
    profileUrl: primary.profileUrl || fallback.profileUrl || ''
  };
}

export function extractDouyinSearchCandidates(payload) {
  const list = Array.isArray(payload?.user_list) ? payload.user_list
    : Array.isArray(payload?.data) ? payload.data.flatMap(row => {
      if (Array.isArray(row?.user_list)) return row.user_list;
      if (row?.user_info) return [row];
      if (row?.aweme_info?.author) return [row.aweme_info.author];
      return [];
    })
    : [];
  const results = [];
  const seen = new Set();
  for (const row of list) {
    const info = row?.user_info || row;
    const normalized = normalizeDouyinProfile(info);
    if (!normalized || !normalized.secUid || seen.has(normalized.secUid)) continue;
    seen.add(normalized.secUid);
    results.push(normalized);
    if (results.length >= 5) break;
  }
  return results;
}

export function extractDouyinRenderData(raw) {
  if (!raw) return null;
  let obj = null;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 500_000) return null;
    try {
      const decoded = trimmed.startsWith('%') ? decodeURIComponent(trimmed) : trimmed;
      obj = JSON.parse(decoded);
    } catch {
      try { obj = JSON.parse(trimmed); } catch { return null; }
    }
  } else if (typeof raw === 'object') {
    obj = raw;
  }
  if (!obj || typeof obj !== 'object') return null;

  const queue = [{ node: obj, depth: 0 }];
  let visited = 0;
  let best = null;
  while (queue.length && visited < 400) {
    const { node, depth } = queue.shift();
    visited++;
    if (!node || typeof node !== 'object') continue;
    const candidateSource = node.user?.user || node.userInfo || node.user || node;
    if (candidateSource && typeof candidateSource === 'object' && !Array.isArray(candidateSource)) {
      const sec = String(candidateSource.secUid || candidateSource.sec_uid || '');
      if (/^MS4wLjABAAAA[A-Za-z0-9_-]{8,200}$/.test(sec) && candidateSource.nickname) {
        const profile = normalizeDouyinProfile(candidateSource);
        if (profile) {
          if (profile.ipLocation && profile.followerCount !== null) return profile;
          if (!best || (!best.ipLocation && profile.ipLocation) || (best.followerCount === null && profile.followerCount !== null)) {
            best = profile;
          }
        }
      }
    }
    if (depth >= 6) continue;
    const values = Array.isArray(node) ? node.slice(0, 10) : Object.values(node).slice(0, 24);
    for (const val of values) {
      if (val && typeof val === 'object') queue.push({ node: val, depth: depth + 1 });
    }
  }
  return best;
}

export function extractDouyinDomProfile(dom = {}) {
  const bodyText = String(dom.text || '');
  const title = cleanText(dom.title || '', 120);
  const ipMatch = /IP属地[：:\s]*([^\n|·\s]{1,24})/i.exec(bodyText);
  const idMatch = /抖音号[：:\s]*([A-Za-z0-9._-]{2,60})/i.exec(bodyText);
  const cleanTitleName = /验证码|安全验证|登录/.test(title) ? '' : title.replace(/的抖音.*$/, '');
  const nickname = cleanText(dom.heading || cleanTitleName, 100);
  const secMatch = /\/user\/(MS4wLjABAAAA[A-Za-z0-9_-]{8,200})/.exec(String(dom.url || ''));
  const domProfile = (!nickname && !secMatch && !ipMatch && !idMatch) ? null : {
    secUid: secMatch ? secMatch[1] : '',
    nickname,
    douyinId: idMatch ? idMatch[1] : '',
    signature: '',
    followerCount: null,
    totalFavorited: null,
    awemeCount: null,
    verify: '',
    ipLocation: ipMatch ? cleanIp(ipMatch[1]) : '',
    profileUrl: secMatch ? `https://www.douyin.com/user/${secMatch[1]}` : ''
  };
  const renderProfile = dom.renderData ? extractDouyinRenderData(dom.renderData) : null;
  if (renderProfile && (!secMatch || !renderProfile.secUid || renderProfile.secUid === secMatch[1])) {
    return mergeDouyinProfiles(renderProfile, domProfile);
  }
  return domProfile;
}

export function detectDouyinGate(dom = {}, frameUrls = []) {
  for (const rawUrl of frameUrls || []) {
    if (CAPTCHA_URL_RE.test(String(rawUrl || ''))) return 'captcha_required';
  }
  const pageUrl = String(dom?.url || '');
  if (CAPTCHA_URL_RE.test(pageUrl)) return 'captcha_required';
  if (dom?.captchaDetected) return 'captcha_required';
  const title = cleanText(dom?.title || '', 120);
  if (/验证码中间页|验证码|安全验证|人机验证|滑块验证/.test(title)) return 'captcha_required';
  const t = String(dom?.text || '');
  const hasProfileContent = /IP属地|粉丝|获赞/.test(t);
  if (/滑块验证|拖动滑块|安全验证|完成验证|验证码登录|人机验证|请完成下列验证/.test(t) && !hasProfileContent) {
    return 'captcha_required';
  }
  if (LOGIN_URL_RE.test(pageUrl) && !hasProfileContent) return 'login_required';
  if (/扫码登录|登录后查看更多|请先登录/.test(t) && t.length < 500 && !hasProfileContent) return 'login_required';
  return '';
}

function isUsefulProfile(profile) {
  if (!profile) return false;
  return Boolean(profile.ipLocation && (profile.nickname || profile.secUid));
}

export class DouyinChallengeCoordinator {
  constructor({ dataDir = '', now = Date.now, ttlMs = CHALLENGE_TTL_MS, log = () => {} } = {}) {
    this.profileDir = dataDir ? join(dataDir, 'douyin-browser-profile') : '';
    this.now = now;
    this.ttlMs = ttlMs;
    this.log = log;
    this.lockChain = Promise.resolve();
    this.active = null;
    this.lastOutcome = null;
    this.expiryTimer = null;
    this.closed = false;
  }

  hasActiveChallenge() {
    this.#pruneExpired();
    return Boolean(this.active && !this.active.closed);
  }

  #pruneExpired() {
    if (this.active && (this.active.closed || this.now() >= this.active.expiresAt)) {
      const expired = this.active;
      this.active = null;
      clearTimeout(this.expiryTimer);
      this.expiryTimer = null;
      this.lastOutcome = {
        state: 'expired',
        query: expired.query,
        resolvedAt: this.now(),
        detail: '安全验证等待已超时，请在 QQ 重新发送查询以触发新的验证画面。'
      };
      try { expired.closeAll(); } catch {}
    }
    if (this.lastOutcome && this.now() - this.lastOutcome.resolvedAt > OUTCOME_TTL_MS) {
      this.lastOutcome = null;
    }
  }

  acquireProfileLock() {
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const prev = this.lockChain;
    this.lockChain = prev.catch(() => {}).then(() => gate);
    return prev.catch(() => {}).then(() => {
      let released = false;
      return () => {
        if (released) return;
        released = true;
        release();
      };
    });
  }

  status() {
    this.#pruneExpired();
    if (this.active && !this.active.closed) {
      return {
        active: true,
        state: 'required',
        id: this.active.id,
        query: this.active.query,
        createdAt: this.active.createdAt,
        expiresAt: this.active.expiresAt,
        detail: this.active.detail
      };
    }
    if (this.lastOutcome) {
      return {
        active: false,
        state: this.lastOutcome.state,
        query: this.lastOutcome.query,
        createdAt: null,
        expiresAt: null,
        resolvedAt: this.lastOutcome.resolvedAt,
        detail: this.lastOutcome.detail
      };
    }
    return { active: false, state: 'idle', query: '', createdAt: null, expiresAt: null, resolvedAt: null, detail: '' };
  }

  activate({ query = '', readDom, getTargets, call, closeAll } = {}) {
    if (this.closed) {
      try { closeAll?.(); } catch {}
      return false;
    }
    this.cancel();
    const createdAt = this.now();
    const expiresAt = createdAt + this.ttlMs;
    const challenge = {
      id: randomUUID(),
      query: cleanText(query, 100),
      createdAt,
      expiresAt,
      detail: 'QQ 查询抖音时触发了安全验证。请拖动滑块或点击完成官方验证，通过后验证信任状态将自动保存。',
      readDom,
      getTargets,
      call,
      closed: false,
      closeAll: () => {
        if (challenge.closed) return;
        challenge.closed = true;
        try { closeAll?.(); } catch {}
      }
    };
    this.active = challenge;
    this.lastOutcome = null;
    clearTimeout(this.expiryTimer);
    this.expiryTimer = setTimeout(() => {
      if (this.active === challenge) this.#pruneExpired();
    }, Math.max(1000, this.ttlMs));
    this.expiryTimer.unref?.();
    this.log('info', `抖音查询触发人工安全验证（${challenge.query || '搜索'}），已保留验证会话等待后台处理`);
    return true;
  }

  async #detectChallengeClip(current, viewportWidth, viewportHeight) {
    try {
      const evaluated = await current.call('Runtime.evaluate', {
        expression: `(() => {
          try { document.querySelectorAll('video').forEach(v => { try { v.pause(); } catch {} }); } catch {}
          const vw = window.innerWidth || ${viewportWidth};
          const vh = window.innerHeight || ${viewportHeight};
          const selectors = [
            'iframe[src*="verify"]', 'iframe[src*="captcha"]', 'iframe[src*="secsdk"]',
            '[id*="captcha" i]', '[class*="captcha" i]', '[class*="secsdk" i]',
            '[class*="verify-bar" i]', '[class*="verify_dialog" i]', '[role="dialog"]'
          ];
          const boxes = [];
          for (const sel of selectors) {
            for (const el of document.querySelectorAll(sel)) {
              const r = el.getBoundingClientRect();
              if (r.width >= 220 && r.height >= 160 && r.width <= vw * 0.85 && r.height <= vh * 0.9 && r.bottom > 0 && r.right > 0 && r.left < vw && r.top < vh) {
                boxes.push({ x: r.left, y: r.top, width: r.width, height: r.height, area: r.width * r.height });
              }
            }
          }
          if (!boxes.length) return null;
          boxes.sort((a, b) => a.area - b.area);
          const best = boxes[0];
          const pad = 28;
          const x = Math.max(0, Math.floor(best.x - pad));
          const y = Math.max(0, Math.floor(best.y - pad));
          const right = Math.min(vw, Math.ceil(best.x + best.width + pad));
          const bottom = Math.min(vh, Math.ceil(best.y + best.height + pad));
          const width = right - x;
          const height = bottom - y;
          return width >= 200 && height >= 150 ? { x, y, width, height } : null;
        })()`,
        returnByValue: true
      });
      const rect = evaluated?.result?.value;
      if (rect && Number.isFinite(rect.x) && Number.isFinite(rect.y) && rect.width >= 200 && rect.height >= 150) {
        return rect;
      }
    } catch {}
    return null;
  }

  async view() {
    this.#pruneExpired();
    const current = this.active;
    if (!current || current.closed) throw new Error('当前没有等待处理的抖音查询安全验证');
    const dom = await current.readDom().catch(() => null);
    const viewportWidth = Number(dom?.innerWidth) || 1280;
    const viewportHeight = Number(dom?.innerHeight) || 900;
    const clip = await this.#detectChallengeClip(current, viewportWidth, viewportHeight);
    const shot = await current.call('Page.captureScreenshot', {
      format: 'jpeg',
      quality: clip ? 68 : 58,
      captureBeyondViewport: false,
      ...(clip ? { clip: { ...clip, scale: 1 } } : {})
    });
    if (!shot?.data || shot.data.length > 2 * 1024 * 1024 || !/^[A-Za-z0-9+/=]+$/.test(shot.data)) {
      throw new Error('验证画面读取失败，请重试');
    }
    return {
      width: clip ? clip.width : viewportWidth,
      height: clip ? clip.height : viewportHeight,
      offsetX: clip ? clip.x : 0,
      offsetY: clip ? clip.y : 0,
      viewportWidth,
      viewportHeight,
      image: `data:image/jpeg;base64,${shot.data}`,
      challenge: this.status()
    };
  }

  async interact(input = {}) {
    if (input?.type === 'cancel') {
      this.cancel();
      return { accepted: true, cancelled: true, challenge: this.status() };
    }
    this.#pruneExpired();
    const current = this.active;
    if (!current || current.closed) throw new Error('当前没有等待处理的抖音查询安全验证');
    if (input?.type === 'refresh') {
      return { accepted: true, ...(await this.view()) };
    }

    const domBefore = await current.readDom().catch(() => null);
    const width = Number(domBefore?.innerWidth) || 1280;
    const height = Number(domBefore?.innerHeight) || 900;
    const validPoint = p => p && Number.isFinite(p.x) && Number.isFinite(p.y) && p.x >= 0 && p.y >= 0 && p.x < width && p.y < height;

    if (input?.type === 'click' || input?.type === 'drag') {
      const from = input.type === 'click' ? input : input.from;
      const to = input.type === 'click' ? input : input.to;
      if (!validPoint(from) || !validPoint(to)) throw new Error('验证操作坐标无效，请刷新画面后重试');
      await current.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x, y: from.y });
      await current.call('Input.dispatchMouseEvent', { type: 'mousePressed', x: from.x, y: from.y, button: 'left', buttons: 1, clickCount: 1 });
      try {
        if (input.type === 'drag') {
          const steps = 20;
          for (let step = 1; step <= steps; step++) {
            const t = step / steps;
            const eased = 1 - Math.pow(1 - t, 2);
            const x = from.x + (to.x - from.x) * eased;
            const y = from.y + (to.y - from.y) * t;
            await current.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'left', buttons: 1 });
            await pause(8);
          }
        }
      } finally {
        await current.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: to.x, y: to.y, button: 'left', buttons: 0, clickCount: 1 }).catch(() => {});
      }
    } else {
      throw new Error('不支持的验证操作类型');
    }

    // 缩短轮询等待并尽快返回；未通过时同次请求附带最新截图，避免前端二次往返。
    for (const waitMs of [350, 450, 450]) {
      await pause(waitMs);
      if (current.closed || this.active !== current) break;
      const dom = await current.readDom().catch(() => null);
      const targets = await current.getTargets?.().catch(() => []) || [];
      const gate = detectDouyinGate(dom, targets);
      if (dom && gate !== 'captcha_required') {
        await pause(600);
        this.active = null;
        clearTimeout(this.expiryTimer);
        this.expiryTimer = null;
        this.lastOutcome = {
          state: 'verified',
          query: current.query,
          resolvedAt: this.now(),
          detail: '安全验证已通过，信任档案已保存，现在可以在 QQ 中重新发起查询。'
        };
        current.closeAll();
        this.log('success', `抖音查询安全验证已完成（${current.query || '搜索'}）`);
        return { accepted: true, verified: true, challenge: this.status() };
      }
    }
    const latestView = await this.view().catch(() => null);
    return {
      accepted: true,
      verified: false,
      ...(latestView || { challenge: this.status() })
    };
  }

  cancel() {
    clearTimeout(this.expiryTimer);
    this.expiryTimer = null;
    if (this.active) {
      const prev = this.active;
      this.active = null;
      prev.closeAll();
    }
    this.lastOutcome = null;
    return this.status();
  }

  close() {
    this.closed = true;
    this.cancel();
  }
}

export async function lookupDouyinUser(query, {
  cookieText = '',
  proxyUrl = '',
  executable = chromiumPath(),
  pool = sharedBrowserPool,
  profileDir = '',
  useXvfb = true,
  challengeCoordinator = null,
  signal = null,
  timeoutMs = 35000
} = {}) {
  const parsed = parseDouyinUserQuery(query);
  const proxyArgs = douyinProxyArgs(proxyUrl);
  const proxyUsed = proxyArgs.length > 0;
  if (!executable) throw new Error('当前环境未检测到 Chromium，无法查询抖音主页');

  if (challengeCoordinator?.hasActiveChallenge()) {
    return {
      found: false,
      platform: 'douyin',
      query: cleanText(query, 200),
      cookieUsed: Boolean(cookieText),
      proxyUsed,
      blocked: 'captcha_required',
      challengeActive: true,
      message: '抖音查询当前正等待管理员在后台完成安全验证，请前往 Web 后台「插件扩展 → 链接解析 → 抖音」拖动滑块通过后再重新查询。'
    };
  }

  const effectiveProfileDir = profileDir || challengeCoordinator?.profileDir || '';
  const releaseProfileLock = challengeCoordinator
    ? await challengeCoordinator.acquireProfileLock()
    : () => {};

  let releaseSlot;
  try {
    releaseSlot = await pool.acquire({ signal, timeoutMs: 15000 });
  } catch (error) {
    releaseProfileLock();
    throw error;
  }

  let directory = '';
  let persistent = false;
  if (effectiveProfileDir) {
    directory = preparePersistentProfile(effectiveProfileDir);
    persistent = true;
  } else {
    directory = mkdtempSync(join(tmpdir(), 'qqbot-douyin-'));
  }

  let child = null, xvfb = null, socket = null, closed = false, sessionId = '';
  let handedOff = false;
  let serial = 0;
  const pending = new Map();
  const responses = new Map();
  const frameUrls = new Set();
  let capturedProfile = null;
  let capturedCandidates = [];
  let blockedReason = '';
  let proxyFailed = false;

  const call = (method, params = {}, sid = sessionId, opTimeout = 10000) => {
    if (closed || socket?.readyState !== 1) return Promise.reject(new Error('抖音查询浏览器已停止'));
    const id = ++serial;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('抖音页面响应超时')); }, opTimeout);
      timer.unref();
      pending.set(id, { resolve, reject, timer });
      socket.send(JSON.stringify({ id, method, params, ...(sid ? { sessionId: sid } : {}) }));
    });
  };
  const evaluate = expr => call('Runtime.evaluate', { expression: expr, returnByValue: true }).then(r => r?.result?.value);
  const getTargetUrls = async () => {
    const res = await call('Target.getTargets', {}, '').catch(() => ({ targetInfos: [] }));
    const urls = (res.targetInfos || []).map(info => String(info?.url || '')).filter(Boolean);
    return [...new Set([...frameUrls, ...urls])];
  };

  const closeAll = () => {
    if (closed) return;
    closed = true;
    for (const item of pending.values()) { clearTimeout(item.timer); item.reject(new Error('抖音查询浏览器已停止')); }
    pending.clear();
    try { socket?.close(); } catch {}
    const cleanup = () => {
      try { xvfb?.close?.(); } catch {}
      xvfb = null;
      if (!persistent && directory) {
        try { rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); }
        catch { const retry = setTimeout(() => { try { rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {} }, 2000); retry.unref(); }
      }
      releaseSlot?.();
      releaseSlot = null;
      releaseProfileLock();
    };
    const killProc = sig => {
      try {
        if (process.platform !== 'win32') process.kill(-child.pid, sig);
        else child.kill(sig);
      } catch { try { child.kill(sig); } catch {} }
    };
    if (child && child.exitCode === null && child.signalCode === null && child.pid) {
      child.once('exit', cleanup);
      killProc('SIGTERM');
      const timer = setTimeout(() => killProc('SIGKILL'), 1500);
      timer.unref();
      child.once('exit', () => clearTimeout(timer));
    } else {
      cleanup();
    }
  };

  const onAbort = () => { if (!handedOff) closeAll(); };
  signal?.addEventListener?.('abort', onAbort, { once: true });
  const totalBudget = Math.max(8000, Math.min(45000, timeoutMs));
  const deadline = Date.now() + totalBudget;
  const sessionTimer = setTimeout(() => { if (!handedOff) closeAll(); }, totalBudget);
  sessionTimer.unref?.();

  try {
    xvfb = useXvfb ? await startXvfb({ width: 1280, height: 900 }).catch(() => null) : null;
    const args = buildChromiumArgs({ headless: !xvfb, proxyArgs, profileDir: directory, width: 1280, height: 900 });
    child = spawn(executable, args, {
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'ignore', 'pipe'],
      ...(xvfb ? { env: { ...process.env, ...xvfb.env } } : {})
    });

    const endpoint = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('抖音查询浏览器启动超时')), 12000);
      timer.unref();
      let tail = '';
      const finish = (err, val) => {
        clearTimeout(timer);
        child.stderr.off('data', onData);
        child.stderr.resume();
        err ? reject(err) : resolve(val);
      };
      const onData = chunk => {
        tail = (tail + chunk.toString()).slice(-4096);
        const m = /DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[\w-]+)/.exec(tail);
        if (m) finish(null, m[1]);
      };
      child.stderr.on('data', onData);
      child.once('error', () => finish(new Error('抖音查询浏览器启动失败')));
      child.once('exit', () => finish(new Error('抖音查询浏览器意外退出')));
    });

    if (closed) throw Object.assign(new Error('抖音查询已取消'), { cancelled: true });
    child.once('exit', () => { if (!closed) closeAll(); });
    socket = new WebSocket(endpoint);
    socket.addEventListener('close', () => { if (!closed) closeAll(); }, { once: true });
    socket.addEventListener('message', event => {
      let data; try { data = JSON.parse(event.data); } catch { return; }
      if (data.id) {
        const item = pending.get(data.id);
        if (!item) return;
        pending.delete(data.id);
        clearTimeout(item.timer);
        return data.error ? item.reject(new Error('抖音页面指令失败')) : item.resolve(data.result || {});
      }
      if (data.method === 'Target.targetCreated' || data.method === 'Target.targetInfoChanged') {
        const tUrl = String(data.params?.targetInfo?.url || '');
        if (tUrl) {
          frameUrls.add(tUrl);
          if (CAPTCHA_URL_RE.test(tUrl)) blockedReason = 'captcha_required';
        }
      }
      if (data.sessionId !== sessionId) return;
      if (data.method === 'Fetch.requestPaused') {
        void call('Fetch.failRequest', { requestId: data.params.requestId, errorReason: 'BlockedByClient' }).catch(() => {});
        return;
      }
      if (data.method === 'Page.frameNavigated') {
        const frameUrl = String(data.params.frame?.url || '');
        if (frameUrl) frameUrls.add(frameUrl);
        if (CAPTCHA_URL_RE.test(frameUrl)) blockedReason = 'captcha_required';
        else if (!data.params.frame?.parentId && LOGIN_URL_RE.test(frameUrl)) blockedReason = 'login_required';
      }
      if (data.method === 'Network.responseReceived') {
        const { requestId, response } = data.params || {};
        let url; try { url = new URL(response.url); } catch { return; }
        if (CAPTCHA_URL_RE.test(response.url)) blockedReason = 'captcha_required';
        if (url.protocol === 'https:' && officialDouyinHost(url.hostname) && response.status === 200) {
          if (url.pathname === '/aweme/v1/web/user/profile/other/' || url.pathname === '/web/api/v2/user/info/') {
            responses.set(requestId, 'profile');
          } else if (url.pathname.includes('/discover/search/') || url.pathname.includes('/general/search/') || url.pathname.includes('/search/item/') || url.pathname.includes('/search/sug/')) {
            responses.set(requestId, 'search');
          } else if (url.pathname === '/aweme/v1/web/aweme/post/') {
            responses.set(requestId, 'posts');
          }
        }
      }
      if (data.method === 'Network.loadingFailed' && proxyUsed && /ERR_PROXY|ERR_SOCKS|ERR_TUNNEL/i.test(String(data.params?.errorText || ''))) {
        proxyFailed = true;
      }
      if (data.method === 'Network.loadingFinished' && responses.has(data.params.requestId)) {
        const kind = responses.get(data.params.requestId);
        responses.delete(data.params.requestId);
        if (data.params.encodedDataLength > 2 * 1024 * 1024) return;
        void call('Network.getResponseBody', { requestId: data.params.requestId }).then(res => {
          const text = res.base64Encoded ? Buffer.from(res.body || '', 'base64').toString('utf8') : String(res.body || '');
          if (text.length > 3 * 1024 * 1024) return;
          let json; try { json = JSON.parse(text); } catch { return; }
          if (kind === 'profile') {
            const p = normalizeDouyinProfile(json?.user || json?.user_info);
            if (p) capturedProfile = mergeDouyinProfiles(capturedProfile, p);
          } else if (kind === 'search') {
            const list = extractDouyinSearchCandidates(json);
            if (list.length) capturedCandidates = list;
          } else if (kind === 'posts' && Array.isArray(json?.aweme_list) && json.aweme_list.length) {
            const first = json.aweme_list[0];
            const author = normalizeDouyinProfile({ ...(first?.author || {}), ip_location: first?.author?.ip_location || first?.ip_label || '' });
            if (author) capturedProfile = mergeDouyinProfiles(capturedProfile, author);
          }
        }).catch(() => {});
      }
    });

    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('抖音查询浏览器连接超时')), 10000);
      timer.unref();
      socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('抖音查询浏览器连接失败')); }, { once: true });
    });

    const { targetId } = await call('Target.createTarget', { url: 'about:blank' });
    sessionId = (await call('Target.attachToTarget', { targetId, flatten: true })).sessionId;
    await call('Target.setDiscoverTargets', { discover: true }).catch(() => {});
    await call('Network.enable');
    await call('Page.enable');
    await applyStealthToPage(call);
    await call('Network.setBlockedURLs', { urls: ['*.mp4*', '*.m3u8*', '*.m4s*', '*.flv*', '*douyinvod.com/*'] });
    await call('Fetch.enable', { patterns: [{ resourceType: 'Media', requestStage: 'Request' }] });
    await call('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });

    const cookies = parseDouyinCookieLines(cookieText);
    const cookieUsed = cookies.length > 0;
    const digest = cookieTextDigest(cookieText);
    let needCookieSeed = cookieUsed;
    if (persistent && cookieUsed) {
      const prevDigest = readProfileCookieHash(directory);
      if (prevDigest === digest) {
        const stored = await call('Storage.getCookies', {}, '').catch(() => ({ cookies: [] }));
        if (stored?.cookies?.some(c => officialDouyinHost(String(c.domain || '').replace(/^\./, '')))) {
          needCookieSeed = false;
        }
      }
    }
    if (needCookieSeed) {
      await call('Network.setCookies', { cookies });
      if (persistent) writeProfileCookieHash(directory, digest);
    }

    const readDom = () => evaluate(`(() => {
      const text = (document.body?.innerText || '').slice(0, 4000);
      const heading = document.querySelector('h1')?.innerText?.trim() || '';
      const renderEl = document.getElementById('RENDER_DATA');
      const renderData = renderEl ? (renderEl.textContent || '').slice(0, 400000) : '';
      const captchaDetected = Boolean(document.querySelector('iframe[src*="verify"], iframe[src*="captcha"], iframe[src*="rc-verify"], #captcha_container, .captcha_verify_container'));
      const userLinks = [...document.querySelectorAll('a[href*="/user/MS4wLjABAAAA"]')]
        .map(a => ({ href: a.href, text: (a.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 80) }))
        .slice(0, 8);
      return { url: location.href, title: document.title || '', heading, text, renderData, captchaDetected, innerWidth: window.innerWidth, innerHeight: window.innerHeight, userLinks };
    })()`).catch(() => null);

    const activateChallenge = async () => {
      if (!challengeCoordinator || closed) return false;
      clearTimeout(sessionTimer);
      signal?.removeEventListener?.('abort', onAbort);
      await pause(600);
      if (closed) return false;
      handedOff = true;
      const freeSlot = releaseSlot;
      releaseSlot = null;
      freeSlot?.();
      const accepted = challengeCoordinator.activate({
        query: cleanText(query, 100),
        readDom,
        getTargets: getTargetUrls,
        call: (method, params) => call(method, params),
        closeAll
      });
      if (!accepted) {
        handedOff = false;
        closeAll();
        return false;
      }
      return true;
    };

    const handleCaptchaGate = async fallbackMessage => {
      if (challengeCoordinator && await activateChallenge()) {
        return {
          found: false,
          platform: 'douyin',
          query: cleanText(query, 200),
          cookieUsed,
          proxyUsed,
          blocked: 'captcha_required',
          challengeActive: true,
          message: '抖音本次触发了滑块安全验证（验证码中间页），已为管理员保留验证页面 3 分钟。请前往 Web 后台「插件扩展 → 链接解析 → 抖音」手动拖动滑块完成验证，完成后在 QQ 重新发送查询即可。'
        };
      }
      return {
        found: false,
        platform: 'douyin',
        query: cleanText(query, 200),
        cookieUsed,
        proxyUsed,
        blocked: 'captcha_required',
        message: fallbackMessage
      };
    };

    if (parsed.kind === 'search') {
      const homeNav = await call('Page.navigate', { url: 'https://www.douyin.com/' }).catch(() => ({}));
      if (proxyUsed && /ERR_PROXY|ERR_SOCKS|ERR_TUNNEL/i.test(String(homeNav?.errorText || ''))) {
        proxyFailed = true;
      }
      if (!proxyFailed && !blockedReason) {
        const warmDeadline = Math.min(deadline, Date.now() + 2500);
        while (!closed && Date.now() < warmDeadline && !blockedReason) {
          const dom = await readDom();
          const gate = detectDouyinGate(dom, await getTargetUrls());
          if (gate) { blockedReason = gate; break; }
          if (dom && /抖音/.test(dom.title || '')) break;
          await pause(300);
        }
      }
    }

    if (!proxyFailed && !blockedReason) {
      const navParams = parsed.kind === 'search'
        ? { url: parsed.url, referrer: 'https://www.douyin.com/' }
        : { url: parsed.url };
      const navRes = await call('Page.navigate', navParams);
      if (proxyUsed && /ERR_PROXY|ERR_SOCKS|ERR_TUNNEL/i.test(String(navRes?.errorText || ''))) {
        proxyFailed = true;
      }
    }

    let targetSecUid = parsed.secUid || '';
    if (parsed.kind === 'search' && !proxyFailed) {
      const searchDeadline = Math.min(deadline, Date.now() + 9500);
      while (!closed && Date.now() < searchDeadline && !capturedCandidates.length && !blockedReason && !proxyFailed) {
        const dom = await readDom();
        const gate = detectDouyinGate(dom, await getTargetUrls());
        if (gate) { blockedReason = gate; break; }
        if (dom?.userLinks?.length) {
          const seen = new Set();
          for (const link of dom.userLinks) {
            const m = /\/user\/(MS4wLjABAAAA[A-Za-z0-9_-]{8,200})/.exec(link.href);
            if (!m || seen.has(m[1])) continue;
            seen.add(m[1]);
            capturedCandidates.push({ secUid: m[1], nickname: link.text, douyinId: '', signature: '', followerCount: null, totalFavorited: null, awemeCount: null, verify: '', ipLocation: '', profileUrl: `https://www.douyin.com/user/${m[1]}` });
          }
          if (capturedCandidates.length) break;
        }
        await pause(450);
      }
      if (proxyFailed) {
        return {
          found: false, platform: 'douyin', query: cleanText(query, 200), cookieUsed, proxyUsed, blocked: 'proxy_failed',
          message: '抖音 SOCKS5 代理连接失败，请检查家宽代理隧道是否在线或后台「抖音 SOCKS5 代理」地址配置'
        };
      }
      if (blockedReason === 'captcha_required') {
        return await handleCaptchaGate('抖音搜索触发了安全验证/滑块，无法自动绕过，请稍后重试或直接提供博主主页链接');
      }
      if (blockedReason) {
        return {
          found: false, platform: 'douyin', query: cleanText(query, 200), cookieUsed, proxyUsed, blocked: blockedReason,
          message: '抖音要求登录态才能搜索该博主，请在后台更新抖音登录 Cookie 后重试'
        };
      }
      if (!capturedCandidates.length) {
        return {
          found: false, platform: 'douyin', query: cleanText(query, 200), cookieUsed, proxyUsed,
          message: `未在抖音搜索结果中找到与「${parsed.keyword}」匹配的博主（${cookieUsed ? '可能昵称不精确或被风控限流' : '后台尚未配置抖音登录 Cookie，建议扫码登录后再查'}）`
        };
      }
      const kw = parsed.keyword.toLowerCase();
      const exact = capturedCandidates.find(item => (item.douyinId && item.douyinId.toLowerCase() === kw) || (item.nickname && item.nickname.toLowerCase() === kw));
      const picked = exact || capturedCandidates[0];
      if (picked.ipLocation) {
        capturedProfile = picked;
      } else {
        targetSecUid = picked.secUid;
        await call('Page.navigate', { url: `https://www.douyin.com/user/${targetSecUid}`, referrer: parsed.url });
      }
    }

    if (!isUsefulProfile(capturedProfile) && !proxyFailed && !blockedReason) {
      const profileDeadline = Math.min(deadline, Date.now() + 10000);
      let lastDom = null;
      while (!closed && Date.now() < profileDeadline && !isUsefulProfile(capturedProfile) && !blockedReason && !proxyFailed) {
        lastDom = await readDom();
        const gate = detectDouyinGate(lastDom, await getTargetUrls());
        if (gate) { blockedReason = gate; break; }
        const domProfile = extractDouyinDomProfile(lastDom);
        if (domProfile) {
          capturedProfile = mergeDouyinProfiles(capturedProfile, domProfile);
          if (isUsefulProfile(capturedProfile)) break;
        }
        await pause(450);
      }
      if (!capturedProfile && !proxyFailed && lastDom) {
        const domProfile = extractDouyinDomProfile(lastDom);
        if (domProfile && (domProfile.nickname || domProfile.douyinId || domProfile.secUid)) {
          capturedProfile = domProfile;
        }
      }
    }

    if (proxyFailed && !capturedProfile) {
      return {
        found: false, platform: 'douyin', query: cleanText(query, 200), cookieUsed, proxyUsed, blocked: 'proxy_failed',
        message: '抖音 SOCKS5 代理连接失败，请检查家宽代理隧道是否在线或后台「抖音 SOCKS5 代理」地址配置'
      };
    }

    if (blockedReason && !capturedProfile) {
      if (blockedReason === 'captcha_required') {
        return await handleCaptchaGate('抖音主页触发了安全验证/滑块，当前无法自动绕过，未能读取该博主主页数据');
      }
      return {
        found: false, platform: 'douyin', query: cleanText(query, 200), cookieUsed, proxyUsed, blocked: blockedReason,
        message: '抖音主页需要有效登录态才能查看，请在后台「抖音登录」重新扫码后再试'
      };
    }

    if (!capturedProfile) {
      return {
        found: false, platform: 'douyin', query: cleanText(query, 200), cookieUsed, proxyUsed,
        message: '未能从抖音主页获取到该博主的公开资料（可能链接已失效或受平台风控限制）'
      };
    }

    return {
      found: true,
      platform: 'douyin',
      ...capturedProfile,
      ipLocationNote: capturedProfile.ipLocation ? '' : '抖音网页端未展示该账号的 IP 属地（可能该账号近期无公开动态或平台未对当前访问返回属地）',
      candidates: capturedCandidates.length > 1 ? capturedCandidates.slice(0, 5).map(c => ({ nickname: c.nickname, secUid: c.secUid, douyinId: c.douyinId, followerCount: c.followerCount })) : [],
      cookieUsed,
      proxyUsed
    };
  } finally {
    clearTimeout(sessionTimer);
    signal?.removeEventListener?.('abort', onAbort);
    if (!handedOff) closeAll();
  }
}
