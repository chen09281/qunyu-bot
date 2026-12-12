<script setup>
import { computed, inject } from 'vue';
import { consoleKey } from '../composables/useConsole';

const c = inject(consoleKey);
const status = computed(() => c.state.qqSms.status);
const phase = computed(() => status.value?.phase || 'idle');
const busy = computed(() => Boolean(
  c.state.busy.qqSmsStart || c.state.busy.qqSmsRequest || c.state.busy.qqSmsVerify
  || c.state.busy.qqSmsTicket || c.state.busy.qqSmsCancel
));
const showCredentials = computed(() => ['idle', 'error'].includes(phase.value));
const phaseLabel = computed(() => {
  if (phase.value === 'online' && !status.value?.online) return '等待 OneBot 复核';
  return {
    idle: '等待登录', starting: '正在启动密码登录', awaiting_sms_request: '等待请求短信',
    sending_sms: '正在发送短信', awaiting_sms_code: '等待短信验证码', ticket_required: '需要人工验证',
    verifying: '正在验证登录', online: 'QQ 已在线', error: '登录未完成'
  }[phase.value] || '登录状态未知';
});
</script>

<template>
  <div class="sms-login">
    <div class="sms-status-line"><span class="pill" :class="{ on: status?.online }">{{ phaseLabel }}</span><small>go-cqhttp · 实验能力</small></div>
    <p class="muted sms-intro">使用 QQ 密码启动登录；腾讯要求设备验证时，再提交绑定手机收到的短信验证码。这里不是管理控制台短信登录。</p>
    <p v-if="status && !status.onebotMatched" class="error-text">当前 OneBot 地址未指向短信协议端。请先按部署说明保存地址，再开始登录。</p>

    <form v-if="showCredentials" class="sms-form" @submit.prevent="c.startQQSmsLogin">
      <label>QQ 号<input v-model="c.state.qqSms.uin" type="text" inputmode="numeric" autocomplete="username" required pattern="[0-9]{5,20}" maxlength="20" placeholder="用于登录 Bot 的 QQ 号"></label>
      <label>QQ 密码<input v-model="c.state.qqSms.password" type="password" autocomplete="current-password" required maxlength="256" placeholder="仅本次登录使用，不保存"></label>
      <button class="primary wide" type="submit" :disabled="busy || Boolean(status && !status.onebotMatched)">{{ c.state.busy.qqSmsStart ? '正在启动…' : '使用 QQ 密码登录' }}</button>
    </form>

    <div v-else class="sms-stage">
      <p class="sms-detail">{{ status?.detail }}</p>
      <p v-if="status?.maskedPhone" class="muted">验证手机：{{ status.maskedPhone }}</p>

      <div v-if="phase === 'starting' || phase === 'sending_sms' || phase === 'verifying'" class="qr-placeholder sms-placeholder"><b>{{ phaseLabel }}</b><small>请稍候，状态会自动刷新</small></div>

      <button v-if="phase === 'awaiting_sms_request'" class="primary wide" type="button" :disabled="busy" @click="c.requestQQSmsCode">{{ c.state.busy.qqSmsRequest ? '正在请求…' : '向绑定手机发送验证码' }}</button>

      <form v-if="phase === 'awaiting_sms_code'" class="sms-form" @submit.prevent="c.submitQQSmsCode">
        <label>短信验证码<input v-model="c.state.qqSms.code" type="text" inputmode="numeric" autocomplete="one-time-code" required pattern="[0-9]{6}" minlength="6" maxlength="6" placeholder="输入手机收到的 6 位验证码" autofocus></label>
        <button class="primary wide" type="submit" :disabled="busy">{{ c.state.busy.qqSmsVerify ? '正在提交…' : '提交短信验证码' }}</button>
      </form>

      <template v-if="phase === 'ticket_required'">
        <a v-if="status?.verifyUrl" class="primary wide sms-verify-link" :href="status.verifyUrl" target="_blank" rel="noreferrer">打开腾讯官方验证页 ↗</a>
        <p class="muted">请在官方页面人工完成验证，不要跳过安全步骤。完成后粘贴返回的 ticket。</p>
        <form class="sms-form" @submit.prevent="c.submitQQSmsTicket">
          <label>验证 ticket<textarea v-model="c.state.qqSms.ticket" rows="3" maxlength="4096" required placeholder="粘贴 ticket"></textarea></label>
          <button class="primary wide" type="submit" :disabled="busy">提交 ticket</button>
        </form>
      </template>

      <div v-if="status?.online" class="qr-placeholder qr-success"><span>✓</span><b>QQ 已在线</b><small>OneBot 已复核账号和在线状态，可以在群里 @ 机器人了</small></div>
      <button v-if="phase !== 'idle'" class="secondary wide" type="button" :disabled="busy" @click="c.cancelQQSmsLogin">{{ status?.online ? '停止短信协议端登录' : '取消登录流程' }}</button>
    </div>

    <p v-if="c.state.qqSms.error" class="error-text" role="alert">{{ c.state.qqSms.error }}</p>
    <button class="text-button sms-refresh" type="button" :disabled="c.state.qqSms.loading" @click="c.loadQQSmsStatus">{{ c.state.qqSms.loading ? '正在检查…' : '刷新登录状态' }}</button>
    <small class="sms-warning">旧协议方案，腾讯可能拒绝登录或要求其他验证。不要频繁重试；无法继续时请取消并改用 NapCat 扫码。</small>
  </div>
</template>

<style scoped>
.sms-login { display: flex; flex-direction: column; gap: 14px; }
.sms-status-line { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.sms-status-line small, .sms-warning { color: var(--muted); line-height: 1.6; }
.sms-intro, .sms-detail { line-height: 1.7; margin-bottom: 0; }
.sms-form { display: flex; flex-direction: column; gap: 12px; }
.sms-stage { display: flex; flex-direction: column; gap: 14px; }
.sms-placeholder { min-height: 140px; }
.sms-verify-link { display: block; text-align: center; padding: 10px 14px; border-radius: 8px; }
.sms-refresh { align-self: center; }
.wide { width: 100%; }
</style>
