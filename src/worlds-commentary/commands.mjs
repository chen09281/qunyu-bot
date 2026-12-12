import { groupRule, privateAllowed, validGroupEvent, validPrivateEvent } from '../bot.mjs';
import { messageSegments } from '../images.mjs';
import { targetKeyForEvent } from './store.mjs';

function extractCommandInput(event, botId = '') {
  const segments = messageSegments(event?.message);
  const selfId = String(event?.self_id || botId || '').trim();
  const hasReply = segments.some(s => s?.type === 'reply');
  const atIds = segments
    .filter(s => s?.type === 'at')
    .map(s => String(s.data?.qq || '').trim())
    .filter(Boolean);

  if (selfId && !hasReply && atIds.some(qq => qq !== selfId && qq !== 'all')) {
    return { text: '', segments, mentionedTargets: [] };
  }

  const text = segments
    .filter(s => s?.type === 'text')
    .map(s => String(s.data?.text || ''))
    .join('')
    .trim();

  return { text, segments, mentionedTargets: atIds.filter(qq => qq !== selfId && qq !== 'all') };
}

function extractQqTarget(argText = '', segments = [], selfId = '') {
  const explicit = String(argText || '').match(/\d{5,20}/)?.[0];
  if (explicit) return explicit;
  for (const s of segments) {
    if (s?.type === 'at') {
      const qq = String(s.data?.qq || '').trim();
      if (qq && qq !== selfId && qq !== 'all' && /^\d{5,20}$/.test(qq)) return qq;
    }
  }
  return '';
}

function parseReplayTestArgs(rawArg = '') {
  let rest = String(rawArg || '').trim();
  let durationSeconds = 120;
  const durMatch = rest.match(/(?:^|\s)(\d{1,2})\s*(?:分钟|分|min|m)?$/i)
    || rest.match(/^(\d{1,2})\s*(?:分钟|分|min|m)(?:\s+(.*))?$/i);
  if (durMatch) {
    const mins = Math.max(1, Math.min(15, Number(durMatch[1])));
    durationSeconds = mins * 60;
    if (durMatch.length === 3 && durMatch[2] !== undefined) {
      rest = String(durMatch[2] || '').trim();
    } else {
      rest = rest.slice(0, durMatch.index).trim();
    }
  }
  return { query: rest, durationSeconds };
}

export function parseWorldsCommand(event, botId = '') {
  if (!event || (event.message_type !== 'group' && event.message_type !== 'private')) return null;
  const { text: rawText, segments } = extractCommandInput(event, botId);
  const selfId = String(event.self_id || botId || '').trim();

  if (!rawText) return null;

  const cmdMatch = rawText.match(/^[/#](?:解说|世界赛|worlds)(?:\s+([\s\S]*))?$/i);
  if (cmdMatch) {
    const rest = String(cmdMatch[1] || '').trim();
    if (!rest || /^(?:帮助|help|\?|？)$/i.test(rest)) {
      return { kind: 'help', natural: false };
    }
    if (/^(?:停|停止|关|关闭|stop|off)$/i.test(rest)) {
      return { kind: 'stop', natural: false };
    }
    if (/^(?:赛况|状态|战况|status|progress)$/i.test(rest)) {
      return { kind: 'status', natural: false };
    }
    const startMatch = rest.match(/^(?:开|开启|开始|直播|live)(?:\s+(.+))?$/i);
    if (startMatch) {
      return { kind: 'start', mode: 'live', query: String(startMatch[1] || '').trim(), durationSeconds: 0, natural: false };
    }
    const testMatch = rest.match(/^(?:测试|试测|test)(?:\s+([\s\S]+))?$/i);
    if (testMatch) {
      const { query, durationSeconds } = parseReplayTestArgs(testMatch[1] || '');
      return { kind: 'start', mode: 'replay', query, durationSeconds, natural: false };
    }
    const replayMatch = rest.match(/^(?:回放|试播|replay)(?:\s+(.+))?$/i);
    if (replayMatch) {
      return { kind: 'start', mode: 'replay', query: String(replayMatch[1] || '').trim(), durationSeconds: 0, natural: false };
    }
    const adminMatch = rest.match(/^(?:管理员|admin)(?:\s+([\s\S]+))?$/i);
    if (adminMatch) {
      const sub = String(adminMatch[1] || '').trim();
      if (!sub || /^(?:列表|list)$/i.test(sub)) {
        return { kind: 'admin_list', natural: false };
      }
      const addMatch = sub.match(/^(?:添加|加|add)\b(.*)$/i);
      if (addMatch) {
        return { kind: 'admin_add', qq: extractQqTarget(addMatch[1], segments, selfId), natural: false };
      }
      const delMatch = sub.match(/^(?:删除|移除|取消|del|delete|remove)\b(.*)$/i);
      if (delMatch) {
        return { kind: 'admin_remove', qq: extractQqTarget(delMatch[1], segments, selfId), natural: false };
      }
      return { kind: 'help', natural: false };
    }
    return { kind: 'help', natural: false };
  }

  const { text } = extractCommandInput(event, botId);
  if (!text || text.length > 28 || text.startsWith('/') || text.startsWith('#')) return null;

  if (/^(?:请|麻烦)?(?:开启|打开|开始)(?:一下)?(?:英雄联盟|lol|s赛|世界赛)?(?:实时|比赛)?解说(?:吧|啊|呀|了|！|!)?$/i.test(text)) {
    return { kind: 'start', mode: 'live', query: '', natural: true };
  }
  if (/^(?:请|麻烦)?(?:关闭|停止|关掉|停掉|结束)(?:一下)?(?:英雄联盟|lol|s赛|世界赛)?(?:实时|比赛)?解说(?:吧|啊|呀|了|！|!)?$/i.test(text)) {
    return { kind: 'stop', natural: true };
  }
  return null;
}

function helpText() {
  return [
    '【英雄联盟世界赛实时解说指令】',
    '管理员操作（指定解说管理员 QQ 或群主/群管理）：',
    '· /解说 开 [对阵或队伍名] —— 开启实时解说（未开赛则进入赛前守候），群聊自动解除 @ 限制',
    '· /解说 回放 [队伍名] —— 用已完成的世界赛真实遥测数据倍速试播',
    '· /解说 测试 [队伍名] [分钟] —— 启动限时回放测试（默认 2 分钟后自动结束，支持私聊）',
    '· /解说 停 —— 停止当前解说（群聊同时恢复需要 @ 我才回复）',
    '· /解说 管理员 添加 <QQ号> | 删除 <QQ号> | 列表 —— 管理解说管理员名单',
    '· 自然触发：管理员直接发「开启世界赛解说」/「停止解说」也可唤醒开关',
    '通用查询：',
    '· /解说 赛况 —— 查看当前比分、经济差、大小龙与最近播报',
    '· /解说 帮助 —— 显示本说明'
  ].join('\n');
}

/**
 * 群聊与白名单私聊世界赛解说指令及管理员自然语言唤醒控制器。
 */
export class WorldsCommentaryCommands {
  constructor({ store, service, bot, configStore } = {}) {
    this.store = store;
    this.service = service;
    this.bot = bot;
    this.configStore = configStore;
    this.seen = new Map();
    this.pending = Promise.resolve();
    this.closed = false;
  }

  close() {
    this.closed = true;
    this.seen.clear();
  }

  pruneSeen(now = Date.now()) {
    for (const [k, ts] of this.seen) {
      if (now - ts > 600_000) this.seen.delete(k);
    }
  }

  canUse(event) {
    const cfg = this.configStore?.config;
    if (!cfg || !cfg.enabled || !event) return false;
    if (event.message_type === 'private') {
      return validPrivateEvent(event) && privateAllowed(cfg, event.user_id);
    }
    if (!validGroupEvent(event)) return false;
    return groupRule(cfg, event.group_id).allowed;
  }

  async isAuthorizedAdmin(event) {
    if (this.store.isConfiguredAdmin(event.user_id)) return true;
    if (event.message_type === 'private') return false;
    const settings = this.store.getSettings();
    if (!settings.allowGroupAdmins) return false;

    const senderRole = String(event.sender?.role || '').toLowerCase();
    if (senderRole === 'owner' || senderRole === 'admin') return true;
    if (senderRole === 'member') return false;

    try {
      const member = await this.bot.onebot('get_group_member_info', {
        group_id: event.group_id,
        user_id: event.user_id,
        no_cache: true
      }, this.configStore.config, 5);
      return ['owner', 'admin'].includes(String(member?.role || '').toLowerCase());
    } catch {
      return false;
    }
  }

  async sendReply(event, text) {
    if (event?.message_type === 'private') {
      await this.bot.onebot('send_private_msg', {
        user_id: event.user_id,
        message: [{ type: 'text', data: { text } }]
      }, this.configStore.config, 10);
      return;
    }
    await this.bot.onebot('send_group_msg', {
      group_id: event.group_id,
      message: [{ type: 'text', data: { text } }]
    }, this.configStore.config, 10);
  }

  receive(event) {
    if (this.closed || !this.canUse(event)) return null;
    const parsed = parseWorldsCommand(event);
    if (!parsed) return null;

    const isPrivate = event.message_type === 'private';
    if (parsed.natural) {
      if (!this.store.getSettings().enabled) return null;
      const isListed = this.store.isConfiguredAdmin(event.user_id);
      if (isPrivate) {
        if (!isListed) return null;
      } else {
        const role = String(event.sender?.role || '').toLowerCase();
        if (!isListed && role === 'member') return null;
        if (!isListed && !this.store.getSettings().allowGroupAdmins) return null;
      }
    }

    const gid = targetKeyForEvent(event);
    if (!gid) return null;
    const key = `${event.self_id}:${gid}:${event.message_id}`;
    const now = Date.now();
    this.pruneSeen(now);
    if (this.seen.has(key)) return { ignored: 'duplicate_command' };
    this.seen.set(key, now);

    const logScope = isPrivate
      ? { source: 'worlds_commentary', messageType: 'private', user: String(event.user_id) }
      : { source: 'worlds_commentary', group: String(event.group_id) };
    const task = this.pending.then(() => this.handle(event, parsed)).catch(error => {
      this.bot?.log?.('error', `世界赛解说指令执行失败：${error.message}`, logScope);
    });
    this.pending = task;
    return task;
  }

  async handle(event, cmd) {
    if (this.closed) return { ignored: 'closing' };
    const cfg = this.configStore.config;
    const isPrivate = event.message_type === 'private';
    const gid = targetKeyForEvent(event);
    const settings = this.store.getSettings();

    if (cmd.kind === 'help') {
      await this.sendReply(event, helpText());
      return { handled: true, command: 'help' };
    }

    if (cmd.kind === 'status') {
      const overview = await this.service.getOverview().catch(() => null);
      await this.sendReply(event, this.service.buildMatchStatusText(gid, overview));
      return { handled: true, command: 'status' };
    }

    const authorized = await this.isAuthorizedAdmin(event);
    if (!authorized) {
      if (cmd.natural) return { ignored: 'not_admin' };
      const deniedMsg = isPrivate
        ? '当前仅限已列入「解说管理员名单」的 QQ 号在私聊操控开关。'
        : '当前仅限已设置的解说管理员（或本群群主/群管理）执行该操作。可通过后台或由管理员发送「/解说 管理员 添加 <QQ号>」授权。';
      await this.sendReply(event, deniedMsg);
      return { handled: true, denied: true };
    }

    if (cmd.kind === 'admin_list') {
      const list = this.store.getSettings().adminQqs;
      const msg = [
        `当前专属解说管理员（${list.length} 位）：${list.length ? list.join('、') : '暂未单独指定'}`,
        `兼认 QQ 群主/群管理员：${settings.allowGroupAdmins ? '已开启' : '已关闭'}`
      ].join('\n');
      await this.sendReply(event, msg);
      return { handled: true, command: 'admin_list' };
    }

    if (cmd.kind === 'admin_add') {
      if (!cmd.qq) {
        await this.sendReply(event, '请提供要添加的管理员 QQ 号，例如：/解说 管理员 添加 123456789');
        return { handled: true, command: 'admin_add' };
      }
      const next = this.store.addAdminQq(cmd.qq);
      await this.sendReply(event, `已添加世界赛解说管理员：${cmd.qq}（当前共 ${next.length} 位）。`);
      return { handled: true, command: 'admin_add' };
    }

    if (cmd.kind === 'admin_remove') {
      if (!cmd.qq) {
        await this.sendReply(event, '请提供要移除的管理员 QQ 号，例如：/解说 管理员 删除 123456789');
        return { handled: true, command: 'admin_remove' };
      }
      const next = this.store.removeAdminQq(cmd.qq);
      await this.sendReply(event, `已移除解说管理员：${cmd.qq}（当前剩余 ${next.length} 位）。`);
      return { handled: true, command: 'admin_remove' };
    }

    if (cmd.kind === 'stop') {
      const stopped = await this.service.stopSession(gid, { reason: 'manual', notifyGroup: false });
      const stoppedMsg = stopped
        ? (isPrivate
            ? `已停止世界赛私聊解说（${stopped.matchTitle || '当前赛事'}）。`
            : `已停止世界赛解说（${stopped.matchTitle || '当前赛事'}），本群已恢复需要 @ 我才回复。`)
        : (isPrivate ? '当前私聊没有进行中的世界赛解说。' : '本群当前没有进行中的世界赛解说。');
      await this.sendReply(event, stoppedMsg);
      return { handled: true, command: 'stop' };
    }

    if (cmd.kind === 'start') {
      if (!settings.enabled) {
        await this.sendReply(event, '世界赛解说插件目前处于关闭状态，请先在管理后台「插件 → 世界赛实时解说」打开总开关。');
        return { handled: true, command: 'start', disabled: true };
      }
      if (!isPrivate && !groupRule(cfg, gid).ds) {
        await this.sendReply(event, '当前群未开启模型回复权限，请先在白名单设置中打开该群的模型开关再开启解说。');
        return { handled: true, command: 'start', dsDisabled: true };
      }
      try {
        const actor = {
          userId: String(event.user_id || ''),
          userName: String(event.sender?.card || event.sender?.nickname || event.user_id || '')
        };
        const { session } = await this.service.startSession({
          groupId: gid,
          mode: cmd.mode,
          query: cmd.query,
          actor,
          durationSeconds: cmd.durationSeconds || 0
        });
        const interactionNote = isPrivate
          ? '私聊可直接随时发消息跟我聊这把赛况！'
          : settings.freeChatEnabled
            ? '本群已解除 @ 限制，大家可以直接聊天讨论比赛或接我话茬！'
            : '免 @ 互动当前关闭，群友仍需 @ 我提问。';
        const modeDesc = session.testDurationSeconds > 0
          ? `${session.testDurationSeconds} 秒回放测试模式（${session.matchTitle} 第 ${session.gameNumber} 局）`
          : session.mode === 'replay'
            ? `回放试播模式（${session.matchTitle} 第 ${session.gameNumber} 局）`
            : session.mode === 'waiting'
              ? `赛前自动守候模式（即将开赛：${session.matchTitle}）`
              : `实时解说模式（${session.matchTitle} 第 ${session.gameNumber} 局）`;
        const stopHint = session.testDurationSeconds > 0
          ? `测试将在 ${session.testDurationSeconds} 秒后自动结束，也可发「/解说 停」提前收工`
          : isPrivate ? '发送「/解说 停」可随时收工' : '发送「/解说 停」可随时收工并恢复 @ 限制';
        await this.sendReply(event, `已开启英雄联盟世界赛${modeDesc}！\n${interactionNote}\n（${stopHint}）`);
        if (session.mode === 'live' || session.mode === 'replay') {
          await this.service.pollGroup(gid, { force: true });
        }
        return { handled: true, command: 'start', sessionId: session.sessionId };
      } catch (error) {
        await this.sendReply(event, `未能开启世界赛解说：${error.message}`);
        return { handled: true, command: 'start', error: error.message };
      }
    }

    return null;
  }
}
