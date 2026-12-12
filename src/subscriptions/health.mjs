const latest = values => values.filter(Boolean).sort().at(-1) || null;
const earliest = values => values.filter(Boolean).sort()[0] || null;
const sourceState = entry => {
  if (!entry.enabled) return 'disabled';
  if (entry.lastError || entry.lastReadFailed || Object.values(entry.dimensions || {}).some(result => result.state === 'error')) return 'error';
  if (entry.lastWarning || entry.lastFallbacks?.length || entry.unauthorizedGroups?.length || Object.values(entry.dimensions || {}).some(result => result.state === 'degraded')) return 'degraded';
  return 'ok';
};
const readState = entry => entry.dimensions?.reading?.state ||
  (entry.lastReadFailed || entry.lastFailureStage === 'reading' ? 'error' : entry.state === 'error' ? 'unknown' : entry.state);
const attemptsFor = entry => entry.lastChannels?.length ? entry.lastChannels : entry.dimensions?.reading?.readChannels || [];
const primaryTransport = entry => entry.type === 'douyin' ? 'official' : 'rsshub';
const anySucceeded = entry => attemptsFor(entry).some(attempt => attempt.ok === true);
export class HealthCenter {
  constructor(subscriptions, parser, emailAlerts, { parserStatus = null, cacheMs = 60000, now = Date.now } = {}) {
    this.subscriptions = subscriptions; this.parser = parser; this.emailAlerts = emailAlerts;
    this.parserStatus = parserStatus || (() => parser.status()); this.cacheMs = cacheMs; this.now = now; this.parserCache = null; this.parserCacheAt = 0;
  }
  async parserInfo(refresh = false) {
    if (!refresh && this.parserCache && this.now() - this.parserCacheAt < this.cacheMs) return this.parserCache;
    try { this.parserCache = await this.parserStatus(); }
    catch { this.parserCache = { available: false, detail: '解析器状态读取失败', platforms: [] }; }
    this.parserCacheAt = this.now(); return this.parserCache;
  }
  async status({ refreshParser = false } = {}) {
    const snapshot = this.subscriptions.status();
    const sources = snapshot.entries.map(entry => ({ id: entry.id, name: entry.name, type: entry.type, source: entry.source,
      enabled: entry.enabled, state: sourceState(entry), checkedAt: entry.checkedAt, lastReadAt: entry.lastReadAt,
      lastSuccessAt: entry.lastSuccessAt, lastError: entry.lastError, lastWarning: entry.lastWarning,
      nextCheckAt: entry.nextCheckAt, failures: entry.failures, lastFailureStage: entry.lastFailureStage,
      lastReadFailed: Boolean(entry.lastReadFailed),
      lastReadSuccessByTransport: entry.lastReadSuccessByTransport || {},
      deliveryFailures: entry.deliveryFailures,
      dimensions: entry.dimensions, deliveryState: entry.deliveryState,
      pending: entry.pending, unauthorizedGroups: entry.unauthorizedGroups, lastFallbacks: entry.lastFallbacks,
      lastChannels: attemptsFor(entry), probe: entry.probe }));
    const channel = (id, transport) => {
      const relevant = id === 'rsshub' ? sources.filter(entry => entry.enabled && (['bilibili', 'game'].includes(entry.type)
        || entry.type === 'douyin' && attemptsFor(entry).some(attempt => attempt.transport === 'rsshub'))) : sources.filter(entry => entry.enabled && entry.type === id);
      const transportSuccessful = relevant.filter(entry => attemptsFor(entry).some(attempt => attempt.transport === 'rsshub' && attempt.ok));
      let state;
      if (!relevant.length) state = id === 'rsshub' && sources.some(entry => entry.enabled && entry.type === 'douyin') ? 'unknown' : 'disabled';
      else if (id === 'rsshub') {
        const failures = relevant.filter(entry => attemptsFor(entry).some(attempt => attempt.transport === 'rsshub' && attempt.ok === false)
          || !attemptsFor(entry).length && primaryTransport(entry) === 'rsshub' && (entry.lastReadFailed || /RSSHub/i.test(entry.lastError || '')));
        state = failures.some(entry => readState(entry) === 'error' && !anySucceeded(entry)) ? 'error'
          : failures.length || relevant.some(entry => /RSSHub/i.test(entry.lastWarning || '')) ? 'degraded' : transportSuccessful.length ? 'ok' : 'unknown';
      } else state = relevant.some(entry => readState(entry) === 'error') ? 'error'
        : relevant.some(entry => readState(entry) === 'degraded' || attemptsFor(entry).some(channel => channel.ok === false && channel.transport === primaryTransport(entry))) ? 'degraded'
          : relevant.some(entry => readState(entry) === 'ok') ? 'ok' : 'unknown';
      const primaryLastSuccessAt = latest(relevant.map(entry => entry.lastReadSuccessByTransport[id === 'rsshub' ? 'rsshub' : primaryTransport(entry)]));
      const anyLastSuccessAt = latest(relevant.map(entry => entry.lastReadAt));
      const fallbackSources = relevant.filter(entry => attemptsFor(entry).some(attempt => attempt.ok && attempt.fallbackUsed)).length;
      const unavailableSources = relevant.filter(entry => readState(entry) === 'error' && !anySucceeded(entry)).length;
      return { id, state, sources: relevant.length, lastSuccessAt: primaryLastSuccessAt, primaryLastSuccessAt, anyLastSuccessAt,
        fallbackSources, unavailableSources,
        nextCheckAt: earliest(relevant.filter(entry => entry.enabled).map(entry => entry.nextCheckAt)),
        errors: relevant.filter(entry => entry.lastError).map(entry => entry.lastError).slice(0, 3),
        fallbacks: [...new Set(relevant.flatMap(entry => entry.lastFallbacks || []))],
        attempts: relevant.flatMap(entry => attemptsFor(entry).map(attempt => ({ sourceId: entry.id, ...attempt }))), transport };
    };
    const activeSources = sources.filter(entry => entry.enabled);
    const abnormal = activeSources.filter(entry => entry.state === 'error').length;
    const warnings = activeSources.filter(entry => entry.state === 'degraded').length;
    return { state: abnormal ? 'error' : warnings ? 'degraded' : 'ok', active: snapshot.active,
      summary: { sources: sources.length, activeSources: activeSources.length, abnormal, warnings, pending: activeSources.reduce((total, entry) => total + (entry.pending || 0), 0),
        lastSuccessAt: latest(activeSources.map(entry => entry.lastReadAt)), nextCheckAt: earliest(activeSources.map(entry => entry.nextCheckAt)) },
      channels: [channel('rsshub', 'RSSHub'), channel('bilibili', 'B 站'), channel('douyin', '抖音')],
      sources, parser: await this.parserInfo(refreshParser), email: this.emailAlerts.status() };
  }
}
