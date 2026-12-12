import { readFileSync } from 'node:fs';
import { escapeHtml } from '../card-renderer.mjs';
import { priorDay } from './watch-day.mjs';

const WIDTH = 1080;
const CSS = readFileSync(new URL('./watch-report.css', import.meta.url), 'utf8');

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function numeric(value, digits = 0) {
  const number = finite(value);
  return number === null ? '—' : number.toLocaleString('en-US', { maximumFractionDigits: digits, minimumFractionDigits: digits });
}

function metric(summary, key, field, digits = 0, suffix = '') {
  const value = summary?.metrics?.[key]?.[field];
  return finite(value) === null ? '—' : `${numeric(value, digits)}${suffix}`;
}

function minutes(value) {
  return finite(value) === null ? '—' : `${Math.round(value)} 分钟`;
}

function dayLabel(day) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day || '');
  return match ? `${Number(match[2])} 月 ${Number(match[3])} 日` : '—';
}

function dayInZone(value, zone) {
  if (!value || !Number.isFinite(Date.parse(value))) return '';
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(value));
  } catch { return ''; }
}

function localTime(value, zone) {
  if (!value || !Number.isFinite(Date.parse(value))) return '—';
  try {
    return new Intl.DateTimeFormat('zh-CN', { timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(value));
  } catch {
    return '—';
  }
}

function renderAdvice(advice) {
  const labels = { oxygen: '血氧', sleep: '睡眠', activity: '活动', recovery: '恢复' };
  const topic = labels[advice.topic] || '建议';
  const palette = advice.topic === 'oxygen' ? 'alert' : advice.topic === 'sleep' ? 'rest' : '';
  return `<article class="advice-entry ${palette}"><span class="topic">${topic}</span><div><h3>${escapeHtml(String(advice.title || '').slice(0, 60))}</h3><p>${escapeHtml(String(advice.text || '').slice(0, 240))}</p></div></article>`;
}

export function buildWatchReportCardHtml({ report, advice = [], adviceSource = 'model' } = {}) {
  if (!report?.date || !report?.summary) throw new Error('健康日报需要日期和摘要');
  const { date, timeZone, collectedAt, summary, previousSummary, sleepRange, oxygenLowSamples } = report;
  const stages = sleepRange?.stageMinutes || {};
  const totalSleep = finite(sleepRange?.totalAsleepMin);
  const totalHours = totalSleep === null ? null : Math.floor(Math.round(totalSleep) / 60);
  const remainingMinutes = totalSleep === null ? null : Math.round(totalSleep) % 60;
  const stageEntries = [
    ['核心', 'asleepCore', '#7fb8da'], ['深睡', 'asleepDeep', '#356b98'],
    ['REM', 'asleepREM', '#a599d6'], ['未分期', 'asleepUnspecified', '#abbabd']
  ].filter(([, key]) => finite(stages[key]) !== null && stages[key] > 0);
  const stageTotal = stageEntries.reduce((sum, [, key]) => sum + stages[key], 0);
  const sleepValue = totalSleep === null ? '<span class="empty">暂无记录</span>' : `${totalHours}<small>小时</small>${String(remainingMinutes).padStart(2, '0')}<small>分</small>`;
  const sleepTime = sleepRange?.start && sleepRange?.end
    ? `${localTime(sleepRange.start, timeZone)}–${localTime(sleepRange.end, timeZone)}` : '未提供睡眠时段';
  const awake = finite(sleepRange?.awakeMinutes) === null ? '' : `　·　清醒 ${minutes(sleepRange.awakeMinutes)}`;
  const stageBar = stageTotal > 0 ? `<div class="stages" aria-hidden="true">${stageEntries.map(([, key, color]) => `<i style="flex:${stages[key]};background:${color}"></i>`).join('')}</div>` : '';
  const stageKey = stageEntries.length ? `<div class="stage-key">${stageEntries.map(([label, key, color]) => `<span><i class="key-dot" style="background:${color}"></i>${label} ${Math.round(stages[key])} 分</span>`).join('')}</div>` : '';
  const oxygen = oxygenLowSamples.map(item => `<div>
    <strong>${numeric(item.value, Number.isInteger(item.value) ? 0 : 1)}<small>%</small></strong>
    <time>${escapeHtml(localTime(item.time, timeZone))}</time></div>`).join('');
  const oxygenHtml = oxygen ? `<section class="panel oxygen"><h2>血氧点测 · 值得复核</h2>
    <div class="oxygen-readings">${oxygen}</div><p>点测无法判断低值持续了多久。</p></section>`
    : `<section class="panel oxygen quiet"><h2>当日血氧</h2>
      <p>${metric(summary, 'oxygenSaturation', 'avg', 1, '%')}<br><small>平均读数</small></p></section>`;
  const rows = [
    ['步数', 'stepCount', 'sum', 0, ' 步'],
    ['锻炼时间', 'appleExerciseTime', 'sum', 0, ' 分钟'],
    ['活动消耗', 'activeEnergyBurned', 'sum', 0, ' 千卡'],
    ['静息心率', 'restingHeartRate', 'avg', 0, ' 次/分'],
    ['平均 HRV（SDNN）', 'heartRateVariabilitySDNN', 'avg', 1, ' ms'],
    ['平均心率', 'heartRate', 'avg', 0, ' 次/分'],
    ['呼吸频率', 'respiratoryRate', 'avg', 1, ' 次/分'],
    ['步行和跑步距离', 'distanceWalkingRunning', 'sum', 2, ' 公里'],
    ['睡眠腕温', 'appleSleepingWristTemperature', 'avg', 1, ' °C'],
    ['站立时间', 'appleStandTime', 'sum', 0, ' 分钟'],
    ['步行平均心率', 'walkingHeartRateAverage', 'avg', 0, ' 次/分'],
    ['静息消耗', 'basalEnergyBurned', 'sum', 0, ' 千卡'],
    ['爬楼层数', 'flightsClimbed', 'sum', 0, ' 层'],
    ['心肺适能', 'vo2Max', 'avg', 1, ' mL/kg/min'],
    ['一分钟心率恢复', 'heartRateRecoveryOneMinute', 'avg', 0, ' 次/分'],
    ['平均血氧', 'oxygenSaturation', 'avg', 1, '%'],
    ['步行速度', 'walkingSpeed', 'avg', 2, ' m/s'],
    ['步长', 'walkingStepLength', 'avg', 2, ' m'],
    ['步态不对称', 'walkingAsymmetryPercentage', 'avg', 1, '%'],
    ['双脚支撑时间比例', 'walkingDoubleSupportPercentage', 'avg', 1, '%'],
    ['步行稳定性', 'appleWalkingSteadiness', 'avg', 1, '%'],
    ['跑步速度', 'runningSpeed', 'avg', 2, ' m/s'],
    ['跑步功率', 'runningPower', 'avg', 0, ' W'],
    ['跑步步幅', 'runningStrideLength', 'avg', 2, ' m'],
    ['垂直振幅', 'runningVerticalOscillation', 'avg', 1, ' cm'],
    ['触地时间', 'runningGroundContactTime', 'avg', 0, ' ms']
  ].filter(([, key]) => summary.metrics[key]).slice(0, 5);
  const comparison = rows.map(([label, key, field, digits, unit]) => {
    const current = metric(summary, key, field, digits, unit);
    const previous = previousSummary ? metric(previousSummary, key, field, digits, unit) : '—';
    return `<tr><th scope="row">${label}</th><td>${escapeHtml(current)}</td><td>${escapeHtml(previous)}</td></tr>`;
  }).join('');
  const previousDay = priorDay(date);
  const workout = summary.workouts;
  const type = report.singleWorkoutType === 'Cycling' ? '骑行' : '锻炼';
  const ride = workout?.count ? `<p class="ride"><b>${type} ${numeric(workout.count)} 次</b>${finite(workout.totalDistanceKm) !== null ? `　${numeric(workout.totalDistanceKm, 2)} 公里` : ''}${finite(workout.totalDurationMin) !== null ? ` · ${minutes(workout.totalDurationMin)}` : ''}</p>` : '';
  const safeAdvice = Array.isArray(advice) ? advice.filter(item => item && (item.title || item.text)).slice(0, 3) : [];
  const adviceHtml = safeAdvice.length ? safeAdvice.map(renderAdvice).join('') : '<p class="no-advice">今天暂无个性化建议。</p>';
  const adviceHeading = adviceSource === 'local' ? '本地参考建议' : '今天的建议';
  // The renderer uses a fixed viewport. Reserve full CJK lines at mobile poster size.
  const adviceHeight = safeAdvice.reduce((sum, item) =>
    sum + 100 + 46 * Math.max(1, Math.ceil(item.text.length / 24)), 0);
  const height = 1220 + adviceHeight - (5 - rows.length) * 47;
  const html = `<!doctype html>
<html lang="zh-CN"><head>
  <meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
  <title>健康日报</title><style>${CSS}\n.report{min-height:${height}px}</style>
</head><body>
  <main class="report">
    <header class="heading">
      <div><p class="brand">群屿 · 健康饮食管家</p><h1>昨日健康分析</h1></div>
      <div class="report-date"><time>${escapeHtml(dayLabel(date))}</time><span>Apple Watch</span></div>
    </header>
    <div class="snapshot">
      <section class="panel sleep">
        <h2>主要睡眠</h2><p class="sleep-value">${sleepValue}</p>
        <p class="sleep-detail">${escapeHtml(sleepTime)}${escapeHtml(awake)}</p>${stageBar}${stageKey}
      </section>
      ${oxygenHtml}
    </div>
    <section class="panel advice"><h2>${adviceHeading}</h2><div class="advice-list">${adviceHtml}</div></section>
    <section class="panel details">
      <div class="details-heading"><h2>活动与恢复</h2><p>${previousSummary ? '与前一日对比' : '前一日暂无记录'}</p></div>
      ${comparison ? `<table><thead><tr><th>指标</th><th>${escapeHtml(dayLabel(date))}</th>
        <th>${escapeHtml(dayLabel(previousDay))}</th></tr></thead><tbody>${comparison}</tbody></table>` : ''}
      ${ride || (!comparison ? '<p>当日没有活动或恢复记录。</p>' : '')}
    </section>
    <footer>
      <span>日期按 ${escapeHtml(timeZone)} 统计</span>
      <span>${escapeHtml(dayLabel(dayInZone(collectedAt, timeZone)))} ${escapeHtml(localTime(collectedAt, timeZone))} 采集</span>
    </footer>
  </main>
</body></html>`;
  return { html, width: WIDTH, height };
}
