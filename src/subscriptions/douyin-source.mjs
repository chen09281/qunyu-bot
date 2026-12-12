import { createHash } from 'node:crypto';

const failureLabels = {
  DOUYIN_AUTH: '需要登录',
  DOUYIN_BROWSER_MISSING: '浏览器不可用',
  DOUYIN_EMPTY: '未返回作品',
  DOUYIN_FORMAT: '作品响应格式无效',
  DOUYIN_HTTP: '上游请求失败',
  DOUYIN_NETWORK: '连接失败',
  DOUYIN_RATE_LIMIT: '请求受限',
  DOUYIN_STALE: '返回过期缓存',
  DOUYIN_TIMEOUT: '读取超时',
  DOUYIN_VERIFY: '需要安全验证',
  ETIMEDOUT: '读取超时',
  FEED_FORMAT: '订阅格式无效',
  FEED_HTML: '返回网页，未返回订阅内容',
  RSS_PARSER_MISSING: '解析器不可用',
  UPSTREAM_HTTP: '上游请求失败'
};

export const douyinPostId = awemeId => createHash('sha256').update(`https://www.douyin.com/video/${awemeId}`).digest('hex');

export function douyinReadChannel(transport, failure) {
  const channel = { channel: 'douyin', transport, ok: !failure };
  if (failure?.route === 'direct') channel.route = 'direct';
  if (!failure) return channel;
  const { code, statusCode } = failure;
  channel.code = typeof code === 'string' && Object.hasOwn(failureLabels, code) ? code : 'DOUYIN_NETWORK';
  channel.error = failureLabels[channel.code];
  if (Number.isInteger(statusCode) && statusCode >= 100 && statusCode <= 599) channel.statusCode = statusCode;
  return channel;
}

export function douyinChannelResult(channel) {
  const route = channel.route === 'direct' ? '抖音官方直连' : channel.transport === 'official' ? '抖音官方' : 'RSSHub 备用';
  if (channel.ok) return `${route}：成功`;
  const { error, statusCode } = douyinReadChannel(channel.transport, channel);
  return `${route}：${error}${statusCode ? `，HTTP ${statusCode}` : ''}`;
}

export const douyinNeedsAuth = channel => channel.transport === 'official' && !channel.ok
  && ['DOUYIN_AUTH', 'DOUYIN_VERIFY'].includes(channel.code);

export const douyinLoginHint = '请在「链接解析 → 抖音登录」检查登录状态，如有验证提示，请在官方页面完成验证';
