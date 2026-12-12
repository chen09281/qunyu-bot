const DEFAULTS = {
  maxBytes: 96 * 1024 * 1024,
  maxConversationBytes: 20 * 1024 * 1024,
  maxConversations: 30,
  ttlMs: 15 * 60 * 1000
};

function nonNegative(value, fallback) {
  return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : fallback;
}

function imageBytes(image) {
  return (image.buffer?.length || 0) + Buffer.byteLength(image.url) + Buffer.byteLength(image.mime);
}

export class RecentImages {
  constructor(options = {}) {
    for (const [key, fallback] of Object.entries(DEFAULTS)) {
      this[key] = nonNegative(options[key], fallback);
    }
    this.entries = new Map();
    this.totalBytes = 0;
  }

  get size() { return this.entries.size; }
  get bytes() { return this.totalBytes; }

  delete(conversationId) {
    const entry = this.entries.get(conversationId);
    if (!entry) return;
    this.totalBytes -= entry.bytes;
    this.entries.delete(conversationId);
  }

  remember(conversationId, originals, now = Date.now()) {
    if (!conversationId || !Array.isArray(originals) || !originals.length) return;
    this.prune(now);
    this.delete(conversationId);

    const limit = Math.min(this.maxBytes, this.maxConversationBytes);
    const images = [];
    let bytes = 0;
    for (const original of originals) {
      if (!original) return;
      const url = typeof original.url === 'string' && !/^data:/i.test(original.url.trim()) ? original.url : '';
      const buffer = Buffer.isBuffer(original.buffer) ? original.buffer : null;
      if (!url && !buffer) return;
      const image = { index: original.index, url, buffer: null, mime: typeof original.mime === 'string' ? original.mime : '' };
      // An image without a retrievable URL must keep its Buffer to remain usable.
      if (!url) image.buffer = buffer;
      bytes += imageBytes(image);
      if (bytes > limit) return;
      images.push(image);
    }

    for (let i = 0; i < images.length; i++) {
      const buffer = originals[i].buffer;
      if (!images[i].url || !Buffer.isBuffer(buffer) || bytes + buffer.length > limit) continue;
      images[i].buffer = buffer;
      bytes += buffer.length;
    }

    // A Buffer view may pin a much larger backing store than the bytes we budgeted.
    for (const image of images) {
      if (image.buffer && image.buffer.buffer.byteLength > image.buffer.length) {
        const copy = Buffer.allocUnsafeSlow(image.buffer.length);
        image.buffer.copy(copy);
        image.buffer = copy;
      }
    }
    this.entries.set(conversationId, { at: now, images, bytes });
    this.totalBytes += bytes;
    this.trim();
  }

  get(conversationId, now = Date.now()) {
    if (!conversationId) return [];
    const entry = this.entries.get(conversationId);
    if (!entry) return [];
    if (now - entry.at > this.ttlMs) {
      this.delete(conversationId);
      return [];
    }
    this.entries.delete(conversationId);
    this.entries.set(conversationId, entry);
    return entry.images.map(image => ({ ...image }));
  }

  prune(now = Date.now()) {
    for (const [id, entry] of this.entries) {
      if (now - entry.at > this.ttlMs) this.delete(id);
    }
    this.trim();
  }

  trim() {
    while (this.entries.size > this.maxConversations || this.totalBytes > this.maxBytes) {
      this.delete(this.entries.keys().next().value);
    }
  }

  clear() {
    this.entries.clear();
    this.totalBytes = 0;
  }
}
