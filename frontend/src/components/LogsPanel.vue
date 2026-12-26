<script setup>
import { computed, inject, onUnmounted } from 'vue';
import LogDetailDialog from './LogDetailDialog.vue';
import { consoleKey, logLabels, timeText } from '../composables/useConsole';
const c = inject(consoleKey);
onUnmounted(() => c.closeLogDetail());
function openRow(log, event) {
  if (event.type === 'click' && window.getSelection()?.toString()) return;
  c.openLogDetail(log);
}
const displayedLogs = computed(() => (c.state.logHistory ? c.state.logHistory.items : c.filteredLogs));
const isHistoryMode = computed(() => Boolean(c.state.logHistory));
const hasPrev = computed(() => (c.state.logHistory?.offset || 0) > 0);
const hasNext = computed(() => {
  const h = c.state.logHistory;
  return Boolean(h && h.offset + h.items.length < h.total);
});
function searchHistory() {
  void c.loadLogHistory({ offset: 0 });
}
function pageHistory(delta) {
  const h = c.state.logHistory;
  if (!h) return;
  const nextOffset = Math.max(0, h.offset + delta * h.limit);
  void c.loadLogHistory({ offset: nextOffset });
}
const searchLabels = { not_used: '本轮未使用搜索', pending: '待搜索', searching: '搜索中', completed: '已搜索', empty: '搜索无结果', failed: '搜索失败', disabled: '联网关闭', skipped_image: '纯图片跳过搜索', skipped_video: '已读取 B 站原视频资料' };
</script>

<template>
  <section id="page-logs" class="page">
    <div class="page-heading">
      <div>
        <span class="eyebrow">FOLLOW EVERY RESPONSE</span>
        <h1>每一次回应，都有迹可循<span class="title-dot">.</span></h1>
        <p class="muted">实时展示最近 200 条记录，运行日志已通过 SQLite 持久化保存（最多 3000 条），支持重启后追踪与历史检索。</p>
      </div>
      <label class="filter-label">日志级别<select v-model="c.state.filter" @change="isHistoryMode && searchHistory()"><option value="all">全部记录</option><option value="error">错误</option><option value="warn">提醒</option><option value="success">成功</option><option value="info">信息</option></select></label>
    </div>

    <form class="card log-search-bar" @submit.prevent="searchHistory">
      <select v-model="c.state.logSource" aria-label="日志来源">
        <option value="">全部来源</option>
        <option value="social_link">链接解析</option>
        <option value="qq_account_switch">账号切换</option>
        <option value="napcat_offline">QQ 离线事件</option>
        <option value="music">歌曲点播</option>
        <option value="help">全局帮助</option>
      </select>
      <input v-model="c.state.logSearch" type="search" maxlength="100" aria-label="搜索历史日志" placeholder="按任务 ID、群号、平台或事件关键词搜索">
      <button class="secondary" type="submit" :disabled="c.state.busy.logHistory">{{ c.state.busy.logHistory ? '查询中…' : '查询历史' }}</button>
      <button v-if="isHistoryMode" class="text-button" type="button" @click="c.clearLogHistory">返回实时视图</button>
    </form>
    <p v-if="c.state.logHistoryError" class="error-text" role="alert">{{ c.state.logHistoryError }}</p>
    <div v-if="isHistoryMode" class="history-meta">
      <span>持久化历史检索：共 {{ c.state.logHistory.total }} 条，当前显示第 {{ c.state.logHistory.offset + 1 }}–{{ c.state.logHistory.offset + c.state.logHistory.items.length }} 条</span>
      <div class="history-pager">
        <button class="secondary" type="button" :disabled="!hasPrev || c.state.busy.logHistory" @click="pageHistory(-1)">上一页</button>
        <button class="secondary" type="button" :disabled="!hasNext || c.state.busy.logHistory" @click="pageHistory(1)">下一页</button>
      </div>
    </div>

    <div class="card table-wrap logs-table">
      <table>
        <thead><tr><th>时间</th><th>状态</th><th>事件</th><th>模型调用</th><th>消耗 Tokens</th><th>会话</th><th>耗时</th></tr></thead>
        <tbody>
          <tr v-for="log in displayedLogs" :key="log.id" class="log-row" tabindex="0" :aria-label="`${log.message}${log.id ? `，任务 ID ${String(log.id).slice(0, 8)}` : ''}，查看详情`" @click="openRow(log, $event)" @keydown.enter.prevent="openRow(log, $event)" @keydown.space.prevent="openRow(log, $event)">
            <td class="log-time" data-label="时间">{{ timeText(log.time) }}</td>
            <td class="log-status" data-label="状态"><span class="log-badge" :class="log.level">{{ logLabels[log.level] }}</span></td>
            <td class="log-event" data-label="事件"><span class="event-text">{{ log.message }}<span aria-hidden="true"> ↗</span></span>
              <small v-if="log.id" class="task-reference" :title="log.id">任务 ID <code>{{ String(log.id).slice(0, 8) }}</code></small>
              <small v-if="typeof log.thinkingEnabled === 'boolean'" class="request-modes">深度思考{{ log.thinkingEnabled ? '开启' : '关闭' }} · {{ searchLabels[log.searchStatus] || '待搜索' }}{{ log.searchStatus === 'completed' ? ` ${log.searchResults} 条` : '' }}<template v-if="log.contextTurns"> · 上下文 {{ log.contextTurns }} 轮</template><template v-if="log.imageCount"> · 识图 {{ log.imageCount }} 张</template></small></td>
            <td class="log-ds" data-label="模型调用"><span v-if="typeof log.deepseekCalled === 'boolean'" class="log-badge" :class="log.deepseekCalled ? 'success' : ''">{{ log.deepseekCalled ? '已调用' : '未调用' }}</span><span v-else>—</span></td>
            <td class="token-usage" data-label="Tokens">
              <template v-if="typeof log.deepseekCalled === 'boolean'">
                <strong>{{ log.tokens ?? '未知' }}<template v-if="log.cost != null"> · ¥{{ Number(log.cost).toFixed(4) }}</template></strong>
                <small>输入 {{ log.promptTokens ?? '未知' }}<template v-if="log.cachedTokens">（命中 {{ log.cachedTokens }}）</template> · 输出 {{ log.completionTokens ?? '未知' }}</small>
              </template>
              <template v-else>—</template>
            </td>
            <td class="log-group" data-label="会话">{{ log.messageType === 'private' ? `私聊 · ${log.user}` : log.group || '—' }}</td>
            <td class="log-duration" data-label="耗时">{{ log.duration != null ? `${(log.duration / 1000).toFixed(1)}s` : '—' }}</td>
          </tr>
        </tbody>
      </table>
      <div v-if="!displayedLogs.length" class="empty">暂无运行记录</div>
    </div>
    <p class="footnote">Tokens 以 DeepSeek 返回的 usage 为准；请求中、超时或接口未返回用量时显示「未知」。未调用时为 0，普通系统事件显示「—」。</p>
    <p class="footnote">图片 Token 包含在输入用量中，思考 Token 包含在输出用量中。联网搜索按请求次数另行计费，不计入此处 Token 总数。</p>
    <p class="footnote">消息详情仅向已登录管理员展示；运行日志与详情已持久化到本地 SQLite（最多保留近 14 天 / 3000 条），服务重启后仍可追踪排查。</p>
    <LogDetailDialog v-if="c.state.logDetailId" />
  </section>
</template>

<style scoped>
.log-search-bar { display: flex; gap: 10px; align-items: center; padding: 14px 16px; margin-bottom: 16px; flex-wrap: wrap; }
.log-search-bar select { width: auto; min-width: 120px; }
.log-search-bar input { flex: 1; min-width: 180px; }
.history-meta { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; margin: 0 0 12px; font-size: 12px; color: var(--muted); }
.history-pager { display: flex; gap: 8px; }
.token-usage { font-variant-numeric: tabular-nums; }
.token-usage strong { display: block; font-size: 12px; font-weight: 550; color: var(--green); }
.token-usage small { display: block; margin-top: 5px; color: var(--muted); font-size: 9px; }
.task-reference { display: block; margin-top: 4px; font-size: 11px; color: var(--muted); }
.task-reference code { font-family: ui-monospace, Menlo, Consolas, monospace; }
.request-modes { display: block; margin-top: 6px; color: var(--muted); font-size: 9px; }
.log-row { cursor: pointer; transition: background .15s; }
.log-row:hover { background: var(--accent-soft, #eef2fc); }
.log-row:focus-visible { outline: 2px solid var(--accent, var(--green)); outline-offset: -2px; }
.event-text { color: var(--green); line-height: 1.7; }
.event-text span { color: var(--muted); font-size: 10px; }
@media (max-width: 650px) {
  .logs-table { background: transparent; border: 0; overflow: visible; }
  table, tbody { display: block; white-space: normal; }
  thead { display: none; }
  .log-row { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 14px 18px; padding: 18px; margin-bottom: 12px; border: 1px solid var(--line); border-radius: 14px; background: white; }
  .log-row td { display: block; padding: 0; border: 0; min-width: 0; overflow-wrap: anywhere; font-size: 13px; }
  td::before { content: attr(data-label); display: block; font-size: 11px; color: var(--muted); margin-bottom: 6px; }
  .log-row .log-time, .log-row .log-status { display: flex; gap: 10px; align-items: center; }
  .log-time::before, .log-status::before, .log-event::before { display: none; }
  .log-status { justify-content: flex-end; }
  .log-event, .token-usage { grid-column: 1 / -1; }
  .event-text { font-size: 14px; }
  .token-usage strong { display: inline; margin-right: 10px; font-size: 16px; }
  .token-usage small { display: inline; font-size: 11px; }
  .request-modes { font-size: 11px; line-height: 1.7; }
  .log-group { grid-row: 4; }.log-duration { grid-row: 4; }
}
</style>
