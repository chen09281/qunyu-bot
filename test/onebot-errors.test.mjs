import test from 'node:test';
import assert from 'node:assert/strict';
import { onebotResponseError, onebotRequestError, onebotFailureInfo } from '../src/onebot-errors.mjs';
import { Bot } from '../src/bot.mjs';
import { Napcat } from '../src/napcat.mjs';

test('OneBot response classification uses only explicit allowlisted signals', () => {
  const cases = [
    [{ status: 'failed', retcode: 1200, wording: 'rich media transfer failed' }, 'media_transfer', 1200],
    [{ status: 'failed', retcode: 1200, wording: '媒体传输失败' }, 'media_transfer', 1200],
    [{ status: 'failed', retcode: 1200, wording: 'w21 登录失败 rich media transfer failed' }, 'auth', 1200],
    [{ status: 'failed', retcode: 1200, wording: 'generic failed' }, 'rejected', 1200],
    [{ status: 'failed', retcode: 1200, wording: 'send timed out: rich media transfer failed' }, 'timeout', 1200],
    [{ status: 'async', retcode: 1, wording: 'queued' }, 'unknown_result', 1],
    [{ status: 'failed', retcode: 1200, wording: 'authentication failed: rich media transfer failed' }, 'auth', 1200],
    [{ status: 'failed', retcode: 'bad', wording: 'unknown' }, 'rejected', null]
  ];
  for (const [input, kind, retcode] of cases) {
    const error = onebotResponseError(input);
    assert.equal(error.code, 'ONEBOT_FAILURE');
    assert.deepEqual(onebotFailureInfo(error), { kind, retcode });
    assert.match(error.message, /OneBot 调用失败/);
    assert.ok(!JSON.stringify(error).includes(input.wording));
  }
});

test('request failures are sanitized and arbitrary errors cannot claim media failure', () => {
  for (const [input, kind] of [
    [new Error('上游请求超时'), 'timeout'],
    [Object.assign(new Error('PRIVATE_TIMEOUT'), { name: 'TimeoutError' }), 'timeout'],
    [Object.assign(new Error('PRIVATE_TIMEOUT'), { code: 'ETIMEDOUT' }), 'timeout'],
    [new Error('上游 HTTP 401'), 'auth'],
    [new Error('上游 HTTP 500'), 'unknown_result'],
    [Object.assign(new Error('PRIVATE_HOST'), { transportUnavailable: true }), 'unreachable'],
    [new Error('rich media transfer failed PRIVATE_TOKEN'), 'unknown_result']
  ]) {
    const error = onebotRequestError(input);
    assert.deepEqual(onebotFailureInfo(error), { kind, retcode: null });
    assert.ok(!error.message.includes('PRIVATE_TOKEN'));
    assert.equal(Object.hasOwn(error, 'cause'), false);
  }
  assert.deepEqual(onebotFailureInfo(new Error('rich media transfer failed')), { kind: 'unknown_result', retcode: null });
});

test('Bot.onebot wraps transport errors and response failures', async () => {
  const bot = Object.create(Bot.prototype);
  bot.store = { config: { onebotUrl: 'http://localhost:3000', onebotToken: 'PRIVATE_TOKEN' } };
  bot.request = async () => { throw new Error('PRIVATE_UPSTREAM_BODY'); };
  await assert.rejects(bot.onebot('send_group_msg'), error => {
    assert.deepEqual(onebotFailureInfo(error), { kind: 'unknown_result', retcode: null });
    assert.ok(!JSON.stringify(error).includes('PRIVATE'));
    return true;
  });
  bot.request = async () => ({ status: 'failed', retcode: 1200, wording: 'rich media transfer failed PRIVATE_UPSTREAM_BODY' });
  await assert.rejects(bot.onebot('send_group_msg'), error => {
    assert.deepEqual(onebotFailureInfo(error), { kind: 'media_transfer', retcode: 1200 });
    assert.ok(!JSON.stringify(error).includes('PRIVATE'));
    return true;
  });
});

test('NapCat reads structured OneBot auth and timeout while accepting legacy errors', () => {
  const napcat = Object.create(Napcat.prototype);
  assert.equal(napcat.onebotError(onebotRequestError(new Error('上游 HTTP 401'))).errorKind, 'auth');
  assert.equal(napcat.onebotError(onebotRequestError(Object.assign(new Error('secret'), { name: 'TimeoutError' }))).errorKind, 'timeout');
  assert.equal(napcat.onebotError(onebotRequestError(new Error('上游 HTTP 503'))).errorKind, 'connection');
  assert.equal(napcat.onebotError(onebotRequestError({transportUnavailable:true})).errorKind, 'unreachable');
  assert.equal(napcat.onebotError(new Error('上游 HTTP 401')).errorKind, 'auth');
  assert.equal(napcat.onebotError(new Error('上游请求超时')).errorKind, 'timeout');
});

test('QQ 会话鉴权失效标志仅标记 OneBot 响应内的登录失效，不混淆接口 HTTP 401', () => {
  const w21 = onebotResponseError({ status: 'failed', retcode: 200, wording: '身份验证失败，请你重新登录。(w21)' });
  assert.equal(w21.errorKind, 'auth');
  assert.equal(w21.qqAuthInvalid, true);
  assert.equal(w21.qqSessionInvalid, true);
  assert.equal(w21.qqSessionReason, 'auth');
  assert.ok(!JSON.stringify(w21).includes('请你重新登录'));

  const netLost = onebotResponseError({ status: 'failed', retcode: 200, message: 'EventRet: { "result": 1006514, "errMsg": "网络连接异常!" }' });
  assert.equal(netLost.errorKind, 'rejected');
  assert.equal(Boolean(netLost.qqAuthInvalid), false);
  assert.equal(netLost.qqSessionInvalid, true);
  assert.equal(netLost.qqSessionReason, 'network');
  assert.ok(!JSON.stringify(netLost).includes('网络连接异常'));

  const numericNetworkCode = onebotResponseError({ status: 'failed', retcode: 1006514 });
  assert.equal(numericNetworkCode.qqSessionInvalid, true);
  assert.equal(numericNetworkCode.qqSessionReason, 'network');
  assert.equal(numericNetworkCode.qqAuthInvalid, undefined);

  const http401 = onebotRequestError(new Error('上游 HTTP 401'));
  assert.equal(http401.errorKind, 'auth');
  assert.equal(Boolean(http401.qqAuthInvalid), false);
  assert.equal(Boolean(http401.qqSessionInvalid), false);

  const nestedOffline = onebotResponseError({ status: 'failed', retcode: 200, data: { message: 'timeout waiting for EventRet result: 1006514 网络连接异常' } });
  assert.equal(nestedOffline.qqSessionInvalid, true);
  assert.equal(nestedOffline.qqSessionReason, 'network');
  assert.deepEqual(onebotFailureInfo(nestedOffline), { kind: 'timeout', retcode: 200 });

  const kicked = onebotResponseError({ status: 'failed', retcode: 100, wording: '当前账号离线' });
  assert.equal(kicked.qqSessionInvalid, true);
  assert.equal(kicked.qqAuthInvalid, true);
  assert.equal(kicked.qqSessionReason, 'auth');
});

test('所有消息发送动作均校验有效 message_id 回执，空 data 标记为未确认', async () => {
  const bot = Object.create(Bot.prototype);
  bot.store = { config: { onebotUrl: 'http://127.0.0.1:3000', onebotToken: '' } };
  for (const action of ['send_group_msg', 'send_private_msg', 'send_msg', 'send_group_forward_msg', 'send_private_forward_msg']) {
    for (const badData of [{}, null, { message_id: '' }, { message_id: 0 }, { message_id: '0' }]) {
      bot.request = async () => ({ status: 'ok', retcode: 0, data: badData });
      await assert.rejects(
        bot.onebot(action, { group_id: 10003, message: 'hi' }),
        err => {
          assert.deepEqual(onebotFailureInfo(err), { kind: 'unknown_result', retcode: 0, missingReceipt: true });
          return true;
        }
      );
    }
    bot.request = async () => ({ status: 'ok', retcode: 0, data: { message_id: 9527 } });
    const ok = await bot.onebot(action, { group_id: 10003, message: 'hi' });
    assert.equal(ok.message_id, 9527);
  }
  // 非发送类接口不要求 message_id
  bot.request = async () => ({ status: 'ok', retcode: 0, data: {} });
  assert.deepEqual(await bot.onebot('get_status', {}), {});
});
