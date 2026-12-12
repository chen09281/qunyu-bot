import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeWatchDay, normalizeShortcutWatchDay, normalizeWatchDayPayload, summarizeWatchDay } from '../src/health-planner/watch-day.mjs';

const base = () => ({ schemaVersion: 1, date: '2026-11-26', timeZone: 'Asia/Shanghai', collectedAt: '2026-11-26T23:00:00+08:00' });
const sample = (value = 100) => ({ start: '2026-11-26T08:00:00+08:00', end: '2026-11-26T09:00:00+08:00', value, source: 'Apple Watch' });

test('规范化有效样本、去重并按指标汇总', () => {
  const payload = normalizeWatchDay({ ...base(), metrics: {
    stepCount: { unit: 'count', samples: [sample(), sample(), { ...sample(200), start: '2026-11-26T09:00:00+08:00', end: '2026-11-26T10:00:00+08:00' }] },
    heartRate: { unit: 'bpm', samples: [sample(80)] },
    activeEnergyBurned: null,
    basalEnergyBurned: { unit: 'kcal', samples: [] }
  }, sleep: null });
  assert.equal(payload.metrics.stepCount.samples.length, 2);
  assert.deepEqual(payload.sleep, []);
  assert.deepEqual(payload.workouts, []);
  assert.equal(Object.hasOwn(payload.metrics, 'basalEnergyBurned'), false);
  assert.deepEqual(summarizeWatchDay(payload).metrics.stepCount, { unit: 'count', source: 'Apple Watch', count: 2, min: 100, max: 200, avg: 150, latest: 200, sum: 300 });
  assert.equal(summarizeWatchDay(payload).sleep, null);
  assert.equal(summarizeWatchDay(payload).workouts, null);
});

test('拒绝无样本、无效时间与值、单位和未知指标', () => {
  assert.throws(() => normalizeWatchDay(base()), /至少需要/);
  assert.throws(() => normalizeWatchDay({ ...base(), date: '2026-02-30', metrics: { stepCount: { unit: 'count', samples: [sample()] } } }), /日期/);
  assert.throws(() => normalizeWatchDay({ ...base(), timeZone: 'Not/AZone', metrics: { stepCount: { unit: 'count', samples: [sample()] } } }), /时区/);
  assert.throws(() => normalizeWatchDay({ ...base(), collectedAt: '2026-11-26T23:00:00', metrics: { stepCount: { unit: 'count', samples: [sample()] } } }), /ISO/);
  assert.throws(() => normalizeWatchDay({ ...base(), metrics: { stepCount: { unit: 'kcal', samples: [sample()] } } }), /单位/);
  assert.throws(() => normalizeWatchDay({ ...base(), metrics: { madeUp: { unit: 'count', samples: [sample()] } } }), /不支持/);
  assert.throws(() => normalizeWatchDay({ ...base(), metrics: { stepCount: { unit: 'count', samples: [sample(1.5)] } } }), /整数/);
  assert.throws(() => normalizeWatchDay({ ...base(), metrics: { heartRate: { unit: 'bpm', samples: [sample(Infinity)] } } }), /合理范围/);
  assert.throws(() => normalizeWatchDay({ ...base(), metrics: { stepCount: { unit: 'count', samples: [{ ...sample(), start: '2026-11-25T23:00:00+08:00' }] } } }), /目标日期/);
});

test('跨夏令时的睡眠窗使用当地日期，并按分段并集计时', () => {
  const payload = normalizeWatchDay({
    schemaVersion: 1, date: '2026-11-01', timeZone: 'America/New_York', collectedAt: '2026-11-01T20:00:00-05:00',
    sleep: [
      { start: '2026-10-31T22:00:00-04:00', end: '2026-11-01T02:00:00-05:00', stage: 'asleepCore', source: 'Watch' },
      { start: '2026-11-01T01:00:00-05:00', end: '2026-11-01T03:00:00-05:00', stage: 'asleepCore', source: 'Watch' },
      { start: '2026-11-01T03:00:00-05:00', end: '2026-11-01T03:30:00-05:00', stage: 'awake', source: 'Watch' },
      { start: '2026-11-01T03:30:00-05:00', end: '2026-11-01T04:00:00-05:00', stage: 'asleepREM', source: 'Watch' }
    ]
  });
  const summary = summarizeWatchDay(payload);
  assert.equal(summary.sleep.stageMinutes.asleepCore, 360);
  assert.equal(summary.sleep.totalAsleepMin, 390);
  assert.equal(summary.sleep.stageMinutes.awake, 30);
  assert.throws(() => normalizeWatchDay({ ...payload, sleep: [{ ...payload.sleep[0], start: '2026-10-31T17:59:00-04:00' }] }), /采集窗口/);
});

test('运动样本校验、去重、汇总', () => {
  const workout = { start: '2026-11-26T07:00:00+08:00', end: '2026-11-26T08:00:00+08:00', type: 'running', source: 'Apple Watch', durationMin: 55, distanceKm: 10, activeEnergyKcal: 500 };
  const payload = normalizeWatchDay({ ...base(), workouts: [workout, workout] });
  assert.equal(payload.workouts.length, 1);
  assert.deepEqual(summarizeWatchDay(payload).workouts, { source: 'Apple Watch', count: 1, totalDurationMin: 55, totalDistanceKm: 10, totalActiveEnergyKcal: 500 });
  assert.throws(() => normalizeWatchDay({ ...base(), workouts: [{ ...workout, durationMin: 90 }] }), /运动时长/);
});

test('接受 UTC 与跑姿扩展指标，按同一瞬间去重', () => {
  const first = { start: '2026-11-26T00:00:00Z', end: '2026-11-26T00:05:00Z', value: 280, source: 'Apple Watch' };
  const duplicate = { ...first, start: '2026-11-26T01:00:00+01:00', end: '2026-11-26T01:05:00+01:00' };
  const payload = normalizeWatchDay({ ...base(), timeZone: 'UTC', metrics: { runningPower: { unit: 'W', samples: [first, duplicate] } } });
  assert.equal(payload.metrics.runningPower.samples.length, 1);
  assert.equal(summarizeWatchDay(payload).metrics.runningPower.avg, 280);
  assert.throws(() => normalizeWatchDay({ ...base(), metrics: { appleSleepingWristTemperature: { unit: '°C', samples: [sample(-1)] } } }), /合理范围/);
});

test('接受瞬时指标及本地化运动类型，缺失运动量返回 null', () => {
  const pulse = { start: '2026-11-26T09:00:00+08:00', end: '2026-11-26T09:00:00+08:00', value: 72, source: 'Apple Watch' };
  const workout = { start: '2026-11-26T07:00:00+08:00', end: '2026-11-26T08:00:00+08:00', type: '户外跑步', source: 'Apple Watch' };
  const payload = normalizeWatchDay({ ...base(), metrics: { heartRate: { unit: 'bpm', samples: [pulse] } }, workouts: [workout] });
  assert.equal(payload.metrics.heartRate.samples.length, 1);
  assert.deepEqual(summarizeWatchDay(payload).workouts, {
    source: 'Apple Watch', count: 1, totalDurationMin: null,
    totalDistanceKm: null, totalActiveEnergyKcal: null
  });
});

test('拒绝混合来源、原型属性和睡眠窗口结束后的毫秒', () => {
  const other = { ...sample(), source: 'Phone', start: '2026-11-26T10:00:00+08:00', end: '2026-11-26T11:00:00+08:00' };
  assert.throws(() => normalizeWatchDay({ ...base(), metrics: { stepCount: { unit: 'count', samples: [sample(), other] } } }), /多个来源/);
  assert.throws(() => normalizeWatchDay({ ...base(), metrics: { toString: { unit: 'count', samples: [sample()] } } }), /不支持/);
  const stage = { start: '2026-11-26T17:00:00+08:00', end: '2026-11-26T18:00:00.001+08:00', stage: 'asleepCore', source: 'Apple Watch' };
  assert.throws(() => normalizeWatchDay({ ...base(), sleep: [stage] }), /采集窗口/);
});

test('shortcut-columns 适配：自动按手表来源过滤、多单位换算、中英文睡眠阶段映射与跨日裁剪', () => {
  const payload = normalizeWatchDayPayload({
    schemaVersion: 1,
    format: 'shortcut-columns',
    date: '2026-11-25',
    timeZone: 'Asia/Shanghai',
    collectedAt: '2026-11-26T12:00:05+08:00',
    watchSource: 'Watch',
    rawMetrics: {
      stepCount: {
        starts: '2026-11-24T23:55:00+08:00\n2026-11-25T08:00:00+08:00\n2026-11-25T09:00:00+08:00\n2026-11-26T00:05:00+08:00',
        ends: '2026-11-24T23:59:00+08:00\n2026-11-25T08:10:00+08:00\n2026-11-25T09:10:00+08:00\n2026-11-26T00:10:00+08:00',
        values: '500\n1,250\n300\n90',
        units: 'count\ncount\ncount\ncount',
        sources: '张三的 Apple Watch\n张三的 Apple Watch\niPhone 16 Pro\n张三的 Apple Watch'
      },
      distanceWalkingRunning: {
        starts: '2026-11-25T08:00:00+08:00',
        ends: '2026-11-25T08:30:00+08:00',
        values: '1500',
        units: 'm',
        sources: '张三的 Apple Watch'
      },
      oxygenSaturation: {
        starts: '2026-11-25T03:00:00+08:00',
        ends: '2026-11-25T03:00:00+08:00',
        values: '0.98',
        units: '%',
        sources: '张三的 Apple Watch'
      },
      appleSleepingWristTemperature: {
        starts: '2026-11-25T06:00:00+08:00',
        ends: '2026-11-25T06:00:00+08:00',
        values: '97.7',
        units: 'degF',
        sources: '张三的 Apple Watch'
      },
      heartRate: {
        starts: '',
        ends: '',
        values: '',
        units: '',
        sources: ''
      }
    },
    rawSleep: {
      starts: '2026-11-24T17:30:00+08:00\n2026-11-25T01:00:00+08:00\n2026-11-25T02:00:00+08:00\n2026-11-25T03:00:00+08:00',
      ends: '2026-11-24T19:00:00+08:00\n2026-11-25T02:00:00+08:00\n2026-11-25T02:30:00+08:00\n2026-11-25T04:00:00+08:00',
      values: '核心\n深度\n快速眼动\nIn Bed',
      sources: '张三的 Apple Watch\n张三的 Apple Watch\n张三的 Apple Watch\niPhone 16 Pro'
    }
  });

  assert.equal(payload.date, '2026-11-25');
  assert.equal(payload.metrics.stepCount.samples.length, 1);
  assert.equal(payload.metrics.stepCount.samples[0].value, 1250);
  assert.equal(payload.metrics.distanceWalkingRunning.samples[0].value, 1.5);
  assert.equal(payload.metrics.oxygenSaturation.samples[0].value, 98);
  assert.equal(payload.metrics.appleSleepingWristTemperature.samples[0].value, 36.5);
  assert.equal(Object.hasOwn(payload.metrics, 'heartRate'), false);

  const summary = summarizeWatchDay(payload);
  assert.equal(summary.sleep.segmentCount, 3);
  assert.equal(summary.sleep.stageMinutes.asleepCore, 60, '17:30-19:00 应被裁剪为 18:00-19:00');
  assert.equal(summary.sleep.stageMinutes.asleepDeep, 60);
  assert.equal(summary.sleep.stageMinutes.asleepREM, 30);
  assert.equal(summary.sleep.totalAsleepMin, 150);
});

test('shortcut-columns 拒绝未知指标、错位列长，且多块手表时自动选主来源', () => {
  const multiWatch = normalizeShortcutWatchDay({
    schemaVersion: 1,
    date: '2026-11-25',
    timeZone: 'Asia/Shanghai',
    collectedAt: '2026-11-26T12:00:00+08:00',
    rawMetrics: {
      heartRate: {
        starts: '2026-11-25T08:00:00+08:00\n2026-11-25T09:00:00+08:00\n2026-11-25T10:00:00+08:00',
        ends: '2026-11-25T08:00:00+08:00\n2026-11-25T09:00:00+08:00\n2026-11-25T10:00:00+08:00',
        values: '68\n72\n75',
        units: 'count/min\ncount/min\ncount/min',
        sources: 'Watch Ultra\nWatch Ultra\nOld Watch'
      }
    }
  });
  assert.equal(multiWatch.metrics.heartRate.samples.length, 2);
  assert.equal(multiWatch.metrics.heartRate.samples[0].source, 'Watch Ultra');

  assert.throws(() => normalizeShortcutWatchDay({
    schemaVersion: 1,
    date: '2026-11-25',
    timeZone: 'Asia/Shanghai',
    collectedAt: '2026-11-26T12:00:00+08:00',
    rawMetrics: { unknownMetric: { starts: '2026-11-25T08:00:00+08:00', values: '1', sources: 'Apple Watch' } }
  }), /不支持/);

  assert.throws(() => normalizeShortcutWatchDay({
    schemaVersion: 1,
    date: '2026-11-25',
    timeZone: 'Asia/Shanghai',
    collectedAt: '2026-11-26T12:00:00+08:00',
    rawMetrics: { stepCount: { starts: '2026-11-25T08:00:00+08:00\n2026-11-25T09:00:00+08:00', values: '100', sources: 'Apple Watch' } }
  }), /长度不一致/);
});

test('shortcut-columns 支持累计指标 grouped:"hour" 聚合上报与主 Watch 来源继承', () => {
  // 1. 存在非聚合心率/睡眠时，按小时聚合且来源为空/通用 "Health" 的累计指标自动继承主 Watch 名称
  const withWatch = normalizeShortcutWatchDay({
    schemaVersion: 1,
    format: 'shortcut-columns',
    date: '2026-11-25',
    timeZone: 'Asia/Shanghai',
    collectedAt: '2026-11-26T12:00:00+08:00',
    rawMetrics: {
      stepCount: {
        grouped: 'hour',
        starts: '2026-11-25T08:00:00+08:00\n2026-11-25T09:00:00+08:00',
        values: '800\n1,200',
        units: 'count\ncount',
        sources: ''
      },
      activeEnergyBurned: {
        grouped: 'hour',
        starts: '2026-11-25T08:00:00+08:00\n2026-11-25T09:00:00+08:00',
        values: '45.5\n60',
        units: 'kcal\nkcal',
        sources: 'Health\nHealth'
      },
      heartRate: {
        starts: '2026-11-25T08:15:00+08:00',
        values: '72',
        units: 'count/min',
        sources: "陈的 Apple Watch Ultra"
      }
    }
  });
  assert.equal(withWatch.metrics.stepCount.samples.length, 2);
  assert.equal(withWatch.metrics.stepCount.samples[0].source, "陈的 Apple Watch Ultra");
  assert.equal(withWatch.metrics.activeEnergyBurned.samples[1].source, "陈的 Apple Watch Ultra");
  assert.equal(summarizeWatchDay(withWatch).metrics.stepCount.sum, 2000);

  // 2. 仅上报 grouped:"hour" 且无任何 Watch 来源名时兜底 "Apple Health (Watch)"
  const groupedOnly = normalizeShortcutWatchDay({
    schemaVersion: 1,
    format: 'shortcut-columns',
    date: '2026-11-25',
    timeZone: 'Asia/Shanghai',
    collectedAt: '2026-11-26T12:00:00+08:00',
    rawMetrics: {
      basalEnergyBurned: {
        grouped: 'hour',
        starts: '2026-11-25T01:00:00+08:00',
        values: '65',
        units: 'kcal',
        sources: 'Health'
      }
    }
  });
  assert.equal(groupedOnly.metrics.basalEnergyBurned.samples[0].source, 'Apple Health (Watch)');

  // 3. 非累计指标禁止使用 grouped:"hour"
  assert.throws(() => normalizeShortcutWatchDay({
    schemaVersion: 1,
    format: 'shortcut-columns',
    date: '2026-11-25',
    timeZone: 'Asia/Shanghai',
    collectedAt: '2026-11-26T12:00:00+08:00',
    rawMetrics: {
      heartRate: {
        grouped: 'hour',
        starts: '2026-11-25T08:00:00+08:00',
        values: '70',
        units: 'bpm',
        sources: 'Health'
      }
    }
  }), /不支持按小时聚合/);
});

test('shortcut-columns 保留分批合并的高密度心率读数并去除窗口边界重复', () => {
  const first = Date.parse('2026-11-25T08:00:00+08:00');
  const samples = Array.from({ length: 847 }, (_, index) => ({
    time: first + index * 4000,
    value: 60 + index % 40
  }));
  // Reproduce inclusive neighboring query windows and the shortcut's newline join.
  const chunks = Array.from({ length: 60 }, (_, minute) => {
    const left = first + minute * 60000;
    return samples.filter(row => row.time >= left && row.time <= left + 60000);
  }).filter(rows => rows.length);
  const column = fn => chunks.map(rows => rows.map(fn).join('\n')).join('\n');
  const payload = normalizeShortcutWatchDay({
    schemaVersion: 1,
    date: '2026-11-25',
    timeZone: 'Asia/Shanghai',
    collectedAt: '2026-11-26T12:00:00+08:00',
    rawMetrics: {
      heartRate: {
        starts: column(row => new Date(row.time).toISOString()),
        values: column(row => row.value),
        sources: column(() => 'Apple Watch'),
        units: column(() => 'bpm')
      }
    }
  });
  assert.deepEqual(payload.metrics.heartRate.samples.map(row => row.value), samples.map(row => row.value));
});
