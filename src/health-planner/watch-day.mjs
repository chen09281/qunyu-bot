// Apple Watch daily samples. Timestamps are instants with explicit offsets;
// calendar-day attribution uses the payload's IANA time zone.
export const WATCH_METRICS = Object.freeze({
  stepCount: { unit: 'count', min: 0, max: 10000000, additive: true },
  activeEnergyBurned: { unit: 'kcal', min: 0, max: 1000000, additive: true },
  basalEnergyBurned: { unit: 'kcal', min: 0, max: 1000000, additive: true },
  appleExerciseTime: { unit: 'min', min: 0, max: 100000, additive: true },
  appleStandTime: { unit: 'min', min: 0, max: 100000, additive: true },
  distanceWalkingRunning: { unit: 'km', min: 0, max: 10000, additive: true },
  flightsClimbed: { unit: 'count', min: 0, max: 100000, additive: true },
  heartRate: { unit: 'bpm', min: 1, max: 1000 },
  restingHeartRate: { unit: 'bpm', min: 1, max: 1000 },
  heartRateVariabilitySDNN: { unit: 'ms', min: 0, max: 100000 },
  walkingHeartRateAverage: { unit: 'bpm', min: 1, max: 1000 },
  heartRateRecoveryOneMinute: { unit: 'bpm', min: -1000, max: 1000 },
  oxygenSaturation: { unit: '%', min: 0, max: 100 },
  respiratoryRate: { unit: 'breaths/min', min: 0, max: 1000 },
  appleSleepingWristTemperature: { unit: '°C', min: 0, max: 100 },
  vo2Max: { unit: 'mL/kg/min', min: 0, max: 100 },
  walkingSpeed: { unit: 'm/s', min: 0, max: 100 },
  walkingStepLength: { unit: 'm', min: 0, max: 100 },
  walkingAsymmetryPercentage: { unit: '%', min: 0, max: 100 },
  walkingDoubleSupportPercentage: { unit: '%', min: 0, max: 100 },
  appleWalkingSteadiness: { unit: '%', min: 0, max: 100 },
  runningSpeed: { unit: 'm/s', min: 0, max: 100 },
  runningPower: { unit: 'W', min: 0, max: 100000 },
  runningStrideLength: { unit: 'm', min: 0, max: 100 },
  runningVerticalOscillation: { unit: 'cm', min: 0, max: 1000 },
  runningGroundContactTime: { unit: 'ms', min: 0, max: 100000 }
});

const SLEEP_STAGES = new Set(['awake', 'inBed', 'asleepCore', 'asleepDeep', 'asleepREM', 'asleepUnspecified']);
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_RE = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00))$/;
const MAX_SAMPLES = 30000;

function fail(message) { throw new Error(message); }
function isRecord(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function validDay(value) {
  const match = typeof value === 'string' && DATE_RE.exec(value);
  if (!match) return false;
  const [, year, month, day] = match.map(Number);
  return year >= 1900 && year <= 2100 && month >= 1 && month <= 12
    && day >= 1 && day <= new Date(Date.UTC(year, month, 0)).getUTCDate();
}
function parseInstant(value, field) {
  const match = typeof value === 'string' && ISO_RE.exec(value);
  if (!match) fail(`${field} 必须是带时区偏移的 ISO 时间`);
  if (!validDay(match[1])) fail(`${field} 时间无效`);
  return Date.parse(value);
}
function sampleLabel(value, field) {
  if (typeof value !== 'string' || value.trim() !== value || value.length < 1 || value.length > 120 || /[\x00-\x1f\x7f]/.test(value)) {
    fail(`${field} 需要非空文本`);
  }
  return value;
}
function interval(row, field, allowInstant = false) {
  if (!isRecord(row)) fail(`${field} 必须是对象`);
  const start = parseInstant(row.start, `${field}.start`);
  const end = parseInstant(row.end, `${field}.end`);
  if (end < start || (!allowInstant && end === start)) fail(`${field} 时间范围无效`);
  return { start, end };
}
function localStamp(epoch, formatter) {
  const fields = Object.fromEntries(formatter.formatToParts(epoch).map(part => [part.type, part.value]));
  return `${fields.year}-${fields.month}-${fields.day}T${fields.hour}:${fields.minute}:${fields.second}.${fields.fractionalSecond}`;
}
export function priorDay(day) {
  const [year, month, date] = day.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, date - 1)).toISOString().slice(0, 10);
}
function buildTimeZoneFormatter(timeZone) {
  if (typeof timeZone !== 'string' || timeZone.length > 80 || !/^(?:UTC|[A-Za-z_]+(?:\/[A-Za-z0-9_+\-]+)+)$/.test(timeZone)) {
    fail('时区必须是 IANA 名称');
  }
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3,
      hourCycle: 'h23'
    });
  } catch { fail('时区必须是有效的 IANA 名称'); }
}
// Resolve a local wall-clock timestamp (YYYY-MM-DDTHH:mm:ss.000) in `timeZone`
// to a UTC epoch ms, handling DST transitions deterministically.
function localWallTimeToEpoch(day, hour, formatter) {
  const target = `${day}T${String(hour).padStart(2, '0')}:00:00.000`;
  const [year, month, date] = day.split('-').map(Number);
  const baseUtc = Date.UTC(year, month - 1, date, hour, 0, 0, 0);
  // Binary search over [baseUtc - 16h, baseUtc + 16h] for the earliest instant
  // whose formatted local timestamp is >= target.
  let lo = baseUtc - 16 * 3600 * 1000;
  let hi = baseUtc + 16 * 3600 * 1000;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (localStamp(mid, formatter) < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
const SLEEP_STAGE_ALIASES = new Map([
  ['awake', 'awake'], ['清醒', 'awake'], ['清醒时间', 'awake'],
  ['inbed', 'inBed'], ['in bed', 'inBed'], ['卧床', 'inBed'], ['卧床时间', 'inBed'], ['臥床', 'inBed'], ['臥床時間', 'inBed'],
  ['asleepcore', 'asleepCore'], ['asleep core', 'asleepCore'], ['core', 'asleepCore'], ['核心', 'asleepCore'], ['核心睡眠', 'asleepCore'],
  ['asleepdeep', 'asleepDeep'], ['asleep deep', 'asleepDeep'], ['deep', 'asleepDeep'], ['深度', 'asleepDeep'], ['深度睡眠', 'asleepDeep'],
  ['asleeprem', 'asleepREM'], ['asleep rem', 'asleepREM'], ['rem', 'asleepREM'], ['快速眼动', 'asleepREM'], ['快速眼动睡眠', 'asleepREM'], ['快速動眼', 'asleepREM'], ['快速動眼睡眠', 'asleepREM'],
  ['asleepunspecified', 'asleepUnspecified'], ['asleep unspecified', 'asleepUnspecified'], ['asleep', 'asleepUnspecified'], ['unspecified', 'asleepUnspecified'],
  ['睡眠', 'asleepUnspecified'], ['睡眠时间', 'asleepUnspecified'], ['睡眠中', 'asleepUnspecified'], ['未分类睡眠', 'asleepUnspecified']
]);
function mapSleepStage(raw) {
  const cleaned = String(raw ?? '').trim().toLowerCase().replace(/[\s_-]+/g, ' ');
  return SLEEP_STAGE_ALIASES.get(cleaned) || SLEEP_STAGE_ALIASES.get(cleaned.replace(/\s+/g, '')) || null;
}
function splitColumn(raw) {
  if (raw == null || raw === '') return [];
  if (Array.isArray(raw)) return raw.map(v => String(v ?? '').trim());
  const text = String(raw).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (!text.trim()) return [];
  const lines = text.split('\n');
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines.map(line => line.trim());
}
function parseNumericCell(raw) {
  const text = String(raw ?? '').trim().replace(/,/g, '');
  if (!text) return NaN;
  const num = Number(text);
  return Number.isFinite(num) ? num : NaN;
}
function convertUnitValue(key, rawValue, rawUnit, targetUnit) {
  if (!Number.isFinite(rawValue)) return NaN;
  const u = String(rawUnit ?? '').trim().toLowerCase().replace(/\s+/g, '');
  if (!u || u === targetUnit.toLowerCase()) {
    if (targetUnit === '%' && key === 'oxygenSaturation' && rawValue > 0 && rawValue <= 1) {
      return +(rawValue * 100).toFixed(4);
    }
    return targetUnit === 'count' ? Math.round(rawValue) : rawValue;
  }
  switch (targetUnit) {
    case 'count':
      if (['count', 'steps', '步', '层', '樓', 'flights', '次'].includes(u)) return Math.round(rawValue);
      return NaN;
    case 'kcal':
      if (['kcal', 'cal(food)', '大卡', '千卡'].includes(u) || rawUnit.trim() === 'Cal') return rawValue;
      if (u === 'cal') return +(rawValue / 1000).toFixed(4);
      if (u === 'kj') return +(rawValue / 4.184).toFixed(4);
      if (u === 'j') return +(rawValue / 4184).toFixed(6);
      return NaN;
    case 'min':
      if (['min', 'mins', 'minute', 'minutes', '分钟', '分鐘', '分'].includes(u)) return rawValue;
      if (['s', 'sec', 'secs', 'second', 'seconds', '秒'].includes(u)) return +(rawValue / 60).toFixed(4);
      if (['h', 'hr', 'hrs', 'hour', 'hours', '小时', '小時'].includes(u)) return +(rawValue * 60).toFixed(4);
      return NaN;
    case 'km':
      if (['km', 'kilometer', 'kilometers', '公里', '千米'].includes(u)) return rawValue;
      if (['m', 'meter', 'meters', '米'].includes(u)) return +(rawValue / 1000).toFixed(6);
      if (['mi', 'mile', 'miles', '英里'].includes(u)) return +(rawValue * 1.609344).toFixed(6);
      if (['yd', 'yards'].includes(u)) return +(rawValue * 0.0009144).toFixed(6);
      if (['ft', 'feet'].includes(u)) return +(rawValue * 0.0003048).toFixed(6);
      return NaN;
    case 'bpm':
      if (['bpm', 'count/min', 'beats/min', '次/分', '次/分钟', '次/分鐘'].includes(u)) return rawValue;
      return NaN;
    case 'breaths/min':
      if (['breaths/min', 'count/min', '次/分', '次/分钟', '次/分鐘', '呼吸/分'].includes(u)) return rawValue;
      return NaN;
    case 'ms':
      if (['ms', 'millisecond', 'milliseconds', '毫秒'].includes(u)) return rawValue;
      if (['s', 'sec', 'seconds', '秒'].includes(u)) return +(rawValue * 1000).toFixed(4);
      return NaN;
    case '%':
      if (['%', 'percent', '百分比'].includes(u)) {
        if (key === 'oxygenSaturation' && rawValue > 0 && rawValue <= 1) return +(rawValue * 100).toFixed(4);
        return rawValue;
      }
      if (['1', 'ratio', 'count'].includes(u) && rawValue >= 0 && rawValue <= 1) return +(rawValue * 100).toFixed(4);
      return NaN;
    case '°C':
      if (['°c', 'degc', '℃', 'c', '摄氏度', '攝氏度'].includes(u)) return rawValue;
      if (['°f', 'degf', '℉', 'f', '华氏度', '華氏度'].includes(u)) return +(((rawValue - 32) * 5) / 9).toFixed(4);
      return NaN;
    case 'mL/kg/min':
      if (['ml/kg/min', 'ml/(kg·min)', 'ml/min·kg', 'ml/min/kg', 'ml/(kg*min)', 'ml/kg·min'].includes(u)) return rawValue;
      return NaN;
    case 'm/s':
      if (['m/s', '米/秒'].includes(u)) return rawValue;
      if (['km/h', 'km/hr', 'kph', '公里/小时', '千米/小时'].includes(u)) return +(rawValue / 3.6).toFixed(6);
      if (['mi/h', 'mi/hr', 'mph'].includes(u)) return +(rawValue * 0.44704).toFixed(6);
      return NaN;
    case 'm':
      if (['m', 'meter', 'meters', '米'].includes(u)) return rawValue;
      if (['cm', '厘米', '公分'].includes(u)) return +(rawValue / 100).toFixed(6);
      if (['mm', '毫米'].includes(u)) return +(rawValue / 1000).toFixed(6);
      if (['in', 'inch', 'inches', '英寸'].includes(u)) return +(rawValue * 0.0254).toFixed(6);
      if (['ft', 'feet', '英尺'].includes(u)) return +(rawValue * 0.3048).toFixed(6);
      return NaN;
    case 'cm':
      if (['cm', '厘米', '公分'].includes(u)) return rawValue;
      if (['m', '米'].includes(u)) return +(rawValue * 100).toFixed(4);
      if (['mm', '毫米'].includes(u)) return +(rawValue / 10).toFixed(4);
      if (['in', 'inch', 'inches', '英寸'].includes(u)) return +(rawValue * 2.54).toFixed(4);
      return NaN;
    case 'W':
      if (['w', 'watt', 'watts', '瓦', '瓦特'].includes(u)) return rawValue;
      if (['kw'].includes(u)) return +(rawValue * 1000).toFixed(4);
      return NaN;
    default:
      return NaN;
  }
}
function matchWatchSource(source, watchSource) {
  if (!source) return false;
  if (watchSource === '*' || watchSource.toLowerCase() === 'all') return true;
  return source.toLowerCase().includes(watchSource.toLowerCase());
}
function selectPrimarySource(rows) {
  if (rows.length <= 1) return rows;
  const counts = new Map();
  for (const row of rows) counts.set(row.source, (counts.get(row.source) || 0) + 1);
  if (counts.size <= 1) return rows;
  const [primary] = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
  return rows.filter(row => row.source === primary);
}
function optionalArray(value, field) {
  if (value == null) return [];
  if (!Array.isArray(value)) fail(`${field} 必须是数组`);
  return value;
}
function uniqueRows(rows, identity) {
  const seen = new Set();
  return rows.filter(row => {
    const key = identity(row);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
function oneSource(rows, field) {
  if (new Set(rows.map(row => row.source)).size > 1) fail(`${field} 不能混用多个来源`);
  return rows;
}

function inRange(value, min, max) {
  return Number.isFinite(value) && value >= min && value <= max;
}
function checkDayStart(start, day, formatter, field) {
  if (localStamp(start, formatter).slice(0, 10) !== day) fail(`${field} 开始时间不属于目标日期`);
}

export function normalizeWatchDay(input) {
  if (!isRecord(input)) fail('健康数据必须是对象');
  if (input.schemaVersion !== 1) fail('不支持的健康数据版本');
  if (!validDay(input.date)) fail('日期格式无效');
  const formatter = buildTimeZoneFormatter(input.timeZone);
  parseInstant(input.collectedAt, 'collectedAt');
  const { date } = input;
  const metricsInput = input.metrics == null ? {} : input.metrics;
  if (!isRecord(metricsInput)) fail('metrics 必须是对象');
  const metrics = {};
  let count = 0;
  for (const [key, entry] of Object.entries(metricsInput)) {
    if (!Object.hasOwn(WATCH_METRICS, key)) fail(`不支持的指标 ${key}`);
    const definition = WATCH_METRICS[key];
    if (entry == null) continue;
    if (!isRecord(entry) || entry.unit !== definition.unit) fail(`${key} 单位必须为 ${definition.unit}`);
    const samples = optionalArray(entry.samples, `${key}.samples`);
    if (!samples.length) continue;
    count += samples.length;
    if (count > MAX_SAMPLES) fail('样本数量超过上限');
    const normalized = samples.map((row, index) => {
      const field = `${key}.samples[${index}]`;
      const { start } = interval(row, field, true);
      checkDayStart(start, date, formatter, field);
      if (!inRange(row.value, definition.min, definition.max)) fail(`${field}.value 超出合理范围`);
      if (definition.unit === 'count' && !Number.isInteger(row.value)) fail(`${field}.value 必须是整数`);
      return { start: row.start, end: row.end, value: row.value, source: sampleLabel(row.source, `${field}.source`) };
    });
    metrics[key] = {
      unit: definition.unit,
      samples: oneSource(uniqueRows(normalized, row => JSON.stringify([
        Date.parse(row.start), Date.parse(row.end), row.value, row.source
      ])), key)
    };
  }
  const sleepInput = optionalArray(input.sleep, 'sleep');
  const workoutsInput = optionalArray(input.workouts, 'workouts');
  count += sleepInput.length + workoutsInput.length;
  if (count > MAX_SAMPLES) fail('样本数量超过上限');
  const sleepStart = `${priorDay(date)}T18:00:00.000`;
  const sleepEnd = `${date}T18:00:00.000`;
  const sleep = oneSource(uniqueRows(sleepInput.map((row, index) => {
    const field = `sleep[${index}]`;
    const { start, end } = interval(row, field);
    if (localStamp(start, formatter) < sleepStart || localStamp(end, formatter) > sleepEnd) fail(`${field} 超出睡眠采集窗口`);
    if (!SLEEP_STAGES.has(row.stage)) fail(`${field}.stage 无效`);
    return { start: row.start, end: row.end, stage: row.stage, source: sampleLabel(row.source, `${field}.source`) };
  }), row => JSON.stringify([Date.parse(row.start), Date.parse(row.end), row.stage, row.source])), 'sleep');
  const workouts = oneSource(uniqueRows(workoutsInput.map((row, index) => {
    const field = `workouts[${index}]`;
    const { start, end } = interval(row, field);
    checkDayStart(start, date, formatter, field);
    const result = {
      start: row.start, end: row.end,
      type: sampleLabel(row.type, `${field}.type`),
      source: sampleLabel(row.source, `${field}.source`)
    };
    for (const key of ['durationMin', 'distanceKm', 'activeEnergyKcal']) {
      if (row[key] == null) continue;
      if (!inRange(row[key], 0, Number.MAX_SAFE_INTEGER)) {
        fail(`${field}.${key} 超出合理范围`);
      }
      result[key] = row[key];
    }
    if (result.durationMin !== undefined && result.durationMin > (end - start) / 60000 + 1) fail(`${field}.durationMin 超过运动时长`);
    return result;
  }), row => JSON.stringify([Date.parse(row.start), Date.parse(row.end), row.type, row.source,
    row.durationMin, row.distanceKm, row.activeEnergyKcal])), 'workouts');
  if (!Object.keys(metrics).length && !sleep.length && !workouts.length) fail('至少需要一个健康样本');
  return { schemaVersion: 1, date, timeZone: input.timeZone, collectedAt: input.collectedAt, metrics, sleep, workouts };
}

const MAX_SHORTCUT_RAW_ROWS = 120000;

export function normalizeShortcutWatchDay(input) {
  if (!isRecord(input)) fail('健康数据必须是对象');
  if (Number(input.schemaVersion) !== 1) fail('不支持的健康数据版本');
  const date = typeof input.date === 'string' ? input.date.trim() : '';
  if (!validDay(date)) fail('日期格式无效');
  const timeZone = typeof input.timeZone === 'string' ? input.timeZone.trim() : '';
  const formatter = buildTimeZoneFormatter(timeZone);
  const collectedAt = typeof input.collectedAt === 'string' ? input.collectedAt.trim() : '';
  parseInstant(collectedAt, 'collectedAt');

  const rawWatchSource = typeof input.watchSource === 'string' ? input.watchSource.trim() : '';
  if (rawWatchSource.length > 120 || /[\x00-\x1f\x7f]/.test(rawWatchSource)) fail('watchSource 格式无效');
  const watchSource = rawWatchSource || 'Watch';

  const rawMetrics = input.rawMetrics == null ? {} : input.rawMetrics;
  if (!isRecord(rawMetrics)) fail('rawMetrics 必须是对象');

  const fallbackSourceCounts = new Map();
  const collectFallbackSources = rawSources => {
    for (const src of splitColumn(rawSources)) {
      if (!src || src.length > 120 || /[\x00-\x1f\x7f]/.test(src)) continue;
      if (!matchWatchSource(src, watchSource)) continue;
      fallbackSourceCounts.set(src, (fallbackSourceCounts.get(src) || 0) + 1);
    }
  };
  for (const block of Object.values(rawMetrics)) {
    if (!isRecord(block)) continue;
    const groupedFlag = typeof block.grouped === 'string' ? block.grouped.trim().toLowerCase() : '';
    if (groupedFlag) continue;
    collectFallbackSources(block.sources);
  }
  if (isRecord(input.rawSleep)) {
    collectFallbackSources(input.rawSleep.sources);
  }
  const fallbackWatchSource = fallbackSourceCounts.size
    ? [...fallbackSourceCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0]
    : 'Apple Health (Watch)';

  let rawRowsSeen = 0;
  const metrics = {};
  for (const [key, block] of Object.entries(rawMetrics)) {
    if (!Object.hasOwn(WATCH_METRICS, key)) fail(`不支持的指标 ${key}`);
    if (block == null) continue;
    if (!isRecord(block)) fail(`rawMetrics.${key} 必须是对象`);
    const grouped = typeof block.grouped === 'string' ? block.grouped.trim().toLowerCase() : '';
    if (grouped && grouped !== 'hour') fail(`rawMetrics.${key}.grouped 不支持`);
    if (grouped === 'hour' && !WATCH_METRICS[key].additive) fail(`rawMetrics.${key} 不支持按小时聚合上报`);
    const starts = splitColumn(block.starts);
    const values = splitColumn(block.values);
    if (!starts.length || !values.length) continue;
    const ends = splitColumn(block.ends);
    const units = splitColumn(block.units);
    const sources = splitColumn(block.sources);
    if (starts.length !== values.length) fail(`rawMetrics.${key} 列长度不一致`);
    if (ends.length && ends.length !== starts.length) fail(`rawMetrics.${key} 结束时间列长度不一致`);
    if (units.length > 1 && units.length !== starts.length) fail(`rawMetrics.${key} 单位列长度不一致`);
    if (grouped !== 'hour') {
      if (!sources.length) continue;
      if (sources.length > 1 && sources.length !== starts.length) fail(`rawMetrics.${key} 来源列长度不一致`);
    } else if (sources.length > starts.length) {
      fail(`rawMetrics.${key} 来源列长度不一致`);
    }

    rawRowsSeen += starts.length;
    if (rawRowsSeen > MAX_SHORTCUT_RAW_ROWS) fail('原始样本数量超过上限');

    const definition = WATCH_METRICS[key];
    const matched = [];
    for (let i = 0; i < starts.length; i++) {
      const startStr = starts[i];
      const endStr = ends.length ? ends[i] : startStr;
      if (!ISO_RE.test(startStr) || !ISO_RE.test(endStr)) continue;
      const startMs = Date.parse(startStr);
      const endMs = Date.parse(endStr);
      if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) continue;
      if (localStamp(startMs, formatter).slice(0, 10) !== date) continue;

      let source;
      if (grouped === 'hour') {
        const rawSource = sources.length === 1 ? sources[0] : (sources[i] ?? '');
        const validRowSource = rawSource && rawSource.length <= 120 && !/[\x00-\x1f\x7f]/.test(rawSource)
          && matchWatchSource(rawSource, watchSource);
        source = validRowSource ? rawSource : fallbackWatchSource;
      } else {
        source = sources.length === 1 ? sources[0] : sources[i];
        if (!source || source.length > 120 || /[\x00-\x1f\x7f]/.test(source)) continue;
        if (!matchWatchSource(source, watchSource)) continue;
      }

      const rawNum = parseNumericCell(values[i]);
      const unitStr = units.length === 1 ? units[0] : (units[i] ?? '');
      const converted = convertUnitValue(key, rawNum, unitStr, definition.unit);
      if (!inRange(converted, definition.min, definition.max)) continue;
      matched.push({ start: startStr, end: endStr, value: converted, source });
    }
    const filtered = selectPrimarySource(matched);
    if (filtered.length) {
      metrics[key] = { unit: definition.unit, samples: filtered };
    }
  }

  let sleep = [];
  if (input.rawSleep != null) {
    if (!isRecord(input.rawSleep)) fail('rawSleep 必须是对象');
    const starts = splitColumn(input.rawSleep.starts);
    const ends = splitColumn(input.rawSleep.ends);
    const values = splitColumn(input.rawSleep.values);
    const sources = splitColumn(input.rawSleep.sources);
    if (starts.length && ends.length && values.length && sources.length) {
      if (starts.length !== ends.length || starts.length !== values.length) fail('rawSleep 列长度不一致');
      if (sources.length > 1 && sources.length !== starts.length) fail('rawSleep 来源列长度不一致');
      rawRowsSeen += starts.length;
      if (rawRowsSeen > MAX_SHORTCUT_RAW_ROWS) fail('原始样本数量超过上限');

      const winStartMs = localWallTimeToEpoch(priorDay(date), 18, formatter);
      const winEndMs = localWallTimeToEpoch(date, 18, formatter);
      const matchedSleep = [];
      for (let i = 0; i < starts.length; i++) {
        const startStr = starts[i];
        const endStr = ends[i];
        if (!ISO_RE.test(startStr) || !ISO_RE.test(endStr)) continue;
        const startMs = Date.parse(startStr);
        const endMs = Date.parse(endStr);
        if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) continue;
        if (endMs <= winStartMs || startMs >= winEndMs) continue;

        const source = sources.length === 1 ? sources[0] : sources[i];
        if (!source || source.length > 120 || /[\x00-\x1f\x7f]/.test(source)) continue;
        if (!matchWatchSource(source, watchSource)) continue;

        const stage = mapSleepStage(values[i]);
        if (!stage) continue;

        const clippedStart = Math.max(startMs, winStartMs);
        const clippedEnd = Math.min(endMs, winEndMs);
        if (clippedEnd <= clippedStart) continue;
        matchedSleep.push({
          start: clippedStart === startMs ? startStr : new Date(clippedStart).toISOString(),
          end: clippedEnd === endMs ? endStr : new Date(clippedEnd).toISOString(),
          stage,
          source
        });
      }
      sleep = selectPrimarySource(matchedSleep);
    }
  }

  return normalizeWatchDay({
    schemaVersion: 1,
    date,
    timeZone,
    collectedAt,
    metrics,
    sleep,
    workouts: []
  });
}

export function normalizeWatchDayPayload(input) {
  if (isRecord(input) && input.format === 'shortcut-columns') {
    return normalizeShortcutWatchDay(input);
  }
  return normalizeWatchDay(input);
}

function unionMinutes(rows) {
  if (!rows.length) return 0;
  const intervals = rows.map(row => [Date.parse(row.start), Date.parse(row.end)]).sort((a, b) => a[0] - b[0]);
  let total = 0;
  let [start, end] = intervals[0];
  for (let i = 1; i < intervals.length; i++) {
    const [nextStart, nextEnd] = intervals[i];
    if (nextStart > end) { total += end - start; [start, end] = [nextStart, nextEnd]; }
    else end = Math.max(end, nextEnd);
  }
  return Number(((total + end - start) / 60000).toFixed(3));
}

export function summarizeWatchDay(validPayload) {
  const metrics = {};
  for (const [key, entry] of Object.entries(validPayload.metrics)) {
    const samples = entry.samples;
    if (!samples.length) continue;
    const values = samples.map(row => row.value);
    const sum = values.reduce((a, b) => a + b, 0);
    const latest = samples.reduce((a, b) => Date.parse(a.end) >= Date.parse(b.end) ? a : b);
    metrics[key] = {
      unit: entry.unit, source: samples[0].source, count: samples.length,
      min: Math.min(...values), max: Math.max(...values),
      avg: +(sum / samples.length).toFixed(3), latest: latest.value
    };
    if (WATCH_METRICS[key].additive) metrics[key].sum = +sum.toFixed(3);
  }
  const stages = {};
  for (const stage of SLEEP_STAGES) {
    const rows = validPayload.sleep.filter(row => row.stage === stage);
    if (rows.length) stages[stage] = unionMinutes(rows);
  }
  const asleep = validPayload.sleep.filter(row => row.stage !== 'awake' && row.stage !== 'inBed');
  const workouts = validPayload.workouts;
  const complete = key => workouts.every(row => row[key] !== undefined);
  return {
    metrics,
    sleep: validPayload.sleep.length ? {
      source: validPayload.sleep[0].source, segmentCount: validPayload.sleep.length,
      stageMinutes: stages, totalAsleepMin: asleep.length ? unionMinutes(asleep) : null
    } : null,
    workouts: workouts.length ? {
      source: workouts[0].source, count: workouts.length,
      totalDurationMin: complete('durationMin')
        ? +workouts.reduce((sum, row) => sum + row.durationMin, 0).toFixed(3) : null,
      totalDistanceKm: complete('distanceKm')
        ? +workouts.reduce((sum, row) => sum + row.distanceKm, 0).toFixed(3) : null,
      totalActiveEnergyKcal: complete('activeEnergyKcal')
        ? +workouts.reduce((sum, row) => sum + row.activeEnergyKcal, 0).toFixed(3) : null
    } : null
  };
}
