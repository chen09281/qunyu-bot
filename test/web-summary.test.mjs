import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseWebSummaryCommand,
  extractReadableWebContent,
  extractGithubSummaryTarget,
  renderWebSummaryCardHtml,
  WebSummaryCommands
} from '../src/web-summary.mjs';

const textMessage = text => [{ type: 'text', data: { text } }];
const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const groupEvent = text => ({
  post_type: 'message',
  message_type: 'group',
  self_id: 10001,
  user_id: 10002,
  group_id: 10003,
  message_id: 1,
  message: textMessage(text)
});
const privateEvent = text => ({
  post_type: 'message',
  message_type: 'private',
  self_id: 10001,
  user_id: 10002,
  message_id: 2,
  message: textMessage(text)
});
const store = (config = {}) => ({
  config: { enabled: true, allowedGroups: ['10003'], allowedPrivateUsers: ['10002'], botId: '10001', ...config }
});

test('解析读网页、总结网页与读仓库指令，并规范化 owner/repo', () => {
  assert.deepEqual(
    parseWebSummaryCommand(groupEvent('/读网页 https://example.com/post?a=1')),
    { command: '读网页', kind: 'page', url: 'https://example.com/post?a=1' }
  );
  assert.deepEqual(
    parseWebSummaryCommand(groupEvent('#总结网页 https://example.com/post?a=1#part')),
    { command: '总结网页', kind: 'page', url: 'https://example.com/post?a=1' }
  );
  assert.deepEqual(
    parseWebSummaryCommand(groupEvent('/读仓库 octocat/Hello-World')),
    { command: '读仓库', kind: 'repo', url: 'https://github.com/octocat/Hello-World' }
  );
  assert.deepEqual(
    parseWebSummaryCommand(groupEvent('#读仓库 https://github.com/octocat/Hello-World')),
    { command: '读仓库', kind: 'repo', url: 'https://github.com/octocat/Hello-World' }
  );
  assert.equal(parseWebSummaryCommand(groupEvent('/读网页')), null);
  assert.equal(parseWebSummaryCommand(groupEvent('/读仓库 not a repo')), null);
  assert.equal(parseWebSummaryCommand(groupEvent('今天天气不错')), null);
});

test('拒绝 localhost、私网地址、危险协议与非公网 IP', () => {
  for (const url of [
    'http://localhost/a',
    'http://127.0.0.1/a',
    'http://10.1.2.3/a',
    'http://172.20.1.1/a',
    'http://192.168.1.10/a',
    'http://169.254.1.1/a',
    'http://100.64.0.1/a',
    'file:///etc/passwd',
    'ftp://example.com/a',
    'javascript:alert(1)'
  ]) {
    assert.equal(parseWebSummaryCommand(groupEvent(`/读网页 ${url}`)), null, url);
  }
  const otherAt = {
    ...groupEvent('/读网页 https://example.com/a'),
    message: [{ type: 'at', data: { qq: '99999' } }, ...textMessage('/读网页 https://example.com/a')]
  };
  assert.equal(parseWebSummaryCommand(otherAt), null);
});

test('识别 GitHub 仓库地址', () => {
  assert.deepEqual(extractGithubSummaryTarget('https://github.com/octocat/Hello-World'), { owner: 'octocat', repo: 'Hello-World' });
  assert.deepEqual(extractGithubSummaryTarget('https://github.com/octocat/Hello-World.git/'), { owner: 'octocat', repo: 'Hello-World' });
  assert.equal(extractGithubSummaryTarget('https://github.com/octocat'), null);
  assert.equal(extractGithubSummaryTarget('https://example.com/octocat/Hello-World'), null);
  assert.equal(extractGithubSummaryTarget('not a url'), null);
});

test('提取网页正文时移除脚本、样式、导航、页脚和注释', () => {
  const html = `<!doctype html><html><head>
    <title> 测试 &amp; 标题 </title>
    <meta name="description" content="页面描述 &quot;X&quot;">
    <style>.hidden{display:none}</style>
    <script>window.secret = 1;</script>
    </head><body>
    <nav>站点导航</nav>
    <!-- 内部注释 -->
    <article><h1>文章标题</h1><p>第一段 &amp; 内容</p><p>第二段
    换行</p><script>alert('x')</script></article>
    <footer>版权页脚</footer>
    </body></html>`;
  const result = extractReadableWebContent(html, 'https://example.com/a');
  assert.equal(result.title, '测试 & 标题');
  assert.equal(result.description, '页面描述 "X"');
  assert.match(result.text, /第一段 & 内容/);
  assert.match(result.text, /第二段/);
  assert.doesNotMatch(result.text, /站点导航|版权页脚|内部注释|window\.secret|alert|display:none/);
  assert.equal(result.url, 'https://example.com/a');

  const long = extractReadableWebContent(`<main>${'字'.repeat(20000)}</main>`, 'https://example.com/long');
  assert.equal(Array.from(long.text).length, 16000);
});

test('渲染离线 CSP 摘要卡片并转义所有用户内容', () => {
  const html = renderWebSummaryCardHtml({
    title: '<script>alert(1)</script>',
    url: 'https://example.com/?a=1&b=2',
    summary: '摘要 < 内容 & 说明',
    highlights: ['<b>要点</b>', '正常要点'],
    sourceLabel: '网页 · example.com'
  });
  assert.match(html, /Content-Security-Policy/);
  assert.match(html, /default-src 'none'; style-src 'unsafe-inline'/);
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /摘要 &lt; 内容 &amp; 说明/);
  assert.match(html, /&lt;b&gt;要点&lt;\/b&gt;/);
  assert.match(html, /https:\/\/example\.com\/\?a=1&amp;b=2/);
  assert.match(html, /网页 · example\.com/);
});

test('读网页：调用模型总结、渲染卡片并回复群聊', async t => {
  const sent = [];
  const modelCalls = [];
  const rendered = [];
  const commands = new WebSummaryCommands(store(), {
    onebot: async (action, params) => { sent.push({ action, params }); },
    cardRenderer: {
      available: true,
      renderHtmlToPng: async payload => { rendered.push(payload); return png; }
    },
    askModel: async payload => {
      modelCalls.push(payload);
      return '```json\n{"summary":"这是一段简洁摘要。","highlights":["要点一","要点二"]}\n```';
    },
    fetchPage: async url => {
      assert.equal(url, 'https://example.com/post');
      return { url, content: '<html><head><title>示例文章</title></head><body><article><p>正文内容。</p></article></body></html>' };
    },
    fetchJson: async () => { throw new Error('不应请求 JSON'); }
  });
  t.after(() => commands.close());

  const result = commands.receive(groupEvent('/读网页 https://example.com/post'));
  assert.deepEqual(result, { accepted: true, plugin: 'web-summary' });
  assert.equal(commands.jobs.size, 1);
  await Promise.all([...commands.jobs]);

  assert.equal(modelCalls.length, 1);
  assert.equal(modelCalls[0].purpose, 'web_summary');
  assert.match(modelCalls[0].prompt, /正文内容/);
  assert.match(modelCalls[0].systemPrompt, /JSON/);
  assert.equal(rendered.length, 1);
  assert.match(rendered[0].html, /这是一段简洁摘要。/);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].action, 'send_group_msg');
  assert.equal(sent[0].params.group_id, 10003);
  assert.equal(sent[0].params.message[0].type, 'image');
  assert.match(sent[0].params.message[0].data.file, /^base64:\/\//);
});

test('读仓库：读取 GitHub 元数据与 README 并回复私聊', async t => {
  const sent = [];
  const modelCalls = [];
  const commands = new WebSummaryCommands(store(), {
    onebot: async (action, params) => { sent.push({ action, params }); },
    cardRenderer: null,
    askModel: async payload => {
      modelCalls.push(payload);
      return JSON.stringify({ summary: '仓库摘要。', highlights: ['安装简单'] });
    },
    fetchJson: async url => {
      assert.equal(url, 'https://api.github.com/repos/octocat/Hello-World');
      return { data: { full_name: 'octocat/Hello-World', description: '示例仓库', language: 'JavaScript', stargazers_count: 42, forks_count: 7, topics: ['demo'] } };
    },
    fetchPage: async url => {
      assert.match(url, /^https:\/\/raw\.githubusercontent\.com\/octocat\/Hello-World\/HEAD\/README\.md$/);
      return { url, content: '# Hello\n\nREADME body 内容' };
    }
  });
  t.after(() => commands.close());

  const result = commands.receive(privateEvent('/读仓库 octocat/Hello-World'));
  assert.deepEqual(result, { accepted: true, plugin: 'web-summary' });
  await Promise.all([...commands.jobs]);

  assert.equal(modelCalls.length, 1);
  assert.equal(modelCalls[0].purpose, 'web_summary');
  assert.match(modelCalls[0].prompt, /示例仓库/);
  assert.match(modelCalls[0].prompt, /README body 内容/);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].action, 'send_private_msg');
  assert.equal(sent[0].params.message[0].type, 'text');
  const reply = sent[0].params.message[0].data.text;
  assert.match(reply, /GitHub 仓库/);
  assert.match(reply, /仓库摘要。/);
  assert.match(reply, /• 安装简单/);
});

test('卡片渲染器不可用或失败时回退为纯文本', async t => {
  const run = async cardRenderer => {
    const sent = [];
    const commands = new WebSummaryCommands(store(), {
      onebot: async (action, params) => { sent.push({ action, params }); },
      cardRenderer,
      askModel: async () => JSON.stringify({ summary: '回退摘要。', highlights: ['要点'] }),
      fetchPage: async url => ({ url, content: '<article>回退正文</article>' })
    });
    t.after(() => commands.close());
    assert.equal(commands.receive(groupEvent('/读网页 https://example.com/fallback')).accepted, true);
    await Promise.all([...commands.jobs]);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].params.message[0].type, 'at');
    assert.equal(sent[0].params.message[1].type, 'text');
    assert.match(sent[0].params.message[1].data.text, /回退摘要。/);
    assert.match(sent[0].params.message[1].data.text, /网页 · example\.com/);
  };

  await run({ available: false, renderHtmlToPng: async () => { throw new Error('不应调用'); } });
  await run({ available: true, renderHtmlToPng: async () => { throw new Error('渲染失败'); } });
});

test('未授权群、关闭插件与非指令消息不会启动任务', async t => {
  const commands = new WebSummaryCommands(store({ allowedGroups: [] }), {
    onebot: async () => {},
    askModel: async () => '{}',
    fetchPage: async () => ({ content: '<article>x</article>' })
  });
  t.after(() => commands.close());
  assert.deepEqual(commands.receive(groupEvent('/读网页 https://example.com/a')), { ignored: 'web_summary_unauthorized' });
  assert.equal(commands.jobs.size, 0);

  const disabled = new WebSummaryCommands(store({ enabled: false }), {
    onebot: async () => {},
    askModel: async () => '{}',
    fetchPage: async () => ({ content: '<article>x</article>' })
  });
  t.after(() => disabled.close());
  assert.deepEqual(disabled.receive(groupEvent('/读网页 https://example.com/a')), { ignored: 'web_summary_unauthorized' });
  assert.equal(disabled.jobs.size, 0);

  const plain = new WebSummaryCommands(store(), { onebot: async () => {} });
  t.after(() => plain.close());
  assert.equal(plain.receive(groupEvent('随便聊聊')), null);
});

test('网页读取失败时回复友好的错误提示', async t => {
  const sent = [];
  const commands = new WebSummaryCommands(store(), {
    onebot: async (action, params) => { sent.push({ action, params }); },
    askModel: async () => '{}',
    fetchPage: async () => { throw new Error('NETWORK_ERROR'); }
  });
  t.after(() => commands.close());
  commands.receive(groupEvent('/读网页 https://example.com/broken'));
  await Promise.all([...commands.jobs]);
  assert.equal(sent.length, 1);
  assert.match(sent[0].params.message[1].data.text, /网页读取或总结失败/);
});

test('webSummaryEnabled 为 false 时忽略指令并返回 web_summary_disabled', async t => {
  let modelCalls = 0;
  const commands = new WebSummaryCommands(store({ webSummaryEnabled: false }), {
    onebot: async () => {},
    askModel: async () => { modelCalls += 1; return '{}'; },
    fetchPage: async url => ({ url, content: '<article>正文</article>' })
  });
  t.after(() => commands.close());
  assert.deepEqual(commands.receive(groupEvent('/读网页 https://example.com/a')), { ignored: 'web_summary_disabled' });
  assert.equal(commands.jobs.size, 0);
  assert.equal(modelCalls, 0);
});

test('相同 message_id 的重复消息返回 duplicate 且只调用一次模型', async t => {
  const modelCalls = [];
  const sent = [];
  const commands = new WebSummaryCommands(store(), {
    onebot: async (action, params) => { sent.push({ action, params }); },
    askModel: async payload => {
      modelCalls.push(payload);
      return JSON.stringify({ summary: '去重摘要。', highlights: ['要点'] });
    },
    fetchPage: async url => ({ url, content: '<article>去重正文</article>' })
  });
  t.after(() => commands.close());

  const event = groupEvent('/读网页 https://example.com/dedupe');
  assert.deepEqual(commands.receive(event), { accepted: true, plugin: 'web-summary' });
  assert.deepEqual(commands.receive(event), { ignored: 'duplicate' });
  assert.equal(commands.jobs.size, 1);
  await Promise.all([...commands.jobs]);

  assert.equal(modelCalls.length, 1);
  assert.equal(sent.length, 1);
});

test('GitHub README 无法从 raw 地址读取时回退到 /readme JSON base64 接口', async t => {
  const sent = [];
  const modelCalls = [];
  const readme = '# 标题\n\n通过 API 读取的 README 正文';
  const commands = new WebSummaryCommands(store(), {
    onebot: async (action, params) => { sent.push({ action, params }); },
    cardRenderer: null,
    askModel: async payload => {
      modelCalls.push(payload);
      return JSON.stringify({ summary: '仓库摘要。', highlights: ['要点'] });
    },
    fetchPage: async url => {
      if (/^https:\/\/raw\.githubusercontent\.com\//.test(url)) throw new Error('text/plain 不被支持');
      throw new Error(`不应抓取网页：${url}`);
    },
    fetchJson: async url => {
      if (url === 'https://api.github.com/repos/octocat/Hello-World') {
        return { data: { full_name: 'octocat/Hello-World', description: '示例仓库' } };
      }
      assert.equal(url, 'https://api.github.com/repos/octocat/Hello-World/readme');
      return {
        data: {
          content: Buffer.from(readme, 'utf8').toString('base64').replace(/(.{40})/g, '$1\n'),
          encoding: 'base64'
        }
      };
    }
  });
  t.after(() => commands.close());

  assert.deepEqual(commands.receive(privateEvent('#读仓库 octocat/Hello-World')), { accepted: true, plugin: 'web-summary' });
  await Promise.all([...commands.jobs]);

  assert.equal(modelCalls.length, 1);
  assert.match(modelCalls[0].prompt, /通过 API 读取的 README 正文/);
  assert.equal(sent.length, 1);
  assert.match(sent[0].params.message[0].data.text, /仓库摘要。/);
});
