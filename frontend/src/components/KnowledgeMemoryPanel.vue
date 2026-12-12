<script setup>
import { computed, inject, onMounted, reactive, ref } from "vue";
import { consoleKey } from "../composables/useConsole";

const c = inject(consoleKey);

const tabs = computed(() => (!c.state.role || c.state.role === 'owner')
  ? [
      { id: "knowledge", label: "知识库 FAQ" },
      { id: "memory", label: "长期记忆" },
      { id: "reminders", label: "定时提醒" },
    ]
  : [
      { id: "knowledge", label: "知识库 FAQ" },
      { id: "reminders", label: "定时提醒" },
    ]);

const activeTab = ref("knowledge");

const knowledgeForm = reactive({
  scopeId: "all",
  title: "",
  tags: "",
  content: "",
  enabled: true,
});
const editingId = ref("");

const memoryForm = reactive({
  scopeType: "group",
  scopeId: "",
  content: "",
});

const reminderForm = reactive({
  targetType: "group",
  groupId: "",
  userId: "",
  time: "",
  content: "",
});

const errorText = computed(() => {
  const err = c.state.kbMemory && c.state.kbMemory.error;
  if (!err) return "";
  if (typeof err === "string") return err;
  if (err.message) return String(err.message);
  return "操作失败，请稍后重试。";
});

function isOn(flag) {
  return c.state.config[flag] !== false;
}

function scopeLabel(scopeId) {
  return !scopeId || scopeId === "all" ? "[全局]" : `[群 ${scopeId}]`;
}

function memoryScopeLabel(item) {
  return item.scopeType === "user" ? `用户 ${item.scopeId}` : `群 ${item.scopeId}`;
}

function preview(text, limit = 180) {
  const value = String(text || "");
  return value.length > limit ? `${value.slice(0, limit)}…` : value;
}

function formatTriggerAt(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value || "");
  return date.toLocaleString("zh-CN", {
    timeZone: "Asia/Shanghai",
    hour12: false,
  });
}

function repeatText(item) {
  const repeat = item.repeat || item.repeatType || "";
  if (!repeat || repeat === "none" || repeat === "once") return "单次";
  return `重复 · ${repeat}`;
}

function reminderTarget(item) {
  if (item.targetType === "private") return `私聊 ${item.userId || ""}`.trim();
  return `群 ${item.groupId || item.scopeId || ""}`.trim();
}

function resetKnowledgeForm() {
  knowledgeForm.scopeId = "all";
  knowledgeForm.title = "";
  knowledgeForm.tags = "";
  knowledgeForm.content = "";
  knowledgeForm.enabled = true;
  editingId.value = "";
}

async function submitKnowledge() {
  const scopeId = knowledgeForm.scopeId.trim() || "all";
  const title = knowledgeForm.title.trim();
  const content = knowledgeForm.content.trim();
  if (!title || title.length > 120) return;
  if (content.length < 1 || content.length > 4000) return;
  await c.saveKnowledgeEntry(
    {
      scopeId,
      title,
      tags: knowledgeForm.tags.trim(),
      content,
      enabled: knowledgeForm.enabled,
    },
    editingId.value,
  );
  resetKnowledgeForm();
}

function startEditKnowledge(item) {
  editingId.value = item.id;
  knowledgeForm.scopeId = item.scopeId || "all";
  knowledgeForm.title = item.title || "";
  knowledgeForm.tags = item.tags || "";
  knowledgeForm.content = item.content || "";
  knowledgeForm.enabled = item.enabled !== false;
  activeTab.value = "knowledge";
}

async function toggleKnowledge(item) {
  await c.saveKnowledgeEntry({ enabled: !item.enabled }, item.id);
}

async function removeKnowledge(item) {
  await c.deleteKnowledgeEntry(item.id);
  if (editingId.value === item.id) resetKnowledgeForm();
}

async function submitMemory() {
  const scopeId = memoryForm.scopeId.trim();
  const content = memoryForm.content.trim();
  if (!/^\d{5,20}$/.test(scopeId)) return;
  if (content.length < 1 || content.length > 400) return;
  await c.addMemoryFact({
    scopeType: memoryForm.scopeType,
    scopeId,
    content,
    botId: c.state.napcat?.account?.userId || "",
  });
  memoryForm.scopeId = "";
  memoryForm.content = "";
}

async function removeMemory(item) {
  await c.deleteMemoryFact(item.id);
}

async function submitReminder() {
  const time = reminderForm.time.trim();
  const content = reminderForm.content.trim();
  const userId = reminderForm.userId.trim();
  if (!time || !content) return;
  if (reminderForm.targetType === "group" && !/^\d{5,20}$/.test(reminderForm.groupId.trim())) return;
  if (!/^\d{5,20}$/.test(userId)) return;
  await c.addReminder({
    targetType: reminderForm.targetType,
    groupId: reminderForm.targetType === "group" ? reminderForm.groupId.trim() : "",
    userId,
    time,
    content,
    botId: c.state.napcat?.account?.userId || "",
  });
  reminderForm.groupId = "";
  reminderForm.userId = "";
  reminderForm.time = "";
  reminderForm.content = "";
}

async function removeReminder(item) {
  await c.deleteReminder(item.id);
}

onMounted(() => {
  void c.loadKnowledge();
  if (!c.state.role || c.state.role === 'owner') void c.loadMemories();
  void c.loadReminders();
});
</script>

<template>
  <section class="panel-stack">
    <article class="card panel">
      <header class="panel-head">
        <h2 class="panel-title">知识与记忆</h2>
        <p class="panel-hint">插件开关会立即同步到机器人运行时。</p>
      </header>

      <div class="switch-bar">
        <button
          type="button"
          class="switch-btn"
          :class="{ on: isOn('longTermMemoryEnabled') }"
          @click="c.toggleAutomationFlag('longTermMemoryEnabled', '长期记忆')"
        >
          <span class="switch-dot" aria-hidden="true"></span>
          <span class="switch-label">长期记忆</span>
          <span class="switch-state">{{ isOn("longTermMemoryEnabled") ? "已开启" : "已关闭" }}</span>
        </button>

        <button
          type="button"
          class="switch-btn"
          :class="{ on: isOn('knowledgeBaseEnabled') }"
          @click="c.toggleAutomationFlag('knowledgeBaseEnabled', '群知识库')"
        >
          <span class="switch-dot" aria-hidden="true"></span>
          <span class="switch-label">群知识库</span>
          <span class="switch-state">{{ isOn("knowledgeBaseEnabled") ? "已开启" : "已关闭" }}</span>
        </button>

        <button
          type="button"
          class="switch-btn"
          :class="{ on: isOn('remindersEnabled') }"
          @click="c.toggleAutomationFlag('remindersEnabled', '定时提醒')"
        >
          <span class="switch-dot" aria-hidden="true"></span>
          <span class="switch-label">定时提醒</span>
          <span class="switch-state">{{ isOn("remindersEnabled") ? "已开启" : "已关闭" }}</span>
        </button>
      </div>

      <p v-if="errorText" class="error-text" role="alert">{{ errorText }}</p>

      <div class="section-tabs" role="tablist">
        <button
          v-for="tab in tabs"
          :key="tab.id"
          type="button"
          role="tab"
          class="section-tab"
          :class="{ active: activeTab === tab.id }"
          :aria-selected="activeTab === tab.id"
          @click="activeTab = tab.id"
        >
          {{ tab.label }}
        </button>
      </div>
    </article>

    <article v-if="activeTab === 'knowledge'" class="card panel">
      <header class="panel-head">
        <h2 class="panel-title">知识库 FAQ</h2>
        <p class="panel-hint">按群隔离的问答条目，命中后可直接回复群成员。</p>
      </header>

      <div class="filter-row">
        <label class="field field-inline">
          <span class="field-label">范围</span>
          <input
            v-model="c.state.kbMemory.scopeId"
            class="input"
            type="text"
            placeholder="all 或群号"
          />
        </label>
        <label class="field field-grow">
          <span class="field-label">关键词</span>
          <input
            v-model="c.state.kbMemory.query"
            class="input"
            type="text"
            placeholder="搜索标题或内容"
          />
        </label>
        <button type="button" class="btn" @click="c.loadKnowledge()">查询</button>
      </div>

      <form class="editor" @submit.prevent="submitKnowledge">
        <h3 class="editor-title">{{ editingId ? "编辑条目" : "新增条目" }}</h3>

        <label class="field">
          <span class="field-label">作用范围</span>
          <input
            v-model="knowledgeForm.scopeId"
            class="input"
            type="text"
            maxlength="20"
            placeholder="all"
          />
          <span class="field-hint">填 all 表示全局，或填 5-20 位群号</span>
        </label>

        <label class="field">
          <span class="field-label">标题</span>
          <input
            v-model="knowledgeForm.title"
            class="input"
            type="text"
            maxlength="120"
            placeholder="例如：如何申请入群"
          />
        </label>

        <label class="field">
          <span class="field-label">标签</span>
          <input
            v-model="knowledgeForm.tags"
            class="input"
            type="text"
            maxlength="120"
            placeholder="多个标签用逗号分隔"
          />
        </label>

        <label class="field">
          <span class="field-label">内容</span>
          <textarea
            v-model="knowledgeForm.content"
            class="input textarea"
            maxlength="4000"
            rows="6"
            placeholder="命中时机器人回复的正文"
          ></textarea>
        </label>

        <label class="check">
          <input v-model="knowledgeForm.enabled" type="checkbox" />
          <span>启用该条目</span>
        </label>

        <div class="editor-actions">
          <button type="submit" class="btn">{{ editingId ? "保存修改" : "添加条目" }}</button>
          <button
            v-if="editingId"
            type="button"
            class="btn btn-ghost"
            @click="resetKnowledgeForm()"
          >
            取消编辑
          </button>
        </div>
      </form>

      <ul class="entry-list">
        <li v-for="item in c.state.kbMemory.items" :key="item.id" class="entry">
          <div class="entry-head">
            <span class="scope-badge">{{ scopeLabel(item.scopeId) }}</span>
            <span class="entry-title">{{ item.title }}</span>
            <span class="badge" :class="item.enabled ? 'badge-on' : 'badge-off'">
              {{ item.enabled ? "启用" : "停用" }}
            </span>
          </div>
          <p v-if="item.tags" class="entry-tags">{{ item.tags }}</p>
          <p class="entry-body">{{ preview(item.content) }}</p>
          <div class="entry-actions">
            <button type="button" class="btn btn-small" @click="toggleKnowledge(item)">
              {{ item.enabled ? "停用" : "启用" }}
            </button>
            <button type="button" class="btn btn-small" @click="startEditKnowledge(item)">
              编辑
            </button>
            <button type="button" class="btn btn-small btn-danger" @click="removeKnowledge(item)">
              删除
            </button>
          </div>
        </li>
        <li v-if="!c.state.kbMemory.items.length" class="empty">还没有知识库条目。</li>
      </ul>
    </article>

    <article v-if="(!c.state.role || c.state.role === 'owner') && activeTab === 'memory'" class="card panel">
      <header class="panel-head">
        <h2 class="panel-title">长期记忆</h2>
        <p class="panel-hint">机器人在群聊与私聊中积累的事实备忘。</p>
      </header>

      <div class="filter-row">
        <label class="field field-inline">
          <span class="field-label">类型</span>
          <select v-model="c.state.kbMemory.memoryScopeType" class="input">
            <option value="">全部</option>
            <option value="group">群</option>
            <option value="user">用户</option>
          </select>
        </label>
        <label class="field field-inline">
          <span class="field-label">ID</span>
          <input
            v-model="c.state.kbMemory.memoryScopeId"
            class="input"
            type="text"
            maxlength="20"
            placeholder="群号或 QQ"
          />
        </label>
        <label class="field field-grow">
          <span class="field-label">关键词</span>
          <input
            v-model="c.state.kbMemory.memoryQuery"
            class="input"
            type="text"
            placeholder="搜索记忆内容"
          />
        </label>
        <button type="button" class="btn" @click="c.loadMemories()">查询</button>
      </div>

      <form class="editor" @submit.prevent="submitMemory">
        <h3 class="editor-title">新增记忆</h3>

        <label class="field">
          <span class="field-label">作用类型</span>
          <select v-model="memoryForm.scopeType" class="input">
            <option value="group">群</option>
            <option value="user">用户</option>
          </select>
        </label>

        <label class="field">
          <span class="field-label">对象 ID</span>
          <input
            v-model="memoryForm.scopeId"
            class="input"
            type="text"
            maxlength="20"
            placeholder="5-20 位数字"
          />
        </label>

        <label class="field">
          <span class="field-label">记忆内容</span>
          <textarea
            v-model="memoryForm.content"
            class="input textarea"
            maxlength="400"
            rows="4"
            placeholder="例如：群主每周三晚上组织开黑"
          ></textarea>
        </label>

        <div class="editor-actions">
          <button type="submit" class="btn">添加记忆</button>
        </div>
      </form>

      <ul class="entry-list">
        <li v-for="item in c.state.kbMemory.memoryItems" :key="item.id" class="entry">
          <div class="entry-head">
            <span class="scope-badge">{{ memoryScopeLabel(item) }}</span>
            <span v-if="item.userName" class="entry-user">{{ item.userName }}</span>
          </div>
          <p class="entry-body">{{ item.content }}</p>
          <div class="entry-actions">
            <button type="button" class="btn btn-small btn-danger" @click="removeMemory(item)">
              删除
            </button>
          </div>
        </li>
        <li v-if="!c.state.kbMemory.memoryItems.length" class="empty">还没有长期记忆。</li>
      </ul>
    </article>

    <article v-if="activeTab === 'reminders'" class="card panel">
      <header class="panel-head">
        <h2 class="panel-title">定时提醒</h2>
        <p class="panel-hint">时间支持相对时间与每天重复，按北京时间执行。</p>
      </header>

      <div class="filter-row">
        <label class="field field-grow">
          <span class="field-label">群号</span>
          <input
            v-model="c.state.kbMemory.reminderGroupId"
            class="input"
            type="text"
            maxlength="20"
            placeholder="留空查看全部"
          />
        </label>
        <button type="button" class="btn" @click="c.loadReminders()">刷新</button>
      </div>

      <form class="editor" @submit.prevent="submitReminder">
        <h3 class="editor-title">新增提醒</h3>

        <label class="field">
          <span class="field-label">提醒对象</span>
          <select v-model="reminderForm.targetType" class="input">
            <option value="group">群</option>
            <option v-if="!c.state.role || c.state.role === 'owner'" value="private">私聊</option>
          </select>
        </label>

        <label v-if="reminderForm.targetType === 'group'" class="field">
          <span class="field-label">群号</span>
          <input
            v-model="reminderForm.groupId"
            class="input"
            type="text"
            maxlength="20"
            placeholder="5-20 位群号"
          />
        </label>

        <label class="field">
          <span class="field-label">{{ reminderForm.targetType === 'group' ? '提醒目标成员 QQ 号（将在群内 @ 该成员）' : 'QQ 号' }}</span>
          <input
            v-model="reminderForm.userId"
            class="input"
            type="text"
            maxlength="20"
            placeholder="5-20 位 QQ"
          />
        </label>

        <label class="field">
          <span class="field-label">提醒时间</span>
          <input
            v-model="reminderForm.time"
            class="input"
            type="text"
            placeholder="5分钟后 / 明天08:30 / 每天09:00"
          />
        </label>

        <label class="field">
          <span class="field-label">提醒内容</span>
          <textarea
            v-model="reminderForm.content"
            class="input textarea"
            maxlength="400"
            rows="4"
            placeholder="到点后发送的提醒文案"
          ></textarea>
        </label>

        <div class="editor-actions">
          <button type="submit" class="btn">添加提醒</button>
        </div>
      </form>

      <ul class="entry-list">
        <li v-for="item in c.state.kbMemory.reminderItems" :key="item.id" class="entry">
          <div class="entry-head">
            <span class="scope-badge">{{ reminderTarget(item) }}</span>
            <span class="entry-time">{{ formatTriggerAt(item.triggerAt) }}</span>
            <span class="badge badge-neutral">{{ repeatText(item) }}</span>
          </div>
          <p class="entry-body">{{ item.content }}</p>
          <div class="entry-actions">
            <button type="button" class="btn btn-small btn-danger" @click="removeReminder(item)">
              删除
            </button>
          </div>
        </li>
        <li v-if="!c.state.kbMemory.reminderItems.length" class="empty">还没有定时提醒。</li>
      </ul>
    </article>
  </section>
</template>

<style scoped>
.panel-stack {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.card.panel {
  background: #fff;
  border: 1px solid #e5e7eb;
  border-radius: 12px;
  padding: 18px 20px;
  box-shadow: 0 1px 2px rgba(15, 23, 42, 0.04);
}

.panel-head {
  margin-bottom: 14px;
}

.panel-title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  color: #111827;
}

.panel-hint {
  margin: 4px 0 0;
  font-size: 12px;
  color: #6b7280;
}

.switch-bar {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
}

.switch-btn {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  border: 1px solid #e5e7eb;
  border-radius: 999px;
  background: #f9fafb;
  color: #4b5563;
  font-size: 13px;
  cursor: pointer;
  transition: border-color 0.15s ease, background 0.15s ease, color 0.15s ease;
}

.switch-btn.on {
  border-color: #34d399;
  background: #ecfdf5;
  color: #047857;
}

.switch-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #d1d5db;
}

.switch-btn.on .switch-dot {
  background: #10b981;
  box-shadow: 0 0 0 3px rgba(16, 185, 129, 0.18);
}

.switch-state {
  font-size: 12px;
  opacity: 0.85;
}

.error-text {
  margin: 12px 0 0;
  padding: 8px 12px;
  border-radius: 8px;
  background: #fef2f2;
  color: #b91c1c;
  font-size: 13px;
}

.section-tabs {
  display: flex;
  gap: 6px;
  margin-top: 16px;
  padding-top: 14px;
  border-top: 1px solid #f3f4f6;
}

.section-tab {
  padding: 6px 12px;
  border: 1px solid transparent;
  border-radius: 8px;
  background: transparent;
  color: #6b7280;
  font-size: 13px;
  cursor: pointer;
}

.section-tab:hover {
  background: #f3f4f6;
  color: #374151;
}

.section-tab.active {
  border-color: #bfdbfe;
  background: #eff6ff;
  color: #1d4ed8;
  font-weight: 600;
}

.filter-row {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: 10px;
  padding-bottom: 14px;
  border-bottom: 1px dashed #e5e7eb;
}

.field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.field-inline {
  min-width: 120px;
}

.field-grow {
  flex: 1 1 200px;
}

.field-label {
  font-size: 12px;
  color: #6b7280;
}

.field-hint {
  font-size: 11px;
  color: #9ca3af;
}

.input {
  width: 100%;
  padding: 8px 10px;
  border: 1px solid #e5e7eb;
  border-radius: 8px;
  background: #fff;
  color: #111827;
  font-size: 13px;
  font-family: inherit;
}

.input:focus {
  outline: none;
  border-color: #93c5fd;
  box-shadow: 0 0 0 3px rgba(147, 197, 253, 0.25);
}

.textarea {
  resize: vertical;
  line-height: 1.6;
}

.editor {
  display: flex;
  flex-direction: column;
  gap: 12px;
  margin-top: 16px;
  padding: 16px;
  border: 1px solid #f3f4f6;
  border-radius: 10px;
  background: #fafafa;
}

.editor-title {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
  color: #374151;
}

.editor-actions {
  display: flex;
  gap: 8px;
}

.check {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  color: #374151;
}

.btn {
  padding: 8px 14px;
  border: 1px solid #2563eb;
  border-radius: 8px;
  background: #2563eb;
  color: #fff;
  font-size: 13px;
  cursor: pointer;
}

.btn:hover {
  background: #1d4ed8;
}

.btn-ghost {
  border-color: #e5e7eb;
  background: #fff;
  color: #4b5563;
}

.btn-ghost:hover {
  background: #f3f4f6;
}

.btn-small {
  padding: 5px 10px;
  font-size: 12px;
  border-color: #e5e7eb;
  background: #fff;
  color: #4b5563;
}

.btn-small:hover {
  background: #f3f4f6;
}

.btn-danger {
  border-color: #fecaca;
  color: #b91c1c;
}

.btn-danger:hover {
  background: #fef2f2;
}

.entry-list {
  list-style: none;
  margin: 16px 0 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.entry {
  padding: 12px 14px;
  border: 1px solid #f3f4f6;
  border-radius: 10px;
  background: #fff;
}

.entry-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.entry-title {
  font-size: 13px;
  font-weight: 600;
  color: #111827;
}

.entry-user {
  font-size: 12px;
  color: #6b7280;
}

.entry-time {
  font-size: 12px;
  color: #4b5563;
  font-variant-numeric: tabular-nums;
}

.scope-badge {
  padding: 2px 8px;
  border-radius: 6px;
  background: #eef2ff;
  color: #4338ca;
  font-size: 12px;
}

.badge {
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
}

.badge-on {
  background: #ecfdf5;
  color: #047857;
}

.badge-off {
  background: #f3f4f6;
  color: #6b7280;
}

.badge-neutral {
  background: #f9fafb;
  color: #4b5563;
  border: 1px solid #e5e7eb;
}

.entry-tags {
  margin: 6px 0 0;
  font-size: 12px;
  color: #6b7280;
}

.entry-body {
  margin: 8px 0 0;
  font-size: 13px;
  line-height: 1.6;
  color: #374151;
  white-space: pre-wrap;
  word-break: break-word;
}

.entry-actions {
  display: flex;
  gap: 8px;
  margin-top: 10px;
}

.empty {
  padding: 18px;
  border: 1px dashed #e5e7eb;
  border-radius: 10px;
  text-align: center;
  font-size: 12px;
  color: #9ca3af;
}

@media (max-width: 640px) {
  .filter-row,
  .editor-actions {
    flex-direction: column;
    align-items: stretch;
  }

  .field-inline {
    min-width: 0;
  }
}
</style>
