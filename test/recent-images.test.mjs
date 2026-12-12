import test from 'node:test';
import assert from 'node:assert/strict';
import { RecentImages } from '../src/recent-images.mjs';

const image = (size, index = 1, url = '') => ({ index, buffer: Buffer.alloc(size), url });

test('原图按总字节和会话数淘汰，读取更新顺序但不延长有效期', () => {
  const cache = new RecentImages({ maxBytes: 10, maxConversations: 2, ttlMs: 100 });
  cache.remember('a', [image(4)], 0);
  cache.remember('b', [image(4)], 5);
  assert.equal(cache.get('a', 6).length, 1);
  cache.remember('c', [image(4)], 10);
  assert.deepEqual(cache.get('b', 12), []);
  assert.equal(cache.bytes, 8);
  cache.prune(101); assert.equal(cache.bytes, 4);
  cache.remember('d', [image(7)], 102);
  assert.equal(cache.size, 1); assert.equal(cache.bytes, 7);
  cache.remember('d', [image(3)], 103); assert.equal(cache.bytes, 3);
  assert.deepEqual(cache.get('d', 205), []); assert.equal(cache.bytes, 0);
});

test('同一轮超额图片仅保留可用链接和对应序号，不退回之前的原图', () => {
  const cache = new RecentImages({ maxConversationBytes: 32 });
  cache.remember('a', [image(1)]);
  cache.remember('a', [image(45, 1, 'https://example.com/one'), image(5, 2)]);
  const images = cache.get('a');
  assert.deepEqual(images.map(i => i.index), [1, 2]);
  assert.equal(images[0].buffer, null); assert.equal(images[0].url, 'https://example.com/one');
  assert.equal(images[1].buffer.length, 5); assert.ok(cache.bytes <= 32);
  cache.remember('a', [image(45, 1, 'data:image/png;base64,AAAA')]);
  assert.deepEqual(cache.get('a'), []); assert.equal(cache.bytes, 0);
  cache.remember('a', [image(4)]); cache.clear(); assert.equal(cache.bytes, 0);
});

test('小切片不会占住大块底层内存', () => {
  const cache = new RecentImages({ maxBytes: 10 });
  const buffer = Buffer.alloc(4096, 88).subarray(1, 6);
  cache.remember('c', [{ index: 1, buffer }]);
  const [cached] = cache.get('c');
  assert.equal(cached.buffer.buffer.byteLength, 5);
  assert.deepEqual(cached.buffer, buffer);
});
