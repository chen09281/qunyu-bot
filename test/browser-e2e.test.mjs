import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApplication } from '../src/server.mjs';
import { chromiumPath } from '../src/douyin-browser.mjs';
import { totpCode } from '../src/totp.mjs';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const built = existsSync(join(rootDir, 'dist', 'index.html'));
const chromeExecutable = chromiumPath();

class CdpClient {
  constructor(ws) {
    this.ws = ws;
    this.seq = 0;
    this.pending = new Map();
    this.errors = [];
    ws.addEventListener('message', event => {
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      if (msg.id) {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(new Error(msg.error.message || 'CDP error'));
        else p.resolve(msg.result || {});
        return;
      }
      if (msg.method === 'Runtime.exceptionThrown') {
        const desc = msg.params?.exceptionDetails?.exception?.description || msg.params?.exceptionDetails?.text || 'Runtime exception';
        this.errors.push(`RuntimeException: ${desc}`);
      } else if (msg.method === 'Log.entryAdded' && msg.params?.entry?.level === 'error') {
        this.errors.push(`BrowserLog(${msg.params.entry.source}): ${msg.params.entry.text}`);
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
        const text = (msg.params.args || []).map(a => a.value ?? a.description ?? '').join(' ');
        this.errors.push(`ConsoleError: ${text}`);
      }
    });
  }
  call(method, params = {}, sessionId = this.sessionId) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 10000);
      timer.unref();
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }
  async evalJs(expression) {
    const res = await this.call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'JS eval failed');
    }
    return res.result?.value;
  }
  async waitFor(expression, timeoutMs = 8000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = await this.evalJs(expression);
      if (value) return value;
      await new Promise(r => setTimeout(r, 50));
    }
    throw new Error(`Timed out waiting for: ${expression}`);
  }
}

async function launchChrome(profileDir) {
  const child = spawn(chromeExecutable, [
    '--headless=new',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-debugging-address=127.0.0.1',
    '--remote-debugging-port=0',
    '--window-size=1280,900',
    `--user-data-dir=${profileDir}`,
    'about:blank'
  ], { stdio: ['ignore', 'ignore', 'pipe'] });

  const endpoint = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Chrome launch timeout')), 15000);
    timer.unref();
    let tail = '';
    const finish = (err, val) => { clearTimeout(timer); child.stderr.off('data', onData); err ? reject(err) : resolve(val); };
    const onData = chunk => {
      tail = (tail + chunk.toString()).slice(-4096);
      const match = /DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[\w-]+)/.exec(tail);
      if (match) finish(null, match[1]);
    };
    child.stderr.on('data', onData);
    child.once('error', err => finish(err));
    child.once('exit', code => finish(new Error(`Chrome exited early (${code})`)));
  });

  const ws = new WebSocket(endpoint);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('WebSocket connect timeout')), 10000);
    timer.unref();
    ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
    ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('WebSocket error')); }, { once: true });
  });

  const cdp = new CdpClient(ws);
  const { targetId } = await cdp.call('Target.createTarget', { url: 'about:blank' }, null);
  cdp.sessionId = (await cdp.call('Target.attachToTarget', { targetId, flatten: true }, null)).sessionId;
  await cdp.call('Runtime.enable');
  await cdp.call('Page.enable');
  await cdp.call('Log.enable');
  await cdp.call('Page.addScriptToEvaluateOnNewDocument', {
    source: `window.__cspViolations = []; document.addEventListener('securitypolicyviolation', e => window.__cspViolations.push(e.violatedDirective + ':' + e.blockedURI));`
  });
  return {
    cdp,
    close: async () => {
      try { ws.close(); } catch {}
      // Chromium can still write to the profile until the process actually exits.
      if (child.exitCode == null && child.signalCode == null && child.kill('SIGKILL')) {
        await new Promise(resolve => child.once('exit', resolve));
      }
    }
  };
}

test('真实 Headless 浏览器端到端冒烟：建号、路由切换、聊天清理、两步登录、工作空间账户与权限', {
  skip: !built ? '需要先运行 npm run build' : (!chromeExecutable ? '本机未安装 Chrome / Chromium' : false)
}, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'qqbot-e2e-data-'));
  const profileDir = mkdtempSync(join(tmpdir(), 'qqbot-e2e-chrome-'));
  const app = await createApplication({
    dataDir,
    bilibiliAutoStart: false,
    douyinAutoStart: false,
    checkinAutoStart: false,
    subscriptionAutoStart: false,
    scheduledChatAutoStart: false,
    serverStatusAutoStart: false,
    operationsAutoStart: false
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;

  // Seed one conversation so ChatsPanel renders a live thread + delete action
  const seeded = app.bot.conversations.begin(
    { self_id: '10000', message_type: 'private', user_id: '20001', sender: { nickname: '测试好友' } },
    '你好，群屿',
    'deepseek-chat',
    'log-e2e-1'
  );
  app.bot.conversations.finish(seeded.turnId, { status: 'sent', reply: '你好！我是测试回复。', tokens: 12 });

  const browser = await launchChrome(profileDir);
  const { cdp } = browser;
  const fillInput = (selector, value) => `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) throw new Error('Missing selector: ' + ${JSON.stringify(selector)});
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`;

  try {
    await cdp.call('Page.navigate', { url: `${baseUrl}/` });
    await cdp.waitFor(`!!document.querySelector('#setup-username')`);
    await cdp.evalJs(fillInput('#setup-code', readFileSync(join(dataDir, 'admin-setup-code.txt'), 'utf8').trim()));
    await cdp.evalJs(fillInput('#setup-username', 'admin'));
    await cdp.evalJs(fillInput('#setup-password', 'StrongPass123!'));
    await cdp.evalJs(fillInput('#setup-confirm', 'StrongPass123!'));
    await cdp.evalJs(`document.querySelector('form button[type="submit"]').click()`);
    await cdp.waitFor(`!!document.querySelector('#page-overview')`);

    // Navigate to Tavern page via sidebar button and check scope mode selector
    await cdp.evalJs(`Array.from(document.querySelectorAll('.nav-item')).find(b => b.textContent.includes('酒馆')).click()`);
    await cdp.waitFor(`!!document.querySelector('.tavern-panel') && !!document.querySelector('.scope-mode-select')`);

    // Navigate to Live Tasks page and verify empty-state right card & refresh button stay steady across 1s polls
    await cdp.evalJs(`Array.from(document.querySelectorAll('.nav-item')).find(b => b.textContent.includes('实时任务')).click()`);
    await cdp.waitFor(`document.querySelector('#page-live .detail-empty')?.textContent?.includes('选择一条任务')`);
    await cdp.evalJs(`(() => {
      const detail = document.querySelector('#page-live .task-detail');
      const refreshBtn = document.querySelector('#page-live .page-heading button');
      window.__liveMutations = 0;
      window.__liveInitialHeight = detail.getBoundingClientRect().height;
      const obs = new MutationObserver(() => { window.__liveMutations++; });
      obs.observe(detail, { childList: true, characterData: true, attributes: true, subtree: true });
      obs.observe(refreshBtn, { attributes: true, attributeFilter: ['disabled'] });
      window.__liveObserver = obs;
    })()`);
    await new Promise(resolve => setTimeout(resolve, 2300));
    const liveCheck = await cdp.evalJs(`(() => {
      window.__liveObserver.disconnect();
      const detail = document.querySelector('#page-live .task-detail');
      return { mutations: window.__liveMutations, heightDelta: Math.abs(detail.getBoundingClientRect().height - window.__liveInitialHeight) };
    })()`);
    assert.deepEqual(liveCheck, { mutations: 0, heightDelta: 0 });

    // Navigate to Plugins -> Fun Workshop & save a toggle
    await cdp.evalJs(`Array.from(document.querySelectorAll('.nav-item')).find(b => b.textContent.includes('插件')).click()`);
    await cdp.waitFor(`!!document.querySelector('#fun-plugin-title')`);
    await cdp.evalJs(`document.querySelector('#fun-plugin-title').closest('button').click()`);
    await cdp.waitFor(`!!document.querySelector('.fun-workspace')`);
    await cdp.evalJs(`document.querySelector('.fun-workspace button.primary').click()`);
    await cdp.waitFor(`document.querySelector('.toast')?.textContent?.includes('群聊娱乐设置已保存')`);

    // Navigate to Chats page, verify prune panel + delete active conversation
    await cdp.evalJs(`Array.from(document.querySelectorAll('.nav-item')).find(b => b.textContent.includes('聊天记录')).click()`);
    await cdp.waitFor(`!!document.querySelector('.chat-prune-box') && document.querySelectorAll('.session-item').length === 1`);
    await cdp.evalJs(`document.querySelector('.session-item').click()`);
    await cdp.waitFor(`!!document.querySelector('.topic-buttons .danger-btn')`);
    await cdp.evalJs(`document.querySelector('.topic-buttons .danger-btn').click()`);
    await cdp.waitFor(`!!document.querySelector('.confirm-actions .danger-primary')`);
    await cdp.evalJs(`document.querySelector('.confirm-actions .danger-primary').click()`);
    await cdp.waitFor(`document.querySelectorAll('.session-item').length === 0`);

    // Navigate to Security page -> update retention days + bind TOTP
    await cdp.evalJs(`Array.from(document.querySelectorAll('.nav-item')).find(b => b.textContent.includes('账号安全')).click()`);
    await cdp.waitFor(`!!document.querySelector('#security-totp-card') && !!document.querySelector('#security-retention-card') && !!document.querySelector('#security-backup-card')`);
    await cdp.evalJs(fillInput('#retention-days-input', '15'));
    await cdp.evalJs(`document.querySelector('#security-retention-card button[type="submit"]').click()`);
    await cdp.waitFor(`document.querySelector('.toast')?.textContent?.includes('15 天')`);
    assert.equal(app.store.config.conversationRetentionDays, 15);

    // Start TOTP setup -> verify data:image/png QR renders cleanly under CSP
    await cdp.evalJs(`document.querySelector('#totp-start-btn').click()`);
    const secret = await cdp.waitFor(`(() => {
      const img = document.querySelector('.totp-qr');
      const codeEl = document.querySelector('.totp-secret');
      if (!img || !img.complete || img.naturalWidth <= 0 || !codeEl) return '';
      return codeEl.textContent.trim();
    })()`);
    assert.ok(secret.length >= 16);

    await cdp.evalJs(fillInput('#security-totp-card input[type="password"]', 'StrongPass123!'));
    await cdp.evalJs(fillInput('#security-totp-card input[inputmode="numeric"]', totpCode(secret)));
    await cdp.evalJs(`document.querySelector('#security-totp-card form button[type="submit"]').click()`);
    const recoveryCount = await cdp.waitFor(`document.querySelectorAll('.recovery-grid code').length`);
    assert.equal(recoveryCount, 6);

    // Log out -> two-step TOTP login in real browser DOM
    await cdp.evalJs(`document.querySelector('#logout').click()`);
    await cdp.waitFor(`!!document.querySelector('#login-username')`);
    await cdp.evalJs(fillInput('#login-username', 'admin'));
    await cdp.evalJs(fillInput('#login-password', 'StrongPass123!'));
    await cdp.evalJs(`document.querySelector('#login-form button[type="submit"]').click()`);
    await cdp.waitFor(`!!document.querySelector('#login-totp')`);
    await cdp.evalJs(fillInput('#login-totp', totpCode(secret)));
    await cdp.evalJs(`document.querySelector('#login-form button[type="submit"]').click()`);
    await cdp.waitFor(`!!document.querySelector('#app-view') && !!document.querySelector('#page-security')`);
    await cdp.evalJs(`Array.from(document.querySelectorAll('.nav-item')).find(b => b.textContent.includes('概览')).click()`);
    await cdp.waitFor(`!!document.querySelector('#page-overview')`);

    await cdp.evalJs(`Array.from(document.querySelectorAll('.nav-item')).find(b => b.textContent.includes('账户管理')).click()`);
    await cdp.waitFor(`document.querySelector('#page-accounts')?.textContent.includes('admin')`);
    const accountPassword = 'MemberPass123!';
    async function createMember(username, roleValue = '') {
      await cdp.evalJs(fillInput('#workspace-username', username));
      await cdp.evalJs(fillInput('#workspace-password', accountPassword));
      if (roleValue) {
        await cdp.evalJs(`(() => { const el = document.querySelector('#workspace-role');
          el.value = ${JSON.stringify(roleValue)}; el.dispatchEvent(new Event('change', { bubbles: true })); })()`);
      }
      await cdp.evalJs(`document.querySelector('#page-accounts form button[type="submit"]').click()`);
      await cdp.waitFor(`Array.from(document.querySelectorAll('#page-accounts .account-row')).some(row => row.textContent.includes(${JSON.stringify(username)}))`);
    }
    await createMember('viewer_browser');
    await createMember('operator_browser');
    await cdp.evalJs(`Array.from(document.querySelectorAll('#page-accounts .account-row')).find(row => row.textContent.includes('operator_browser')).querySelector('button').click()`);
    await cdp.evalJs(`(() => { const el = document.querySelector('#workspace-role');
      el.value = 'operator'; el.dispatchEvent(new Event('change', { bubbles: true }));
      document.querySelector('#page-accounts form button[type="submit"]').click(); })()`);
    await cdp.waitFor(`Array.from(document.querySelectorAll('#page-accounts .account-row')).find(row => row.textContent.includes('operator_browser'))?.textContent.includes('运营员')`);
    await createMember('maintainer_browser', 'maintainer');
    await createMember('admin_browser', 'admin');

    async function loginMember(username) {
      await cdp.evalJs(`document.querySelector('#logout').click()`);
      await cdp.waitFor(`!!document.querySelector('#login-username')`);
      await cdp.evalJs(`if (location.hash && location.hash !== '#overview') location.hash = '#overview'`);
      await cdp.evalJs(fillInput('#login-username', username));
      await cdp.evalJs(fillInput('#login-password', accountPassword));
      await cdp.evalJs(`document.querySelector('#login-form button[type="submit"]').click()`);
      await cdp.waitFor(`!!document.querySelector('#page-workspace-overview')`);
      assert.equal(await cdp.evalJs(`!!document.querySelector('a[href="/health-monitor/"]')`), false);
    }
    await loginMember('operator_browser');
    assert.equal(await cdp.evalJs(`!!document.querySelector('.connection-pill')`), false);
    await cdp.evalJs(`location.hash = '#operation'`);
    await cdp.waitFor(`!!document.querySelector('#page-workspace-operation .limited-status button')`);
    await cdp.evalJs(`document.querySelector('#page-workspace-operation .limited-status button').click()`);
    await cdp.waitFor(`!!document.querySelector('.confirm-actions .primary')`);
    await cdp.evalJs(`document.querySelector('.confirm-actions .primary').click()`);
    await cdp.waitFor(`document.querySelector('#page-workspace-operation .limited-status')?.textContent.includes('已启用')`);
    assert.equal(app.store.config.enabled, true);

    await loginMember('maintainer_browser');
    assert.equal(await cdp.evalJs(`!!document.querySelector('.connection-pill')`), true);
    await cdp.evalJs(`location.hash = '#connection'`);
    await cdp.waitFor(`!!document.querySelector('#page-connection .napcat-panel')`);
    assert.equal(await cdp.evalJs(`!!document.querySelector('#connection-form, #napcat-qq-logout')`), false);
    await cdp.evalJs(`location.hash = '#plugins/health-planner'`);
    await cdp.waitFor(`location.hash === '#overview' && !!document.querySelector('#page-workspace-overview')`);

    await loginMember('admin_browser');
    assert.equal(await cdp.evalJs(`!!document.querySelector('.connection-pill')`), false);
    await cdp.evalJs(`location.hash = '#whitelist'`);
    await cdp.waitFor(`!!document.querySelector('#page-whitelist')`);
    assert.equal(await cdp.evalJs(`document.querySelectorAll('#page-whitelist .whitelist-tabs button').length`), 1);
    await cdp.evalJs(`location.hash = '#plugins'`);
    await cdp.waitFor(`!!document.querySelector('#page-plugins')`);
    assert.equal(await cdp.evalJs(`!!document.querySelector('#health-planner-plugin-title, #checkin-plugin-title, #links-plugin-title')`), false);
    await cdp.evalJs(`location.hash = '#plugins/health-planner'`);
    await cdp.waitFor(`location.hash === '#plugins' && !!document.querySelector('#page-plugins')`);
    await cdp.evalJs(`location.hash = '#tavern'`);
    await cdp.waitFor(`!!document.querySelector('.tavern-panel')`);
    assert.equal(await cdp.evalJs(`document.querySelector('.tavern-panel')?.textContent.includes('私聊专属角色绑定')`), false);

    await loginMember('viewer_browser');
    assert.equal(await cdp.evalJs(`Array.from(document.querySelectorAll('nav .nav-item')).length`), 1);
    for (const restrictedPage of ['#operation', '#accounts', '#plugins/health-planner']) {
      await cdp.evalJs(`location.hash = ${JSON.stringify(restrictedPage)}`);
      await cdp.waitFor(`location.hash === '#overview' && !!document.querySelector('#page-workspace-overview')`);
    }
    await cdp.evalJs(`location.hash = '#my-account'`);
    await cdp.waitFor(`document.querySelector('.content h1')?.textContent.includes('我的账号')`);

    // 成员在我的账号页修改密码并使用新密码重新登录
    const newMemberPassword = 'MemberPass456!';
    await cdp.evalJs(fillInput('#page-my-account input[autocomplete="current-password"]', accountPassword));
    await cdp.evalJs(fillInput('#page-my-account input[autocomplete="new-password"]', newMemberPassword));
    await cdp.evalJs(`const inputs = document.querySelectorAll('#page-my-account input[autocomplete="new-password"]');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(inputs[1], ${JSON.stringify(newMemberPassword)});
      inputs[1].dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('#page-my-account form button[type="submit"]').click();`);
    await cdp.waitFor(`!!document.querySelector('#login-username')`);
    await cdp.evalJs(fillInput('#login-username', 'viewer_browser'));
    await cdp.evalJs(fillInput('#login-password', newMemberPassword));
    await cdp.evalJs(`document.querySelector('#login-form button[type="submit"]').click()`);
    await cdp.waitFor(`!!document.querySelector('#page-my-account')`);
    await cdp.evalJs(`document.querySelector('#page-my-account .page-heading button').click()`);
    await cdp.waitFor(`!!document.querySelector('#page-workspace-overview')`);

    // 主账户回到账户管理，执行筛选、停用与永久删除
    await cdp.evalJs(`document.querySelector('#logout').click()`);
    await cdp.waitFor(`!!document.querySelector('#login-username')`);
    await cdp.evalJs(fillInput('#login-username', 'admin'));
    await cdp.evalJs(fillInput('#login-password', 'StrongPass123!'));
    await cdp.evalJs(`document.querySelector('#login-form button[type="submit"]').click()`);
    await cdp.waitFor(`!!document.querySelector('#login-totp')`);
    await cdp.evalJs(fillInput('#login-totp', totpCode(secret)));
    await cdp.evalJs(`document.querySelector('#login-form button[type="submit"]').click()`);
    await cdp.waitFor(`!!document.querySelector('#app-view')`);
    // 模拟另一台设备保持 viewer_browser 在线会话
    const peerLogin = await fetch(`${baseUrl}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Admin-Request': '1' },
      body: JSON.stringify({ username: 'viewer_browser', password: newMemberPassword, rememberMe: false })
    });
    assert.equal(peerLogin.status, 200);
    const peerCookie = peerLogin.headers.get('set-cookie').split(';')[0];

    await cdp.evalJs(`Array.from(document.querySelectorAll('.nav-item')).find(b => b.textContent.includes('账户管理')).click()`);
    await cdp.waitFor(`!!document.querySelector('#page-accounts .account-row')`);

    await cdp.evalJs(fillInput('#page-accounts input[type="search"]', 'viewer_browser'));
    await cdp.waitFor(`document.querySelectorAll('#page-accounts .account-row').length === 1 && document.querySelector('#page-accounts .account-row').textContent.includes('1 个在线会话')`);

    await cdp.evalJs(`Array.from(document.querySelector('#page-accounts .account-row').querySelectorAll('button')).find(b => b.textContent.trim() === '强制下线').click()`);
    await cdp.waitFor(`!!document.querySelector('.confirm-actions .primary')`);
    await cdp.evalJs(`document.querySelector('.confirm-actions .primary').click()`);
    await cdp.waitFor(`document.querySelector('#page-accounts .account-notice')?.textContent.includes('已强制下线')`);
    assert.equal((await fetch(`${baseUrl}/api/session`, { headers: { Cookie: peerCookie } })).status, 401);

    await cdp.evalJs(`Array.from(document.querySelector('#page-accounts .account-row').querySelectorAll('button')).find(b => b.textContent.trim() === '停用').click()`);
    await cdp.waitFor(`!!document.querySelector('.confirm-actions .primary')`);
    await cdp.evalJs(`document.querySelector('.confirm-actions .primary').click()`);
    await cdp.waitFor(`document.querySelector('#page-accounts .account-row')?.textContent.includes('已停用')`);

    await cdp.evalJs(`Array.from(document.querySelector('#page-accounts .account-row').querySelectorAll('button')).find(b => b.textContent.trim() === '删除').click()`);
    await cdp.waitFor(`!!document.querySelector('.confirm-actions .primary')`);
    await cdp.evalJs(`document.querySelector('.confirm-actions .primary').click()`);
    await cdp.waitFor(`document.querySelectorAll('#page-accounts .account-row').length === 0`);

    const cspViolations = await cdp.evalJs(`window.__cspViolations`);
    assert.deepEqual(cspViolations, []);
    assert.deepEqual(cdp.errors, []);
  } finally {
    await browser.close();
    await new Promise(resolve => { app.server.close(resolve); app.server.closeAllConnections(); });
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(profileDir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('健康监看从上传接口显示最新手表记录，支持高频采样展开、刷新保留日期及用户隔离', {
  skip: !chromeExecutable && '需要 Chrome / Chromium'
}, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-watch-page-'));
  const app = await createApplication({
    dataDir: join(dir, 'data'), initialPassword: 'watch-page-test',
    healthPlannerAutoStart: false, scheduledChatAutoStart: false, checkinAutoStart: false,
    subscriptionAutoStart: false, bilibiliAutoStart: false, douyinAutoStart: false,
    operationsAutoStart: false, serverStatusAutoStart: false
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    app.bot.close();
    await new Promise(resolve => { app.server.close(resolve); app.server.closeAllConnections(); });
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const owner = app.healthPlannerStore.ensureUser('41001', { userName: '手表测试用户' });
  app.healthPlannerStore.ensureUser('41002', { userName: '尚未上传的用户' });
  const heartRates = Array.from({ length: 95 }, (_, index) => {
    const startMs = Date.parse('2026-03-08T07:00:00+08:00') + index * 60_000;
    const iso = new Date(startMs).toISOString();
    return { start: iso, end: iso, value: 62 + (index % 25), source: 'Demo Watch' };
  });
  const day08Payload = {
    schemaVersion: 1,
    date: '2026-03-08',
    timeZone: 'Asia/Shanghai',
    collectedAt: '2026-03-08T09:00:00+08:00',
    metrics: {
      stepCount: { unit: 'count', samples: [{ start: '2026-03-08T07:15:00+08:00', end: '2026-03-08T07:15:00+08:00', value: 845, source: 'Demo Watch' }] },
      heartRate: { unit: 'bpm', samples: heartRates }
    },
    sleep: [
      { stage: 'asleepDeep', start: '2026-03-07T23:30:00+08:00', end: '2026-03-08T01:00:00+08:00', source: 'Demo Watch' },
      { stage: 'asleepCore', start: '2026-03-08T01:00:00+08:00', end: '2026-03-08T04:30:00+08:00', source: 'Demo Watch' }
    ],
    workouts: [
      { type: 'Running', start: '2026-03-08T07:30:00+08:00', end: '2026-03-08T08:00:00+08:00', durationMin: 30, distanceKm: 5.2, activeEnergyKcal: 310, source: 'Demo Watch' }
    ]
  };
  const day09Payload = {
    schemaVersion: 1,
    date: '2026-03-09',
    timeZone: 'Asia/Shanghai',
    collectedAt: '2026-03-09T07:15:00+08:00',
    metrics: {
      stepCount: { unit: 'count', samples: [{ start: '2026-03-09T07:15:00+08:00', end: '2026-03-09T07:15:00+08:00', value: 957, source: 'Demo Watch' }] }
    }
  };
  for (const payload of [day08Payload, day09Payload]) {
    const response = await fetch(base + '/bridge/health/watch-day', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + owner.syncToken },
      body: JSON.stringify(payload)
    });
    assert.equal(response.status, 200);
  }
  const login = await fetch(base + '/api/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-admin-request': '1' },
    body: JSON.stringify({ username: 'admin', password: 'watch-page-test' })
  });
  assert.equal(login.status, 200);
  const [name, value] = login.headers.get('set-cookie').split(';')[0].split('=');
  const browser = await launchChrome(join(dir, 'browser'));
  try {
    const { cdp } = browser;
    await cdp.call('Network.setCookie', { name, value, url: base, httpOnly: true });
    await cdp.call('Page.navigate', { url: base + '/health-monitor/' });
    const content = "document.querySelector('#watch-content')?.innerText";
    await cdp.waitFor(content + "?.includes('957')");
    assert.match(await cdp.evalJs(content), /步数/);

    // 切换至历史日期 2026-03-08，检查中文单位、睡眠分期、训练汇总与 95 条心率采样展开分页
    await cdp.evalJs(`const date = document.querySelector('#watch-date');
      date.value = '2026-03-08'; date.dispatchEvent(new Event('change', { bubbles: true }));`);
    await cdp.waitFor(content + "?.includes('845')");
    const day08Text = await cdp.evalJs(content);
    assert.doesNotMatch(day08Text, /957/);
    assert.match(day08Text, /次\/分/);
    assert.match(day08Text, /深度睡眠\s*90\s*分钟/);
    assert.match(day08Text, /展开采样明细（共 95 条）/);

    // 展开高频心率采样明细，分三步加载完 95 条记录并隐藏分页按钮
    await cdp.evalJs("Array.from(document.querySelectorAll('.watch-samples summary')).find(el => el.textContent.includes('95 条')).click()");
    await cdp.waitFor("Array.from(document.querySelectorAll('.watch-samples')).find(el => el.textContent.includes('95 条'))?.querySelectorAll('.watch-sample-list > div').length === 40");
    assert.equal(await cdp.evalJs("Array.from(document.querySelectorAll('.watch-samples')).find(el => el.textContent.includes('95 条')).querySelector('.watch-more').hidden"), false);
    await cdp.evalJs("Array.from(document.querySelectorAll('.watch-samples')).find(el => el.textContent.includes('95 条')).querySelector('.watch-more').click()");
    await cdp.waitFor("Array.from(document.querySelectorAll('.watch-samples')).find(el => el.textContent.includes('95 条')).querySelectorAll('.watch-sample-list > div').length === 80");
    await cdp.evalJs("Array.from(document.querySelectorAll('.watch-samples')).find(el => el.textContent.includes('95 条')).querySelector('.watch-more').click()");
    await cdp.waitFor("Array.from(document.querySelectorAll('.watch-samples')).find(el => el.textContent.includes('95 条')).querySelectorAll('.watch-sample-list > div').length === 95");
    assert.equal(await cdp.evalJs("Array.from(document.querySelectorAll('.watch-samples')).find(el => el.textContent.includes('95 条')).querySelector('.watch-more').hidden"), true);

    // 点击顶部「刷新数据」重新拉取整页，必须保留当前选中的 2026-03-08 而不是跳回最新日期 2026-03-09
    await cdp.evalJs(`window.__watchReloadToken = 1;
      document.querySelector('#refresh-button').click();`);
    await cdp.waitFor("document.querySelector('#watch-status')?.innerText.includes('2026-03-08') && document.querySelector('#watch-content')?.innerText.includes('845')");
    assert.equal(await cdp.evalJs("document.querySelector('#watch-date').value"), '2026-03-08');
    assert.doesNotMatch(await cdp.evalJs(content), /957/);

    // 输入一个没有上传记录的日期，应显示清晰空状态
    await cdp.evalJs(`const custom = document.querySelector('#watch-custom-date');
      custom.value = '2026-03-01'; custom.dispatchEvent(new Event('change', { bubbles: true }));`);
    await cdp.waitFor("document.querySelector('#watch-status')?.innerText.includes('2026-03-01') && document.querySelector('#watch-status')?.innerText.includes('尚未上传')");
    assert.equal(await cdp.evalJs("document.querySelector('#watch-content').children.length"), 0);

    // 切换到另一位尚未上传的用户后清空上一人的数据
    await cdp.evalJs("Array.from(document.querySelectorAll('#user-list button')).find(b => b.textContent.includes('41002')).click()");
    await cdp.waitFor("document.querySelector('#watch-status')?.innerText.match(/暂无|尚无|尚未|没有|还未|未上传/) && document.querySelector('#watch-user')?.innerText.includes('41002')");
    assert.doesNotMatch(await cdp.evalJs(content), /845|957/);
    assert.deepEqual(await cdp.evalJs('window.__cspViolations'), []);
  } finally {
    await browser.close();
  }
});
