import { onebotFailureInfo, onebotRequestError } from './onebot-errors.mjs';

const stageLabels = { card: '解析卡片', text: '文字', images: '原图', album: '合并转发', video: '视频' };
const textMessage = text => [{ type: 'text', data: { text } }];
const fileMessage = (type, file) => [{ type, data: { file } }];

// Build the outcome from the actual receipts, including partial and uncertain sends.
export async function deliverLink({ event, result, text, details, allowed, onebot, onVideo }) {
  const { group_id, self_id } = event;
  const parts = details.deliveryParts;
  async function send(stage, message) {
    if (!allowed()) throw Object.assign(new Error('已取消后续发送'), { cancelled: true });
    const part = { stage, status: 'sending' };
    parts.push(part);
    details.linkStage = stage;
    const start = Date.now();
    try {
      if (stage === 'album') await onebot('send_group_forward_msg', { group_id, messages: message }, 120);
      else await onebot('send_group_msg', { group_id, message }, stage === 'text' ? 10 : 120);
      part.status = 'sent';
    } catch (error) {
      const failure = onebotFailureInfo(error?.code === 'ONEBOT_FAILURE' ? error : onebotRequestError(error));
      Object.assign(part, failure, { status: ['unknown_result', 'timeout'].includes(failure.kind) ? 'uncertain' : 'failed' });
      throw error;
    } finally {
      part.duration = Date.now() - start;
    }
  }

  if (result.card) {
    try {
      await send('card', fileMessage('image', result.card.file));
      details.card = true;
    } catch (error) {
      details.card = false;
      const last = parts.at(-1);
      if (error.cancelled || error.qqSessionInvalid || !['media_transfer', 'rejected'].includes(last?.kind)) throw error;
    }
  }
  const images = result.media.filter(item => item.type === 'image');
  const album = images.length > 1;
  if (album) details.mediaSendMode = 'forward';
  if (!album && !details.card) await send('text', textMessage(text));

  const sendMedia = async (stage, message) => {
    try {
      await send(stage, message);
      if (stage === 'video') onVideo();
    } catch (error) {
      if (error.cancelled || error.qqSessionInvalid || onebotFailureInfo(error).kind !== 'media_transfer') throw error;
      // The summary is inside the rejected forward only when no preview was delivered.
      const prefix = stage === 'album' && !details.card ? text + '\n\n' : '';
      await send('text', textMessage(prefix + '（' + stageLabels[stage] + '发送失败，请通过原链接查看）'));
    }
  };
  if (album) {
    const node = content => ({ type: 'node', data: { user_id: String(self_id), nickname: 'bot', content } });
    const messages = images.map(item => node(fileMessage('image', item.file)));
    if (!details.card) messages.unshift(node(textMessage(text)));
    await sendMedia('album', messages);
  }
  for (const item of result.media) {
    if (album && item.type === 'image') continue;
    await sendMedia(item.type === 'video' ? 'video' : 'images', fileMessage(item.type, item.file));
  }
}

export function deliveryOutcome(details) {
  const parts = details.deliveryParts;
  const confirmed = parts.filter(part => part.status === 'sent');
  const failures = parts.filter(part => part.status !== 'sent');
  const labels = list => [...new Set(list.map(part => stageLabels[part.stage]))].join('、');
  if (failures.length) {
    const problems = failures.map(part => {
      const reason = part.kind === 'timeout' ? '请求超时' : part.kind === 'media_transfer' ? '媒体传输失败'
        : part.kind === 'auth' ? '鉴权失败' : part.kind === 'unreachable' ? '连接不可用' : '';
      const code = part.retcode == null ? '' : '（' + part.retcode + '）';
      return 'QQ ' + stageLabels[part.stage] + (part.status === 'uncertain' ? '结果未确认' : '发送失败') + code + (reason ? '，' + reason : '');
    });
    const replyStatus = confirmed.length ? 'partial_sent' : failures.some(p => p.status === 'uncertain') ? 'send_uncertain' : 'send_failed';
    const message = (confirmed.length ? labels(confirmed) + '已发送，' : '') + problems.join('，');
    return { replyStatus, level: confirmed.length ? 'warn' : 'error', message };
  }
  const video = confirmed.some(part => part.stage === 'video');
  const album = confirmed.some(part => part.stage === 'album');
  const summary = album ? '图集已合并发送（' + details.imageCount + ' 张）' + (video ? '，视频已单独发送' : '')
    : video ? '视频已下载并发送' : details.videoAllowed ? '链接已解析' : '链接已解析（该群未开启视频解析，仅发送图文）';
  return { replyStatus: 'sent', level: 'success', message: details.platform + summary + (details.card ? '，已附解析卡片' : '') };
}
