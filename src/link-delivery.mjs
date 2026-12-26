import { onebotFailureInfo, onebotRequestError } from './onebot-errors.mjs';

const stageLabels = { card: '解析卡片', text: '文字', images: '原图', album: '合并转发', record: '语音试听', video: '视频' };
const textMessage = text => [{ type: 'text', data: { text } }];
const fileMessage = (type, file) => [{ type, data: { file } }];

// Build the outcome from the actual receipts, including partial and uncertain sends.
export async function deliverLink({ event, result, text, details, allowed, onebot, onVideo, scheduleSend }) {
  const { group_id, self_id } = event;
  const parts = details.deliveryParts;
  const runScheduled = scheduleSend
    ? (stage, fn) => scheduleSend({ stage, group: `${self_id}:${group_id}`, allowed }, fn)
    : (_stage, fn) => fn();
  async function send(stage, message) {
    if (!allowed()) throw Object.assign(new Error('已取消后续发送'), { cancelled: true });
    let part;
    const queuedAt = Date.now();
    await runScheduled(stage, async () => {
      const waitMs = Date.now() - queuedAt;
      details.sendQueueDuration = (details.sendQueueDuration || 0) + waitMs;
      if (!allowed()) throw Object.assign(new Error('已取消后续发送'), { cancelled: true });
      part = { stage, status: 'sending', queueDuration: waitMs };
      parts.push(part);
      details.linkStage = stage;
      const start = Date.now();
      try {
        const receipt = stage === 'album'
          ? await onebot('send_group_forward_msg', { group_id, messages: message }, 120)
          : await onebot('send_group_msg', { group_id, message }, stage === 'text' ? 10 : 120);
        part.status = 'sent';
        if (receipt?.message_id != null && String(receipt.message_id).trim()) {
          part.messageId = String(receipt.message_id);
        }
      } catch (error) {
        if (error?.cancelled || error?.accountChanged) {
          part.status = 'cancelled';
          throw error;
        }
        const failure = onebotFailureInfo(error?.code === 'ONEBOT_FAILURE' ? error : onebotRequestError(error));
        Object.assign(part, failure, { status: ['unknown_result', 'timeout'].includes(failure.kind) ? 'uncertain' : 'failed' });
        throw error;
      } finally {
        part.duration = Date.now() - start;
      }
    });
  }

  let cardUncertain = false;
  if (result.card) {
    try {
      await send('card', fileMessage('image', result.card.file));
      details.card = true;
    } catch (error) {
      details.card = false;
      const last = parts.at(-1);
      if (error.cancelled || error.accountChanged || error.qqSessionInvalid) throw error;
      if (['timeout', 'unknown_result'].includes(last?.kind)) {
        // 卡片可能已在 QQ 端延迟送达：绝不重发卡片或降级补发纯文本，但继续发送尚未发送的视频/图集/语音。
        cardUncertain = true;
        if (!result.media.length) return;
      } else if (!['media_transfer', 'rejected'].includes(last?.kind)) {
        throw error;
      }
    }
  }
  const images = result.media.filter(item => item.type === 'image');
  const album = images.length > 1;
  if (album) details.mediaSendMode = 'forward';
  if (!album && !details.card && !cardUncertain) await send('text', textMessage(text));

  const sendMedia = async (stage, message) => {
    try {
      await send(stage, message);
      if (stage === 'video') onVideo();
    } catch (error) {
      if (error.cancelled || error.accountChanged || error.qqSessionInvalid || onebotFailureInfo(error).kind !== 'media_transfer') throw error;
      // The summary is inside the rejected forward only when no preview was delivered.
      const prefix = stage === 'album' && !details.card && !cardUncertain ? text + '\n\n' : '';
      await send('text', textMessage(prefix + '（' + stageLabels[stage] + '发送失败，请通过原链接查看）'));
    }
  };
  if (album) {
    const node = content => ({ type: 'node', data: { user_id: String(self_id), nickname: 'bot', content } });
    const messages = images.map(item => node(fileMessage('image', item.file)));
    if (!details.card && !cardUncertain) messages.unshift(node(textMessage(text)));
    await sendMedia('album', messages);
  }
  for (const item of result.media) {
    if (album && item.type === 'image') continue;
    const stage = item.type === 'video' ? 'video' : item.type === 'record' ? 'record' : 'images';
    await sendMedia(stage, fileMessage(item.type, item.file));
  }
}

export function deliveryOutcome(details) {
  const parts = details.deliveryParts;
  const confirmed = parts.filter(part => part.status === 'sent');
  const failures = parts.filter(part => part.status !== 'sent' && part.status !== 'cancelled');
  const labels = list => [...new Set(list.map(part => stageLabels[part.stage]))].join('、');
  if (failures.length) {
    const problems = failures.map(part => {
      const reason = part.missingReceipt ? '未返回有效消息回执'
        : part.kind === 'timeout' ? '请求超时'
        : part.kind === 'media_transfer' ? '媒体传输失败'
        : part.kind === 'auth' ? '鉴权失败'
        : part.kind === 'unreachable' ? '连接不可用' : '';
      const code = part.retcode == null ? '' : '（' + part.retcode + '）';
      return 'QQ ' + stageLabels[part.stage] + (part.status === 'uncertain' ? '结果未确认' : '发送失败') + code + (reason ? '，' + reason : '');
    });
    const replyStatus = confirmed.length ? 'partial_sent' : failures.some(p => p.status === 'uncertain') ? 'send_uncertain' : 'send_failed';
    const message = (confirmed.length ? labels(confirmed) + '已发送，' : '') + problems.join('，');
    return { replyStatus, level: confirmed.length ? 'warn' : 'error', message };
  }
  const video = confirmed.some(part => part.stage === 'video');
  const record = confirmed.some(part => part.stage === 'record');
  const album = confirmed.some(part => part.stage === 'album');
  const isNeteaseAudioOrText = details.parseTimings?.mode?.startsWith('netease_') && details.parseTimings.mode !== 'netease_mv';
  const summary = album ? '图集已合并发送（' + details.imageCount + ' 张）' + (video ? '，视频已单独发送' : '')
    : video ? '视频已下载并发送' : record ? '已发送解析与语音试听' : (details.videoAllowed || isNeteaseAudioOrText) ? '链接已解析' : '链接已解析（该群未开启视频解析，仅发送图文）';
  return { replyStatus: 'sent', level: 'success', message: details.platform + summary + (details.card ? '，已附解析卡片' : '') };
}
