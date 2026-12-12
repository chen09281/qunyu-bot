<script setup>
import { inject } from 'vue';
import { consoleKey } from '../composables/useConsole';
const c = inject(consoleKey);
</script>

<template>
  <div id="login-view" class="login-wrap">
    <form id="login-form" class="login-card" autocomplete="off" @submit.prevent="c.state.loginMode === 'sms' ? c.loginSms() : c.login()">
      <img src="/favicon.svg" alt="" width="52" height="52"><span class="eyebrow">QUNYU / BOT CONSOLE</span>
      <h1>让每一次 @，<br>都有回应。</h1><p class="muted">登录群屿，管理你的 QQ 群聊助手。</p>
      <div v-if="c.state.smsLoginAvailable" class="login-modes" role="group" aria-label="登录方式">
        <button type="button" :class="{ selected: c.state.loginMode === 'password' }" @click="c.setLoginMode('password')">账号密码</button>
        <button type="button" :class="{ selected: c.state.loginMode === 'sms' }" @click="c.setLoginMode('sms')">短信验证码</button>
      </div>
      <template v-if="c.state.loginMode === 'password'">
        <template v-if="!c.state.loginRequiresTotp">
          <label>用户名<input id="login-username" v-model="c.state.loginUsername" type="text" autocomplete="off" required maxlength="64" placeholder="username" autofocus></label>
          <label>账号密码<input id="login-password" v-model="c.state.loginPassword" type="password" autocomplete="off" required placeholder="password" maxlength="256"></label>
        </template>
        <template v-else>
          <p class="muted">账号 {{ c.state.loginUsername }} 已开启两步验证，请输入身份验证器中的 6 位动态验证码或一次性恢复码。</p>
          <label>动态验证码 / 恢复码<input id="login-totp" v-model="c.state.loginTotpCode" type="text" autocomplete="one-time-code" required maxlength="32" placeholder="6 位数字或恢复码" autofocus></label>
          <button class="text-button" type="button" @click="c.cancelTotpLogin">← 返回修改账号密码</button>
        </template>
      </template>
      <template v-else>
        <template v-if="!c.state.smsLogin.challenge">
          <label>已绑定的手机号<input v-model="c.state.smsLogin.phone" type="tel" inputmode="tel" autocomplete="tel" required maxlength="20" placeholder="手机号或 +86…"></label>
          <label for="sms-login-code">短信验证码</label>
          <div class="sms-code-row"><input id="sms-login-code" v-model="c.state.smsLogin.code" type="text" inputmode="numeric" autocomplete="one-time-code" required minlength="6" maxlength="6" pattern="[0-9]{6}" placeholder="6 位数字"><button class="secondary" type="button" :disabled="c.state.busy.smsSend || c.state.smsLogin.countdown > 0" @click="c.sendSmsLoginCode">{{ c.state.busy.smsSend ? '发送中…' : (c.state.smsLogin.countdown > 0 ? `${c.state.smsLogin.countdown} 秒后重试` : '获取验证码') }}</button></div>
          <small class="sms-hint">请求已受理后，只有已绑定且短信服务可用的号码会收到验证码。</small>
        </template>
        <template v-else>
          <p class="muted">请继续输入身份验证器中的动态验证码或一次性恢复码。</p>
          <label>动态验证码 / 恢复码<input v-model="c.state.smsLogin.totpCode" type="text" autocomplete="one-time-code" required maxlength="32" placeholder="6 位数字或恢复码" autofocus></label>
          <button class="text-button" type="button" @click="c.cancelSmsTotpLogin">← 返回短信验证</button>
        </template>
      </template>
      <label v-if="!(c.state.loginMode === 'password' && c.state.loginRequiresTotp) && !(c.state.loginMode === 'sms' && c.state.smsLogin.challenge)" class="remember-login"><input v-model="c.state.loginRemember" type="checkbox" name="rememberMe"><span>保持登录 30 天<small>保存此浏览器的登录状态，下次打开自动进入后台。共用设备可取消勾选。</small></span></label>
      <p id="login-error" class="error-text" role="alert">{{ c.state.loginError }}</p>
      <button class="primary wide" type="submit" :disabled="c.state.busy.login">{{ c.state.busy.login ? '验证中…' : ((c.state.loginRequiresTotp || c.state.smsLogin.challenge) ? '完成登录' : '进入控制台') }} <span>↗</span></button>
      <div class="login-help">{{ c.state.loginMode === 'sms' ? '先在账号安全中验证并绑定手机号。' : '主账号与受邀账户均可使用账号密码登录。' }}<br>忘记密码时，请由服务器管理员按维护文档重置。</div>
    </form><span class="login-footer">只在被需要时出现。 Powered by DeepSeek.</span>
  </div>
</template>

<style scoped>
.login-card .remember-login { display: flex; align-items: flex-start; gap: 10px; margin: 20px 0 8px; font-weight: 400; cursor: pointer; }
.remember-login input { flex: 0 0 17px; width: 17px; height: 17px; margin: 1px 0 0; padding: 0; accent-color: var(--green); }
.remember-login span { font-size: 12px; line-height: 1.6; }.remember-login small { margin-top: 6px; }
.login-modes { display: flex; gap: 4px; padding: 4px; margin: 20px 0 8px; border: 1px solid var(--line); border-radius: 10px; background: var(--soft); }
.login-modes button { flex: 1; border: 0; border-radius: 7px; padding: 9px; background: transparent; color: var(--muted); cursor: pointer; }
.login-modes button.selected { background: #fff; color: var(--ink); font-weight: 700; box-shadow: 0 1px 4px #00000012; }
.sms-code-row { display: flex; gap: 8px; align-items: stretch; }
.sms-code-row input { flex: 1; min-width: 0; }
.sms-code-row button { white-space: nowrap; }
.sms-hint { display: block; margin-top: 8px; color: var(--muted); line-height: 1.5; }
</style>
