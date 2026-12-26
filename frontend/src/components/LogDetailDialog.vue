<script setup>
import TaskId from './TaskId.vue';
import { computed, inject, onMounted, ref } from 'vue';
import { consoleKey, logLabels } from '../composables/useConsole';
const c = inject(consoleKey), dialog = ref(null);
const detail = computed(() => c.state.logDetail);
const statuses = { skipped: '本次保持安静，未发送', generating: '正在生成回复', sending: '正在发送，等待确认', sent: '已发送到群聊', partial_sent: '部分内容已发送', send_uncertain: '发送结果未确认', send_failed: '发送失败或未确认',
  cancelled: '已取消后续处理', not_sent: '未调用模型，未发送回复', failed: '未生成可发送的回复', test_completed: '模型测试结果，未发送到群聊', not_applicable: '系统事件' };
const imageStatuses = { resolving: '正在读取图片', recognizing: '正在识别', completed: '识别完成', failed: '识别失败', cancelled: '已取消识别' };
const videoStatuses = { reading: '正在读取原视频', completed: '已抽样读取画面', metadata_only: '已读取文字资料，未取得画面', failed: '读取失败', cancelled: '已取消' };
const linkStages = { parsing: '读取作品与下载', waiting_send: '等待发送', card: '上传预览卡片', text: '发送文字', images: '上传原图', album: '上传合并转发', record: '上传语音试听', video: '上传视频', completed: '处理结束' };
const cacheSources = { miss: '本次解析', shared: '复用进行中的解析', hit: '命中缓存' };
const deliveryStages = { card: '预览卡片', album: '合并转发', images: '原图', record: '语音试听', video: '视频', text: '文字' };
const deliveryStatuses = { sending: '发送中', sent: '已发送', failed: '发送失败', uncertain: '结果未确认' };
const failureKinds = { media_transfer: '媒体传输失败', auth: '鉴权失败', timeout: '请求超时', rejected: '接口返回失败', unreachable: '无法连接 QQ' };
const hasSentPart = computed(() => detail.value?.deliveryParts?.some(part => part.status === 'sent'));
const cardTimedOut = computed(() => {
  const task = detail.value;
  const parts = task?.deliveryParts;
  return task?.source === 'social_link' && task.replyStatus === 'send_uncertain' && task.mediaCount > 0
    && parts?.length === 1 && parts[0].stage === 'card' && parts[0].status === 'uncertain' && parts[0].kind === 'timeout';
});
const cardTimedOutContinued = computed(() => {
  const task = detail.value;
  const parts = task?.deliveryParts;
  return task?.source === 'social_link' && parts?.length > 1
    && parts[0].stage === 'card' && parts[0].status === 'uncertain' && parts[0].kind === 'timeout';
});
const replyStatusText = computed(() => {
  const status = detail.value?.replyStatus;
  if (status === 'cancelled' && hasSentPart.value) return '已取消后续发送，部分内容已发';
  if (status === 'send_failed' && detail.value?.deliveryParts?.length) return '发送失败';
  return statuses[status] || '暂无发送状态';
});
function formatMs(value) { return value >= 1000 ? `${(value / 1000).toFixed(1)}s` : `${Math.round(value)}ms`; }
const documentStatuses = { drafting: '正在撰写文档', rendering: '正在排版导出', uploading: '正在上传群文件', sent: '群文件已上传',
  disabled: '文档生成已关闭', unsupported: '请求的文档格式尚不支持', not_created: '本轮仅文字回复，未生成文件', failed: '文档生成失败', upload_failed: '群文件上传失败或未确认', cancelled: '已取消' };
const imageSearchStatuses = { unsupported: '当前接口仅支持文字搜索', searching: '正在搜索', selecting: '正在选择相关图片', empty: '网页未提供图片', downloading: '正在下载图片',
  ready: '已下载，等待群聊发送确认', sent: '已发送图片', disabled: '联网搜索已关闭', not_found: '未找到合适图片', download_failed: '图片下载失败', failed: '搜索失败', cancelled: '已取消发图', send_failed: '发送失败或未确认' };
const noReply = computed(() => ({ generating: '正在等待模型生成回复…', sending: '正在等待发送结果…',
  cancelled: hasSentPart.value ? '已取消后续发送，已发出的内容见下方发送明细。' : '本次任务已取消。', partial_sent: '部分内容已发送，详见下方发送明细。', send_uncertain: '发送结果尚未确认，详见下方发送明细。', not_sent: '这条消息被规则忽略，没有生成或发送回复。',
  skipped: '模型判断本次不适合插话，没有发送消息。', failed: '本次调用失败，没有可显示的回复。', not_applicable: '这条系统事件没有群聊回复。' })[detail.value?.replyStatus] || '暂无回复内容');
function backdrop(event) {
  if (event.target !== dialog.value) return;
  const box = dialog.value.getBoundingClientRect();
  if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) c.closeLogDetail();
}
onMounted(() => dialog.value.showModal());
</script>

<template>
  <dialog ref="dialog" class="log-detail" aria-labelledby="log-detail-title" @cancel.prevent="c.closeLogDetail()" @click="backdrop">
    <header class="detail-header"><div><span class="eyebrow">MESSAGE DETAILS</span><h2 id="log-detail-title">事件详情</h2></div><button class="secondary close-detail" autofocus aria-label="关闭详情" @click="c.closeLogDetail()">关闭 ✕</button></header>
    <div class="detail-body" :aria-busy="c.state.logDetailLoading">
      <p v-if="c.state.logDetailLoading && !detail" class="empty" role="status">正在加载消息详情…</p>
      <div v-if="c.state.logDetailError" class="detail-error" role="alert"><p>{{ c.state.logDetailError }}</p><button class="secondary" :disabled="c.state.logDetailLoading" @click="c.loadLogDetail()">重新加载</button></div>
      <template v-if="detail">
        <div class="detail-event"><span class="log-badge" :class="detail.level">{{ logLabels[detail.level] }}</span><strong>{{ detail.message }}</strong></div>
        <p v-if="cardTimedOut" class="delivery-note">解析已完成。等待 QQ 确认预览卡片超时，任务已停止，未尝试发送后续媒体。</p>
        <p v-else-if="cardTimedOutContinued" class="delivery-note">等待 QQ 确认预览卡片超时（卡片可能已延迟送达），未重发卡片，已继续发送后续媒体。</p>
        <TaskId v-if="detail.id" :key="detail.id" :id="detail.id" />
        <dl class="detail-meta">
          <div><dt>时间</dt><dd>{{ new Date(detail.time).toLocaleString('zh-CN', { hour12: false }) }}</dd></div>
          <div><dt>会话</dt><dd>{{ detail.messageType === 'private' ? '私聊' : detail.group || (detail.source === 'model_test' ? '后台模型测试' : '—') }}</dd></div>
          <div><dt>发送者</dt><dd>{{ detail.userName ? `${detail.userName}（${detail.user}）` : detail.user || '—' }}</dd></div>
          <div><dt>模型</dt><dd>{{ detail.modelProfileName ? detail.modelProfileName + ' · ' : '' }}{{ detail.model || '—' }}{{ detail.provider ? '（' + detail.provider + '）' : '' }}</dd></div>
          <div v-if="detail.source === 'subscription'"><dt>订阅推送</dt><dd>{{ detail.subscriptionName || '—' }}</dd></div>
          <div v-if="detail.source === 'social_link'"><dt>链接解析</dt><dd>{{ detail.platform }}<template v-if="detail.mediaCount"> · {{ detail.mediaCount }} 个媒体</template><template v-if="detail.card !== undefined && !detail.deliveryParts?.length"> · {{ detail.card ? '已发解析卡片' : '未确认卡片发送成功' }}</template></dd></div>
          <div v-if="detail.linkStage"><dt>处理阶段</dt><dd>{{ linkStages[detail.linkStage] || detail.linkStage }}</dd></div>
          <div v-if="detail.source === 'social_link' && detail.cacheSource"><dt>解析来源</dt><dd>{{ cacheSources[detail.cacheSource] || detail.cacheSource }}</dd></div>
          <div v-if="detail.source === 'social_link' && detail.queueDuration != null"><dt>排队等待解析</dt><dd>{{ formatMs(detail.queueDuration) }}</dd></div>
          <div v-if="detail.source === 'social_link' && detail.parseDuration != null"><dt>{{ detail.cacheSource === 'hit' ? '读取缓存' : detail.cacheSource === 'shared' ? '等待共享解析' : '解析与下载' }}</dt><dd>{{ formatMs(detail.parseDuration) }}</dd></div>
          <div v-if="detail.source === 'social_link' && detail.cacheSource !== 'hit' && detail.cacheSource !== 'shared' && detail.parseTimings"><dt>解析明细</dt><dd><template v-if="detail.parseTimings.metaMs != null">作品信息 {{ formatMs(detail.parseTimings.metaMs) }}</template><template v-if="detail.parseTimings.videoWaitMs != null"> · 等待视频处理 {{ formatMs(detail.parseTimings.videoWaitMs) }}</template><template v-if="detail.parseTimings.downloadMs != null"> · 下载 {{ formatMs(detail.parseTimings.downloadMs) }}</template><template v-if="detail.parseTimings.muxMs != null"> · 合并音视频 {{ formatMs(detail.parseTimings.muxMs) }}</template><template v-if="detail.parseTimings.cardMs != null"> · 生成卡片 {{ formatMs(detail.parseTimings.cardMs) }}</template></dd></div>
          <div v-if="detail.source === 'social_link' && detail.sendQueueDuration != null"><dt>排队等待发送</dt><dd>{{ formatMs(detail.sendQueueDuration) }}</dd></div>
          <div v-if="detail.source === 'social_link' && detail.sendDuration != null"><dt>QQ 发送</dt><dd>{{ formatMs(detail.sendDuration) }}</dd></div>
          <div v-if="detail.imageSizes"><dt>图片尺寸</dt><dd>{{ detail.imageSizes }}</dd></div>
          <div v-if="detail.imageModelInputs != null"><dt>识图清晰度</dt><dd>原图与 {{ detail.imageDetailCrops || 0 }} 张无损细节切片 · 高精度输入<template v-if="detail.imagePreparationFallbacks"> · {{ detail.imagePreparationFallbacks }} 张仅传图片链接</template><template v-if="detail.imageDetailPartial"> · 部分细节未覆盖</template><template v-else-if="detail.imageDetailLimited"> · 大图切片数量已达上限</template></dd></div>
          <div v-if="detail.videoStatus"><dt>B 站内容分析</dt><dd>{{ videoStatuses[detail.videoStatus] || detail.videoStatus }} · {{ detail.videoCount }} 条<template v-if="detail.videoFrameCount"> · {{ detail.videoFrameCount }} 帧</template></dd></div>
          <div v-if="detail.documentStatus"><dt>文档生成</dt><dd>{{ documentStatuses[detail.documentStatus] || detail.documentStatus }}<template v-if="detail.documentCount"> · {{ detail.documentCount }} 份</template><template v-for="file in detail.documents || []" :key="file.name"><br>{{ file.name }}（{{ (file.bytes / 1024).toFixed(1) }} KiB）</template></dd></div>
          <div v-if="detail.imageStatus && detail.imageStatus !== 'none'"><dt>图片识别</dt><dd>{{ imageStatuses[detail.imageStatus] || detail.imageStatus }}<template v-if="detail.imageCount"> · {{ detail.imageCount }} 张{{ detail.imageSource === 'reply' ? '引用图片' : '图片' }}</template></dd></div>
          <div v-if="detail.imageSearchStatus"><dt>搜索发图</dt><dd>{{ imageSearchStatuses[detail.imageSearchStatus] || detail.imageSearchStatus }}<template v-if="detail.imagePagesFetched != null"> · 读取 {{ detail.imagePagesFetched }} 页</template><template v-if="detail.imageSearchAttempts > 1"> · 已补搜一次<template v-if="detail.imageRetryFailed">（补搜失败）</template></template><template v-if="detail.imageCandidates != null"> · {{ detail.imageCandidates }} 张候选图</template><template v-if="detail.replyImageCount"> · 发送 {{ detail.replyImageCount }} 张</template><template v-if="detail.replyImageFailures || detail.imageDownloadFailures"> · 下载失败 {{ (detail.replyImageFailures || 0) + (detail.imageDownloadFailures || 0) }} 张</template></dd></div>
          <div><dt>DS 调用</dt><dd>{{ typeof detail.deepseekCalled === 'boolean' ? detail.deepseekCalled ? '已调用' : '未调用' : '—' }}</dd></div>
          <div><dt>Tokens / 耗时</dt><dd>{{ typeof detail.deepseekCalled === 'boolean' ? detail.tokens ?? '未知' : '—' }} / {{ detail.duration != null ? `${(detail.duration / 1000).toFixed(1)}s` : ['generating', 'sending'].includes(detail.replyStatus) ? '进行中' : '—' }}</dd></div>
        </dl>
        <section class="message-section"><h3>收到的消息<span v-if="detail.user">群聊中的 @ 以文字显示</span></h3><pre v-if="detail.receivedMessage != null" class="message-content received">{{ detail.receivedMessage }}</pre><p v-else class="message-placeholder">这条系统事件没有群聊消息内容。</p><p v-if="detail.receivedTruncated" class="detail-note">消息过长，仅展示前 20,000 个字符。</p></section>
        <section class="message-section"><h3>机器人回复<span>{{ replyStatusText }}</span></h3><p v-if="detail.replyMessage && detail.replyMention" class="detail-note">@{{ detail.replyMention }}</p><pre v-if="detail.replyMessage" class="message-content reply">{{ detail.replyMessage }}</pre><p v-else class="message-placeholder">{{ noReply }}</p></section>
        <section v-if="detail.source === 'social_link' && detail.deliveryParts?.length" class="message-section"><h3>发送明细<span>每项以 QQ 返回结果为准</span></h3><ul class="delivery-list"><li v-for="(part, index) in detail.deliveryParts" :key="index"><strong>{{ deliveryStages[part.stage] || part.stage }}</strong><span>{{ deliveryStatuses[part.status] || part.status }}<template v-if="part.duration != null"> · {{ formatMs(part.duration) }}</template><template v-if="failureKinds[part.kind]"> · {{ failureKinds[part.kind] }}</template><template v-if="part.retcode != null"> · OneBot 返回码 {{ part.retcode }}</template></span></li></ul></section>
        <section v-if="c.state.role === 'owner' && detail.rootDiagnostics" class="message-section">
          <h3>详细诊断信息<span>仅主账户（Root）可见 · 已自动脱敏</span></h3>
          <pre class="message-content diag-content">{{ JSON.stringify(detail.rootDiagnostics, null, 2) }}</pre>
        </section>
        <p class="detail-note">可在运行日志中输入完整任务 ID 或前 8 位查询历史记录。</p>
      </template>
    </div>
  </dialog>
</template>

<style scoped>
.log-detail { width: min(760px, calc(100vw - 32px)); max-height: calc(100dvh - 48px); margin: auto; padding: 0; border: 1px solid var(--line); border-radius: 18px; color: var(--ink); background: var(--bg); box-shadow: 0 24px 90px #172d3b30; overflow: auto; }
.log-detail::backdrop { background: #1b302d66; backdrop-filter: blur(3px); }
.detail-header { position: sticky; top: 0; display: flex; justify-content: space-between; align-items: center; gap: 20px; padding: 24px 28px; background: var(--bg); border-bottom: 1px solid var(--line); }
.detail-header h2 { margin: 8px 0 0; font-size: 22px; font-weight: 600; }
.detail-header .eyebrow { font-size: 9px; }
.close-detail { white-space: nowrap; }
.detail-body { padding: 24px 28px 28px; }
.detail-event { display: flex; align-items: center; gap: 12px; overflow-wrap: anywhere; }
.delivery-note { margin: 10px 0 0; font-size: 12px; line-height: 1.7; }
.detail-event strong { font-size: 13px; font-weight: 550; }
.detail-meta { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 18px 28px; margin: 24px 0; }
.detail-meta dt { color: var(--muted); font-size: 10px; margin-bottom: 6px; }
.detail-meta dd { margin: 0; font-size: 12px; overflow-wrap: anywhere; }
.message-section { margin-top: 24px; }
.delivery-list { list-style: none; padding: 0; margin: 0; font-size: 12px; }
.delivery-list li { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 8px; padding: 10px 0; border-top: 1px solid var(--line); }
.delivery-list span { color: var(--muted); }
.message-section h3 { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; flex-wrap: wrap; font-size: 13px; font-weight: 550; margin: 0 0 12px; }
.message-section h3 span { color: var(--muted); font-size: 10px; font-weight: 400; }
.message-content { white-space: pre-wrap; overflow-wrap: anywhere; word-break: break-word; margin: 0; padding: 18px; border: 1px solid var(--line); border-radius: 10px; background: #fff; color: #304c3c; font: inherit; font-size: 13px; line-height: 1.9; }
.message-content.reply { background: #eef5ec; border-color: #dae8d7; }
.message-content.diag-content { background: #f8f9fb; border-color: #dde3ed; color: #2b3a4a; font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; font-size: 11.5px; line-height: 1.65; }
.message-placeholder { border: 1px dashed var(--line); border-radius: 10px; padding: 20px; margin: 0; color: var(--muted); font-size: 12px; line-height: 1.8; }
.detail-note { color: var(--muted); font-size: 10px; line-height: 1.8; margin: 12px 0; }
.detail-body > .detail-note:last-child { margin: 24px 0 0; }
.detail-error { color: var(--red); font-size: 12px; margin-bottom: 20px; }
@media (max-width: 650px) { .detail-header { padding: 18px; } .detail-body { padding: 18px; } .detail-meta { gap: 16px; } .message-content { padding: 14px; font-size: 12px; } }
@media (max-width: 650px) {
  .log-detail { width: calc(100vw - 20px); max-height: calc(100dvh - 24px - env(safe-area-inset-top) - env(safe-area-inset-bottom)); }
  .detail-header { position: sticky; top: 0; z-index: 1; background: white; }
  .detail-meta { grid-template-columns: minmax(0, 1fr); }.detail-event { flex-wrap: wrap; }
  .message-content { font-size: 14px; }.detail-meta dd { overflow-wrap: anywhere; }
}
</style>
