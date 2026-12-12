import { addAbortListener } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { DouyinBrowser, chromiumPath, douyinProfileTimeoutMs } from '../douyin-browser.mjs';
import { publicImageUrl } from '../images.mjs';
import { normalizeSource, plainText } from './feeds.mjs';
import { douyinPostId, douyinReadChannel } from './douyin-source.mjs';

const failure = (code, message, statusCode) => Object.assign(new Error(message), { code, statusCode });
const images = values => [...new Set(values.map(value => publicImageUrl(value)).filter(Boolean))].slice(0, 9);
export function parseDouyinPosts(data, source) {
  source = normalizeSource('douyin', source);
  if (data?.status_code !== 0 || !Array.isArray(data.aweme_list)) {
    const statusMessage = data?.status_msg || data?.message;
    const reason = typeof statusMessage === 'string' ? statusMessage.trim() : '';
    if (/^(?:请(?:先|重新)?登录|(?:用户)?未登录|登录(?:已)?(?:失效|过期)|login required\b)/iu.test(reason)) {
      throw failure('DOUYIN_AUTH', '抖音主页要求登录', 200);
    }
    if (/^(?:请|需要)?(?:完成安全验证|进行身份验证|安全验证|身份验证|验证码验证)|^verification required\b/iu.test(reason)) {
      throw failure('DOUYIN_VERIFY', '抖音主页要求安全验证', 200);
    }
    if (/^(?:请求过于频繁|操作过于频繁|too many requests\b)/iu.test(reason)) {
      throw failure('DOUYIN_RATE_LIMIT', '抖音主页请求受限', 200);
    }
    throw failure('DOUYIN_FORMAT', '抖音作品响应格式无效', 200);
  }
  const items = [], names = [];
  for (const row of data.aweme_list.slice(0, 100)) {
    // Never identify the creator from recommendations, reposts or an unrelated response.
    if (row?.author?.sec_uid !== source || !/^\d{10,30}$/.test(String(row.aweme_id || ''))) continue;
    const link = `https://www.douyin.com/${row.images?.length ? 'note' : 'video'}/${row.aweme_id}`;
    const summary = plainText(row.desc);
    const imageGroups = (row.images?.length
      ? row.images.map(image => [...(image?.url_list || []), ...(image?.display_image?.url_list || [])])
      : [[...(row.video?.cover?.url_list || []), ...(row.video?.dynamic_cover?.url_list || []), ...(row.video?.origin_cover?.url_list || [])]])
      .map(group => images([...group].reverse())).filter(group => group.length);
    const covers = imageGroups.map(group => group[0]);
    const time = Number(row.create_time) * 1000;
    names.push(plainText(row.author.nickname, 120));
    items.push({ id: douyinPostId(row.aweme_id),
      channel: 'douyin', contentKind: row.images?.length ? 'photo' : 'video', author: plainText(row.author.nickname, 100),
      avatar: images(row.author.avatar_thumb?.url_list || row.author.avatar_larger?.url_list || []).at(-1) || '',
      title: summary.slice(0, 300) || '新作品', summary, link,
      images: images(covers), imageGroups, publishedAt: Number.isFinite(time) && time > 0 && time < 8.64e15 ? new Date(time).toISOString() : '' });
  }
  if (data.aweme_list.length && !items.length) throw failure('DOUYIN_FORMAT', '抖音未返回该博主的有效作品', 200);
  // An empty response must not establish a false baseline or cross-platform priority.
  if (!items.length) throw failure('DOUYIN_EMPTY', '抖音主页暂未返回作品，可能受访问限制', 200);
  return { title: names.find(Boolean) || '', items: [...new Map(items.map(item => [item.id, item])).values()]
    .sort((a, b) => b.publishedAt.localeCompare(a.publishedAt)) };
}

export async function readDouyinFeed(source, { signal, cookies, proxyUrl = '', browserFactory = () => new DouyinBrowser({ proxyUrl }), available = () => Boolean(chromiumPath()), timeoutMs = douyinProfileTimeoutMs } = {}) {
  source = normalizeSource('douyin', source);
  signal?.throwIfAborted();
  if (!available()) throw failure('DOUYIN_BROWSER_MISSING', '抖音订阅需要 Chromium');
  const browser = browserFactory(), timeout = AbortSignal.timeout(timeoutMs);
  const active = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let abortListener;
  try {
    const aborted = new Promise((_, reject) => {
      abortListener = addAbortListener(active, () => reject(active.reason));
    });
    await Promise.race([browser.start(cookies?.read('douyin') || '', { profile: source }), aborted]);
    active.throwIfAborted();
    while (!active.aborted) {
      if (browser.profileData !== undefined) {
        try { return parseDouyinPosts(browser.profileData, source); }
        catch (error) {
          if (error.code?.startsWith('DOUYIN_')) throw error;
          throw failure('DOUYIN_FORMAT', '抖音作品响应格式无效', 200);
        }
      }
      if (browser.profileFailure) {
        const { code, error, statusCode } = douyinReadChannel('official', browser.profileFailure);
        throw failure(code, error, statusCode);
      }
      if (browser.closed) throw failure('DOUYIN_NETWORK', '抖音主页浏览器已停止');
      await delay(250, undefined, { signal: active });
    }
    active.throwIfAborted();
  } catch (error) {
    signal?.throwIfAborted();
    if (timeout.aborted) throw failure('DOUYIN_TIMEOUT', '抖音主页读取超时');
    if (error.code?.startsWith('DOUYIN_')) throw error;
    throw failure('DOUYIN_NETWORK', '抖音主页读取失败');
  } finally { abortListener?.[Symbol.dispose](); browser.close(); }
}
