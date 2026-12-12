import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultConfig, validatePatch } from '../src/config.mjs';
import { Bot } from '../src/bot.mjs';
import { completionRequest } from '../src/model-provider.mjs';
import { readChatResponse, toolReasoningSymbol } from '../src/chat-stream.mjs';
import { AgentToolRunner, agentToolsPlan, browserUseAllowed } from '../src/agent-tools.mjs';

test('配置校验支持快轨查询与沙箱浏览器开关、权限范围和步数上限', () => {
  const base = defaultConfig();
  assert.equal(base.platformLookupEnabled, true);
  assert.equal(base.browserUseEnabled, true);
  assert.equal(base.browserUseScope, 'authorized');
  assert.equal(base.browserUseMaxSteps, 6);

  const updated = validatePatch(base, {
    platformLookupEnabled: false,
    browserUseEnabled: true,
    browserUseScope: 'private_only',
    browserUseMaxSteps: 10,
    linkDouyinProxyUrl: 'socks5://host.docker.internal:17891/'
  });
  assert.equal(updated.platformLookupEnabled, false);
  assert.equal(updated.browserUseScope, 'private_only');
  assert.equal(updated.browserUseMaxSteps, 10);
  assert.equal(updated.linkDouyinProxyUrl, 'socks5://host.docker.internal:17891');

  assert.throws(() => validatePatch(base, { browserUseScope: 'root' }), /权限范围无效/);
  assert.throws(() => validatePatch(base, { browserUseMaxSteps: 99 }), /browserUseMaxSteps/);
  assert.throws(() => validatePatch(base, { linkDouyinProxyUrl: 'http://127.0.0.1:7890' }), /抖音 代理/);
  assert.throws(() => validatePatch(base, { linkDouyinProxyUrl: 'socks5://user:pass@127.0.0.1:17891' }), /抖音 代理/);
});

test('意图门控对普通闲聊零额外工具，对主页/IP 属地/浏览请求与上下文追问准确启用快慢双轨工具', () => {
  const cfg = defaultConfig();
  assert.equal(agentToolsPlan('你好', [], cfg, { isPrivate: false, groupId: '10003' }).tools.length, 0);
  assert.equal(agentToolsPlan('查询最新信息', [], cfg, { isPrivate: false, groupId: '10003' }).tools.length, 0);

  // 复现用户截图里的真实群聊追问
  const screenshotPlan = agentToolsPlan('你直接去主页查询啊,不单止dy b站都可以查询ip', [], cfg, { isPrivate: false, groupId: '10003' });
  assert.equal(screenshotPlan.fastTrack, true);
  assert.equal(screenshotPlan.browserUse, true);
  const names = screenshotPlan.tools.map(t => t.function.name);
  assert.ok(names.includes('lookup_bilibili_user'));
  assert.ok(names.includes('lookup_douyin_user'));
  assert.ok(names.includes('read_dynamic_webpage'));
  assert.ok(names.includes('browser_open'));

  // 上下文追问：上一轮提到某位抖音博主，本轮只说“直接去主页查他ip”
  const followup = agentToolsPlan('直接去主页查他ip', [{ role: 'user', content: '查一下某个抖音博主' }], cfg, { isPrivate: false, groupId: '10003' });
  assert.equal(followup.fastTrack, true);
  assert.equal(followup.browserUse, true);

  // 权限限制为仅白名单私聊时，群聊不开放 Browser Use，但私聊开放
  const privateOnly = { ...cfg, browserUseScope: 'private_only' };
  assert.equal(browserUseAllowed(privateOnly, { isPrivate: false, groupId: '10003' }), false);
  assert.equal(browserUseAllowed(privateOnly, { isPrivate: true, userId: '10002' }), true);
  const groupPlan = agentToolsPlan('打开 https://example.com 查下公告', [], privateOnly, { isPrivate: false, groupId: '10003' });
  assert.equal(groupPlan.fastTrack, true);
  assert.equal(groupPlan.browserUse, false);
  assert.equal(groupPlan.tools.some(t => t.function.name === 'browser_open'), false);
});

test('AgentToolRunner 对 B 站/抖音查询提供 10 分钟缓存与跨目标冷却，且包裹不可信外部数据提示', async () => {
  let now = 1_000_000;
  let biliCalls = 0;
  const runner = new AgentToolRunner({
    now: () => now,
    cacheTtlMs: 600_000,
    cooldownMs: 15_000,
    lookupBilibili: async query => {
      biliCalls++;
      return { found: true, platform: 'bilibili', uid: '163637592', name: query, ipLocation: '北京' };
    }
  });
  const session = runner.createSession({ config: defaultConfig(), scope: { isPrivate: false, groupId: '10003' } });

  const first = await session.execute('lookup_bilibili_user', JSON.stringify({ query: '测试UP主' }));
  const parsedFirst = JSON.parse(first.text);
  assert.equal(parsedFirst.untrustedExternalData, true);
  assert.equal(parsedFirst.data.ipLocation, '北京');
  assert.equal(biliCalls, 1);

  // 同一查询命中缓存，不消耗冷却也不重复调接口
  const cached = await session.execute('lookup_bilibili_user', JSON.stringify({ query: '测试UP主' }));
  assert.equal(JSON.parse(cached.text).data.cached, true);
  assert.equal(biliCalls, 1);

  // 立即查另一个新账号触发冷却保护
  const cooled = await session.execute('lookup_bilibili_user', JSON.stringify({ query: '另一个UP主' }));
  assert.match(JSON.parse(cooled.text).data.error, /冷却中/);
  assert.equal(biliCalls, 1);

  // 冷却过后放行
  now += 16_000;
  const second = await session.execute('lookup_bilibili_user', JSON.stringify({ query: '另一个UP主' }));
  assert.equal(JSON.parse(second.text).data.found, true);
  assert.equal(biliCalls, 2);
  session.close();
});

test('Bot.completion 支持 Chat Completions 多轮工具调用、reasoning_content 透传、截图附带与多轮用量累加', async t => {
  const cfg = { ...defaultConfig(), enabled: true, deepseekKey: 'TEST_KEY', webSearchEnabled: false, allowedGroups: ['10003'] };
  let browserClosed = false;
  const fakeBrowser = {
    open: async url => ({
      url, title: '示例官网', text: '最新版本 v2.0',
      elements: [{ ref: 'e1', tag: 'a', text: '详情页', href: 'https://example.com/detail' }],
      screenshot: 'data:image/jpeg;base64,AAAA'
    }),
    close: () => { browserClosed = true; }
  };
  let capturedDouyinProxy = '';
  const agentTools = new AgentToolRunner({
    cooldownMs: 0,
    lookupDouyin: async (query, opts) => {
      capturedDouyinProxy = opts?.proxyUrl || '';
      return { found: true, platform: 'douyin', nickname: query, ipLocation: '广东', followerCount: 12345, proxyUsed: Boolean(capturedDouyinProxy) };
    },
    browserFactory: () => fakeBrowser
  });
  cfg.linkDouyinProxyUrl = 'socks5://host.docker.internal:17891';
  const bot = new Bot({ config: cfg }, undefined, null, null, { agentTools });
  t.after(() => bot.close());

  const calls = [];
  bot.request = async (_url, body) => {
    calls.push(structuredClone(body));
    if (calls.length === 1) {
      return {
        choices: [{
          message: {
            role: 'assistant',
            content: null,
            reasoning_content: '先查抖音主页再看官网页面',
            tool_calls: [
              { id: 'call_dy', type: 'function', function: { name: 'lookup_douyin_user', arguments: JSON.stringify({ query: '示例博主' }) } },
              { id: 'call_web', type: 'function', function: { name: 'browser_open', arguments: JSON.stringify({ url: 'https://example.com', include_screenshot: true }) } }
            ]
          },
          finish_reason: 'tool_calls'
        }],
        usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 }
      };
    }
    return {
      choices: [{ message: { role: 'assistant', content: '查到了：示例博主抖音 IP 属地为广东，官网版本为 v2.0。' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 220, completion_tokens: 30, total_tokens: 250 }
    };
  };

  const trace = { usageScope: { kind: 'group', groupId: '10003', userId: '10002' } };
  const result = await bot.completion('帮我查一下抖音示例博主的IP属地，顺便打开 https://example.com 看看', cfg, trace);
  assert.equal(calls.length, 2);
  assert.equal(browserClosed, true, '会话结束后必须立即关闭沙箱浏览器');
  assert.equal(result.text, '查到了：示例博主抖音 IP 属地为广东，官网版本为 v2.0。');
  assert.equal(trace.tokens, 370, '应累加两轮模型调用总 Token');
  assert.equal(trace.toolCalls, 2);
  assert.deepEqual(trace.toolsUsed, ['lookup_douyin_user', 'browser_open']);
  assert.equal(capturedDouyinProxy, 'socks5://host.docker.internal:17891');

  // 验证第二轮请求中正确回传了 assistant(tool_calls + reasoning_content)、tool 消息与视觉截图
  const secondMessages = calls[1].messages;
  const assistantTurn = secondMessages.find(m => m.role === 'assistant' && Array.isArray(m.tool_calls));
  assert.equal(assistantTurn.reasoning_content, '先查抖音主页再看官网页面');
  const toolTurns = secondMessages.filter(m => m.role === 'tool');
  assert.equal(toolTurns.length, 2);
  assert.match(toolTurns[0].content, /广东/);
  const imageTurn = secondMessages.find(m => m.role === 'user' && Array.isArray(m.content) && m.content.some(p => p.type === 'image_url'));
  assert.ok(imageTurn, 'Chat Completions 模式下浏览器截图应以附带 user 图像消息传递');
});

test('OpenAI Responses 协议支持多轮 function_call 与 function_call_output（含图像）序列化', async t => {
  const profile = {
    id: 'oa', name: 'oa', provider: 'openai', baseUrl: 'https://openai.example/v1',
    apiKey: 'TEST_OA', model: 'gpt-5-mini', protocol: 'responses',
    vision: true, tools: true, search: true, effort: 'low', maxTokens: 4096, unlimited: false
  };
  const cfg = validatePatch(defaultConfig(), { webSearchEnabled: true, modelProfiles: [profile], modelRoutes: { chat: 'oa' } });
  const agentTools = new AgentToolRunner({
    cooldownMs: 0,
    lookupBilibili: async () => ({ found: true, platform: 'bilibili', uid: '42', name: '某UP', ipLocation: '上海' })
  });
  const bot = new Bot({ config: cfg }, undefined, null, null, { agentTools });
  t.after(() => bot.close());

  const calls = [];
  bot.request = async (_url, body) => {
    calls.push(structuredClone(body));
    if (calls.length === 1) {
      return {
        choices: [{
          message: {
            role: 'assistant',
            content: '',
            tool_calls: [{ id: 'fc_1', type: 'function', function: { name: 'lookup_bilibili_user', arguments: '{"query":"某UP"}' } }]
          },
          finish_reason: 'tool_calls'
        }],
        usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 }
      };
    }
    return {
      choices: [{ message: { role: 'assistant', content: '某UP 的 B 站 IP 属地为上海。' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 120, completion_tokens: 15, total_tokens: 135 }
    };
  };

  const trace = {};
  const res = await bot.completion('查一下 B站 某UP 的 IP 属地', cfg, trace);
  assert.equal(res.text, '某UP 的 B 站 IP 属地为上海。');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].tools[0].type, 'web_search');
  assert.ok(calls[0].tools.some(item => item.type === 'function' && item.name === 'lookup_bilibili_user'));
  assert.ok(calls[1].input.some(item => item.type === 'function_call' && item.call_id === 'fc_1'));
  assert.ok(calls[1].input.some(item => item.type === 'function_call_output' && item.call_id === 'fc_1' && item.output.includes('上海')));

  // 验证 Responses 工具带图输出序列化
  const reqWithImg = completionRequest({ model: 'gpt-5-mini', modelProtocol: 'responses', maxTokens: 1000 }, [
    { role: 'tool', tool_call_id: 'fc_img', content: [{ type: 'text', text: '页面文本' }, { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AA==' } }] }
  ]);
  assert.equal(reqWithImg.body.input[0].type, 'function_call_output');
  assert.equal(reqWithImg.body.input[0].output[1].type, 'input_image');
});

test('readChatResponse 在存在 tool_calls 时通过独立 Symbol 保留思考内容而不污染 message.reasoning_content', async () => {
  const sse = [
    'data: {"choices":[{"index":0,"delta":{"role":"assistant","reasoning_content":"先检查B站主页"}}]}\n\n',
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"c1","type":"function","function":{"name":"lookup_bilibili_user","arguments":"{\\"query\\":\\"test\\"}"}}]}}]}\n\n',
    'data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n',
    'data: [DONE]\n\n'
  ].join('');
  const response = new Response(sse, { headers: { 'content-type': 'text/event-stream' } });
  const parsed = await readChatResponse(response);
  assert.equal(parsed.choices[0].message.reasoning_content, undefined);
  assert.equal(parsed.choices[0].message[toolReasoningSymbol], '先检查B站主页');
  assert.equal(parsed.choices[0].message.tool_calls[0].function.name, 'lookup_bilibili_user');
});
