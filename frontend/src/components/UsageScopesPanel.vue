<script setup>
import { inject, onMounted, reactive, ref } from 'vue';
import { consoleKey } from '../composables/useConsole';

const c = inject(consoleKey);
const filters = reactive({ start: '', end: '', provider: '' });
const data = ref(null);
const error = ref('');
const busy = ref(false);

async function load() {
  busy.value = true;
  error.value = '';
  try {
    data.value = await c.api(`usage-scopes?${new URLSearchParams(filters)}`);
  } catch (e) {
    error.value = e.message;
  } finally {
    busy.value = false;
  }
}

onMounted(load);
</script>

<template>
  <section class="card panel scopes-panel">
    <div class="panel-heading">
      <div>
        <h2>群聊与成员消耗排名</h2>
        <p class="muted">按群聊、私聊和系统任务记录。金额为本地归属估算，不用于拆分官方固定基准；历史缺少明细的调用只能补录 Token 与次数。</p>
      </div>
    </div>

    <form class="scope-filters" @submit.prevent="load">
      <label class="scope-filter-field">
        开始日期
        <input v-model="filters.start" type="date" />
      </label>
      <label class="scope-filter-field">
        结束日期
        <input v-model="filters.end" type="date" />
      </label>
      <label class="scope-filter-field">
        API
        <select v-model="filters.provider">
          <option value="">全部渠道</option>
          <option value="deepseek">DeepSeek</option>
          <option value="openai">OpenAI</option>
          <option value="kimi">Kimi</option>
        </select>
      </label>
      <button type="submit" class="secondary scope-submit-btn" :disabled="busy">
        {{ busy ? '查询中…' : '查询排名' }}
      </button>
    </form>

    <p v-if="error" class="error-text" role="alert">{{ error }}</p>

    <template v-if="data">
      <div class="scope-summary-strip">
        <div class="scope-summary-item">
          <span>模型请求</span>
          <strong>{{ data.totals.calls.toLocaleString() }} 次</strong>
        </div>
        <div class="scope-summary-item">
          <span>消耗 Tokens</span>
          <strong>{{ data.totals.tokens.toLocaleString() }}</strong>
        </div>
        <div class="scope-summary-item">
          <span>工具调用</span>
          <strong>{{ data.totals.toolCalls.toLocaleString() }} 次</strong>
        </div>
        <div class="scope-summary-item highlight">
          <span>归属估算</span>
          <strong>¥{{ data.totals.totalCost.toFixed(4) }}</strong>
        </div>
      </div>

      <div v-if="data.scopes.length" class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>会话</th>
              <th>模型请求</th>
              <th>工具</th>
              <th>Tokens</th>
              <th>估算费用</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in data.scopes" :key="row.kind + row.id">
              <td>{{ row.kind === 'group' ? '群聊' : row.kind === 'private' ? '私聊' : '系统' }} · {{ row.name || row.id }}</td>
              <td>{{ row.calls.toLocaleString() }}</td>
              <td>{{ row.toolCalls.toLocaleString() }}</td>
              <td>{{ row.tokens.toLocaleString() }}</td>
              <td><b>¥{{ row.totalCost.toFixed(4) }}</b></td>
            </tr>
          </tbody>
        </table>
      </div>
      <p v-else class="muted scope-empty">暂无归属统计。</p>

      <details class="scope-members-disclosure">
        <summary class="scope-members-summary">
          <span class="scope-disclosure-copy">
            <strong>成员消耗排名（前 200 名）</strong>
            <small>按成员 QQ 汇总群聊与私聊的模型调用、Tokens 及估算费用</small>
          </span>
          <span class="subtle-tag">{{ data.users?.length || 0 }} 位成员</span>
        </summary>
        <div class="scope-members-body">
          <div v-if="data.users?.length" class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>成员 / QQ</th>
                  <th>模型请求</th>
                  <th>Tokens</th>
                  <th>估算费用</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="row in data.users" :key="row.userId">
                  <td>{{ row.name }} · {{ row.userId }}</td>
                  <td>{{ row.calls.toLocaleString() }}</td>
                  <td>{{ row.tokens.toLocaleString() }}</td>
                  <td><b>¥{{ row.totalCost.toFixed(4) }}</b></td>
                </tr>
              </tbody>
            </table>
          </div>
          <p v-else class="muted scope-empty">当前筛选范围内暂无成员消耗记录。</p>
        </div>
      </details>
    </template>
  </section>
</template>

<style scoped>
.scopes-panel {
  display: grid;
  gap: 18px;
}

.scopes-panel .panel-heading {
  margin-bottom: 0;
}

.scopes-panel .panel-heading p {
  margin: 6px 0 0;
  font-size: 13px;
  line-height: 1.7;
}

.scope-filters {
  display: flex;
  gap: 14px;
  flex-wrap: wrap;
  align-items: flex-end;
}

.scope-filter-field {
  display: flex;
  flex-direction: column;
  gap: 8px;
  flex: 1 1 180px;
  min-width: 0;
  margin: 0;
  font-size: 13px;
  line-height: 18px;
  font-weight: 500;
  color: #425675;
}

.scope-filter-field input,
.scope-filter-field select {
  width: 100%;
  min-width: 0;
  height: 42px;
  min-height: 42px;
  margin: 0;
  box-sizing: border-box;
  font-size: 13px;
}

.scope-submit-btn {
  min-height: 42px;
  padding-inline: 20px;
  flex-shrink: 0;
}

.scope-summary-strip {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 12px;
  padding: 14px 18px;
  border-radius: 14px;
  background: #f5f7fd;
  border: 1px solid #e1e7f5;
}

.scope-summary-item {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.scope-summary-item span {
  font-size: 12px;
  color: var(--muted);
}

.scope-summary-item strong {
  font-size: 17px;
  font-weight: 650;
  color: #354e7b;
  font-variant-numeric: tabular-nums;
}

.scope-summary-item.highlight strong {
  color: var(--accent);
}

.scope-members-disclosure {
  margin-top: 2px;
  border: 1px solid #dfe6f4;
  border-radius: 16px;
  background: #f8faff;
  overflow: hidden;
  transition: border-color 0.16s, background-color 0.16s;
}

.scope-members-disclosure[open] {
  background: #ffffff;
  border-color: #c5d4ef;
}

.scope-members-summary {
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 15px 20px;
  cursor: pointer;
  list-style: none;
  user-select: none;
  transition: background-color 0.15s;
}

.scope-members-summary::marker {
  content: "";
}

.scope-members-summary::-webkit-details-marker {
  display: none;
}

.scope-members-summary:hover {
  background: #f1f5fe;
}

.scope-disclosure-copy {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.scope-disclosure-copy strong {
  font-size: 15px;
  font-weight: 600;
  color: var(--ink);
}

.scope-disclosure-copy small {
  margin: 0;
  font-size: 12px;
  color: var(--muted);
  line-height: 1.5;
}

.scope-members-summary > .subtle-tag {
  flex: 0 0 auto;
  white-space: nowrap;
}

.scope-members-summary::after {
  flex: 0 0 auto;
  content: '⌄';
  color: var(--accent);
  font-size: 19px;
  line-height: 1;
  transition: transform 0.15s;
}

.scope-members-disclosure:not([open]) .scope-members-summary::after {
  transform: rotate(-90deg);
}

.scope-members-body {
  padding: 18px 20px 20px;
  border-top: 1px solid var(--line);
}

.scope-empty {
  margin: 0;
  padding: 8px 4px;
  font-size: 13px;
}

@media (max-width: 720px) {
  .scope-summary-strip {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .scope-submit-btn {
    width: 100%;
  }
}
</style>
