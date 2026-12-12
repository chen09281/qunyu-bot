import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildWatchDailyReport, buildWatchAdvicePrompt, fallbackWatchAdvice, normalizeWatchAdvice
} from '../src/health-planner/watch-report.mjs';

const sample = (start, end, value, source = 'Sensitive source') => ({ start, end, value, source });
const sleep = (start, end, stage) => ({ start, end, stage, source: 'Sensitive source' });

test('overnight sleep excludes a later nap and AI sees aggregates only', () => {
  const day = {
    date: '2026-11-26', timeZone: 'Asia/Shanghai', collectedAt: '2026-11-27T04:05:00Z',
    metrics: {
      stepCount: { unit: 'count', samples: [sample('2026-11-26T08:00:00+08:00', '2026-11-26T08:05:00+08:00', 120)] },
      oxygenSaturation: { unit: '%', samples: [
        sample('2026-11-26T02:00:00+08:00', '2026-11-26T02:01:00+08:00', 90),
        sample('2026-11-26T03:00:00+08:00', '2026-11-26T03:01:00+08:00', 91),
        sample('2026-11-26T04:00:00+08:00', '2026-11-26T04:01:00+08:00', 92),
        sample('2026-11-26T05:00:00+08:00', '2026-11-26T05:01:00+08:00', 93)
      ] }
    },
    sleep: [
      sleep('2026-11-25T23:00:00+08:00', '2026-11-26T06:00:00+08:00', 'asleepCore'),
      sleep('2026-11-26T02:00:00+08:00', '2026-11-26T02:10:00+08:00', 'awake'),
      sleep('2026-11-26T10:00:00+08:00', '2026-11-26T12:00:00+08:00', 'asleepCore')
    ],
    workouts: []
  };
  const report = buildWatchDailyReport(day);
  assert.equal(report.sleepRange.totalAsleepMin, 420);
  assert.equal(report.sleepRange.awakeMinutes, 10);
  assert.equal(report.summary.sleep.totalAsleepMin, 540);
  assert.equal(report.oxygenLowSamples.length, 2);
  assert.equal(report.oxygenLowSampleCount, 4);
  const prompt = buildWatchAdvicePrompt(report);
  assert.equal(prompt.purpose, 'health_watch_daily_advice');
  assert.equal(JSON.parse(prompt.messages[1].content).oxygenSamplesBelow94Percent, 4);
  assert.equal(prompt.messages[1].content.includes('Sensitive source'), false);
  assert.equal(prompt.messages[1].content.includes('2026-11-26'), false);
  assert.equal(fallbackWatchAdvice(report).length, 3);
  assert.equal(normalizeWatchAdvice('{"advice":[{"topic":"sleep","title":"留意睡眠时间","text":"接下来几晚观察时间和精神状态。"}]}')?.length, 1);
});

test('sparse readings retain a fallback without calling absent metrics normal', () => {
  const day = {
    date: '2026-11-26', timeZone: 'Asia/Shanghai', collectedAt: '2026-11-27T04:05:00Z',
    metrics: { respiratoryRate: { unit: 'breaths/min', samples: [sample(
      '2026-11-26T02:00:00+08:00', '2026-11-26T02:01:00+08:00', 16
    )] } }, sleep: [], workouts: []
  };
  const report = buildWatchDailyReport(day);
  assert.equal(report.sleepRange, null);
  assert.equal(fallbackWatchAdvice(report).length, 1);
  assert.equal(JSON.parse(buildWatchAdvicePrompt(report).messages[1].content).metrics.respiratoryRate.value, 16);
});
