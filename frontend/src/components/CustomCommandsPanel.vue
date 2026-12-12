<script setup>
import { computed, inject, onMounted, reactive, ref, watch } from "vue";
import { consoleKey } from "../composables/useConsole";

const c = inject(consoleKey);

const TRIGGER_PATTERN = /^[/#][^\s]{1,32}$/;
const GROUP_PATTERN = /^\d{5,20}$/;
const MAX_CONTENT = 4000;

const draftRules = ref([]);
const dirty = ref(false);
const editingId = ref("");
const saving = ref(false);

const form = reactive({
  trigger: "",
  matchType: "exact",
  actionType: "reply",
  content: "",
  groupsText: "",
  cooldownSeconds: 0,
  allowPrivate: false,
  enabled: true,
});

const featureEnabled = computed(() => c.state.config.customCommandsEnabled !== false);
const busy = computed(() => Boolean(c.state.busy.customCommands) || saving.value);
const listLoading = computed(() => Boolean(c.state.customCommands.loading));
const listError = computed(() => c.state.customCommands.error || "");
const isEditing = computed(() => Boolean(editingId.value));

function cloneRules(rules) {
  if (!Array.isArray(rules)) return [];
  return rules.map((rule) => {
    const cooldown = Number(rule?.cooldownSeconds);
    return {
      id: String(rule?.id ?? ""),
      trigger: String(rule?.trigger ?? ""),
      matchType: rule?.matchType === "prefix" ? "prefix" : "exact",
      actionType: rule?.actionType === "ai_prompt" ? "ai_prompt" : "reply",
      content: String(rule?.content ?? ""),
      groups: Array.isArray(rule?.groups) ? rule.groups.map((g) => String(g)) : [],
      allowPrivate: Boolean(rule?.allowPrivate),
      cooldownSeconds: Number.isFinite(cooldown) ? cooldown : 0,
      enabled: rule?.enabled !== false,
    };
  });
}

watch(
  () => c.state.customCommands.rules,
  (rules) => {
    if (dirty.value) return;
    draftRules.value = cloneRules(rules);
  },
  { immediate: true },
);

onMounted(() => {
  void c.loadCustomCommands();
});

function resetForm() {
  editingId.value = "";
  form.trigger = "";
  form.matchType = "exact";
  form.actionType = "reply";
  form.content = "";
  form.groupsText = "";
  form.cooldownSeconds = 0;
  form.allowPrivate = false;
  form.enabled = true;
}

function parseGroups(text) {
  const parts = String(text ?? "")
    .split(/[\s,，、;；]+/)
    .map((part) => part.trim())
    .filter(Boolean);
  const groups = [];
  for (const part of parts) {
    if (!GROUP_PATTERN.test(part)) return { ok: false, invalid: part };
    if (!groups.includes(part)) groups.push(part);
  }
  return { ok: true, groups };
}

async function toggleFeature() {
  await c.toggleCustomCommands();
}

async function reload() {
  dirty.value = false;
  await c.loadCustomCommands();
}

async function saveAll() {
  if (saving.value) return;
  saving.value = true;
  try {
    await c.saveCustomCommands(draftRules.value);
    if (!c.state.toast?.error) dirty.value = false;
  } finally {
    saving.value = false;
  }
}

function submitRule() {
  const trigger = form.trigger.trim();
  if (!TRIGGER_PATTERN.test(trigger)) {
    c.notify("触发词需以 / 或 # 开头，总长 2-33 个字符，且不能包含空白", true);
    return;
  }

  const content = form.content.trim();
  if (content.length < 1 || content.length > MAX_CONTENT) {
    c.notify(`内容需为 1-${MAX_CONTENT} 个字符`, true);
    return;
  }

  const cooldown = Number(form.cooldownSeconds);
  if (!Number.isInteger(cooldown) || cooldown < 0 || cooldown > 3600) {
    c.notify("冷却时间需为 0-3600 之间的整数（秒）", true);
    return;
  }

  const parsed = parseGroups(form.groupsText);
  if (!parsed.ok) {
    c.notify(`群号 ${parsed.invalid} 无效，需为 5-20 位数字`, true);
    return;
  }

  const next = {
    id:
      editingId.value ||
      "cmd_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    trigger,
    matchType: form.matchType,
    actionType: form.actionType,
    content,
    groups: parsed.groups,
    allowPrivate: form.allowPrivate,
    cooldownSeconds: cooldown,
    enabled: form.enabled,
  };

  const index = draftRules.value.findIndex((rule) => rule.id === next.id);
  if (index >= 0) {
    draftRules.value.splice(index, 1, next);
    c.notify("规则已更新，记得保存", false);
  } else {
    draftRules.value.push(next);
    c.notify("规则已添加，记得保存", false);
  }

  dirty.value = true;
  resetForm();
}

function editRule(rule) {
  editingId.value = rule.id;
  form.trigger = rule.trigger;
  form.matchType = rule.matchType;
  form.actionType = rule.actionType;
  form.content = rule.content;
  form.groupsText = rule.groups.join(", ");
  form.cooldownSeconds = rule.cooldownSeconds;
  form.allowPrivate = rule.allowPrivate;
  form.enabled = rule.enabled;
}

function toggleEnabled(rule) {
  rule.enabled = !rule.enabled;
  dirty.value = true;
}

async function removeRule(rule) {
  const confirmed = await c.askConfirmation({
    title: "删除自定义指令？",
    description: `确定从列表中移除指令「${rule.trigger}」吗？`,
    detail: "移除后点击「保存全部规则」才会同步到服务端。",
    confirmText: "移除规则",
    tone: "danger",
  });
  if (!confirmed) return;

  draftRules.value = draftRules.value.filter((item) => item.id !== rule.id);
  if (editingId.value === rule.id) resetForm();
  dirty.value = true;
  c.notify("已从草稿中删除，保存后生效", false);
}

function preview(content) {
  const text = String(content ?? "");
  return text.length > 80 ? `${text.slice(0, 80)}…` : text;
}
</script>

<template>
  <section class="custom-commands">
    <div class="card panel">
      <div class="panel-heading">
        <div class="heading-text">
          <h3>自定义指令与快捷模板</h3>
          <p class="subtle-tag">
            命中触发词后直接回复固定内容，或把用户输入交给 AI 生成回答。
          </p>
        </div>
        <div class="heading-actions">
          <label class="switch">
            <input
              type="checkbox"
              :checked="featureEnabled"
              :disabled="busy"
              @change="toggleFeature"
            />
            <span>{{ featureEnabled ? "已启用" : "已停用" }}</span>
          </label>
          <button class="secondary" type="button" :disabled="busy" @click="reload">
            刷新
          </button>
          <button class="primary" type="button" :disabled="busy" @click="saveAll">
            保存全部规则
          </button>
        </div>
      </div>

      <p v-if="dirty" class="callout">有未保存的修改，点击「保存全部规则」写入服务端。</p>
      <p v-if="listError" class="callout danger">{{ listError }}</p>
      <p v-else-if="listLoading" class="subtle-tag">正在加载自定义指令…</p>
    </div>

    <div class="card panel">
      <div class="panel-heading">
        <div class="heading-text">
          <h3>{{ isEditing ? "编辑规则" : "添加规则" }}</h3>
          <p class="subtle-tag">
            触发词需以 <code>/</code> 或 <code>#</code> 开头，例如 <code>/help</code>。
          </p>
        </div>
        <button v-if="isEditing" class="secondary" type="button" @click="resetForm">
          取消编辑
        </button>
      </div>

      <div class="field-grid">
        <label class="field">
          <span>触发词</span>
          <input
            v-model="form.trigger"
            type="text"
            maxlength="33"
            placeholder="/help"
            autocomplete="off"
          />
        </label>

        <label class="field">
          <span>匹配方式</span>
          <select v-model="form.matchType">
            <option value="exact">精确匹配</option>
            <option value="prefix">前缀匹配</option>
          </select>
        </label>

        <label class="field">
          <span>动作类型</span>
          <select v-model="form.actionType">
            <option value="reply">固定回复</option>
            <option value="ai_prompt">AI 提示词</option>
          </select>
        </label>

        <label class="field">
          <span>冷却时间（秒）</span>
          <input v-model.number="form.cooldownSeconds" type="number" min="0" max="3600" step="1" />
        </label>

        <label class="field">
          <span>生效群（留空表示全部授权群）</span>
          <input
            v-model="form.groupsText"
            type="text"
            placeholder="123456789, 987654321"
            autocomplete="off"
          />
        </label>
      </div>

      <label class="field">
        <span>回复内容</span>
        <textarea v-model="form.content" rows="5" maxlength="4000"></textarea>
        <small class="subtle-tag">
          仅「AI 提示词」支持 <code v-pre>{{input}}</code> 宏，会被替换为用户输入。
        </small>
      </label>

      <div class="switch-row">
        <label class="switch">
          <input v-model="form.allowPrivate" type="checkbox" />
          <span>允许私聊触发</span>
        </label>
        <label class="switch">
          <input v-model="form.enabled" type="checkbox" />
          <span>启用该规则</span>
        </label>
      </div>

      <div class="form-actions">
        <button class="primary" type="button" @click="submitRule">
          {{ isEditing ? "更新规则" : "添加规则" }}
        </button>
        <button v-if="isEditing" class="secondary" type="button" @click="resetForm">
          重置表单
        </button>
      </div>
    </div>

    <div class="card panel">
      <div class="panel-heading">
        <div class="heading-text">
          <h3>规则列表</h3>
          <p class="subtle-tag">共 {{ draftRules.length }} 条规则，修改后需保存才会生效。</p>
        </div>
      </div>

      <p v-if="!draftRules.length" class="empty">
        还没有自定义指令，先在上方表单里添加一条吧。
      </p>

      <ul v-else class="rule-list">
        <li
          v-for="rule in draftRules"
          :key="rule.id"
          class="rule-item"
          :class="{ 'is-off': !rule.enabled }"
        >
          <div class="rule-head">
            <code class="trigger">{{ rule.trigger }}</code>
            <span class="pill">{{ rule.matchType === "exact" ? "精确" : "前缀" }}</span>
            <span class="pill alt">{{ rule.actionType === "reply" ? "固定回复" : "AI 提示词" }}</span>
            <span v-if="rule.cooldownSeconds > 0" class="pill quiet">
              冷却 {{ rule.cooldownSeconds }}s
            </span>
            <span v-if="rule.allowPrivate" class="pill quiet">私聊</span>
            <span v-if="!rule.enabled" class="pill quiet">已停用</span>
          </div>

          <p class="rule-preview">{{ preview(rule.content) }}</p>

          <div class="rule-foot">
            <span class="subtle-tag">
              {{ rule.groups.length ? rule.groups.join("、") : "全部授权群" }}
            </span>
            <div class="rule-actions">
              <label class="switch">
                <input
                  type="checkbox"
                  :checked="rule.enabled"
                  @change="toggleEnabled(rule)"
                />
                <span>{{ rule.enabled ? "已启用" : "已停用" }}</span>
              </label>
              <button class="secondary" type="button" @click="editRule(rule)">编辑</button>
              <button class="danger-btn" type="button" @click="removeRule(rule)">删除</button>
            </div>
          </div>
        </li>
      </ul>
    </div>
  </section>
</template>

<style scoped>
.custom-commands {
  display: flex;
  flex-direction: column;
  gap: 18px;
}

.card {
  background: var(--card-bg, #ffffff);
  border: 1px solid var(--card-border, #e5e7eb);
  border-radius: 12px;
}

.panel {
  padding: 18px 20px;
}

.panel-heading {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
  margin-bottom: 12px;
}

.heading-text {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.heading-text h3 {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
}

.heading-actions {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-bottom: 12px;
  font-size: 13px;
}

.field > span {
  color: #374151;
  font-weight: 500;
}

.field input,
.field select,
.field textarea {
  width: 100%;
  box-sizing: border-box;
  padding: 8px 10px;
  font-size: 13px;
  font-family: inherit;
  color: #111827;
  background: #ffffff;
  border: 1px solid #d1d5db;
  border-radius: 8px;
  outline: none;
}

.field textarea {
  resize: vertical;
  line-height: 1.5;
}

.field input:focus,
.field select:focus,
.field textarea:focus {
  border-color: #2563eb;
  box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.15);
}

.field-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 0 16px;
}

.switch {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  color: #374151;
  cursor: pointer;
  user-select: none;
}

.switch input {
  width: 16px;
  height: 16px;
  accent-color: #2563eb;
  cursor: pointer;
}

.switch-row {
  display: flex;
  gap: 20px;
  flex-wrap: wrap;
  margin-bottom: 14px;
}

.form-actions {
  display: flex;
  gap: 10px;
  flex-wrap: wrap;
}

.primary,
.secondary,
.danger-btn {
  padding: 8px 16px;
  font-size: 13px;
  font-family: inherit;
  border-radius: 8px;
  border: 1px solid transparent;
  cursor: pointer;
}

.primary {
  background: #2563eb;
  border-color: #2563eb;
  color: #ffffff;
}

.secondary {
  background: #ffffff;
  border-color: #d1d5db;
  color: #374151;
}

.danger-btn {
  background: #ffffff;
  border-color: #fca5a5;
  color: #b91c1c;
}

.primary:disabled,
.secondary:disabled,
.danger-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.pill {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  font-size: 11px;
  line-height: 18px;
  color: #1d4ed8;
  background: #eff6ff;
  border-radius: 999px;
  white-space: nowrap;
}

.pill.alt {
  color: #7c3aed;
  background: #f5f3ff;
}

.pill.quiet {
  color: #4b5563;
  background: #f3f4f6;
}

.empty {
  margin: 0;
  padding: 28px 16px;
  text-align: center;
  font-size: 13px;
  color: #6b7280;
  background: #f9fafb;
  border: 1px dashed #d1d5db;
  border-radius: 10px;
}

.subtle-tag {
  margin: 0;
  font-size: 12px;
  color: #6b7280;
}

.subtle-tag code {
  padding: 1px 5px;
  font-size: 11px;
  color: #374151;
  background: #f3f4f6;
  border-radius: 4px;
}

.callout {
  margin: 8px 0 0;
  padding: 8px 12px;
  font-size: 12px;
  color: #92400e;
  background: #fffbeb;
  border: 1px solid #fde68a;
  border-radius: 8px;
}

.callout.danger {
  color: #b91c1c;
  background: #fef2f2;
  border-color: #fecaca;
}

.rule-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.rule-item {
  padding: 12px 14px;
  background: #f9fafb;
  border: 1px solid #e5e7eb;
  border-radius: 10px;
}

.rule-item.is-off {
  opacity: 0.65;
}

.rule-head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.trigger {
  padding: 2px 8px;
  font-size: 12px;
  font-weight: 600;
  color: #111827;
  background: #ffffff;
  border: 1px solid #d1d5db;
  border-radius: 6px;
}

.rule-preview {
  margin: 8px 0;
  font-size: 13px;
  line-height: 1.5;
  color: #374151;
  white-space: pre-wrap;
  word-break: break-word;
}

.rule-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.rule-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.rule-actions .primary,
.rule-actions .secondary,
.rule-actions .danger-btn {
  padding: 5px 12px;
  font-size: 12px;
}
</style>
