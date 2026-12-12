<script setup>
import { computed, inject } from 'vue';
import { consoleKey, normalizeGroupRule } from '../composables/useConsole';

const c = inject(consoleKey);
const groups = computed(() => (c.state.config.allowedGroups || []).map(normalizeGroupRule).filter(Boolean));
const welcomeCount = computed(() => groups.value.filter(group => group.welcome !== false).length);
</script>

<template>
  <form class="automation-settings" @submit.prevent="c.saveAutomationSettings">
    <article class="card panel">
      <div class="panel-heading"><h3>入群欢迎与戳一戳</h3><span class="subtle-tag">保存后生效</span></div>
      <label class="toggle-row"><input v-model="c.state.automation.welcomeEnabled" type="checkbox"><span><b>启用入群欢迎</b><small>新成员入群时自动发送一条欢迎语，只对已授权且在下方开启欢迎的群生效。</small></span></label>
      <label class="field">欢迎语模板<textarea v-model="c.state.automation.welcomeTemplate" rows="4" maxlength="500" placeholder="欢迎 {{user}} 加入本群！发送 /帮助 可查看可用功能～"></textarea><small>支持 <code v-pre>{{user}}</code> 占位符，发送时会替换为成员昵称；最多 500 个字符。</small></label>
      <label class="toggle-row"><input v-model="c.state.automation.pokeEnabled" type="checkbox"><span><b>启用戳一戳回应</b><small>被群成员戳一戳时给出简短回应，不会主动戳人。</small></span></label>

      <div class="group-block">
        <div class="group-heading"><b>逐群欢迎开关</b><span>{{ welcomeCount }} / {{ groups.length }} 个群已开启</span></div>
        <p class="note">只在群聊白名单中的群显示。开关立即保存，不会影响其他群管设置。</p>
        <div v-for="group in groups" :key="group.id" class="group-row">
          <div><b class="group-id">群 {{ group.id }}</b><span class="group-status" :class="{ active: group.welcome !== false }">{{ group.welcome !== false ? '入群欢迎已开启' : '入群欢迎已关闭' }}</span></div>
          <button type="button" class="chat-switch" role="switch" :aria-checked="group.welcome !== false" :aria-label="`群 ${group.id} 入群欢迎开关`" :disabled="c.state.busy.automation" @click="c.toggleWelcomeGroup(group.id)"><span>{{ group.welcome !== false ? '已开启' : '已关闭' }}</span><i aria-hidden="true" /></button>
        </div>
        <p v-if="!groups.length" class="empty">白名单还没有群聊，请先在「群聊白名单」中添加并保存群号。</p>
      </div>
    </article>

    <article v-if="!c.state.role || c.state.role === 'owner'" class="card panel">
      <div class="panel-heading"><h3>好友与加群申请处理</h3><span class="subtle-tag">自动处理与提醒</span></div>
      <label class="toggle-row"><input v-model="c.state.automation.requestNotifyAdminEnabled" type="checkbox"><span><b>申请提醒管理员</b><small>收到好友申请或加群请求时，通过指定 QQ 通知管理员处理。</small></span></label>
      <div class="field-grid">
        <label class="field">接收提醒的 QQ<input v-model="c.state.automation.adminAlertQq" type="text" inputmode="numeric" maxlength="20" placeholder="填写管理员 QQ 号"><small>留空时不发送提醒；仅填写数字 QQ 号。</small></label>
        <label class="field">自动通过关键词<input v-model="c.state.automation.requestAutoApproveKeyword" type="text" maxlength="100" placeholder="例如：暗号或来源说明"><small>申请附言包含该关键词时自动通过；留空则全部需要人工处理。</small></label>
      </div>
    </article>

    <article class="card panel">
      <div class="panel-heading"><h3>群聊短时上下文窗口</h3><span class="subtle-tag">仅内存 · 不落盘</span></div>
      <label class="toggle-row"><input v-model="c.state.automation.groupContextWindowEnabled" type="checkbox"><span><b>启用短时上下文</b><small>在群聊中保留最近若干条消息，让回复更连贯；关闭后每条消息独立处理。</small></span></label>
      <label class="field narrow-field">保留消息条数<input v-model.number="c.state.automation.groupContextWindowSize" type="number" min="3" max="25" step="1" required :disabled="c.state.busy.automation"><small>可填 3–25 条，默认 12 条。</small></label>
      <p class="note">上下文只保存在进程内存中，最长保留 30 分钟，超过后自动丢弃；不会写入磁盘或聊天记录数据库。</p>
    </article>

    <article class="card panel">
      <div class="panel-heading"><h3>转发 / 文件 / 网页总结与语音 ASR</h3><span class="subtle-tag">多模态输入</span></div>
      <label class="toggle-row"><input v-model="c.state.automation.forwardReadingEnabled" type="checkbox"><span><b>读取聊天转发记录</b><small>解析合并转发中的文字内容，用于总结和问答。</small></span></label>
      <label class="toggle-row"><input v-model="c.state.automation.fileReadingEnabled" type="checkbox"><span><b>读取群文件</b><small>提取文本类文件内容作为回复依据。</small></span></label>
      <label class="toggle-row"><input v-model="c.state.automation.webSummaryEnabled" type="checkbox"><span><b>网页链接总结</b><small>抓取公开网页正文并生成摘要。</small></span></label>
      <label v-if="!c.state.role || c.state.role === 'owner'" class="toggle-row"><input v-model="c.state.automation.voiceTranscriptionEnabled" type="checkbox"><span><b>语音转写（ASR）</b><small>把群聊语音转成文字后再交给模型处理。</small></span></label>

      <div v-if="!c.state.role || c.state.role === 'owner'" class="asr-block">
        <div class="group-heading"><b>语音识别服务</b><span>留空则使用默认配置</span></div>
        <div class="field-grid">
          <label class="field">ASR 基础地址<input v-model="c.state.automation.asrUrl" type="url" maxlength="2048" placeholder="https://api.openai.com/v1" :disabled="c.state.busy.automation"><small>兼容 OpenAI 协议的基础地址（程序会自动拼接 <code>/audio/transcriptions</code>）。</small></label>
          <label class="field">ASR 密钥<input v-model="c.state.automation.asrApiKey" type="password" maxlength="2048" autocomplete="new-password" :placeholder="c.state.config.asrApiKeyConfigured ? '已配置密钥，留空保持不变' : '可选，留空时复用 OpenAI 密钥'" :disabled="c.state.busy.automation"><small>保存后不回显；留空不会覆盖已保存的密钥。</small></label>
          <label class="field">ASR 模型<input v-model="c.state.automation.asrModel" type="text" maxlength="200" placeholder="whisper-1" :disabled="c.state.busy.automation"><small>填写接口支持的语音识别模型名称。</small></label>
        </div>
      </div>
    </article>

    <div class="actions">
      <p>修改后点击保存生效；逐群欢迎开关会立即保存。</p>
      <button type="submit" class="primary" :disabled="c.state.busy.automation">{{ c.state.busy.automation ? '保存中…' : '保存设置' }}</button>
    </div>
  </form>
</template>

<style scoped>
.automation-settings { display:flex; flex-direction:column; gap:22px; }
.panel { padding:26px; }
.panel-heading { display:flex; align-items:center; justify-content:space-between; gap:12px; flex-wrap:wrap; margin-bottom:8px; }
.panel-heading h3 { font-size:16px; font-weight:600; margin:0; }
.note,.empty { color:var(--muted); font-size:12px; line-height:1.9; }
.note { margin:12px 0 0; }
.empty { margin:14px 0 0; }
.field { display:block; margin:18px 0 0; font-size:12px; }
.field small { display:block; margin-top:7px; color:var(--muted); font-size:11px; line-height:1.8; }
.field code { padding:1px 5px; border-radius:5px; background:var(--soft); font-size:11px; }
.field-grid { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:0 18px; margin-top:4px; }
.narrow-field { max-width:280px; }
.toggle-row { display:flex; align-items:flex-start; gap:12px; margin:0; padding:16px 0; border-bottom:1px solid var(--line); font-size:13px; }
.toggle-row:last-of-type { border-bottom:0; }
.toggle-row input { width:17px; height:17px; margin:2px 0 0; flex-shrink:0; accent-color:var(--green); }
.toggle-row span { min-width:0; }
.toggle-row b { display:block; font-size:13px; font-weight:550; }
.toggle-row small { display:block; margin-top:6px; color:var(--muted); font-size:11px; line-height:1.8; }
.group-block,.asr-block { margin-top:20px; padding-top:20px; border-top:1px solid var(--line); }
.group-heading { display:flex; align-items:center; justify-content:space-between; gap:12px; flex-wrap:wrap; }
.group-heading b { font-size:13px; font-weight:550; }
.group-heading span { color:var(--muted); font-size:11px; }
.group-row { display:flex; align-items:center; justify-content:space-between; gap:18px; padding:12px 0; border-bottom:1px solid var(--line); }
.group-row:last-of-type { border-bottom:0; }
.group-row>div { min-width:0; }
.group-id { display:block; font-size:13px; font-weight:550; font-variant-numeric:tabular-nums; }
.group-status { display:block; margin-top:5px; color:var(--muted); font-size:11px; }
.group-status.active { color:var(--green); }
.chat-switch { display:flex; align-items:center; gap:10px; flex-shrink:0; min-height:44px; padding:6px 0 6px 8px; background:transparent; border:0; border-radius:8px; color:var(--muted); font:inherit; font-size:11px; cursor:pointer; }
.chat-switch i { display:block; width:40px; height:24px; padding:3px; border-radius:20px; background:#d7ded6; }
.chat-switch i::after { content:''; display:block; width:18px; height:18px; border-radius:50%; background:white; box-shadow:0 1px 3px #0002; transition:transform .18s; }
.chat-switch[aria-checked=true] i { background:var(--green); }
.chat-switch[aria-checked=true] i::after { transform:translateX(16px); }
.chat-switch:focus-visible { outline:3px solid #83ac94; outline-offset:3px; }
.chat-switch:disabled { opacity:.6; cursor:wait; }
.actions { display:flex; align-items:center; justify-content:space-between; gap:18px; padding:18px 22px; border:1px solid var(--line); border-radius:12px; background:var(--soft); }
.actions p { margin:0; color:var(--muted); font-size:12px; line-height:1.8; }
.actions .primary { flex-shrink:0; min-height:44px; }
@media(max-width:650px) {
  .panel { padding:20px 16px; }
  .field-grid { grid-template-columns:minmax(0,1fr); }
  .narrow-field { max-width:none; }
  .toggle-row { gap:10px; }
  .group-heading { gap:6px; }
  .actions { flex-direction:column; align-items:stretch; gap:12px; padding:16px; }
  .actions .primary { width:100%; }
}
@media(prefers-reduced-motion:reduce) { .chat-switch i::after { transition:none; } }
</style>
