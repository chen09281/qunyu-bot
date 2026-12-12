import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildChromiumArgs,
  clearPersistentProfile,
  cookieTextDigest,
  preparePersistentProfile,
  readProfileCookieHash,
  sanitizeDesktopUserAgent,
  startXvfb,
  stealthNewDocumentScript,
  writeProfileCookieHash
} from '../src/xvfb.mjs';
import {
  DouyinChallengeCoordinator,
  detectDouyinGate,
  extractDouyinDomProfile,
  extractDouyinRenderData,
  extractDouyinSearchCandidates,
  lookupDouyinUser
} from '../src/douyin-lookup.mjs';
import { DouyinSession } from '../src/douyin-session.mjs';
import { LinkCookies } from '../src/link-cookies.mjs';
import { socialPlatforms } from '../src/social-links.mjs';
import { createApplication } from '../src/server.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

test('Dockerfile 安装 xvfb 虚拟桌面组件且启动参数区分有头与无头模式', () => {
  const dockerfile = readFileSync(join(root, 'Dockerfile'), 'utf8');
  assert.match(dockerfile, /apk add --no-cache chromium xvfb/);

  const headedArgs = buildChromiumArgs({
    headless: false,
    proxyArgs: ['--proxy-server=socks5://host.docker.internal:17891'],
    profileDir: '/app/data/douyin-browser-profile'
  });
  assert.equal(headedArgs.includes('--headless=new'), false);
  assert.ok(headedArgs.includes('--disable-blink-features=AutomationControlled'));
  assert.ok(headedArgs.includes('--user-data-dir=/app/data/douyin-browser-profile'));
  assert.equal(sanitizeDesktopUserAgent('Mozilla/5.0 HeadlessChrome/131.0 Safari/537.36'), 'Mozilla/5.0 Chrome/131.0 Safari/537.36');

  const headlessArgs = buildChromiumArgs({ headless: true, profileDir: '/tmp/dy' });
  assert.ok(headlessArgs.includes('--headless=new'));
  assert.match(stealthNewDocumentScript(), /webdriver/);
});

test('startXvfb 通过 displayfd 分配显示号，等待各自 socket 就绪', async () => {
  assert.equal(await startXvfb({ bin: '' }), null);

  const firstNum = 123;
  const secondNum = firstNum + 1;
  const ready = new Set();
  const children = [];
  const spawnImpl = (_bin, args, options) => {
    const num = children.length ? secondNum : firstNum;
    const proc = new EventEmitter();
    const fd = new EventEmitter();
    proc.pid = 99999999;
    proc.exitCode = null;
    proc.signalCode = null;
    proc.stderr = { resume() {} };
    proc.stdio = [null, null, null, fd];
    proc.signals = [];
    proc.kill = sig => { proc.signals.push(sig); proc.emit('exit'); };
    children.push({ proc, args, options });
    setTimeout(() => fd.emit('data', Buffer.from(`${num}\n`)), 5);
    setTimeout(() => ready.add(num), 35);
    return proc;
  };
  const options = {
    bin: '/usr/bin/Xvfb',
    timeoutMs: 1000,
    checkExists: path => ready.has(Number(path.match(/X(\d+)$/)?.[1])),
    spawnImpl
  };
  const [first, second] = await Promise.all([startXvfb(options), startXvfb(options)]);
  assert.equal(first.display, `:${firstNum}`);
  assert.equal(second.display, `:${secondNum}`);
  assert.equal(first.env.DISPLAY, first.display);
  assert.deepEqual(children[0].args, ['-displayfd', '3', '-screen', '0', '1280x900x24', '-nolisten', 'tcp', '-ac']);
  assert.deepEqual(children[0].options.stdio, ['ignore', 'ignore', 'pipe', 'pipe']);
  first.close();
  first.close();
  assert.deepEqual(children[0].proc.signals, ['SIGTERM']);
  assert.deepEqual(children[1].proc.signals, []);
  second.close();
});

test('startXvfb 在 displayfd 错误或 socket 未就绪时终止自己的进程', async () => {
  for (const output of ['invalid\n', '54321\n']) {
    const proc = new EventEmitter();
    const fd = new EventEmitter();
    proc.pid = 99999999;
    proc.stderr = { resume() {} };
    proc.stdio = [null, null, null, fd];
    proc.signals = [];
    proc.kill = sig => { proc.signals.push(sig); proc.emit('exit'); };
    const result = startXvfb({
      bin: '/usr/bin/Xvfb',
      timeoutMs: 50,
      checkExists: () => false,
      spawnImpl: () => {
        setTimeout(() => fd.emit('data', Buffer.from(output)), 5);
        return proc;
      }
    });
    assert.equal(await result, null);
    assert.deepEqual(proc.signals, ['SIGTERM']);
  }
});

test('持久化浏览器档案拒绝符号链接、安全移除锁文件、按上限裁剪缓存并可在退出登录时清空', t => {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-profile-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const outside = join(dir, 'outside-secret');
  writeFileSync(outside, 'keep-me');
  const linkedProfile = join(dir, 'linked-profile');
  symlinkSync(outside, linkedProfile);
  assert.throws(() => preparePersistentProfile(linkedProfile), /不能是符号链接/);
  clearPersistentProfile(linkedProfile);
  assert.equal(readFileSync(outside, 'utf8'), 'keep-me');

  const profileDir = join(dir, 'douyin-browser-profile');
  preparePersistentProfile(profileDir);
  mkdirSync(join(profileDir, 'Default', 'Cache'), { recursive: true });
  writeFileSync(join(profileDir, 'Default', 'Cookies'), 'cookie-db');
  writeFileSync(join(profileDir, 'Default', 'Cache', 'blob.bin'), Buffer.alloc(4096, 1));
  symlinkSync(outside, join(profileDir, 'SingletonLock'));
  writeProfileCookieHash(profileDir, cookieTextDigest('sessionid=ABC'));
  assert.equal(readProfileCookieHash(profileDir), cookieTextDigest('sessionid=ABC'));

  preparePersistentProfile(profileDir, { maxCacheBytes: 1024 });
  assert.equal(existsSync(join(profileDir, 'SingletonLock')), false);
  assert.equal(readFileSync(outside, 'utf8'), 'keep-me');
  assert.equal(existsSync(join(profileDir, 'Default', 'Cache')), false);
  assert.equal(readFileSync(join(profileDir, 'Default', 'Cookies'), 'utf8'), 'cookie-db');

  const cookies = new LinkCookies(join(dir, 'link-cookies'), socialPlatforms);
  let clearedCalled = 0;
  const session = new DouyinSession(dir, cookies, {
    available: () => false,
    profileDir,
    onClearProfile: () => { clearedCalled++; }
  });
  t.after(() => session.close());
  session.importCookie('');
  assert.equal(clearedCalled, 1);
  assert.equal(existsSync(profileDir), false);
});

test('detectDouyinGate 准确识别验证码中间页标题与 rc-verifycenter iframe，RENDER_DATA 解析粉丝与属地', () => {
  assert.equal(
    detectDouyinGate({ url: 'https://www.douyin.com/search/xier33?type=user', title: '验证码中间页', text: '    ' }, []),
    'captcha_required'
  );
  assert.equal(
    detectDouyinGate(
      { url: 'https://www.douyin.com/', title: '抖音精选电脑版', text: '推荐视频...' },
      ['https://lf-rc1.yhgfb-cn-static.com/obj/rc-verifycenter/rmc-nocaptcha/v1/index.html']
    ),
    'captcha_required'
  );
  assert.equal(
    detectDouyinGate(
      { url: 'https://www.douyin.com/user/MS4wLjABAAAA1234567890abcd', title: '希尔的抖音', text: '粉丝 12.3万 IP属地：四川' },
      []
    ),
    ''
  );

  const ssrPayload = encodeURIComponent(JSON.stringify({
    app: {
      user: {
        user: {
          secUid: 'MS4wLjABAAAA1234567890abcdef',
          nickname: '希尔',
          uniqueId: 'xier33',
          followerCount: 158000,
          desc: '日常分享',
          ipLocation: 'IP属地：湖北'
        }
      }
    }
  }));
  const extracted = extractDouyinRenderData(ssrPayload);
  assert.equal(extracted.nickname, '希尔');
  assert.equal(extracted.douyinId, 'xier33');
  assert.equal(extracted.followerCount, 158000);
  assert.equal(extracted.ipLocation, '湖北');

  const merged = extractDouyinDomProfile({
    url: 'https://www.douyin.com/user/MS4wLjABAAAA1234567890abcdef',
    title: '希尔的抖音 - 抖音',
    text: '希尔\n抖音号：xier33',
    renderData: ssrPayload
  });
  assert.equal(merged.followerCount, 158000);
  assert.equal(merged.ipLocation, '湖北');

  const searchMixed = extractDouyinSearchCandidates({
    data: [{ aweme_info: { author: { sec_uid: 'MS4wLjABAAAA1234567890abcdef', nickname: '希尔', ip_location: 'IP属地：湖北' } } }]
  });
  assert.equal(searchMixed.length, 1);
  assert.equal(searchMixed[0].nickname, '希尔');
});

test('DouyinChallengeCoordinator 托管人工拖拽验证会话并在通过或取消后释放浏览器资源', async t => {
  let now = 1_000_000;
  let closedCount = 0;
  let gateCleared = false;
  const dispatched = [];
  const coordinator = new DouyinChallengeCoordinator({ now: () => now, ttlMs: 180_000 });
  t.after(() => coordinator.close());

  await assert.rejects(coordinator.view(), /当前没有等待处理/);

  const accepted = coordinator.activate({
    query: 'xier33',
    readDom: async () => ({
      url: 'https://www.douyin.com/search/xier33',
      title: gateCleared ? 'xier33的搜索结果 - 抖音' : '验证码中间页',
      text: gateCleared ? '用户 希尔 粉丝 10万' : '拖动滑块完成拼图',
      innerWidth: 1280,
      innerHeight: 900
    }),
    getTargets: async () => gateCleared ? [] : ['https://lf-rc1.yhgfb-cn-static.com/obj/rc-verifycenter/index.html'],
    call: async (method, params) => {
      if (method === 'Page.captureScreenshot') return { data: 'dGVzdA==' };
      if (method === 'Input.dispatchMouseEvent') dispatched.push(params);
      return {};
    },
    closeAll: () => { closedCount++; }
  });
  assert.equal(accepted, true);
  assert.equal(coordinator.hasActiveChallenge(), true);

  const view = await coordinator.view();
  assert.equal(view.width, 1280);
  assert.match(view.image, /^data:image\/jpeg;base64,/);

  await assert.rejects(coordinator.interact({ type: 'drag', from: { x: -5, y: 10 }, to: { x: 100, y: 10 } }), /坐标无效/);

  gateCleared = true;
  const res = await coordinator.interact({ type: 'drag', from: { x: 400, y: 500 }, to: { x: 560, y: 502 } });
  assert.equal(res.accepted, true);
  assert.equal(res.verified, true);
  assert.equal(res.challenge.state, 'verified');
  assert.equal(res.challenge.active, false);
  assert.equal(closedCount, 1);
  assert.equal(dispatched[0].type, 'mouseMoved');
  assert.equal(dispatched.at(-1).type, 'mouseReleased');
  assert.ok(dispatched.filter(e => e.type === 'mouseMoved' && e.buttons === 1).length >= 20);

  // 查询处于待验证态时立即短路提示，避免并发抢占持久档案
  gateCleared = false;
  coordinator.activate({
    query: '待验证查询',
    readDom: async () => ({ url: 'https://www.douyin.com/', title: '验证码中间页', text: '', innerWidth: 1280, innerHeight: 900 }),
    call: async () => ({}),
    closeAll: () => { closedCount++; }
  });
  const shortCircuit = await lookupDouyinUser('xier33', { executable: '/usr/bin/true', challengeCoordinator: coordinator });
  assert.equal(shortCircuit.found, false);
  assert.equal(shortCircuit.blocked, 'captcha_required');
  assert.equal(shortCircuit.challengeActive, true);

  // 超时自动释放浏览器
  now += 181_000;
  assert.equal(coordinator.hasActiveChallenge(), false);
  assert.equal(coordinator.status().state, 'expired');
  assert.equal(closedCount, 2);
});

test('Web Admin 抖音安全验证 API 受鉴权与同源保护，更换 Cookie 自动取消并清空档案', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-dy-challenge-http-'));
  let closed = false;
  let cleared = false;
  const coordinator = new DouyinChallengeCoordinator({ dataDir: dir });
  const app = await createApplication({
    dataDir: dir,
    initialPassword: 'test1234',
    bilibiliAutoStart: false,
    douyinAutoStart: false,
    douyinChallenge: coordinator,
    douyinOptions: { available: () => false }
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    app.server.closeAllConnections();
    await new Promise(resolve => app.server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
  const baseHeaders = { 'Content-Type': 'application/json', 'X-Admin-Request': '1' };
  const post = (p, data = {}, headers = baseHeaders) => fetch(baseUrl + p, { method: 'POST', headers, body: JSON.stringify(data) });

  assert.equal((await post('/api/links/douyin/challenge')).status, 401);
  assert.equal((await post('/api/links/douyin/challenge/interact', { type: 'cancel' })).status, 401);

  const loginRes = await post('/api/login', { username: 'admin', password: 'test1234' });
  const headers = { ...baseHeaders, Cookie: loginRes.headers.get('set-cookie').split(';')[0] };

  assert.equal((await post('/api/links/douyin/challenge', {}, { ...headers, Origin: 'https://evil.test' })).status, 403);

  mkdirSync(join(dir, 'douyin-browser-profile'), { recursive: true });
  coordinator.activate({
    query: 'xier33',
    readDom: async () => ({ url: 'https://www.douyin.com/', title: cleared ? '结果页' : '验证码中间页', text: cleared ? '粉丝' : '', innerWidth: 1280, innerHeight: 900 }),
    getTargets: async () => [],
    call: async method => method === 'Page.captureScreenshot' ? { data: 'dGVzdA==' } : {},
    closeAll: () => { closed = true; }
  });

  const statusPayload = await (await fetch(baseUrl + '/api/links/douyin', { headers })).json();
  assert.equal(statusPayload.challenge.active, true);
  assert.equal(statusPayload.challenge.query, 'xier33');

  const viewPayload = await (await post('/api/links/douyin/challenge', {}, headers)).json();
  assert.match(viewPayload.image, /^data:image\/jpeg;base64,/);

  cleared = true;
  const dragRes = await (await post('/api/links/douyin/challenge/interact', { type: 'drag', from: { x: 100, y: 200 }, to: { x: 250, y: 200 } }, headers)).json();
  assert.equal(dragRes.verified, true);
  assert.equal(closed, true);

  await post('/api/links/cookies', { platform: 'douyin', content: 'sessionid=FRESH_ACCOUNT' }, headers);
  assert.equal(existsSync(join(dir, 'douyin-browser-profile')), false);
});

test('DouyinChallengeCoordinator 优先局部裁剪验证码区域并在未通过交互后同次返回最新截图', async t => {
  const coordinator = new DouyinChallengeCoordinator({ ttlMs: 180_000 });
  t.after(() => coordinator.close());
  const screenshotCalls = [];
  coordinator.activate({
    query: '白栎Shirly',
    readDom: async () => ({
      url: 'https://www.douyin.com/search/test',
      title: '验证码中间页',
      text: '拖动滑块完成拼图',
      innerWidth: 1280,
      innerHeight: 900
    }),
    getTargets: async () => [],
    call: async (method, params) => {
      if (method === 'Runtime.evaluate') {
        return { result: { value: { x: 420, y: 210, width: 440, height: 360 } } };
      }
      if (method === 'Page.captureScreenshot') {
        screenshotCalls.push(params);
        return { data: 'Y3JvcHBlZA==' };
      }
      return {};
    },
    closeAll: () => {}
  });

  const view = await coordinator.view();
  assert.equal(view.width, 440);
  assert.equal(view.height, 360);
  assert.equal(view.offsetX, 420);
  assert.equal(view.offsetY, 210);
  assert.deepEqual(screenshotCalls[0].clip, { x: 420, y: 210, width: 440, height: 360, scale: 1 });

  const interactRes = await coordinator.interact({ type: 'drag', from: { x: 460, y: 500 }, to: { x: 600, y: 500 } });
  assert.equal(interactRes.accepted, true);
  assert.equal(interactRes.verified, false);
  assert.equal(interactRes.image, 'data:image/jpeg;base64,Y3JvcHBlZA==');
  assert.equal(interactRes.offsetX, 420);
  assert.equal(interactRes.offsetY, 210);
});
