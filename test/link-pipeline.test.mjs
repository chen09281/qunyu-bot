import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as next } from 'node:timers/promises';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Bot } from '../src/bot.mjs';
import { defaultConfig } from '../src/config.mjs';
import { LinkParser } from '../src/social-links.mjs';
import { onebotResponseError } from '../src/onebot-errors.mjs';

const post = 'https://weibo.com/1234567890/demo';
const event = (group_id = 10003, message_id = 1, url = post, self_id = 10001) => ({
  post_type: 'message', message_type: 'group', self_id, group_id, user_id: 10002, message_id,
  message: [{ type: 'text', data: { text: url } }]
});
const article = () => ({ title: '图集', media: [1, 2].map(i => ({ type: 'image', file: 'file:///mock/' + i + '.jpg' })), cleanup() {} });
const detail = (bot, group) => bot.logDetail(bot.logs.find(log => log.group === String(group)).id);
function fixture(t, parse, patch = {}) {
  const config = { ...defaultConfig(), enabled: true, allowedGroups: ['10003', '10004', '10005', '10006'], linkCooldownSeconds: 0, ...patch };
  const bot = new Bot({ config }, undefined, { parse, close() {} });
  t.after(() => bot.close());
  bot.request = async () => { throw new Error('不得访问网络'); };
  bot.onebot = async () => ({ message_id: 888 });
  return bot;
}

test('A 群等待回执时 B 群开始解析，同群顺序不变，QQ 发送不重叠', async t => {
  const gate = Promise.withResolvers(), parses = [], sends = [];
  const bot = fixture(t, async link => { parses.push(link.url); return article(); });
  bot.onebot = async (_, params) => {
    sends.push(params.group_id);
    if (sends.length === 1) await gate.promise;
  };
  bot.receive(event()); await next();
  bot.receive(event(10003, 2, post + '2'));
  bot.receive(event(10004, 3, post + '3')); await next();
  assert.deepEqual(parses, [post, post + '3']); assert.deepEqual(sends, [10003]);
  assert.equal(bot.status().linksActive, 2); assert.equal(bot.status().linksQueued, 1);
  assert.equal(detail(bot, 10004).linkStage, 'waiting_send');
  gate.resolve(); await next();
  assert.deepEqual(sends, [10003, 10004, 10003]);
  assert.equal(bot.active, 0); assert.equal(bot.stats.linksParsed, 3);
  const entry = detail(bot, 10004);
  for (const key of ['queueDuration', 'parseDuration', 'sendQueueDuration', 'sendDuration']) assert.ok(entry[key] >= 0);
  assert.equal(entry.deliveryParts[0].stage, 'album');
});

test('解析并发限制为二，文字任务独立执行，排队中的链接重新检查群权限', async t => {
  const gate = Promise.withResolvers(), starts = [], sends = [];
  const bot = fixture(t, async link => { starts.push(link.url); await gate.promise; return article(); }, { deepseekKey: 'mock' });
  bot.onebot = async (_, p) => sends.push(p.group_id);
  let replies = 0;
  bot.run = async () => { replies++; };
  for (let i = 0; i < 4; i++) bot.receive(event(10003 + i, i + 1, post + i));
  bot.receive({ ...event(10003, 5), message: [{ type: 'at', data: { qq: '10001' } }, { type: 'text', data: { text: '你好' } }] });
  assert.equal(starts.length, 2); assert.equal(replies, 1);
  bot.store.config.allowedGroups = ['10003', '10004'];
  gate.resolve(); await next();
  assert.equal(starts.length, 2); assert.deepEqual(sends, [10003, 10004]); assert.equal(bot.active, 0);
  assert.equal(bot.linkSeen.size, 2);
});

test('三个群复用同一份真实文件，撤销一群权限不影响另一群，缓存损坏后重新解析', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'link-cache-integration-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const parsing = Promise.withResolvers(), sending = Promise.withResolvers();
  const folders = [], sent = [];
  const bot = fixture(t);
  bot.links = new LinkParser(dir, { worker: async input => {
    assert.equal(input.serializeVideo, true);
    folders.push(input.directory);
    await parsing.promise;
    writeFileSync(join(input.directory, 'source.mp4'), 'temporary');
    writeFileSync(join(input.directory, 'image-0.jpg'), 'media-0');
    writeFileSync(join(input.directory, 'image-1.jpg'), 'media-1');
    return { title: '图集', images: ['image-0.jpg', 'image-1.jpg'], timings: { metaMs: 9, downloadMs: 12, cardMs: 2 } };
  } });
  bot.onebot = async (_, params) => {
    sent.push(params.group_id);
    if (params.group_id === 10003) await sending.promise;
    return { message_id: 901 };
  };
  bot.receive(event()); bot.receive(event(10004)); assert.equal(folders.length, 1);
  parsing.resolve(); await next();
  assert.equal(bot.stats.linkShared, 1);
  assert.deepEqual(readdirSync(folders[0]).sort(), ['image-0.jpg', 'image-1.jpg']);
  bot.store.config.allowedGroups = ['10003', '10005', '10006'];
  sending.resolve(); await next();
  assert.equal(detail(bot, 10004).replyStatus, 'cancelled');
  assert.deepEqual(sent, [10003]);
  bot.receive(event(10005)); await next();
  assert.equal(detail(bot, 10005).cacheSource, 'hit');
  assert.equal(detail(bot, 10005).parseTimings, undefined);
  assert.equal(detail(bot, 10003).parseTimings.downloadMs, 12);
  rmSync(join(folders[0], 'image-0.jpg'));
  bot.receive(event(10006)); await next();
  assert.equal(folders.length, 2); assert.equal(existsSync(folders[0]), false);
  bot.resetLinkCache('weibo'); assert.equal(existsSync(folders[1]), false);
});

test('等候解析名额时首群撤权，仍为同链接的其他授权群解析一次', async t => {
  const gate = Promise.withResolvers(), starts = [], sends = [];
  const bot = fixture(t, async link => {
    starts.push(link.url);
    await gate.promise;
    return article();
  });
  bot.onebot = async (_, params) => { sends.push(params.group_id); return { message_id: 42 }; };
  t.mock.method(process, 'availableMemory', () => 256 * 1024 * 1024);
  for (const [i, suffix] of ['1', '2', '3', '3'].entries()) bot.receive(event(10003 + i, i + 1, post + suffix));
  await next();
  assert.equal(starts.length, 2);
  bot.store.config.allowedGroups = ['10003', '10004', '10006'];
  gate.resolve();
  await next();
  assert.deepEqual(starts, [post + '1', post + '2', post + '3']);
  assert.deepEqual(sends.sort(), [10003, 10004, 10006]);
  assert.equal(detail(bot, 10005).replyStatus, 'cancelled');
  assert.equal(detail(bot, 10006).replyStatus, 'sent');
});

test('视频开关、机器人账号、平台登录态和限制变更隔离缓存', async t => {
  const options = [];
  const bot = fixture(t, async (_, config, opts) => {
    options.push(opts.allowVideo);
    return { title: '详情', media: [], cleanup() {} };
  });
  bot.store.config.allowedGroups[1] = { id: '10004', video: false };
  bot.receive(event()); bot.receive(event(10004)); await next();
  bot.receive(event(10005, 3, post, 10009)); await next();
  bot.store.config.linkMaxVideoMB = 6;
  bot.receive(event(10006)); await next();
  bot.resetLinkCache('weibo');
  bot.receive(event(10006, 2)); await next();
  assert.deepEqual(options, [true, false, true, true, true]);
});

test('解析失败可用新消息立即重试，原事件仍去重，成功后继续限频', async t => {
  let calls = 0;
  const bot = fixture(t, async () => { if (!calls++) throw Error('下载失败'); return article(); }, { linkCooldownSeconds: 10 });
  bot.receive(event()); await next();
  assert.equal(bot.receive(event()).ignored, 'duplicate');
  assert.ok(bot.receive(event(10003, 2)).accepted); await next();
  assert.equal(bot.receive(event(10003, 3, post + '3')).ignored, 'cooldown');
  assert.equal(calls, 2); assert.equal(bot.stats.linksParsed, 1);
});

test('已有卡片，合并转发返回资源 ID 但缺回执，标记未确认且不重发、不泄漏原始错误', async t => {
  const bot = fixture(t, async () => ({ ...article(), card: { file: 'file:///mock/card.png' } }));
  let calls = 0;
  bot.onebot = Bot.prototype.onebot.bind(bot);
  bot.request = async () => ++calls === 1 ? { status: 'ok', retcode: 0, data: { message_id: 12 } }
    : { status: 'failed', retcode: 200, message: '发送转发消息（res_id：PRIVATE_RESOURCE）失败' };
  bot.receive(event()); await next();
  const log = detail(bot, 10003);
  assert.equal(log.replyStatus, 'partial_sent');
  assert.deepEqual(log.deliveryParts.map(p => p.status), ['sent', 'uncertain']);
  assert.equal(log.deliveryParts[1].retcode, 200);
  assert.doesNotMatch(JSON.stringify(log), /PRIVATE_RESOURCE|图集已合并发送/);
  assert.equal(bot.receive(event(10003, 2)).ignored, 'duplicate');
  assert.equal(calls, 2); assert.equal(bot.stats.linksPartial, 1);
  bot.request = async () => ({ status: 'ok', retcode: 0, data: { res_id: 'PRIVATE_RESOURCE' } });
  await assert.rejects(bot.onebot('send_group_forward_msg'), error => error.errorKind === 'unknown_result');
});

test('明确媒体传输失败后文字降级，不误报图集或视频已发送', async t => {
  for (const type of ['album', 'video']) {
    const bot = fixture(t, async () => type === 'album' ? article() : { ...article(), media: [{ type: 'video', file: 'file:///mock/v.mp4' }] });
    const sent = [];
    bot.onebot = async (action, params) => {
      const kind = action === 'send_group_forward_msg' ? 'album' : params.message[0].type;
      sent.push(kind);
      if (kind === type) throw onebotResponseError({ status: 'failed', retcode: 1200, message: 'rich media transfer failed' });
    };
    bot.receive(event()); await next();
    const log = detail(bot, 10003);
    assert.equal(log.replyStatus, 'partial_sent'); assert.equal(log.level, 'warn');
    assert.doesNotMatch(log.message, /图集已合并发送|视频已下载并发送/);
    assert.equal(bot.stats.linksParsed, 0); assert.equal(bot.stats.videosSent, 0);
    assert.deepEqual(sent, type === 'album' ? ['album', 'text'] : ['text', 'video', 'text']);
    assert.equal(log.deliveryParts.at(-1).status, 'sent');
  }
});

test('卡片超时或身份失效时不自动补发，不把超时当作新的发送机会', async t => {
  for (const kind of ['timeout', 'auth']) {
    const bot = fixture(t, async () => ({
      title: '纯卡片',
      media: kind === 'auth' ? [{ type: 'video', file: 'file:///mock/v.mp4' }] : [],
      card: { file: 'file:///mock/preview.jpg' },
      cleanup() {}
    }));
    let calls = 0;
    bot.onebot = async () => {
      calls++;
      throw onebotResponseError({ status: 'failed', retcode: 200, message: kind === 'auth' ? '身份验证失败' : '发送超时' });
    };
    bot.receive(event()); await next();
    assert.equal(calls, 1);
    assert.equal(detail(bot, 10003).deliveryParts[0].kind, kind);
    if (kind === 'timeout') {
      assert.equal(detail(bot, 10003).replyStatus, 'send_uncertain');
      assert.equal(bot.receive(event(10003, 2)).ignored, 'duplicate');
    }
  }
});

test('视频已解析但预览卡片等待回执超时，不重发卡片或文字，继续发送后续视频', async t => {
  const gate = Promise.withResolvers(), calls = [];
  const bot = fixture(t, async () => ({
    ...article(), card: { file: 'file:///mock/card.jpg' }, media: [{ type: 'video', file: 'file:///mock/video.mp4' }]
  }));
  bot.onebot = async (_, params) => {
    const type = params.message[0].type;
    calls.push(type);
    if (type === 'image') {
      await gate.promise;
      throw onebotResponseError({ status: 'failed', retcode: 200, message: '请求超时' });
    }
    return { message_id: 901 };
  };
  bot.receive(event(10003, 1, 'https://v.douyin.com/example/')); await next();
  const { id } = detail(bot, 10003);
  gate.resolve(); await next();
  const task = bot.logDetail(id);
  assert.equal(task.platform, '抖音');
  assert.equal(task.mediaCount, 1);
  assert.equal(task.replyStatus, 'partial_sent');
  assert.equal(task.level, 'warn');
  assert.deepEqual(task.deliveryParts.map(p => [p.stage, p.status]), [['card', 'uncertain'], ['video', 'sent']]);
  assert.equal(task.deliveryParts[0].kind, 'timeout');
  assert.equal(task.deliveryParts[0].retcode, 200);
  assert.equal(task.deliveryParts[1].messageId, '901');
  assert.equal(bot.stats.videosSent, 1);
  assert.equal(bot.stats.linksPartial, 1);
  assert.deepEqual(calls, ['image', 'video']);
  assert.equal(bot.receive(event(10003, 2, 'https://v.douyin.com/example/')).ignored, 'duplicate');
});

test('图集预览卡片超时后继续发送合并转发，且不包含重复纯文本节点', async t => {
  const actions = [];
  let forwardMessages = null;
  const bot = fixture(t, async () => ({ ...article(), card: { file: 'file:///mock/card.jpg' } }));
  bot.onebot = async (action, params) => {
    actions.push(action);
    if (action === 'send_group_msg') {
      throw onebotResponseError({ status: 'failed', retcode: 200, message: '请求超时' });
    }
    forwardMessages = params.messages;
    return { message_id: 902 };
  };
  bot.receive(event(10003, 1, 'https://weibo.com/1234567890/album-card-timeout')); await next();
  assert.deepEqual(actions, ['send_group_msg', 'send_group_forward_msg']);
  assert.equal(forwardMessages.length, 2);
  assert.ok(forwardMessages.every(node => node.data.content.every(seg => seg.type === 'image')));
  const log = detail(bot, 10003);
  assert.equal(log.replyStatus, 'partial_sent');
  assert.deepEqual(log.deliveryParts.map(p => [p.stage, p.status]), [['card', 'uncertain'], ['album', 'sent']]);
});

test('暂停后立刻恢复，发送队列中的旧任务不会继续，已经发出的卡片仍记录', async t => {
  const gate = Promise.withResolvers(), sends = [];
  const bot = fixture(t, async () => ({ ...article(), card: { file: 'file:///mock/card.png' } }));
  bot.links.cancel = () => {};
  bot.onebot = async (_, params) => { sends.push(params.group_id); await gate.promise; return { message_id: 902 }; };
  // 卡片并发上限为 2，10003 与 10004 先发卡片，10005 排在发送队列中
  bot.receive(event(10003, 1, post + '1'));
  bot.receive(event(10004, 2, post + '2'));
  bot.receive(event(10005, 3, post + '3'));
  await next();
  await next();
  bot.store.config.enabled = false;
  bot.cancelPendingLinks();
  bot.store.config.enabled = true;
  gate.resolve(); await next();
  assert.deepEqual(sends, [10003, 10004]);
  assert.equal(detail(bot, 10005).replyStatus, 'cancelled');
  assert.equal(detail(bot, 10003).deliveryParts[0].status, 'sent');
  assert.equal(detail(bot, 10004).deliveryParts[0].status, 'sent');
  assert.equal(bot.receive(event(10003, 4, post + '1')).ignored, 'duplicate');
  assert.equal(bot.receive(event(10005, 5, post + '3')).accepted, true);
  await next();
  assert.equal(detail(bot, 10005).replyStatus, 'sent');
});

test('QQ 账号切换或退出登录时，下载中的旧任务取消且绝不通过新账号发送', async t => {
  const parsing = Promise.withResolvers(), sends = [];
  const bot = fixture(t, async () => { await parsing.promise; return article(); });
  bot.request = async (url, body) => {
    sends.push({ url, body });
    return { status: 'ok', retcode: 0, data: { message_id: 1001 } };
  };
  // 恢复真实 bot.onebot，检验任务层与 onebot 底层双重保护
  delete bot.onebot;
  bot.receive(event(10003, 1, post + 'acct', 10001));
  await next();
  assert.equal(bot.selfId, '10001');
  // 下载期间切换到账号 20002
  bot.selfId = '20002';
  parsing.resolve();
  await next();
  assert.equal(sends.length, 0);
  assert.equal(detail(bot, 10003).replyStatus, 'cancelled');
  // 底层 onebot 显式传入旧账号也必须拒绝发送
  await assert.rejects(
    bot.onebot('send_group_msg', { group_id: 10003, message: [] }, bot.store.config, 10, { expectedSelfId: '10001' }),
    err => err.cancelled === true && err.accountChanged === true
  );
  assert.equal(sends.length, 0);
  // 退出登录清空 selfId 同样禁止旧账号发送
  bot.selfId = '';
  await assert.rejects(
    bot.onebot('send_group_msg', { group_id: 10003, message: [] }, bot.store.config, 10, { expectedSelfId: '20002' }),
    err => err.cancelled === true && err.accountChanged === true
  );
  assert.equal(sends.length, 0);
});

test('普通视频发送缺少 message_id 回执时标记为未确认且不误报成功', async t => {
  const bot = fixture(t, async () => ({
    title: '视频',
    media: [{ type: 'video', file: 'file:///mock/video.mp4' }],
    cleanup() {}
  }));
  delete bot.onebot;
  let calls = 0;
  bot.request = async () => {
    calls++;
    return calls === 1
      ? { status: 'ok', retcode: 0, data: { message_id: 3001 } }
      : { status: 'ok', retcode: 0, data: {} };
  };
  bot.receive(event(10003, 1, post + 'video'));
  await next();
  const item = detail(bot, 10003);
  assert.equal(calls, 2);
  assert.equal(item.replyStatus, 'partial_sent');
  assert.equal(item.deliveryParts[0].status, 'sent');
  assert.equal(item.deliveryParts[0].messageId, '3001');
  assert.equal(item.deliveryParts[1].status, 'uncertain');
  assert.equal(item.deliveryParts[1].missingReceipt, true);
  assert.match(item.message, /结果未确认.*未返回有效消息回执/);
  assert.equal(bot.stats.videosSent, 0);
  assert.equal(bot.stats.linksParsed, 0);
  assert.equal(bot.stats.linksPartial, 1);
  // 未确认状态保留去重保护，不重复发视频
  assert.equal(bot.receive(event(10003, 2, post + 'video')).ignored, 'duplicate');
});

test('大视频上传期间不阻塞其他群发送文字和解析卡片', async t => {
  const videoGate = Promise.withResolvers();
  const events = [];
  const bot = fixture(t, async link => {
    if (link.url.endsWith('video')) return { title: '大视频', media: [{ type: 'video', file: 'file:///mock/big.mp4' }], cleanup() {} };
    if (link.url.endsWith('card')) return { title: '卡片贴', card: { file: 'file:///mock/card.png' }, media: [], cleanup() {} };
    return { title: '纯文字', media: [], cleanup() {} };
  });
  bot.onebot = async (_action, params) => {
    const type = params.message?.[0]?.type || 'unknown';
    events.push(`${params.group_id}:${type}`);
    if (params.group_id === 10003 && type === 'video') await videoGate.promise;
    return { message_id: events.length + 100 };
  };
  bot.receive(event(10003, 1, post + 'video'));
  await next();
  // 10003 已发完文字并卡在 video 上传，此时 10004 纯文字与 10005 解析卡片应立即并发完成
  bot.receive(event(10004, 2, post + 'text'));
  bot.receive(event(10005, 3, post + 'card'));
  await next();
  await next();
  assert.equal(detail(bot, 10004).replyStatus, 'sent');
  assert.equal(detail(bot, 10005).replyStatus, 'sent');
  assert.equal(detail(bot, 10003).replyStatus, 'sending');
  videoGate.resolve();
  await next();
  assert.equal(detail(bot, 10003).replyStatus, 'sent');
});

test('可用内存低时只启动一组链接，上一组完成后仍能继续', async t => {
  t.mock.method(process, 'availableMemory', () => 50 * 1024 * 1024);
  const gate = Promise.withResolvers();
  let count = 0;
  const bot = fixture(t, async () => { count++; await gate.promise; return article(); });
  bot.receive(event()); bot.receive(event(10004, 2, post + '2'));
  assert.equal(count, 1); assert.equal(bot.status().linksQueued, 1);
  gate.resolve(); await next();
  assert.equal(count, 2); assert.equal(bot.stats.linksParsed, 2);
});

test('多链接消息只保留已确认链接的去重记录，重发时只补解析失败的作品', async t => {
  const attempts = [];
  const bot = fixture(t, async link => {
    attempts.push(link.url);
    if (attempts.length === 1) throw new Error('模拟下载失败');
    return article();
  });
  const urls = [post, post + '2'].join(' ');
  bot.receive(event(10003, 1, urls)); await next();
  assert.equal(bot.linkSeen.size, 1);
  bot.receive(event(10003, 2, urls)); await next();
  assert.deepEqual(attempts, [post, post + '2', post]);
  const ids = bot.logs.filter(log => log.source === 'social_link').map(log => log.id);
  assert.equal(new Set(ids).size, 3);
  for (const id of ids) {
    assert.equal(bot.logDetail(id).id, id);
    assert.deepEqual(bot.queryLogs({ q: id.slice(0, 8).toUpperCase() }).items.map(item => item.id), [id]);
    assert.equal(bot.queryLogs({ q: id, group: '10004' }).total, 0);
  }
  assert.equal(bot.stats.linksParsed, 2);
});

test('事件详情渲染部分发送和未确认回执，命中缓存时不显示之前的解析耗时', async t => {
  const { createServer } = await import('vite');
  const { createSSRApp } = await import('vue');
  const { renderToString } = await import('vue/server-renderer');
  const vite = await createServer({ appType: 'custom', logLevel: 'silent', server: { middlewareMode: true } });
  t.after(() => vite.close());
  const { default: Dialog } = await vite.ssrLoadModule('/src/components/LogDetailDialog.vue');
  const { consoleKey } = await vite.ssrLoadModule('/src/composables/useConsole.js');
  const app = createSSRApp(Dialog);
  app.provide(consoleKey, { state: { logDetail: {
    source: 'social_link', platform: '微博', replyStatus: 'partial_sent', cacheSource: 'hit', queueDuration: 1200,
    parseDuration: 1, sendQueueDuration: 23, sendDuration: 10900, parseTimings: { downloadMs: 9500 },
    deliveryParts: [{ stage: 'card', status: 'sent', duration: 900 },
      { stage: 'album', status: 'uncertain', kind: 'unknown_result', duration: 10000, retcode: 200 }]
  } } });
  const html = await renderToString(app);
  for (const label of ['部分内容已发送', '排队等待解析', '命中缓存', '读取缓存', '排队等待发送', '合并转发', '结果未确认', '200', '10.9s']) {
    assert.ok(html.includes(label), label);
  }
  assert.doesNotMatch(html, /9\.5s|卡片发送失败|QQ 拒绝发送|未尝试发送后续媒体/);

  const id = 'ab123456-1234-4123-8123-1234567890ab';
  const task = {
    id, level: 'error', message: 'QQ 解析卡片结果未确认', time: new Date().toISOString(),
    source: 'social_link', mediaCount: 1, replyStatus: 'send_uncertain', linkStage: 'card',
    deliveryParts: [{ stage: 'card', status: 'uncertain', kind: 'timeout', retcode: 200 }]
  };
  const { default: Logs } = await vite.ssrLoadModule('/src/components/LogsPanel.vue');
  const panel = createSSRApp(Logs);
  panel.provide(consoleKey, { state: { busy: {}, logDetail: task, logDetailId: id }, filteredLogs: [task] });
  const logs = await renderToString(panel);
  for (const pattern of [/任务 ID/, /<code[^>]*>ab123456<\/code>/, new RegExp(`<code[^>]*>${id}</code>`), /复制任务 ID/, /未尝试发送后续媒体/, /OneBot 返回码 200/]) {
    assert.match(logs, pattern);
  }

  const continuedTask = {
    id, level: 'warn', message: 'QQ 预览卡片结果未确认（200），请求超时', time: new Date().toISOString(),
    source: 'social_link', mediaCount: 1, replyStatus: 'partial_sent', linkStage: 'completed',
    deliveryParts: [
      { stage: 'card', status: 'uncertain', kind: 'timeout', retcode: 200 },
      { stage: 'video', status: 'sent', messageId: '901', duration: 3500 }
    ]
  };
  const continuedPanel = createSSRApp(Logs);
  continuedPanel.provide(consoleKey, { state: { busy: {}, logDetail: continuedTask, logDetailId: id }, filteredLogs: [continuedTask] });
  const continuedHtml = await renderToString(continuedPanel);
  for (const pattern of [/已继续发送后续媒体/, /OneBot 返回码 200/]) {
    assert.match(continuedHtml, pattern);
  }

  const { default: LiveTasks } = await vite.ssrLoadModule('/src/components/LiveTasksPanel.vue');
  const live = createSSRApp(LiveTasks);
  const selected = { id, stage: 'thinking', startedAt: 1, updatedAt: 2 };
  live.provide(consoleKey, { state: { busy: {}, liveTasks: { selected, tasks: [selected] } } });
  assert.match(await renderToString(live), new RegExp(`<code[^>]*>${id}</code>`));
});
