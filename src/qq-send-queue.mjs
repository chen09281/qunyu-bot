import { onebotFailureInfo } from './onebot-errors.mjs';

const STAGE_BUCKETS = {
  text: { bucket: 'text', limit: 2, isMedia: false },
  card: { bucket: 'card', limit: 2, isMedia: true },
  images: { bucket: 'media_image', limit: 1, isMedia: true },
  album: { bucket: 'media_image', limit: 1, isMedia: true },
  record: { bucket: 'media_image', limit: 1, isMedia: true },
  video: { bucket: 'video', limit: 1, isMedia: true }
};

class DynamicSlots {
  constructor(limitFn) {
    this.limitFn = typeof limitFn === 'function' ? limitFn : () => limitFn;
    this.active = 0;
    this.waiters = [];
  }

  get queued() {
    return this.waiters.length;
  }

  async acquire(allowed) {
    if (allowed && !allowed()) {
      throw Object.assign(new Error('已取消后续发送'), { cancelled: true });
    }
    if (this.active < this.limitFn()) {
      this.active++;
      return;
    }
    await new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject, allowed });
    });
  }

  release() {
    this.active = Math.max(0, this.active - 1);
    this.drain();
  }

  drain() {
    while (this.waiters.length && this.active < this.limitFn()) {
      const waiter = this.waiters.shift();
      if (waiter.allowed && !waiter.allowed()) {
        waiter.reject(Object.assign(new Error('已取消后续发送'), { cancelled: true }));
        continue;
      }
      this.active++;
      waiter.resolve();
    }
  }
}

/**
 * Per-group FIFO + per-stage concurrency + global media upload cap with adaptive throttling.
 * Lock acquisition order is strictly: groupChain -> typeSlot -> globalMediaSlot (acyclic).
 */
export class QqSendQueue {
  constructor(options = {}) {
    this.baseMediaLimit = Math.max(1, Number(options.globalMediaLimit ?? 2));
    this.degradedMediaLimit = 1;
    this.windowSize = Math.max(4, Number(options.windowSize ?? 20));
    this.windowMs = Math.max(10000, Number(options.windowMs ?? 10 * 60 * 1000));
    this.degradeRate = Number(options.degradeRate ?? 0.3);
    this.recoverRate = Number(options.recoverRate ?? 0.2);
    this.degradeConsecutive = Math.max(1, Number(options.degradeConsecutive ?? 2));
    this.recoverConsecutive = Math.max(1, Number(options.recoverConsecutive ?? 3));
    this.degradeMinSamples = Math.max(2, Number(options.degradeMinSamples ?? 4));
    this.cooldownMs = Math.max(1000, Number(options.cooldownMs ?? 2 * 60 * 1000));
    this.now = options.now || (() => Date.now());

    this.degraded = false;
    this.degradedAt = 0;
    this.consecutiveMediaFailures = 0;
    this.consecutiveMediaSuccesses = 0;
    this.mediaHistory = [];

    const typeLimits = {
      text: Math.max(1, Number(options.textLimit ?? STAGE_BUCKETS.text.limit)),
      card: Math.max(1, Number(options.cardLimit ?? STAGE_BUCKETS.card.limit)),
      media_image: Math.max(1, Number(options.imageLimit ?? STAGE_BUCKETS.images.limit)),
      video: Math.max(1, Number(options.videoLimit ?? STAGE_BUCKETS.video.limit))
    };
    this.typeSlots = {
      text: new DynamicSlots(() => typeLimits.text),
      card: new DynamicSlots(() => typeLimits.card),
      media_image: new DynamicSlots(() => typeLimits.media_image),
      video: new DynamicSlots(() => typeLimits.video)
    };
    this.globalMediaSlots = new DynamicSlots(() => (this.degraded ? this.degradedMediaLimit : this.baseMediaLimit));
    this.groupChains = new Map();
    this.totalQueued = 0;
    this.totalActive = 0;
  }

  pruneHistory(now = this.now()) {
    const cutoff = now - this.windowMs;
    while (this.mediaHistory.length && (this.mediaHistory.length > this.windowSize || this.mediaHistory[0].at < cutoff)) {
      this.mediaHistory.shift();
    }
  }

  mediaFailureRate(now = this.now()) {
    this.pruneHistory(now);
    if (!this.mediaHistory.length) return 0;
    const failed = this.mediaHistory.filter(item => !item.ok).length;
    return failed / this.mediaHistory.length;
  }

  recordMediaOutcome(ok, error = null) {
    if (!ok && (error?.cancelled || error?.accountChanged)) return;
    if (!ok) {
      const kind = onebotFailureInfo(error).kind;
      // Only throttle on transport/media/upload failures, not account auth issues.
      if (kind === 'auth') return;
    }
    const now = this.now();
    this.mediaHistory.push({ ok: Boolean(ok), at: now });
    this.pruneHistory(now);
    if (ok) {
      this.consecutiveMediaFailures = 0;
      this.consecutiveMediaSuccesses++;
      if (this.degraded) {
        const rate = this.mediaFailureRate(now);
        const recoveredByStreak = this.consecutiveMediaSuccesses >= this.recoverConsecutive && rate < this.recoverRate;
        const recoveredByCooldown = now - this.degradedAt >= this.cooldownMs && rate < this.degradeRate;
        if (recoveredByStreak || recoveredByCooldown) {
          this.degraded = false;
          this.degradedAt = 0;
          this.globalMediaSlots.drain();
        }
      }
    } else {
      this.consecutiveMediaSuccesses = 0;
      this.consecutiveMediaFailures++;
      const rate = this.mediaFailureRate(now);
      if (!this.degraded && (this.consecutiveMediaFailures >= this.degradeConsecutive
        || (this.mediaHistory.length >= this.degradeMinSamples && rate >= this.degradeRate))) {
        this.degraded = true;
        this.degradedAt = now;
      } else if (this.degraded) {
        this.degradedAt = now;
      }
    }
  }

  async run({ stage = 'text', group = '', allowed }, task) {
    const meta = STAGE_BUCKETS[stage] || STAGE_BUCKETS.text;
    const typeSlot = this.typeSlots[meta.bucket];
    const execute = async () => {
      if (allowed && !allowed()) {
        throw Object.assign(new Error('已取消后续发送'), { cancelled: true });
      }
      this.totalQueued++;
      let typeAcquired = false;
      let mediaAcquired = false;
      try {
        await typeSlot.acquire(allowed);
        typeAcquired = true;
        if (meta.isMedia) {
          await this.globalMediaSlots.acquire(allowed);
          mediaAcquired = true;
        }
        this.totalQueued = Math.max(0, this.totalQueued - 1);
        this.totalActive++;
        try {
          const result = await task();
          if (meta.isMedia) this.recordMediaOutcome(true);
          return result;
        } catch (error) {
          if (meta.isMedia) this.recordMediaOutcome(false, error);
          throw error;
        } finally {
          this.totalActive = Math.max(0, this.totalActive - 1);
        }
      } catch (error) {
        if (!mediaAcquired && (!typeAcquired || meta.isMedia)) {
          this.totalQueued = Math.max(0, this.totalQueued - 1);
        }
        throw error;
      } finally {
        if (mediaAcquired) this.globalMediaSlots.release();
        if (typeAcquired) typeSlot.release();
      }
    };

    if (!group) return execute();
    const key = String(group);
    const prev = this.groupChains.get(key) || Promise.resolve();
    let releaseGroup;
    const next = new Promise(resolve => { releaseGroup = resolve; });
    const tail = prev.then(() => next);
    this.groupChains.set(key, tail);
    try {
      await prev;
      return await execute();
    } finally {
      releaseGroup();
      if (this.groupChains.get(key) === tail) this.groupChains.delete(key);
    }
  }

  status() {
    const now = this.now();
    this.pruneHistory(now);
    const failed = this.mediaHistory.filter(item => !item.ok).length;
    return {
      active: this.totalActive,
      queued: this.totalQueued,
      activeMedia: this.globalMediaSlots.active,
      mediaLimit: this.degraded ? this.degradedMediaLimit : this.baseMediaLimit,
      baseMediaLimit: this.baseMediaLimit,
      degraded: this.degraded,
      consecutiveMediaFailures: this.consecutiveMediaFailures,
      mediaSamples: this.mediaHistory.length,
      mediaFailures: failed,
      mediaFailureRate: this.mediaHistory.length ? Math.round((failed / this.mediaHistory.length) * 1000) / 1000 : 0,
      activeByType: {
        text: this.typeSlots.text.active,
        card: this.typeSlots.card.active,
        media_image: this.typeSlots.media_image.active,
        video: this.typeSlots.video.active
      }
    };
  }
}
