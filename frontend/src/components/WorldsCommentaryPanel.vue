<script setup>
import { computed, inject, onMounted, ref, watch } from 'vue';
import { consoleKey } from '../composables/useConsole';
import WorkspaceIcon from './WorkspaceIcon.vue';

const c = inject(consoleKey);

const adminQqInput = ref('');
const adminQqError = ref('');
const selectedTargetKey = ref('');
const matchQuery = ref('');

const settings = computed(() => c.state.worldsCommentarySettings || c.state.worldsCommentary?.settings || {
  enabled: true,
  adminQqs: [],
  allowGroupAdmins: true,
  pollIntervalSeconds: 15,
  commentaryCooldownSeconds: 35,
  idleSummaryMinutes: 8,
  freeChatEnabled: true,
  freeChatCooldownSeconds: 10,
  tavernToneEnabled: true,
  autoWatchLive: true,
  maxSessionHours: 6
});

const stats = computed(() => c.state.worldsCommentary?.stats || {
  adminCount: 0,
  activeSessionCount: 0,
  commentarySent: 0,
  freeChatReplies: 0,
  freeChatSilent: 0
});

const overview = computed(() => c.state.worldsCommentary?.overview || { live: [], upcoming: [], completed: [] });
const sessions = computed(() => c.state.worldsCommentary?.sessions || []);
const targetOptions = computed(() => {
  const groups = (c.state.groupRules || [])
    .filter(g => g.ds !== false)
    .map(g => ({ value: g.id, label: `群 ${g.id}` }));
  const privates = (!c.state.role || c.state.role === 'owner')
    ? (c.state.privateUsers || []).map(u => ({ value: `private:${u}`, label: `私聊 ${u}` }))
    : [];
  return [...groups, ...privates];
});

watch(targetOptions, list => {
  if (!selectedTargetKey.value && list.length) {
    selectedTargetKey.value = list[0].value;
  } else if (selectedTargetKey.value && !list.some(item => item.value === selectedTargetKey.value)) {
    selectedTargetKey.value = list[0]?.value || '';
  }
}, { immediate: true });

function sessionTargetLabel(s) {
  const raw = String(s?.groupId || '');
  if (s?.targetType === 'private' || raw.startsWith('private:')) {
    return `私聊 ${s?.targetId || raw.replace(/^private:/, '')}`;
  }
  return `群 ${s?.targetId || raw}`;
}

const toggleItems = [
  { key: 'enabled', title: '启用世界赛实时解说插件', desc: '关闭后暂停响应 /解说 指令、自动守候轮询及赛事期间的免 @ 互动。' },
  { key: 'freeChatEnabled', title: '解说期间自动解除 @ 限制', desc: '开启后，正在解说的群内所有群友可直接聊天讨论比赛或接 bot 话茬，无需 @ 机器人（配合冷却与水贴静默过滤）。' },
  { key: 'tavernToneEnabled', title: '结合酒馆角色说话语气与情绪', desc: '优先读取当前群绑定的酒馆角色卡、性格口癖、世界书与心情系统，随赛况动态演化心境。' },
  { key: 'autoWatchLive', title: '未开赛时自动进入赛前守候', desc: '若暂无直播场次但存在即将开赛的世界赛（如总决赛），先守候并在开打瞬间无缝切入解说。' }
];

function formatMatchTime(iso) {
  const ms = Date.parse(String(iso || ''));
  if (!Number.isFinite(ms)) return '待定';
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).format(new Date(ms));
}

function modeBadge(mode) {
  if (mode === 'live') return '实时直播中';
  if (mode === 'replay') return '回放试播中';
  if (mode === 'waiting') return '赛前守候中';
  return '已结束';
}

async function submitAddAdmin() {
  adminQqError.value = '';
  try {
    await c.addWorldsAdminQq(adminQqInput.value);
    adminQqInput.value = '';
  } catch (error) {
    adminQqError.value = error.message;
  }
}

onMounted(() => {
  void c.loadWorldsCommentary(false);
});
</script>

<template>
  <div class="worlds-workspace">
    <article class="card panel">
      <div class="panel-heading">
        <div>
          <h2>赛况解说总览</h2>
          <p class="muted">管理员在 QQ 发话即可唤醒直播或回放解说；未开赛场次将按北京时间自动守候开局。</p>
        </div>
        <button type="button" class="secondary" :disabled="c.state.busy.worldsStatus" @click="c.loadWorldsCommentary(true)">
          <WorkspaceIcon name="refresh" />
          刷新赛程与状态
        </button>
      </div>
      <div class="stats-grid">
        <div class="stat-box"><span>活跃解说会话</span><b>{{ stats.activeSessionCount }}</b></div>
        <div class="stat-box"><span>专属管理员</span><b>{{ stats.adminCount }}</b></div>
        <div class="stat-box"><span>主动解说次数</span><b>{{ stats.commentarySent }}</b></div>
        <div class="stat-box"><span>免 @ 接话次数</span><b>{{ stats.freeChatReplies }}</b></div>
        <div class="stat-box"><span>水贴静默跳过</span><b>{{ stats.freeChatSilent }}</b></div>
      </div>
    </article>

    <article class="card panel">
      <div class="panel-heading">
        <div>
          <h2>解说管理员名单</h2>
          <p class="muted">在此添加一位或多位指定 QQ 为解说管理员，管理员在群内发话即可开启/关闭解说。</p>
        </div>
      </div>

      <div class="admin-add-row">
        <input
          v-model="adminQqInput"
          type="text"
          inputmode="numeric"
          placeholder="输入管理员 QQ 号（5–20 位数字）"
          @keydown.enter.prevent="submitAddAdmin"
        />
        <button type="button" class="primary" :disabled="c.state.busy.worldsSettings || !adminQqInput.trim()" @click="submitAddAdmin">
          添加管理员
        </button>
      </div>
      <p v-if="adminQqError" class="error-inline">{{ adminQqError }}</p>

      <div v-if="settings.adminQqs?.length" class="admin-chip-list">
        <span v-for="qq in settings.adminQqs" :key="qq" class="admin-chip">
          <span>QQ {{ qq }}</span>
          <button type="button" class="chip-remove" :aria-label="`移除管理员 ${qq}`" :disabled="c.state.busy.worldsSettings" @click="c.removeWorldsAdminQq(qq)">×</button>
        </span>
      </div>
      <p v-else class="muted empty-hint">尚未单独指定管理员 QQ 号。下方勾选「兼认 QQ 群主 / 群管理员」时，群管也可直接开关解说。</p>

      <label class="toggle-item inline-toggle">
        <div class="toggle-copy">
          <b>同时兼认 QQ 群主 / 群管理员</b>
          <small>取消勾选后，仅上方名单内的指定 QQ 号可触发开启或停止（包括自然语言唤醒）。</small>
        </div>
        <input v-model="settings.allowGroupAdmins" type="checkbox" :disabled="c.state.busy.worldsSettings" @change="c.saveWorldsCommentarySettings(false)" />
      </label>
    </article>

    <article class="card panel">
      <div class="panel-heading">
        <div>
          <h2>LoL 世界赛赛程与群控启停</h2>
          <p class="muted">可在此直接为白名单群开启实时/守候解说或用已完成世界赛做倍速回放演练。</p>
        </div>
      </div>

      <div v-if="overview.error" class="callout warn-callout">赛程获取暂不可用：{{ overview.error }}</div>

      <div class="schedule-columns">
        <div class="schedule-box">
          <b>正在直播 ({{ overview.live?.length || 0 }})</b>
          <ul v-if="overview.live?.length">
            <li v-for="m in overview.live" :key="m.matchId">
              <button type="button" class="match-pick" @click="matchQuery = m.blueCode">
                {{ m.blueCode }} vs {{ m.redCode }} ({{ m.scores.blue }}:{{ m.scores.red }})
              </button>
            </li>
          </ul>
          <p v-else class="muted">当前暂无进行中的场次</p>
        </div>

        <div class="schedule-box">
          <b>即将开打 ({{ overview.upcoming?.length || 0 }})</b>
          <ul v-if="overview.upcoming?.length">
            <li v-for="m in overview.upcoming.slice(0, 4)" :key="m.matchId">
              <button type="button" class="match-pick" @click="matchQuery = m.blueCode">
                {{ m.blueCode }} vs {{ m.redCode }} · {{ formatMatchTime(m.startTime) }}
              </button>
            </li>
          </ul>
          <p v-else class="muted">暂无后续待开赛赛程</p>
        </div>

        <div class="schedule-box">
          <b>可回放场次 ({{ overview.completed?.length || 0 }})</b>
          <ul v-if="overview.completed?.length">
            <li v-for="m in overview.completed.slice(0, 4)" :key="m.matchId">
              <button type="button" class="match-pick" @click="matchQuery = m.blueCode">
                {{ m.blueCode }} vs {{ m.redCode }} ({{ m.scores.blue }}:{{ m.scores.red }})
              </button>
            </li>
          </ul>
          <p v-else class="muted">暂无可回放场次</p>
        </div>
      </div>

      <div class="launch-row">
        <select v-model="selectedTargetKey" aria-label="选择目标群或私聊账号">
          <option value="" disabled>选择白名单群或私聊账号</option>
          <option v-for="t in targetOptions" :key="t.value" :value="t.value">{{ t.label }}</option>
        </select>
        <input v-model="matchQuery" type="text" placeholder="可选队伍筛选（如 BLG、GEN）" />
        <button type="button" class="primary" :disabled="!selectedTargetKey || !settings.enabled || c.state.busy.worldsSession" @click="c.startWorldsSession({ targetKey: selectedTargetKey, mode: 'live', query: matchQuery })">
          开启实时/守候解说
        </button>
        <button type="button" class="secondary" :disabled="!selectedTargetKey || !settings.enabled || c.state.busy.worldsSession" @click="c.startWorldsSession({ targetKey: selectedTargetKey, mode: 'replay', query: matchQuery })">
          启动回放试播
        </button>
        <button type="button" class="secondary" :disabled="!selectedTargetKey || !settings.enabled || c.state.busy.worldsSession" @click="c.startWorldsSession({ targetKey: selectedTargetKey, mode: 'replay', query: matchQuery, durationSeconds: 120 })">
          2 分钟回放测试
        </button>
      </div>

      <div v-if="sessions.length" class="session-list">
        <div v-for="s in sessions" :key="s.groupId" class="session-card" :class="{ active: s.active }">
          <div class="session-head">
            <div>
              <strong>{{ sessionTargetLabel(s) }} · {{ s.matchTitle || '世界赛' }}</strong>
              <span class="session-badge">{{ modeBadge(s.mode) }}</span>
              <span v-if="s.testDurationSeconds > 0" class="session-badge">{{ s.testDurationSeconds }}秒测试</span>
              <span v-if="s.active && s.targetType !== 'private' && !String(s.groupId || '').startsWith('private:') && settings.freeChatEnabled" class="free-badge">已解除 @ 限制</span>
            </div>
            <button v-if="s.active" type="button" class="danger-outline" :disabled="c.state.busy.worldsSession" @click="c.stopWorldsSession(s.groupId)">
              停止解说
            </button>
          </div>
          <p class="session-meta">
            BO{{ s.bestOf }} 大比分 {{ s.blueCode }} {{ s.scores?.blue ?? 0 }}:{{ s.scores?.red ?? 0 }} {{ s.redCode }} · 第 {{ s.gameNumber }} 局
            <span v-if="s.startedByQq"> · 触发者 {{ s.startedByName || s.startedByQq }}</span>
          </p>
          <p v-if="s.recentHighlights?.length" class="session-highlight">
            最新播报：{{ s.recentHighlights[s.recentHighlights.length - 1].text }}
          </p>
        </div>
      </div>
    </article>

    <article class="card panel">
      <div class="panel-heading">
        <div>
          <h2>解说规则与频率参数</h2>
          <p class="muted">调整自动触发节奏与免 @ 讨论冷却，避免刷屏并节省 Token。</p>
        </div>
        <button type="button" class="primary" :disabled="!c.state.worldsCommentary || c.state.busy.worldsSettings" @click="c.saveWorldsCommentarySettings(false)">
          <WorkspaceIcon name="check" />
          {{ c.state.busy.worldsSettings ? '保存中…' : '保存设置' }}
        </button>
      </div>

      <p v-if="c.state.worldsCommentaryError" class="error-inline">{{ c.state.worldsCommentaryError }}</p>

      <div class="toggle-grid">
        <label v-for="item in toggleItems" :key="item.key" class="toggle-item">
          <div class="toggle-copy">
            <b>{{ item.title }}</b>
            <small>{{ item.desc }}</small>
          </div>
          <input v-model="settings[item.key]" type="checkbox" :disabled="item.key !== 'enabled' && !settings.enabled" />
        </label>
      </div>

      <div class="slot-grid">
        <label class="slot-item">
          <span>赛况轮询间隔（秒，10–120）</span>
          <input v-model.number="settings.pollIntervalSeconds" type="number" min="10" max="120" :disabled="!settings.enabled" />
        </label>
        <label class="slot-item">
          <span>主动解说冷却（秒，10–180）</span>
          <input v-model.number="settings.commentaryCooldownSeconds" type="number" min="10" max="180" :disabled="!settings.enabled" />
        </label>
        <label class="slot-item">
          <span>免 @ 回复冷却（秒，5–120）</span>
          <input v-model.number="settings.freeChatCooldownSeconds" type="number" min="5" max="120" :disabled="!settings.enabled || !settings.freeChatEnabled" />
        </label>
        <label class="slot-item">
          <span>冷场阶段总结（分钟，3–30）</span>
          <input v-model.number="settings.idleSummaryMinutes" type="number" min="3" max="30" :disabled="!settings.enabled" />
        </label>
        <label class="slot-item">
          <span>单次解说最长持续（小时，1–12）</span>
          <input v-model.number="settings.maxSessionHours" type="number" min="1" max="12" :disabled="!settings.enabled" />
        </label>
      </div>

      <div class="callout command-callout">
        <b>QQ 群 / 私聊指令与管理员发话唤醒速查</b>
        <p>管理员发话自然开启/关闭：直接发「<code>开启世界赛解说</code>」「<code>开始解说</code>」「<code>停止解说</code>」（仅鉴权通过的管理员生效）</p>
        <p>快捷管理指令：<code>/解说 开 [队名]</code> · <code>/解说 回放 [队名]</code> · <code>/解说 测试 [队名] [分钟]</code>（私聊同样支持）· <code>/解说 停</code></p>
        <p>管理员名单操作：<code>/解说 管理员 添加 &lt;QQ号&gt;</code> · <code>/解说 管理员 删除 &lt;QQ号&gt;</code> · <code>/解说 管理员 列表</code></p>
        <p>通用赛况查询：<code>/解说 赛况</code> · <code>/解说 帮助</code></p>
      </div>
    </article>
  </div>
</template>

<style scoped>
.worlds-workspace { display: flex; flex-direction: column; gap: 24px; }
.stats-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 12px; }
.stat-box { padding: 14px 16px; border: 1px solid var(--line); border-radius: 14px; background: #fbfcff; display: flex; flex-direction: column; gap: 6px; }
.stat-box span { font-size: 12px; color: var(--muted); }
.stat-box b { font-size: 22px; color: var(--ink); }
.admin-add-row { display: flex; flex-wrap: wrap; gap: 10px; margin-bottom: 12px; }
.admin-add-row input { flex: 1; min-width: 220px; }
.admin-chip-list { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 14px; }
.admin-chip { display: inline-flex; align-items: center; gap: 8px; padding: 6px 10px; border: 1px solid var(--line); border-radius: 999px; background: #f8faff; font-size: 13px; }
.chip-remove { border: 0; background: transparent; color: var(--muted); cursor: pointer; font-size: 16px; line-height: 1; padding: 0 2px; }
.chip-remove:hover { color: #dc2626; }
.empty-hint { margin: 0 0 12px; font-size: 13px; }
.inline-toggle { margin-top: 6px; }
.schedule-columns { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 14px; margin-bottom: 16px; }
.schedule-box { padding: 12px 14px; border: 1px solid var(--line); border-radius: 12px; background: #fbfcff; font-size: 13px; }
.schedule-box ul { list-style: none; padding: 0; margin: 8px 0 0; display: flex; flex-direction: column; gap: 6px; }
.match-pick { border: 1px solid var(--line); border-radius: 8px; background: white; padding: 5px 9px; font-size: 12px; text-align: left; cursor: pointer; width: 100%; }
.match-pick:hover { border-color: var(--green); }
.launch-row { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; margin-bottom: 16px; }
.launch-row select, .launch-row input { min-width: 180px; }
.session-list { display: flex; flex-direction: column; gap: 10px; }
.session-card { padding: 14px; border: 1px solid var(--line); border-radius: 12px; background: #fbfcff; }
.session-card.active { border-color: #93c5fd; background: #f6faff; }
.session-head { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; }
.session-badge, .free-badge { margin-left: 8px; padding: 2px 8px; border-radius: 999px; font-size: 11px; border: 1px solid var(--line); background: white; }
.free-badge { color: var(--green); border-color: #a7f3d0; background: #ecfdf5; }
.session-meta { margin: 8px 0 0; font-size: 12px; color: var(--muted); }
.session-highlight { margin: 8px 0 0; font-size: 13px; line-height: 1.6; }
.danger-outline { padding: 6px 12px; border: 1px solid #fecaca; border-radius: 8px; background: white; color: #dc2626; cursor: pointer; font-size: 12px; }
.toggle-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(290px, 1fr)); gap: 14px; margin-top: 8px; }
.toggle-item { display: flex; align-items: flex-start; justify-content: space-between; gap: 14px; padding: 14px 16px; border: 1px solid var(--line); border-radius: 12px; background: #fbfcff; cursor: pointer; }
.toggle-copy { display: flex; flex-direction: column; gap: 4px; }
.toggle-copy b { font-size: 13px; color: var(--ink); }
.toggle-copy small { font-size: 12px; line-height: 1.55; color: var(--muted); }
.toggle-item input { width: 18px; height: 18px; margin-top: 2px; flex-shrink: 0; }
.slot-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 14px; margin-top: 16px; }
.slot-item { display: flex; flex-direction: column; gap: 6px; font-size: 12px; color: var(--muted); }
.command-callout { margin-top: 16px; }
.command-callout p { margin: 6px 0 0; font-size: 12px; line-height: 1.75; word-break: break-word; }
.warn-callout { margin-bottom: 14px; }
.error-inline { margin: 8px 0 0; color: #dc2626; font-size: 13px; }
</style>
