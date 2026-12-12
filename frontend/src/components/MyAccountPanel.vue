<script setup>
import { computed, inject } from 'vue';
import { consoleKey } from '../composables/useConsole';

const c = inject(consoleKey);
const roleLabel = computed(() => ({
  admin: '业务管理员',
  maintainer: '运维专员',
  operator: '运营员',
  viewer: '只读成员'
})[c.state.role] || '只读成员');
const scopeDescription = computed(() => ({
  admin: '你可以管理群白名单、群聊插件、群酒馆角色绑定、查看脱敏日志与实时任务并控制机器人启停；私聊权限、模型密钥、账户管理与健康管理仅限主账户访问。',
  maintainer: '你可以查看运行概览、脱敏运行日志与实时任务，执行 QQ 掉线检查与重启/重连并控制机器人启停；密钥修改、私聊数据与健康管理仅限主账户访问。',
  operator: '你可以查看机器人运行概览、实时任务并控制机器人启用或暂停。',
  viewer: '你可以查看机器人实时运行概览，无权修改机器人开关或系统配置。'
})[c.state.role] || '你可以查看机器人实时运行概览，无权修改机器人开关或系统配置。');
</script>

<template>
  <section id="page-my-account" class="page">
    <div class="page-heading">
      <div>
        <span class="eyebrow">MY WORKSPACE ACCOUNT</span>
        <h1>我的账号<span class="title-dot">.</span></h1>
        <p class="muted">{{ c.state.adminUsername }} · {{ roleLabel }}</p>
      </div>
      <button class="secondary" type="button" @click="c.navigate('overview')">返回运行概览</button>
    </div>

    <div class="callout neutral account-scope">
      <b>权限范围</b>
      <p>{{ scopeDescription }}如需变更权限或重置丢失的密码，请联系主账户管理员。</p>
    </div>

    <form class="card panel form-panel password-form" @submit.prevent="c.changePassword">
      <h2>修改密码</h2>
      <p class="muted">修改后当前设备与其他已登录设备都需要重新登录。</p>
      <label>当前密码<input v-model="c.state.password.currentPassword" type="password" autocomplete="current-password" required maxlength="256"></label>
      <label>新密码<input v-model="c.state.password.newPassword" type="password" autocomplete="new-password" required minlength="8" maxlength="256"><small>至少 8 个字符。</small></label>
      <label>确认新密码<input v-model="c.state.password.confirmPassword" type="password" autocomplete="new-password" required minlength="8" maxlength="256"></label>
      <p v-if="c.state.passwordError" class="error-text" role="alert">{{ c.state.passwordError }}</p>
      <button class="primary" type="submit" :disabled="c.state.busy.password">{{ c.state.busy.password ? '更新中…' : '更新密码' }}</button>
    </form>
  </section>
</template>

<style scoped>
.account-scope { margin-top: 0; margin-bottom: 22px; max-width: 580px; }
.password-form { max-width: 580px; }
</style>
