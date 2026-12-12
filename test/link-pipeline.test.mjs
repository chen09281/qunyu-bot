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
    writeFileSync(join(input.directory, 'image-0.jpg'), 'media');
    return { title: '图片', images: ['image-0.jpg'], timings: { metaMs: 9, downloadMs: 12, cardMs: 2 } };
  } });
  bot.onebot = async (_, params) => {
    sent.push(params.group_id);
    if (params.group_id === 10003) await sending.promise;
  };
  bot.receive(event()); bot.receive(event(10004)); assert.equal(folders.length, 1);
  parsing.resolve(); await next();
  assert.equal(bot.stats.linkShared, 1);
  assert.deepEqual(readdirSync(folders[0]), ['image-0.jpg']);
  bot.store.config.allowedGroups = ['10003', '10005', '10006'];
  sending.resolve(); await next();
  assert.equal(detail(bot, 10004).replyStatus, 'cancelled');
  assert.deepEqual(sent, [10003, 10003]);
  bot.receive(event(10005)); await next();
  assert.equal(detail(bot, 10005).cacheSource, 'hit');
  assert.equal(detail(bot, 10005).parseTimings, undefined);
  assert.equal(detail(bot, 10003).parseTimings.downloadMs, 12);
  rmSync(join(folders[0], 'image-0.jpg'));
  bot.receive(event(10006)); await next();
  assert.equal(folders.length, 2); assert.equal(existsSync(folders[0]), false);
  bot.resetLinkCache('weibo'); assert.equal(existsSync(folders[1]), false);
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
    const bot = fixture(t, async () => ({ ...article(), card: { file: 'file:///mock/preview' } }));
    let calls = 0;
    bot.onebot = async () => {
      calls++;
      throw onebotResponseError({ status: 'failed', retcode: 200, message: kind === 'auth' ? '身份验证失败' : '发送超时' });
    };
    bot.receive(event()); await next();
    assert.equal(calls, 1); assert.equal(detail(bot, 10003).deliveryParts[0].kind, kind);
    if (kind === 'timeout') assert.equal(bot.receive(event(10003, 2)).ignored, 'duplicate');
  }
});

test('暂停后立刻恢复，发送队列中的旧任务不会继续，已经发出的卡片仍记录', async t => {
  const gate = Promise.withResolvers(), sends = [];
  const bot = fixture(t, async () => ({ ...article(), card: { file: 'file:///mock/card.png' } }));
  bot.links.cancel = () => {};
  bot.onebot = async (_, params) => { sends.push(params.group_id); await gate.promise; };
  bot.receive(event()); bot.receive(event(10004, 2, post + '2')); await next();
  bot.store.config.enabled = false;
  bot.cancelPendingLinks();
  bot.store.config.enabled = true;
  gate.resolve(); await next();
  assert.deepEqual(sends, [10003]);
  assert.equal(detail(bot, 10004).replyStatus, 'cancelled');
  assert.equal(detail(bot, 10003).deliveryParts[0].status, 'sent');
  assert.equal(bot.receive(event(10003, 3)).ignored, 'duplicate');
  assert.equal(bot.receive(event(10004, 4, post + '2')).accepted, true);
  await next();
  assert.equal(detail(bot, 10004).replyStatus, 'sent');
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
  assert.doesNotMatch(html, /9\.5s|卡片发送失败|QQ 拒绝发送/);
});
