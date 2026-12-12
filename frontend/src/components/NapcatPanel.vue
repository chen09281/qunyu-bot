<script setup>
import { computed, inject, onMounted, ref, watch } from 'vue';
import QRCode from 'qrcode';
import { consoleKey, timeText } from '../composables/useConsole';
import QQSmsLogin from './QQSmsLogin.vue';

const c = inject(consoleKey);
onMounted(() => { void c.loadNapcatQuickAccounts?.(true); });
const qrImage = ref('');
const imageError = ref('');
const isOwner = computed(() => !c.state.role || c.state.role === 'owner');
const online = computed(() => c.state.napcat?.qq?.state === 'online');
const smsMode = computed(() => isOwner.value && c.state.qqSmsLoginAvailable && c.state.qqLoginMode === 'sms');
const displayOnline = computed(() => smsMode.value ? c.state.qqSms.status?.online === true : online.value);
const currentAccount = computed(() => smsMode.value ? c.state.qqSms.status?.account || {} : c.state.napcat?.account || {});
const smsPhaseLabel = {
  idle: '等待登录',
  starting: '正在启动',
  awaiting_sms_request: '等待请求短信',
  sending_sms: '正在发送短信',
  awaiting_sms_code: '等待短信验证码',
  ticket_required: '需要人工验证',
  verifying: '正在验证登录',
  online: '等待 OneBot 复核',
  error: '登录未完成',
};

const currentStatusLabel = computed(() => {
  if (!smsMode.value) return c.state.napcat?.qq?.label || '正在检查状态…';
  const status = c.state.qqSms.status;
  if (status?.online) return 'QQ 在线';
  return smsPhaseLabel[status?.phase] || status?.detail || '等待短信登录';
});
const currentDetail = computed(() => smsMode.value
  ? c.state.qqSms.status?.detail || '使用 QQ 密码和腾讯短信设备验证登录'
  : c.state.napcat?.qq?.detail || '正在检查 NapCat 管理接口和 OneBot 连接…');
const stalled = computed(() => Boolean(c.state.napcat?.qq?.stalled));
const sessionExpired = computed(() => {
  const qq = c.state.napcat?.qq;
  return qq?.sessionExpired && qq.sessionReason !== 'network' && !qq.confirmedOffline;
});
const awaitingSend = computed(() => {
  const status = c.state.napcat;
  return !sessionExpired.value && !status?.qq?.confirmedOffline && (
    status?.qq?.sessionReason === 'network'
    || (status?.onebot?.online === true && (status.recovery?.circuitKind === 'manual' || status.recovery?.sendFaultAt != null))
  );
});
const canResetSession = computed(() => ['offline', 'initializing', 'unknown'].includes(c.state.napcat?.qq?.state));
const lifecycleBusy = computed(() => Boolean(c.state.busy.napcatLogout || c.state.busy.napcatRestart));
let version = 0;
watch(() => c.state.qrcode?.url, async url => {
  const current = ++version; qrImage.value = ''; imageError.value = '';
  if (!url) return;
  try {
    const image = await QRCode.toDataURL(url, { width: 256, margin: 2, errorCorrectionLevel: 'M', color: { dark: '#20352e', light: '#ffffff' } });
    if (current === version) qrImage.value = image;
  } catch { if (current === version) imageError.value = '二维码渲染失败，请刷新二维码重试'; }
});
</script>

<template>
  <article class="card panel napcat-panel">
    <div class="panel-heading"><div><h2>NapCat · QQ 登录</h2><p class="muted napcat-subtitle">扫码或使用 QQ 密码 + 短信设备验证，账号状态每 5 秒自动检查。</p></div><button class="secondary" :disabled="smsMode ? c.state.qqSms.loading : c.state.busy.napcatRefresh" @click="smsMode ? c.loadQQSmsStatus() : c.refreshNapcat()">{{ (smsMode ? c.state.qqSms.loading : c.state.busy.napcatRefresh) ? '检查中…' : '↻ 检查状态' }}</button></div>
    <div v-if="isOwner && c.state.qqSmsLoginAvailable" class="qq-login-modes" role="group" aria-label="QQ 登录方式">
      <button type="button" :class="{ selected: !smsMode }" @click="c.setQQLoginMode('qrcode')">扫码登录</button>
      <button type="button" :class="{ selected: smsMode }" @click="c.setQQLoginMode('sms')">QQ密码 + 短信验证</button>
    </div>
    <div class="napcat-layout">
      <div class="napcat-account">
        <div class="account-line"><span class="account-avatar">{{ (currentAccount.nickname || 'Q').slice(0, 1) }}</span><div><span class="pill" :class="{ on: displayOnline }">{{ currentStatusLabel }}</span><h3>{{ currentAccount.nickname || (displayOnline ? 'QQ 账号已登录' : '连接你的 QQ 账号') }}</h3><p class="muted">{{ currentAccount.userId ? `QQ ${currentAccount.userId}` : (smsMode ? '密码和短信验证成功后显示 QQ 号和昵称' : '扫码成功后显示 QQ 号和昵称') }}</p></div></div>
        <p class="napcat-detail">{{ currentDetail }}</p>
        <div class="napcat-services"><div><span>{{ smsMode ? '短信登录辅助服务' : 'NapCat 管理接口' }}</span><b :class="{ ready: smsMode ? c.state.qqSmsLoginAvailable : c.state.napcat?.webui?.authenticated }">{{ smsMode ? (c.state.qqSmsLoginAvailable ? '已配置' : '未配置') : c.state.napcat?.webui?.authenticated ? '已连接' : c.state.napcat?.webui?.recovering ? '正在重启' : c.state.napcat?.webui?.requires2FA ? '需要二次验证' : c.state.napcat?.webui?.configured ? '连接异常' : '未配置 Token' }}</b></div><div><span>OneBot 消息接口</span><b :class="{ ready: smsMode ? c.state.qqSms.status?.onebot?.reachable : c.state.napcat?.onebot?.reachable }">{{ (smsMode ? c.state.qqSms.status?.onebot?.reachable : c.state.napcat?.onebot?.reachable) ? '已连接' : '未连接' }}</b></div></div>
        <p v-if="!smsMode && c.state.napcat?.webui?.error" class="napcat-warning">{{ c.state.napcat.webui.error }}</p>
        <p v-if="smsMode && c.state.qqSms.error" class="napcat-warning">{{ c.state.qqSms.error }}</p>
        <p v-if="displayOnline && !(smsMode ? c.state.qqSms.status?.onebot?.reachable : c.state.napcat?.onebot?.reachable)" class="napcat-warning">QQ 已登录，但消息接口未连接。请核对下方 OneBot 地址与 Token。</p>
        <form v-if="!smsMode && c.state.napcat?.webui?.requires2FA" class="napcat-2fa" @submit.prevent="c.connectNapcat"><label>NapCat 动态验证码<input v-model="c.state.totpCode" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required placeholder="6 位验证码"></label><button class="primary" type="submit" :disabled="c.state.busy.napcatConnect">验证并连接</button></form>
        <small class="napcat-checked">{{ smsMode ? '短信协议端状态每 5 秒自动检查' : (c.state.napcat?.checkedAt ? `最近检查：${timeText(c.state.napcat.checkedAt)}` : '正在等待检测结果') }} · 验证确认后自动更新</small>
      </div>
      <div class="napcat-login">
        <QQSmsLogin v-if="smsMode" />
        <template v-else-if="online">
          <div class="qr-frame"><div class="qr-placeholder qr-success"><span>✓</span><b>{{ c.state.busy.napcatLogout ? '正在退出 QQ 登录…' : 'QQ 已在线' }}</b><small>{{ c.state.busy.napcatLogout ? '正在清理登录会话并重启 NapCat，请稍候' : '可以在群里 @ 机器人了' }}</small></div></div>
          <p class="qr-caption">{{ isOwner ? '如需切换 QQ 账号或暂时断开当前连接，可退出后重新扫码。' : 'QQ 登录状态正常；如需切换或退出 QQ 账号，请联系主账户管理员。' }}</p>
          <div v-if="isOwner" class="qr-actions"><button id="napcat-qq-logout" class="secondary danger-btn" type="button" :disabled="c.state.busy.napcatLogout || !c.state.config.napcatTokenConfigured" @click="c.logoutNapcat">{{ c.state.busy.napcatLogout ? '退出中…' : '退出 QQ 登录' }}</button></div>
        </template>
        <template v-else-if="sessionExpired">
          <div class="qr-frame"><div class="qr-placeholder qr-expired"><span>!</span><b>{{ c.state.busy.napcatLogout ? '正在退出 QQ 登录…' : (c.state.napcat?.qq?.label || 'QQ 登录凭据已失效') }}</b><small>{{ c.state.busy.napcatLogout ? '正在清理旧登录会话并重启 NapCat，请稍候' : 'NapCat 仍残留旧会话；请先点击「退出 QQ 登录」清理缓存后再扫码' }}</small></div></div>
          <p class="qr-caption">{{ isOwner ? '重置登录服务通常需要 10–30 秒，完成后可获取新二维码。' : '旧会话需由主账户退出清理后重新扫码登录。' }}</p>
          <div v-if="isOwner" class="qr-actions"><button id="napcat-qq-logout" class="primary danger-solid" type="button" :disabled="c.state.busy.napcatLogout || !c.state.config.napcatTokenConfigured" @click="c.logoutNapcat">{{ c.state.busy.napcatLogout ? '退出中…' : '退出 QQ 登录' }}</button></div>
        </template>
        <template v-else-if="awaitingSend">
          <div class="qr-frame"><div class="qr-placeholder"><b>等待发送验证</b><small>连接恢复后，可私聊 Bot 触发一条回复来确认。</small></div></div>
        </template>
        <template v-else><div class="qr-frame"><img v-if="qrImage" :src="qrImage" alt="QQ 登录二维码" width="224" height="224"><div v-else class="qr-placeholder"><span>⌗</span><b>{{ c.state.busy.qrcode ? '正在获取二维码…' : c.state.busy.napcatRestart ? '正在重启 NapCat…' : c.state.busy.napcatLogout ? '正在退出 QQ 登录…' : c.state.busy.napcatQuickLogin ? '正在快速登录…' : c.state.napcat?.qq?.state === 'reconnecting' ? (c.state.napcat?.qq?.label || '正在重置登录服务') : '手机 QQ 扫码登录' }}</b><small>{{ (c.state.busy.qrcode || lifecycleBusy || c.state.busy.napcatQuickLogin) ? '正在与 NapCat 交互，约需数秒到 30 秒' : c.state.config.napcatTokenConfigured ? '点击下方按钮获取登录二维码' : '先保存下方 NapCat 管理连接' }}</small></div></div><p class="qr-caption">使用手机 QQ 扫码，并在手机上确认登录。</p><div class="qr-actions"><button :class="stalled ? 'secondary' : 'primary'" :disabled="c.state.busy.qrcode || lifecycleBusy || c.state.busy.napcatQuickLogin || !c.state.config.napcatTokenConfigured" @click="c.getQrcode(false)">{{ c.state.busy.qrcode ? '获取中…' : '获取二维码' }}</button><button class="secondary" :disabled="c.state.busy.qrcode || lifecycleBusy || c.state.busy.napcatQuickLogin || !c.state.config.napcatTokenConfigured" @click="c.getQrcode(true)">刷新二维码</button><button id="napcat-qq-restart" :class="stalled ? 'primary' : 'secondary'" type="button" :disabled="c.state.busy.qrcode || lifecycleBusy || c.state.busy.napcatQuickLogin || !c.state.config.napcatTokenConfigured" @click="c.restartNapcat">{{ c.state.busy.napcatRestart ? '重启中…' : '重启 NapCat 服务' }}</button><button v-if="isOwner && canResetSession" id="napcat-qq-logout" class="secondary danger-btn" type="button" :disabled="c.state.busy.qrcode || lifecycleBusy || c.state.busy.napcatQuickLogin || !c.state.config.napcatTokenConfigured" @click="c.logoutNapcat">{{ c.state.busy.napcatLogout ? '退出中…' : '退出 QQ 登录' }}</button></div></template>
        <template v-if="!smsMode && !online && !awaitingSend">
          <div v-if="c.state.napcatQuickAccounts?.length" class="quick-login-box">
            <div class="quick-login-head"><b>已授信账号快速登录</b><small>复用官方 LinuxQQ / 本地已授信缓存直接上线</small></div>
            <div class="quick-login-list">
              <div v-for="acc in c.state.napcatQuickAccounts" :key="acc.uin" class="quick-login-item">
                <div><strong>{{ acc.nickname || '已授信 QQ' }}</strong><small>QQ {{ acc.uin }}</small></div>
                <button class="secondary" type="button" :disabled="c.state.busy.napcatQuickLogin || lifecycleBusy" @click="c.quickLoginNapcat(acc.uin)">{{ c.state.busy.napcatQuickLogin ? '登录中…' : '快速登录' }}</button>
              </div>
            </div>
            <p v-if="c.state.napcatQuickError" class="error-text" role="alert">{{ c.state.napcatQuickError }}</p>
          </div>
          <p v-if="isOwner" class="quick-login-hint">如腾讯要求「密码 + 滑块 + 短信设备锁」，可在服务器运行 <code>bash ubuntu.sh qq-gui-auth</code> 临时拉起官方 LinuxQQ 完成授信后，再回本页点击快速登录。</p>
        </template>
        <p v-if="c.state.qrError || imageError" class="error-text" role="alert">{{ c.state.qrError || imageError }}</p>
      </div>
    </div>
  </article>
</template>

<style scoped>
.qq-login-modes { display: flex; gap: 4px; padding: 4px; margin: 0 0 18px; border: 1px solid var(--line); border-radius: 10px; background: var(--soft); }
.qq-login-modes button { flex: 1; border: 0; border-radius: 7px; padding: 10px 12px; background: transparent; color: var(--muted); }
.qq-login-modes button.selected { background: #fff; color: var(--ink); font-weight: 700; box-shadow: 0 1px 4px #00000012; }
.danger-btn { color: var(--red); border-color: #e6c6c6; }
.danger-solid { background: var(--red); border-color: var(--red); color: #fff; }
.qr-actions { flex-wrap: wrap; }
.qr-expired > span { background: #faecec; border-radius: 50%; width: 72px; height: 72px; display: grid; place-items: center; font-size: 32px; color: var(--red); }
.quick-login-box { width: 100%; margin-top: 14px; padding: 12px; border: 1px solid var(--line); border-radius: 10px; background: var(--soft); display: grid; gap: 10px; }
.quick-login-head { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 4px 10px; align-items: baseline; }
.quick-login-head small, .quick-login-hint { color: var(--muted); font-size: 12px; line-height: 1.5; }
.quick-login-list { display: grid; gap: 8px; }
.quick-login-item { display: flex; justify-content: space-between; align-items: center; gap: 10px; padding: 8px 10px; border-radius: 8px; background: #fff; border: 1px solid var(--line); }
.quick-login-item > div { display: grid; gap: 2px; min-width: 0; }
.quick-login-item small { color: var(--muted); font-size: 12px; }
.quick-login-hint { margin: 10px 0 0; }
.quick-login-hint code { font-size: 11px; padding: 1px 5px; border-radius: 4px; background: var(--soft); }
</style>
