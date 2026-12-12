import test from 'node:test';
import assert from 'node:assert/strict';
import { OnebotEventHandler, sanitizeComment } from '../src/onebot-events.mjs';

const NOW = Date.parse('2026-11-18T02:00:00Z');

function fixture(t, config = {}, extra = {}) {
  const calls = [], logs = [];
  let clock = NOW;
  const store = {
    config: {
      enabled: true,
      botId: '',
      allowedGroups: ['10003'],
      allowedPrivateUsers: ['10002'],
      ...config,
    },
  };
  const onebot = async (action, params) => { calls.push({ action, params }); };
  const handler = new OnebotEventHandler(store, {
    onebot,
    log: (...args) => logs.push(args),
    now: () => clock,
    ...extra,
  });
  t.after(() => handler.close());
  return {
    handler, store, calls, logs,
    advance(ms) { clock += ms; },
    async settle() { await Promise.all([...handler.jobs]); },
  };
}

const groupIncrease = (extra = {}) => ({
  time: 1000, self_id: 10001, post_type: 'notice', notice_type: 'group_increase',
  group_id: 10003, user_id: 10002, ...extra,
});

const poke = (extra = {}) => ({
  time: 2000, self_id: 10001, post_type: 'notice', notice_type: 'notify', sub_type: 'poke',
  group_id: 10003, user_id: 10002, target_id: 10001, ...extra,
});

const friendRequest = (extra = {}) => ({
  time: 3000, self_id: 10001, post_type: 'request', request_type: 'friend',
  user_id: 10002, comment: '', flag: 'flag-friend', ...extra,
});

const groupRequest = (extra = {}) => ({
  time: 4000, self_id: 10001, post_type: 'request', request_type: 'group',
  group_id: 10003, user_id: 10002, comment: '', flag: 'flag-group', sub_type: 'add', ...extra,
});

const textOf = call => call.params.message.map(part => part.type === 'text' ? part.data.text : `@${part.data.qq}`).join('');

test('message 事件不处理，直接返回 null', t => {
  const { handler } = fixture(t);
  assert.equal(handler.receive({ post_type: 'message', message_type: 'group' }), null);
  assert.equal(handler.receive(null), null);
});

test('未启用或未知事件类型时忽略 notice，不再受旧 botId 配置限制', t => {
  const disabled = fixture(t, { enabled: false });
  assert.deepEqual(disabled.handler.receive(groupIncrease()), { ignored: 'disabled' });

  const switched = fixture(t, { botId: '99999', welcomeEnabled: true });
  assert.deepEqual(switched.handler.receive(groupIncrease({ self_id: 3865033985 })), { accepted: true, eventType: 'group_increase' });

  const other = fixture(t);
  assert.deepEqual(other.handler.receive({ ...groupIncrease(), notice_type: 'group_decrease' }), { ignored: 'event_type' });
});

test('入群欢迎默认关闭，开启后 @ 用户发送欢迎语', async t => {
  const off = fixture(t);
  assert.deepEqual(off.handler.receive(groupIncrease()), { ignored: 'welcome_disabled' });

  const f = fixture(t, { welcomeEnabled: true });
  assert.deepEqual(f.handler.receive(groupIncrease()), { accepted: true, eventType: 'group_increase' });
  await f.settle();
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].action, 'send_group_msg');
  assert.equal(f.calls[0].params.group_id, '10003');
  assert.equal(f.calls[0].params.message[0].type, 'at');
  assert.equal(f.calls[0].params.message[0].data.qq, '10002');
  assert.match(textOf(f.calls[0]), /欢迎 10002 加入本群/);
});

test('入群欢迎支持自定义模板与群级 welcome 开关', async t => {
  const f = fixture(t, {
    welcomeEnabled: true,
    allowedGroups: [{ id: '10003', welcome: true }],
    welcomeTemplate: '你好 {{ user }}，欢迎来到 {{user}} 的群。',
  });
  assert.deepEqual(f.handler.receive(groupIncrease()), { accepted: true, eventType: 'group_increase' });
  await f.settle();
  assert.equal(textOf(f.calls[0]), '@10002 你好 10002，欢迎来到 10002 的群。');

  const blocked = fixture(t, { welcomeEnabled: true, allowedGroups: [{ id: '10003', welcome: false }] });
  assert.deepEqual(blocked.handler.receive(groupIncrease()), { ignored: 'welcome_disabled' });
});

test('入群欢迎忽略机器人自己、非白名单群，并去重与冷却', async t => {
  const f = fixture(t, { welcomeEnabled: true });
  assert.deepEqual(f.handler.receive(groupIncrease({ user_id: 10001 })), { ignored: 'invalid_event' });
  assert.deepEqual(f.handler.receive(groupIncrease({ group_id: 10009 })), { ignored: 'group_not_allowed' });

  const first = groupIncrease();
  assert.deepEqual(f.handler.receive(first), { accepted: true, eventType: 'group_increase' });
  assert.deepEqual(f.handler.receive(first), { ignored: 'duplicate' });
  assert.deepEqual(f.handler.receive({ ...first, time: 1001, notice_id: 'n-2' }), { ignored: 'cooldown' });

  f.advance(60_000);
  assert.deepEqual(f.handler.receive({ ...first, time: 1002, notice_id: 'n-3' }), { accepted: true, eventType: 'group_increase' });
  await f.settle();
  assert.equal(f.calls.length, 2);
});

test('群聊戳一戳回应并在 15 秒内冷却', async t => {
  const f = fixture(t);
  assert.deepEqual(f.handler.receive(poke()), { accepted: true, eventType: 'poke' });
  await f.settle();
  assert.equal(f.calls[0].action, 'send_group_msg');
  assert.equal(f.calls[0].params.group_id, '10003');
  assert.ok(textOf(f.calls[0]).length > 0);

  assert.deepEqual(f.handler.receive(poke({ time: 2001 })), { ignored: 'cooldown' });
  f.advance(15_000);
  assert.deepEqual(f.handler.receive(poke({ time: 2002 })), { accepted: true, eventType: 'poke' });
  await f.settle();
  assert.equal(f.calls.length, 2);
});

test('戳一戳忽略非本人目标、关闭开关与非白名单', t => {
  const f = fixture(t);
  assert.deepEqual(f.handler.receive(poke({ target_id: 10002 })), { ignored: 'not_target' });
  assert.deepEqual(f.handler.receive(poke({ group_id: 10009 })), { ignored: 'group_not_allowed' });

  const off = fixture(t, { pokeEnabled: false });
  assert.deepEqual(off.handler.receive(poke()), { ignored: 'poke_disabled' });

  const privateBlocked = fixture(t, { allowedPrivateUsers: [] });
  assert.deepEqual(privateBlocked.handler.receive(poke({ group_id: undefined })), { ignored: 'private_not_allowed' });
});

test('私聊戳一戳按私聊白名单发送', async t => {
  const f = fixture(t);
  assert.deepEqual(f.handler.receive(poke({ group_id: undefined })), { accepted: true, eventType: 'poke' });
  await f.settle();
  assert.equal(f.calls[0].action, 'send_private_msg');
  assert.equal(f.calls[0].params.user_id, '10002');
});

test('配置 askModel 时使用模型生成的短句', async t => {
  const asked = [];
  const f = fixture(t, {}, {
    askModel: async options => { asked.push(options); return '  别戳啦，我在呢。  '; },
  });
  assert.deepEqual(f.handler.receive(poke()), { accepted: true, eventType: 'poke' });
  await f.settle();
  assert.equal(asked.length, 1);
  assert.equal(asked[0].purpose, 'onebot_poke');
  assert.equal(textOf(f.calls[0]), '别戳啦，我在呢。');
});

test('好友申请关键字自动通过，并去重', async t => {
  const f = fixture(t, { requestAutoApproveKeyword: '暗号' });
  const event = friendRequest({ comment: '你好，暗号是芝麻开门' });
  assert.deepEqual(f.handler.receive(event), { accepted: true, eventType: 'friend_request' });
  await f.settle();
  assert.deepEqual(f.calls, [{ action: 'set_friend_add_request', params: { flag: 'flag-friend', sub_type: '', approve: true } }]);
  assert.deepEqual(f.handler.receive(event), { ignored: 'duplicate' });
});

test('群申请关键字自动通过并携带群号', async t => {
  const f = fixture(t, { requestAutoApproveKeyword: '答案' });
  assert.deepEqual(f.handler.receive(groupRequest({ comment: '答案是 42' })), { accepted: true, eventType: 'group_request' });
  await f.settle();
  assert.equal(f.calls[0].action, 'set_group_add_request');
  assert.equal(f.calls[0].params.group_id, '10003');
  assert.equal(f.calls[0].params.approve, true);
  assert.equal(f.calls[0].params.flag, 'flag-group');
  assert.equal(f.calls[0].params.sub_type, 'add');
});

test('申请通知管理员时脱敏附言并包含来源信息', async t => {
  const f = fixture(t, { requestNotifyAdminEnabled: true, adminAlertQq: '88888' });
  assert.deepEqual(f.handler.receive(groupRequest({ comment: '申请人[CQ:face,id=1] 想进群\n谢谢' })),
    { accepted: true, eventType: 'request' });
  await f.settle();
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].action, 'send_private_msg');
  assert.equal(f.calls[0].params.user_id, '88888');
  const text = textOf(f.calls[0]);
  assert.match(text, /【群申请】/);
  assert.match(text, /申请人：10002/);
  assert.match(text, /群号：10003/);
  assert.match(text, /附言：申请人 想进群 谢谢/);
  assert.doesNotMatch(text, /CQ:/);
});

test('管理员 QQ 不合法时不发送通知，关键字不匹配时也不自动通过', t => {
  const badAdmin = fixture(t, { requestNotifyAdminEnabled: true, adminAlertQq: 'abc' });
  assert.deepEqual(badAdmin.handler.receive(friendRequest({ comment: '随便' })), { ignored: 'request_no_action' });

  const keywordMiss = fixture(t, { requestAutoApproveKeyword: '暗号' });
  assert.deepEqual(keywordMiss.handler.receive(friendRequest({ comment: '没有关键词' })), { ignored: 'request_no_action' });
});

test('close 后不再接收事件', t => {
  const f = fixture(t, { welcomeEnabled: true });
  f.handler.close();
  assert.equal(f.handler.receive(groupIncrease()), null);
  assert.equal(f.handler.jobs.size, 0);
});

test('OneBot 慢请求下限制后台任务数，容量释放后恢复接收', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const f = fixture(t, { requestAutoApproveKeyword: '暗号', requestNotifyAdminEnabled: true, adminAlertQq: '88888' }, {
    onebot: async () => gate,
  });
  for (let i = 0; i < 16; i++) {
    assert.equal(f.handler.receive(friendRequest({ flag: `flag-${i}`, comment: '暗号' })).accepted, true);
  }
  assert.equal(f.handler.jobs.size, 32);
  assert.deepEqual(f.handler.receive(friendRequest({ flag: 'overflow', comment: '暗号' })), { ignored: 'busy' });
  assert.equal(f.handler.jobs.size, 32);
  release();
  await f.settle();
  assert.equal(f.handler.jobs.size, 0);
  assert.equal(f.handler.receive(friendRequest({ flag: 'overflow', comment: '暗号' })).accepted, true);
  await f.settle();
});

test('sanitizeComment 去除 CQ 码、控制字符并截断', () => {
  assert.equal(sanitizeComment('a[CQ:at,qq=1]b\nc'), 'ab c');
  assert.equal(sanitizeComment('x'.repeat(300)).length, 200);
  assert.equal(sanitizeComment(null), '');
});
