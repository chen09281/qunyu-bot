const WINDOW_MS = 2 * 60 * 1000;
const MAX_LINES = 20;
const TITLE = '最近两分钟 Bot 运行日志';
const BEIJING = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
});

function localTime(ms) {
  const parts = Object.fromEntries(BEIJING.formatToParts(ms).map(({ type, value }) => [type, value]));
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}`;
}

function timeValue(value) {
  if (typeof value === 'number') return new Date(value).getTime();
  if (typeof value === 'string') return Date.parse(value);
  return NaN;
}

// These descriptions are written here, never copied from a log message. Log text can
// contain upstream responses, chat content, credentials, URLs, and account numbers.
function diagnostic(entry) {
  const message = typeof entry?.message === 'string' ? entry.message : '';
  if (entry?.source === 'napcat_offline' && message.startsWith('收到 NapCat 实时离线事件：')) {
    if (/登录(?:态)?已失效|登录凭据失效/.test(message)) return 'NapCat 上报 QQ 登录会话已失效';
    return 'NapCat 上报 QQ 离线事件';
  }
  if (message.startsWith('检测到 QQ 登录凭据失效（')) return 'QQ 登录凭据失效，需检查登录状态';
  if (message.startsWith('检测到 QQ 发送连接异常（')) return 'QQ 发送连接异常（1006514）';
  if (message.startsWith('OneBot 反向 WebSocket 已建立连接')) return 'OneBot 消息链路已连接';
  if (message.startsWith('OneBot 反向 WebSocket 连接已断开（')) return 'OneBot 消息链路已断开';
  if (message === 'OneBot 反向 WebSocket 心跳超时，主动断开死链') return 'OneBot 消息链路心跳超时';
  if (message === '正在重启 NapCat 登录服务（保留现有会话缓存）') return 'NapCat 登录服务开始重启';
  if (message === '检测到服务端吊销型下线或风控安全验证，跳过自动重登并触发熔断以保护账号') return 'QQ 登录需要人工验证，自动重登已停止';
  if (message.startsWith('检测到 QQ 离线，启动受控自动恢复（')) return 'QQ 自动恢复已开始';
  if (message.startsWith('QQ 受控自动恢复成功并已验证 OneBot 在线（')) return 'QQ 自动恢复已验证在线';
  if (message === '自动恢复过程中触发风控验证或登录态失效，立即熔断并转人工扫码') return 'QQ 自动恢复停止，需人工扫码';
  if (message.startsWith('自动快速登录后 ') && message.includes('已触发熔断转人工扫码')) return 'QQ 快速登录未通过验证，需人工扫码';
  if (message === '机器人已暂停，取消排队任务') return 'Bot 已暂停';
  if (message === '聊天记录保存失败，请检查数据目录与磁盘空间') return 'Bot 聊天记录保存失败';
  if (message.startsWith('API 故障，切换备用模型 ') && entry?.source === 'model_fallback') return '模型接口故障，已切换备用模型';
  if (entry?.level === 'error') return 'Bot 出现未分类错误，详情已省略';
  if (entry?.level === 'warn') return 'Bot 出现未分类警告，详情已省略';
  return null;
}

/** Extract a bounded, non-sensitive diagnostic timeline from Bot.logs. */
export function buildOfflineLogExcerpt(logs, endMs) {
  const end = timeValue(endMs);
  const start = end - WINDOW_MS;
  if (!Number.isFinite(timeValue(start))) return { title: TITLE, window: '时间未知', lines: [] };
  const window = `${localTime(start)} 至 ${localTime(end)}（北京时间）`;
  if (!Array.isArray(logs)) return { title: TITLE, window, lines: [] };

  const items = [];
  for (const [position, entry] of logs.entries()) {
    if (!entry || typeof entry !== 'object') continue;
    const at = timeValue(entry.time);
    if (!Number.isFinite(at) || at < start || at > end) continue;
    const description = diagnostic(entry);
    if (!description) continue;
    items.push({ at, position, description });
  }
  // Bot.logs prepends new entries, including events recorded in the same millisecond.
  items.sort((a, b) => a.at - b.at || b.position - a.position);
  return {
    title: TITLE,
    window,
    lines: items.slice(-MAX_LINES).map(item => `${localTime(item.at).slice(11)} ${item.description}`)
  };
}
