import { priorDay, summarizeWatchDay } from './watch-day.mjs';

const ASLEEP_STAGES = new Set(['asleepCore', 'asleepDeep', 'asleepREM', 'asleepUnspecified']);
const ADVICE_TOPICS = new Set(['oxygen', 'sleep', 'activity', 'recovery']);

function numeric(value) {
  return Number.isFinite(value) ? +value.toFixed(2) : null;
}

function unionMinutes(samples) {
  const intervals = samples.map(row => [row.start, row.end]).sort((a, b) => a[0] - b[0]);
  let duration = 0;
  let lastEnd = -Infinity;
  for (const [start, end] of intervals) {
    duration += Math.max(0, end - Math.max(start, lastEnd));
    lastEnd = Math.max(lastEnd, end);
  }
  return +(duration / 60_000).toFixed(1);
}

function privateSummary(day) {
  if (!day) return null;
  const summary = summarizeWatchDay(day);
  const withoutSource = ({ source, ...values }) => values;
  return {
    metrics: Object.fromEntries(Object.entries(summary.metrics).map(([key, entry]) => [key, withoutSource(entry)])),
    sleep: summary.sleep && withoutSource(summary.sleep),
    workouts: summary.workouts && withoutSource(summary.workouts)
  };
}

function mainSleep(day) {
  const samples = day.sleep.filter(row => ASLEEP_STAGES.has(row.stage))
    .map(row => ({ start: Date.parse(row.start), end: Date.parse(row.end), stage: row.stage }))
    .filter(row => Number.isFinite(row.start) && Number.isFinite(row.end) && row.end > row.start)
    .sort((a, b) => a.start - b.start);
  if (!samples.length) return null;

  const groups = [];
  for (const sample of samples) {
    const current = groups.at(-1);
    if (current && sample.start - current.end <= 60 * 60_000) {
      current.end = Math.max(current.end, sample.end);
      current.samples.push(sample);
    } else {
      groups.push({ start: sample.start, end: sample.end, samples: [sample] });
    }
  }

  // A previous night's sleep and a daytime nap can both belong to a single day.
  const calendar = new Intl.DateTimeFormat('en-CA', {
    timeZone: day.timeZone, year: 'numeric', month: '2-digit', day: '2-digit'
  });
  const candidates = groups.filter(group => calendar.format(group.end) === day.date);
  if (!candidates.length) return null;
  const longest = candidates.map(group => ({ ...group, totalAsleepMin: unionMinutes(group.samples) }))
    .sort((a, b) => b.totalAsleepMin - a.totalAsleepMin)[0];
  const stageMinutes = {};
  for (const stage of ASLEEP_STAGES) {
    const stageSamples = longest.samples.filter(row => row.stage === stage);
    if (stageSamples.length) stageMinutes[stage] = unionMinutes(stageSamples);
  }
  const awakeSamples = day.sleep.filter(row => row.stage === 'awake')
    .map(row => ({ start: Math.max(longest.start, Date.parse(row.start)), end: Math.min(longest.end, Date.parse(row.end)) }))
    .filter(row => row.end > row.start);

  return {
    start: new Date(longest.start).toISOString(),
    end: new Date(longest.end).toISOString(),
    totalAsleepMin: longest.totalAsleepMin,
    stageMinutes,
    awakeMinutes: awakeSamples.length ? unionMinutes(awakeSamples) : null
  };
}

export function buildWatchDailyReport(day, previousDay = null) {
  if (!day?.date || !day?.timeZone || !day?.metrics || !Array.isArray(day.sleep)) {
    throw new Error('缺少有效的 Apple Watch 日数据');
  }
  const prior = previousDay?.date === priorDay(day.date) && previousDay.timeZone === day.timeZone ? previousDay : null;
  const sleepRange = mainSleep(day);
  const lowOxygen = (day.metrics.oxygenSaturation?.samples || [])
    .filter(row => Number.isFinite(row.value) && row.value < 94);
  const oxygenLowSamples = lowOxygen.sort((a, b) => a.value - b.value)
    .slice(0, 2)
    .map(row => ({ time: row.start, value: numeric(row.value) }));
  return {
    date: day.date,
    timeZone: day.timeZone,
    collectedAt: day.collectedAt,
    summary: privateSummary(day),
    previousSummary: privateSummary(prior),
    sleepRange,
    previousSleepRange: prior ? mainSleep(prior) : null,
    oxygenLowSamples,
    oxygenLowSampleCount: lowOxygen.length,
    singleWorkoutType: day.workouts.length === 1 ? day.workouts[0].type : null
  };
}

// The provider receives only short numeric aggregates. Raw samples, names,
// source/device labels, workout descriptions, dates and time zone stay local.
export function buildWatchAdvicePrompt(report) {
  const metrics = Object.fromEntries(Object.entries(report.summary.metrics).map(([key, entry]) => [key,
    { value: numeric(entry.sum ?? entry.avg), unit: entry.unit, count: entry.count,
      min: numeric(entry.min), max: numeric(entry.max) }]));
  const previousMetrics = Object.fromEntries(Object.entries(report.previousSummary?.metrics || {})
    .map(([key, entry]) => [key, numeric(entry.sum ?? entry.avg)]));
  const facts = {
    metrics,
    previousMetrics,
    sleepMinutes: report.sleepRange?.totalAsleepMin ?? null,
    previousSleepMinutes: report.previousSleepRange?.totalAsleepMin ?? null,
    awakeMinutes: report.sleepRange?.awakeMinutes ?? null,
    oxygenSamplesBelow94Percent: report.summary.metrics.oxygenSaturation ? report.oxygenLowSampleCount : null,
    workoutCount: report.summary.workouts?.count ?? null,
    workoutMinutes: numeric(report.summary.workouts?.totalDurationMin)
  };
  return {
    purpose: 'health_watch_daily_advice',
    maxTokens: 360,
    thinkingEnabled: false,
    messages: [
      { role: 'system', content: '你是健康数据解读助手。只依据给出的匿名 Apple Watch 日摘要，输出 JSON 对象 {"advice":[{"topic":"oxygen|sleep|activity|recovery","title":"...","text":"..."}]}。输出 1–3 条可执行、克制的简体中文建议。metrics 的 value 对可加总指标是总量，对其他指标是均值。没有数字的指标即缺失。title 不超过 18 字，text 不超过 76 字。不要诊断、开药、推断病因或给出未经数据支持的数值目标。两天数据不能判断长期趋势。手表血氧点测不能反映持续时间或用于诊断，低值可建议复核，持续或伴不适时咨询医生。不要提及未提供的数据。' },
      { role: 'user', content: JSON.stringify(facts) }
    ]
  };
}

export function normalizeWatchAdvice(raw) {
  const text = String(raw || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  let parsed;
  try { parsed = JSON.parse(text); } catch { return null; }
  if (!Array.isArray(parsed?.advice) || parsed.advice.length < 1 || parsed.advice.length > 3) return null;
  const advice = [];
  for (const item of parsed.advice) {
    if (!item || typeof item.title !== 'string' || typeof item.text !== 'string') return null;
    const topic = item.topic;
    const title = item.title.trim().replace(/\s+/g, ' ');
    const body = item.text.trim().replace(/\s+/g, ' ');
    if (!ADVICE_TOPICS.has(topic) || title.length < 2 || title.length > 18 || body.length < 8 || body.length > 76 ||
      /[\x00-\x1f\x7f<>]/.test(title + body) || /https?:|www\.|\b(?:QQ|token|Bearer)\b/i.test(title + body)) return null;
    advice.push({ topic, title, text: body });
  }
  return advice;
}

export function fallbackWatchAdvice(report) {
  const advice = [];
  if (report.oxygenLowSamples.length) {
    advice.push({ topic: 'oxygen', title: '留意后续血氧读数', text: '手表点测无法判断低值持续多久。若接下来仍反复出现低值，可复测并咨询医生。' });
  }
  if (report.sleepRange) {
    advice.push({ topic: 'sleep', title: '保持规律的睡眠时间', text: '记录接下来几晚的入睡、起床时间和白天精神状态，再一起观察变化。' });
  }
  if (report.summary.metrics.stepCount || report.summary.metrics.appleExerciseTime) {
    advice.push({ topic: 'activity', title: '按体感安排活动', text: '今天可按精神和体力状态安排轻松活动，结合更多天的记录再调整运动量。' });
  }
  if (!advice.length) {
    advice.push({ topic: 'recovery', title: '继续积累观察记录', text: '结合接下来几天的手表记录和自己的感受，观察这些指标是否偏离平时的范围。' });
  }
  return advice.slice(0, 3);
}
