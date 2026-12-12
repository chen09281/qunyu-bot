import test from 'node:test';
import assert from 'node:assert/strict';
import { LinkResultCache } from '../src/link-result-cache.mjs';

const ref = (key, platform = 'weibo') => ({ key, platform });
function makeResult(type = 'image', bytes = 5) {
  return {
    media: type ? [{ type }] : [], bytes, card: type ? { bytes: 1 } : null,
    available: true, cleaned: 0,
    isAvailable() { return this.available; },
    cleanup() { this.cleaned++; }
  };
}

test('进行中的解析只执行一次，最后一个群释放后才删除被淘汰的文件', async () => {
  const cache = new LinkResultCache();
  const gate = Promise.withResolvers(), media = makeResult();
  const pending = cache.acquire(ref('same'), () => gate.promise);
  const shared = cache.acquire(ref('same'), () => assert.fail('重复调用'));
  cache.clear('weibo');
  const replacement = makeResult();
  const next = await cache.acquire(ref('same'), () => replacement);
  gate.resolve(media);
  const [a, b] = await Promise.all([pending, shared]);
  assert.deepEqual([a.source, b.source, next.source], ['miss', 'shared', 'miss']);
  assert.equal(a.result, b.result);
  a.release(); a.release(); assert.equal(media.cleaned, 0);
  b.release(); assert.equal(media.cleaned, 1);
  assert.equal(cache.bytes, 6);
  cache.close(); assert.equal(replacement.cleaned, 0);
  next.release(); assert.equal(replacement.cleaned, 1);
  assert.equal(cache.bytes, 0);
  await assert.rejects(cache.acquire(ref('other'), () => makeResult()), /关闭/);
});

test('按视频、图文、文字的固定期限清理，命中不延长保留期', async () => {
  let now = 0;
  const cache = new LinkResultCache({ now: () => now });
  const video = makeResult('video'), image = makeResult(), text = makeResult('', 0);
  for (const [key, result] of Object.entries({ video, image, text })) {
    (await cache.acquire(ref(key), () => result)).release();
  }
  now = 4 * 60000;
  const hit = await cache.acquire(ref('video'), () => assert.fail('缓存应仍有效'));
  assert.equal(hit.source, 'hit'); hit.release();
  now = 5 * 60000; cache.prune();
  assert.deepEqual([video.cleaned, image.cleaned, text.cleaned], [1, 0, 0]);
  now = 15 * 60000; cache.prune(); assert.equal(image.cleaned, 1);
  now = 30 * 60000; cache.prune(); assert.equal(text.cleaned, 1);
  cache.close();
});

test('媒体和卡片合计按字节淘汰最久未用结果，超额文件随最后一次发送释放', async () => {
  const cache = new LinkResultCache({ maxBytes: 12 });
  const a = makeResult(), b = makeResult(), c = makeResult(), large = makeResult('video', 12);
  const insert = async (key, value) => (await cache.acquire(ref(key), () => value)).release();
  await insert('a', a); await insert('b', b); await insert('a', a); await insert('c', c);
  assert.deepEqual([a.cleaned, b.cleaned, c.cleaned], [0, 1, 0]); assert.equal(cache.bytes, 12);
  await insert('big', large); assert.equal(large.cleaned, 1); assert.equal(cache.bytes, 12);
  a.available = false;
  const replacement = makeResult();
  await insert('a', replacement);
  assert.equal(a.cleaned, 1); assert.equal(replacement.cleaned, 0);
  cache.close();
});

test('共享失败后立即释放键，清除一个平台不影响其他平台', async () => {
  const cache = new LinkResultCache();
  const gate = Promise.withResolvers();
  const a = cache.acquire(ref('key'), () => gate.promise);
  const b = cache.acquire(ref('key'), () => assert.fail('重复调用'));
  gate.reject(new Error('网络失败'));
  await Promise.all([assert.rejects(a, /网络失败/), assert.rejects(b, /网络失败/)]);
  const retry = await cache.acquire(ref('key'), () => makeResult());
  assert.equal(retry.source, 'miss'); retry.release();
  const other = await cache.acquire(ref('key', 'twitter'), () => makeResult());
  other.release(); cache.clear('weibo');
  assert.equal(other.result.cleaned, 0); assert.equal(retry.result.cleaned, 1);
  cache.close(); assert.equal(other.result.cleaned, 1);
});
