import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as next } from 'node:timers/promises';
import { QqSendQueue } from '../src/qq-send-queue.mjs';
import { onebotResponseError } from '../src/onebot-errors.mjs';

test('按消息类型分级并发并遵守全局媒体上限，大视频不阻塞文字与卡片', async () => {
  const queue = new QqSendQueue();
  const gates = { video1: Promise.withResolvers(), card1: Promise.withResolvers(), card2: Promise.withResolvers(), text1: Promise.withResolvers() };
  const started = [];

  const pVideo1 = queue.run({ stage: 'video', group: '10001:1' }, async () => { started.push('video1'); await gates.video1.promise; });
  const pCard1 = queue.run({ stage: 'card', group: '10001:2' }, async () => { started.push('card1'); await gates.card1.promise; });
  const pText1 = queue.run({ stage: 'text', group: '10001:3' }, async () => { started.push('text1'); await gates.text1.promise; });
  const pText2 = queue.run({ stage: 'text', group: '10001:4' }, async () => { started.push('text2'); });
  // 全局媒体槽已被 video1 + card1 占满（上限 2），第二个 card 和 images 应排队
  const pCard2 = queue.run({ stage: 'card', group: '10001:5' }, async () => { started.push('card2'); await gates.card2.promise; });
  const pImg1 = queue.run({ stage: 'images', group: '10001:6' }, async () => { started.push('img1'); });
  await next();

  assert.deepEqual([...started].sort(), ['card1', 'text1', 'text2', 'video1']);
  assert.equal(queue.status().activeMedia, 2);
  assert.equal(queue.status().mediaLimit, 2);

  gates.card1.resolve();
  await next();
  assert.ok(started.includes('card2'));
  assert.ok(!started.includes('img1'));

  gates.card2.resolve();
  gates.video1.resolve();
  gates.text1.resolve();
  await Promise.all([pVideo1, pCard1, pText1, pText2, pCard2, pImg1]);
  assert.ok(started.includes('img1'));
  assert.equal(queue.status().active, 0);
  assert.equal(queue.status().queued, 0);
});

test('同一群内的消息严格按 FIFO 顺序发送', async () => {
  const queue = new QqSendQueue();
  const gate = Promise.withResolvers();
  const order = [];
  const p1 = queue.run({ stage: 'card', group: '10001:100' }, async () => { order.push('card:start'); await gate.promise; order.push('card:end'); });
  const p2 = queue.run({ stage: 'text', group: '10001:100' }, async () => { order.push('text'); });
  await next();
  assert.deepEqual(order, ['card:start']);
  gate.resolve();
  await Promise.all([p1, p2]);
  assert.deepEqual(order, ['card:start', 'card:end', 'text']);
});

test('QQ 媒体上传连续失败时动态降级并发为 1，连续成功后自动恢复为 2', async () => {
  let now = 1_000_000;
  const queue = new QqSendQueue({ now: () => now, degradeConsecutive: 2, recoverConsecutive: 3, degradeRate: 0.3, recoverRate: 0.25 });
  const mediaErr = () => onebotResponseError({ status: 'failed', retcode: 1200, message: 'rich media transfer failed' });

  for (let i = 0; i < 2; i++) {
    await assert.rejects(queue.run({ stage: 'video', group: `10001:${i}` }, async () => { throw mediaErr(); }));
  }
  assert.equal(queue.status().degraded, true);
  assert.equal(queue.status().mediaLimit, 1);

  // 降级期间，即使两张不同群的 card 也只能串行发 1 个
  const cardGate = Promise.withResolvers();
  const activeCards = [];
  const c1 = queue.run({ stage: 'card', group: '10001:10' }, async () => { activeCards.push('c1'); await cardGate.promise; });
  const c2 = queue.run({ stage: 'card', group: '10001:11' }, async () => { activeCards.push('c2'); });
  await next();
  assert.deepEqual(activeCards, ['c1']);
  cardGate.resolve();
  await Promise.all([c1, c2]);

  // 再连续成功几次把失败率降到 25% 以下后恢复并发 2
  for (let i = 0; i < 7; i++) {
    await queue.run({ stage: 'card', group: `10001:2${i}` }, async () => {});
  }
  assert.equal(queue.status().degraded, false);
  assert.equal(queue.status().mediaLimit, 2);
});
