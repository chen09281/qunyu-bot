import test from 'node:test';
import assert from 'node:assert/strict';
import { createSSRApp } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { configPatch, useConsole } from '../frontend/src/composables/useConsole.js';

test('短信登录默认保留密码方式，发送倒计时阻止重复请求且切换清除敏感输入', async t => {
  let c;
  await renderToString(createSSRApp({ setup() { c = useConsole(); return () => null; } }));
  assert.equal(c.state.loginMode, 'password');
  c.state.smsLoginAvailable = true;
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body) });
    return Response.json({ accepted: true, retryAfterSeconds: 60 }, { status: 202 });
  });
  c.setLoginMode('sms');
  c.state.smsLogin.phone = ' +8613812345678 ';
  await c.sendSmsLoginCode();
  assert.deepEqual(calls, [{ url: '/api/login/sms/send', body: { phone: '+8613812345678' } }]);
  assert.equal(c.state.smsLogin.countdown, 60);
  await c.sendSmsLoginCode();
  assert.equal(calls.length, 1);
  c.state.smsLogin.code = '123456'; c.state.smsLogin.challenge = 'temporary'; c.state.smsLogin.totpCode = '999999';
  c.setLoginMode('password');
  assert.equal(c.state.loginMode, 'password');
  assert.equal(c.state.smsLogin.phone, ''); assert.equal(c.state.smsLogin.code, '');
  assert.equal(c.state.smsLogin.challenge, ''); assert.equal(c.state.smsLogin.totpCode, '');
});

test('QQ 密码 + 短信验证切换清理敏感输入并提交真实辅助服务接口', async t => {
  let c;
  await renderToString(createSSRApp({ setup() { c = useConsole(); return () => null; } }));
  c.state.authenticated = true; c.state.qqSmsLoginAvailable = true;
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    const body = options.body ? JSON.parse(options.body) : null;
    calls.push({ url, body });
    if (url === '/api/qq-sms/status') return Response.json({ phase: 'idle', onebotMatched: true, online: false });
    if (url === '/api/qq-sms/login') return Response.json({ phase: 'awaiting_sms_code', onebotMatched: true, maskedPhone: '138****8000' }, { status: 202 });
    if (url === '/api/qq-sms/sms/verify') return Response.json({ phase: 'online', online: true, onebotMatched: true, account: { userId: '123456789' } }, { status: 202 });
    throw new Error(`unexpected ${url}`);
  });
  c.setQQLoginMode('sms');
  c.state.qqSms.uin = '123456789'; c.state.qqSms.password = 'qq-password-not-stored';
  await c.startQQSmsLogin();
  assert.equal(c.state.qqSms.password, '');
  assert.equal(calls.some(call => call.url === '/api/qq-sms/login' && call.body.password === 'qq-password-not-stored'), true);
  c.state.qqSms.code = '123456'; c.state.qqSms.ticket = 'clear-on-switch';
  await c.submitQQSmsCode();
  assert.equal(c.state.qqSms.code, ''); assert.equal(c.state.qqSms.ticket, '');
  c.state.qqSms.code = '654321'; c.state.qqSms.ticket = 'also-clear';
  c.setQQLoginMode('qrcode');
  assert.equal(c.state.qqSms.code, ''); assert.equal(c.state.qqSms.ticket, '');
  assert.equal(c.state.qqLoginMode, 'qrcode');
  c.state.qqSmsLoginAvailable = false;
  c.setQQLoginMode('sms');
  assert.equal(c.state.qqLoginMode, 'qrcode');
});

test('聊天汇总使用群视图，翻页与刷新合并记录，开启新话题仅提交选中的成员', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let c;
  await renderToString(createSSRApp({ setup() { c = useConsole(); return () => null; } }));
  c.state.authenticated = true;
  const calls = [], session = { id: 'group-anchor', groupId: '10003', memberCount: 2 };
  const members = [{ id: 'member-a', userId: '10002', userName: '甲' }, { id: 'member-b', userId: '10004', userName: '乙' }];
  let refresh = false;
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    calls.push({ url, method: options.method || 'GET' });
    if (url.startsWith('/api/chat-threads?')) return Response.json({ items: [session], total: 1, hasMore: false });
    if (url === '/api/conversations/member-b/reset') return Response.json({ ok: true });
    assert.match(url, /^\/api\/chat-threads\/group-anchor/);
    return Response.json({ session, members, turns: url.endsWith('?before=2') ? [{ id: 1, userId: '10004' }]
      : [{ id: 2, userId: '10002', status: refresh ? 'sent' : 'generating' }, { id: 3, userId: '10004' }], hasMore: !url.includes('before=') });
  });
  await c.loadConversations(); assert.equal(c.state.conversationsTotal, 1);
  await c.selectConversation(session); await c.loadConversation(true); refresh = true; await c.loadConversation();
  assert.deepEqual(c.state.conversation.turns.map(turn => turn.id), [1, 2, 3]);
  assert.equal(c.state.conversation.turns[1].status, 'sent'); assert.equal(c.state.conversation.hasMore, false);
  const resetting = c.resetConversation('member-b');
  assert.match(c.state.confirmation.description, /乙/); c.resolveConfirmation(true); await resetting;
  assert.deepEqual(calls.filter(call => call.method === 'POST'), [{ url: '/api/conversations/member-b/reset', method: 'POST' }]);
  assert.match(c.state.toast.message, /乙/);
  await c.resetConversation('another-group-member');
  assert.equal(calls.filter(call => call.method === 'POST').length, 1);
});

test('Vue 表单保存时保留空白密钥对应的已有凭据，并将数字字段传为数字', () => {
  const draft = { deepseekKey: '  ', model: ' deepseek-flash ', cooldownSeconds: '0', maxTokens: '2048' };
  const patch = configPatch(draft, Object.keys(draft));
  assert.equal(Object.hasOwn(patch, 'deepseekKey'), false);
  assert.deepEqual(patch, { model: 'deepseek-flash', cooldownSeconds: 0, maxTokens: 2048 });
  assert.deepEqual(configPatch({ onebotToken: ' replacement ' }, ['onebotToken']), { onebotToken: 'replacement' });
  assert.deepEqual(configPatch({ napcatToken: ' ' }, ['napcatToken']), {});
  assert.deepEqual(configPatch({ thinkingEnabled: true, webSearchEnabled: false, reasoningEffort: ' high ' }, ['thinkingEnabled', 'webSearchEnabled', 'reasoningEffort']), { thinkingEnabled: true, webSearchEnabled: false, reasoningEffort: 'high' });
  assert.deepEqual(configPatch({ animePersonaEnabled: false }, ['animePersonaEnabled']), { animePersonaEnabled: false });
  assert.deepEqual(configPatch({ maxTokens: '99999999', maxTokensUnlimited: true }, ['maxTokens', 'maxTokensUnlimited']), { maxTokens: 99999999, maxTokensUnlimited: true });
  assert.deepEqual(configPatch({ timeoutSeconds: '180', timeoutUnlimited: true }, ['timeoutSeconds', 'timeoutUnlimited']), { timeoutSeconds: 180, timeoutUnlimited: true });
  assert.deepEqual(configPatch({ proactiveChatEnabled: false, groupFollowupEnabled: true }, ['proactiveChatEnabled', 'groupFollowupEnabled']), { proactiveChatEnabled: false, groupFollowupEnabled: true });
});


test('抖音手动验证错误不会被自动刷新画面清空，下一次人工操作才能清除', async t => {
  let console;
  await renderToString(createSSRApp({ setup() { console = useConsole(); return () => null; } }));
  console.state.page = 'plugins'; console.state.pluginDetail = 'links'; console.state.linkCookiePlatform = 'douyin';
  console.state.douyinQr = { state: 'verification_required', expiresAt: 1234 };
  const responses = [
    new Response(JSON.stringify({ error: '请在官方验证画面中选择「接收短信验证码」' }), { status: 400 }),
    new Response(JSON.stringify({ image: 'data:image/jpeg;base64,TEST', width: 1280, height: 900 })),
    new Response(JSON.stringify({ accepted: true, detail: '已进入官方短信验证页。' })),
  ];
  t.mock.method(globalThis, 'fetch', async () => responses.shift());
  await console.douyinVerificationRequest({ type: 'sms-method' });
  const error = console.state.douyinVerificationError;
  assert.match(error, /接收短信/);
  await console.douyinVerificationRequest();
  assert.equal(console.state.douyinVerificationError, error);
  assert.ok(console.state.douyinVerification.image);
  await console.douyinVerificationRequest({ type: 'sms-method' });
  assert.equal(console.state.douyinVerificationError, '');
  assert.equal(console.state.douyinVerificationNotice, '已进入官方短信验证页。');
});

test('插件快捷开关只保存启停项，阻止重复提交，失败保留原状态和其他未保存设置', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let c;
  await renderToString(createSSRApp({ setup() { c = useConsole(); return () => null; } }));
  c.state.config = { linkParsingEnabled: true, linkMaxVideoMB: 50 };
  c.state.linkSettings = { linkParsingEnabled: true, linkMaxVideoMB: 77 };
  const calls = []; let finish;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url, patch: JSON.parse(options.body) });
    return await new Promise(resolve => finish = resolve);
  });
  const first = c.toggleLinks();
  await c.toggleLinks();
  assert.equal(c.state.busy.links, true);
  assert.deepEqual(calls, [{ url: '/api/config', patch: { linkParsingEnabled: false } }]);
  finish(new Response(JSON.stringify({ linkParsingEnabled: false, linkMaxVideoMB: 50 })));
  await first;
  assert.equal(c.state.config.linkParsingEnabled, false);
  assert.deepEqual(c.state.linkSettings, { linkParsingEnabled: false, linkMaxVideoMB: 77 });
  const failed = c.toggleLinks();
  finish(new Response(JSON.stringify({ error: '保存失败' }), { status: 500 }));
  await failed;
  assert.equal(c.state.config.linkParsingEnabled, false);
  assert.equal(c.state.linkSettings.linkParsingEnabled, false);
  assert.equal(c.state.toast.error, true); assert.equal(c.state.busy.links, false);
});

test('旧链接解析地址进入插件详情，返回与切页恢复列表路由', async t => {
  const oldLocation = globalThis.location, oldHistory = globalThis.history;
  globalThis.location = { hash: '#links' };
  globalThis.history = { replaceState(_state, _title, hash) { globalThis.location.hash = hash; } };
  t.after(() => { if (oldLocation === undefined) delete globalThis.location; else globalThis.location = oldLocation;
    if (oldHistory === undefined) delete globalThis.history; else globalThis.history = oldHistory; });
  let c;
  await renderToString(createSSRApp({ setup() { c = useConsole(); return () => null; } }));
  c.state.role = 'owner';
  c.navigate('links');
  assert.equal(c.state.page, 'plugins'); assert.equal(c.state.pluginDetail, 'links');
  assert.equal(location.hash, '#plugins/links');
  c.navigate('plugins');
  assert.equal(c.state.pluginDetail, ''); assert.equal(location.hash, '#plugins');
  c.navigate('plugins/links'); c.navigate('overview');
  assert.equal(c.state.pluginDetail, ''); assert.equal(location.hash, '#overview');
  c.navigate('plugins/checkin');
  assert.equal(c.state.page, 'plugins'); assert.equal(c.state.pluginDetail, 'checkin'); assert.equal(location.hash, '#plugins/checkin');
  c.state.checkinSettings = { time: '10:30' };
  c.navigate('plugins/checkin/records');
  assert.equal(c.state.pluginDetail, 'checkin'); assert.equal(c.state.checkinView, 'records'); assert.equal(location.hash, '#plugins/checkin/records');
  c.navigate('plugins/checkin'); assert.equal(c.state.checkinView, 'settings'); assert.equal(c.state.checkinSettings.time, '10:30');
  c.navigate('plugins'); assert.equal(c.state.pluginDetail, '');
  c.state.groupRules = [{ id: '10003', ds: false }]; c.state.privateUsers = ['10002'];
  c.navigate('groups'); assert.equal(c.state.page, 'whitelist'); assert.equal(c.state.whitelistTab, 'groups'); assert.equal(location.hash, '#whitelist/groups');
  c.navigate('private'); assert.equal(c.state.page, 'whitelist'); assert.equal(c.state.whitelistTab, 'private'); assert.equal(location.hash, '#whitelist/private');
  c.navigate('whitelist/groups'); assert.equal(c.state.groupRules[0].ds, false); assert.deepEqual(c.state.privateUsers, ['10002']);
  c.navigate('plugins/scheduled-chat');
  assert.equal(c.state.pluginDetail, 'scheduled-chat'); assert.equal(c.state.page, 'plugins'); assert.equal(location.hash, '#plugins/scheduled-chat');
  c.navigate('plugins'); assert.equal(c.state.pluginDetail, '');
});

test('实时页迟到响应不会在切页或退出后恢复问题和思考内容', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] }); let c, finish;
  await renderToString(createSSRApp({ setup() { c = useConsole(); return () => null; } }));
  c.state.authenticated = true; c.state.page = 'live';
  t.mock.method(globalThis, 'fetch', async url => url === '/api/logout' ? new Response('{}') : new Promise(resolve => finish = resolve));
  let pending = c.loadLiveTasks(); c.state.page = 'model'; finish(new Response(JSON.stringify({ tasks: [{ question: '迟到的问题' }], selected: null }))); await pending;
  assert.equal(c.state.liveTasks, null);
  c.state.page = 'live'; pending = c.loadLiveTasks(); await c.logout(); finish(new Response(JSON.stringify({ tasks: [], selected: { id: 'late', reasoning: '迟到的思考' } }))); await pending;
  assert.equal(c.state.liveTasks, null); assert.equal(c.state.liveSelectedId, ''); assert.equal(c.state.authenticated, false);
});

test('实时页定时轮询不触发 busy 闪烁，切换任务不被在途轮询丢弃', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let c, resolvePoll, resolveSelect, busyDuringPoll = false;
  await renderToString(createSSRApp({ setup() { c = useConsole(); return () => null; } }));
  c.state.authenticated = true; c.state.page = 'live';
  const calls = [];
  t.mock.method(globalThis, 'fetch', url => {
    calls.push(url);
    if (url.includes('id=task-b')) return new Promise(r => { resolveSelect = r; });
    return new Promise(r => { resolvePoll = r; });
  });

  // 1. 后台自动轮询期间 state.busy.live 保持 false，不会每秒闪烁“正在读取任务…”与禁用按钮
  const initial = c.loadLiveTasks();
  assert.equal(Boolean(c.state.busy.live), false);
  resolvePoll(Response.json({ tasks: [{ id: 'task-a' }, { id: 'task-b' }], selected: { id: 'task-a', answer: 'A 输出' } }));
  await initial;
  assert.equal(c.state.liveSelectedId, 'task-a');

  t.mock.timers.tick(1000);
  busyDuringPoll = Boolean(c.state.busy.live);
  assert.equal(busyDuringPoll, false);

  // 2. 在途后台轮询未返回时切换任务，不会被 busy 丢弃；旧响应迟到也不能覆盖新任务
  c.selectLiveTask('task-b');
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(calls.some(url => url.includes('id=task-b')));
  resolvePoll(Response.json({ tasks: [{ id: 'task-a' }, { id: 'task-b' }], selected: { id: 'task-a', answer: '旧响应' } }));
  resolveSelect(Response.json({ tasks: [{ id: 'task-a' }, { id: 'task-b' }], selected: { id: 'task-b', answer: 'B 输出' } }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(c.state.liveTasks.selected.id, 'task-b');
  assert.equal(c.state.liveTasks.selected.answer, 'B 输出');

  // 3. 手动点击刷新才短时锁定刷新按钮，结束后自动恢复
  const manual = c.loadLiveTasks(true);
  assert.equal(c.state.busy.live, true);
  resolveSelect(Response.json({ tasks: [{ id: 'task-b' }], selected: { id: 'task-b', answer: 'B 更新' } }));
  await manual;
  assert.equal(c.state.busy.live, false);
});

test('签到设置保留草稿，快捷开关仅更新 enabled，退出后迟到响应不恢复成员信息', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let c, finish;
  await renderToString(createSSRApp({ setup() { c = useConsole(); return () => null; } }));
  c.state.authenticated = true;
  const settings = { enabled: false, time: '09:05', notify: true, platforms: { skland: true, miyoushe: true, kuro: true } };
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url, options });
    if (url === '/api/logout') return new Response('{}');
    return new Promise(resolve => finish = resolve);
  });
  const load = c.loadCheckin(); finish(new Response(JSON.stringify({ settings, members: [] }))); await load;
  c.state.checkinSettings.time = '10:30';
  const toggle = c.saveCheckin(true); await c.saveCheckin(true);
  assert.deepEqual(JSON.parse(calls.at(-1).options.body), { enabled: true });
  finish(new Response(JSON.stringify({ settings: { ...settings, enabled: true }, members: [] }))); await toggle;
  assert.equal(c.state.checkinSettings.time, '10:30'); assert.equal(c.state.checkinSettings.enabled, true);
  const pending = c.loadCheckin(); await c.logout();
  finish(new Response(JSON.stringify({ settings, members: [{ user: '10002' }] }))); await pending;
  assert.equal(c.state.checkin, null); assert.equal(c.state.checkinSettings, null);
});

test('退出登录后迟到的插件开关响应不会恢复配置或登录态', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let c, finish;
  await renderToString(createSSRApp({ setup() { c = useConsole(); return () => null; } }));
  c.state.authenticated = true; c.state.config = { linkParsingEnabled: true }; c.state.pluginDetail = 'links';
  t.mock.method(globalThis, 'fetch', async url => url === '/api/logout' ? new Response('{}')
    : await new Promise(resolve => finish = resolve));
  const pending = c.toggleLinks();
  await c.logout();
  finish(new Response(JSON.stringify({ linkParsingEnabled: false })));
  await pending;
  assert.equal(c.state.authenticated, false); assert.deepEqual(c.state.config, {}); assert.equal(c.state.pluginDetail, '');
});

test('定时聊天开关立即单独保存，逐群更新不覆盖白名单草稿，失败和退出保持原状态', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let c, finish;
  await renderToString(createSSRApp({ setup() { c = useConsole(); return () => null; } }));
  c.state.authenticated = true;
  const config = { proactiveChatEnabled: true, groupFollowupEnabled: true, allowedGroups: [{ id: '10003', ds: true, video: true, scheduledChat: true }] };
  c.state.config = structuredClone(config); c.state.model = { systemPrompt: '未保存人设' };
  c.state.groupRules = [{ id: '10003', ds: false, video: false, scheduledChat: true }, { id: '10004', ds: true, video: true }];
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url, patch: options?.body && JSON.parse(options.body) });
    if (url === '/api/logout') return new Response('{}');
    return new Promise(resolve => finish = resolve);
  });
  let pending = c.toggleScheduledChat(); await c.toggleScheduledChat();
  assert.deepEqual(calls, [{ url: '/api/config', patch: { proactiveChatEnabled: false } }]);
  finish(new Response(JSON.stringify({ ...config, proactiveChatEnabled: false }))); await pending;
  assert.equal(c.state.config.proactiveChatEnabled, false); assert.equal(c.state.model.systemPrompt, '未保存人设');
  pending = c.toggleScheduledChatGroup('10003');
  assert.deepEqual(calls.at(-1), { url: '/api/scheduled-chat/groups/10003', patch: { enabled: false } });
  finish(new Response(JSON.stringify({ ...config, allowedGroups: [{ ...config.allowedGroups[0], scheduledChat: false }] }))); await pending;
  assert.deepEqual(c.state.groupRules, [{ id: '10003', ds: false, video: false, scheduledChat: false }, { id: '10004', ds: true, video: true }]);
  pending = c.toggleScheduledChatGroup('10003'); finish(new Response(JSON.stringify({ error: '保存失败' }), { status: 500 })); await pending;
  assert.equal(c.state.config.allowedGroups[0].scheduledChat, false); assert.equal(c.state.toast.error, true);
  pending = c.toggleScheduledFollowup(); assert.deepEqual(calls.at(-1).patch, { groupFollowupEnabled: false });
  await c.logout(); finish(new Response(JSON.stringify(config))); await pending;
  assert.equal(c.state.authenticated, false); assert.deepEqual(c.state.config, {});
});

test('白名单与插件双向同步，保存模型不再提交旧定时字段，群草稿不反转插件设置', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let c;
  await renderToString(createSSRApp({ setup() { c = useConsole(); return () => null; } }));
  c.state.authenticated = true; c.state.role = 'owner';
  let saved = { allowedGroups: [{ id: '10003', ds: true, video: true, scheduledChat: false }], proactiveChatEnabled: false };
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (options?.method === 'PUT') { const patch = JSON.parse(options.body); calls.push(patch); saved = { ...saved, ...patch }; }
    return new Response(JSON.stringify(url === '/api/status' ? {} : saved));
  });
  c.state.config = structuredClone(saved); c.state.groupRules = [{ id: '10003', ds: false, video: true, scheduledChat: true }, { id: '10004', ds: true, video: false }];
  await c.saveGroups();
  assert.deepEqual(calls[0].allowedGroups, [{ id: '10003', ds: false, video: true, scheduledChat: false }, { id: '10004', ds: true, video: false, scheduledChat: true }]);
  c.state.model = { proactiveChatEnabled: true, groupFollowupEnabled: true, model: 'saved-model' }; await c.saveModel();
  assert.equal(Object.hasOwn(calls[1], 'proactiveChatEnabled'), false); assert.equal(Object.hasOwn(calls[1], 'groupFollowupEnabled'), false);
  saved = { ...saved, allowedGroups: ['10005'] }; await c.refresh();
  assert.deepEqual(c.state.config.allowedGroups, ['10005']); // Plugin rows derive from saved config, never the stale form draft.
});

test('自定义时间草稿不被轮询覆盖，单独保存排序后的计划，失败与退出不恢复旧状态', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] }); let c, finish;
  await renderToString(createSSRApp({ setup() { c = useConsole(); return () => null; } }));
  c.state.authenticated = true; c.state.config = { scheduledChatTimes: ['12:00', '15:00', '18:00'] };
  c.state.scheduledChatTimes = ['21:45', '09:30', '09:30']; const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === '/api/logout') return new Response('{}');
    if (!options?.method) return new Response(JSON.stringify(url === '/api/status' ? {} : c.state.config));
    calls.push(JSON.parse(options.body)); return new Promise(resolve => finish = resolve);
  });
  await c.refresh(); assert.deepEqual(c.state.scheduledChatTimes, ['21:45', '09:30', '09:30']);
  let pending = c.saveScheduledChatTimes(); await c.saveScheduledChatTimes();
  assert.deepEqual(calls, [{ scheduledChatTimes: ['21:45', '09:30', '09:30'] }]);
  finish(new Response(JSON.stringify({ scheduledChatTimes: ['09:30', '21:45'] }))); await pending;
  assert.deepEqual(c.state.scheduledChatTimes, ['09:30', '21:45']);
  c.state.scheduledChatTimes = ['']; pending = c.saveScheduledChatTimes(); finish(new Response(JSON.stringify({ error: '时间格式无效' }), { status: 400 })); await pending;
  assert.deepEqual(c.state.scheduledChatTimes, ['']); assert.deepEqual(c.state.config.scheduledChatTimes, ['09:30', '21:45']);
  pending = c.saveScheduledChatTimes(); await c.logout(); finish(new Response(JSON.stringify({ scheduledChatTimes: ['10:00'] }))); await pending;
  assert.equal(c.state.scheduledChatTimes, null); assert.deepEqual(c.state.config, {});
});

test('订阅插件路由、快捷开关和刷新保留草稿，退出后迟到响应不恢复订阅信息',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const oldLocation=globalThis.location,oldHistory=globalThis.history;
 globalThis.location={hash:'#plugins/subscriptions'};globalThis.history={replaceState(_s,_t,hash){globalThis.location.hash=hash;}};
 t.after(()=>{if(oldLocation===undefined)delete globalThis.location;else globalThis.location=oldLocation;if(oldHistory===undefined)delete globalThis.history;else globalThis.history=oldHistory;});
 let c,finish;await renderToString(createSSRApp({setup(){c=useConsole();return()=>null;}}));
 c.state.role='owner';
 c.navigate('plugins/subscriptions');assert.equal(c.state.page,'plugins');assert.equal(c.state.pluginDetail,'subscriptions');assert.equal(location.hash,'#plugins/subscriptions');
 c.state.authenticated=true;const settings={enabled:false,intervalMinutes:10,rsshubUrl:'https://rsshub.app'},calls=[];
 t.mock.method(globalThis,'fetch',async(url,options)=>{calls.push({url,options});if(url==='/api/logout')return new Response('{}');return new Promise(r=>finish=r);});
 let pending=c.loadSubscriptions();finish(new Response(JSON.stringify({settings,entries:[]})));await pending;
 c.state.subscriptionSettings.intervalMinutes=25;c.state.subscriptionDraft.name='未保存订阅';
 pending=c.saveSubscriptionSettings(true);await c.saveSubscriptionSettings(true);assert.deepEqual(JSON.parse(calls.at(-1).options.body),{enabled:true});
 finish(new Response(JSON.stringify({settings:{...settings,enabled:true},entries:[]})));await pending;assert.equal(c.state.subscriptionSettings.intervalMinutes,25);assert.equal(c.state.subscriptionSettings.enabled,true);assert.equal(c.state.subscriptionDraft.name,'未保存订阅');
 const entry={id:'test-id',name:'Release',type:'github',source:'owner/repo',groups:['10003'],enabled:true,include:'',exclude:''};
 c.editSubscription(entry);c.state.subscriptionDraft.groups.push('10005');assert.deepEqual(entry.groups,['10003']);assert.equal(c.state.subscriptionDraft.crossPlatformMatch,true);
 c.editSubscription({...entry,crossPlatformMatch:false});assert.equal(c.state.subscriptionDraft.crossPlatformMatch,false);
 pending=c.subscriptionAction(entry.id,'preview');await c.logout();finish(new Response(JSON.stringify({title:'迟到的源',items:[]})));await pending;
 assert.equal(c.state.subscriptions,null);assert.equal(c.state.subscriptionSettings,null);assert.equal(c.state.subscriptionDraft.name,'');assert.equal(c.state.subscriptionPreview,null);
});

test('按群取消订阅只修改当前群，最后一个群才删除来源，失败保留其他目标', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  let c;
  await renderToString(createSSRApp({setup(){c=useConsole();return()=>null;}}));
  const entry={id:'one',name:'测试博主',type:'bilibili',source:'123',groups:['10001','10002'],enabled:true,include:'',exclude:''};
  c.state.subscriptions={settings:{enabled:true},entries:[structuredClone(entry)]};
  const calls=[];
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    calls.push({url,method:options.method,body:JSON.parse(options.body)});
    return new Response(JSON.stringify({settings:{enabled:true},entries:url.endsWith('/remove')?[]:[{...entry,groups:['10002']}]}));
  });
  const firstRemoval = c.removeSubscriptionGroup('one','10001'); c.resolveConfirmation(true); await firstRemoval;
  assert.deepEqual(calls[0],{url:'/api/subscriptions/one',method:'PUT',body:{groups:['10002']}});
  assert.deepEqual(c.state.subscriptions.entries[0].groups,['10002']);
  const duplicateRemoval = c.removeSubscriptionGroup('one','10001'); c.resolveConfirmation(true); await duplicateRemoval; assert.equal(calls.length,1);
  const lastRemoval = c.removeSubscriptionGroup('one','10002'); assert.equal(c.state.confirmation.title, '删除这条订阅？'); c.resolveConfirmation(true); await lastRemoval;
  assert.deepEqual(calls[1],{url:'/api/subscriptions/one/remove',method:'POST',body:{}});
  assert.deepEqual(c.state.subscriptions.entries,[]);
  c.state.subscriptions.entries=[structuredClone(entry)];
  t.mock.method(globalThis,'fetch',async()=>new Response(JSON.stringify({error:'保存失败'}),{status:500}));
  const failedRemoval = c.removeSubscriptionGroup('one','10001'); c.resolveConfirmation(true); await failedRemoval;
  assert.deepEqual(c.state.subscriptions.entries[0].groups,['10001','10002']);assert.equal(c.state.toast.error,true);
});

test('OpenAI 保存独立字段并同步规范化地址，留空保留两家密钥', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { defaultConfig, publicConfig, validatePatch } = await import('../src/config.mjs');
  let c; await renderToString(createSSRApp({ setup() { c = useConsole(); return () => null; } }));
  let config = { ...defaultConfig(), deepseekKey: 'DS_TEST_ONLY', openaiKey: 'OLD_OPENAI_TEST_ONLY' };
  c.state.config = publicConfig(config);
  c.state.model = { ...publicConfig(config), apiProvider: 'openai', openaiUrl: 'https://api.openai.com/v1/', openaiKey: '  ', deepseekKey: '' };
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === '/api/models') return Response.json({ models: [{ id: 'gpt-4.1-mini' }] });
    assert.equal(url, '/api/config'); const patch = JSON.parse(options.body); calls.push(patch);
    config = validatePatch(config, patch); return Response.json(publicConfig(config));
  });
  await c.saveModel(); await Promise.resolve();
  assert.equal(calls[0].apiProvider, 'openai'); assert.equal(calls[0].openaiMaxTokensUnlimited, true);
  assert.equal(Object.hasOwn(calls[0], 'openaiKey'), false); assert.equal(Object.hasOwn(calls[0], 'deepseekKey'), false);
  assert.equal(c.state.model.openaiUrl, 'https://api.openai.com/v1'); assert.equal(c.state.model.openaiKey, '');
  assert.equal(config.deepseekKey, 'DS_TEST_ONLY'); assert.equal(config.openaiKey, 'OLD_OPENAI_TEST_ONLY');
  assert.equal(c.state.config.modelApiKeyConfigured, true); assert.equal(c.state.config.activeModel, 'gpt-4.1-mini');
  assert.deepEqual(configPatch({ openaiMaxTokens: '4096', openaiMaxTokensUnlimited: false }, ['openaiMaxTokens', 'openaiMaxTokensUnlimited']), { openaiMaxTokens: 4096, openaiMaxTokensUnlimited: false });
});

test('新插件路由、群管自动化与自定义指令/知识库/记忆/提醒交互保留草稿', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const oldLocation = globalThis.location, oldHistory = globalThis.history;
  globalThis.location = { hash: '#plugins' };
  globalThis.history = {
    replaceState(_s, _t, hash) { globalThis.location.hash = hash; },
    pushState(_s, _t, hash) { globalThis.location.hash = hash; }
  };
  t.after(() => {
    if (oldLocation === undefined) delete globalThis.location; else globalThis.location = oldLocation;
    if (oldHistory === undefined) delete globalThis.history; else globalThis.history = oldHistory;
  });

  const { createServer } = await import('vite');
  const vite = await createServer({ appType: 'custom', logLevel: 'silent', server: { middlewareMode: true } });
  t.after(() => vite.close());

  const consoleModule = await vite.ssrLoadModule('/src/composables/useConsole.js');
  let c;
  await renderToString(createSSRApp({ setup() { c = consoleModule.useConsole(); return () => null; } }));
  c.state.authenticated = true; c.state.role = 'owner';
  c.state.config = { enabled: true, botId: '10001', allowedGroups: [{ id: '10003', ds: true, video: true, scheduledChat: true }], asrApiKeyConfigured: true };

  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    const method = String(options.method || 'GET').toUpperCase();
    let body = null;
    if (typeof options.body === 'string') {
      try { body = JSON.parse(options.body); } catch { body = options.body; }
    }
    calls.push({ url: String(url), method, body });
    if (String(url).startsWith('/api/custom-commands')) return Response.json({ rules: body?.rules || [] });
    if (String(url) === '/api/config' && method === 'PUT') return Response.json({ ...c.state.config, ...body });
    return Response.json({ ok: true, items: [], total: 0 });
  });
  const lastCall = (method, fragment) => calls.filter(call => call.method === method && call.url.includes(fragment)).pop();

  c.navigate('plugins/custom-commands');
  assert.equal(c.state.page, 'plugins');
  assert.equal(c.state.pluginDetail, 'custom-commands');

  c.navigate('plugins/knowledge-memory');
  assert.equal(c.state.page, 'plugins');
  assert.equal(c.state.pluginDetail, 'knowledge-memory');

  c.navigate('plugins/automation-events');
  assert.equal(c.state.page, 'plugins');
  assert.equal(c.state.pluginDetail, 'automation-events');

  calls.length = 0;
  c.state.automation = { welcomeEnabled: true, welcomeTemplate: '欢迎 {{user}}', asrApiKey: '  ', groupContextWindowSize: 12 };
  await c.saveAutomationSettings();
  const automationPut = lastCall('PUT', '/api/config');
  assert.ok(automationPut, '保存自动化设置应 PUT /api/config');
  assert.equal(Object.hasOwn(automationPut.body, 'asrApiKey'), false, '空白 asrApiKey 不应提交');

  calls.length = 0;
  c.state.config.allowedGroups = [{ id: '10003', ds: true, video: true, scheduledChat: true }];
  await c.toggleWelcomeGroup('10003');
  const togglePut = lastCall('PUT', '/api/config');
  assert.ok(togglePut, '切换入群欢迎应 PUT /api/config');
  assert.equal(togglePut.body.allowedGroups[0].welcome, false);

  calls.length = 0;
  const rules = [{ id: 'rule-1', trigger: '/公告', matchType: 'exact', actionType: 'reply', content: 'pong', groups: [], allowPrivate: false, cooldownSeconds: 0, enabled: true }];
  await c.saveCustomCommands(rules);
  assert.deepEqual(lastCall('PUT', '/api/custom-commands')?.body.rules, rules);

  calls.length = 0;
  await c.saveKnowledgeEntry({ scopeId: 'all', title: '部署说明', tags: '', content: '本地提交', enabled: true });
  assert.ok(lastCall('POST', '/api/knowledge'));

  calls.length = 0;
  await c.addMemoryFact({ scopeType: 'group', scopeId: '10003', content: '记得测试', botId: '10001' });
  assert.ok(lastCall('POST', '/api/memory'));

  calls.length = 0;
  await c.addReminder({ targetType: 'group', groupId: '10003', userId: '10002', time: '5分钟后', content: '检查备份' });
  assert.ok(lastCall('POST', '/api/reminders'));

  for (const name of ['ConnectionPanel', 'ModelPanel', 'LinksPanel', 'CustomCommandsPanel', 'KnowledgeMemoryPanel', 'AutomationEventsPanel', 'SecurityPanel', 'ChatsPanel', 'PluginsPanel', 'TavernPanel', 'UsageScopesPanel', 'ApiBillingPanel']) {
    const { default: Panel } = await vite.ssrLoadModule(`/src/components/${name}.vue`);
    const app = createSSRApp(Panel);
    app.provide(consoleModule.consoleKey, c);
    const html = await renderToString(app);
    assert.equal(typeof html, 'string');
    assert.ok(html.length > 0, `${name} 应能在 SSR 下渲染`);
    if (name === 'ConnectionPanel') {
      assert.doesNotMatch(html, /name="botId"/);
      assert.match(html, /无需指定机器人 QQ 号/);
    }
    if (name === 'ModelPanel') {
      assert.match(html, /name="platformLookupEnabled"/);
      assert.match(html, /name="browserUseEnabled"/);
      assert.match(html, /沙箱浏览器自主浏览/);
    }
    if (name === 'LinksPanel') {
      assert.match(html, /name="linkDouyinProxyUrl"/);
      assert.match(html, /抖音 SOCKS5 代理/);
    }
    if (name === 'UsageScopesPanel') {
      assert.match(html, /群聊与成员消耗排名/);
      assert.match(html, /scope-submit-btn/);
    }
    if (name === 'ApiBillingPanel') {
      assert.match(html, /后续估算的单价与高级设置/);
      assert.match(html, /价目表与计费规则/);
      assert.match(html, /billing-advanced-disclosure/);
    }
  }

  const { default: TokenUsagePanel } = await vite.ssrLoadModule('/src/components/TokenUsagePanel.vue');
  const pricingApp = createSSRApp(TokenUsagePanel, { pricingOnly: true });
  pricingApp.provide(consoleModule.consoleKey, c);
  const pricingHtml = await renderToString(pricingApp);
  assert.match(pricingHtml, /is-pricing-only/);
  assert.match(pricingHtml, /官方模型参考价目表/);
  assert.match(pricingHtml, /legacy-rules-summary/);
});

test('自动备份、在线解密校验与消息全文搜索工作流', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let c;
  await renderToString(createSSRApp({ setup() { c = useConsole(); return () => null; } }));
  c.state.authenticated = true;

  const calls = [];
  let nextJson = () => ({ ok: true });
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    const method = String(options.method || 'GET').toUpperCase();
    let body = null;
    if (typeof options.body === 'string') {
      try { body = JSON.parse(options.body); } catch { body = options.body; }
    }
    calls.push({ url: String(url), method, body });
    return Response.json(nextJson());
  });
  const lastCall = (method, fragment) => calls.filter(call => call.method === method && call.url.includes(fragment)).pop();

  calls.length = 0;
  const settings = { enabled: true, intervalHours: 12, keepCount: 5, passphraseConfigured: true, lastBackupAt: 1000, lastBackupFile: 'auto.qqbak.enc', lastError: '' };
  const backups = [{ name: 'auto.qqbak.enc', bytes: 2048, mtimeMs: 1000 }];
  nextJson = () => ({ settings, backups });
  await c.loadAutoBackup();
  assert.ok(lastCall('GET', '/api/backup/settings'));
  assert.equal(c.state.autoBackup.backups.length, 1);

  calls.length = 0;
  nextJson = () => ({ ok: true, info: { filesCount: 3, createdAt: '2026-01-01T00:00:00Z', entries: [{ path: 'config.json', bytes: 512 }] } });
  c.state.backupRestore.fileName = 'auto.qqbak.enc';
  c.state.backupRestore.backupPassword = 'backup-secret';
  await c.inspectBackup();
  assert.ok(lastCall('POST', '/api/backup/inspect'));
  assert.equal(c.state.backupRestore.inspectResult.filesCount, 3);

  assert.equal(typeof c.restoreBackup, 'undefined', '控制台不得提供在线覆盖运行中数据库的操作');

  calls.length = 0;
  nextJson = () => ({ total: 1, items: [{ turnId: 9, conversationId: 'c1', groupId: '10003', userId: '10002', prompt: '火锅', reply: '微辣', model: 'deepseek-chat', status: 'sent', createdAt: 1000 }] });
  c.state.chatMessageSearch.query = '火锅';
  await c.searchConversationMessages();
  assert.ok(lastCall('GET', '/api/conversations/search'));
  assert.equal(c.state.chatMessageSearch.items.length, 1);
  assert.equal(c.state.chatMessageSearch.total, 1);
});

test('已授信账号快速登录调用 /api/napcat/quick-login 更新在线态并在失败时保留离线反馈', async t => {
  let c;
  await renderToString(createSSRApp({ setup() { c = useConsole(); return () => null; } }));
  c.state.authenticated = true;
  c.state.napcat = { qq: { state: 'offline', label: '等待扫码' }, webui: { authenticated: true }, onebot: {}, account: {} };
  c.state.napcatQuickAccounts = [{ uin: '123456789', nickname: '授信测试号' }];

  let failQuick = true;
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    if (url === '/api/napcat/quick-login' && options.method === 'POST') {
      assert.deepEqual(JSON.parse(options.body), { uin: '123456789' });
      if (failQuick) return Response.json({ error: '需要安全验证，请重新授信' }, { status: 502 });
      return Response.json({ qq: { state: 'online', label: 'QQ 在线', detail: 'QQ 已登录' }, webui: { authenticated: true }, onebot: { reachable: true, online: true }, account: { userId: '123456789', nickname: '授信测试号' } });
    }
    if (url === '/api/napcat/refresh') return Response.json({ qq: { state: 'offline', label: '等待扫码' }, webui: { authenticated: true }, onebot: {}, account: {} });
    return Response.json({ accounts: [{ uin: '123456789', nickname: '授信测试号' }] });
  });

  await c.quickLoginNapcat('123456789');
  assert.match(c.state.napcatQuickError, /安全验证/);
  assert.equal(c.state.napcatQuickAccounts.length, 1);

  failQuick = false;
  await c.quickLoginNapcat('123456789');
  assert.equal(c.state.napcat.qq.state, 'online');
  assert.equal(c.state.napcatQuickAccounts.length, 0);
  assert.equal(c.state.napcatQuickError, '');

  // 验证首次拉取为空数组时不会锁死缓存，后续检查状态可刷新出最新已授信账号
  c.state.page = 'connection';
  c.state.napcat = { qq: { state: 'waiting_scan', label: '等待扫码' }, webui: { authenticated: true }, onebot: {}, account: {} };
  let returnEmptyList = true;
  t.mock.method(globalThis, 'fetch', async url => {
    if (url === '/api/napcat/quick-login') {
      return Response.json({ accounts: returnEmptyList ? [] : [{ uin: '3401331150', nickname: '罗 博 特～' }] });
    }
    return Response.json({ qq: { state: 'waiting_scan', label: '等待扫码' }, webui: { authenticated: true }, onebot: {}, account: {} });
  });
  await c.loadNapcatQuickAccounts();
  assert.equal(c.state.napcatQuickAccounts.length, 0);
  returnEmptyList = false;
  await c.refreshNapcat();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(c.state.napcatQuickAccounts, [{ uin: '3401331150', nickname: '罗 博 特～' }]);
});

test('工作空间受限角色路由守卫、状态自动刷新与改密校验清理', async t => {
  const oldLocation = globalThis.location, oldHistory = globalThis.history;
  globalThis.location = { hash: '#overview' };
  globalThis.history = { replaceState(_s, _t, hash) { globalThis.location.hash = hash; }, pushState(_s, _t, hash) { globalThis.location.hash = hash; } };
  t.after(() => {
    if (oldLocation === undefined) delete globalThis.location; else globalThis.location = oldLocation;
    if (oldHistory === undefined) delete globalThis.history; else globalThis.history = oldHistory;
  });

  let c;
  await renderToString(createSSRApp({ setup() { c = useConsole(); return () => null; } }));
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    calls.push({ url: String(url), method: String(options.method || 'GET').toUpperCase() });
    if (String(url) === '/api/workspace/status') return Response.json({ enabled: true, active: 0, queued: 0, startedAt: 1000, lastEventAt: 0 });
    return Response.json({ ok: true });
  });

  c.state.authenticated = true;
  c.state.role = 'viewer';
  c.navigate('accounts');
  assert.equal(c.state.page, 'overview');
  assert.equal(globalThis.location.hash, '#overview');
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(calls.some(call => call.url === '/api/workspace/status' && call.method === 'GET'));

  c.navigate('my-account');
  assert.equal(c.state.page, 'my-account');
  c.state.password.currentPassword = 'oldpass12';
  c.state.password.newPassword = 'short';
  c.state.password.confirmPassword = 'short';
  await c.changePassword();
  assert.equal(c.state.passwordError, '新密码长度需为 8–256 个字符');

  c.state.password.newPassword = 'newpassword1';
  c.state.password.confirmPassword = 'newpassword2';
  await c.changePassword();
  assert.equal(c.state.passwordError, '两次输入的新密码不一致');

  c.navigate('overview');
  assert.equal(c.state.password.currentPassword, '');
  assert.equal(c.state.passwordError, '');

  c.state.role = 'owner';
  c.navigate('my-account');
  assert.equal(c.state.page, 'security');
  c.navigate('operation');
  assert.equal(c.state.page, 'overview');
});

test('五级角色前端路由守卫隔离插件/白名单/连接页面，且仅 owner 可访问健康管家', async t => {
  const oldLocation = globalThis.location, oldHistory = globalThis.history;
  globalThis.location = { hash: '#overview' };
  globalThis.history = { replaceState(_s, _t, hash) { globalThis.location.hash = hash; }, pushState(_s, _t, hash) { globalThis.location.hash = hash; } };
  t.after(() => {
    if (oldLocation === undefined) delete globalThis.location; else globalThis.location = oldLocation;
    if (oldHistory === undefined) delete globalThis.history; else globalThis.history = oldHistory;
  });

  let c;
  await renderToString(createSSRApp({ setup() { c = useConsole(); return () => null; } }));
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    calls.push({ url: String(url), method: String(options.method || 'GET').toUpperCase(), body: options.body ? JSON.parse(options.body) : null });
    return Response.json({ ok: true, enabled: true, entries: [], settings: {}, rules: [], items: [], allowedGroups: [] });
  });
  c.state.authenticated = true;

  // L4 admin：允许群插件与群白名单；拦截健康管家、签到、链接解析、私聊白名单、密钥/账号管理
  c.state.role = 'admin';
  for (const denied of ['accounts', 'chats', 'model', 'security', 'connection']) {
    c.navigate(denied);
    assert.equal(c.state.page, 'overview', `admin denied ${denied}`);
  }
  c.navigate('whitelist/private');
  assert.equal(c.state.page, 'whitelist');
  assert.equal(c.state.whitelistTab, 'groups');
  for (const blockedPlugin of ['plugins/health-planner', 'plugins/checkin', 'plugins/links']) {
    c.navigate(blockedPlugin);
    assert.equal(c.state.page, 'plugins');
    assert.equal(c.state.pluginDetail, '', `admin blocked ${blockedPlugin}`);
  }
  c.navigate('plugins/subscriptions');
  assert.equal(c.state.page, 'plugins');
  assert.equal(c.state.pluginDetail, 'subscriptions');

  // admin 保存群管配置走 /api/workspace/config，不携带 owner 专属字段
  c.state.automation.asrApiKey = 'should-not-send';
  c.state.automation.adminAlertQq = '10001';
  c.state.automation.voiceTranscriptionEnabled = true;
  c.state.automation.welcomeEnabled = true;
  await c.saveAutomationSettings();
  const wsPut = calls.find(call => call.url === '/api/workspace/config' && call.method === 'PUT');
  assert.ok(wsPut);
  assert.equal(wsPut.body.welcomeEnabled, true);
  assert.equal('asrApiKey' in wsPut.body, false);
  assert.equal('adminAlertQq' in wsPut.body, false);
  assert.equal('voiceTranscriptionEnabled' in wsPut.body, false);

  // L3 maintainer：允许 connection、logs、live、operation
  c.state.role = 'maintainer';
  c.navigate('connection');
  assert.equal(c.state.page, 'connection');
  c.navigate('logs');
  assert.equal(c.state.page, 'logs');
  c.navigate('live');
  assert.equal(c.state.page, 'live');
  c.navigate('plugins/health-planner');
  assert.equal(c.state.page, 'overview');

  // L2 operator：允许 live、operation，拦截 logs/connection
  c.state.role = 'operator';
  c.navigate('live');
  assert.equal(c.state.page, 'live');
  c.navigate('logs');
  assert.equal(c.state.page, 'overview');
  c.navigate('connection');
  assert.equal(c.state.page, 'overview');

  // owner：允许 health-planner
  c.state.role = 'owner';
  c.navigate('plugins/health-planner');
  assert.equal(c.state.page, 'plugins');
  assert.equal(c.state.pluginDetail, 'health-planner');
});
