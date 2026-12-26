import { DatabaseSync } from 'node:sqlite';
import { existsSync, lstatSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { redactLogField, redactSecrets } from './security.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
const BEIJING_OFFSET = 8 * 3600 * 1000;
const METRIC_DAYS = 30;
const mediaStages = new Set(['card', 'images', 'album', 'record', 'video']);
const startOfWindow = (now, days) => Math.floor((now + BEIJING_OFFSET) / DAY_MS) * DAY_MS - BEIJING_OFFSET - (days - 1) * DAY_MS;
const MAX_DETAIL_JSON_BYTES = 64 * 1024;

function ensureRegularSqlitePath(path) {
  if (path === ':memory:') return;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  for (const candidate of [path, `${path}-wal`, `${path}-shm`]) {
    if (existsSync(candidate) && lstatSync(candidate).isSymbolicLink()) {
      throw new Error('运行日志数据库路径不允许为符号链接');
    }
  }
}

function beijingDay(ts) {
  const shifted = new Date(ts + BEIJING_OFFSET);
  return shifted.toISOString().slice(0, 10);
}

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return Math.round(sorted[idx]);
}

function safeSerialize(value, maxBytes = MAX_DETAIL_JSON_BYTES) {
  if (!value || typeof value !== 'object') return null;
  try {
    const raw = JSON.stringify(value, redactLogField);
    if (Buffer.byteLength(raw, 'utf8') <= maxBytes) return raw;
    // Drop bulky fields first before truncating.
    const slim = { ...value };
    if (typeof slim.receivedMessage === 'string') slim.receivedMessage = slim.receivedMessage.slice(0, 500);
    if (typeof slim.replyMessage === 'string') slim.replyMessage = slim.replyMessage.slice(0, 500);
    delete slim.toolTrace;
    const compact = JSON.stringify(slim, redactLogField);
    return Buffer.byteLength(compact, 'utf8') <= maxBytes ? compact : null;
  } catch {
    return null;
  }
}

function normalizeFailureReason(message, details) {
  const parts = Array.isArray(details?.deliveryParts) ? details.deliveryParts : [];
  const failedPart = parts.find(p => p && p.status !== 'sent' && p.status !== 'cancelled');
  if (failedPart) {
    if (failedPart.missingReceipt) return 'QQ 未返回有效消息回执';
    if (failedPart.kind === 'media_transfer') return 'QQ 媒体传输失败';
    if (failedPart.kind === 'timeout') return 'QQ 发送超时';
    if (failedPart.kind === 'auth') return 'QQ 登录鉴权失效';
    if (failedPart.kind === 'unreachable') return 'QQ 连接不可用';
    if (failedPart.kind === 'rejected') return 'QQ 接口拒绝发送';
  }
  const text = String(message || '').trim();
  if (!text) return '未知错误';
  if (/SOCKS5|代理/.test(text)) return '代理连接失败或未配置';
  if (/超时|timeout/i.test(text)) return '解析或下载超时';
  if (/登录态|Cookie|风控|拦截|验证/.test(text)) return '平台风控或需要登录态';
  if (/超过.*限制|体积|过大|时长/.test(text)) return '超过视频时长或体积限制';
  if (/不支持|不可用|未找到/.test(text)) return '链接暂不支持或内容不可访问';
  return '其他解析或发送错误';
}

/**
 * Lightweight SQLite store for runtime logs, group message activity, and link performance metrics.
 */
export class RuntimeLogStore {
  constructor(path, options = {}) {
    this.path = path;
    this.maxRows = Math.max(200, Number(options.maxRows ?? 3000));
    this.retentionDays = Math.max(1, Number(options.retentionDays ?? 14));
    this.now = options.now || Date.now;
    this.writeCount = 0;
    this.closed = false;

    ensureRegularSqlitePath(path);
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA temp_store = MEMORY;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS runtime_logs (
        id TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        time TEXT NOT NULL,
        level TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT '',
        group_id TEXT NOT NULL DEFAULT '',
        message_type TEXT NOT NULL DEFAULT '',
        platform TEXT NOT NULL DEFAULT '',
        reply_status TEXT NOT NULL DEFAULT '',
        message TEXT NOT NULL,
        duration INTEGER,
        media_bytes INTEGER,
        entry_json TEXT NOT NULL,
        details_json TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_runtime_logs_created_at ON runtime_logs(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_runtime_logs_source_created ON runtime_logs(source, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_runtime_logs_group ON runtime_logs(group_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS group_activity (
        group_id TEXT NOT NULL,
        self_id TEXT NOT NULL DEFAULT '',
        last_message_at INTEGER NOT NULL,
        message_count INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY(self_id, group_id)
      );
      CREATE TABLE IF NOT EXISTS link_metrics (
        id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, self_id TEXT NOT NULL, group_id TEXT NOT NULL,
        platform TEXT NOT NULL, reply_status TEXT NOT NULL, duration INTEGER, media_bytes INTEGER,
        parse_duration INTEGER, send_duration INTEGER, cache_source TEXT NOT NULL,
        upload_total INTEGER NOT NULL, upload_failed INTEGER NOT NULL, failure_reason TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_link_metrics_created ON link_metrics(created_at);
      CREATE INDEX IF NOT EXISTS idx_link_metrics_account ON link_metrics(self_id, created_at);
    `);

    // One compact final sample per link. Never copy message bodies into the longer-lived table.
    this.stmtMetric = this.db.prepare(`
      INSERT OR REPLACE INTO link_metrics
        (id, created_at, self_id, group_id, platform, reply_status, duration, media_bytes,
         parse_duration, send_duration, cache_source, upload_total, upload_failed, failure_reason)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    this.migrate();

    this.stmtUpsertLog = this.db.prepare(`
      INSERT INTO runtime_logs (
        id, created_at, time, level, source, group_id, message_type,
        platform, reply_status, message, duration, media_bytes, entry_json, details_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        level = excluded.level,
        source = excluded.source,
        group_id = excluded.group_id,
        message_type = excluded.message_type,
        platform = excluded.platform,
        reply_status = excluded.reply_status,
        message = excluded.message,
        duration = excluded.duration,
        media_bytes = excluded.media_bytes,
        entry_json = excluded.entry_json,
        details_json = COALESCE(excluded.details_json, runtime_logs.details_json)
    `);
    this.stmtRecent = this.db.prepare('SELECT entry_json FROM runtime_logs ORDER BY created_at DESC, rowid DESC LIMIT ?');
    this.stmtDetail = this.db.prepare('SELECT entry_json, details_json FROM runtime_logs WHERE id = ?');
    this.stmtUpsertGroupActivity = this.db.prepare(`
      INSERT INTO group_activity (group_id, self_id, last_message_at, message_count)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(self_id, group_id) DO UPDATE SET
        last_message_at = MAX(group_activity.last_message_at, excluded.last_message_at),
        message_count = group_activity.message_count + excluded.message_count
    `);
    this.stmtGroupActivity = this.db.prepare('SELECT group_id, self_id, last_message_at, message_count FROM group_activity WHERE self_id = ?');
  }

  migrate() {
    if (this.db.prepare('PRAGMA user_version').get().user_version >= 1) return;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (!this.db.prepare('PRAGMA table_info(group_activity)').all().some(c => c.name === 'self_id' && c.pk)) {
        this.db.exec(`
          ALTER TABLE group_activity RENAME TO group_activity_legacy;
          CREATE TABLE group_activity (
            group_id TEXT NOT NULL, self_id TEXT NOT NULL DEFAULT '', last_message_at INTEGER NOT NULL,
            message_count INTEGER NOT NULL DEFAULT 1, PRIMARY KEY(self_id, group_id)
          );
          INSERT INTO group_activity (group_id, self_id, last_message_at, message_count)
            SELECT group_id, self_id, last_message_at, message_count FROM group_activity_legacy;
          DROP TABLE group_activity_legacy;
        `);
      }
      // Older versions redacted serialized JSON, occasionally cutting off its closing quotes.
      const read = this.db.prepare('SELECT * FROM runtime_logs WHERE id = ?');
      const update = this.db.prepare('UPDATE runtime_logs SET entry_json = ?, details_json = ?, message = ? WHERE id = ?');
      const cutoff = startOfWindow(this.now(), METRIC_DAYS);
      for (const { id } of this.db.prepare('SELECT id FROM runtime_logs').all()) {
        const row = read.get(id);
        let entry, details;
        try { entry = JSON.parse(row.entry_json); } catch {}
        try { details = JSON.parse(row.details_json); } catch {}
        const summary = { id, time: row.time, level: row.level, source: row.source, group: row.group_id, message: row.message };
        const entryJson = safeSerialize(entry, 16 * 1024) ?? JSON.stringify(summary, redactLogField);
        let detailsJson = safeSerialize(details);
        if (!detailsJson && row.reply_status) {
          details = { replyStatus: row.reply_status, truncated: true };
          detailsJson = safeSerialize(details);
        }
        update.run(entryJson, detailsJson, redactSecrets(row.message), id);
        if (row.source === 'social_link' && row.created_at >= cutoff) {
          this.writeMetric({ ...entry, ...summary, platform: row.platform, duration: row.duration, mediaBytes: row.media_bytes }, details, row.created_at);
        }
      }
      this.db.exec('PRAGMA user_version = 1; COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  writeMetric(entry, details, at) {
    const status = details?.replyStatus;
    if (!status || status === 'generating' || status === 'sending') return;
    const parts = Array.isArray(details.deliveryParts) ? details.deliveryParts : [];
    const uploads = parts.filter(p => mediaStages.has(p?.stage) && ['sent', 'failed', 'uncertain'].includes(p.status));
    const optionalNumber = value => value != null && Number.isFinite(Number(value)) ? Math.round(Number(value)) : null;
    this.stmtMetric.run(
      String(entry.id), at, String(details.selfId || entry.selfId || ''), String(entry.group || ''),
      String(entry.platform || details.platform || '其他'), String(status), optionalNumber(entry.duration), optionalNumber(entry.mediaBytes),
      optionalNumber(details.parseDuration), optionalNumber(details.sendDuration), String(details.cacheSource || ''),
      uploads.length, uploads.filter(p => p.status !== 'sent').length,
      status === 'sent' || status === 'cancelled' ? '' : normalizeFailureReason(entry.message, details)
    );
  }

  upsert(entry, details = null) {
    if (this.closed || !entry?.id) return;
    const createdAt = Number.isFinite(Date.parse(entry.time)) ? Date.parse(entry.time) : this.now();
    const entryJson = safeSerialize(entry, 16 * 1024);
    if (!entryJson) return;
    const detailsJson = details ? safeSerialize(details) ?? safeSerialize({ replyStatus: details.replyStatus, truncated: true }) : null;
    const link = (entry.source || details?.source) === 'social_link';
    try {
      if (link) this.db.exec('BEGIN');
      this.stmtUpsertLog.run(
        String(entry.id),
        createdAt,
        String(entry.time || new Date(createdAt).toISOString()),
        String(entry.level || 'info'),
        String(entry.source || details?.source || ''),
        String(entry.group || ''),
        String(entry.messageType || ''),
        String(entry.platform || details?.platform || ''),
        String(details?.replyStatus || ''),
        redactSecrets(String(entry.message || '')).slice(0, 1000),
        Number.isFinite(Number(entry.duration)) ? Math.round(Number(entry.duration)) : null,
        Number.isFinite(Number(entry.mediaBytes)) ? Math.round(Number(entry.mediaBytes)) : null,
        entryJson,
        detailsJson
      );
      if (link) {
        this.writeMetric(entry, details, createdAt);
        this.db.exec('COMMIT');
      }
      this.writeCount++;
      if (this.writeCount % 50 === 0) this.prune();
    } catch {
      if (link && this.db.isTransaction) this.db.exec('ROLLBACK');
    }
  }

  recent(limit = 200) {
    if (this.closed) return [];
    const safeLimit = Math.max(1, Math.min(1000, Number(limit) || 200));
    try {
      const rows = this.stmtRecent.all(safeLimit);
      const out = [];
      for (const row of rows) {
        try { out.push(JSON.parse(row.entry_json)); } catch {}
      }
      return out;
    } catch {
      return [];
    }
  }

  getDetail(id) {
    if (this.closed || !id) return null;
    try {
      const row = this.stmtDetail.get(String(id));
      if (!row) return null;
      const entry = JSON.parse(row.entry_json);
      const details = row.details_json ? JSON.parse(row.details_json) : {};
      return { ...entry, receivedMessage: null, replyMessage: null, replyStatus: 'not_applicable', ...details };
    } catch {
      return null;
    }
  }

  query({ level = 'all', source = '', group = '', q = '', limit = 100, offset = 0, includePrivate = true } = {}) {
    if (this.closed) return { items: [], total: 0, limit: 0, offset: 0, persisted: true };
    const safeLimit = Math.max(1, Math.min(200, Number(limit) || 100));
    const safeOffset = Math.max(0, Number(offset) || 0);
    const clauses = [];
    const params = [];
    if (level && level !== 'all') {
      clauses.push('level = ?');
      params.push(String(level));
    }
    if (source) {
      clauses.push('source = ?');
      params.push(String(source));
    }
    if (group) {
      clauses.push('group_id = ?');
      params.push(String(group));
    }
    if (!includePrivate) {
      clauses.push("source != 'model_test'");
    }
    const keyword = String(q || '').trim();
    if (keyword) {
      // Match the eight-character prefix shown in the list or a longer task ID.
      const fields = ['message', 'group_id', 'platform'].map(field => `instr(lower(${field}), lower(?)) > 0`);
      params.push(keyword, keyword, keyword);
      if (keyword.length >= 8) {
        fields.push('instr(lower(id), lower(?)) = 1');
        params.push(keyword);
      }
      clauses.push('(' + fields.join(' OR ') + ')');
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    try {
      const totalRow = this.db.prepare(`SELECT COUNT(*) AS count FROM runtime_logs ${where}`).get(...params);
      const rows = this.db.prepare(`SELECT entry_json FROM runtime_logs ${where} ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`)
        .all(...params, safeLimit, safeOffset);
      const items = [];
      for (const row of rows) {
        try {
          const parsed = JSON.parse(row.entry_json);
          if (!includePrivate && parsed.messageType === 'private') {
            items.push({ ...parsed, user: '私聊用户' });
          } else {
            items.push(parsed);
          }
        } catch {}
      }
      return { items, total: Number(totalRow?.count || 0), limit: safeLimit, offset: safeOffset, persisted: true };
    } catch {
      return { items: [], total: 0, limit: safeLimit, offset: safeOffset, persisted: true };
    }
  }

  recordGroupActivity(groupId, selfId = '', at = this.now(), count = 1) {
    if (this.closed || !groupId || !Number.isSafeInteger(count) || count < 1) return false;
    try {
      this.stmtUpsertGroupActivity.run(String(groupId), String(selfId || ''), Math.round(Number(at) || this.now()), count);
      return true;
    } catch { return false; }
  }

  getGroupActivity(selfId = '') {
    if (this.closed) return new Map();
    const map = new Map();
    try {
      for (const row of this.stmtGroupActivity.all(String(selfId || ''))) {
        map.set(String(row.group_id), {
          groupId: String(row.group_id),
          selfId: String(row.self_id || ''),
          lastMessageAt: Number(row.last_message_at || 0),
          messageCount: Number(row.message_count || 0)
        });
      }
    } catch {}
    return map;
  }

  linkMetrics({ days = 7, cache = null, sendQueue = null, selfId = null } = {}) {
    const safeDays = Math.max(1, Math.min(METRIC_DAYS, Math.trunc(Number(days)) || 7));
    const now = this.now();
    const cutoff = startOfWindow(now, safeDays);
    const params = [cutoff, now];
    if (selfId != null) params.push(String(selfId));
    const rows = this.closed ? [] : this.db.prepare(
      'SELECT * FROM link_metrics WHERE created_at BETWEEN ? AND ?' + (selfId != null ? ' AND self_id = ?' : '') + ' ORDER BY created_at DESC'
    ).iterate(...params);

    let total = 0, sent = 0, partial = 0, failed = 0, uncertain = 0, cancelled = 0;
    let cacheHits = 0, sharedHits = 0, totalMediaBytes = 0;
    let qqUploadTotal = 0, qqUploadFailed = 0;
    const platformMap = new Map();
    const dailyMap = new Map();
    const failureReasons = new Map();
    const groupMap = new Map();

    // Seed continuous days for the daily breakdown.
    for (let i = safeDays - 1; i >= 0; i--) {
      const day = beijingDay(now - i * DAY_MS);
      dailyMap.set(day, { day, total: 0, sent: 0, partial: 0, failed: 0, uncertain: 0, successRate: 0 });
    }

    for (const row of rows) {
      const status = row.reply_status;
      total++;
      const platform = row.platform;
      const groupId = String(row.group_id || '');
      const duration = row.duration;
      const parseDuration = row.parse_duration;
      const sendDuration = row.send_duration;
      const mediaBytes = Number.isFinite(Number(row.media_bytes)) ? Math.max(0, Number(row.media_bytes)) : 0;
      const cacheSource = row.cache_source;

      if (status === 'sent') sent++;
      else if (status === 'partial_sent') partial++;
      else if (status === 'send_uncertain') uncertain++;
      else if (status === 'cancelled') cancelled++;
      else failed++;

      if (cacheSource === 'hit') cacheHits++;
      else if (cacheSource === 'shared') sharedHits++;
      if (cacheSource !== 'hit' && cacheSource !== 'shared') {
        totalMediaBytes += mediaBytes;
      }

      qqUploadTotal += row.upload_total;
      qqUploadFailed += row.upload_failed;

      // Per-platform stats
      if (!platformMap.has(platform)) {
        platformMap.set(platform, {
          platform, count: 0, sent: 0, partial: 0, failed: 0, uncertain: 0, cancelled: 0,
          durations: [], parseDurations: [], sendDurations: [], mediaBytes: 0
        });
      }
      const pStat = platformMap.get(platform);
      pStat.count++;
      if (status === 'sent') pStat.sent++;
      else if (status === 'partial_sent') pStat.partial++;
      else if (status === 'send_uncertain') pStat.uncertain++;
      else if (status === 'cancelled') pStat.cancelled++;
      else pStat.failed++;
      if (duration != null && status !== 'cancelled') pStat.durations.push(duration);
      if (parseDuration != null && cacheSource === 'miss') pStat.parseDurations.push(parseDuration);
      if (sendDuration != null && status !== 'cancelled') pStat.sendDurations.push(sendDuration);
      if (cacheSource !== 'hit' && cacheSource !== 'shared') pStat.mediaBytes += mediaBytes;

      // Daily stats
      const day = beijingDay(row.created_at);
      const dStat = dailyMap.get(day);
      if (status !== 'cancelled') {
        dStat.total++;
        if (status === 'sent') dStat.sent++;
        else if (status === 'partial_sent') dStat.partial++;
        else if (status === 'send_uncertain') dStat.uncertain++;
        else dStat.failed++;
      }

      // Failure reasons leaderboard
      if (status !== 'sent' && status !== 'cancelled') {
        const reason = row.failure_reason;
        failureReasons.set(reason, (failureReasons.get(reason) || 0) + 1);
      }

      // Per-group stats
      if (groupId && status !== 'cancelled') {
        if (!groupMap.has(groupId)) {
          groupMap.set(groupId, { groupId, total: 0, sent: 0, partial: 0, failed: 0, uncertain: 0, lastParsedAt: 0 });
        }
        const gStat = groupMap.get(groupId);
        gStat.total++;
        if (status === 'sent') gStat.sent++;
        else if (status === 'partial_sent') gStat.partial++;
        else if (status === 'send_uncertain') gStat.uncertain++;
        else gStat.failed++;
        gStat.lastParsedAt = Math.max(gStat.lastParsedAt, Number(row.created_at || 0));
      }
    }

    const effectiveTotal = sent + partial + failed + uncertain;
    const roundRate = (num, den) => (den > 0 ? Math.round((num / den) * 1000) / 1000 : 0);
    const avg = list => (list.length ? Math.round(list.reduce((a, b) => a + b, 0) / list.length) : 0);

    const platforms = [...platformMap.values()].map(item => {
      const eff = item.sent + item.partial + item.failed + item.uncertain;
      return {
        platform: item.platform,
        count: item.count,
        sent: item.sent,
        partial: item.partial,
        failed: item.failed + item.uncertain,
        successRate: roundRate(item.sent, eff),
        avgDurationMs: avg(item.durations),
        p95DurationMs: percentile(item.durations, 0.95),
        avgParseMs: avg(item.parseDurations),
        avgSendMs: avg(item.sendDurations),
        mediaBytes: item.mediaBytes
      };
    }).sort((a, b) => b.count - a.count);

    const daily = [...dailyMap.values()]
      .sort((a, b) => a.day.localeCompare(b.day))
      .map(d => ({ ...d, successRate: roundRate(d.sent, d.total) }));

    const topFailureReasons = [...failureReasons.entries()]
      .map(([reason, count]) => ({ reason, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 8);

    const byGroup = {};
    const topGroups = [...groupMap.values()].map(g => {
      const entry = { ...g, successRate: roundRate(g.sent, g.total) };
      byGroup[g.groupId] = entry;
      return entry;
    }).sort((a, b) => b.total - a.total);

    return {
      days: safeDays,
      generatedAt: now,
      summary: {
        total,
        effectiveTotal,
        sent,
        partial,
        failed,
        uncertain,
        cancelled,
        successRate: roundRate(sent, effectiveTotal),
        cacheHits,
        sharedHits,
        cacheHitRate: roundRate(cacheHits + sharedHits, total),
        qqUploadTotal,
        qqUploadFailed,
        qqUploadFailureRate: roundRate(qqUploadFailed, qqUploadTotal),
        totalMediaBytes,
        cacheBytes: cache?.bytes || 0,
        cacheMaxBytes: cache?.maxBytes || 0,
        cacheEntries: cache?.entries || 0,
        sendQueue: sendQueue || null
      },
      platforms,
      daily,
      topFailureReasons,
      topGroups: topGroups.slice(0, 15),
      byGroup
    };
  }

  prune(now = this.now()) {
    if (this.closed) return;
    try {
      const cutoff = now - this.retentionDays * DAY_MS;
      this.db.prepare('DELETE FROM link_metrics WHERE created_at < ?').run(startOfWindow(now, METRIC_DAYS));
      this.db.prepare('DELETE FROM runtime_logs WHERE created_at < ?').run(cutoff);
      const countRow = this.db.prepare('SELECT COUNT(*) AS count FROM runtime_logs').get();
      if (Number(countRow?.count || 0) > this.maxRows) {
        this.db.prepare(`
          DELETE FROM runtime_logs WHERE id IN (
            SELECT id FROM runtime_logs ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ?
          )
        `).run(this.maxRows);
      }
    } catch {}
  }

  checkpoint() {
    if (this.closed) return;
    try { this.db.exec('PRAGMA wal_checkpoint(PASSIVE)'); } catch {}
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try { this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch {}
    try { this.db.close(); } catch {}
  }
}
