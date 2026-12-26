// Only parsed files are shared. Each group owns a separate receipt and lease.
const MINUTE = 60_000;

export class LinkResultCache {
  constructor({ now = Date.now, maxBytes = 256 * 1024 * 1024, maxEntries = 128 } = {}) {
    this.now = now;
    this.maxBytes = maxBytes;
    this.maxEntries = maxEntries;
    this.entries = new Map();
    this.bytes = 0;
    this.closed = false;
  }

  async acquire({ platform, key, allowed = () => true }, loader) {
    if (this.closed) throw new Error('解析缓存已关闭');
    const id = JSON.stringify([platform, key]);
    let entry = this.entries.get(id);
    if (entry?.result && (this.now() >= entry.expiresAt || !this.available(entry.result))) {
      this.retire(entry);
      entry = null;
    }
    const source = !entry ? 'miss' : entry.result ? 'hit' : 'shared';
    if (!entry) {
      entry = { id, platform, refs: 1, retired: false, consumers: [allowed] };
      this.entries.set(id, entry);
      entry.pending = this.load(entry, loader);
    } else {
      entry.refs++;
      if (!entry.result) entry.consumers.push(allowed);
      this.entries.delete(id);
      this.entries.set(id, entry);
    }
    try {
      const result = await entry.pending;
      let released = false;
      return { result, source, release: () => {
        if (released) return;
        released = true;
        this.release(entry);
      } };
    } catch (error) {
      this.release(entry);
      throw error;
    }
  }

  async load(entry, loader) {
    try {
      // A queued parse belongs to all groups waiting for this key.
      const result = await loader(() => !entry.retired && entry.consumers.some(check => check()));
      entry.result = result;
      if (entry.retired) return result;
      const media = result.media || [];
      const hasFiles = !!result.card || media.length > 0;
      const bytes = (result.bytes || 0) + (result.card?.bytes || 0);
      // Active transfers can exceed the retention budget. They are never evicted mid-read.
      if (!this.maxEntries || bytes > this.maxBytes || (hasFiles && typeof result.isAvailable !== 'function')) {
        this.retire(entry);
        return result;
      }
      const ttl = (media.some(item => item.type === 'video' || item.type === 'record') ? 5 : hasFiles ? 15 : 30) * MINUTE;
      entry.expiresAt = this.now() + ttl;
      entry.timer = setTimeout(() => this.retire(entry), ttl);
      entry.timer.unref();
      entry.bytes = bytes;
      this.bytes += bytes;
      for (const candidate of this.entries.values()) {
        if (this.entries.size <= this.maxEntries && this.bytes <= this.maxBytes) break;
        if (candidate.result) this.retire(candidate);
      }
      return result;
    } catch (error) {
      this.retire(entry);
      throw error;
    } finally {
      // Do not keep per-message closures alive for the cache TTL.
      entry.consumers = null;
    }
  }

  available(result) {
    try { return !result.isAvailable || result.isAvailable(); } catch { return false; }
  }

  release(entry) {
    entry.refs--;
    if (!entry.refs && entry.retired) entry.result?.cleanup?.();
  }

  retire(entry) {
    if (entry.retired) return;
    entry.retired = true;
    clearTimeout(entry.timer);
    this.entries.delete(entry.id);
    this.bytes -= entry.bytes || 0;
    if (!entry.refs) entry.result?.cleanup?.();
  }

  prune() {
    for (const entry of this.entries.values()) {
      if (entry.result && this.now() >= entry.expiresAt) this.retire(entry);
    }
  }

  clear(platform) {
    for (const entry of this.entries.values()) {
      if (!platform || entry.platform === platform) this.retire(entry);
    }
  }

  stats() {
    this.prune();
    return {
      entries: this.entries.size,
      maxEntries: this.maxEntries,
      bytes: Math.max(0, this.bytes),
      maxBytes: this.maxBytes
    };
  }

  close() {
    this.closed = true;
    this.clear();
  }
}
