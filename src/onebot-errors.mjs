const SEND_RECEIPT_ACTIONS = new Set([
  'send_msg',
  'send_group_msg',
  'send_private_msg',
  'send_group_forward_msg',
  'send_private_forward_msg',
  'send_forward_msg'
]);

const validRetcode = value => {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  if (typeof value === 'string' && !/^-?\d+$/.test(value.trim())) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : null;
};

export function isValidMessageId(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value !== 0;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return Boolean(trimmed) && trimmed !== '0';
  }
  return false;
}

export function isSendReceiptAction(action) {
  return SEND_RECEIPT_ACTIONS.has(String(action || ''));
}

export function hasValidMessageReceipt(action, data) {
  if (!isSendReceiptAction(action)) return true;
  return Boolean(data && typeof data === 'object' && isValidMessageId(data.message_id));
}

const makeError = (kind, retcode = null, extra = {}) => Object.assign(
  new Error(extra.missingReceipt
    ? `OneBot 发送未返回有效消息回执（${retcode ?? '未知代码'}）`
    : `OneBot 调用失败（${retcode ?? '未知代码'}）`),
  { code: 'ONEBOT_FAILURE', errorKind: kind, retcode, ...extra }
);

export function onebotResponseError(data) {
  const retcode = validRetcode(data?.retcode);
  if (data?.missingReceipt) return makeError('unknown_result', retcode, { missingReceipt: true });
  const detail = [data?.message, data?.wording, data?.data?.message, data?.data?.wording].filter(value => typeof value === 'string').join(' ');
  const auth = /\bw21\b|身份验证|登录失败|未登录|鉴权失败|认证失败|authentication failed|unauthorized|not logged in/i.test(detail);
  const qqAuthInvalid = /\bw21\b|身份验证|重新登录|登录失败|未登录|登录已失效|账号离线|已下线|已掉线|\bkicked\b|\boffline\b|not logged in|not online/i.test(detail);
  const networkLost = retcode === 1006514 || /\b1006514\b|网络连接异常|网络异常|连接已断开/i.test(detail);
  const timeout = /\btimeout\b|\btimed out\b|请求超时|发送超时/i.test(detail);
  const media = /rich media transfer failed|媒体传输失败/i.test(detail);
  // NapCat already has a forward resource ID but did not return a sent message.
  // Never expose the resource ID or treat the missing receipt as a safe retry.
  const forwardUnconfirmed = /发送转发消息[（(]\s*res_id\s*[:：].*失败/i.test(detail);
  const extra = qqAuthInvalid && (auth || /账号离线|已下线|已掉线|\bkicked\b|\boffline\b|not online/i.test(detail))
    ? { qqAuthInvalid: true, qqSessionInvalid: true, qqSessionReason: 'auth' }
    : !auth && !media && data?.status !== 'async' && networkLost
      ? { qqSessionInvalid: true, qqSessionReason: 'network' }
      : {};
  return makeError(
    auth ? 'auth' : timeout ? 'timeout' : data?.status === 'async' || forwardUnconfirmed ? 'unknown_result' : media ? 'media_transfer' : 'rejected',
    retcode,
    extra
  );
}

export function onebotRequestError(error) {
  if (error?.transportUnavailable === true) return makeError('unreachable');
  const message = String(error?.message || '');
  const status = /^上游 HTTP (\d{3})$/.exec(message)?.[1];
  const kind = ['AbortError', 'TimeoutError'].includes(error?.name) || error?.code === 'ETIMEDOUT' || message === '上游请求超时' ? 'timeout'
    : status === '401' || status === '403' ? 'auth'
      : 'unknown_result';
  return makeError(kind);
}

export function onebotFailureInfo(error) {
  const kinds = new Set(['media_transfer', 'auth', 'timeout', 'unknown_result', 'rejected', 'unreachable']);
  return {
    kind: error?.code === 'ONEBOT_FAILURE' && kinds.has(error.errorKind) ? error.errorKind : 'unknown_result',
    retcode: error?.code === 'ONEBOT_FAILURE' ? validRetcode(error.retcode) : null,
    ...(error?.missingReceipt ? { missingReceipt: true } : {})
  };
}
