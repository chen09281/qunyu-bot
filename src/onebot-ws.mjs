import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { safeEqual } from './config.mjs';
import { sanitizeJsonValue } from './security.mjs';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const DEFAULT_MAX_PAYLOAD = 16 * 1024 * 1024;
const DEFAULT_INLINE_MAX_BYTES = 8 * 1024 * 1024;
const DEFAULT_MEDIA_TTL_MS = 120_000;
const MEDIA_MIME_TYPES = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.amr': 'audio/amr',
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.csv': 'text/csv; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8'
});

export function encodeWsFrame(opcode, payload = Buffer.alloc(0), { mask = false, fin = true } = {}) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload ?? ''), 'utf8');
  const len = data.length;
  let headerLen = 2;
  if (len >= 126 && len <= 0xffff) headerLen += 2;
  else if (len > 0xffff) headerLen += 8;
  const maskLen = mask ? 4 : 0;
  const frame = Buffer.allocUnsafe(headerLen + maskLen + len);
  frame[0] = (fin ? 0x80 : 0) | (opcode & 0x0f);
  const maskBit = mask ? 0x80 : 0;
  let offset = 2;
  if (len < 126) {
    frame[1] = maskBit | len;
  } else if (len <= 0xffff) {
    frame[1] = maskBit | 126;
    frame.writeUInt16BE(len, 2);
    offset = 4;
  } else {
    frame[1] = maskBit | 127;
    frame.writeBigUInt64BE(BigInt(len), 2);
    offset = 10;
  }
  if (mask) {
    const key = randomBytes(4);
    key.copy(frame, offset);
    offset += 4;
    for (let i = 0; i < len; i++) frame[offset + i] = data[i] ^ key[i & 3];
  } else {
    data.copy(frame, offset);
  }
  return frame;
}

function encodeCloseFrame(code = 1000, reason = '') {
  const reasonBuf = Buffer.from(String(reason || ''), 'utf8').subarray(0, 123);
  const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
  payload.writeUInt16BE(code, 0);
  reasonBuf.copy(payload, 2);
  return encodeWsFrame(0x8, payload);
}

function safeOrigin(value) {
  const raw = String(value || '').trim().replace(/\/+$/, '');
  if (!raw) return '';
  try {
    const url = new URL(raw);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return '';
    return url.origin;
  } catch {
    return '';
  }
}

function rejectUpgrade(socket, statusLine) {
  try {
    socket.write(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  } catch {}
  socket.destroy();
}

function verifyFileInsideMediaDir(mediaDir, candidatePath) {
  if (!mediaDir || !candidatePath || candidatePath.includes('\0')) return null;
  if (!existsSync(mediaDir)) return null;
  const logicalRoot = resolve(mediaDir);
  let realRoot;
  try {
    const rootStat = lstatSync(logicalRoot);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return null;
    realRoot = realpathSync(logicalRoot);
  } catch {
    return null;
  }
  const normalized = resolve(candidatePath);
  let rel = relative(realRoot, normalized);
  if (!rel || rel.startsWith('..') || rel.includes(`..${sep}`)) {
    rel = relative(logicalRoot, normalized);
  }
  if (!rel || rel.startsWith('..') || rel.includes(`..${sep}`)) return null;
  const parts = rel.split(sep).filter(Boolean);
  let cursor = realRoot;
  for (let i = 0; i < parts.length; i++) {
    cursor = join(cursor, parts[i]);
    let stat;
    try { stat = lstatSync(cursor); } catch { return null; }
    if (stat.isSymbolicLink()) return null;
    if (i < parts.length - 1 && !stat.isDirectory()) return null;
    if (i === parts.length - 1) {
      if (!stat.isFile()) return null;
      try {
        const realFile = realpathSync(cursor);
        if (realFile !== cursor || !realFile.startsWith(realRoot + sep)) return null;
      } catch {
        return null;
      }
      return { filePath: cursor, size: stat.size, filename: basename(cursor) };
    }
  }
  return null;
}

export class OnebotWsServer {
  constructor(store, {
    dataDir = '',
    napcatMediaDir = process.env.NAPCAT_MEDIA_DIR ?? '',
    publicOrigin = process.env.PUBLIC_ORIGIN ?? '',
    onEvent = null,
    onConnect = null,
    onDisconnect = null,
    onAuthFailure = null,
    log = null,
    now = Date.now,
    pingIntervalMs = 30_000,
    staleTimeoutMs = 90_000,
    maxPayloadBytes = DEFAULT_MAX_PAYLOAD,
    inlineMaxBytes = DEFAULT_INLINE_MAX_BYTES,
    mediaTtlMs = DEFAULT_MEDIA_TTL_MS
  } = {}) {
    this.store = store;
    this.mediaDir = dataDir ? resolve(dataDir, 'media') : '';
    this.napcatMediaDir = napcatMediaDir;
    this.publicOrigin = publicOrigin;
    this.onEvent = onEvent;
    this.onConnect = onConnect;
    this.onDisconnect = onDisconnect;
    this.onAuthFailure = onAuthFailure;
    this.log = log;
    this.now = now;
    this.pingIntervalMs = pingIntervalMs;
    this.staleTimeoutMs = staleTimeoutMs;
    this.maxPayloadBytes = maxPayloadBytes;
    this.inlineMaxBytes = inlineMaxBytes;
    this.mediaTtlMs = mediaTtlMs;
    this.mediaSecret = randomBytes(32);
    this.mediaTokens = new Map();
    this.active = null;
    this.pending = new Map();
    this.closed = false;
    this.everConnected = false;
    this.lastDisconnectedAt = null;
    this.lastDisconnectReason = '';
    this.heartbeatTimer = setInterval(() => this.checkHeartbeat(), this.pingIntervalMs);
    this.heartbeatTimer.unref?.();
  }

  isConnected() {
    return Boolean(!this.closed && this.active && !this.active.socket.destroyed && this.active.socket.writable);
  }

  status() {
    return {
      connected: this.isConnected(),
      everConnected: this.everConnected,
      connectedAt: this.active?.connectedAt || null,
      lastMessageAt: this.active?.lastMessageAt || null,
      lastDisconnectedAt: this.lastDisconnectedAt,
      lastDisconnectReason: this.lastDisconnectReason,
      selfId: this.active?.selfId || '',
      remoteAddress: this.active?.remoteAddress || ''
    };
  }

  authenticateRequest(req, requestUrl) {
    const config = this.store?.config || {};
    const candidates = [config.webhookToken, config.onebotToken].filter(v => typeof v === 'string' && v.trim());
    if (!candidates.length) return false;
    const authHeader = String(req.headers.authorization || '').trim();
    const bearer = /^Bearer\s+(\S+)$/i.exec(authHeader)?.[1] || '';
    const queryToken = requestUrl.searchParams.get('access_token') || '';
    const provided = bearer || queryToken;
    if (!provided) return false;
    return candidates.some(expected => safeEqual(provided, expected));
  }

  handleUpgrade(req, socket, head = Buffer.alloc(0)) {
    let requestUrl;
    try {
      const normalizedUrl = String(req.url || '/').replace(/^\/+/, '/');
      requestUrl = new URL(normalizedUrl, 'http://localhost');
    } catch {
      rejectUpgrade(socket, '400 Bad Request');
      return true;
    }
    if (requestUrl.pathname !== '/onebot/ws') return false;
    if (this.closed) {
      rejectUpgrade(socket, '503 Service Unavailable');
      return true;
    }
    const upgrade = String(req.headers.upgrade || '').toLowerCase();
    const connection = String(req.headers.connection || '').toLowerCase();
    const wsKey = String(req.headers['sec-websocket-key'] || '').trim();
    const wsVersion = String(req.headers['sec-websocket-version'] || '').trim();
    if (upgrade !== 'websocket' || !connection.split(',').some(p => p.trim() === 'upgrade') || !wsKey || wsKey.length > 128 || wsVersion !== '13') {
      rejectUpgrade(socket, '400 Bad Request');
      return true;
    }
    if (!this.authenticateRequest(req, requestUrl)) {
      this.onAuthFailure?.();
      rejectUpgrade(socket, '401 Unauthorized');
      return true;
    }
    const accept = createHash('sha1').update(wsKey + WS_GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 30_000);

    const prev = this.active;
    const conn = {
      id: randomUUID(),
      socket,
      connectedAt: this.now(),
      lastActivityAt: this.now(),
      lastMessageAt: null,
      selfId: /^\d{5,20}$/.test(String(req.headers['x-self-id'] || '')) ? String(req.headers['x-self-id']) : '',
      remoteAddress: socket.remoteAddress || '',
      buffer: Buffer.alloc(0),
      fragOpcode: 0,
      fragChunks: [],
      fragBytes: 0,
      closing: false
    };
    this.active = conn;
    this.everConnected = true;

    if (prev && prev !== conn) {
      prev.replaced = true;
      this.rejectPendingForConn(prev.id, new Error('无法连接上游服务，OneBot 反向 WebSocket 连接已切换'));
      try { prev.socket.write(encodeCloseFrame(1001, 'Replaced by newer connection')); } catch {}
      prev.socket.destroy();
    }

    const onSocketData = chunk => this.handleData(conn, chunk);
    const onSocketClose = reason => this.handleClose(conn, reason);
    socket.on('data', onSocketData);
    socket.once('close', () => onSocketClose('closed'));
    socket.once('end', () => onSocketClose('ended'));
    socket.once('error', error => onSocketClose(error?.code || 'socket_error'));

    this.log?.('info', `OneBot 反向 WebSocket 已建立连接${conn.selfId ? `（QQ：${conn.selfId}）` : ''}`);
    this.onConnect?.({ selfId: conn.selfId, remoteAddress: conn.remoteAddress });

    if (head && head.length) this.handleData(conn, head);
    return true;
  }

  handleData(conn, chunk) {
    if (conn.closing || !chunk?.length) return;
    conn.lastActivityAt = this.now();
    conn.buffer = conn.buffer.length ? Buffer.concat([conn.buffer, chunk]) : Buffer.from(chunk);
    while (conn.buffer.length >= 2) {
      const b0 = conn.buffer[0];
      const b1 = conn.buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;
      if (rsv !== 0 || !masked) {
        this.protocolFail(conn, 1002, 'Protocol error');
        return;
      }
      if (opcode >= 0x8 && (!fin || payloadLen > 125)) {
        this.protocolFail(conn, 1002, 'Invalid control frame');
        return;
      }
      if (payloadLen === 126) {
        if (conn.buffer.length < 4) return;
        payloadLen = conn.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (conn.buffer.length < 10) return;
        const bigLen = conn.buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(this.maxPayloadBytes)) {
          this.protocolFail(conn, 1009, 'Message too big');
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }
      if (payloadLen > this.maxPayloadBytes) {
        this.protocolFail(conn, 1009, 'Message too big');
        return;
      }
      const frameEnd = offset + 4 + payloadLen;
      if (conn.buffer.length < frameEnd) return;
      const maskKey = conn.buffer.subarray(offset, offset + 4);
      const payload = Buffer.allocUnsafe(payloadLen);
      for (let i = 0; i < payloadLen; i++) {
        payload[i] = conn.buffer[offset + 4 + i] ^ maskKey[i & 3];
      }
      conn.buffer = conn.buffer.subarray(frameEnd);
      this.handleFrame(conn, fin, opcode, payload);
      if (conn.closing) return;
    }
  }

  handleFrame(conn, fin, opcode, payload) {
    if (opcode === 0x8) {
      conn.closing = true;
      try { conn.socket.write(encodeCloseFrame(1000, 'Normal closure')); } catch {}
      conn.socket.end();
      return;
    }
    if (opcode === 0x9) {
      try { conn.socket.write(encodeWsFrame(0xA, payload.subarray(0, 125))); } catch {}
      return;
    }
    if (opcode === 0xA) {
      conn.lastActivityAt = this.now();
      return;
    }
    if (opcode === 0x0) {
      if (!conn.fragOpcode) {
        this.protocolFail(conn, 1002, 'Unexpected continuation frame');
        return;
      }
      conn.fragBytes += payload.length;
      if (conn.fragBytes > this.maxPayloadBytes) {
        this.protocolFail(conn, 1009, 'Message too big');
        return;
      }
      conn.fragChunks.push(payload);
      if (!fin) return;
      const complete = Buffer.concat(conn.fragChunks);
      const messageOpcode = conn.fragOpcode;
      conn.fragOpcode = 0;
      conn.fragChunks = [];
      conn.fragBytes = 0;
      this.handleMessage(conn, messageOpcode, complete);
      return;
    }
    if (opcode === 0x1 || opcode === 0x2) {
      if (conn.fragOpcode) {
        this.protocolFail(conn, 1002, 'Unfinished fragmented frame');
        return;
      }
      if (!fin) {
        conn.fragOpcode = opcode;
        conn.fragChunks = [payload];
        conn.fragBytes = payload.length;
        return;
      }
      this.handleMessage(conn, opcode, payload);
      return;
    }
    this.protocolFail(conn, 1002, 'Unsupported opcode');
  }

  handleMessage(conn, opcode, payload) {
    if (opcode !== 0x1 && opcode !== 0x2) return;
    conn.lastMessageAt = this.now();
    let parsed;
    try {
      parsed = JSON.parse(payload.toString('utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      parsed = sanitizeJsonValue(parsed);
    } catch {
      return;
    }
    if (typeof parsed.echo === 'string' && this.pending.has(parsed.echo)) {
      const pending = this.pending.get(parsed.echo);
      this.pending.delete(parsed.echo);
      clearTimeout(pending.timer);
      pending.resolve(parsed);
      return;
    }
    if (/^\d{5,20}$/.test(String(parsed.self_id || ''))) {
      conn.selfId = String(parsed.self_id);
    }
    if (parsed.post_type) {
      try { this.onEvent?.(parsed); } catch {}
    }
  }

  protocolFail(conn, code, reason) {
    conn.closing = true;
    try { conn.socket.write(encodeCloseFrame(code, reason)); } catch {}
    conn.socket.destroy();
  }

  handleClose(conn, reason) {
    if (conn.handledClose) return;
    conn.handledClose = true;
    conn.closing = true;
    this.rejectPendingForConn(conn.id, new Error('无法连接上游服务，OneBot 反向 WebSocket 已断开'));
    if (this.active === conn) {
      this.active = null;
      this.lastDisconnectedAt = this.now();
      this.lastDisconnectReason = String(reason || 'closed');
      if (!conn.replaced && !this.closed) {
        this.log?.('warn', `OneBot 反向 WebSocket 连接已断开（${this.lastDisconnectReason}）`);
        this.onDisconnect?.({ reason: this.lastDisconnectReason, selfId: conn.selfId });
      }
    }
  }

  rejectPendingForConn(connId, error) {
    for (const [echo, entry] of this.pending) {
      if (entry.connId !== connId) continue;
      this.pending.delete(echo);
      clearTimeout(entry.timer);
      entry.reject(error);
    }
  }

  checkHeartbeat() {
    const conn = this.active;
    if (!conn || conn.closing || conn.socket.destroyed) return;
    if (this.now() - conn.lastActivityAt > this.staleTimeoutMs) {
      this.log?.('warn', 'OneBot 反向 WebSocket 心跳超时，主动断开死链');
      conn.socket.destroy();
      return;
    }
    try { conn.socket.write(encodeWsFrame(0x9, Buffer.from('ping'))); } catch { conn.socket.destroy(); }
  }

  async call(action, params = {}, timeoutSeconds = 10) {
    const conn = this.active;
    if (!this.isConnected() || !conn) {
      throw new Error('无法连接上游服务，OneBot 反向 WebSocket 未连接');
    }
    const echo = randomUUID();
    const timeoutMs = Math.max(50, Number(timeoutSeconds || 10) * 1000);
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(echo)) return;
        this.pending.delete(echo);
        rejectPromise(new Error('上游请求超时'));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(echo, { connId: conn.id, resolve: resolvePromise, reject: rejectPromise, timer });
      try {
        const frame = encodeWsFrame(0x1, JSON.stringify({ action, params, echo }));
        conn.socket.write(frame);
      } catch (error) {
        this.pending.delete(echo);
        clearTimeout(timer);
        rejectPromise(new Error(`无法连接上游服务：${error.message}`));
      }
    });
  }

  resolveLocalMediaPath(rawValue) {
    if (typeof rawValue !== 'string' || !rawValue || rawValue.includes('\0')) return null;
    if (!this.mediaDir) return null;
    let candidate = '';
    if (rawValue.startsWith('file://')) {
      try { candidate = fileURLToPath(rawValue); } catch { return null; }
    } else if (rawValue.startsWith('/')) {
      candidate = rawValue;
    } else {
      return null;
    }
    const direct = verifyFileInsideMediaDir(this.mediaDir, candidate);
    if (direct) return direct;
    if (this.napcatMediaDir) {
      const napcatRoot = resolve(this.napcatMediaDir);
      const normalized = resolve(candidate);
      if (normalized.startsWith(napcatRoot + sep)) {
        const rel = relative(napcatRoot, normalized);
        if (rel && !rel.startsWith('..')) {
          return verifyFileInsideMediaDir(this.mediaDir, join(this.mediaDir, rel));
        }
      }
    }
    return null;
  }

  pruneMediaTokens() {
    const now = this.now();
    for (const [id, entry] of this.mediaTokens) {
      if (now > entry.expiresAt) this.mediaTokens.delete(id);
    }
    while (this.mediaTokens.size > 500) {
      const oldest = this.mediaTokens.keys().next().value;
      if (oldest === undefined) break;
      this.mediaTokens.delete(oldest);
    }
  }

  signMediaUrl(local, origin) {
    this.pruneMediaTokens();
    const id = randomBytes(16).toString('base64url');
    const expiresAt = this.now() + this.mediaTtlMs;
    const ext = extname(local.filename).toLowerCase();
    const contentType = MEDIA_MIME_TYPES[ext] || 'application/octet-stream';
    const sig = createHmac('sha256', this.mediaSecret).update(`${id}:${expiresAt}:${local.filePath}`).digest('base64url');
    this.mediaTokens.set(id, { filePath: local.filePath, filename: local.filename, expiresAt, contentType });
    return `${origin}/onebot/media/${id}.${sig}/${encodeURIComponent(local.filename)}`;
  }

  rewriteMediaValue(rawValue, { preferInline = true, config = null } = {}) {
    const local = this.resolveLocalMediaPath(rawValue);
    if (!local) return rawValue;
    const origin = safeOrigin(this.publicOrigin) || safeOrigin(config?.consolePublicUrl);
    if (preferInline && local.size <= this.inlineMaxBytes) {
      return `base64://${readFileSync(local.filePath).toString('base64')}`;
    }
    if (origin) return this.signMediaUrl(local, origin);
    if (local.size <= this.inlineMaxBytes) {
      return `base64://${readFileSync(local.filePath).toString('base64')}`;
    }
    return rawValue;
  }

  rewriteSegment(segment, config) {
    if (!segment || typeof segment !== 'object' || !segment.data || typeof segment.data !== 'object') return segment;
    if (segment.type === 'node' && Array.isArray(segment.data.content)) {
      const nextContent = segment.data.content.map(item => this.rewriteSegment(item, config));
      return nextContent.some((item, idx) => item !== segment.data.content[idx])
        ? { ...segment, data: { ...segment.data, content: nextContent } }
        : segment;
    }
    if (typeof segment.data.file !== 'string') return segment;
    const preferInline = segment.type === 'image' || segment.type === 'record';
    const nextFile = this.rewriteMediaValue(segment.data.file, { preferInline, config });
    if (nextFile === segment.data.file) return segment;
    return { ...segment, data: { ...segment.data, file: nextFile } };
  }

  prepareParams(action, params = {}, config = this.store?.config) {
    if (!params || typeof params !== 'object' || Array.isArray(params)) return params;
    let next = params;
    const ensureClone = () => { if (next === params) next = { ...params }; };
    if (typeof params.file === 'string') {
      const isUpload = action === 'upload_group_file' || action === 'upload_private_file';
      const rewritten = this.rewriteMediaValue(params.file, { preferInline: !isUpload, config });
      if (rewritten !== params.file) {
        ensureClone();
        next.file = rewritten;
      }
    }
    if (Array.isArray(params.message)) {
      const nextMessage = params.message.map(seg => this.rewriteSegment(seg, config));
      if (nextMessage.some((seg, idx) => seg !== params.message[idx])) {
        ensureClone();
        next.message = nextMessage;
      }
    }
    if (Array.isArray(params.messages)) {
      const nextMessages = params.messages.map(seg => this.rewriteSegment(seg, config));
      if (nextMessages.some((seg, idx) => seg !== params.messages[idx])) {
        ensureClone();
        next.messages = nextMessages;
      }
    }
    return next;
  }

  resolveMediaRequest(pathname) {
    const match = /^\/onebot\/media\/([A-Za-z0-9_-]{16,64})\.([A-Za-z0-9_-]{32,64})(?:\/[^/]+)?$/.exec(String(pathname || ''));
    if (!match) return null;
    this.pruneMediaTokens();
    const [, id, sig] = match;
    const entry = this.mediaTokens.get(id);
    if (!entry) return null;
    if (this.now() > entry.expiresAt) {
      this.mediaTokens.delete(id);
      return null;
    }
    const expected = createHmac('sha256', this.mediaSecret).update(`${id}:${entry.expiresAt}:${entry.filePath}`).digest('base64url');
    if (!safeEqual(sig, expected)) return null;
    const verified = verifyFileInsideMediaDir(this.mediaDir, entry.filePath);
    if (!verified) {
      this.mediaTokens.delete(id);
      return null;
    }
    return {
      filePath: verified.filePath,
      filename: entry.filename,
      size: verified.size,
      contentType: entry.contentType
    };
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.heartbeatTimer);
    this.mediaTokens.clear();
    for (const [echo, entry] of this.pending) {
      this.pending.delete(echo);
      clearTimeout(entry.timer);
      entry.reject(new Error('服务正在停止'));
    }
    if (this.active) {
      const conn = this.active;
      this.active = null;
      conn.closing = true;
      try { conn.socket.write(encodeCloseFrame(1001, 'Server shutting down')); } catch {}
      conn.socket.destroy();
    }
  }
}
