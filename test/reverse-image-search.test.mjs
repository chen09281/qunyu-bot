import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { defaultConfig, publicConfig, validatePatch } from '../src/config.mjs';
import {
  parseBaiduGraphHtml,
  reverseImageSearch,
  searchBaiduImage,
  searchGoogleLensSerpApi
} from '../src/reverse-image-search.mjs';
import { AgentToolRunner, agentToolsPlan } from '../src/agent-tools.mjs';
import { Bot } from '../src/bot.mjs';
import { Conversations } from '../src/conversations.mjs';
import { createApplication } from '../src/server.mjs';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

const wait = async check => {
  for (let i = 0; i < 300; i++) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('任务未完成');
};

test('parseBaiduGraphHtml 解析 cardData 与降级外链，并过滤百度站内导航链接', () => {
  const html = `
    <html><head><script>
      window.cardData = [
        {
          "cardName": "guess",
          "tplData": {
            "guessWord": "薇薇安娜 明日方舟 cos",
            "sameList": [
              { "title": "微博正文 - 宫本樱 薇薇安娜 还愿礼", "fromUrl": "https://weibo.com/123456/AbCdEf", "source": "weibo.com" },
              { "title": "百度识图内部链接", "fromUrl": "https://graph.baidu.com/pcpage/similar?sign=1", "source": "graph.baidu.com" }
            ],
            "simiList": [
              { "fromPageTitle": "宫本樱_sakuracyan on X", "url": "https://x.com/sakuracyan_/status/999", "abstract": "Viviana cosplay" }
            ]
          }
        }
      ];
    </script></head><body></body></html>
  `;
  const parsed = parseBaiduGraphHtml(html);
  assert.equal(parsed.guess, '薇薇安娜 明日方舟 cos');
  assert.equal(parsed.matches.length, 2);
  assert.equal(parsed.matches[0].url, 'https://weibo.com/123456/AbCdEf');
  assert.equal(parsed.matches[1].url, 'https://x.com/sakuracyan_/status/999');

  const fallbackHtml = `
    <a href="https://graph.baidu.com/help">帮助中心</a>
    <a href="https://space.bilibili.com/778899">博主 B 站主页</a>
    <a href="https://baike.baidu.com/item/薇薇安娜">薇薇安娜_百度百科</a>
  `;
  const fallback = parseBaiduGraphHtml(fallbackHtml);
  assert.equal(fallback.matches.length, 2);
  assert.equal(fallback.matches[0].url, 'https://space.bilibili.com/778899');
  assert.equal(fallback.matches[1].url, 'https://baike.baidu.com/item/%E8%96%87%E8%96%87%E5%AE%89%E5%A8%9C');
});

test('searchBaiduImage 支持上传解析、沙箱浏览器兜底，遇验证码直接停止不绕过', async () => {
  // 1) 直传 + HTML 解析命中
  const okFetch = async url => {
    if (String(url).includes('/upload')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ status: 0, data: { url: 'https://graph.baidu.com/s?card_key=1' } })
      };
    }
    return {
      ok: true,
      status: 200,
      text: async () => `<script>window.cardData=[{"tplData":{"guessWord":"薇薇安娜","sameList":[{"title":"原帖","url":"https://weibo.com/1/2"}]}}];</script>`
    };
  };
  const hit = await searchBaiduImage({ imageBuffer: TINY_PNG, mime: 'image/png', fetchImpl: okFetch });
  assert.equal(hit.ok, true);
  assert.equal(hit.guess, '薇薇安娜');
  assert.equal(hit.matches[0].url, 'https://weibo.com/1/2');

  // 2) 遇到验证码直接停止，不调用 browserFallback
  let fallbackCalled = 0;
  const captchaFetch = async url => {
    if (String(url).includes('/upload')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ status: 0, data: { url: 'https://graph.baidu.com/s?card_key=captcha' } })
      };
    }
    return {
      ok: true,
      status: 200,
      text: async () => '<html><body>请完成安全验证，拖动滑块继续访问</body></html>'
    };
  };
  const blocked = await searchBaiduImage({
    imageBuffer: TINY_PNG,
    fetchImpl: captchaFetch,
    browserFallback: async () => { fallbackCalled++; return null; }
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.gate, 'captcha');
  assert.equal(fallbackCalled, 0);

  // 3) GET 无静态 cardData 时回退 browserFallback 渲染提取
  const spaFetch = async url => {
    if (String(url).includes('/upload')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ status: 0, data: { url: 'https://graph.baidu.com/s?card_key=spa' } })
      };
    }
    return { ok: true, status: 200, text: async () => '<html><body><div id="app"></div></body></html>' };
  };
  const spaRes = await searchBaiduImage({
    imageBuffer: TINY_PNG,
    fetchImpl: spaFetch,
    browserFallback: async () => ({
      title: '百度识图结果',
      text: '猜你想找：宫本樱\n相似图片',
      links: [{ text: '宫本樱_sakuracyan 的微博', url: 'https://weibo.com/u/9988' }]
    })
  });
  assert.equal(spaRes.ok, true);
  assert.equal(spaRes.guess, '宫本樱');
  assert.equal(spaRes.matches[0].url, 'https://weibo.com/u/9988');
});

test('searchGoogleLensSerpApi 解析结果、拦截内网图片 URL 并在错误中脱敏 API Key', async () => {
  const privateBlocked = await searchGoogleLensSerpApi({
    imageUrl: 'http://127.0.0.1/secret.png',
    serpApiKey: 'SERP_SECRET_KEY'
  });
  assert.equal(privateBlocked.ok, false);
  assert.match(privateBlocked.error, /公网/);

  const errorLeakRes = await searchGoogleLensSerpApi({
    imageUrl: 'https://example.com/a.jpg',
    serpApiKey: 'SERP_SECRET_KEY',
    fetchImpl: async () => { throw new Error('connect failed key=SERP_SECRET_KEY'); }
  });
  assert.equal(errorLeakRes.ok, false);
  assert.equal(errorLeakRes.error.includes('SERP_SECRET_KEY'), false);

  const okRes = await searchGoogleLensSerpApi({
    imageUrl: 'https://example.com/a.jpg',
    serpApiKey: 'SERP_SECRET_KEY',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        knowledge_graph: [{ title: 'Viviana', subtitle: 'Arknights', link: 'https://prts.wiki/w/薇薇安娜' }],
        visual_matches: [{ title: '宫本樱_sakuracyan on X', link: 'https://x.com/sakuracyan_/status/1', source: 'X' }],
        text_results: [{ text: '明日方舟' }]
      })
    })
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.guess, 'Viviana · Arknights');
  assert.equal(okRes.matches.length, 2);
  assert.deepEqual(okRes.textResults, ['明日方舟']);
});

test('reverseImageSearch 遵循方案 3：优先百度，结果充足不调 Lens，不足/受阻且有 Key 时补充 Google Lens', async () => {
  let lensCalls = 0;
  const fullBaidu = async () => ({
    ok: true,
    engine: 'baidu',
    guess: '薇薇安娜',
    matches: [
      { title: 'A', url: 'https://example.com/1', engine: 'baidu' },
      { title: 'B', url: 'https://example.com/2', engine: 'baidu' },
      { title: 'C', url: 'https://example.com/3', engine: 'baidu' }
    ]
  });
  const countLens = async () => {
    lensCalls++;
    return {
      ok: true,
      engine: 'google_lens',
      guess: 'Viviana',
      matches: [
        { title: 'C dup', url: 'https://example.com/3', engine: 'google_lens' },
        { title: 'D X Post', url: 'https://x.com/sakuracyan_/status/2', engine: 'google_lens' }
      ]
    };
  };

  // 1) auto 模式：百度命中 3 条，不消耗 SerpApi
  const autoSufficient = await reverseImageSearch({
    imageBuffer: TINY_PNG,
    imageUrl: 'https://gchat.qpic.cn/test.jpg',
    serpApiKey: 'key',
    engine: 'auto',
    baiduImpl: fullBaidu,
    googleLensImpl: countLens
  });
  assert.deepEqual(autoSufficient.enginesTried, ['baidu']);
  assert.equal(lensCalls, 0);
  assert.equal(autoSufficient.matches.length, 3);

  // 2) auto 模式：百度仅 1 条（或触发验证码），自动补充 Google Lens 并按 URL 去重
  const sparseBaidu = async () => ({
    ok: true,
    engine: 'baidu',
    guess: 'Cosplay',
    matches: [{ title: 'C', url: 'https://example.com/3', engine: 'baidu' }]
  });
  const autoAugmented = await reverseImageSearch({
    imageBuffer: TINY_PNG,
    imageUrl: 'https://gchat.qpic.cn/test.jpg',
    serpApiKey: 'key',
    engine: 'auto',
    baiduImpl: sparseBaidu,
    googleLensImpl: countLens
  });
  assert.deepEqual(autoAugmented.enginesTried, ['baidu', 'google_lens']);
  assert.equal(lensCalls, 1);
  assert.equal(autoAugmented.matches.length, 2);

  // 3) both 模式：即使百度充足也会交叉调用 Google Lens；无 Key 时优雅降级
  const bothWithKey = await reverseImageSearch({
    imageBuffer: TINY_PNG,
    imageUrl: 'https://gchat.qpic.cn/test.jpg',
    serpApiKey: 'key',
    engine: 'both',
    baiduImpl: fullBaidu,
    googleLensImpl: countLens
  });
  assert.deepEqual(bothWithKey.enginesTried, ['baidu', 'google_lens']);
  assert.equal(bothWithKey.matches.length, 4);

  const bothWithoutKey = await reverseImageSearch({
    imageBuffer: TINY_PNG,
    imageUrl: 'https://gchat.qpic.cn/test.jpg',
    serpApiKey: '',
    engine: 'both',
    baiduImpl: fullBaidu,
    googleLensImpl: countLens
  });
  assert.deepEqual(bothWithoutKey.enginesTried, ['baidu']);
  assert.match(bothWithoutKey.warnings[0], /未配置 SerpApi Key/);
});

test('配置校验支持 reverseImageSearchEnabled 与 serpApiKey 脱敏及保留', () => {
  const base = defaultConfig();
  assert.equal(base.reverseImageSearchEnabled, true);
  assert.equal(base.serpApiKey, '');
  assert.throws(() => validatePatch(base, { reverseImageSearchEnabled: 'yes' }), /布尔值/);
  assert.throws(() => validatePatch(base, { serpApiKey: 'abc\ndef' }), /换行/);

  const saved = validatePatch(base, { reverseImageSearchEnabled: false, serpApiKey: 'serp-123' });
  assert.equal(saved.reverseImageSearchEnabled, false);
  assert.equal(saved.serpApiKey, 'serp-123');

  const kept = validatePatch(saved, { serpApiKey: '   ', reverseImageSearchEnabled: true });
  assert.equal(kept.serpApiKey, 'serp-123');
  assert.equal(kept.reverseImageSearchEnabled, true);

  const pub = publicConfig(kept);
  assert.equal(pub.serpApiKey, undefined);
  assert.equal(pub.serpApiKeyConfigured, true);
});

test('AgentToolRunner 与 Bot 贯通原图反查、看图后二次搜索及 15 分钟追问模型路由与缓存', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-revimg-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const baseCfg = {
    ...defaultConfig(),
    allowedGroups: ['10003'],
    enabled: true,
    cooldownSeconds: 0,
    deepseekKey: 'ds-key',
    model: 'deepseek-flash',
    visionModel: 'gemini-4-hydrogen-medium',
    webSearchEnabled: true,
    reverseImageSearchEnabled: true,
    serpApiKey: 'serp-test-key'
  };

  // 普通无图闲聊零工具；有图自动开放 reverse_image_search + web_search
  assert.equal(agentToolsPlan('你好', [], baseCfg, { isPrivate: false, groupId: '10003' }).tools.length, 0);
  const imgPlan = agentToolsPlan('这是哪位博主', [], baseCfg, { isPrivate: false, groupId: '10003' }, { hasImages: true, hasWebSearch: true });
  assert.equal(imgPlan.reverseImage, true);
  assert.equal(imgPlan.webSearch, true);
  assert.ok(imgPlan.maxRounds >= 5);

  let reverseCalls = 0;
  let searchToolQueries = [];
  const runner = new AgentToolRunner({
    reverseImageSearch: async ({ engine }) => {
      reverseCalls++;
      return {
        ok: true,
        enginesTried: [engine === 'auto' ? 'baidu' : engine],
        guess: '薇薇安娜 还愿礼 cos',
        matches: [{ title: '宫本樱_sakuracyan on X', url: 'https://x.com/sakuracyan_/status/1' }]
      };
    }
  });

  const convs = new Conversations(join(dir, 'chats.sqlite'));
  const bot = new Bot({ config: baseCfg }, convs, undefined, undefined, { agentTools: runner });
  t.after(() => bot.close());

  bot.prepareInputImages = async urls => ({
    images: ['data:image/png;base64,' + TINY_PNG.toString('base64')],
    originals: [{ index: 1, url: urls[0], buffer: TINY_PNG, mime: 'image/png' }],
    notes: '测试图',
    stats: { imageSizes: '1x1', imageDetailCrops: 0, imageModelInputs: 1 }
  });

  const sent = [];
  const modelRequests = [];
  bot.onebot = async (_action, params) => { sent.push(params); };
  bot.request = async (url, body) => {
    if (url.endsWith('/v1/tools/search')) {
      searchToolQueries.push(body.query);
      return { results: [{ title: '宫本樱 微博与 X 账号', url: 'https://weibo.com/u/12345', summary: '明日方舟 薇薇安娜 还愿礼' }] };
    }
    modelRequests.push(body);
    // 第1轮：第1步调 reverse_image_search；第2步调 web_search；第3步输出最终答复
    const userPromptText = typeof body.messages.at(-1)?.content === 'string'
      ? body.messages.at(-1).content
      : body.messages.at(-1)?.content?.[0]?.text || '';
    const lastRole = body.messages.at(-1)?.role;
    if (lastRole === 'user' && userPromptText.includes('这是哪位博主')) {
      return {
        choices: [{
          message: {
            content: '',
            tool_calls: [{ id: 'tc_rev_1', type: 'function', function: { name: 'reverse_image_search', arguments: '{"image_index":1,"engine":"auto"}' } }]
          }
        }],
        usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 }
      };
    }
    if (lastRole === 'tool' && body.messages.some(m => m.tool_call_id === 'tc_rev_1') && !body.messages.some(m => m.tool_call_id === 'tc_web_1')) {
      return {
        choices: [{
          message: {
            content: '',
            tool_calls: [{ id: 'tc_web_1', type: 'function', function: { name: 'web_search', arguments: '{"query":"宫本樱 薇薇安娜 还愿礼"}' } }]
          }
        }],
        usage: { prompt_tokens: 120, completion_tokens: 20, total_tokens: 140 }
      };
    }
    if (lastRole === 'user' && userPromptText.includes('继续搜索')) {
      return {
        choices: [{
          message: {
            content: '',
            tool_calls: [{ id: 'tc_rev_2', type: 'function', function: { name: 'reverse_image_search', arguments: '{"image_index":1,"engine":"auto"}' } }]
          }
        }],
        usage: { prompt_tokens: 80, completion_tokens: 15, total_tokens: 95 }
      };
    }
    return {
      choices: [{ message: { content: '博主是宫本樱，角色是明日方舟的薇薇安娜（还愿礼）。' } }],
      usage: { prompt_tokens: 150, completion_tokens: 30, total_tokens: 180 }
    };
  };

  // 第 1 轮：带图提问
  const ev1 = {
    post_type: 'message',
    message_type: 'group',
    self_id: 10001,
    user_id: 10002,
    group_id: 10003,
    message_id: 101,
    message: [
      { type: 'at', data: { qq: '10001' } },
      { type: 'image', data: { url: 'https://gchat.qpic.cn/cos.jpg' } },
      { type: 'text', data: { text: '这是哪位博主,以及是什么角色' } }
    ]
  };
  bot.receive(ev1);
  await wait(() => bot.active === 0 && sent.length === 1);

  assert.equal(reverseCalls, 1);
  assert.deepEqual(searchToolQueries, ['宫本樱 薇薇安娜 还愿礼']);
  assert.equal(modelRequests[0].model, 'gemini-4-hydrogen-medium');
  assert.match(sent[0].message.find(s => s.type === 'text').data.text, /宫本樱/);

  // 第 2 轮：纯文字追问“继续搜索...” -> 命中内存近图缓存，不回退 deepseek-flash，且复用 reverse_image_search 缓存，不拿原话前置搜网页
  const ev2 = {
    post_type: 'message',
    message_type: 'group',
    self_id: 10001,
    user_id: 10002,
    group_id: 10003,
    message_id: 102,
    message: [
      { type: 'at', data: { qq: '10001' } },
      { type: 'text', data: { text: '继续搜索你可以通过网络搜索,可以谷歌可以百度' } }
    ]
  };
  bot.receive(ev2);
  await wait(() => bot.active === 0 && sent.length === 2);

  const reqStartIdx = 3; // 第 1 轮共 3 次模型请求
  assert.equal(modelRequests[reqStartIdx].model, 'gemini-4-hydrogen-medium');
  assert.equal(reverseCalls, 1, '相同图片同策略应命中 10 分钟工具缓存');
  assert.deepEqual(searchToolQueries, ['宫本樱 薇薇安娜 还愿礼'], '不应拿“继续搜索...”整句去前置搜网页');

  assert.ok(bot.recentTurnImages.size >= 1);
  bot.close();
  assert.equal(bot.recentTurnImages.size, 0);
});

test('searchBaiduImage 在 /upload 被 Reject 时自动回退沙箱浏览器页面上传，Google Lens 自动区分 SerpApi 与 SearchApi.io', async () => {
  const rejectedFetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ status: 1, msg: 'Reject' })
  });
  let uploadFallbackCalled = 0;
  const baiduFallbackHit = await searchBaiduImage({
    imageBuffer: TINY_PNG,
    mime: 'image/png',
    fetchImpl: rejectedFetch,
    browserUploadFallback: async (_url, buf, name) => {
      uploadFallbackCalled++;
      assert.ok(Buffer.isBuffer(buf));
      assert.match(name, /\.png$/);
      return {
        url: 'https://graph.baidu.com/s?card_key=browser',
        title: '百度识图',
        text: '猜你想找：宫本樱\n微博',
        links: [{ text: '宫本樱_sakuracyan 的微博', url: 'https://weibo.com/123/456' }]
      };
    }
  });
  assert.equal(uploadFallbackCalled, 1);
  assert.equal(baiduFallbackHit.ok, true);
  assert.equal(baiduFallbackHit.guess, '宫本樱');
  assert.equal(baiduFallbackHit.matches[0].url, 'https://weibo.com/123/456');

  const requestedHosts = [];
  const captureFetch = async url => {
    requestedHosts.push(new URL(url).hostname);
    return {
      ok: true,
      status: 200,
      json: async () => ({ visual_matches: [{ title: 'Result', link: 'https://x.com/a/1', source: 'X' }] })
    };
  };
  await searchGoogleLensSerpApi({
    imageUrl: 'https://example.com/a.jpg',
    serpApiKey: 'a'.repeat(64),
    fetchImpl: captureFetch
  });
  await searchGoogleLensSerpApi({
    imageUrl: 'https://example.com/a.jpg',
    serpApiKey: 'v3yHqnvvJ3xTQsBnFoiySgbA',
    fetchImpl: captureFetch
  });
  assert.deepEqual(requestedHosts, ['serpapi.com', 'www.searchapi.io']);
});

test('Bot 工具循环到达上限后即使模型仍返回 agent tool_calls 也自动纯文本收尾，不报未授权工具调用', async () => {
  const cfg = {
    ...defaultConfig(),
    allowedGroups: ['10003'],
    enabled: true,
    deepseekKey: 'ds-key',
    model: 'deepseek-flash',
    visionModel: 'gemini-4-hydrogen-medium',
    webSearchEnabled: true,
    reverseImageSearchEnabled: true
  };
  const runner = new AgentToolRunner({
    reverseImageSearch: async () => ({ ok: true, enginesTried: ['baidu'], guess: '薇薇安娜', matches: [] })
  });
  const bot = new Bot({ config: cfg }, new Conversations(), undefined, undefined, { agentTools: runner });
  let modelRound = 0;
  let finalRequestMessages = null;
  bot.request = async (_url, body) => {
    modelRound++;
    if (body.tools?.length || modelRound <= 5) {
      return {
        choices: [{
          message: {
            content: '',
            tool_calls: [{ id: `tc_${modelRound}`, type: 'function', function: { name: 'reverse_image_search', arguments: '{"image_index":1}' } }]
          }
        }],
        usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 }
      };
    }
    finalRequestMessages = body.messages;
    return {
      choices: [{ message: { content: '已达到检索上限，暂未找到更多新来源，线索指向薇薇安娜。' } }],
      usage: { prompt_tokens: 60, completion_tokens: 20, total_tokens: 80 }
    };
  };
  const trace = {};
  const result = await bot.completion('这是哪位博主', cfg, trace, [], [], () => {}, [], '', '', {
    sourceImages: [{ index: 1, url: 'https://gchat.qpic.cn/cos.jpg', buffer: TINY_PNG, mime: 'image/png' }]
  });
  assert.match(result.text, /薇薇安娜/);
  assert.equal(modelRound, 6);
  assert.ok(Array.isArray(finalRequestMessages));
  assert.equal(finalRequestMessages.some(m => m.role === 'tool' || Array.isArray(m.tool_calls)), false);
  bot.close();
});

test('报错详细诊断信息 rootDiagnostics 仅向主账户（owner）返回，非 root 账户接口自动剥离', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-root-diag-'));
  const app = await createApplication({ dataDir: dir, initialPassword: 'OwnerPass123!' });
  app.store.save({
    allowedGroups: ['10003'],
    enabled: true,
    cooldownSeconds: 0,
    deepseekKey: 'sk-secret-key-should-not-leak',
    model: 'deepseek-flash',
    webSearchEnabled: false
  });

  app.bot.request = async () => {
    const err = new Error('上游 HTTP 502');
    err.diagnostic = { endpoint: 'https://api.deepseek.com/chat/completions', method: 'POST', statusCode: 502, causeMessage: 'Bearer sk-secret-key-should-not-leak failed' };
    throw err;
  };

  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
  t.after(async () => {
    app.bot.close();
    await new Promise(resolve => { app.server.close(resolve); app.server.closeAllConnections(); });
    rmSync(dir, { recursive: true, force: true });
  });

  const loginAs = async (username, password) => {
    const res = await fetch(`${baseUrl}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Admin-Request': '1' },
      body: JSON.stringify({ username, password })
    });
    assert.equal(res.status, 200);
    return res.headers.get('set-cookie').split(';')[0];
  };

  const ownerCookie = await loginAs('admin', 'OwnerPass123!');
  const createRes = await fetch(`${baseUrl}/api/accounts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Admin-Request': '1', Cookie: ownerCookie },
    body: JSON.stringify({ username: 'ops_user', password: 'OpsPass123!', role: 'maintainer' })
  });
  assert.equal(createRes.status, 201);

  app.bot.receive({
    post_type: 'message',
    message_type: 'group',
    self_id: 10001,
    user_id: 10002,
    group_id: 10003,
    message_id: 999,
    message: [{ type: 'at', data: { qq: '10001' } }, { type: 'text', data: { text: '测试失败诊断' } }]
  });
  await wait(() => app.bot.active === 0 && app.bot.logs.length > 0);
  const logId = app.bot.logs[0].id;
  assert.equal(app.bot.logs[0].rootDiagnostics, undefined);

  const ownerRes = await fetch(`${baseUrl}/api/logs/${logId}`, { headers: { Cookie: ownerCookie } });
  assert.equal(ownerRes.status, 200);
  const ownerDetail = await ownerRes.json();
  assert.ok(ownerDetail.rootDiagnostics);
  assert.equal(ownerDetail.rootDiagnostics.statusCode, 502);
  assert.equal(ownerDetail.rootDiagnostics.endpoint, 'https://api.deepseek.com/chat/completions');
  assert.equal(JSON.stringify(ownerDetail).includes('sk-secret-key-should-not-leak'), false);

  const opsCookie = await loginAs('ops_user', 'OpsPass123!');
  const opsRes = await fetch(`${baseUrl}/api/logs/${logId}`, { headers: { Cookie: opsCookie } });
  assert.equal(opsRes.status, 200);
  const opsDetail = await opsRes.json();
  assert.equal(opsDetail.rootDiagnostics, undefined);
  assert.equal(opsDetail.toolTrace, undefined);
});

