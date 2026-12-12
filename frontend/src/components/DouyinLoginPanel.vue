<script setup>
import { computed, inject, onMounted, onUnmounted, ref, watch } from 'vue';
import { consoleKey } from '../composables/useConsole';
const c = inject(consoleKey), automatic = ref(true), code = ref(''), dragMode = ref(false), challengeDragMode = ref(true);
const challengeDragPreview = ref(null);
const status = computed(() => c.state.douyin), qr = computed(() => c.state.douyinQr), challenge = computed(() => c.state.douyinChallenge);
const challengeCropped = computed(() => Boolean((c.state.douyinChallengeView?.offsetX || 0) > 0 || (c.state.douyinChallengeView?.offsetY || 0) > 0));
const dragGuide = computed(() => {
  const preview = challengeDragPreview.value;
  const view = c.state.douyinChallengeView;
  if (!preview || !view?.width || !view?.height) return null;
  const fromX = preview.from.x;
  const fromY = preview.from.y;
  const toX = preview.to.x;
  const toY = preview.to.y;
  return {
    width: Number(view.width),
    height: Number(view.height),
    fromX,
    fromY,
    toX,
    toY,
    deltaX: Math.round(toX - fromX),
    bandX: Math.min(fromX, toX),
    bandWidth: Math.max(1, Math.abs(toX - fromX))
  };
});
const pending = computed(() => ['waiting_scan', 'scanned', 'confirming', 'verification_required'].includes(qr.value?.state));
const labels = { waiting_scan: '请用抖音 App 扫码', scanned: '已扫码，请在抖音 App 确认登录', confirming: '手机已确认，正在验证登录并保存 Cookie…', verification_required: '抖音要求额外身份验证', expired: '二维码已过期，请重新获取', success: '登录成功，Cookie 已自动保存' };
const dateText = value => value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '—';
let timer, viewTimer, challengeTimer, disposed = false, gesture, challengeGesture;
function schedule() {
  clearTimeout(timer); if (disposed || !pending.value) return;
  timer = setTimeout(async () => { await c.douyinRequest('poll'); schedule(); }, 3000);
}
watch(qr, schedule);
function refreshView() {
  clearTimeout(viewTimer);
  if (disposed || qr.value?.state !== 'verification_required') return;
  if (gesture) { viewTimer = setTimeout(refreshView, 2000); return; }
  void c.douyinVerificationRequest().finally(() => { if (!disposed && qr.value?.state === 'verification_required') viewTimer = setTimeout(refreshView, 2500); });
}
function refreshChallengeView() {
  clearTimeout(challengeTimer);
  if (disposed || !challenge.value?.active) return;
  if (challengeGesture || c.state.busy.douyinChallenge) { challengeTimer = setTimeout(refreshChallengeView, 4000); return; }
  void c.douyinChallengeRequest().finally(() => { if (!disposed && challenge.value?.active) challengeTimer = setTimeout(refreshChallengeView, 15000); });
}
watch(() => qr.value?.state, state => {
  code.value = ''; gesture = null; clearTimeout(viewTimer);
  if (state === 'verification_required') refreshView();
  else { c.state.douyinVerification = null; c.state.douyinVerificationError = ''; c.state.douyinVerificationNotice = ''; }
});
watch(() => challenge.value?.active, active => {
  challengeGesture = null; challengeDragPreview.value = null; clearTimeout(challengeTimer);
  if (active) refreshChallengeView();
  else c.state.douyinChallengeView = null;
});
function localCoordinates(event, view) {
  const rect = event.currentTarget.getBoundingClientRect();
  return {
    x: Math.max(0, Math.min(view.width - 1, (event.clientX - rect.left) * view.width / rect.width)),
    y: Math.max(0, Math.min(view.height - 1, (event.clientY - rect.top) * view.height / rect.height))
  };
}
function pointerCoordinates(event, view) {
  const local = localCoordinates(event, view);
  return {
    x: local.x + (Number(view.offsetX) || 0),
    y: local.y + (Number(view.offsetY) || 0)
  };
}
async function interact(input) {
  clearTimeout(viewTimer);
  await c.douyinVerificationRequest(input); await c.douyinRequest('poll');
  if (!disposed) viewTimer = setTimeout(refreshView, 500);
}
function clickView(event) { if (!dragMode.value && !c.state.busy.douyinVerification && c.state.douyinVerification) void interact({ type: 'click', ...pointerCoordinates(event, c.state.douyinVerification) }); }
function pointerDown(event) { if (dragMode.value && !c.state.busy.douyinVerification && c.state.douyinVerification) { event.preventDefault(); gesture = pointerCoordinates(event, c.state.douyinVerification); event.currentTarget.setPointerCapture(event.pointerId); } }
function pointerUp(event) { if (!gesture || !c.state.douyinVerification) return; const from = gesture; gesture = null; void interact({ type: 'drag', from, to: pointerCoordinates(event, c.state.douyinVerification) }); }
function pointerCancel() { gesture = null; }
async function interactChallenge(input) {
  clearTimeout(challengeTimer);
  await c.douyinChallengeRequest(input);
  if (!disposed && challenge.value?.active) challengeTimer = setTimeout(refreshChallengeView, 15000);
}
function clickChallenge(event) { if (!challengeDragMode.value && !c.state.busy.douyinChallenge && c.state.douyinChallengeView) void interactChallenge({ type: 'click', ...pointerCoordinates(event, c.state.douyinChallengeView) }); }
function challengeDown(event) {
  if (!challengeDragMode.value || c.state.busy.douyinChallenge || !c.state.douyinChallengeView) return;
  event.preventDefault();
  clearTimeout(challengeTimer);
  const local = localCoordinates(event, c.state.douyinChallengeView);
  challengeGesture = {
    page: { x: local.x + (Number(c.state.douyinChallengeView.offsetX) || 0), y: local.y + (Number(c.state.douyinChallengeView.offsetY) || 0) },
    local
  };
  challengeDragPreview.value = { from: local, to: local };
  event.currentTarget.setPointerCapture(event.pointerId);
}
function challengeMove(event) {
  if (!challengeGesture || !c.state.douyinChallengeView) return;
  challengeDragPreview.value = { from: challengeGesture.local, to: localCoordinates(event, c.state.douyinChallengeView) };
}
function challengeUp(event) {
  if (!challengeGesture || !c.state.douyinChallengeView) return;
  const from = challengeGesture.page;
  challengeGesture = null;
  challengeDragPreview.value = null;
  void interactChallenge({ type: 'drag', from, to: pointerCoordinates(event, c.state.douyinChallengeView) });
}
function challengeCancel() { challengeGesture = null; challengeDragPreview.value = null; }
function centerView(event) {
  const image = event.currentTarget, box = image.parentElement;
  if (!box.dataset.centered) { box.scrollLeft = Math.max(0, (image.clientWidth - box.clientWidth) / 2); box.scrollTop = Math.max(0, (image.clientHeight - box.clientHeight) / 2); box.dataset.centered = '1'; }
}
async function sendCode() { const value = code.value.trim(); code.value = ''; await interact({ type: 'code', code: value }); }
watch(() => status.value?.autoCheck, value => automatic.value = value !== false, { immediate: true });
async function configure() { await c.douyinRequest('settings', { autoCheck: automatic.value }); automatic.value = status.value?.autoCheck !== false; }
onMounted(() => { void c.douyinRequest(); schedule(); if (qr.value?.state === 'verification_required') refreshView(); if (challenge.value?.active) refreshChallengeView(); });
onUnmounted(() => {
  disposed = true; code.value = ''; gesture = null; challengeGesture = null;
  clearTimeout(timer); clearTimeout(viewTimer); clearTimeout(challengeTimer);
  c.state.douyinVerification = null; c.state.douyinVerificationError = ''; c.state.douyinVerificationNotice = '';
  c.state.douyinChallengeView = null; c.state.douyinChallengeError = ''; c.state.douyinChallengeNotice = '';
});
</script>

<template>
  <section class="douyin-login" aria-label="抖音扫码登录与 Cookie 自动配置">
    <div class="heading"><div><h3>抖音扫码登录 · 自动保存 Cookie</h3><p>通过抖音官方创作者中心登录；用抖音 App 扫码并确认，登录态保存在机器人服务器。</p></div><span class="pill" :class="{ on: status?.state === 'valid' }">{{ status?.label || '正在读取…' }}</span></div>
    <p class="detail" role="status">{{ status?.detail || '无需复制浏览器 Cookie。首次出码可能需要约半分钟；手机确认后，服务器会继续核对并自动保存登录态。' }}</p>
    <p v-if="status && !status.browserAvailable" class="error-text">当前机器缺少扫码浏览器。Docker 请重新构建镜像；本机可安装 Chrome，或设置 DOUYIN_CHROMIUM 为浏览器可执行文件路径。</p>
    <label class="automatic"><input v-model="automatic" type="checkbox" :disabled="!status || c.state.busy.douyin" @change="configure"><span>每 6 小时自动检查并同步 Cookie<small>服务器会保存平台在有效登录中更新的 Cookie；平台要求验证或重新登录时，仍需再次扫码。</small></span></label>
    <dl><div><dt>上次检查</dt><dd>{{ dateText(status?.lastCheckedAt) }}</dd></div><div><dt>上次保存</dt><dd>{{ dateText(status?.lastSavedAt) }}</dd></div><div><dt>下次检查</dt><dd>{{ status?.autoCheck === false ? '自动检查已关闭' : dateText(status?.nextCheckAt) }}</dd></div></dl>
    <div v-if="qr && qr.state !== 'none'" class="qr">
      <img v-if="['waiting_scan', 'scanned'].includes(qr.state) && qr.image" :src="qr.image" width="256" height="256" alt="用抖音 App 扫描此二维码登录服务器">
      <p role="status">{{ labels[qr.state] || '正在同步登录状态，请点击立即检查' }}</p>
      <p v-if="qr.detail" class="detail" role="alert">{{ qr.detail }}</p>
      <small v-if="['waiting_scan', 'scanned'].includes(qr.state)">到期时间：{{ dateText(qr.expiresAt) }}。请核对 App 中的登录设备。</small>
      <small v-else-if="qr.state === 'confirming'">服务器正在核对官方登录结果，通常需要几秒；请勿重复扫码。</small>
    </div>
    <section v-if="qr?.state === 'verification_required'" class="verification" aria-label="抖音官方身份验证画面">
      <h4>完成官方身份验证</h4>
      <p>先选择「接收短信验证码」。官方可能直接发送短信，收到后可直接填写并提交；未收到时等待倒计时结束再重发。下方为官方页面，可滚动查看并点击；需要手动拖动时开启「拖动操作」。</p>
      <p v-if="c.state.douyinVerificationError" class="error-text" role="alert">{{ c.state.douyinVerificationError }}</p>
      <p v-if="c.state.douyinVerificationNotice" role="status" class="detail">{{ c.state.douyinVerificationNotice }}</p>
      <div class="actions">
        <button type="button" class="secondary" :disabled="c.state.busy.douyinVerification" @click="interact({ type: 'sms-method' })">① 选择接收短信验证</button>
        <button type="button" class="secondary" :disabled="c.state.busy.douyinVerification" @click="interact({ type: 'sms' })">② 获取 / 重发短信（按需）</button>
        <button type="button" class="secondary" :disabled="c.state.busy.douyinVerification" @click="refreshView">刷新验证画面</button>
        <label class="drag-mode"><input v-model="dragMode" type="checkbox">拖动操作</label>
      </div>
      <div class="verification-code"><label>在这里填写手机收到的短信验证码<input v-model="code" type="password" inputmode="numeric" autocomplete="one-time-code" maxlength="8" placeholder="4–8 位数字" :disabled="c.state.busy.douyinVerification" @keydown.enter.prevent="sendCode"></label>
        <button type="button" class="secondary" :disabled="c.state.busy.douyinVerification || !/^\d{4,8}$/.test(code)" @click="sendCode">③ 填写到官方页面</button>
        <button type="button" class="secondary" :disabled="c.state.busy.douyinVerification" @click="interact({ type: 'submit' })">④ 提交验证</button></div>
      <div v-if="c.state.douyinVerification?.image" class="verification-screen">
        <img :src="c.state.douyinVerification.image" :width="c.state.douyinVerification.width" :height="c.state.douyinVerification.height" :style="{ touchAction: dragMode ? 'none' : 'auto' }" draggable="false" alt="当前抖音官方验证页；可点击按钮、填写验证码并提交" @load="centerView" @click="clickView" @pointerdown="pointerDown" @pointerup="pointerUp" @pointercancel="pointerCancel">
      </div>
      <p v-else role="status">正在读取验证画面…</p>
      <p class="note">验证码仅送入本次官方验证页面，发送后立即清空，不写入日志或配置。验证成功会自动保存 Cookie；需人脸验证或当前方式无法完成时，可改用 App 提示的方式或手动导入 Cookie。</p>
    </section>
    <section v-if="challenge?.active || challenge?.state === 'verified' || c.state.douyinChallengeNotice" class="verification" aria-label="抖音查询安全验证">
      <h4>QQ 抖音查询 · 人工安全验证</h4>
      <template v-if="challenge?.active">
        <p>{{ challenge.detail }}（触发查询：{{ challenge.query || '抖音搜索' }}，有效期至 {{ dateText(challenge.expiresAt) }}）</p>
        <p v-if="c.state.douyinChallengeError" class="error-text" role="alert">{{ c.state.douyinChallengeError }}</p>
        <p v-if="c.state.douyinChallengeNotice" role="status" class="detail">{{ c.state.douyinChallengeNotice }}</p>
        <div class="actions">
          <button type="button" class="secondary" :disabled="c.state.busy.douyinChallenge || c.state.busy.douyinChallengeRefresh" @click="refreshChallengeView">{{ c.state.busy.douyinChallengeRefresh ? '刷新中…' : '刷新验证画面' }}</button>
          <button type="button" class="secondary" :disabled="c.state.busy.douyinChallenge" @click="interactChallenge({ type: 'cancel' })">关闭验证</button>
          <label class="drag-mode"><input v-model="challengeDragMode" type="checkbox">拖动操作</label>
          <span v-if="dragGuide" class="drag-delta">水平拖动 {{ dragGuide.deltaX >= 0 ? `+${dragGuide.deltaX}` : dragGuide.deltaX }} px（橙色竖线对应当前对齐位置）</span>
          <span v-else-if="c.state.busy.douyinChallenge" class="drag-delta">正在同步操作并刷新画面…</span>
        </div>
        <div v-if="c.state.douyinChallengeView?.image" class="verification-screen" :class="{ cropped: challengeCropped, busy: c.state.busy.douyinChallenge }">
          <div class="challenge-stage">
            <img :src="c.state.douyinChallengeView.image" :width="c.state.douyinChallengeView.width" :height="c.state.douyinChallengeView.height" :style="{ touchAction: challengeDragMode ? 'none' : 'auto' }" draggable="false" alt="当前抖音查询安全验证画面；默认开启拖动操作，直接拖动滑块即可" @load="centerView" @click="clickChallenge" @pointerdown="challengeDown" @pointermove="challengeMove" @pointerup="challengeUp" @pointercancel="challengeCancel">
            <svg v-if="dragGuide" class="drag-overlay" :viewBox="`0 0 ${dragGuide.width} ${dragGuide.height}`" preserveAspectRatio="none" aria-hidden="true">
              <rect :x="dragGuide.bandX" y="0" :width="dragGuide.bandWidth" :height="dragGuide.height" fill="#d97706" fill-opacity="0.12" />
              <line :x1="dragGuide.fromX" y1="0" :x2="dragGuide.fromX" :y2="dragGuide.height" stroke="#1f7a4c" stroke-width="2" stroke-dasharray="4 4" stroke-opacity="0.85" />
              <line :x1="dragGuide.toX" y1="0" :x2="dragGuide.toX" :y2="dragGuide.height" stroke="#d97706" stroke-width="2.5" />
              <line :x1="dragGuide.fromX" :y1="dragGuide.fromY" :x2="dragGuide.toX" :y2="dragGuide.toY" stroke="#1f7a4c" stroke-width="2.5" stroke-dasharray="6 4" />
              <circle :cx="dragGuide.fromX" :cy="dragGuide.fromY" r="6" fill="#1f7a4c" fill-opacity="0.9" />
              <circle :cx="dragGuide.toX" :cy="12" r="5" fill="#d97706" />
              <circle :cx="dragGuide.toX" :cy="dragGuide.toY" r="7" fill="#d97706" fill-opacity="0.95" stroke="#ffffff" stroke-width="2" />
            </svg>
          </div>
        </div>
        <p v-else role="status">正在读取验证画面…</p>
      </template>
      <template v-else>
        <p class="detail" role="status">✅ {{ c.state.douyinChallengeNotice || challenge?.detail }}</p>
        <div class="actions">
          <button type="button" class="secondary" @click="c.state.douyinChallengeNotice = ''; interactChallenge({ type: 'cancel' })">清除提示</button>
        </div>
      </template>
    </section>
    <p v-if="c.state.douyinError" class="error-text" role="alert">{{ c.state.douyinError }}</p>
    <div class="actions">
      <button class="secondary" type="button" :disabled="c.state.busy.douyin || !status?.browserAvailable" @click="c.douyinRequest('qrcode')">{{ c.state.busy.douyin ? '处理中…' : pending ? '重新获取二维码' : '扫码登录抖音' }}</button>
      <button v-if="pending" class="secondary" type="button" :disabled="c.state.busy.douyinCancel" @click="c.douyinRequest('cancel')">取消扫码</button>
      <button v-if="pending" class="secondary" type="button" :disabled="c.state.busy.douyin" @click="c.douyinRequest('poll')">我已确认，立即检查</button>
      <button class="secondary" type="button" :disabled="c.state.busy.douyin || pending || !status?.configured || !status?.browserAvailable" @click="c.douyinRequest('check')">立即检查 / 同步</button>
      <button class="secondary" type="button" :disabled="c.state.busy.douyin" @click="c.douyinRequest()">刷新验证状态</button>
    </div>
    <p class="note">抖音与 B 站分别登录，不能共用刷新令牌。查询抖音博主时若偶发滑块风控，可在上方直接拖动滑块完成验证，通过状态会持久化保存于服务器长期档案中。手动替换或清除 Cookie 会清空该档案并取消未完成的扫码。</p>
  </section>
</template>

<style scoped>
.douyin-login { margin: 22px 0; padding: 22px; border: 1px solid #dbe8da; border-radius: 12px; background: #f6faf3; }
.heading { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; flex-wrap: wrap; }.heading h3 { font-size: 15px; margin: 0 0 10px; color: var(--green); }.heading p,.detail { font-size: 12px; }.heading p { color: var(--muted); margin: 0; }.detail { margin: 16px 0; overflow-wrap: anywhere; }
.form-panel .automatic { display: flex; gap: 10px; align-items: flex-start; min-height: 44px; font-size: 13px; }.automatic input { width: 18px; height: 18px; margin: 2px 0 0; accent-color: var(--green); flex-shrink: 0; }
dl { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 16px; }dt { font-size: 10px; color: var(--muted); }dd { font-size: 12px; margin: 7px 0 0; overflow-wrap: anywhere; }
.qr { padding: 20px 0; text-align: center; }.qr img { display: block; width: min(256px,100%); height: auto; margin: 0 auto 16px; border-radius: 10px; }.qr p { font-size: 13px; margin-bottom: 8px; }.actions { display: flex; gap: 10px; flex-wrap: wrap; margin-top: 18px; }.note { font-size: 11px; color: var(--muted); margin: 18px 0 0; }
.verification { margin-top: 20px; padding: 16px; border: 1px solid var(--line); border-radius: 12px; background: white; }.verification h4 { margin: 0 0 12px; color: var(--green); }.verification>p { font-size: 12px; }.verification-screen { overflow: auto; max-height: 460px; border: 1px solid var(--line); border-radius: 8px; background: #f3f4f5; overscroll-behavior: contain; }.verification-screen.cropped { display: flex; justify-content: center; padding: 8px; max-height: none; }.verification-screen.busy { opacity: 0.72; transition: opacity .15s; }.verification-screen img { display: block; max-width: none; cursor: pointer; }.verification-screen.cropped img { max-width: 100%; height: auto; }.challenge-stage { position: relative; display: inline-block; line-height: 0; }.drag-overlay { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; }.drag-delta { align-self: center; font-size: 12px; color: var(--green); font-weight: 500; }.form-panel .drag-mode { display: flex; align-items: center; gap: 8px; font-size: 12px; }.drag-mode input { width: 18px; height: 18px; accent-color: var(--green); }.verification-code { display: flex; gap: 10px; align-items: flex-end; flex-wrap: wrap; margin-top: 18px; }.verification-code label { flex: 1 1 160px; margin: 0; }.verification-code input { margin-top: 8px; }
@media(max-width:650px) { .douyin-login { padding: 18px 14px; }dl { grid-template-columns: minmax(0,1fr); gap: 14px; }dt { font-size: 11px; }.actions button { flex: 1 1 150px; }.note { font-size: 12px; } }
</style>
