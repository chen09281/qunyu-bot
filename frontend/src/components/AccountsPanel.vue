<script setup>
import { computed, inject, onMounted, onUnmounted, ref } from 'vue';
import { consoleKey } from '../composables/useConsole';

const c = inject(consoleKey);
const accounts = ref([]);
const meta = ref({});
const summary = ref({ total: 0, enabled: 0, disabled: 0, admins: 0, maintainers: 0, operators: 0, viewers: 0, activeSessions: 0 });
const loading = ref(false);
const saving = ref(false);
const error = ref('');
const notice = ref('');
const editing = ref('');
const editingRevision = ref(0);
const searchQuery = ref('');
const roleFilter = ref('all');
const statusFilter = ref('all');
const showPassword = ref(false);
const draft = ref({ username: '', password: '', role: 'viewer', enabled: true });

const roleLabel = role => ({ owner: '主账户', admin: '业务管理员', maintainer: '运维专员', operator: '运营员', viewer: '只读成员' })[role] || role;
const roleScopeText = role => ({
  owner: '全部管理权限与健康监看',
  admin: '群管、群白名单、群插件与运行日志（无密钥/健康）',
  maintainer: 'QQ 连接排障、运行日志、实时任务与启停',
  operator: '运行概览、实时任务与机器人启停',
  viewer: '仅运行概览'
})[role] || '仅运行概览';
const formatDate = value => value
  ? new Date(value).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })
  : '从未登录';
const accountMeta = id => meta.value[id] || { revision: 1, createdAt: 0, updatedAt: 0, lastLoginAt: 0, activeSessions: 0 };

const filteredAccounts = computed(() => {
  const q = searchQuery.value.trim().toLowerCase();
  return accounts.value.filter(account => {
    if (q && !account.username.toLowerCase().includes(q)) return false;
    if (roleFilter.value !== 'all' && account.role !== roleFilter.value) return false;
    if (statusFilter.value === 'enabled' && !account.enabled) return false;
    if (statusFilter.value === 'disabled' && account.enabled) return false;
    return true;
  });
});

let disposed = false;
let loadRevision = 0;
onUnmounted(() => { disposed = true; loadRevision++; });

function resetForm() {
  editing.value = '';
  editingRevision.value = 0;
  showPassword.value = false;
  draft.value = { username: '', password: '', role: 'viewer', enabled: true };
}

async function load() {
  if (saving.value) return;
  const revision = ++loadRevision;
  loading.value = true;
  error.value = '';
  try {
    const data = await c.api('accounts');
    if (!disposed && revision === loadRevision && c.state.authenticated && c.state.role === 'owner') {
      accounts.value = data.accounts || [];
      meta.value = data.meta || {};
      summary.value = data.summary || {
        total: accounts.value.length,
        enabled: accounts.value.filter(item => item.enabled).length,
        disabled: accounts.value.filter(item => !item.enabled).length,
        admins: accounts.value.filter(item => item.role === 'admin').length,
        maintainers: accounts.value.filter(item => item.role === 'maintainer').length,
        operators: accounts.value.filter(item => item.role === 'operator').length,
        viewers: accounts.value.filter(item => item.role === 'viewer').length,
        activeSessions: Object.values(meta.value).reduce((sum, item) => sum + (item.activeSessions || 0), 0)
      };
      if (editing.value) {
        const current = accounts.value.find(item => item.id === editing.value);
        if (!current) resetForm();
        else editingRevision.value = accountMeta(current.id).revision || 1;
      }
    }
  } catch (e) {
    if (!disposed && revision === loadRevision && c.state.authenticated) error.value = e.message;
  } finally {
    if (revision === loadRevision) loading.value = false;
  }
}

function create() {
  if (saving.value) return;
  resetForm();
  error.value = '';
  notice.value = '';
}

function edit(account) {
  if (saving.value || account.role === 'owner') return;
  editing.value = account.id;
  editingRevision.value = accountMeta(account.id).revision || 1;
  showPassword.value = false;
  draft.value = { username: account.username, password: '', role: account.role, enabled: account.enabled };
  error.value = '';
  notice.value = '';
}

function generatePassword() {
  const charset = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%^&*';
  const targetLength = 14;
  const limit = 256 - (256 % charset.length);
  const chars = [];
  const buf = new Uint8Array(32);
  while (chars.length < targetLength) {
    crypto.getRandomValues(buf);
    for (const byte of buf) {
      if (byte < limit) {
        chars.push(charset[byte % charset.length]);
        if (chars.length === targetLength) break;
      }
    }
  }
  draft.value.password = chars.join('');
  showPassword.value = true;
}

async function copyPassword() {
  if (!draft.value.password) return;
  try {
    if (!navigator.clipboard?.writeText) throw new Error('不支持自动复制');
    await navigator.clipboard.writeText(draft.value.password);
    c.notify('已复制密码到剪贴板，请安全发送给成员');
  } catch {
    c.notify('当前环境不支持自动复制，请手动全选复制', true);
  }
}

async function performMutation(work, { refresh = true, onConflict = false } = {}) {
  if (saving.value || loading.value) return false;
  saving.value = true;
  loadRevision++;
  error.value = '';
  notice.value = '';
  let ok = false;
  try {
    await work();
    ok = true;
  } catch (e) {
    if (!disposed && c.state.authenticated) {
      error.value = e.message;
      if (onConflict && e.message.includes('已被修改')) void load();
    }
  } finally {
    saving.value = false;
    if (ok && refresh && !disposed && c.state.authenticated && c.state.role === 'owner') void load();
  }
  return ok;
}

async function save() {
  const id = editing.value;
  const username = draft.value.username.trim();
  const password = draft.value.password;
  if (!/^[\p{L}\p{N}_.@-]{3,64}$/u.test(username)) {
    error.value = '用户名需为 3–64 个字符，可使用文字、数字、下划线、点、@ 和短横线';
    return;
  }
  if ((!id || password) && (password.length < 8 || password.length > 256)) {
    error.value = '密码长度需为 8–256 个字符';
    return;
  }
  const input = { username, role: draft.value.role, enabled: draft.value.enabled };
  if (password) input.password = password;
  if (id && editingRevision.value) input.expectedRevision = editingRevision.value;

  await performMutation(async () => {
    await c.api(id ? `accounts/${encodeURIComponent(id)}` : 'accounts', {
      method: id ? 'PUT' : 'POST',
      body: JSON.stringify(input)
    });
    if (!disposed && c.state.authenticated && c.state.role === 'owner') {
      resetForm();
      notice.value = id ? '账户已更新，原有会话已失效' : '账户已创建';
    }
  }, { onConflict: Boolean(id) });
}

async function toggleEnabled(account) {
  if (saving.value || loading.value || account.role === 'owner') return;
  const nextEnabled = !account.enabled;
  if (!nextEnabled && !await c.askConfirmation({
    title: `停用账户「${account.username}」？`,
    description: '停用后该成员无法再登录控制台，当前所有已登录设备会立即强制下线。',
    confirmText: '停用账户',
    tone: 'danger'
  })) return;
  const revision = accountMeta(account.id).revision;
  await performMutation(async () => {
    await c.api(`accounts/${encodeURIComponent(account.id)}`, {
      method: 'PUT',
      body: JSON.stringify({ enabled: nextEnabled, ...(revision ? { expectedRevision: revision } : {}) })
    });
    if (!disposed && c.state.authenticated && c.state.role === 'owner') {
      notice.value = nextEnabled ? `已重新启用账户 ${account.username}` : `已停用账户 ${account.username} 并清除其会话`;
    }
  }, { onConflict: true });
}

async function revokeSessions(account) {
  if (saving.value || loading.value) return;
  const isOwner = account.role === 'owner';
  if (!await c.askConfirmation({
    title: isOwner ? '下线主账户其他设备？' : `强制下线「${account.username}」？`,
    description: isOwner
      ? '将撤销主账户在其他浏览器或设备上的全部登录状态，当前设备保持登录。'
      : '将立即注销该成员在所有设备上的登录会话，不影响其账号启用状态与密码。',
    confirmText: isOwner ? '下线其他设备' : '强制下线',
    tone: 'danger'
  })) return;
  await performMutation(async () => {
    const res = await c.api(`accounts/${encodeURIComponent(account.id)}/revoke-sessions`, { method: 'POST', body: '{}' });
    if (!disposed && c.state.authenticated && c.state.role === 'owner') {
      notice.value = isOwner
        ? (res.revoked > 0 ? `已下线主账户的其他 ${res.revoked} 个设备会话` : '当前没有其他已登录设备')
        : (res.revoked > 0 ? `已强制下线 ${account.username}（注销 ${res.revoked} 个会话）` : `${account.username} 当前没有在线会话`);
    }
  });
}

async function removeAccount(account) {
  if (saving.value || loading.value || account.role === 'owner') return;
  if (!await c.askConfirmation({
    title: `永久删除账户「${account.username}」？`,
    description: '删除后该账户与所有关联登录会话将被彻底清除，此操作不可恢复。',
    detail: '若仅需暂时禁止访问，建议改用「停用」以保留账号记录。',
    confirmText: '永久删除',
    tone: 'danger'
  })) return;
  const revision = accountMeta(account.id).revision;
  await performMutation(async () => {
    await c.api(`accounts/${encodeURIComponent(account.id)}`, {
      method: 'DELETE',
      body: JSON.stringify(revision ? { expectedRevision: revision } : {})
    });
    if (!disposed && c.state.authenticated && c.state.role === 'owner') {
      if (editing.value === account.id) resetForm();
      notice.value = `已删除账户 ${account.username}`;
    }
  }, { onConflict: true });
}

onMounted(load);
</script>

<template>
  <section id="page-accounts" class="page">
    <div class="page-heading">
      <div>
        <span class="eyebrow">WORKSPACE ACCESS CONTROL</span>
        <h1>账户管理<span class="title-dot">.</span></h1>
        <p class="muted">分配业务管理员、运维专员、运营员与只读成员登录凭证；密钥安全与健康管理仅限主账户使用。</p>
      </div>
      <div class="heading-actions">
        <button class="secondary" type="button" :disabled="loading || saving" @click="load">刷新列表</button>
      </div>
    </div>

    <div class="accounts-summary">
      <div class="card stat"><span>总账户数</span><strong>{{ summary.total }}</strong><small>最多支持 100 个成员账户</small></div>
      <div class="card stat"><span>已启用</span><strong>{{ summary.enabled }}</strong><small>{{ summary.disabled }} 个已停用</small></div>
      <div class="card stat"><span>成员分布</span><strong>{{ (summary.admins || 0) + (summary.maintainers || 0) + (summary.operators || 0) + (summary.viewers || 0) }}</strong><small>业务 {{ summary.admins || 0 }} · 运维 {{ summary.maintainers || 0 }} · 运营 {{ summary.operators || 0 }} · 只读 {{ summary.viewers || 0 }}</small></div>
      <div class="card stat"><span>活跃登录会话</span><strong>{{ summary.activeSessions }}</strong><small>包含主账户与全部成员</small></div>
    </div>

    <p v-if="error" class="error-text" role="alert">{{ error }}</p>
    <p v-if="notice" class="account-notice" role="status">{{ notice }}</p>

    <div class="accounts-layout">
      <div class="card panel">
        <div class="panel-heading">
          <h2>工作空间账户</h2>
          <span class="subtle-tag">显示 {{ filteredAccounts.length }} / {{ accounts.length }}</span>
        </div>

        <div class="accounts-filters">
          <input v-model="searchQuery" type="search" placeholder="搜索用户名…" aria-label="搜索用户名">
          <select v-model="roleFilter" aria-label="按角色筛选">
            <option value="all">全部角色</option>
            <option value="owner">主账户</option>
            <option value="admin">业务管理员</option>
            <option value="maintainer">运维专员</option>
            <option value="operator">运营员</option>
            <option value="viewer">只读成员</option>
          </select>
          <select v-model="statusFilter" aria-label="按状态筛选">
            <option value="all">全部状态</option>
            <option value="enabled">仅已启用</option>
            <option value="disabled">仅已停用</option>
          </select>
        </div>

        <p v-if="loading && !accounts.length" class="muted">正在加载…</p>
        <p v-else-if="!filteredAccounts.length" class="empty">没有匹配的账户记录</p>

        <div v-for="account in filteredAccounts" :key="account.id" class="account-row" :class="{ active: editing === account.id, disabled: !account.enabled }">
          <div class="account-main">
            <div class="account-title">
              <strong>{{ account.username }}</strong>
              <span class="pill" :class="{ on: account.enabled }">{{ account.enabled ? '已启用' : '已停用' }}</span>
              <span class="subtle-tag">{{ roleLabel(account.role) }}</span>
              <span v-if="accountMeta(account.id).activeSessions > 0" class="session-badge">{{ accountMeta(account.id).activeSessions }} 个在线会话</span>
            </div>
            <small>{{ roleScopeText(account.role) }} · 最近登录：{{ formatDate(accountMeta(account.id).lastLoginAt) }}</small>
          </div>
          <div class="account-actions">
            <template v-if="account.role === 'owner'">
              <button class="text-button" type="button" :disabled="saving" @click="c.navigate('security')">账号安全</button>
              <button class="text-button" type="button" :disabled="saving || accountMeta(account.id).activeSessions <= 1" @click="revokeSessions(account)">下线其他设备</button>
            </template>
            <template v-else>
              <button class="text-button" type="button" :disabled="saving" @click="edit(account)">编辑</button>
              <button class="text-button" type="button" :disabled="saving" @click="toggleEnabled(account)">{{ account.enabled ? '停用' : '启用' }}</button>
              <button class="text-button" type="button" :disabled="saving || accountMeta(account.id).activeSessions === 0" @click="revokeSessions(account)">强制下线</button>
              <button class="text-button danger-link" type="button" :disabled="saving" @click="removeAccount(account)">删除</button>
            </template>
          </div>
        </div>
      </div>

      <form class="card panel form-panel" @submit.prevent="save">
        <div class="panel-heading">
          <h2>{{ editing ? '编辑账户' : '新增账户' }}</h2>
          <button v-if="editing" class="text-button" type="button" :disabled="saving" @click="create">取消编辑</button>
        </div>
        <p v-if="editing" class="muted editing-hint">正在编辑成员 <b>{{ draft.username }}</b>（版本 v{{ editingRevision }}）；保存修改后该成员现有登录会立即失效。</p>
        <p v-else class="muted editing-hint">新建成员可立即使用账号密码登录后台，不可绑定短信或修改敏感配置。</p>

        <fieldset :disabled="saving" class="account-fields">
          <label for="workspace-username">用户名
            <input id="workspace-username" v-model="draft.username" required maxlength="64" autocomplete="off" placeholder="3–64 位文字、数字、_.@-">
          </label>
          <label for="workspace-password">{{ editing ? '重置密码（留空则不修改）' : '初始密码' }}
            <div class="input-action">
              <input id="workspace-password" v-model="draft.password" :type="showPassword ? 'text' : 'password'" :required="!editing" minlength="8" maxlength="256" autocomplete="new-password" placeholder="至少 8 个字符">
              <button class="secondary" type="button" @click="showPassword = !showPassword">{{ showPassword ? '隐藏' : '显示' }}</button>
            </div>
            <div class="password-tools">
              <button class="text-button" type="button" @click="generatePassword">生成随机密码</button>
              <button v-if="draft.password" class="text-button" type="button" @click="copyPassword">复制密码</button>
            </div>
          </label>
          <label for="workspace-role">权限等级
            <select id="workspace-role" v-model="draft.role">
              <option value="viewer">L1 只读成员 · 查看运行概览</option>
              <option value="operator">L2 运营员 · 概览、实时任务与启停</option>
              <option value="maintainer">L3 运维专员 · 连接排障、日志与启停</option>
              <option value="admin">L4 业务管理员 · 群管与群插件（不含密钥/健康）</option>
            </select>
          </label>
          <label class="account-enabled"><input v-model="draft.enabled" type="checkbox">允许登录</label>
        </fieldset>

        <div class="form-actions">
          <button class="primary" type="submit" :disabled="saving || loading">{{ saving ? '保存中…' : editing ? '保存修改' : '创建账户' }}</button>
          <button v-if="editing" class="secondary" type="button" :disabled="saving" @click="create">新建其他账户</button>
        </div>
      </form>
    </div>
  </section>
</template>

<style scoped>
.heading-actions { display: flex; gap: 10px; }
.accounts-summary { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 16px; margin-bottom: 22px; }
.accounts-summary .stat { padding: 18px 20px; }
.accounts-summary .stat strong { font-size: 26px; margin: 10px 0 6px; }
.accounts-layout { display: grid; grid-template-columns: minmax(0, 1.35fr) minmax(320px, 0.95fr); gap: 20px; align-items: start; }
.accounts-filters { display: grid; grid-template-columns: minmax(0, 1fr) 120px 120px; gap: 10px; margin-bottom: 14px; }
.accounts-filters input, .accounts-filters select { margin-top: 0; padding: 9px 11px; }
.account-notice { color: var(--green); font-size: 12px; margin-bottom: 14px; }
.account-row { display: flex; justify-content: space-between; align-items: center; gap: 14px; padding: 15px 10px; border-top: 1px solid var(--line); border-radius: 8px; transition: background .15s; }
.account-row.active { background: var(--soft); }
.account-row.disabled { opacity: 0.78; }
.account-main { min-width: 0; flex: 1; }
.account-title { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.account-title strong { font-size: 13px; overflow-wrap: anywhere; }
.account-row small { display: block; margin-top: 6px; color: var(--muted); font-size: 11px; line-height: 1.6; }
.session-badge { font-size: 10px; color: var(--green); background: #eaf4ee; padding: 3px 8px; border-radius: 12px; }
.account-actions { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; justify-content: flex-end; flex-shrink: 0; }
.account-actions .text-button { padding: 4px 2px; }
.account-actions .text-button:disabled { opacity: 0.4; cursor: not-allowed; }
.danger-link { color: var(--red); }
.editing-hint { font-size: 11px; margin-bottom: 8px; }
.account-fields { border: 0; padding: 0; margin: 0; min-width: 0; }
.password-tools { display: flex; gap: 14px; margin-top: 6px; }
.account-enabled { display: flex !important; align-items: center; gap: 10px; }
.account-enabled input { width: 17px; height: 17px; margin: 0; }
@media (max-width: 960px) {
  .accounts-summary { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .accounts-layout { grid-template-columns: 1fr; }
}
@media (max-width: 650px) {
  .accounts-filters { grid-template-columns: 1fr; }
  .account-row { flex-direction: column; align-items: flex-start; }
  .account-actions { justify-content: flex-start; }
}
</style>
