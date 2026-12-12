(() => {
  'use strict';

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const $ = id => document.getElementById(id);
  const state = {
    users: [],
    userId: '',
    range: '30',
    from: '',
    to: '',
    data: null,
    shownQuery: null,
    loading: false,
    tab: 'daily',
    visible: 20,
    trendMetric: 'weightKg',
    trendMetricLocked: false,
    activeCalorieDay: null,
    activeTrendDay: null,
    expandedDays: new Set(),
    flashDay: null,
    flashTimer: null,
    requestId: 0,
    controller: null,
    exportController: null,
    exportId: 0,
    timer: null,
    modalBusy: false,
    modalMode: '',
    appleExport: null,
    applePacketToken: null
  };
  const watch = { requestId: 0, controller: null, date: 'latest', userId: '', formatters: new Map() };
  const WATCH_LABELS = {
    stepCount: '步数', activeEnergyBurned: '活动能量', basalEnergyBurned: '静息能量', appleExerciseTime: '锻炼时间', appleStandTime: '站立时间', distanceWalkingRunning: '步行与跑步距离', flightsClimbed: '爬楼层数', heartRate: '心率', restingHeartRate: '静息心率', heartRateVariabilitySDNN: '心率变异性', walkingHeartRateAverage: '步行平均心率', heartRateRecoveryOneMinute: '一分钟心率恢复', oxygenSaturation: '血氧饱和度', respiratoryRate: '呼吸频率', appleSleepingWristTemperature: '睡眠腕温', vo2Max: '最大摄氧量', walkingSpeed: '步行速度', walkingStepLength: '步长', walkingAsymmetryPercentage: '步行不对称性', walkingDoubleSupportPercentage: '双脚支撑时间', appleWalkingSteadiness: '步行稳定性', runningSpeed: '跑步速度', runningPower: '跑步功率', runningStrideLength: '跑步步幅', runningVerticalOscillation: '垂直振幅', runningGroundContactTime: '触地时间'
  };
  const WATCH_UNIT_LABELS = {
    bpm: '次/分',
    'breaths/min': '次/分',
    'count/min': '次/分',
    min: '分钟',
    degC: '°C'
  };
  const SLEEP_LABELS = { awake: '清醒', inBed: '卧床', asleepCore: '核心睡眠', asleepDeep: '深度睡眠', asleepREM: '快速眼动', asleepUnspecified: '睡眠' };
  const SLEEP_STAGE_ORDER = ['asleepDeep', 'asleepCore', 'asleepREM', 'asleepUnspecified', 'awake', 'inBed'];

  function watchUnit(key, rawUnit) {
    if (!rawUnit) return '';
    if (rawUnit === 'count') return key === 'flightsClimbed' ? '层' : '步';
    return WATCH_UNIT_LABELS[rawUnit] || rawUnit;
  }

  const labels = {
    sex: { male: '男', female: '女' },
    goal: { cut: '减脂', maintain: '维持', bulk: '增肌' },
    activityLevel: { sedentary: '久坐', light: '轻度', moderate: '中度', active: '高度', very_active: '极高' },
    dietStyle: { balanced: '日常均衡', takeout: '外食食堂', high_protein: '高蛋白强化', light_fasting: '轻食控碳' },
    mealType: { breakfast: '早餐', lunch: '午餐', dinner: '晚餐', afternoon_tea: '下午茶', late_snack: '夜宵', snack: '加餐', vitals: '体重/体脂' },
    source: {
      text: '文字',
      image: '图片',
      apple: 'Apple 健康',
      apple_health: 'Apple 健康同步',
      shortcut: '快捷指令',
      profile: '档案录入',
      legacy: '历史档案',
      ai_text: '文字智能估算',
      vision: '图片识别估算',
      fallback: '规则估算',
      manual: '后台录入'
    },
    burnSource: {
      apple_measured: 'Apple 静息+活动实测',
      apple_active_energy: 'BMR×1.2 + Apple 活动消耗',
      apple_steps: '按 Apple 步数动态估算',
      profile_activity: '按档案活动强度估算'
    }
  };

  const TREND_METRICS = {
    weightKg: { title: '体重走势', label: '体重', unit: ' kg', digits: 1, tone: 'tone-terracotta' },
    bodyFatPct: { title: '体脂率走势', label: '体脂率', unit: '%', digits: 1, tone: 'tone-amber' },
    proteinG: { title: '每日蛋白质', label: '蛋白质', unit: ' g', digits: 1, tone: 'tone-green' },
    steps: { title: '每日步数', label: '步数', unit: ' 步', digits: 0, tone: 'tone-blue', refValue: 8000, refLabel: '参考 8,000 步' }
  };

  const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

  const number = value => value === null || value === undefined || value === '' || !Number.isFinite(Number(value)) ? null : Number(value);
  const count = value => number(value) === null ? '—' : new Intl.NumberFormat('zh-CN').format(Math.round(Number(value)));
  const amount = (value, unit = '', digits = 1) => {
    const n = number(value);
    return n === null ? '—' : `${new Intl.NumberFormat('zh-CN', { maximumFractionDigits: digits }).format(n)}${unit}`;
  };
  const signedAmount = (value, unit = '', digits = 1) => {
    const n = number(value);
    if (n === null) return '—';
    const prefix = n > 0 ? '+' : '';
    return `${prefix}${amount(n, unit, digits)}`;
  };
  const text = value => value === null || value === undefined || value === '' ? '—' : String(value);

  const stamp = value => {
    if (value === null || value === undefined || value === '' || value === 0 || value === '0') return '—';
    const date = typeof value === 'number' || /^\d{12,}$/.test(String(value)) ? new Date(Number(value)) : new Date(value);
    return Number.isNaN(date.getTime())
      ? text(value)
      : new Intl.DateTimeFormat('zh-CN', {
          timeZone: 'Asia/Shanghai',
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
          hour12: false
        }).format(date);
  };

  const timeOnly = value => {
    if (value === null || value === undefined || value === '' || value === 0 || value === '0') return '';
    const date = typeof value === 'number' || /^\d{12,}$/.test(String(value)) ? new Date(Number(value)) : new Date(value);
    return Number.isNaN(date.getTime())
      ? ''
      : new Intl.DateTimeFormat('zh-CN', {
          timeZone: 'Asia/Shanghai',
          hour: '2-digit',
          minute: '2-digit',
          hour12: false
        }).format(date);
  };

  const beijingDay = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const dayBefore = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) - n * 86400000).toISOString().slice(0, 10);
  const weekdayLabel = day => {
    const ms = Date.parse(`${day}T00:00:00Z`);
    return Number.isFinite(ms) ? WEEKDAYS[new Date(ms).getUTCDay()] : '';
  };
  const shortDay = day => (typeof day === 'string' && day.length >= 10 ? day.slice(5) : text(day));

  const node = (tag, className, content) => {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (content !== undefined) el.textContent = content;
    return el;
  };

  const svgNode = (tag, attrs = {}) => {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v !== undefined && v !== null) el.setAttribute(k, String(v));
    }
    return el;
  };

  function miniBarSvg(pct, toneClass) {
    const clamped = Math.max(0, Math.min(100, Math.round(Number(pct) || 0)));
    const svg = svgNode('svg', { class: 'mini-bar', viewBox: '0 0 100 6', preserveAspectRatio: 'none', 'aria-hidden': 'true' });
    svg.append(
      svgNode('rect', { class: 'mini-bar-track', x: 0, y: 0, width: 100, height: 6, rx: 3 }),
      svgNode('rect', { class: `mini-bar-fill ${toneClass}`, x: 0, y: 0, width: clamped, height: 6, rx: 3 })
    );
    return svg;
  }

  function pill(label, tone = 'pill-neutral') {
    return node('span', `pill ${tone}`, label);
  }

  function mealTypePill(mealType) {
    const tone = mealType === 'breakfast' ? 'pill-amber'
      : mealType === 'lunch' ? 'pill-high'
      : mealType === 'dinner' ? 'pill-blue'
      : (mealType === '下午茶' || mealType === 'afternoon_tea' || mealType === '加餐' || mealType === 'snack') ? 'pill-good'
      : (mealType === '夜宵' || mealType === 'late_snack') ? 'pill-amber'
      : 'pill-neutral';
    return pill(labels.mealType[mealType] || text(mealType) || '记餐', tone);
  }

  function balanceLabel(diff, withUnit = true) {
    const unit = withUnit ? ' kcal' : '';
    return diff <= 0 ? `缺口 ${count(Math.abs(diff))}${unit}` : `盈余 +${count(diff)}${unit}`;
  }

  function weightDeltaTone(delta, goal) {
    if (delta === 0) return 'pill-neutral';
    if (goal === 'bulk') return delta > 0 ? 'pill-good' : 'pill-low';
    if (goal === 'maintain') return Math.abs(delta) <= 0.5 ? 'pill-neutral' : 'pill-amber';
    return delta < 0 ? 'pill-good' : 'pill-high';
  }

  function buildItemPills(items, className = 'meal-items-list', showDash = false) {
    if (!Array.isArray(items) || !items.length) return null;
    const container = node('div', className);
    const sep = showDash ? ' · ' : ' ';
    for (const item of items) {
      const portion = item.portionText || (number(item.grams) !== null ? `${amount(item.grams, 'g', 0)}` : '');
      const kcal = number(item.calories) !== null ? (showDash ? `${sep}${amount(item.calories, 'kcal', 0)}` : ` (${amount(item.calories, 'kcal', 0)})`) : '';
      container.append(node('span', 'meal-item-pill', `${[item.name || '食材', portion].filter(Boolean).join(' ')}${kcal}`));
    }
    return container;
  }

  function ratioText(ratios) {
    if (!ratios || typeof ratios !== 'object') return '—';
    const parts = [['早', ratios.breakfast], ['中', ratios.lunch], ['晚', ratios.dinner]].filter(([, value]) => number(value) !== null);
    return parts.length ? parts.map(([label, value]) => `${label} ${amount(Number(value) * 100, '%', 0)}`).join(' / ') : '—';
  }

  function setStatus(message, error = false, login = false) {
    const el = $('status');
    el.replaceChildren();
    el.classList.toggle('error', error);
    if (message) el.append(document.createTextNode(message));
    if (login) {
      el.append(document.createTextNode(' '));
      const link = node('a', '', '前往登录');
      link.href = '/#plugins/health-planner';
      el.append(link);
    }
  }

  function dateRange(mode) {
    const to = beijingDay();
    return mode === 'all' ? { from: '', to: '' } : { from: dayBefore(to, Number(mode) - 1), to };
  }

  function syncRangeUi() {
    document.querySelectorAll('[data-range]').forEach(button => {
      const active = state.range === button.dataset.range;
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', String(active));
    });
    $('from-date').value = state.from;
    $('to-date').value = state.to;
  }

  function resetResults() {
    state.data = null;
    state.shownQuery = null;
    state.activeCalorieDay = null;
    state.activeTrendDay = null;
    $('dashboard').hidden = true;
    $('table-head').replaceChildren();
    $('table-body').replaceChildren();
    $('calorie-chart').replaceChildren();
    $('trend-chart').replaceChildren();
    $('calorie-readout').textContent = '悬停或点击柱条查看当日摄入、目标达成率与热量缺口';
    $('trend-readout').textContent = '悬停或点击节点查看精确数值与环比变化';
    for (const id of [
      'profile-title', 'profile-meta', 'meal-total', 'meal-target-sub', 'range-label',
      'weight-current', 'vitals-sub', 'weight-caption', 'calorie-caption', 'trend-caption',
      'count-daily', 'count-meals', 'count-profiles', 'page-count'
    ]) $(id).textContent = '—';
    for (const id of ['profile-goal-badge', 'meal-hit-badge', 'weight-delta', 'trend-summary-pill']) {
      $(id).textContent = '—';
      $(id).className = 'pill pill-neutral';
    }
    $('profile-fields').replaceChildren();
    $('profile-targets').replaceChildren();
    $('meal-metrics').replaceChildren();
    $('vitals-metrics').replaceChildren();
    $('table-empty').hidden = true;
    $('load-more').hidden = true;
    $('export-csv').disabled = true;
    $('export-json').disabled = true;
    syncActionButtons();
    $('updated-label').textContent = '等待加载';
  }

  function invalidateExport() {
    state.exportId++;
    state.exportController?.abort();
    state.exportController = null;
  }

  function exportReady() {
    return !state.loading && !!state.data && !!state.shownQuery &&
      state.userId === state.shownQuery.userId &&
      state.from === state.shownQuery.from &&
      state.to === state.shownQuery.to &&
      $('from-date').value === state.shownQuery.from &&
      $('to-date').value === state.shownQuery.to;
  }

  function syncActionButtons() {
    const hasUser = !state.loading && !!state.data?.selectedUser;
    $('edit-profile-button').disabled = !hasUser;
    $('add-meal-button').disabled = !hasUser;
    $('edit-daily-button').disabled = !hasUser;
    $('apple-sync-button').disabled = !hasUser;
    const pendingCount = Array.isArray(state.data?.selectedUser?.pendingAppleSync)
      ? state.data.selectedUser.pendingAppleSync.length
      : 0;
    const unsyncedTotal = number(state.data?.selectedUser?.unsyncedCounts?.total) ?? 0;
    const badgeCount = unsyncedTotal || pendingCount;
    const badge = $('apple-pending-badge');
    badge.hidden = badgeCount <= 0;
    badge.textContent = String(badgeCount);
  }

  function syncExportButtons() {
    $('export-csv').disabled = !exportReady();
    $('export-json').disabled = !exportReady();
    syncActionButtons();
  }

  function renderUsers() {
    const container = $('user-list');
    container.replaceChildren();
    const query = $('user-search').value.trim().toLowerCase();
    const matches = state.users.filter(user => `${user.userName || ''} ${user.userId}`.toLowerCase().includes(query));
    for (const user of matches) {
      const button = node('button', 'user-option');
      button.type = 'button';
      button.setAttribute('role', 'option');
      button.setAttribute('aria-selected', String(String(user.userId) === state.userId));
      button.append(node('span', '', user.userName || `QQ ${user.userId}`), node('small', '', user.userId));
      button.addEventListener('click', () => {
        if (state.userId !== String(user.userId)) {
          state.userId = String(user.userId);
          state.expandedDays.clear();
          state.trendMetricLocked = false;
          $('user-search').value = '';
          renderUsers();
          load();
        }
      });
      container.append(button);
    }
    const selected = state.users.find(user => String(user.userId) === state.userId);
    $('user-caption').textContent = selected
      ? `当前：${selected.userName || '未命名用户'} · QQ ${selected.userId} · 共 ${state.users.length} 人`
      : state.users.length ? `共 ${state.users.length} 人，请选择用户` : '暂无用户';
    if (!matches.length && state.users.length) container.append(node('p', 'field-note', '未找到匹配用户'));
  }

  function clearWatch(forceReset = false) {
    watch.requestId++;
    watch.controller?.abort();
    watch.controller = null;
    const switched = forceReset || !state.userId || (watch.userId && watch.userId !== state.userId);
    if (!switched) return;
    watch.date = 'latest';
    watch.userId = state.userId;
    $('watch-panel').hidden = true;
    $('watch-content').replaceChildren();
    $('watch-date').replaceChildren();
    $('watch-custom-date').value = '';
    $('watch-status').textContent = '';
  }

  function watchTime(value, zone) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return text(value);
    try {
      if (!watch.formatters.has(zone)) watch.formatters.set(zone, new Intl.DateTimeFormat('zh-CN', { timeZone: zone || 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }));
      return watch.formatters.get(zone).format(date);
    } catch { return stamp(value); }
  }

  function watchRange(row, zone) {
    return `${watchTime(row.start, zone)}–${watchTime(row.end, zone)}`;
  }

  function pagedWatchRows(container, rows, render, listClass = 'watch-sample-list') {
    let shown = 0;
    const list = node('div', listClass);
    const more = node('button', 'watch-more', '展开更多');
    more.type = 'button';
    more.addEventListener('click', () => {
      const end = Math.min(rows.length, shown + 40);
      for (; shown < end; shown++) list.append(render(rows[shown]));
      more.hidden = shown >= rows.length;
      more.textContent = `展开更多（已显示 ${shown} / ${rows.length} 条）`;
    });
    container.append(list, more);
    more.click();
  }

  function watchSection(title, rows, render, pills = []) {
    if (!rows.length) return null;
    const section = node('section', 'watch-group');
    section.append(node('h3', '', title));
    if (pills.length) {
      const bar = node('div', 'watch-summary-bar');
      for (const label of pills) bar.append(node('span', 'watch-stage-pill', label));
      section.append(bar);
    }
    pagedWatchRows(section, rows, render, 'watch-rows-list');
    return section;
  }

  function renderWatch(body) {
    const data = body.data || {};
    const summary = body.summary || {};
    const zone = data.timeZone || 'Asia/Shanghai';
    const content = $('watch-content');
    content.replaceChildren();
    const meta = node('p', 'watch-meta', `${body.date} · ${zone} · 采集于 ${watchTime(data.collectedAt, zone)}`);
    content.append(meta);
    const metrics = Object.entries(summary.metrics || {}).map(([key, item]) => {
      const card = node('article', 'watch-item');
      const unit = watchUnit(key, item.unit);
      const unitSuffix = unit ? ` ${unit}` : '';
      const digits = key === 'stepCount' || key === 'flightsClimbed' ? 0 : 1;
      const additive = item.sum !== undefined;
      const value = additive ? item.sum : item.latest;
      card.append(node('span', '', WATCH_LABELS[key] || key), node('strong', '', `${additive ? '总计 ' : '最新 '}${amount(value, unitSuffix, digits)}`));
      const samples = data.metrics?.[key]?.samples || [];
      const note = node('small', '', `${item.count} 条记录 · 均值 ${amount(item.avg, unitSuffix)} · 范围 ${amount(item.min, unitSuffix)}–${amount(item.max, unitSuffix)} · ${item.source || '来源未知'}`);
      card.append(note);
      if (samples.length) {
        const details = node('details', 'watch-samples');
        details.append(node('summary', '', `展开采样明细（共 ${samples.length} 条）`));
        details.addEventListener('toggle', () => {
          if (details.open && !details.querySelector('.watch-sample-list')) {
            pagedWatchRows(details, samples, sample => node('div', '', [watchRange(sample, zone), amount(sample.value, unitSuffix), sample.source].filter(Boolean).join(' · ')));
          }
        });
        card.append(details);
      }
      return card;
    });
    if (metrics.length) {
      const metricSection = node('section', 'watch-group');
      metricSection.append(node('h3', '', '健康指标'));
      const list = node('div', 'watch-list');
      metrics.forEach(card => list.append(card));
      metricSection.append(list);
      content.append(metricSection);
    }
    if (summary.sleep && Array.isArray(data.sleep)) {
      const stagePills = SLEEP_STAGE_ORDER
        .map(stage => {
          const mins = summary.sleep.stageMinutes?.[stage];
          return number(mins) !== null && mins > 0 ? `${SLEEP_LABELS[stage] || stage} ${amount(mins, ' 分钟', 0)}` : '';
        })
        .filter(Boolean);
      const section = watchSection(
        `睡眠 · ${amount(summary.sleep.totalAsleepMin, ' 分钟', 0)} · ${data.sleep.length} 条`,
        data.sleep,
        row => node('div', 'watch-line', [SLEEP_LABELS[row.stage] || row.stage, watchRange(row, zone), row.source].filter(Boolean).join(' · ')),
        stagePills
      );
      if (section) content.append(section);
    }
    if (summary.workouts && Array.isArray(data.workouts)) {
      const workoutPills = [
        number(summary.workouts.totalDurationMin) !== null ? `总时长 ${amount(summary.workouts.totalDurationMin, ' 分钟', 0)}` : '',
        number(summary.workouts.totalDistanceKm) !== null ? `总距离 ${amount(summary.workouts.totalDistanceKm, ' km', 2)}` : '',
        number(summary.workouts.totalActiveEnergyKcal) !== null ? `活动能量 ${amount(summary.workouts.totalActiveEnergyKcal, ' kcal', 0)}` : ''
      ].filter(Boolean);
      const section = watchSection(
        `训练 · ${summary.workouts.count} 次`,
        data.workouts,
        row => node('div', 'watch-line', [
          row.type,
          watchRange(row, zone),
          [amount(row.durationMin, ' 分钟'), amount(row.distanceKm, ' km'), amount(row.activeEnergyKcal, ' kcal')].filter(value => value !== '—').join(' · '),
          row.source
        ].filter(Boolean).join(' · ')),
        workoutPills
      );
      if (section) content.append(section);
    }
  }

  async function loadWatch(date = 'latest') {
    if (!state.userId) return;
    const id = ++watch.requestId;
    watch.controller?.abort();
    const controller = new AbortController();
    watch.controller = controller;
    const userId = state.userId;
    watch.userId = userId;
    watch.date = date;
    $('watch-panel').hidden = false;
    $('watch-user').textContent = `${state.data?.selectedUser?.userName || '当前用户'} · QQ ${userId}`;
    $('watch-content').replaceChildren();
    $('watch-status').textContent = '正在读取手表数据…';
    $('watch-date').disabled = true;
    try {
      const query = new URLSearchParams({ userId, date });
      const response = await fetch(`/api/health-monitor/watch-day?${query}`, { credentials: 'same-origin', signal: controller.signal, cache: 'no-store' });
      if (id !== watch.requestId || userId !== state.userId) return;
      if (response.status === 401 || response.status === 403) {
        clearWatch(true);
        setStatus(response.status === 403 ? '健康监看仅限主账户访问。' : '登录已过期，请重新登录管理后台。', true, response.status === 401);
        return;
      }
      const body = await response.json();
      if (id !== watch.requestId || userId !== state.userId) return;
      const days = Array.isArray(body.availableDays) ? body.availableDays : [];
      const selectedDate = body.date || (date === 'latest' ? days[0] || '' : date);
      const select = $('watch-date');
      select.replaceChildren();
      if (!days.length && !selectedDate) select.append(new Option('暂无上传日期', ''));
      else days.forEach(day => select.append(new Option(day, day)));
      if (selectedDate && !days.includes(selectedDate)) {
        select.append(new Option(response.status === 404 ? `${selectedDate}（无记录）` : `${selectedDate}（已选日期）`, selectedDate));
      }
      select.value = selectedDate;
      select.disabled = !days.length && !selectedDate;
      $('watch-custom-date').value = selectedDate;
      if (response.status === 404) {
        $('watch-status').textContent = days.length ? `日期 ${selectedDate} 尚未上传手表数据，请选择其他已上传日期。` : '该用户尚未上传 Apple Watch 数据。';
        return;
      }
      if (!response.ok) throw new Error(body.error || `手表数据读取失败（HTTP ${response.status}）`);
      renderWatch(body);
      $('watch-status').textContent = `已显示 ${body.date} 的上传数据。`;
    } catch (error) {
      if (id !== watch.requestId || error.name === 'AbortError') return;
      $('watch-status').textContent = error.message || '手表数据读取失败，请重试。';
    } finally {
      if (id === watch.requestId) watch.controller = null;
    }
  }

  async function load() {
    const id = ++state.requestId;
    state.controller?.abort();
    invalidateExport();
    const controller = new AbortController();
    state.controller = controller;
    state.loading = true;
    clearWatch();
    resetResults();
    setStatus('正在加载数据…');
    const query = { userId: state.userId, from: state.from, to: state.to };
    const params = new URLSearchParams(query);
    try {
      const response = await fetch(`/api/health-monitor?${params}`, { credentials: 'same-origin', signal: controller.signal, cache: 'no-store' });
      if (id !== state.requestId) return;
      if (response.status === 401 || response.status === 403) {
        state.users = [];
        state.userId = '';
        $('user-search').value = '';
        clearWatch(true);
        renderUsers();
        setStatus(response.status === 403 ? '健康监看仅限主账户访问，请使用主账户登录。' : '登录已过期，请重新登录管理后台。', true, response.status === 401);
        return;
      }
      if (response.status === 404 && query.userId) {
        state.users = [];
        state.userId = '';
        $('user-search').value = '';
        clearWatch(true);
        renderUsers();
        load();
        return;
      }
      if (!response.ok) throw new Error(`数据读取失败（HTTP ${response.status}）`);
      const body = await response.json();
      if (id !== state.requestId) return;
      if (!body || !Array.isArray(body.users) || !Array.isArray(body.daily) || !Array.isArray(body.meals) || !Array.isArray(body.profiles)) {
        throw new Error('服务器返回的数据格式不完整');
      }
      state.users = body.users;
      const selectedId = body.selectedUser?.userId === undefined || body.selectedUser?.userId === null ? '' : String(body.selectedUser.userId);
      if (!query.userId && !selectedId && state.users.length) {
        state.userId = String(state.users[0].userId);
        renderUsers();
        load();
        return;
      }
      state.userId = selectedId || query.userId;
      renderUsers();
      if (!body.selectedUser) {
        clearWatch(true);
        setStatus(state.users.length ? '请选择用户查看健康记录。' : '暂无健康档案用户。');
        return;
      }
      state.data = body;
      state.shownQuery = { userId: state.userId, from: query.from, to: query.to };
      state.visible = 20;
      state.loading = false;
      renderDashboard();
      loadWatch(watch.date);
      $('dashboard').hidden = false;
      syncExportButtons();
      $('updated-label').textContent = `更新于 ${stamp(body.generatedAt)}`;
      setStatus('');
    } catch (error) {
      if (id !== state.requestId || error.name === 'AbortError') return;
      clearWatch(true);
      resetResults();
      setStatus(error.message || '数据读取失败，请稍后重试。', true);
    } finally {
      if (id === state.requestId) state.loading = false;
    }
  }

  function addMetricBox(container, label, value) {
    const item = node('div');
    item.append(node('span', '', label), node('strong', '', value));
    container.append(item);
  }

  function profilePart(container, label, value) {
    const item = node('div', 'profile-field');
    item.append(node('span', '', label), node('strong', '', value));
    container.append(item);
  }

  function niceStep(rawMax, ticks = 4) {
    if (!(rawMax > 0)) return 100;
    const rough = rawMax / ticks;
    const pow = 10 ** Math.floor(Math.log10(rough));
    const norm = rough / pow;
    const step = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10;
    return step * pow;
  }

  function renderSummaryCards() {
    const { selectedUser: user, daily, meals, summary = {} } = state.data;
    const profile = user.profile || {};
    const targets = user.targets || daily.find(r => r.targets)?.targets || null;

    // Card 1: Profile & daily targets
    $('profile-title').textContent = user.userName || `QQ ${user.userId}`;
    const goalBadge = $('profile-goal-badge');
    const goalLabel = labels.goal[profile.goal] || (profile.goal ? String(profile.goal) : '未建档');
    goalBadge.textContent = goalLabel;
    goalBadge.className = `pill ${profile.goal === 'cut' ? 'pill-good' : profile.goal === 'bulk' ? 'pill-amber' : 'pill-neutral'}`;

    const fields = $('profile-fields');
    fields.replaceChildren();
    profilePart(fields, '性别 / 年龄', `${labels.sex[profile.sex] || '—'} / ${amount(profile.age, ' 岁', 0)}`);
    profilePart(fields, '身高 / 体脂', `${amount(profile.heightCm, ' cm')} · ${amount(profile.bodyFatPct, '%')}`);
    profilePart(fields, '当前体重', amount(profile.weightKg, ' kg'));
    profilePart(fields, '活动强度', labels.activityLevel[profile.activityLevel] || text(profile.activityLevel));
    profilePart(fields, '饮食方式', labels.dietStyle[profile.dietStyle] || text(profile.dietStyle));
    profilePart(fields, '忌口 / 比例', `${Array.isArray(profile.dislikes) && profile.dislikes.length ? profile.dislikes.join('、') : '无'} · ${ratioText(profile.mealRatios)}`);

    const targetBox = $('profile-targets');
    targetBox.replaceChildren();
    if (targets) {
      const chips = [
        ['BMR ', `${count(targets.bmr)} kcal`],
        ['基准 TDEE ', `${count(targets.tdee)} kcal`],
        ['建议摄入 ', `${count(targets.targetCalories)} kcal`],
        ['推荐宏量 ', `P ${targets.proteinG}g · C ${targets.carbsG}g · F ${targets.fatG}g`]
      ];
      for (const [k, v] of chips) {
        const chip = node('span', 'target-chip');
        chip.append(document.createTextNode(k), node('strong', '', v));
        targetBox.append(chip);
      }
    } else {
      targetBox.append(node('span', 'field-note', '档案缺少完整年龄/身高/体重，暂未计算每日热量目标'));
    }
    $('profile-meta').textContent = `QQ ${user.userId} · 最近 Apple 同步 ${stamp(user.lastSyncAt)}`;

    // Card 2: Meal execution & target attainment
    const avgCal = number(summary.avgCalories);
    const avgTarget = number(summary.avgTargetCalories);
    if (avgCal !== null) {
      $('meal-total').textContent = count(avgCal);
      $('meal-unit').textContent = 'kcal / 日均';
      if (avgTarget !== null && avgTarget > 0) {
        const pct = Math.round((avgCal / avgTarget) * 100);
        const diff = Math.round(avgCal - avgTarget);
        $('meal-target-sub').textContent = `对比日均目标 ${count(avgTarget)} kcal · 达成 ${pct}%（${diff > 0 ? `+${diff}` : diff} kcal）`;
      } else {
        $('meal-target-sub').textContent = `区间共记 ${count(meals.length)} 餐（${count(summary.mealDays)} 天有记录）`;
      }
    } else {
      $('meal-total').textContent = count(meals.length);
      $('meal-unit').textContent = '餐（累计）';
      $('meal-target-sub').textContent = '区间内暂无带热量数值的记餐记录';
    }

    const hitBadge = $('meal-hit-badge');
    if (summary.targetEvaluatedDays > 0) {
      const hitPct = Math.round((summary.targetHitDays / summary.targetEvaluatedDays) * 100);
      hitBadge.textContent = `达标 ${summary.targetHitDays}/${summary.targetEvaluatedDays} 天 (${hitPct}%)`;
      hitBadge.className = `pill ${hitPct >= 70 ? 'pill-good' : hitPct >= 40 ? 'pill-amber' : 'pill-high'}`;
    } else {
      hitBadge.textContent = `${count(meals.length)} 餐`;
      hitBadge.className = 'pill pill-neutral';
    }

    const metrics = $('meal-metrics');
    metrics.replaceChildren();
    addMetricBox(metrics, '记餐覆盖', `${count(summary.mealDays)} 天 · 共 ${count(meals.length)} 餐`);
    addMetricBox(
      metrics,
      '日均蛋白质',
      avgTarget && summary.avgTargetProteinG && number(summary.avgProteinG) !== null
        ? `${amount(summary.avgProteinG, 'g', 1)} / ${amount(summary.avgTargetProteinG, 'g', 0)}`
        : amount(summary.avgProteinG, ' g', 1)
    );
    addMetricBox(
      metrics,
      '日均碳水 / 脂肪',
      number(summary.avgCarbsG) !== null || number(summary.avgFatG) !== null
        ? `${amount(summary.avgCarbsG, 'g', 0)} / ${amount(summary.avgFatG, 'g', 0)}`
        : '—'
    );
    const bal = number(summary.avgEnergyBalanceKcal);
    addMetricBox(
      metrics,
      '日均热量净收支',
      bal === null ? '—' : balanceLabel(bal)
    );
    $('range-label').textContent = state.from || state.to
      ? `${state.from || '最早'} 至 ${state.to || '今天'} · 活跃 ${daily.length} 天`
      : `全部历史 · 有记录 ${daily.length} 天`;

    // Card 3: Vitals & daily activity
    const latestWeight = number(summary.weightEndKg);
    const weightDelta = number(summary.weightDeltaKg);
    $('weight-current').textContent = latestWeight !== null ? amount(latestWeight, '', 1) : '—';
    const wBadge = $('weight-delta');
    if (weightDelta !== null) {
      wBadge.textContent = weightDelta === 0 ? '区间持平' : `${weightDelta > 0 ? '↑' : '↓'} ${amount(Math.abs(weightDelta), ' kg', 1)}`;
      wBadge.className = `pill ${weightDeltaTone(weightDelta, profile.goal)}`;
    } else {
      wBadge.textContent = summary.weightRecordCount ? '单次称重' : '暂无体重';
      wBadge.className = 'pill pill-neutral';
    }
    const bfEnd = number(summary.bodyFatEndPct);
    const bfDelta = number(summary.bodyFatDeltaPct);
    $('vitals-sub').textContent = bfEnd !== null
      ? `最新体脂率 ${amount(bfEnd, '%', 1)}${bfDelta !== null ? `（较期初 ${signedAmount(bfDelta, '%', 1)}）` : ''}`
      : '区间内暂无体脂率变化记录';

    const vitals = $('vitals-metrics');
    vitals.replaceChildren();
    addMetricBox(vitals, '日均步数', number(summary.avgSteps) !== null ? `${count(summary.avgSteps)} 步` : '—');
    addMetricBox(vitals, '日均估算总消耗', number(summary.avgBurnKcal) !== null ? `${count(summary.avgBurnKcal)} kcal` : '—');
    addMetricBox(vitals, 'Apple 同步天数', `${count(summary.appleSyncDays)} 天`);
    addMetricBox(vitals, '称重记录数', `${count(summary.weightRecordCount)} 天`);

    const weightRows = daily.filter(r => number(r.weightKg) !== null);
    $('weight-caption').textContent = weightRows.length
      ? `${weightRows.at(-1).day} (${amount(weightRows.at(-1).weightKg, 'kg')}) → ${weightRows[0].day} (${amount(weightRows[0].weightKg, 'kg')})`
      : '区间内暂无体重记录';
  }

  function buildCalorieSeries(daily) {
    const byDay = new Map(daily.map(r => [r.day, r]));
    const { from, to } = state.shownQuery || {};
    let days = [];
    let truncated = false;
    if (from && to) {
      const start = Date.parse(`${from}T00:00:00Z`);
      const end = Date.parse(`${to}T00:00:00Z`);
      const spanDays = Math.round((end - start) / 86400000) + 1;
      if (spanDays >= 1 && spanDays <= 31) {
        for (let i = 0; i < spanDays; i++) {
          days.push(new Date(start + i * 86400000).toISOString().slice(0, 10));
        }
      }
    }
    if (!days.length) {
      const recorded = daily.map(r => r.day).reverse();
      if (recorded.length > 45) {
        truncated = true;
        days = recorded.slice(-45);
      } else {
        days = recorded;
      }
    }
    const baseTarget = state.data.selectedUser?.targets?.targetCalories ?? null;
    const points = days.map(day => {
      const row = byDay.get(day) || null;
      const botCal = row ? number(row.calories) : null;
      const appleCal = row ? number(row.dietaryEnergyKcal) : null;
      const intake = botCal !== null ? botCal : appleCal;
      const intakeSource = botCal !== null ? 'bot' : appleCal !== null ? 'apple' : 'none';
      const target = row?.targets?.targetCalories ?? baseTarget;
      const burn = row ? number(row.burnKcal) : null;
      const pct = intake !== null && target > 0 ? Math.round((intake / target) * 100) : null;
      return { day, row, intake, intakeSource, target, burn, pct };
    });
    return { points, truncated };
  }

  function renderCalorieReadout(item) {
    const box = $('calorie-readout');
    box.replaceChildren();
    if (!item) {
      box.textContent = '悬停或点击柱条查看当日摄入、目标达成率与热量缺口';
      return;
    }
    const left = node('span');
    const parts = [`${item.day} ${weekdayLabel(item.day)}`];
    if (item.intake !== null) {
      const srcTag = item.intakeSource === 'apple' ? 'Apple饮食 ' : '';
      let intakeStr = `${srcTag}摄入 ${count(item.intake)} kcal`;
      if (item.target) intakeStr += ` (目标 ${count(item.target)} · ${item.pct}%)`;
      parts.push(intakeStr);
    } else {
      parts.push('无饮食记录');
    }
    if (item.burn !== null) {
      parts.push(`总消耗 ${count(item.burn)} kcal`);
      if (item.intake !== null) {
        parts.push(balanceLabel(Math.round(item.intake - item.burn)));
      }
    }
    if (item.row?.mealCount > 0) parts.push(`${item.row.mealCount} 餐`);
    left.textContent = parts.join(' · ');
    box.append(left);
    if (item.row) {
      const btn = node('button', 'readout-jump', '定位当日明细 ↓');
      btn.type = 'button';
      btn.addEventListener('click', () => jumpToDay(item.day));
      box.append(btn);
    }
  }

  function renderCalorieChart(daily) {
    const host = $('calorie-chart');
    host.replaceChildren();
    const { points, truncated } = buildCalorieSeries(daily);
    const hasData = points.some(p => p.intake !== null || p.burn !== null);
    if (!points.length || !hasData) {
      host.append(node('div', 'chart-empty', '此区间暂无可对比的热量或消耗记录'));
      $('calorie-caption').textContent = '记录饮食或同步 Apple 健康后即可生成每日对照柱图';
      renderCalorieReadout(null);
      return;
    }

    const rawMax = Math.max(
      800,
      ...points.flatMap(p => [p.intake ?? 0, p.target ?? 0, p.burn ?? 0])
    );
    const step = niceStep(rawMax * 1.1, 4);
    const yMax = Math.ceil((rawMax * 1.08) / step) * step;

    const W = 680, H = 220;
    const pad = { l: 48, r: 16, t: 16, b: 30 };
    const plotW = W - pad.l - pad.r;
    const plotH = H - pad.t - pad.b;
    const yAt = val => pad.t + plotH - (Math.max(0, val) / yMax) * plotH;

    const svg = svgNode('svg', { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'xMidYMid meet' });

    // Grid lines & Y-axis ticks
    const tickCount = Math.max(2, Math.round(yMax / step));
    for (let i = 0; i <= tickCount; i++) {
      const val = i * step;
      if (val > yMax + 1) break;
      const y = yAt(val);
      svg.append(svgNode('line', { class: 'svg-grid', x1: pad.l, x2: W - pad.r, y1: y.toFixed(1), y2: y.toFixed(1) }));
      svg.append(svgNode('text', { class: 'svg-axis-text', x: pad.l - 7, y: (y + 3.5).toFixed(1), 'text-anchor': 'end' }));
      svg.lastChild.textContent = count(val);
    }

    const focusBand = svgNode('rect', { class: 'svg-focus-band', x: 0, y: pad.t, width: 10, height: plotH, hidden: 'true' });
    svg.append(focusBand);

    const slotW = plotW / points.length;
    const barW = Math.max(6, Math.min(26, slotW * 0.58));

    // Bars
    for (let i = 0; i < points.length; i++) {
      const p = points[i];
      const cx = pad.l + (i + 0.5) * slotW;
      const bx = cx - barW / 2;
      if (p.intake === null) {
        svg.append(svgNode('rect', {
          class: 'svg-bar is-empty',
          x: bx.toFixed(1),
          y: (pad.t + plotH - 4).toFixed(1),
          width: barW.toFixed(1),
          height: 4,
          rx: 2
        }));
      } else if (p.intake === 0) {
        svg.append(svgNode('rect', {
          class: 'svg-bar is-zero',
          x: bx.toFixed(1),
          y: (pad.t + plotH - 4).toFixed(1),
          width: barW.toFixed(1),
          height: 4,
          rx: 2
        }));
      } else {
        const y = yAt(p.intake);
        const h = Math.max(3, pad.t + plotH - y);
        let cls = 'is-neutral';
        if (p.intakeSource === 'apple') cls = 'is-apple';
        else if (p.pct !== null) cls = p.pct > 115 ? 'is-high' : p.pct < 85 ? 'is-low' : 'is-good';
        svg.append(svgNode('rect', {
          class: `svg-bar ${cls}`,
          x: bx.toFixed(1),
          y: y.toFixed(1),
          width: barW.toFixed(1),
          height: h.toFixed(1),
          rx: 3
        }));
      }
    }

    // Target line
    const targetSegments = [];
    for (let i = 0; i < points.length; i++) {
      const t = points[i].target;
      if (t !== null && t > 0) targetSegments.push({ i, x: pad.l + (i + 0.5) * slotW, y: yAt(t), val: t });
    }
    if (targetSegments.length) {
      const allEqual = targetSegments.every(seg => seg.val === targetSegments[0].val);
      if (allEqual) {
        const ty = targetSegments[0].y;
        svg.append(svgNode('line', { class: 'svg-target-line', x1: pad.l, x2: W - pad.r, y1: ty.toFixed(1), y2: ty.toFixed(1) }));
        const tag = svgNode('text', { class: 'svg-target-tag', x: W - pad.r - 2, y: Math.max(pad.t + 10, ty - 5).toFixed(1), 'text-anchor': 'end' });
        tag.textContent = `目标 ${count(targetSegments[0].val)}`;
        svg.append(tag);
      } else {
        const d = targetSegments.map((s, idx) => `${idx ? 'L' : 'M'}${s.x.toFixed(1)},${s.y.toFixed(1)}`).join(' ');
        svg.append(svgNode('path', { class: 'svg-target-line', d }));
      }
    }

    // Burn overlay polyline & dots
    const burnPts = [];
    for (let i = 0; i < points.length; i++) {
      if (points[i].burn !== null) burnPts.push({ x: pad.l + (i + 0.5) * slotW, y: yAt(points[i].burn) });
    }
    if (burnPts.length >= 2) {
      const d = burnPts.map((b, idx) => `${idx ? 'L' : 'M'}${b.x.toFixed(1)},${b.y.toFixed(1)}`).join(' ');
      svg.append(svgNode('path', { class: 'svg-burn-line', d }));
    }
    for (const b of burnPts) {
      svg.append(svgNode('circle', { class: 'svg-burn-dot', cx: b.x.toFixed(1), cy: b.y.toFixed(1), r: 3 }));
    }

    // X-axis date ticks (up to ~7 crisp ticks)
    const labelEvery = Math.max(1, Math.ceil(points.length / 7));
    for (let i = 0; i < points.length; i++) {
      const isEdge = i === 0 || i === points.length - 1;
      if (i % labelEvery === 0 || (isEdge && points.length > 2 && i > labelEvery / 2)) {
        const cx = pad.l + (i + 0.5) * slotW;
        const lbl = svgNode('text', { class: 'svg-axis-text', x: cx.toFixed(1), y: H - 8, 'text-anchor': 'middle' });
        lbl.textContent = shortDay(points[i].day);
        svg.append(lbl);
      }
    }

    function activate(idx) {
      const p = points[idx];
      if (!p) return;
      state.activeCalorieDay = p.day;
      focusBand.setAttribute('x', (pad.l + idx * slotW).toFixed(1));
      focusBand.setAttribute('width', slotW.toFixed(1));
      focusBand.removeAttribute('hidden');
      renderCalorieReadout(p);
    }

    // Interactive invisible hit zones
    for (let i = 0; i < points.length; i++) {
      const hit = svgNode('rect', {
        class: 'svg-hit',
        x: (pad.l + i * slotW).toFixed(1),
        y: pad.t,
        width: slotW.toFixed(1),
        height: plotH,
        tabindex: '0',
        'aria-label': `${points[i].day} ${points[i].intake !== null ? `摄入 ${count(points[i].intake)} 千卡` : '无记餐'}`
      });
      hit.addEventListener('pointerenter', () => activate(i));
      hit.addEventListener('click', () => activate(i));
      hit.addEventListener('focus', () => activate(i));
      svg.append(hit);
    }

    host.append(svg);

    // Pre-select last point with data or kept active day
    const savedIdx = state.activeCalorieDay ? points.findIndex(p => p.day === state.activeCalorieDay) : -1;
    let initialIdx = savedIdx;
    if (initialIdx < 0) {
      for (let i = points.length - 1; i >= 0; i--) {
        if (points[i].intake !== null || points[i].burn !== null) { initialIdx = i; break; }
      }
    }
    if (initialIdx >= 0) activate(initialIdx);

    const intakeDays = points.filter(p => p.intake !== null).length;
    $('calorie-caption').textContent = `${points[0].day} 至 ${points.at(-1).day} · 展示 ${points.length} 天（${intakeDays} 天有饮食记录）${truncated ? ' · 已截取最近 45 个记录日' : ''}`;
  }

  function pickTrendMetric(daily) {
    const currentHasData = daily.some(r => number(r[state.trendMetric]) !== null);
    if (currentHasData || state.trendMetricLocked) return;
    for (const metric of ['weightKg', 'bodyFatPct', 'proteinG', 'steps']) {
      if (daily.some(r => number(r[metric]) !== null)) {
        state.trendMetric = metric;
        return;
      }
    }
  }

  function syncTrendTabs() {
    document.querySelectorAll('#trend-tabs button').forEach(btn => {
      const active = btn.dataset.metric === state.trendMetric;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
  }

  function renderTrendReadout(point, prevPoint, cfg) {
    const box = $('trend-readout');
    if (!point) {
      box.textContent = '悬停或点击节点查看精确数值与环比变化';
      return;
    }
    const delta = prevPoint ? Math.round((point.value - prevPoint.value) * 100) / 100 : null;
    const deltaText = delta === null ? '首条记录' : delta === 0 ? '较前次持平' : `较前次 ${signedAmount(delta, cfg.unit, cfg.digits)}`;
    box.textContent = `${point.day} ${weekdayLabel(point.day)} · ${cfg.label} ${amount(point.value, cfg.unit, cfg.digits)}（${deltaText}）`;
  }

  function renderTrendChart(daily) {
    pickTrendMetric(daily);
    syncTrendTabs();

    const metric = state.trendMetric;
    const cfg = TREND_METRICS[metric] || TREND_METRICS.weightKg;
    $('trend-title').textContent = cfg.title;

    const points = daily
      .map(row => ({ day: row.day, value: number(row[metric]), row }))
      .filter(p => p.value !== null)
      .reverse()
      .slice(-60);

    const summaryPill = $('trend-summary-pill');
    const host = $('trend-chart');
    host.replaceChildren();

    if (!points.length) {
      summaryPill.textContent = '无数据';
      summaryPill.className = 'pill pill-neutral';
      host.append(node('div', 'chart-empty', `此区间暂无${cfg.label}记录`));
      $('trend-caption').textContent = `切换上方指标标签可查看其他有记录的数据曲线`;
      renderTrendReadout(null, null, cfg);
      return;
    }

    const first = points[0];
    const last = points.at(-1);
    const totalDelta = points.length >= 2 ? Math.round((last.value - first.value) * 10) / 10 : null;
    summaryPill.textContent = `最新 ${amount(last.value, cfg.unit, cfg.digits)}`;
    summaryPill.className = 'pill pill-neutral';

    const vals = points.map(p => p.value);
    const refTarget = metric === 'proteinG'
      ? (state.data.selectedUser?.targets?.proteinG ?? null)
      : (cfg.refValue ?? null);
    const allVals = refTarget !== null ? [...vals, refTarget] : vals;
    let min = Math.min(...allVals);
    let max = Math.max(...allVals);
    if (metric === 'steps' || metric === 'proteinG') min = Math.min(0, min);
    if (max === min) {
      const padVal = metric === 'steps' ? 1000 : 1;
      min = Math.max(0, min - padVal);
      max += padVal;
    } else {
      const span = max - min;
      min = metric === 'steps' || metric === 'proteinG' ? Math.max(0, min - span * 0.12) : min - span * 0.16;
      max += span * 0.16;
    }

    const W = 620, H = 220;
    const pad = { l: 48, r: 16, t: 16, b: 30 };
    const plotW = W - pad.l - pad.r;
    const plotH = H - pad.t - pad.b;

    const firstMs = Date.parse(`${first.day}T00:00:00Z`);
    const lastMs = Date.parse(`${last.day}T00:00:00Z`);
    const daySpan = lastMs - firstMs;
    const xAt = (day, idx) => daySpan > 0
      ? pad.l + ((Date.parse(`${day}T00:00:00Z`) - firstMs) / daySpan) * plotW
      : pad.l + (points.length === 1 ? plotW / 2 : (idx / (points.length - 1)) * plotW);
    const yAt = val => pad.t + plotH - ((val - min) / (max - min)) * plotH;

    const svg = svgNode('svg', { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'xMidYMid meet' });

    // 4 horizontal gridlines
    for (let i = 0; i <= 3; i++) {
      const ratio = i / 3;
      const val = min + (max - min) * ratio;
      const y = yAt(val);
      svg.append(svgNode('line', { class: 'svg-grid', x1: pad.l, x2: W - pad.r, y1: y.toFixed(1), y2: y.toFixed(1) }));
      const lbl = svgNode('text', { class: 'svg-axis-text', x: pad.l - 7, y: (y + 3.5).toFixed(1), 'text-anchor': 'end' });
      lbl.textContent = amount(val, '', cfg.digits);
      svg.append(lbl);
    }

    // Optional reference line
    let refLabelNode = null;
    if (refTarget !== null && refTarget >= min && refTarget <= max) {
      const ry = yAt(refTarget);
      svg.append(svgNode('line', { class: 'svg-ref-line', x1: pad.l, x2: W - pad.r, y1: ry.toFixed(1), y2: ry.toFixed(1) }));
      const putLeft = Math.abs(first.value - refTarget) > Math.abs(last.value - refTarget);
      refLabelNode = svgNode('text', {
        class: 'svg-target-tag',
        x: putLeft ? pad.l + 6 : W - pad.r - 2,
        y: Math.max(pad.t + 10, ry - 5).toFixed(1),
        'text-anchor': putLeft ? 'start' : 'end'
      });
      refLabelNode.textContent = cfg.refLabel || `目标 ${amount(refTarget, cfg.unit, cfg.digits)}`;
    }

    const coords = points.map((p, idx) => ({
      ...p,
      x: xAt(p.day, idx),
      y: yAt(p.value)
    }));

    const linePath = coords.map((c, idx) => `${idx ? 'L' : 'M'}${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(' ');
    if (coords.length >= 2) {
      const baseY = (pad.t + plotH).toFixed(1);
      const areaPath = `${linePath} L${coords.at(-1).x.toFixed(1)},${baseY} L${coords[0].x.toFixed(1)},${baseY} Z`;
      svg.append(svgNode('path', { class: `svg-area ${cfg.tone}`, d: areaPath }));
      svg.append(svgNode('path', { class: `svg-line ${cfg.tone}`, d: linePath }));
    }

    const crosshair = svgNode('line', { class: 'svg-crosshair', x1: 0, x2: 0, y1: pad.t, y2: pad.t + plotH, hidden: 'true' });
    svg.append(crosshair);

    for (const c of coords) {
      svg.append(svgNode('circle', { class: `svg-dot ${cfg.tone}`, cx: c.x.toFixed(1), cy: c.y.toFixed(1), r: coords.length > 25 ? 3 : 4 }));
    }
    const activeHalo = svgNode('circle', { class: `svg-dot ${cfg.tone}`, cx: 0, cy: 0, r: 6.5, hidden: 'true' });
    svg.append(activeHalo);
    if (refLabelNode) svg.append(refLabelNode);

    // X axis start / mid / end labels
    const tickIndices = coords.length === 1 ? [0] : coords.length <= 3 ? coords.map((_, i) => i) : [0, Math.floor((coords.length - 1) / 2), coords.length - 1];
    for (const idx of tickIndices) {
      const c = coords[idx];
      const anchor = idx === 0 && coords.length > 1 ? 'start' : idx === coords.length - 1 && coords.length > 1 ? 'end' : 'middle';
      const lbl = svgNode('text', { class: 'svg-axis-text', x: c.x.toFixed(1), y: H - 8, 'text-anchor': anchor });
      lbl.textContent = shortDay(c.day);
      svg.append(lbl);
    }

    function activate(idx) {
      const c = coords[idx];
      if (!c) return;
      state.activeTrendDay = c.day;
      crosshair.setAttribute('x1', c.x.toFixed(1));
      crosshair.setAttribute('x2', c.x.toFixed(1));
      crosshair.removeAttribute('hidden');
      activeHalo.setAttribute('cx', c.x.toFixed(1));
      activeHalo.setAttribute('cy', c.y.toFixed(1));
      activeHalo.removeAttribute('hidden');
      renderTrendReadout(c, idx > 0 ? coords[idx - 1] : null, cfg);
    }

    // Hit bands computed via Voronoi midpoints between coords
    for (let i = 0; i < coords.length; i++) {
      const leftBound = i === 0 ? pad.l : (coords[i - 1].x + coords[i].x) / 2;
      const rightBound = i === coords.length - 1 ? W - pad.r : (coords[i].x + coords[i + 1].x) / 2;
      const hit = svgNode('rect', {
        class: 'svg-hit',
        x: leftBound.toFixed(1),
        y: pad.t,
        width: Math.max(8, rightBound - leftBound).toFixed(1),
        height: plotH,
        tabindex: '0',
        'aria-label': `${coords[i].day} ${cfg.label} ${amount(coords[i].value, cfg.unit, cfg.digits)}`
      });
      hit.addEventListener('pointerenter', () => activate(i));
      hit.addEventListener('click', () => activate(i));
      hit.addEventListener('focus', () => activate(i));
      svg.append(hit);
    }

    host.append(svg);

    const savedIdx = state.activeTrendDay ? coords.findIndex(c => c.day === state.activeTrendDay) : -1;
    activate(savedIdx >= 0 ? savedIdx : coords.length - 1);

    const deltaCaption = totalDelta !== null ? ` · 区间变化 ${signedAmount(totalDelta, cfg.unit, cfg.digits)}` : '';
    $('trend-caption').textContent = `${first.day} 至 ${last.day} · 共 ${points.length} 次有效记录${deltaCaption}`;
  }

  function buildPrevValueMap(daily, field) {
    const prevDelta = new Map();
    let last = null;
    for (let i = daily.length - 1; i >= 0; i--) {
      const row = daily[i];
      const val = number(row[field]);
      if (val !== null) {
        if (last !== null) prevDelta.set(row.day, Math.round((val - last) * 10) / 10);
        last = val;
      }
    }
    return prevDelta;
  }

  function jumpToDay(day) {
    const daily = state.data?.daily || [];
    const idx = daily.findIndex(r => r.day === day);
    if (idx < 0) return;
    if (state.tab !== 'daily') setTab('daily');
    if (idx >= state.visible) state.visible = idx + 1;
    state.expandedDays.add(day);
    state.flashDay = day;
    renderTable();
    const targetRow = $('table-body').querySelector(`tr[data-day="${day}"]`);
    if (targetRow) targetRow.scrollIntoView({ behavior: 'smooth', block: 'center' });
    if (state.flashTimer) clearTimeout(state.flashTimer);
    state.flashTimer = setTimeout(() => {
      state.flashDay = null;
      $('table-body').querySelectorAll('.row-flash').forEach(tr => tr.classList.remove('row-flash'));
    }, 2400);
  }

  function appendCell(tr, heading, contentFn) {
    const td = node('td');
    td.setAttribute('data-label', heading);
    contentFn(td);
    tr.append(td);
  }

  function buildAppleSyncSwitch({
    checked = false,
    labelOn = '已同步',
    labelOff = '未同步',
    partialText = '',
    title = '',
    ariaLabel = '切换 Apple 健康同步状态',
    disabled = false,
    onToggle
  } = {}) {
    const label = node('label', checked ? 'sync-switch is-synced' : 'sync-switch');
    if (title) label.title = title;
    const input = node('input', 'sync-switch-input');
    input.type = 'checkbox';
    input.checked = Boolean(checked);
    input.disabled = Boolean(disabled);
    input.setAttribute('role', 'switch');
    input.setAttribute('aria-label', ariaLabel);
    input.setAttribute('aria-checked', String(Boolean(checked)));
    const track = node('span', 'sync-switch-track');
    track.setAttribute('aria-hidden', 'true');
    const textEl = node('span', 'sync-switch-text', checked ? labelOn : (partialText || labelOff));
    input.addEventListener('change', async () => {
      const nextSynced = input.checked;
      input.setAttribute('aria-checked', String(nextSynced));
      input.disabled = true;
      label.classList.toggle('is-busy', true);
      label.classList.toggle('is-synced', nextSynced);
      textEl.textContent = nextSynced ? labelOn : labelOff;
      const ok = await onToggle(nextSynced);
      if (!ok) {
        input.checked = !nextSynced;
        input.setAttribute('aria-checked', String(!nextSynced));
        label.classList.toggle('is-synced', !nextSynced);
        textEl.textContent = !nextSynced ? labelOn : (partialText || labelOff);
        input.disabled = false;
        label.classList.toggle('is-busy', false);
      }
    });
    label.append(input, track, textEl);
    return { label, input, textEl };
  }

  function mealSyncControl(meal) {
    const wrap = node('div', 'sync-switch-row');
    const isSynced = Boolean(meal?.appleSyncedAt);
    const sw = buildAppleSyncSwitch({
      checked: isSynced,
      labelOn: '已同步',
      labelOff: '未同步',
      title: isSynced
        ? `已同步到 Apple 健康（${stamp(meal.appleSyncedAt)}），点击可改为未同步并重新加入待写回队列`
        : '当前未同步到 Apple 健康，点击可直接标记为已同步（并移出待写回队列）',
      ariaLabel: `切换「${meal?.summary || meal?.day || '餐食'}」Apple 健康同步状态`,
      onToggle: nextSynced => setAppleSyncStatusAction(
        {
          ids: [meal.id],
          synced: nextSynced,
          removeFromQueue: true,
          queueWhenUnsynced: !nextSynced
        },
        nextSynced
          ? `已将「${meal?.summary || '该餐食'}」标记为已同步到 Apple 健康。`
          : `已将「${meal?.summary || '该餐食'}」改为未同步，并加入 Apple 健康待写回队列。`
      )
    });
    wrap.append(sw.label);
    if (meal?.appleQueued && !isSynced) wrap.append(pill('待写回', 'pill-blue'));
    return wrap;
  }

  function formSwitchField(name, labelText, checked = false, { hint = '', labelOn = '已同步', labelOff = '未同步' } = {}) {
    const label = node('label', checked ? 'form-switch is-synced' : 'form-switch');
    const copy = node('span', 'form-switch-copy');
    copy.append(node('strong', '', labelText));
    if (hint) copy.append(node('small', '', hint));
    const ctrl = node('span', 'form-switch-control');
    const input = node('input', 'sync-switch-input');
    input.type = 'checkbox';
    input.name = name;
    input.checked = Boolean(checked);
    input.setAttribute('role', 'switch');
    input.setAttribute('aria-checked', String(Boolean(checked)));
    const track = node('span', 'sync-switch-track');
    track.setAttribute('aria-hidden', 'true');
    const stateText = node('span', '', checked ? labelOn : labelOff);
    const syncState = () => {
      const on = Boolean(input.checked);
      input.setAttribute('aria-checked', String(on));
      label.classList.toggle('is-synced', on);
      stateText.textContent = on ? labelOn : labelOff;
    };
    input.addEventListener('change', syncState);
    ctrl.append(input, track, stateText);
    label.append(copy, ctrl);
    return { label, input, syncState };
  }

  function validTimeInput(value, fallback = '12:00') {
    const raw = timeOnly(value).replace(/^24:/, '00:');
    return /^([01]\d|2[0-3]):[0-5]\d$/.test(raw) ? raw : fallback;
  }

  async function apiWrite(url, method, payload) {
    const response = await fetch(url, {
      method,
      credentials: 'same-origin',
      cache: 'no-store',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Request': '1'
      },
      body: JSON.stringify(payload)
    });
    let resBody = null;
    try { resBody = await response.json(); } catch { resBody = null; }
    if (response.status === 401) throw new Error('登录已过期，请刷新页面并重新登录管理后台。');
    if (!response.ok) throw new Error(resBody?.error || `操作失败（HTTP ${response.status}）`);
    return resBody || { ok: true };
  }

  function setModalNotice(message = '', isError = false) {
    const box = $('editor-modal-notice');
    box.hidden = !message;
    box.className = isError ? 'modal-notice is-error' : 'modal-notice';
    box.textContent = message;
  }

  function setModalBusy(busy) {
    state.modalBusy = busy;
    $('editor-modal-close').disabled = busy;
    for (const btn of $('editor-modal').querySelectorAll('button')) {
      btn.disabled = busy && !btn.dataset.keepEnabled;
    }
  }

  function closeEditorModal(force = false) {
    if (state.modalBusy && !force) return;
    state.modalBusy = false;
    state.modalMode = '';
    state.appleExport = null;
    state.applePacketToken = null;
    $('editor-modal').hidden = true;
    setModalNotice('');
    $('editor-modal-body').replaceChildren();
    $('editor-modal-foot').replaceChildren();
  }

  function openEditorModal({ kicker, title, mode }) {
    state.modalMode = mode;
    $('editor-modal-kicker').textContent = kicker;
    $('editor-modal-title').textContent = title;
    setModalNotice('');
    $('editor-modal-body').replaceChildren();
    $('editor-modal-foot').replaceChildren();
    $('editor-modal').hidden = false;
  }

  function formInputField(name, labelText, { type = 'text', value = '', min, max, step, placeholder = '', full = false, required = false } = {}) {
    const label = node('label', full ? 'form-field form-field-full' : 'form-field');
    label.append(node('span', '', labelText));
    const input = node('input');
    input.name = name;
    input.type = type;
    if (value !== undefined && value !== null && value !== '') input.value = String(value);
    if (min !== undefined) input.min = String(min);
    if (max !== undefined) input.max = String(max);
    if (step !== undefined) input.step = String(step);
    if (placeholder) input.placeholder = placeholder;
    if (required) input.required = true;
    label.append(input);
    return { label, input };
  }

  function formSelectField(name, labelText, options, value = '', { full = false } = {}) {
    const label = node('label', full ? 'form-field form-field-full' : 'form-field');
    label.append(node('span', '', labelText));
    const select = node('select');
    select.name = name;
    for (const [optVal, optLabel] of options) {
      const opt = node('option', '', optLabel);
      opt.value = optVal;
      if (String(optVal) === String(value)) opt.selected = true;
      select.append(opt);
    }
    label.append(select);
    return { label, select };
  }

  function formCheckboxField(name, labelText, checked = false) {
    const label = node('label', 'form-check');
    const input = node('input');
    input.type = 'checkbox';
    input.name = name;
    input.checked = Boolean(checked);
    label.append(input, node('span', '', labelText));
    return { label, input };
  }

  function makeButton(labelText, className, handler) {
    const btn = node('button', className, labelText);
    btn.type = 'button';
    btn.addEventListener('click', handler);
    return btn;
  }

  async function runModalTask(taskFn, { closeOnSuccess = true, statusMessage = '已保存。' } = {}) {
    if (state.modalBusy) return;
    setModalNotice('');
    setModalBusy(true);
    try {
      const result = await taskFn();
      await load();
      if (closeOnSuccess) closeEditorModal(true);
      if (statusMessage) setStatus(typeof statusMessage === 'function' ? statusMessage(result) : statusMessage);
      return result;
    } catch (error) {
      setModalNotice(error.message || '操作失败，请检查输入后重试。', true);
      return null;
    } finally {
      setModalBusy(false);
    }
  }

  async function enqueueAppleAction(payload, message) {
    if (!state.userId) return;
    try {
      setStatus('正在加入 Apple 健康同步队列…');
      const res = await apiWrite('/api/health-monitor/apple-sync', 'POST', {
        action: 'enqueue',
        userId: state.userId,
        ...payload
      });
      await load();
      setStatus(message || `已加入写回队列 ${res.queuedCount ?? 0} 条，当前待写回 ${res.totalPending ?? 0} 条。`);
    } catch (error) {
      setStatus(error.message || '加入队列失败。', true);
    }
  }

  async function setAppleSyncStatusAction(payload, message) {
    if (!state.userId) return false;
    try {
      setStatus(payload.synced ? '正在更新为已同步到 Apple 健康…' : '正在更新为未同步到 Apple 健康…');
      await apiWrite('/api/health-monitor/apple-sync', 'POST', {
        action: 'set-sync-status',
        userId: state.userId,
        ...payload
      });
      await load();
      setStatus(message || (payload.synced ? '已标记为已同步到 Apple 健康。' : '已设为未同步到 Apple 健康。'));
      return true;
    } catch (error) {
      setStatus(error.message || '更新 Apple 健康同步状态失败。', true);
      return false;
    }
  }

  async function deleteMealAction(meal) {
    if (!state.userId || !meal?.id) return;
    if (!window.confirm(`确认删除「${meal.summary || meal.day}」这条餐食记录？`)) return;
    try {
      setStatus('正在删除餐食记录…');
      await apiWrite('/api/health-monitor/meals', 'DELETE', {
        userId: state.userId,
        day: meal.day,
        mealId: meal.id
      });
      await load();
      setStatus('已删除餐食记录。');
    } catch (error) {
      setStatus(error.message || '删除餐食失败。', true);
    }
  }

  function openProfileModal() {
    const user = state.data?.selectedUser;
    if (!user) return;
    const p = user.profile || {};
    const ratios = p.mealRatios || {};
    openEditorModal({ kicker: 'ARCHIVE EDITOR', title: `编辑健康档案 · ${user.userName || `QQ ${user.userId}`}`, mode: 'profile' });

    const form = node('form', 'editor-form');
    const grid = node('div', 'form-grid');
    const fName = formInputField('userName', '用户姓名/昵称', { value: user.userName || '', placeholder: '例如：张三' });
    const fSex = formSelectField('sex', '性别', [['male', '男'], ['female', '女']], p.sex || 'male');
    const fAge = formInputField('age', '年龄 (岁)', { type: 'number', value: p.age ?? 25, min: 12, max: 100, step: 1, required: true });
    const fHeight = formInputField('heightCm', '身高 (cm)', { type: 'number', value: p.heightCm ?? 170, min: 100, max: 230, step: 0.1, required: true });
    const fWeight = formInputField('weightKg', '当前体重 (kg)', { type: 'number', value: p.weightKg ?? 65, min: 30, max: 250, step: 0.1, required: true });
    const fBf = formInputField('bodyFatPct', '体脂率 (%) 选填', { type: 'number', value: p.bodyFatPct ?? '', min: 3, max: 60, step: 0.1, placeholder: '留空不按体脂算 BMR' });
    const fGoal = formSelectField('goal', '健康目标', [['cut', '减脂'], ['maintain', '维持'], ['bulk', '增肌']], p.goal || 'maintain');
    const fActivity = formSelectField('activityLevel', '活动强度', [
      ['sedentary', '久坐（办公室/几乎不运动）'],
      ['light', '轻度（每周 1–3 次）'],
      ['moderate', '中度（每周 3–5 次）'],
      ['active', '高度（每周 6–7 次）'],
      ['very_active', '极高（双练/体力劳动）']
    ], p.activityLevel || 'light');
    const fDiet = formSelectField('dietStyle', '饮食方式', [
      ['balanced', '日常均衡'],
      ['takeout', '外食食堂'],
      ['high_protein', '高蛋白强化'],
      ['light_fasting', '轻食控碳']
    ], p.dietStyle || 'balanced');
    const fRatioB = formInputField('ratioB', '早餐热量占比', { type: 'number', value: ratios.breakfast ?? 0.3, min: 0.1, max: 0.65, step: 0.05 });
    const fRatioL = formInputField('ratioL', '午餐热量占比', { type: 'number', value: ratios.lunch ?? 0.4, min: 0.1, max: 0.65, step: 0.05 });
    const fRatioD = formInputField('ratioD', '晚餐热量占比', { type: 'number', value: ratios.dinner ?? 0.3, min: 0.1, max: 0.65, step: 0.05 });
    const fDislikes = formInputField('dislikes', '忌口食物（逗号或顿号分隔）', {
      value: Array.isArray(p.dislikes) ? p.dislikes.join('、') : '',
      placeholder: '例如：香菜、海鲜、辣',
      full: true
    });
    grid.append(
      fName.label, fSex.label, fAge.label, fHeight.label, fWeight.label, fBf.label,
      fGoal.label, fActivity.label, fDiet.label, fRatioB.label, fRatioL.label, fRatioD.label,
      fDislikes.label
    );
    form.append(grid);
    $('editor-modal-body').append(form);

    const submit = async () => {
      await runModalTask(async () => {
        await apiWrite('/api/health-monitor/profile', 'PUT', {
          userId: user.userId,
          userName: fName.input.value.trim(),
          sex: fSex.select.value,
          age: Number(fAge.input.value),
          heightCm: Number(fHeight.input.value),
          weightKg: Number(fWeight.input.value),
          bodyFatPct: fBf.input.value.trim() === '' ? null : Number(fBf.input.value),
          goal: fGoal.select.value,
          activityLevel: fActivity.select.value,
          dietStyle: fDiet.select.value,
          dislikes: fDislikes.input.value.trim(),
          mealRatios: {
            breakfast: Number(fRatioB.input.value),
            lunch: Number(fRatioL.input.value),
            dinner: Number(fRatioD.input.value)
          }
        });
      }, { statusMessage: '已保存健康档案。' });
    };
    form.addEventListener('submit', event => { event.preventDefault(); submit(); });
    $('editor-modal-foot').append(
      makeButton('取消', 'action-button', () => closeEditorModal()),
      makeButton('保存档案', 'action-button action-primary', submit)
    );
    fName.input.focus();
  }

  function openMealModal({ mode = 'create', day = '', meal = null } = {}) {
    const user = state.data?.selectedUser;
    if (!user) return;
    const isEdit = mode === 'edit' && !!meal;
    const initialDay = meal?.day || day || state.to || state.data?.daily?.[0]?.day || beijingDay();
    openEditorModal({
      kicker: isEdit ? 'MEAL EDITOR' : 'NEW MEAL LOG',
      title: isEdit ? `编辑记餐 · ${meal.summary || meal.day}` : '新增历史/今日记餐',
      mode: isEdit ? 'meal-edit' : 'meal-create'
    });

    const form = node('form', 'editor-form');
    const grid = node('div', 'form-grid');
    const fDay = formInputField('day', '日期', { type: 'date', value: initialDay, required: true });
    const fTime = formInputField('time', '北京记录时间', { type: 'time', value: validTimeInput(meal?.loggedAt, '12:00'), required: true });
    const mealTypeOptions = [
      ['breakfast', '早餐'],
      ['lunch', '午餐'],
      ['dinner', '晚餐'],
      ['下午茶', '下午茶'],
      ['夜宵', '夜宵'],
      ['加餐', '加餐']
    ];
    const currentMealType = meal?.mealType || 'lunch';
    if (currentMealType && !mealTypeOptions.some(([optVal]) => optVal === currentMealType)) {
      mealTypeOptions.push([currentMealType, labels.mealType[currentMealType] || currentMealType]);
    }
    mealTypeOptions.push(['__custom__', '自定义标签…']);
    const fType = formSelectField('mealType', '餐别', mealTypeOptions, currentMealType);
    const fCustomType = formInputField('customMealType', '自定义餐别标签', {
      value: '',
      placeholder: '例如：练后餐、早午餐、a'
    });
    const syncCustomTypeVisibility = () => {
      const isCustom = fType.select.value === '__custom__';
      fCustomType.label.hidden = !isCustom;
      fCustomType.input.required = isCustom;
    };
    syncCustomTypeVisibility();
    fType.select.addEventListener('change', syncCustomTypeVisibility);

    const fCal = formInputField('calories', '热量 (kcal)', { type: 'number', value: meal?.calories ?? 500, min: 0, max: 20000, step: 1, required: true });
    const fSummary = formInputField('summary', '餐食名称 / 摘要', { value: meal?.summary || '', placeholder: '例如：鸡胸肉糙米饭套餐', full: true, required: true });
    const fPro = formInputField('proteinG', '蛋白质 (g)', { type: 'number', value: meal?.proteinG ?? 0, min: 0, max: 5000, step: 0.1 });
    const fCarb = formInputField('carbsG', '碳水 (g)', { type: 'number', value: meal?.carbsG ?? 0, min: 0, max: 5000, step: 0.1 });
    const fFat = formInputField('fatG', '脂肪 (g)', { type: 'number', value: meal?.fatG ?? 0, min: 0, max: 5000, step: 0.1 });
    grid.append(fDay.label, fTime.label, fType.label, fCustomType.label, fCal.label, fSummary.label, fPro.label, fCarb.label, fFat.label);

    const initialSynced = isEdit ? Boolean(meal.appleSyncedAt) : false;
    const cSynced = formSwitchField(
      'appleSynced',
      'Apple 健康同步状态',
      initialSynced,
      { hint: '开启表示该记录已在 Apple 健康中同步，保存时自动移出待写回队列' }
    );
    const cQueue = formCheckboxField(
      'queueApple',
      '保存后加入/更新 Apple 健康写回队列（按上面日期时间写入）',
      initialSynced ? false : (isEdit ? Boolean(meal.appleQueued) : true)
    );
    cSynced.input.addEventListener('change', () => {
      if (cSynced.input.checked) cQueue.input.checked = false;
    });
    cQueue.input.addEventListener('change', () => {
      if (cQueue.input.checked && cSynced.input.checked) {
        cSynced.input.checked = false;
        cSynced.syncState();
      }
    });
    form.append(grid, cSynced.label, cQueue.label);
    $('editor-modal-body').append(form);

    const submit = async () => {
      const chosenMealType = fType.select.value === '__custom__'
        ? fCustomType.input.value.trim()
        : fType.select.value;
      if (!fDay.input.value || !fSummary.input.value.trim() || !chosenMealType) {
        setModalNotice('请填写日期、餐别标签和餐食名称。', true);
        return;
      }
      const chosenDay = fDay.input.value;
      const outOfRange = (state.from && chosenDay < state.from) || (state.to && chosenDay > state.to);
      await runModalTask(async () => {
        if (isEdit) {
          await apiWrite('/api/health-monitor/meals', 'PUT', {
            userId: user.userId,
            day: meal.day,
            targetDay: chosenDay,
            mealId: meal.id,
            time: fTime.input.value,
            mealType: chosenMealType,
            summary: fSummary.input.value.trim(),
            calories: Number(fCal.input.value || 0),
            proteinG: Number(fPro.input.value || 0),
            carbsG: Number(fCarb.input.value || 0),
            fatG: Number(fFat.input.value || 0),
            appleSynced: cSynced.input.checked,
            queueApple: cSynced.input.checked ? false : cQueue.input.checked
          });
        } else {
          await apiWrite('/api/health-monitor/meals', 'POST', {
            userId: user.userId,
            day: chosenDay,
            time: fTime.input.value,
            mealType: chosenMealType,
            summary: fSummary.input.value.trim(),
            calories: Number(fCal.input.value || 0),
            proteinG: Number(fPro.input.value || 0),
            carbsG: Number(fCarb.input.value || 0),
            fatG: Number(fFat.input.value || 0),
            appleSynced: cSynced.input.checked,
            queueApple: cSynced.input.checked ? false : cQueue.input.checked
          });
        }
      }, {
        statusMessage: outOfRange
          ? `已保存（${chosenDay}）；该日期在当前筛选区间外，可点击“全部历史”查看。`
          : `已保存 ${chosenDay} 餐食记录。`
      });
    };

    form.addEventListener('submit', event => { event.preventDefault(); submit(); });
    const foot = $('editor-modal-foot');
    if (isEdit) {
      foot.append(makeButton('删除记录', 'action-button row-action-danger', async () => {
        if (!window.confirm(`确认删除「${meal.summary || meal.day}」这条餐食记录？`)) return;
        await runModalTask(async () => {
          await apiWrite('/api/health-monitor/meals', 'DELETE', {
            userId: user.userId,
            day: meal.day,
            mealId: meal.id
          });
        }, { statusMessage: '已删除餐食记录。' });
      }));
    }
    foot.append(
      makeButton('取消', 'action-button', () => closeEditorModal()),
      makeButton(isEdit ? '保存修改' : '确认新增', 'action-button action-primary', submit)
    );
    fSummary.input.focus();
  }

  function openDailyModal(initialDay = '') {
    const user = state.data?.selectedUser;
    if (!user) return;
    const dailyByDay = new Map((state.data?.daily || []).map(r => [r.day, r]));
    const startDay = initialDay || state.to || state.data?.daily?.[0]?.day || beijingDay();
    openEditorModal({ kicker: 'DAILY VITALS & APPLE METRICS', title: '编辑每日体征与 Apple 指标', mode: 'daily' });

    const form = node('form', 'editor-form');
    const grid = node('div', 'form-grid');
    const fDay = formInputField('day', '日期', { type: 'date', value: startDay, required: true });
    const fWeight = formInputField('weightKg', '体重 (kg，留空清除)', { type: 'number', min: 30, max: 250, step: 0.1 });
    const fBf = formInputField('bodyFatPct', '体脂率 (%，留空清除)', { type: 'number', min: 3, max: 60, step: 0.1 });
    const fSteps = formInputField('steps', '步数 (步，留空清除)', { type: 'number', min: 0, max: 200000, step: 1 });
    const fActive = formInputField('activeEnergyKcal', '活动能量 (kcal，留空清除)', { type: 'number', min: 0, max: 15000, step: 1 });
    const fResting = formInputField('restingEnergyKcal', '静息能量 (kcal，留空清除)', { type: 'number', min: 0, max: 15000, step: 1 });
    const fDietKcal = formInputField('dietaryEnergyKcal', 'Apple 饮食能量 (kcal)', { type: 'number', min: 0, max: 20000, step: 1 });
    const fDietPro = formInputField('proteinG', 'Apple 蛋白质 (g)', { type: 'number', min: 0, max: 5000, step: 0.1 });

    const fillDayValues = day => {
      const row = dailyByDay.get(day) || {};
      fWeight.input.value = number(row.weightKg) ?? '';
      fBf.input.value = number(row.bodyFatPct) ?? '';
      fSteps.input.value = number(row.steps) ?? '';
      fActive.input.value = number(row.activeEnergyKcal) ?? '';
      fResting.input.value = number(row.restingEnergyKcal) ?? '';
      fDietKcal.input.value = number(row.dietaryEnergyKcal) ?? '';
      fDietPro.input.value = number(row.appleProteinG) ?? '';
    };
    fillDayValues(startDay);
    fDay.input.addEventListener('change', () => fillDayValues(fDay.input.value));

    grid.append(fDay.label, fWeight.label, fBf.label, fSteps.label, fActive.label, fResting.label, fDietKcal.label, fDietPro.label);
    const cProfile = formCheckboxField('syncCurrentProfile', '将填写的体重/体脂同步到用户当前最新档案（补录旧日期通常不选）', false);
    const cSynced = formSwitchField(
      'appleSynced',
      '当日体重/体脂 Apple 健康同步状态',
      false,
      { hint: '开启表示当天体重/体脂已同步到 Apple 健康，不再加入待写回队列' }
    );
    const cQueue = formCheckboxField('queueApple', '将当天体重/体脂加入 Apple 健康写回队列（按当天 12:00 写入）', false);
    cSynced.input.addEventListener('change', () => {
      if (cSynced.input.checked) cQueue.input.checked = false;
    });
    cQueue.input.addEventListener('change', () => {
      if (cQueue.input.checked && cSynced.input.checked) {
        cSynced.input.checked = false;
        cSynced.syncState();
      }
    });

    const syncDayToggleState = day => {
      const row = dailyByDay.get(day) || {};
      cSynced.input.checked = Boolean(row.appleVitalSyncedAt);
      cSynced.syncState();
      cQueue.input.checked = !cSynced.input.checked && Boolean(row.appleVitalQueued);
    };
    syncDayToggleState(startDay);
    fDay.input.addEventListener('change', () => syncDayToggleState(fDay.input.value));

    form.append(grid, cProfile.label, cSynced.label, cQueue.label);
    $('editor-modal-body').append(form);

    const optNum = inputEl => inputEl.value.trim() === '' ? null : Number(inputEl.value);
    const submit = async () => {
      if (!fDay.input.value) {
        setModalNotice('请选择日期。', true);
        return;
      }
      const chosenDay = fDay.input.value;
      const outOfRange = (state.from && chosenDay < state.from) || (state.to && chosenDay > state.to);
      await runModalTask(async () => {
        await apiWrite('/api/health-monitor/daily', 'PUT', {
          userId: user.userId,
          day: chosenDay,
          metrics: {
            weightKg: optNum(fWeight.input),
            bodyFatPct: optNum(fBf.input),
            steps: optNum(fSteps.input),
            activeEnergyKcal: optNum(fActive.input),
            restingEnergyKcal: optNum(fResting.input),
            dietaryEnergyKcal: optNum(fDietKcal.input),
            proteinG: optNum(fDietPro.input)
          },
          syncCurrentProfile: cProfile.input.checked,
          appleSynced: cSynced.input.checked,
          queueApple: cSynced.input.checked ? false : cQueue.input.checked
        });
      }, {
        statusMessage: outOfRange
          ? `已保存 ${chosenDay} 每日指标；该日期在当前筛选区间外，可点击“全部历史”查看。`
          : `已更新 ${chosenDay} 每日指标。`
      });
    };
    form.addEventListener('submit', event => { event.preventDefault(); submit(); });
    $('editor-modal-foot').append(
      makeButton('取消', 'action-button', () => closeEditorModal()),
      makeButton('保存当日指标', 'action-button action-primary', submit)
    );
  }

  async function copyTextToClipboard(text) {
    const textarea = document.createElement('textarea');
    textarea.className = 'sr-only-copy';
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    document.body.append(textarea);
    textarea.focus();
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    let copied = false;
    try {
      copied = document.execCommand('copy');
    } catch {
      copied = false;
    }
    textarea.remove();
    if (copied) return true;
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  function downloadJsonText(filename, text) {
    const blob = new Blob([text], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function renderAppleSyncModalContent() {
    const user = state.data?.selectedUser;
    if (!user) return;
    state.applePacketToken = null;
    state.appleExport = null;
    const pending = Array.isArray(user.pendingAppleSync) ? user.pendingAppleSync : [];
    const unsyncedCounts = user.unsyncedCounts || { meals: 0, vitals: 0, total: 0 };
    const body = $('editor-modal-body');
    const foot = $('editor-modal-foot');
    body.replaceChildren();
    foot.replaceChildren();

    const scopeLabel = state.from || state.to
      ? `当前筛选范围（${state.from || '起始'} ~ ${state.to || '至今'}）`
      : '当前范围（全部历史）';

    // Section 1: Zero-config unsynced export packet + one-tap iOS Shortcut launch
    const quickSec = node('section', 'sync-section sync-section-featured');
    const quickHead = node('div', 'sync-section-head');
    quickHead.append(node('h4', '', '1. 免配置快捷导入（生成未同步数据包 → 快捷指令直接写入）'));
    const shortcutLink = node('a', 'action-button action-button-link', '📥 下载免配置快捷指令 (.shortcut)');
    shortcutLink.href = '/downloads/health-import-unsynced-to-apple.shortcut';
    quickHead.append(shortcutLink);
    quickSec.append(quickHead);

    const summaryBox = node(
      'div',
      'unsynced-summary',
      `当前未同步统计：未同步餐食 ${count(unsyncedCounts.meals ?? 0)} 条 · 未同步体重/体脂 ${count(unsyncedCounts.vitals ?? 0)} 天 · 共 ${count(unsyncedCounts.total ?? 0)} 项待写回 Apple 健康（无需配置服务器地址和 Token）。`
    );

    const qScope = formSelectField('packetScope', '生成数据范围', [
      ['all', '全部历史记录（不限日期）'],
      ['range', scopeLabel]
    ], 'all', { full: true });
    const qMeals = formCheckboxField('packetMeals', '包含餐食热量与三大营养素（按每餐原时间写入）', true);
    const qVitals = formCheckboxField('packetVitals', '包含每日体重与体脂记录（按每天 12:00 写入）', true);
    const qOnlyUnsynced = formCheckboxField('packetOnlyUnsynced', '仅包含尚未写回过的记录（取消勾选可导出全部历史重导）', true);
    const shortcutNameKey = 'healthAppleImportShortcutName';
    let savedShortcutName = '';
    try { savedShortcutName = localStorage.getItem(shortcutNameKey) || ''; } catch { /* Private browsing may block storage. */ }
    const shortcutNameField = formInputField('shortcutName', 'iPhone 上的快捷指令名称', {
      value: savedShortcutName || '导入未同步记录到Apple健康', full: true
    });
    shortcutNameField.input.addEventListener('change', () => {
      try { localStorage.setItem(shortcutNameKey, shortcutNameField.input.value.trim()); } catch { /* Launch still works without persistence. */ }
    });

    const readQuickPayload = action => {
      const payload = {
        action,
        userId: user.userId,
        includeMeals: qMeals.input.checked,
        includeVitals: qVitals.input.checked,
        onlyUnsynced: qOnlyUnsynced.input.checked
      };
      if (qScope.select.value === 'range') {
        if (state.from) payload.from = state.from;
        if (state.to) payload.to = state.to;
      }
      return payload;
    };

    const runPacketTask = async (handler, successNoticeBuilder) => {
      if (state.modalBusy) return;
      state.appleExport = null;
      const packetToken = Symbol('apple-packet');
      state.applePacketToken = packetToken;
      launchActions.replaceChildren();
      setModalNotice('');
      setModalBusy(true);
      try {
        const res = await apiWrite('/api/health-monitor/apple-sync', 'POST', readQuickPayload('packet'));
        if (state.applePacketToken !== packetToken) return;
        const packet = res?.packet;
        const items = Array.isArray(packet?.items) ? packet.items : [];
        if (!items.length) {
          setModalNotice('当前条件下没有可导出的记录。若旧记录已显示同步而 Apple 健康缺记录，请先在页面顶部选定需要补写的日期，将生成范围改为“当前筛选范围”，再取消勾选“仅包含尚未写回过的记录”。');
          return;
        }
        const detail = handler(packet, packetToken);
        if (!detail?.deferExport) state.appleExport = { userId: user.userId, ids: items.map(item => String(item.id)) };
        if (successNoticeBuilder) setModalNotice(successNoticeBuilder(packet, detail));
      } catch (error) {
        if (state.applePacketToken === packetToken) setModalNotice(error.message || '生成未同步数据包失败。', true);
      } finally {
        if (state.applePacketToken === packetToken) setModalBusy(false);
      }
    };

    const quickActions = node('div', 'row-actions');
    const launchActions = node('div', 'row-actions');
    const makeLaunchLink = (name, url, packet, packetToken) => {
      const link = node('a', 'action-button action-button-link', `打开快捷指令「${name}」`);
      link.href = url;
      link.addEventListener('click', event => {
        if (state.applePacketToken !== packetToken) {
          event.preventDefault();
          return;
        }
        state.appleExport = { userId: user.userId, ids: packet.items.map(item => String(item.id)) };
      });
      return link;
    };
    const runShortcutBtn = makeButton('📲 准备快捷指令数据包', 'action-button action-primary', () =>
      runPacketTask((packet, packetToken) => {
        const jsonText = JSON.stringify(packet);
        const name = shortcutNameField.input.value.trim();
        if (!name) throw new Error('请先填写 iPhone 上的快捷指令名称。');
        try { localStorage.setItem(shortcutNameKey, name); } catch { /* Optional preference. */ }
        const shortcutName = encodeURIComponent(name);
        const textLaunchUrl = `shortcuts://run-shortcut?name=${shortcutName}&input=text&text=${encodeURIComponent(jsonText)}`;
        if (textLaunchUrl.length <= 2000) {
          launchActions.append(makeLaunchLink(name, textLaunchUrl, packet, packetToken));
          return { mode: 'text', name, deferExport: true };
        }
        const clipboardUrl = `shortcuts://run-shortcut?name=${shortcutName}&input=clipboard`;
        launchActions.append(makeButton('复制数据包', 'action-button action-apple', async () => {
          const copied = await copyTextToClipboard(jsonText);
          if (state.applePacketToken !== packetToken) return;
          if (!copied) {
            setModalNotice('复制到剪贴板失败。请下载 JSON，或允许剪贴板权限后重试。', true);
            return;
          }
          launchActions.replaceChildren(makeLaunchLink(name, clipboardUrl, packet, packetToken));
          state.appleExport = { userId: user.userId, ids: packet.items.map(item => String(item.id)) };
          setModalNotice(`已复制 ${packet.items.length} 条记录。请点“打开快捷指令「${name}」”写入 Apple 健康。`);
        }));
        return { mode: 'clipboard', name, deferExport: true };
      }, (packet, detail) => {
        const prefix = detail.mode === 'text'
          ? `已准备 ${packet.items.length} 条记录。请点“打开快捷指令「${detail.name}」”写入 Apple 健康。`
          : `已准备 ${packet.items.length} 条记录。请先点“复制数据包”，再点“打开快捷指令「${detail.name}」”。`;
        const suffix = ' 写入成功后，再点下方“仅标记本次导出为已写回”。';
        setStatus(prefix + suffix);
        return prefix + suffix;
      })
    );

    const copyPacketBtn = makeButton('📋 准备可复制数据包 (JSON)', 'action-button action-apple', () =>
      runPacketTask((packet, packetToken) => {
        const pretty = JSON.stringify(packet, null, 2);
        launchActions.append(makeButton('复制 JSON 到剪贴板', 'action-button action-apple', async () => {
          const copied = await copyTextToClipboard(pretty);
          if (state.applePacketToken !== packetToken) return;
          if (!copied) {
            setModalNotice('复制到剪贴板失败。请下载 JSON，或允许剪贴板权限后重试。', true);
            return;
          }
          state.appleExport = { userId: user.userId, ids: packet.items.map(item => String(item.id)) };
          const msg = `已复制 ${packet.items.length} 条未同步记录 JSON（餐食 ${packet.counts?.meals ?? 0} · 体征 ${packet.counts?.vitals ?? 0}），在 iPhone 运行「${shortcutNameField.input.value.trim() || '导入未同步记录到Apple健康'}」即可写入。`;
          setStatus(msg);
          setModalNotice(msg);
        }));
        return { deferExport: true };
      }, packet => {
        const msg = `已准备 ${packet.items.length} 条记录。请点“复制 JSON 到剪贴板”，再在 iPhone 运行快捷指令。`;
        setStatus(msg);
        return msg;
      })
    );

    const downloadPacketBtn = makeButton('⬇️ 下载未同步 JSON', 'action-button', () =>
      runPacketTask(packet => {
        const pretty = JSON.stringify(packet, null, 2);
        downloadJsonText(`health-unsynced-${user.userId}.json`, pretty);
      }, packet => {
        const msg = `已下载包含 ${packet.items.length} 条记录的 JSON 文件（在 iPhone「文件」App 分享给快捷指令亦可直接导入）。`;
        setStatus(msg);
        return msg;
      })
    );

    const markSyncedBtn = makeButton('✅ 仅标记本次导出为已写回', 'action-button', async () => {
      const exported = state.appleExport;
      if (!exported || exported.userId !== user.userId || !exported.ids.length) {
        setModalNotice('请先生成本次数据包；确认快捷指令成功写入后再标记。', true);
        return;
      }
      if (!window.confirm(`请确认这 ${exported.ids.length} 项已由快捷指令成功写入 Apple 健康。确认后仅标记本次导出的记录。`)) return;
      const res = await runModalTask(
        () => apiWrite('/api/health-monitor/apple-sync', 'POST', { action: 'mark-synced', userId: user.userId, ids: [...exported.ids] }),
        {
          closeOnSuccess: false,
          statusMessage: r => `已标记餐食 ${r.mealsMarked ?? 0} 条、体重/体脂 ${r.vitalsMarked ?? 0} 天为已写回。`
        }
      );
      if (res) {
        state.appleExport = null;
        renderAppleSyncModalContent();
        setModalNotice(`已标记餐食 ${res.mealsMarked ?? 0} 条、体重/体脂 ${res.vitalsMarked ?? 0} 天为已同步（并清理队列 ${res.removedFromQueue ?? 0} 条）。`);
      }
    });

    quickActions.append(runShortcutBtn, copyPacketBtn, downloadPacketBtn, markSyncedBtn);
    quickSec.append(summaryBox, qScope.label, qMeals.label, qVitals.label, qOnlyUnsynced.label, shortcutNameField.label, quickActions, launchActions);

    // Section 2: Custom batch Apple sync status override
    const statusSec = node('section', 'sync-section');
    const statusHead = node('div', 'sync-section-head');
    statusHead.append(node('h4', '', '2. 自定义批量 Apple 同步状态'));
    statusSec.append(statusHead);

    const sScope = formSelectField('statusScope', '修改范围', [
      ['range', scopeLabel],
      ['all', '全部历史记录（不限日期）']
    ], state.from || state.to ? 'range' : 'all', { full: true });
    const sMeals = formCheckboxField('statusIncludeMeals', '包含餐食记录', true);
    const sVitals = formCheckboxField('statusIncludeVitals', '包含每日体重与体脂记录', true);
    const sQueueOnUnsync = formCheckboxField('statusQueueOnUnsync', '设为“未同步”时同时加入 Apple 健康待写回队列', true);

    const buildBatchStatusPayload = synced => {
      const payload = {
        action: 'set-sync-status',
        userId: user.userId,
        synced,
        includeMeals: sMeals.input.checked,
        includeVitals: sVitals.input.checked,
        removeFromQueue: synced,
        queueWhenUnsynced: !synced && sQueueOnUnsync.input.checked
      };
      if (sScope.select.value === 'range') {
        if (state.from) payload.from = state.from;
        if (state.to) payload.to = state.to;
      }
      return payload;
    };

    const statusActions = node('div', 'row-actions');
    const batchMarkSyncedBtn = makeButton('批量标记为已同步', 'action-button', async () => {
      if (!sMeals.input.checked && !sVitals.input.checked) {
        setModalNotice('请至少勾选餐食或体重/体脂之一。', true);
        return;
      }
      const rangeDesc = sScope.select.value === 'range' ? scopeLabel : '全部历史记录';
      if (!window.confirm(`确认将「${rangeDesc}」中选定类型的记录全部标记为“已同步到 Apple 健康”？（同时移出待写回队列）`)) return;
      const res = await runModalTask(
        () => apiWrite('/api/health-monitor/apple-sync', 'POST', buildBatchStatusPayload(true)),
        {
          closeOnSuccess: false,
          statusMessage: r => `已标记餐食 ${r.mealsMarked ?? 0} 条、体征 ${r.vitalsMarked ?? 0} 天为已同步。`
        }
      );
      if (res) {
        renderAppleSyncModalContent();
        setModalNotice(`已标记餐食 ${res.mealsMarked ?? 0} 条、体重/体脂 ${res.vitalsMarked ?? 0} 天为已同步（并移出队列 ${res.removedFromQueue ?? 0} 条）。`);
      }
    });
    const batchMarkUnsyncedBtn = makeButton('批量设为未同步', 'action-button', async () => {
      if (!sMeals.input.checked && !sVitals.input.checked) {
        setModalNotice('请至少勾选餐食或体重/体脂之一。', true);
        return;
      }
      const rangeDesc = sScope.select.value === 'range' ? scopeLabel : '全部历史记录';
      const queueHint = sQueueOnUnsync.input.checked ? '并加入待写回队列' : '不加入待写回队列';
      if (!window.confirm(`确认将「${rangeDesc}」中选定类型的记录设为“未同步”（${queueHint}）？`)) return;
      const res = await runModalTask(
        () => apiWrite('/api/health-monitor/apple-sync', 'POST', buildBatchStatusPayload(false)),
        {
          closeOnSuccess: false,
          statusMessage: r => `已重置餐食 ${r.mealsUnmarked ?? 0} 条、体征 ${r.vitalsUnmarked ?? 0} 天为未同步（入队 ${r.queuedCount ?? 0} 条）。`
        }
      );
      if (res) {
        renderAppleSyncModalContent();
        setModalNotice(`已重置餐食 ${res.mealsUnmarked ?? 0} 条、体重/体脂 ${res.vitalsUnmarked ?? 0} 天为未同步，当前待写回队列共 ${res.totalPending ?? 0} 条。`);
      }
    });
    statusActions.append(batchMarkSyncedBtn, batchMarkUnsyncedBtn);
    statusSec.append(sScope.label, sMeals.label, sVitals.label, sQueueOnUnsync.label, statusActions);

    // Section 3: Existing server-backed queue enqueue
    const batchSec = node('section', 'sync-section');
    const batchHead = node('div', 'sync-section-head');
    batchHead.append(node('h4', '', '3. 联网队列批量入队（搭配「Bot 记餐写回 Apple 健康」）'));
    batchSec.append(batchHead);

    const fScope = formSelectField('scope', '入队时间范围', [
      ['all', '全部历史记录（不限日期）'],
      ['range', scopeLabel]
    ], 'all', { full: true });
    const cMeals = formCheckboxField('includeMeals', '包含餐食热量与三大营养素（按每餐记录时间写回）', true);
    const cUnsynced = formCheckboxField('onlyUnsynced', '仅入队尚未写回过的餐食（取消勾选可重复补写全部选中餐食）', true);
    const cVitals = formCheckboxField('includeVitals', '同时入队每日体重与体脂记录（按每天 12:00 写回）', true);

    const batchActions = node('div', 'row-actions');
    const enqueueBtn = makeButton('一键加入写回队列', 'action-button action-apple', async () => {
      const payload = {
        action: 'enqueue',
        userId: user.userId,
        includeMeals: cMeals.input.checked,
        includeVitals: cVitals.input.checked,
        onlyUnsynced: cUnsynced.input.checked
      };
      if (fScope.select.value === 'range') {
        if (state.from) payload.from = state.from;
        if (state.to) payload.to = state.to;
      }
      const res = await runModalTask(
        () => apiWrite('/api/health-monitor/apple-sync', 'POST', payload),
        {
          closeOnSuccess: false,
          statusMessage: r => `已入队 ${r.queuedCount ?? 0} 条记录，当前共 ${r.totalPending ?? 0} 条等待手机快捷指令写回。`
        }
      );
      if (res) {
        renderAppleSyncModalContent();
        setModalNotice(`本次加入 ${res.queuedCount ?? 0} 条，当前待写回队列共 ${res.totalPending ?? 0} 条。请在 iPhone 运行最新版「Bot 记餐写回 Apple 健康」快捷指令。`);
      }
    });
    batchActions.append(enqueueBtn);
    batchSec.append(fScope.label, cMeals.label, cUnsynced.label, cVitals.label, batchActions);

    const queueSec = node('section', 'sync-section');
    const queueHead = node('div', 'sync-section-head');
    queueHead.append(node('h4', '', `4. 当前待写回队列（${pending.length} 条）`));
    const clearBtn = makeButton('清空全部队列', 'row-action-btn row-action-danger', async () => {
      if (!window.confirm('确认清空全部待写回 Apple 健康的队列？')) return;
      const res = await runModalTask(
        () => apiWrite('/api/health-monitor/apple-sync', 'POST', { action: 'clear', userId: user.userId }),
        { closeOnSuccess: false, statusMessage: '已清空 Apple 健康待写回队列。' }
      );
      if (res) {
        renderAppleSyncModalContent();
        setModalNotice('已清空全部待写回队列。');
      }
    });
    clearBtn.disabled = pending.length === 0;
    queueHead.append(clearBtn);
    queueSec.append(queueHead);

    if (pending.length) {
      const list = node('div', 'sync-queue-list');
      for (const item of pending) {
        const rowEl = node('div', 'sync-queue-item');
        const main = node('div', 'sync-queue-main');
        const kindLabel = labels.mealType[item.mealType] || item.mealType || '记录';
        main.append(node('div', 'sync-queue-title', `${item.day || '—'} · ${kindLabel} · ${item.summary || item.id}`));
        const parts = [];
        if (number(item.calories) > 0) parts.push(`${count(item.calories)} kcal`);
        if (number(item.proteinG) > 0) parts.push(`P ${amount(item.proteinG, 'g', 1)}`);
        if (number(item.carbsG) > 0) parts.push(`C ${amount(item.carbsG, 'g', 1)}`);
        if (number(item.fatG) > 0) parts.push(`F ${amount(item.fatG, 'g', 1)}`);
        if (number(item.weightKg) > 0) parts.push(`体重 ${amount(item.weightKg, ' kg', 1)}`);
        if (number(item.bodyFatPct) > 0) parts.push(`体脂 ${amount(item.bodyFatPct, '%', 1)}`);
        if (item.loggedAtIso) parts.push(`时间 ${item.loggedAtIso}`);
        main.append(node('div', 'sync-queue-meta', parts.join(' · ') || item.id));
        const removeBtn = makeButton('移出', 'row-action-btn', async () => {
          const res = await runModalTask(
            () => apiWrite('/api/health-monitor/apple-sync', 'POST', { action: 'remove', userId: user.userId, ids: [item.id] }),
            { closeOnSuccess: false, statusMessage: '已从队列移出该项。' }
          );
          if (res) {
            renderAppleSyncModalContent();
            setModalNotice(`已移出 1 条记录，剩余 ${res.remaining ?? 0} 条。`);
          }
        });
        rowEl.append(main, removeBtn);
        list.append(rowEl);
      }
      queueSec.append(list);
    } else {
      queueSec.append(node('p', 'field-note', '当前没有待写回 Apple 健康的队列项。可使用上方批量入队功能或单行“入队 Apple”按钮。'));
    }

    body.append(quickSec, statusSec, batchSec, queueSec);
    foot.append(makeButton('关闭', 'action-button', () => closeEditorModal()));
  }

  function openAppleSyncModal() {
    const user = state.data?.selectedUser;
    if (!user) return;
    state.appleExport = null;
    openEditorModal({ kicker: 'APPLE HEALTH BACKFILL', title: `Apple 健康历史补写与同步队列 · ${user.userName || `QQ ${user.userId}`}`, mode: 'apple-sync' });
    renderAppleSyncModalContent();
  }

  function buildMealEntryCard(meal) {
    const card = node('div', 'meal-entry');
    const head = node('div', 'meal-entry-head');
    const leftHead = node('div', 'cell-row');
    leftHead.append(mealTypePill(meal.mealType));
    const t = timeOnly(meal.loggedAt);
    if (t) leftHead.append(node('span', 'cell-meta', t));
    leftHead.append(pill(labels.source[meal.source] || text(meal.source), 'pill-muted'));

    const rightCal = node('strong', 'cell-main', amount(meal.calories, ' kcal', 0));
    head.append(leftHead, rightCal);
    card.append(head);

    if (meal.summary) card.append(node('div', 'meal-entry-summary', meal.summary));
    const macroParts = [
      number(meal.proteinG) !== null ? `蛋白 ${amount(meal.proteinG, 'g', 1)}` : null,
      number(meal.carbsG) !== null ? `碳水 ${amount(meal.carbsG, 'g', 1)}` : null,
      number(meal.fatG) !== null ? `脂肪 ${amount(meal.fatG, 'g', 1)}` : null
    ].filter(Boolean);
    if (macroParts.length) card.append(node('div', 'meal-entry-macros', macroParts.join(' · ')));

    const itemsList = buildItemPills(meal.items, 'meal-items-list');
    if (itemsList) card.append(itemsList);

    const actionRow = node('div', 'meal-entry-actions');
    actionRow.append(mealSyncControl(meal));
    const btns = node('div', 'row-actions');
    if (!meal.appleQueued && !meal.appleSyncedAt) {
      btns.append(makeButton('入队 Apple', 'row-action-btn', () => enqueueAppleAction({ mealIds: [meal.id], includeMeals: true, onlyUnsynced: false })));
    }
    btns.append(
      makeButton('编辑', 'row-action-btn', () => openMealModal({ mode: 'edit', meal })),
      makeButton('删除', 'row-action-btn row-action-danger', () => deleteMealAction(meal))
    );
    actionRow.append(btns);
    card.append(actionRow);
    return card;
  }

  function buildDayDrawer(row, dayMeals) {
    const tr = node('tr', 'detail-row');
    const td = node('td');
    td.colSpan = 7;
    const drawer = node('div', 'day-drawer');

    // Left section: meals
    const leftSec = node('section', 'drawer-section');
    const leftTitle = node('h4', 'drawer-title');
    leftTitle.append(
      node('span', '', `${row.day} 饮食逐餐明细`),
      pill(`${dayMeals.length} 餐 · ${amount(row.calories, ' kcal', 0)}`, dayMeals.length ? 'pill-neutral' : 'pill-muted')
    );
    leftSec.append(leftTitle);

    const leftActions = node('div', 'drawer-actions');
    leftActions.append(makeButton('＋ 新增当日记餐', 'row-action-btn', () => openMealModal({ mode: 'create', day: row.day })));
    const dayQueueMealsBtn = makeButton('当日餐食入队 Apple', 'row-action-btn', () => enqueueAppleAction({ days: [row.day], includeMeals: true, includeVitals: false, onlyUnsynced: false }));
    dayQueueMealsBtn.disabled = dayMeals.length === 0;
    leftActions.append(dayQueueMealsBtn);
    leftSec.append(leftActions);

    if (dayMeals.length) {
      const list = node('div', 'meal-card-list');
      const ordered = [...dayMeals].sort((a, b) => Number(a.loggedAt ?? 0) - Number(b.loggedAt ?? 0));
      for (const meal of ordered) list.append(buildMealEntryCard(meal));
      leftSec.append(list);
    } else {
      leftSec.append(node('p', 'field-note', '当天暂无记餐记录，可点击上方按钮补录。'));
    }

    // Right section: Apple Health & Targets
    const rightSec = node('section', 'drawer-section');
    const rightTitle = node('h4', 'drawer-title');
    const hasVital = Boolean(row.hasVitalSyncData || number(row.weightKg) !== null || number(row.bodyFatPct) !== null);
    const vitalSynced = Boolean(row.appleVitalSyncedAt);
    rightTitle.append(
      node('span', '', 'Apple 健康 & 目标基准对账'),
      hasVital
        ? buildAppleSyncSwitch({
          checked: vitalSynced,
          labelOn: '体征已同步',
          labelOff: '体征未同步',
          title: vitalSynced
            ? `${row.day} 体重/体脂已同步到 Apple 健康，点击可改为未同步`
            : `${row.day} 体重/体脂未同步到 Apple 健康，点击可标记为已同步`,
          ariaLabel: `切换 ${row.day} 体重与体脂 Apple 健康同步状态`,
          onToggle: nextSynced => setAppleSyncStatusAction(
            {
              ids: [`vital-${row.day}`],
              synced: nextSynced,
              removeFromQueue: true,
              queueWhenUnsynced: !nextSynced
            },
            nextSynced
              ? `已将 ${row.day} 体重/体脂标记为已同步到 Apple 健康。`
              : `已将 ${row.day} 体重/体脂设为未同步并加入待写回队列。`
          )
        }).label
        : pill(row.appleSynced ? 'Apple 有指标' : 'Apple 无指标', row.appleSynced ? 'pill-blue' : 'pill-muted')
    );
    rightSec.append(rightTitle);

    const rightActions = node('div', 'drawer-actions');
    rightActions.append(makeButton('编辑当日指标', 'row-action-btn', () => openDailyModal(row.day)));
    const vitalBtn = makeButton('体重/体脂入队 Apple', 'row-action-btn', () => enqueueAppleAction({ days: [row.day], includeMeals: false, includeVitals: true, onlyUnsynced: false }));
    vitalBtn.disabled = !hasVital;
    rightActions.append(vitalBtn);
    if (row.appleVitalQueued && !vitalSynced) rightActions.append(pill('体征待写回', 'pill-blue'));
    rightSec.append(rightActions);

    const kv = node('div', 'kv-grid');
    const kvPairs = [
      ['步数', number(row.steps) !== null ? `${count(row.steps)} 步` : '未同步'],
      ['活动消耗', number(row.activeEnergyKcal) !== null ? `${count(row.activeEnergyKcal)} kcal` : '未同步'],
      ['静息消耗', number(row.restingEnergyKcal) !== null ? `${count(row.restingEnergyKcal)} kcal` : '未同步'],
      ['总消耗评估', number(row.burnKcal) !== null ? `${count(row.burnKcal)} kcal` : '—'],
      ['Apple 饮食热量', number(row.dietaryEnergyKcal) !== null ? `${count(row.dietaryEnergyKcal)} kcal` : '未同步'],
      ['Apple 蛋白质', number(row.appleProteinG) !== null ? amount(row.appleProteinG, ' g', 1) : '未同步'],
      ['体征 (体重 / 体脂)', `${amount(row.weightKg, ' kg', 1)} · ${amount(row.bodyFatPct, '%', 1)}`],
      ['热量净收支', number(row.energyBalanceKcal) !== null ? balanceLabel(row.energyBalanceKcal) : '—']
    ];
    if (row.targets) {
      kvPairs.push(
        ['BMR / TDEE', `${count(row.targets.bmr)} / ${count(row.targets.tdee)} kcal`],
        ['建议摄入与宏量', `${count(row.targets.targetCalories)} kcal (P${row.targets.proteinG} C${row.targets.carbsG} F${row.targets.fatG})`]
      );
    }
    for (const [k, v] of kvPairs) {
      const box = node('div', 'kv-item');
      box.append(node('span', '', k), node('strong', '', v));
      kv.append(box);
    }
    rightSec.append(kv);

    if (row.targets?.tdeeNote || row.burnSource) {
      const notes = [
        row.targets?.tdeeNote ? `目标计算：${row.targets.tdeeNote}` : '',
        row.burnSource ? `消耗口径：${labels.burnSource[row.burnSource] || row.burnSource}` : ''
      ].filter(Boolean).join('；');
      rightSec.append(node('p', 'drawer-note', notes));
    }

    drawer.append(leftSec, rightSec);
    td.append(drawer);
    tr.append(td);
    return tr;
  }

  function renderDailyTable() {
    const daily = state.data.daily || [];
    const mealsByDay = new Map();
    for (const meal of state.data.meals || []) {
      if (!mealsByDay.has(meal.day)) mealsByDay.set(meal.day, []);
      mealsByDay.get(meal.day).push(meal);
    }
    const prevWeightDelta = buildPrevValueMap(daily, 'weightKg');
    const today = beijingDay();
    const headings = ['日期', '数据覆盖', '饮食摄入 vs 目标', 'P / C / F 宏量', '步数与热量收支', '体征变化', '明细'];

    const headRow = node('tr');
    for (const h of headings) headRow.append(node('th', '', h));
    $('table-head').append(headRow);

    const body = $('table-body');
    for (const row of daily.slice(0, state.visible)) {
      const tr = node('tr');
      tr.setAttribute('data-day', row.day);
      if (state.flashDay === row.day) tr.classList.add('row-flash');

      // 1. 日期
      appendCell(tr, headings[0], td => {
        td.className = 'primary-cell';
        const stack = node('div', 'cell-stack');
        const top = node('div', 'cell-row');
        top.append(node('span', '', row.day));
        if (row.day === today) top.append(node('span', 'today-badge', '今天'));
        stack.append(top, node('span', 'weekday-tag', weekdayLabel(row.day)));
        td.append(stack);
      });

      // 2. 数据覆盖与 Apple 同步开关
      appendCell(tr, headings[1], td => {
        const stack = node('div', 'cell-stack');
        const r1 = node('div', 'cell-row');
        r1.append(
          pill(row.mealCount > 0 ? `Bot ${row.mealCount}餐` : 'Bot 未记', row.mealCount > 0 ? 'pill-good' : 'pill-muted')
        );
        const totalWriteback = Number(row.appleWritebackTotal || 0);
        const syncedWriteback = Number(row.appleWritebackSyncedCount || 0);
        if (totalWriteback > 0) {
          const allSynced = Boolean(row.appleWritebackSynced);
          const partial = syncedWriteback > 0 && syncedWriteback < totalWriteback;
          const sw = buildAppleSyncSwitch({
            checked: allSynced,
            labelOn: 'Apple 已同步',
            labelOff: 'Apple 未同步',
            partialText: partial ? `Apple ${syncedWriteback}/${totalWriteback}` : '',
            title: allSynced
              ? `${row.day} 全部 ${totalWriteback} 项已同步到 Apple 健康，点击可将当日记录设为未同步`
              : `${row.day} 已同步 ${syncedWriteback}/${totalWriteback} 项，点击可将当日全部记录标记为已同步`,
            ariaLabel: `切换 ${row.day} 当日 Apple 健康同步状态`,
            onToggle: nextSynced => setAppleSyncStatusAction(
              {
                days: [row.day],
                includeMeals: true,
                includeVitals: true,
                synced: nextSynced,
                removeFromQueue: true,
                queueWhenUnsynced: !nextSynced
              },
              nextSynced
                ? `已将 ${row.day} 当日记录全部标记为已同步到 Apple 健康。`
                : `已将 ${row.day} 当日记录设为未同步，并加入待写回队列。`
            )
          });
          r1.append(sw.label);
          if ((Number(row.appleMealsQueuedCount || 0) > 0 || row.appleVitalQueued) && !allSynced) {
            r1.append(pill('待写回', 'pill-blue'));
          }
        } else {
          r1.append(pill(row.appleSynced ? 'Apple 有指标' : 'Apple 未同步', row.appleSynced ? 'pill-blue' : 'pill-muted'));
        }
        stack.append(r1);
        td.append(stack);
      });

      // 3. 饮食摄入 vs 目标
      appendCell(tr, headings[2], td => {
        const stack = node('div', 'cell-stack');
        const hasBot = number(row.calories) !== null;
        const appleCal = number(row.dietaryEnergyKcal);
        if (hasBot) {
          const top = node('div', 'cell-row');
          top.append(node('span', 'cell-main', amount(row.calories, ' kcal', 0)));
          if (number(row.calorieTargetPct) !== null) {
            const pct = row.calorieTargetPct;
            const tone = pct > 115 ? 'pill-high' : pct < 85 ? 'pill-low' : 'pill-good';
            const barTone = pct > 115 ? 'is-high' : pct < 85 ? 'is-low' : 'is-good';
            top.append(pill(`${pct}%`, tone));
            stack.append(top, miniBarSvg(pct, barTone));
            const delta = number(row.calorieDeltaKcal);
            stack.append(node('span', 'cell-sub', `目标 ${count(row.targets?.targetCalories)} · ${delta > 0 ? `超 ${delta}` : delta < 0 ? `余 ${Math.abs(delta)}` : '刚好达标'}`));
          } else {
            stack.append(top);
          }
          if (appleCal !== null && Math.abs(appleCal - row.calories) > 20) {
            stack.append(node('span', 'cell-meta', `Apple 饮食 ${amount(appleCal, ' kcal', 0)}`));
          }
        } else if (appleCal !== null) {
          const top = node('div', 'cell-row');
          top.append(node('span', 'cell-main', amount(appleCal, ' kcal', 0)), pill('Apple', 'pill-blue'));
          stack.append(top);
          if (row.targets?.targetCalories) {
            const pct = Math.round((appleCal / row.targets.targetCalories) * 100);
            stack.append(miniBarSvg(pct, 'is-low'), node('span', 'cell-sub', `对比目标 ${count(row.targets.targetCalories)} (${pct}%)`));
          }
        } else {
          td.classList.add('muted-cell');
          stack.append(node('span', 'cell-sub', '无饮食记录'));
        }
        td.append(stack);
      });

      // 4. P / C / F 宏量
      appendCell(tr, headings[3], td => {
        const p = number(row.proteinG);
        const c = number(row.carbsG);
        const f = number(row.fatG);
        if (p !== null || c !== null || f !== null) {
          const stack = node('div', 'macro-stack');
          const chips = node('div', 'macro-chips');
          if (p !== null) chips.append(node('span', 'macro-chip macro-p', `P ${amount(p, 'g', 1)}`));
          if (c !== null) chips.append(node('span', 'macro-chip macro-c', `C ${amount(c, 'g', 0)}`));
          if (f !== null) chips.append(node('span', 'macro-chip macro-f', `F ${amount(f, 'g', 0)}`));
          stack.append(chips);
          if (p !== null && row.targets?.proteinG) {
            const pct = Math.round((p / row.targets.proteinG) * 100);
            stack.append(miniBarSvg(pct, 'is-protein'), node('span', 'cell-meta', `蛋白目标 ${row.targets.proteinG}g (${pct}%)`));
          }
          td.append(stack);
        } else if (number(row.appleProteinG) !== null) {
          const stack = node('div', 'cell-stack');
          stack.append(node('span', 'cell-sub', `Apple 蛋白 ${amount(row.appleProteinG, 'g', 1)}`));
          td.append(stack);
        } else {
          td.classList.add('muted-cell');
          td.textContent = '—';
        }
      });

      // 5. 步数与热量收支
      appendCell(tr, headings[4], td => {
        const hasSteps = number(row.steps) !== null;
        const hasBurn = number(row.burnKcal) !== null;
        const bal = number(row.energyBalanceKcal);
        if (!hasSteps && !hasBurn && bal === null && number(row.activeEnergyKcal) === null) {
          td.classList.add('muted-cell');
          td.textContent = '—';
          return;
        }
        const stack = node('div', 'cell-stack');
        if (hasSteps || number(row.activeEnergyKcal) !== null) {
          const parts = [];
          if (hasSteps) parts.push(`${count(row.steps)} 步`);
          if (number(row.activeEnergyKcal) !== null) parts.push(`活动 ${count(row.activeEnergyKcal)} kcal`);
          stack.append(node('span', 'cell-main', parts.join(' · ')));
        }
        if (bal !== null) {
          const rowBal = node('div', 'cell-row');
          const tone = bal <= 0 ? 'pill-good' : 'pill-high';
          rowBal.append(pill(balanceLabel(bal, false), tone));
          if (hasBurn) rowBal.append(node('span', 'cell-meta', `总耗 ${count(row.burnKcal)}`));
          stack.append(rowBal);
        } else if (hasBurn) {
          stack.append(node('span', 'cell-sub', `估算总消耗 ${count(row.burnKcal)} kcal`));
        }
        td.append(stack);
      });

      // 6. 体征变化
      appendCell(tr, headings[5], td => {
        const w = number(row.weightKg);
        const bf = number(row.bodyFatPct);
        if (w === null && bf === null) {
          td.classList.add('muted-cell');
          td.textContent = '—';
          return;
        }
        const stack = node('div', 'cell-stack');
        if (w !== null) {
          const top = node('div', 'cell-row');
          top.append(node('span', 'cell-main', amount(w, ' kg', 1)));
          const d = prevWeightDelta.get(row.day);
          if (d !== undefined) {
            const label = d === 0 ? '持平' : `${d < 0 ? '↓' : '↑'}${amount(Math.abs(d), '', 1)}`;
            top.append(pill(label, weightDeltaTone(d, row.targets?.goal || state.data.selectedUser?.profile?.goal)));
          }
          stack.append(top);
        }
        if (bf !== null) stack.append(node('span', 'cell-sub', `体脂 ${amount(bf, '%', 1)}`));
        td.append(stack);
      });

      // 7. 明细展开开关
      appendCell(tr, headings[6], td => {
        const dayMeals = mealsByDay.get(row.day) || [];
        const isOpen = state.expandedDays.has(row.day);
        const btn = node('button', 'detail-toggle', isOpen ? '收起' : (dayMeals.length ? `展开 (${dayMeals.length}餐)` : '详情'));
        btn.type = 'button';
        btn.setAttribute('aria-expanded', String(isOpen));
        btn.addEventListener('click', () => {
          if (state.expandedDays.has(row.day)) state.expandedDays.delete(row.day);
          else state.expandedDays.add(row.day);
          renderTable();
        });
        td.append(btn);
      });

      body.append(tr);
      if (state.expandedDays.has(row.day)) {
        body.append(buildDayDrawer(row, mealsByDay.get(row.day) || []));
      }
    }
  }

  function renderMealsTable() {
    const meals = state.data.meals || [];
    const dailyByDay = new Map((state.data.daily || []).map(r => [r.day, r]));
    const headings = ['时间 / 餐别', '餐食与食材明细', '热量 (占日目标)', 'P / C / F', '来源 / Apple 同步', '操作'];
    const headRow = node('tr');
    for (const h of headings) headRow.append(node('th', '', h));
    $('table-head').append(headRow);

    const body = $('table-body');
    let currentDay = null;
    for (const row of meals.slice(0, state.visible)) {
      if (row.day !== currentDay) {
        currentDay = row.day;
        const d = dailyByDay.get(currentDay);
        const groupTr = node('tr', 'meal-day-group');
        const groupTd = node('td');
        groupTd.colSpan = 6;
        const bar = node('div', 'day-group-bar');
        bar.append(node('span', 'day-group-left', `${currentDay} ${weekdayLabel(currentDay)}`));
        const summaryParts = [];
        if (d) {
          summaryParts.push(`当日 ${d.mealCount} 餐`);
          if (number(d.calories) !== null) summaryParts.push(`共 ${count(d.calories)} kcal`);
          if (number(d.calorieTargetPct) !== null) summaryParts.push(`达成目标 ${d.calorieTargetPct}%`);
          if (number(d.proteinG) !== null) summaryParts.push(`P ${amount(d.proteinG, 'g', 1)} / C ${amount(d.carbsG, 'g', 0)} / F ${amount(d.fatG, 'g', 0)}`);
        }
        bar.append(node('span', 'day-group-right', summaryParts.join(' · ')));
        groupTd.append(bar);
        groupTr.append(groupTd);
        body.append(groupTr);
      }

      const dayRow = dailyByDay.get(row.day);
      const tr = node('tr');

      // 1. 时间 / 餐别
      const tdTime = node('td', 'primary-cell');
      const timeStack = node('div', 'cell-stack');
      const r1 = node('div', 'cell-row');
      r1.append(mealTypePill(row.mealType));
      const t = timeOnly(row.loggedAt);
      if (t) r1.append(node('span', 'cell-sub', t));
      timeStack.append(r1);
      tdTime.append(timeStack);
      tr.append(tdTime);

      // 2. 餐食与食材明细
      const tdSummary = node('td', 'wrap-cell');
      tdSummary.append(node('div', 'cell-main', text(row.summary)));
      const itemChips = buildItemPills(row.items, 'item-chips', true);
      if (itemChips) tdSummary.append(itemChips);
      tr.append(tdSummary);

      // 3. 热量 (占日目标)
      const tdCal = node('td');
      const calStack = node('div', 'cell-stack');
      calStack.append(node('span', 'cell-main', amount(row.calories, ' kcal', 0)));
      if (number(row.calories) !== null && dayRow?.targets?.targetCalories > 0) {
        const share = Math.round((row.calories / dayRow.targets.targetCalories) * 100);
        calStack.append(miniBarSvg(share, 'is-neutral'), node('span', 'cell-meta', `占日目标 ${share}%`));
      }
      tdCal.append(calStack);
      tr.append(tdCal);

      // 4. P / C / F
      const tdMacro = node('td');
      const chips = node('div', 'macro-chips');
      if (number(row.proteinG) !== null) chips.append(node('span', 'macro-chip macro-p', `P ${amount(row.proteinG, 'g', 1)}`));
      if (number(row.carbsG) !== null) chips.append(node('span', 'macro-chip macro-c', `C ${amount(row.carbsG, 'g', 1)}`));
      if (number(row.fatG) !== null) chips.append(node('span', 'macro-chip macro-f', `F ${amount(row.fatG, 'g', 1)}`));
      if (chips.children.length) tdMacro.append(chips);
      else {
        tdMacro.className = 'muted-cell';
        tdMacro.textContent = '—';
      }
      tr.append(tdMacro);

      // 5. 来源 / Apple 同步
      const tdSrc = node('td');
      const srcRow = node('div', 'row-actions');
      srcRow.append(
        pill(labels.source[row.source] || text(row.source), row.source === 'vision' || row.source === 'image' ? 'pill-amber' : 'pill-neutral'),
        mealSyncControl(row)
      );
      tdSrc.append(srcRow);
      tr.append(tdSrc);

      // 6. 操作
      const tdOps = node('td');
      const opRow = node('div', 'row-actions');
      if (!row.appleQueued && !row.appleSyncedAt) {
        opRow.append(makeButton('入队 Apple', 'row-action-btn', () => enqueueAppleAction({ mealIds: [row.id], includeMeals: true, onlyUnsynced: false })));
      }
      opRow.append(
        makeButton('编辑', 'row-action-btn', () => openMealModal({ mode: 'edit', meal: row })),
        makeButton('删除', 'row-action-btn row-action-danger', () => deleteMealAction(row))
      );
      tdOps.append(opRow);
      tr.append(tdOps);

      body.append(tr);
    }
  }

  function diffProfile(currRow, prevRow) {
    const curr = currRow.profile || {};
    const prev = prevRow ? (prevRow.profile || {}) : null;
    const changedKeys = new Set();
    const summaries = [];
    if (!prev) {
      return { isInitial: true, changedKeys, summaries };
    }

    const checkNum = (key, label, unit, digits = 1) => {
      const a = number(curr[key]);
      const b = number(prev[key]);
      if (a !== b) {
        changedKeys.add(key);
        const delta = a !== null && b !== null ? ` (${signedAmount(a - b, '', digits)})` : '';
        summaries.push(`${label} ${amount(b, unit, digits)} → ${amount(a, unit, digits)}${delta}`);
      }
    };
    const checkMap = (key, label, map) => {
      if (curr[key] !== prev[key]) {
        changedKeys.add(key);
        summaries.push(`${label} ${map[prev[key]] || text(prev[key])} → ${map[curr[key]] || text(curr[key])}`);
      }
    };

    checkMap('sex', '性别', labels.sex);
    checkNum('age', '年龄', '岁', 0);
    checkNum('heightCm', '身高', 'cm', 1);
    checkNum('weightKg', '体重', 'kg', 1);
    checkNum('bodyFatPct', '体脂', '%', 1);
    checkMap('goal', '目标', labels.goal);
    checkMap('activityLevel', '活动', labels.activityLevel);
    checkMap('dietStyle', '饮食', labels.dietStyle);

    const dislikesA = Array.isArray(curr.dislikes) ? curr.dislikes.join('、') : '';
    const dislikesB = Array.isArray(prev.dislikes) ? prev.dislikes.join('、') : '';
    if (dislikesA !== dislikesB) {
      changedKeys.add('dislikes');
      summaries.push(`忌口 ${dislikesB || '无'} → ${dislikesA || '无'}`);
    }

    const ratioA = ratioText(curr.mealRatios);
    const ratioB = ratioText(prev.mealRatios);
    if (ratioA !== ratioB) {
      changedKeys.add('mealRatios');
      summaries.push('调整了三餐比例');
    }

    return { isInitial: false, changedKeys, summaries };
  }

  function renderProfilesTable() {
    const rows = state.data.profiles || [];
    const headings = ['记录时间', '来源', '本次变更', '性别 / 年龄', '身高 / 体重 / 体脂', '目标 / 活动度', '饮食与忌口 / 餐次比例'];
    const headRow = node('tr');
    for (const h of headings) headRow.append(node('th', '', h));
    $('table-head').append(headRow);

    const body = $('table-body');
    const slice = rows.slice(0, state.visible);
    for (let i = 0; i < slice.length; i++) {
      const row = slice[i];
      const prevRow = i + 1 < rows.length ? rows[i + 1] : null;
      const p = row.profile || {};
      const diff = diffProfile(row, prevRow);
      const tr = node('tr');

      // 1. 记录时间
      const tdTime = node('td', 'primary-cell');
      const timeStack = node('div', 'cell-stack');
      timeStack.append(node('span', '', stamp(row.recordedAt)), node('span', 'weekday-tag', `${row.day} ${weekdayLabel(row.day)}`));
      tdTime.append(timeStack);
      tr.append(tdTime);

      // 2. 来源
      const tdSrc = node('td');
      tdSrc.append(pill(labels.source[row.source] || text(row.source), row.source === 'apple_health' ? 'pill-blue' : row.source === 'legacy' ? 'pill-muted' : 'pill-neutral'));
      tr.append(tdSrc);

      // 3. 本次变更 Diff
      const tdDiff = node('td');
      if (diff.isInitial) {
        const isFiltered = Boolean(state.shownQuery?.from || state.shownQuery?.to);
        tdDiff.append(pill(isFiltered ? '区间首条快照' : '初始建档快照', 'pill-muted'));
      } else if (!diff.summaries.length) {
        tdDiff.append(pill('字段无变化', 'pill-muted'));
      } else {
        const list = node('div', 'diff-list');
        for (const item of diff.summaries) list.append(node('span', 'diff-chip', item));
        tdDiff.append(list);
      }
      tr.append(tdDiff);

      const markTone = keys => diff.isInitial ? '' : keys.some(k => diff.changedKeys.has(k)) ? 'is-changed' : 'is-unchanged';

      // 4. 性别 / 年龄
      const tdSexAge = node('td', markTone(['sex', 'age']));
      tdSexAge.textContent = `${labels.sex[p.sex] || '—'} / ${amount(p.age, ' 岁', 0)}`;
      tr.append(tdSexAge);

      // 5. 身高 / 体重 / 体脂
      const tdVitals = node('td', markTone(['heightCm', 'weightKg', 'bodyFatPct']));
      tdVitals.textContent = `${amount(p.heightCm, ' cm')} · ${amount(p.weightKg, ' kg')} · 体脂 ${amount(p.bodyFatPct, '%')}`;
      tr.append(tdVitals);

      // 6. 目标 / 活动度
      const tdGoal = node('td', markTone(['goal', 'activityLevel']));
      tdGoal.textContent = `${labels.goal[p.goal] || text(p.goal)} · ${labels.activityLevel[p.activityLevel] || text(p.activityLevel)}`;
      tr.append(tdGoal);

      // 7. 饮食与忌口 / 餐次比例
      const tdDiet = node('td', `${markTone(['dietStyle', 'dislikes', 'mealRatios'])} wrap-cell`.trim());
      const dislikes = Array.isArray(p.dislikes) && p.dislikes.length ? p.dislikes.join('、') : '无忌口';
      tdDiet.append(
        node('div', '', `${labels.dietStyle[p.dietStyle] || text(p.dietStyle)} · ${dislikes}`),
        node('span', 'item-detail', `比例：${ratioText(p.mealRatios)}`)
      );
      tr.append(tdDiet);

      body.append(tr);
    }
  }

  function renderTable() {
    const kind = state.tab;
    const rows = state.data?.[kind] || [];
    $('records-table').setAttribute('data-kind', kind);
    $('table-head').replaceChildren();
    $('table-body').replaceChildren();

    if (kind === 'daily') renderDailyTable();
    else if (kind === 'meals') renderMealsTable();
    else renderProfilesTable();

    $('table-empty').hidden = rows.length > 0;
    $('page-count').textContent = rows.length ? `显示 ${Math.min(state.visible, rows.length)} / ${rows.length} 条` : '0 条记录';
    $('load-more').hidden = state.visible >= rows.length;
  }

  function renderDashboard() {
    const { daily, meals, profiles } = state.data;
    renderSummaryCards();
    renderCalorieChart(daily);
    renderTrendChart(daily);
    $('count-daily').textContent = count(daily.length);
    $('count-meals').textContent = count(meals.length);
    $('count-profiles').textContent = count(profiles.length);
    renderTable();
  }

  function setTab(kind, focus = false) {
    invalidateExport();
    state.tab = kind;
    state.visible = 20;
    document.querySelectorAll('[role="tab"]').forEach(tab => {
      const selected = tab.dataset.tab === kind;
      tab.setAttribute('aria-selected', String(selected));
      tab.tabIndex = selected ? 0 : -1;
      if (selected && focus) tab.focus();
    });
    $('panel-records').setAttribute('aria-labelledby', `tab-${kind}`);
    renderTable();
    syncExportButtons();
  }

  async function exportData(format) {
    if (!exportReady()) return;
    invalidateExport();
    const id = state.exportId;
    const controller = new AbortController();
    state.exportController = controller;
    const exportTab = state.tab;
    $('export-csv').disabled = true;
    $('export-json').disabled = true;
    const query = new URLSearchParams({ ...state.shownQuery, format });
    if (format === 'csv') query.set('kind', exportTab);
    try {
      setStatus('正在准备导出文件…');
      const response = await fetch(`/api/health-monitor/export?${query}`, { credentials: 'same-origin', signal: controller.signal, cache: 'no-store' });
      if (id !== state.exportId) return;
      if (response.status === 401) {
        state.requestId++;
        state.controller?.abort();
        state.users = [];
        state.userId = '';
        $('user-search').value = '';
        clearWatch(true);
        renderUsers();
        resetResults();
        setStatus('登录已过期，请重新登录管理后台。', true, true);
        return;
      }
      if (!response.ok) {
        const contentType = response.headers.get('content-type') || '';
        const detail = contentType.includes('application/json') ? (await response.json()).error : await response.text();
        throw new Error(detail || `导出失败（HTTP ${response.status}）`);
      }
      const blob = await response.blob();
      if (id !== state.exportId || state.loading || !state.shownQuery) return;
      const url = URL.createObjectURL(blob);
      const anchor = node('a');
      anchor.href = url;
      anchor.download = `health-${state.shownQuery.userId}-${format === 'csv' ? exportTab : 'full'}-${state.shownQuery.from || 'all'}-${state.shownQuery.to || 'all'}.${format}`;
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      setStatus('导出完成。');
    } catch (error) {
      if (id === state.exportId && error.name !== 'AbortError') setStatus(error.message || '导出失败，请重试。', true);
    } finally {
      if (id === state.exportId) {
        state.exportController = null;
        syncExportButtons();
      }
    }
  }

  document.querySelectorAll('[data-range]').forEach(button => button.addEventListener('click', () => {
    state.range = button.dataset.range;
    ({ from: state.from, to: state.to } = dateRange(state.range));
    syncRangeUi();
    load();
  }));

  $('custom-range').addEventListener('submit', event => {
    event.preventDefault();
    const from = $('from-date').value;
    const to = $('to-date').value;
    if (from && to && from > to) {
      setStatus('起始日期不能晚于结束日期。', true);
      $('from-date').focus();
      return;
    }
    state.range = 'custom';
    state.from = from;
    state.to = to;
    syncRangeUi();
    load();
  });

  $('user-search').addEventListener('input', renderUsers);
  for (const id of ['from-date', 'to-date']) {
    $(id).addEventListener('input', () => { invalidateExport(); syncExportButtons(); });
  }
  $('refresh-button').addEventListener('click', load);
  $('watch-date').addEventListener('change', event => { if (event.target.value) loadWatch(event.target.value); });
  $('watch-custom-date').addEventListener('change', event => { if (event.target.value) loadWatch(event.target.value); });
  $('watch-refresh').addEventListener('click', () => loadWatch(watch.date));
  $('auto-refresh').addEventListener('change', event => {
    if (state.timer) clearInterval(state.timer);
    state.timer = event.target.checked ? setInterval(() => { if (!state.loading) load(); }, 60000) : null;
  });

  document.querySelectorAll('#trend-tabs button').forEach(btn => {
    btn.addEventListener('click', () => {
      state.trendMetric = btn.dataset.metric;
      state.trendMetricLocked = true;
      state.activeTrendDay = null;
      if (state.data) renderTrendChart(state.data.daily || []);
    });
  });

  document.querySelectorAll('[role="tab"]').forEach(tab => {
    tab.addEventListener('click', () => setTab(tab.dataset.tab));
    tab.addEventListener('keydown', event => {
      const tabs = Array.from(document.querySelectorAll('[role="tab"]'));
      const index = tabs.indexOf(event.currentTarget);
      const next = event.key === 'ArrowRight' ? (index + 1) % tabs.length
        : event.key === 'ArrowLeft' ? (index + tabs.length - 1) % tabs.length
        : event.key === 'Home' ? 0
        : event.key === 'End' ? tabs.length - 1
        : -1;
      if (next >= 0) {
        event.preventDefault();
        setTab(tabs[next].dataset.tab, true);
      }
    });
  });

  $('load-more').addEventListener('click', () => { state.visible += 20; renderTable(); });
  $('export-csv').addEventListener('click', () => exportData('csv'));
  $('export-json').addEventListener('click', () => exportData('json'));
  $('edit-profile-button').addEventListener('click', openProfileModal);
  $('add-meal-button').addEventListener('click', () => openMealModal({ mode: 'create' }));
  $('edit-daily-button').addEventListener('click', () => openDailyModal());
  $('apple-sync-button').addEventListener('click', openAppleSyncModal);
  $('editor-modal-close').addEventListener('click', () => closeEditorModal());
  $('editor-modal').addEventListener('click', event => {
    if (event.target === $('editor-modal')) closeEditorModal();
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !$('editor-modal').hidden) closeEditorModal();
  });

  ({ from: state.from, to: state.to } = dateRange('30'));
  syncRangeUi();
  resetResults();
  load();
})();
