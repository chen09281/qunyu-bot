import { groupRule, privateAllowed } from '../bot.mjs';
import { extractCommandText } from '../images.mjs';
import { onebotFailureInfo } from '../onebot-errors.mjs';
import { games, gameInfo } from '../subscriptions/games.mjs';

const qq = value => /^\d{5,20}$/.test(String(value));

function parseGameCalendarInternal(event) {
  const extracted = extractCommandText(event?.message, event?.self_id, { allowMedia: false, allowAtOther: false });
  if (!extracted) return null;
  // Require / or # prefix for high-collision bare words (活动/日历/卡池), keep bare support for explicit terms.
  const match = /^(?:[/#](兑换码|礼包码|活动日历|日历|活动|卡池)|(兑换码|礼包码|活动日历))(?=$|\s)([\s\S]*)$/.exec(extracted.text);
  if (!match) return null;
  const prefixed = Boolean(match[1]);
  const keyword = match[1] || match[2];
  const arg = (match[3] || '').trim();
  if (arg === '帮助' || arg.toLowerCase() === 'help') return { mode: 'help', keyword, arg: '', prefixed };
  const mode = ['兑换码', '礼包码'].includes(keyword) ? 'codes' : 'calendar';
  return { mode, keyword, arg, prefixed };
}

export function gameCalendarCommand(event) {
  const parsed = parseGameCalendarInternal(event);
  if (!parsed) return null;
  const { mode, keyword, arg } = parsed;
  return { mode, keyword, arg };
}

export class GameCalendarCommands {
  constructor(store, service, { onebot, log = () => {}, now = Date.now } = {}) {
    Object.assign(this, { store, service, onebot, log, now });
    this.jobs = new Set();
    this.active = new Set();
    this.seen = new Map();
    this.cooldowns = new Map();
    this.controllers = new Set();
    this.closed = false;
  }
  canSend(event, { requireEnabled = true } = {}) {
    if (this.closed || !this.store.config.enabled) return false;
    if (requireEnabled && this.service.state.settings.enabled === false) return false;
    return event.message_type === 'group'
      ? groupRule(this.store.config, event.group_id).allowed
      : privateAllowed(this.store.config, event.user_id);
  }
  async replyText(event, text, { requireEnabled = true } = {}) {
    if (!this.canSend(event, { requireEnabled })) return;
    const group = event.message_type === 'group';
    await this.onebot(group ? 'send_group_msg' : 'send_private_msg', {
      ...(group ? { group_id: event.group_id } : { user_id: event.user_id }),
      message: [...(group ? [{ type: 'at', data: { qq: String(event.user_id) } }] : []), { type: 'text', data: { text: group ? ` ${text}` : text } }]
    }, this.store.config, 30);
  }
  async replyImage(event, file) {
    if (!this.canSend(event)) return;
    const group = event.message_type === 'group';
    await this.onebot(group ? 'send_group_msg' : 'send_private_msg', {
      ...(group ? { group_id: event.group_id } : { user_id: event.user_id }),
      message: [{ type: 'image', data: { file } }]
    }, this.store.config, 120);
  }
  receive(event) {
    const parsed = parseGameCalendarInternal(event);
    if (!parsed) return null;
    const group = event.message_type === 'group', config = this.store.config;
    if (event.post_type !== 'message' || !['group', 'private'].includes(event.message_type) || !qq(event.self_id) || !qq(event.user_id)
      || String(event.user_id) === String(event.self_id) || event.message_id == null
      || (group && !qq(event.group_id)) || !this.canSend(event, { requireEnabled: false })) {
      return { ignored: 'game_calendar_unauthorized' };
    }
    const pluginEnabled = this.service.state.settings.enabled !== false;
    if (!pluginEnabled && !parsed.prefixed) return null;
    const now = this.now(), scopeKey = group ? `group:${event.group_id}` : `private:${event.user_id}`;
    const key = group ? `${event.group_id}:${event.user_id}` : scopeKey;
    const id = `${event.self_id}:${scopeKey}:${event.message_id}`;
    for (const map of [this.seen, this.cooldowns]) for (const [k, at] of map) if (now - at > 600000) map.delete(k);
    if (this.seen.has(id)) return { ignored: 'duplicate' };
    if (this.active.has(key) || this.active.size >= 3 || (this.cooldowns.has(key) && now - this.cooldowns.get(key) < 2000)) {
      return { ignored: 'game_calendar_busy' };
    }
    this.seen.set(id, now);
    this.cooldowns.set(key, now);
    this.active.add(key);
    const job = (!pluginEnabled
      ? this.replyText(event, '游戏兑换码与日历插件当前已在后台关闭。', { requireEnabled: false })
      : this.handle(event, parsed))
      .catch(async error => {
        this.log('warn', `游戏日历／兑换码指令处理失败：${error.message}`, { source: 'game_calendar' });
        if (error?.qqSessionInvalid || onebotFailureInfo(error).kind === 'auth') return;
        await this.replyText(event, '游戏日历查询暂时失败，请稍后重试。', { requireEnabled: false }).catch(() => {});
      })
      .finally(() => { this.active.delete(key); this.jobs.delete(job); });
    this.jobs.add(job);
    return { accepted: true, plugin: 'game-calendar', ...(pluginEnabled ? {} : { disabledNotice: true }) };
  }
  async handle(event, { mode, arg }) {
    if (mode === 'help') {
      const names = games.map(g => `${g.name}（${g.aliases[0]}）`).join('、');
      return this.replyText(event, [
        '游戏兑换码与活动日历指令：',
        '• /兑换码 — 查看全部启用游戏的有效兑换码卡片',
        '• /兑换码 鸣潮 — 查看指定游戏的兑换码',
        '• /日历 或 /活动 — 查看各游戏当前活动与卡池倒计时卡片',
        '• /日历 绝区零 — 查看指定游戏的活动日历',
        `支持游戏：${names}`
      ].join('\n'));
    }
    let gameFilter = '';
    if (arg) {
      const matched = gameInfo(arg);
      if (!matched) {
        return this.replyText(event, `未识别游戏「${arg.slice(0, 20)}」。支持：${games.map(g => g.name).join('、')}。\n示例：「/兑换码 鸣潮」「/日历 zzz」`);
      }
      gameFilter = matched.id;
    }
    const view = this.service.buildView(mode, gameFilter);
    const controller = new AbortController();
    this.controllers.add(controller);
    try {
      if (this.service.state.settings.renderCard !== false) {
        try {
          const rendered = await this.service.renderCardImage(view, { signal: controller.signal });
          if (!this.canSend(event)) return;
          await this.replyImage(event, rendered.file);
          this.log('success', `已发送${view.title}卡片`, {
            ...(event.message_type === 'group' ? { group: String(event.group_id) } : { messageType: 'private', user: String(event.user_id) }),
            source: 'game_calendar',
            deepseekCalled: false,
            promptTokens: 0,
            completionTokens: 0,
            tokens: 0
          });
          return;
        } catch {
          // Fall back to plain text when Pillow or card upload fails
        }
      }
      await this.replyText(event, view.text);
      this.log('success', `已发送${view.title}`, {
        ...(event.message_type === 'group' ? { group: String(event.group_id) } : { messageType: 'private', user: String(event.user_id) }),
        source: 'game_calendar',
        deepseekCalled: false,
        promptTokens: 0,
        completionTokens: 0,
        tokens: 0
      });
    } finally {
      this.controllers.delete(controller);
    }
  }
  close() {
    this.closed = true;
    for (const controller of this.controllers) controller.abort();
  }
}
