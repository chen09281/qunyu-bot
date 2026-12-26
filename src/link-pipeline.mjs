import { createHash } from 'node:crypto';
import { LinkResultCache } from './link-result-cache.mjs';
import { deliverLink, deliveryOutcome } from './link-delivery.mjs';
import { QqSendQueue } from './qq-send-queue.mjs';
import { redactSecrets } from './security.mjs';

// Hand each released slot directly to the next waiter, even when a task throws.
class Slots {
  constructor(count) {
    this.free = count;
    this.waiters = [];
  }
  async run(task) {
    if (this.free) this.free--;
    else await new Promise(resolve => this.waiters.push(resolve));
    try { return await task(); }
    finally {
      if (this.waiters.length) this.waiters.shift()();
      else this.free++;
    }
  }
}

function cacheKey(parser, link, config, selfId, videoAllowed) {
  const cookies = parser.cookies?.info?.(link.platform);
  return createHash('sha256').update(JSON.stringify([
    String(selfId), link.url, videoAllowed, cookies?.updatedAt, config.linkMaxVideoMB, config.linkMaxDuration,
    config.linkTimeoutSeconds, link.platform === 'twitter' ? config.linkTwitterProxyUrl : '',
    link.platform === 'netease' ? config.linkNeteaseAudioEnabled !== false : ''
  ])).digest('hex');
}

export class LinkPipeline {
  constructor(options = {}) {
    this.cache = new LinkResultCache();
    this.parseSlots = new Slots(2);
    this.sendQueue = options.sendQueue || new QqSendQueue(options.sendQueueOptions);
    this.groups = new Set();
  }

  // Bound prepared media waiting on QQ as well as the number of Python workers.
  accepts(group) {
    if (this.groups.has(group) || this.groups.size >= 4) return false;
    // Under memory pressure finish one group before starting another Python process.
    return !this.groups.size || process.availableMemory() >= 128 * 1024 * 1024;
  }

  async process({ event, link, config, parser, stats, allowed, onebot, entry, details, queuedAt }) {
    let lease, parseStarted = Date.now(), sendStarted;
    details.deliveryParts = [];
    details.sendQueueDuration = 0;
    const ensure = () => {
      if (!allowed()) throw Object.assign(new Error('链接任务已取消'), { cancelled: true });
    };
    try {
      const key = cacheKey(parser, link, config, event.self_id, details.videoAllowed);
      lease = await this.cache.acquire({ platform: link.platform, key, allowed }, hasConsumer => this.parseSlots.run(() => {
        parseStarted = Date.now();
        if (!hasConsumer()) throw Object.assign(new Error('链接任务已取消'), { cancelled: true });
        details.queueDuration = parseStarted - queuedAt;
        return parser.parse(link, config, { allowVideo: details.videoAllowed });
      }));
      details.parseDuration = Date.now() - parseStarted;
      details.queueDuration = parseStarted - queuedAt;
      details.cacheSource = lease.source;
      if (lease.source === 'hit') stats.linkCacheHits++;
      if (lease.source === 'shared') stats.linkShared++;
      const { result } = lease;
      if (result.timings && lease.source === 'miss') details.parseTimings = result.timings;
      ensure();
      const text = [link.name + ' · ' + (result.title || '分享内容'), result.author ? '作者：' + result.author : '', result.description].filter(Boolean).join('\n').slice(0, 1500);
      details.replyMessage = text;
      details.mediaCount = result.media.length;
      details.imageCount = result.media.filter(media => media.type === 'image').length;
      if (result.imageSizes?.length) details.imageSizes = result.imageSizes.map(size => size.join('×')).join('、');
      entry.mediaBytes = result.bytes;
      details.linkStage = 'waiting_send';
      sendStarted = Date.now();
      ensure();
      details.replyStatus = 'sending';
      await deliverLink({
        event,
        result,
        text,
        details,
        allowed,
        onebot,
        onVideo: () => stats.videosSent++,
        scheduleSend: (meta, fn) => this.sendQueue.run(meta, fn)
      });
      details.linkStage = 'completed';
    } catch (error) {
      if (error?.cancelled || error?.accountChanged || !allowed()) {
        details.replyStatus = 'cancelled';
        const hasSent = details.deliveryParts.some(part => part.status === 'sent' || part.status === 'uncertain');
        const reasonPrefix = error?.accountChanged ? 'QQ 登录账号已切换，' : '';
        Object.assign(entry, { level: 'warn', message: hasSent ? `${reasonPrefix}已取消后续发送，部分内容可能已发送` : `${reasonPrefix}链接任务已取消，未发送` });
        return;
      }
      if (!details.deliveryParts.some(part => part.status === 'failed' || part.status === 'uncertain')) {
        stats.linksFailed++;
        details.replyStatus = 'failed';
        const proxyHint = link.platform === 'twitter' && !config.linkTwitterProxyUrl && /无法连接|超时/.test(error?.message)
          ? '（未配置 X / Twitter SOCKS5 代理，如服务器无法直连 X 请在「链接解析」填写代理）' : '';
        Object.assign(entry, { level: 'error', message: redactSecrets(String(error?.message || '解析失败')) + proxyHint });
        return;
      }
    } finally {
      const now = Date.now();
      details.queueDuration = parseStarted - queuedAt;
      details.parseDuration ??= now - parseStarted;
      if (sendStarted != null) details.sendDuration = now - sendStarted;
      const qStatus = this.sendQueue.status();
      if (qStatus.degraded) details.sendQueueDegraded = true;
      entry.duration = now - queuedAt;
      // The transport may still be reading media after a missing receipt.
      if (lease && details.deliveryParts.some(part => part.status === 'uncertain')) setTimeout(lease.release, 300000).unref();
      else lease?.release();
    }
    const { replyStatus, level, message } = deliveryOutcome(details);
    details.replyStatus = replyStatus;
    if (replyStatus === 'sent') stats.linksParsed++;
    else if (replyStatus === 'partial_sent') stats.linksPartial++;
    else stats.linksFailed++;
    Object.assign(entry, { level, message });
  }
}
