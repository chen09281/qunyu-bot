import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  isPrivateIp,
  validatePublicNavigationUrl,
  assertPublicHost,
  detectPageGate,
  BrowserSlotPool
} from '../src/browser-agent.mjs';
import {
  parseDouyinUserQuery,
  parseDouyinCookieLines,
  normalizeDouyinProfile,
  extractDouyinSearchCandidates,
  extractDouyinDomProfile
} from '../src/douyin-lookup.mjs';
import { douyinProxyArgs } from '../src/douyin-browser.mjs';

test('SSRF 防护严格拦截内网、回环、Docker 网桥、云元数据 IPv4/IPv6 与危险协议', async () => {
  for (const ip of [
    '127.0.0.1', '127.0.1.1', '10.0.0.1', '172.16.0.1', '172.18.0.1', '172.31.255.254',
    '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', [224, 0, 0, 1].join('.'),
    '::1', '::', 'fc00::1', 'fd12:3456::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:172.18.0.1', '::ffff:7f00:0001'
  ]) {
    assert.equal(isPrivateIp(ip), true, `${ip} 应判定为非公网 IP`);
  }
  for (const ip of ['93.184.216.34', '1.1.1.1', '2606:2800:220:1:248:1893:25c8:1946']) {
    assert.equal(isPrivateIp(ip), false, `${ip} 应判定为公网 IP`);
  }

  for (const badUrl of [
    'http://127.0.0.1:6099/',
    'http://172.18.0.1:3000/get_status',
    'http://169.254.169.254/latest/meta-data/',
    'http://localhost/admin',
    'http://napcat.local/',
    'http://host.docker.internal/',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'https://user:pass@example.com/',
    'https://example.com:8443/'
  ]) {
    assert.throws(() => validatePublicNavigationUrl(badUrl), `${badUrl} 应被拒绝`);
  }

  // DNS 解析返回内网地址时必须拦截（防 DNS Rebinding）
  await assert.rejects(
    assertPublicHost('https://rebind.example.com/', { lookup: async () => [{ address: '172.18.0.1', family: 4 }] }),
    /内网或保留地址/
  );
  const ok = await assertPublicHost('https://public.example.com/docs', { lookup: async () => [{ address: '93.184.216.34', family: 4 }] });
  assert.equal(ok.href, 'https://public.example.com/docs');
});

test('页面验证墙检测准确区分人机验证、登录墙与普通公网网页', () => {
  assert.equal(detectPageGate({ title: 'Just a moment...', url: 'https://example.com', text: 'Verify you are human Cloudflare Turnstile' }), 'captcha');
  assert.equal(detectPageGate({ title: '安全验证', url: 'https://www.douyin.com/verify', text: '请拖动滑块完成验证' }), 'captcha');
  assert.equal(detectPageGate({ title: '登录', url: 'https://example.com/login', text: '请先登录后查看内容' }), 'login');
  assert.equal(detectPageGate({ title: '产品文档', url: 'https://example.com/docs', text: '这是一篇公开的技术文档正文。'.repeat(40) }), '');
});

test('BrowserSlotPool 强制单并发排队并正确处理取消与释放', async () => {
  const pool = new BrowserSlotPool(1);
  const release1 = await pool.acquire();
  assert.equal(pool.active, 1);

  const ac = new AbortController();
  const cancelledWait = pool.acquire({ signal: ac.signal, timeoutMs: 5000 });
  ac.abort();
  await assert.rejects(cancelledWait, err => err.cancelled === true);

  let secondAcquired = false;
  const secondPromise = pool.acquire({ timeoutMs: 2000 }).then(release => {
    secondAcquired = true;
    return release;
  });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(secondAcquired, false);

  release1();
  const release2 = await secondPromise;
  assert.equal(secondAcquired, true);
  assert.equal(pool.active, 1);
  release2();
  assert.equal(pool.active, 0);
});

test('抖音查询解析、官方 Cookie 过滤与主页/DOM 资料规范化', () => {
  assert.equal(parseDouyinUserQuery('MS4wLjABAAAA1234567890abcd').kind, 'sec_uid');
  assert.equal(parseDouyinUserQuery('https://www.douyin.com/user/MS4wLjABAAAA1234567890abcd?from=1').secUid, 'MS4wLjABAAAA1234567890abcd');
  assert.equal(parseDouyinUserQuery('https://v.douyin.com/iRNBho6u/').kind, 'url');
  assert.equal(parseDouyinUserQuery('某位测试博主').kind, 'search');
  assert.throws(() => parseDouyinUserQuery('https://evil.example.com/user/MS4wLjABAAAA1234567890abcd'), /抖音官方域名/);

  const cookies = parseDouyinCookieLines([
    '# Netscape HTTP Cookie File',
    '.douyin.com\tTRUE\t/\tTRUE\t0\tsessionid\tabc123',
    '.evil.com\tTRUE\t/\tTRUE\t0\tsessionid\tleak'
  ].join('\n'));
  assert.equal(cookies.length, 1);
  assert.equal(cookies[0].domain, '.douyin.com');

  const profile = normalizeDouyinProfile({
    sec_uid: 'MS4wLjABAAAA1234567890abcd',
    nickname: '测试博主',
    unique_id: 'dy_tester',
    follower_count: 88000,
    ip_location: 'IP属地：广东'
  });
  assert.equal(profile.ipLocation, '广东');
  assert.equal(profile.douyinId, 'dy_tester');

  const candidates = extractDouyinSearchCandidates({
    user_list: [{ user_info: { sec_uid: 'MS4wLjABAAAA1234567890abcd', nickname: '测试博主', ip_location: 'IP属地：浙江' } }]
  });
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].ipLocation, '浙江');

  const domProfile = extractDouyinDomProfile({
    url: 'https://www.douyin.com/user/MS4wLjABAAAA1234567890abcd',
    title: '测试博主的抖音 - 抖音',
    heading: '测试博主',
    text: '测试博主\n抖音号：dy_tester\nIP属地：福建\n关注 10 粉丝 8.8万'
  });
  assert.equal(domProfile.ipLocation, '福建');
  assert.equal(domProfile.douyinId, 'dy_tester');

  assert.deepEqual(douyinProxyArgs(''), []);
  const proxyArgs = douyinProxyArgs('socks5://host.docker.internal:17891/');
  assert.equal(proxyArgs[0], '--proxy-server=socks5://host.docker.internal:17891');
  assert.match(proxyArgs[1], /127\.0\.0\.1/);
  assert.match(proxyArgs[2], /EXCLUDE host\.docker\.internal/);
  for (const badProxy of ['http://127.0.0.1:7890', 'socks5://a:b@127.0.0.1:17891', 'socks5://127.0.0.1:17891/path', 'socks5://127.0.0.1:17891,foo']) {
    assert.throws(() => douyinProxyArgs(badProxy), /SOCKS5/);
  }
});

test('B 站 Python worker bilibili_user 支持 UID/链接/昵称查询与动态 IP 属地提取', () => {
  const py = process.env.LINK_PYTHON || 'python3';
  const script = `
import importlib.util, json
spec = importlib.util.spec_from_file_location('link_worker', 'src/link-worker.py')
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

assert mod.extract_bilibili_uid('163637592') == '163637592'
assert mod.extract_bilibili_uid('https://space.bilibili.com/163637592/dynamic') == '163637592'
assert mod.extract_bilibili_uid('影视飓风') == ''
assert mod.clean_ip_label('IP属地：浙江') == '浙江'

mod.install_network_guard = lambda: None
mod.bilibili_wbi_sign = lambda p: dict(p)
def fake_api(endpoint, params, allow_guest=False):
    if 'search/type' in endpoint:
        return {'result': [{'mid': 946974, 'uname': '<em>影视飓风</em>', 'fans': 10000000, 'usign': '无限进步'}]}
    if endpoint == 'web-interface/card':
        return {'follower': 10000000, 'archive_count': 500, 'like_num': 99999999, 'card': {'name': '影视飓风', 'sign': '无限进步', 'attention': 100, 'Official': {'title': 'bilibili 知名科技UP主'}}}
    if endpoint == 'space/wbi/acc/info':
        return {'name': '影视飓风', 'sign': '无限进步', 'level': 6, 'official': {'title': 'bilibili 知名科技UP主'}}
    if endpoint == 'polymer/web-dynamic/v1/feed/space':
        return {'items': [{'modules': {'module_author': {'pub_time': '2小时前', 'pub_location_text': 'IP属地：浙江'}, 'module_dynamic': {'desc': {'text': '新视频上线'}}}}]}
    return {}
mod.bilibili_api = fake_api
res = mod.bilibili_user({'query': '影视飓风'})
print(json.dumps(res, ensure_ascii=False))
`;
  const stdout = execFileSync(py, ['-c', script], { encoding: 'utf8' });
  const result = JSON.parse(stdout);
  assert.equal(result.found, true);
  assert.equal(result.uid, '946974');
  assert.equal(result.name, '影视飓风');
  assert.equal(result.ipLocation, '浙江');
  assert.equal(result.profileUrl, 'https://space.bilibili.com/946974');
});
