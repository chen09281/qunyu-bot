<script setup>
import { computed, inject } from 'vue';
import { consoleKey } from '../composables/useConsole';

const c = inject(consoleKey);
const status = computed(() => c.state.workspaceStatus);
const canOperate = computed(() => ['admin', 'maintainer', 'operator'].includes(c.state.role));
const roleTitle = computed(() => ({
  admin: '业务管理员（可管理群白名单、群插件、群酒馆角色、日志与机器人启停）',
  maintainer: '运维专员（可查看概览与日志、监测和重连 QQ 状态、控制机器人启停）',
  operator: '运营员（可查看运行概览、实时任务与控制机器人启停）',
  viewer: '只读成员（仅可查看运行概览）'
})[c.state.role] || '只读成员（仅可查看运行概览）');
const scopeNote = computed(() => c.state.role === 'admin'
  ? '模型密钥、连接配置、私聊/账号权限与健康管理仅限主账户访问。'
  : c.state.role === 'maintainer'
    ? '模型密钥、聊天记录、账号安全与健康管理仅限主账户访问。'
    : '平台配置、白名单、密钥设置与健康管理仅限主账户操作。');
const dateText = value => value
  ? new Date(value).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })
  : '暂无记录';
</script>

<template>
  <section :id="c.state.page === 'operation' ? 'page-workspace-operation' : 'page-workspace-overview'" class="page">
    <div class="page-heading">
      <div>
        <span class="eyebrow">WORKSPACE MEMBER VIEW</span>
        <h1>{{ c.state.page === 'operation' ? '机器人启停' : '运行概览' }}<span class="title-dot">.</span></h1>
        <p class="muted">{{ c.state.page === 'operation' ? '控制机器人服务是否运行，QQ 登录与配置保持不变。' : '查看服务实时运行状态与处理队列。' }}</p>
      </div>
      <button class="secondary" type="button" @click="c.loadWorkspaceStatus">刷新状态</button>
    </div>

    <div class="callout neutral limited-role-callout">
      <b>当前权限：{{ roleTitle }}</b>
      <p>{{ scopeNote }}<button class="text-button inline-action" type="button" @click="c.navigate('my-account')">修改登录密码 ↗</button></p>
    </div>

    <p v-if="c.state.workspaceError" class="error-text" role="alert">{{ c.state.workspaceError }}</p>
    <p v-if="!status && !c.state.workspaceError" class="muted">正在读取运行状态…</p>

    <div v-if="status" class="card panel limited-status">
      <div class="panel-heading">
        <h2>机器人服务</h2>
        <span class="pill" :class="{ on: status.enabled }">{{ status.enabled ? '已启用' : '已暂停' }}</span>
      </div>
      <p class="muted">{{ status.enabled ? '已按当前配置处理消息和定时任务。' : '回复、链接处理和定时任务已暂停。' }}</p>
      <div class="limited-actions">
        <button v-if="c.state.page === 'operation' && canOperate" class="secondary" type="button"
          :disabled="c.state.busy.workspaceToggle" @click="c.setWorkspaceEnabled(!status.enabled)">
          {{ c.state.busy.workspaceToggle ? '保存中…' : status.enabled ? '暂停机器人' : '启用机器人' }}
        </button>
        <button v-else-if="canOperate" class="secondary" type="button" @click="c.navigate('operation')">前往控制启停 ↗</button>
        <button v-if="canOperate" class="secondary" type="button" @click="c.navigate('live')">实时任务 ↗</button>
        <button v-if="c.state.role === 'maintainer'" class="secondary" type="button" @click="c.navigate('connection')">QQ 连接排障 ↗</button>
        <button v-if="c.state.role === 'maintainer'" class="secondary" type="button" @click="c.navigate('logs')">运行日志 ↗</button>
        <button v-if="c.state.role === 'admin'" class="secondary" type="button" @click="c.navigate('whitelist')">群白名单 ↗</button>
        <button v-if="c.state.role === 'admin'" class="secondary" type="button" @click="c.navigate('plugins')">群插件管理 ↗</button>
      </div>
    </div>

    <div v-if="status" class="limited-stats">
      <div class="card panel"><span class="muted">正在处理</span><strong>{{ status.active ?? 0 }}</strong></div>
      <div class="card panel"><span class="muted">等待处理</span><strong>{{ status.queued ?? 0 }}</strong></div>
      <div class="card panel"><span class="muted">服务启动</span><strong class="limited-date">{{ dateText(status.startedAt) }}</strong></div>
      <div class="card panel"><span class="muted">最近活动</span><strong class="limited-date">{{ dateText(status.lastEventAt) }}</strong></div>
    </div>
  </section>
</template>

<style scoped>
.limited-role-callout { margin-top: 0; margin-bottom: 20px; }
.inline-action { padding: 0; min-height: auto; margin-left: 8px; }
.limited-status { max-width: 680px; }
.limited-actions { display: flex; gap: 10px; margin-top: 14px; }
.limited-stats { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 16px; margin-top: 20px; }
.limited-stats .panel { display: flex; flex-direction: column; gap: 16px; }
.limited-stats strong { font-size: 28px; font-weight: 600; }
.limited-stats .limited-date { font-size: 13px; line-height: 1.6; }
@media (max-width: 900px) { .limited-stats { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
@media (max-width: 520px) { .limited-stats { grid-template-columns: 1fr; } }
</style>
