import { normalizeGroups } from './config.mjs';

const HOUR_MS = 60 * 60 * 1000;
const ACTIVITY_FLUSH_INTERVAL_MS = 30_000;

async function runWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * Tracks actual QQ group membership, mute status, recent message activity, and per-group link parse health.
 */
export class GroupHealthService {
  constructor(store, bot, options = {}) {
    this.store = store;
    this.bot = bot;
    this.runtimeLogs = options.runtimeLogs || null;
    this.now = options.now || Date.now;
    this.silentThresholdHours = Math.max(1, Number(options.silentThresholdHours ?? 24));
    this.autoSyncCooldownMs = Math.max(1000, Number(options.autoSyncCooldownMs ?? 30_000));

    this.joinedGroups = new Map();
    this.syncedAt = 0;
    this.syncedAccountId = '';
    this.syncError = '';
    this.syncInFlight = null;
    this.syncGeneration = 0;
    this.lastAutoSyncAt = 0;
    this.closed = false;

    // Seed persisted last-message timestamps so restarts preserve recent activity.
    this.activity = this.runtimeLogs?.getGroupActivity?.(bot?.selfId) || new Map();
    this.pendingActivity = new Map();
    this.flushTimer = null;
  }

  observeMessage(event) {
    if (this.closed || !event || event.post_type !== 'message' || event.message_type !== 'group') return;
    const groupId = String(event.group_id ?? '');
    if (!/^\d{5,20}$/.test(groupId)) return;
    const selfId = String(event.self_id ?? this.bot.selfId ?? '');
    if (!/^\d{5,20}$/.test(selfId) || selfId !== String(this.bot.selfId || '')) return;
    const now = this.now();
    const prev = this.activity.get(groupId);
    this.activity.set(groupId, {
      groupId,
      selfId,
      lastMessageAt: now,
      messageCount: (prev?.messageCount || 0) + 1
    });
    if (!this.runtimeLogs) return;
    const key = selfId + ':' + groupId;
    const count = (this.pendingActivity.get(key)?.count || 0) + 1;
    this.pendingActivity.set(key, { groupId, selfId, now, count });
    if (!prev) this.flushActivity();
    this.scheduleFlush();
  }

  scheduleFlush() {
    if (this.closed) return;
    if (this.pendingActivity.size && !this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null;
        this.flushActivity();
        this.scheduleFlush();
      }, ACTIVITY_FLUSH_INTERVAL_MS);
      this.flushTimer.unref();
    }
  }

  flushActivity() {
    for (const [key, { groupId, selfId, now, count }] of this.pendingActivity) {
      if (this.runtimeLogs.recordGroupActivity(groupId, selfId, now, count)) this.pendingActivity.delete(key);
    }
  }

  onAccountChanged(newSelfId, prevSelfId) {
    if (prevSelfId === newSelfId) return;
    this.syncGeneration++;
    this.syncInFlight = null;
    this.lastAutoSyncAt = 0;
    this.joinedGroups.clear();
    this.syncedAt = 0;
    this.syncedAccountId = '';
    this.syncError = '';
    this.flushActivity();
    this.activity = newSelfId ? this.runtimeLogs?.getGroupActivity?.(newSelfId) || new Map() : new Map();
  }

  triggerAutoSync() {
    const now = this.now();
    if (this.closed || this.bot?.closed || this.syncInFlight || now - this.lastAutoSyncAt < this.autoSyncCooldownMs) return;
    if (!/^\d{5,20}$/.test(String(this.bot?.selfId || ''))) return;
    this.lastAutoSyncAt = now;
    this.syncGroups({ checkMute: false, silent: true }).catch(() => {});
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.flushTimer);
    this.flushTimer = null;
    this.flushActivity();
  }

  async syncGroups({ checkMute = false, silent = false } = {}) {
    const accountId = String(this.bot?.selfId || '');
    if (this.closed || !/^\d{5,20}$/.test(accountId)) return this.status();
    if (this.syncInFlight && !checkMute) return this.syncInFlight;
    const generation = ++this.syncGeneration;
    const current = () => !this.closed && this.syncGeneration === generation && String(this.bot.selfId || '') === accountId;
    const run = (async () => {
      try {
        const rawList = await this.bot.onebot('get_group_list', { no_cache: true }, this.store.config, 15, { silentError: silent });
        if (!current()) return this.status();
        if (!Array.isArray(rawList)) throw new Error('QQ 群列表响应格式异常');
        const nextMap = new Map();
        const checkedAt = this.now();
        for (const item of rawList) {
          const id = String(item?.group_id ?? '');
          if (!/^\d{5,20}$/.test(id)) continue;
          const prev = this.joinedGroups.get(id);
          nextMap.set(id, {
            id,
            name: String(item.group_name || '').slice(0, 80),
            memberCount: Number(item.member_count || 0),
            maxMemberCount: Number(item.max_member_count || 0),
            muted: prev?.muted ?? false,
            muteUntil: prev?.muteUntil ?? 0,
            muteChecked: prev?.muteChecked ?? false,
            role: prev?.role || '',
            checkedAt
          });
        }
        if (checkMute) {
          const authorizedJoined = normalizeGroups(this.store.config.allowedGroups)
            .map(rule => rule.id)
            .filter(id => nextMap.has(id));
          await runWithConcurrency(authorizedJoined, 2, async groupId => {
            if (!current()) return;
            const entry = nextMap.get(groupId);
            if (!entry) return;
            try {
              const info = await this.bot.onebot('get_group_member_info', {
                group_id: Number(groupId),
                user_id: Number(accountId),
                no_cache: true
              }, this.store.config, 10, { silentError: true });
              const shutUpSec = Number(info?.shut_up_timestamp || 0);
              const nowSec = Math.floor(this.now() / 1000);
              entry.muted = Number.isFinite(shutUpSec) && shutUpSec > nowSec;
              entry.muteUntil = entry.muted ? shutUpSec * 1000 : 0;
              entry.muteChecked = true;
              entry.role = String(info?.role || '');
            } catch {
              entry.muteChecked = false;
            }
          });
        }
        if (!current()) return this.status();
        this.joinedGroups = nextMap;
        this.syncedAt = checkedAt;
        this.syncedAccountId = accountId;
        this.syncError = '';
      } catch (error) {
        if (!current()) return this.status();
        this.syncError = String(error?.message || '同步群列表失败').slice(0, 200);
        throw error;
      }
      return this.status();
    })();
    this.syncInFlight = run;
    try { return await run; }
    finally { if (this.syncInFlight === run) this.syncInFlight = null; }
  }

  status() {
    const now = this.now();
    const rules = normalizeGroups(this.store.config.allowedGroups);
    const accountId = String(this.bot?.selfId || '');
    const linkByGroup = accountId ? this.runtimeLogs?.linkMetrics?.({ days: 7, selfId: accountId })?.byGroup || {} : {};
    const hasSync = this.syncedAt > 0 && this.syncedAccountId === accountId;
    const silentCutoff = now - this.silentThresholdHours * HOUR_MS;
    const authorizedSet = new Set(rules.map(rule => rule.id));

    const groups = rules.map(rule => {
      const joinedInfo = hasSync ? this.joinedGroups.get(rule.id) : null;
      const joined = hasSync ? Boolean(joinedInfo) : null;
      const activity = this.activity.get(rule.id);
      const act = activity?.selfId === accountId ? activity : null;
      const lastMessageAt = act?.lastMessageAt || 0;
      const messageCount = act?.messageCount || 0;
      const linkStat = linkByGroup[rule.id] || { total: 0, sent: 0, partial: 0, failed: 0, uncertain: 0, successRate: 0, lastParsedAt: 0 };
      const muted = Boolean(joinedInfo?.muted && joinedInfo.muteUntil > now);
      const muteUntil = muted ? joinedInfo.muteUntil : 0;

      const issues = [];
      let health = 'healthy';
      let healthLabel = '正常';
      if (!hasSync) {
        health = 'unknown';
        healthLabel = '未同步';
        issues.push('尚未同步 QQ 群列表，请点击「一键检查」');
      } else if (!joined) {
        health = 'unjoined';
        healthLabel = '无法接收';
        issues.push('机器人未加入该群，无法接收消息或解析链接');
      } else if (muted) {
        health = 'muted';
        healthLabel = '已被禁言';
        issues.push('机器人在该群被禁言，消息将无法发出');
      } else if (linkStat.total >= 3 && linkStat.successRate < 0.6) {
        health = 'parse_degraded';
        healthLabel = '解析异常';
        issues.push(`近 7 天解析成功率偏低（${Math.round(linkStat.successRate * 100)}%）`);
      } else if (!lastMessageAt) {
        health = 'silent';
        healthLabel = '待检查';
        issues.push('暂无收消息记录，请确认群内消息上报与机器人在群状态');
      } else if (lastMessageAt < silentCutoff) {
        health = 'silent';
        healthLabel = '待检查';
        issues.push(`超过 ${this.silentThresholdHours} 小时未收到群消息`);
      }

      return {
        id: rule.id,
        name: joinedInfo?.name || '',
        ds: rule.ds !== false,
        video: rule.video !== false,
        authorized: true,
        joined,
        muted,
        muteUntil,
        muteChecked: Boolean(joinedInfo?.muteChecked),
        role: joinedInfo?.role || '',
        memberCount: joinedInfo?.memberCount || 0,
        lastMessageAt,
        messageCount,
        parseTotal: linkStat.total,
        parseSent: linkStat.sent,
        parseFailed: (linkStat.failed || 0) + (linkStat.uncertain || 0),
        parsePartial: linkStat.partial || 0,
        parseSuccessRate: linkStat.total ? linkStat.successRate : null,
        lastParsedAt: linkStat.lastParsedAt || 0,
        health,
        healthLabel,
        issues
      };
    });

    const unlistedJoinedGroups = hasSync
      ? [...this.joinedGroups.values()]
        .filter(item => !authorizedSet.has(item.id))
        .map(item => ({ id: item.id, name: item.name, memberCount: item.memberCount }))
      : [];

    const summary = {
      totalAuthorized: groups.length,
      joined: groups.filter(g => g.joined === true).length,
      unjoined: groups.filter(g => g.health === 'unjoined').length,
      muted: groups.filter(g => g.health === 'muted').length,
      parseDegraded: groups.filter(g => g.health === 'parse_degraded').length,
      silent: groups.filter(g => g.health === 'silent').length,
      healthy: groups.filter(g => g.health === 'healthy').length,
      unknown: groups.filter(g => g.health === 'unknown').length,
      unlistedJoinedCount: unlistedJoinedGroups.length
    };

    return {
      syncedAt: this.syncedAt,
      syncedAccountId: this.syncedAccountId,
      currentAccountId: String(this.bot?.selfId || ''),
      syncError: this.syncError,
      silentThresholdHours: this.silentThresholdHours,
      summary,
      groups,
      unlistedJoinedGroups
    };
  }
}
