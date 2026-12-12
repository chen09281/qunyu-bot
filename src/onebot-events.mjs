// OneBot notice / request 事件处理：入群欢迎、戳一戳、好友与群申请。
// 事件同步校验并返回结果，实际发送消息放到 this.jobs 中异步执行。

const QQ_PATTERN = /^\d{5,20}$/;
const WELCOME_COOLDOWN_MS = 60_000;
const POKE_COOLDOWN_MS = 15_000;
const SEEN_TTL_MS = 600_000;
const MAX_PENDING_JOBS = 32;
const DEFAULT_WELCOME_TEMPLATE = '欢迎 {{user}} 加入本群！发送 /帮助 可查看可用功能～';
const POKE_REACTIONS = Object.freeze([
  '干嘛戳我啦～',
  '哎呀，被戳到了！',
  '再戳就要生气啦（假装）',
  '戳戳戳，戳我做什么呀？',
  '哼哼，戳我一下我就出现啦。',
]);

const groupId = event => String(event?.group_id ?? '');
const userIdOf = event => String(event?.user_id ?? '');

function allowedGroupEntry(config, group) {
  const id = String(group);
  for (const item of Array.isArray(config?.allowedGroups) ? config.allowedGroups : []) {
    if (typeof item === 'string') {
      if (item === id) return { allowed: true, welcome: true };
      continue;
    }
    if (item && String(item.id) === id) return { allowed: true, welcome: item.welcome !== false };
  }
  return { allowed: false, welcome: false };
}

const privateAllowed = (config, user) =>
  Array.isArray(config?.allowedPrivateUsers) && config.allowedPrivateUsers.includes(String(user));

export function sanitizeComment(value, limit = 200) {
  return String(value ?? '')
    .replace(/\[CQ:[^\]]*\]/gi, '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, limit);
}

function renderWelcome(template, event) {
  const text = typeof template === 'string' && template ? template : DEFAULT_WELCOME_TEMPLATE;
  return text.replace(/\{\{\s*user\s*\}\}/g, userIdOf(event));
}

function eventKey(event) {
  const base = [event?.post_type, event?.notice_type || event?.request_type, event?.sub_type || '',
    event?.self_id ?? '', event?.group_id ?? '', event?.user_id ?? '', event?.target_id ?? ''];
  if (event?.post_type === 'request') base.push(event?.flag ?? '');
  else base.push(event?.notice_id ?? event?.time ?? '');
  return base.join(':');
}

export class OnebotEventHandler {
  constructor(store, { onebot = null, log = () => {}, now = () => Date.now(), funService = null, askModel = null } = {}) {
    this.store = store;
    this.onebot = onebot;
    this.log = log;
    this.now = now;
    this.funService = funService;
    this.askModel = askModel;
    this.jobs = new Set();
    this.seen = new Map();
    this.cooldowns = new Map();
    this.closed = false;
  }

  get config() { return this.store?.config || {}; }

  prune(now) {
    for (const map of [this.seen, this.cooldowns]) {
      for (const [key, at] of map) if (now - at > SEEN_TTL_MS) map.delete(key);
    }
  }

  enqueue(work) {
    const job = Promise.resolve()
      .then(work)
      .catch(error => this.log('warn', `onebot 事件处理失败：${error?.message || error}`, { source: 'onebot-events' }))
      .finally(() => this.jobs.delete(job));
    this.jobs.add(job);
    return job;
  }

  cooledDown(key, now, duration) {
    const last = this.cooldowns.get(key);
    return last !== undefined && now - last < duration;
  }

  receive(event) {
    if (this.closed) return null;
    if (!event || event?.post_type === 'message') return null;
    if (!['notice', 'request'].includes(event.post_type)) return { ignored: 'event_type' };

    const config = this.config;
    if (!config.enabled) return { ignored: 'disabled' };
    // A request can enqueue both approval and admin notification.
    if (this.jobs.size > MAX_PENDING_JOBS - 2) return { ignored: 'busy' };

    const now = this.now();
    this.prune(now);

    if (event.post_type === 'notice') {
      if (event.notice_type === 'group_increase') return this.handleGroupIncrease(event, config, now);
      if (event.notice_type === 'notify' && event.sub_type === 'poke') return this.handlePoke(event, config, now);
      return { ignored: 'event_type' };
    }
    if (!['friend', 'group'].includes(event.request_type)) return { ignored: 'event_type' };
    return this.handleRequest(event, config, now);
  }

  accept(event, now, eventType) {
    this.seen.set(eventKey(event), now);
    return { accepted: true, eventType };
  }

  handleGroupIncrease(event, config, now) {
    if (!config.welcomeEnabled) return { ignored: 'welcome_disabled' };
    const group = groupId(event), user = userIdOf(event);
    if (!QQ_PATTERN.test(group) || !QQ_PATTERN.test(user) || user === String(event.self_id)) return { ignored: 'invalid_event' };
    const entry = allowedGroupEntry(config, group);
    if (!entry.allowed) return { ignored: 'group_not_allowed' };
    if (!entry.welcome) return { ignored: 'welcome_disabled' };
    if (this.seen.has(eventKey(event))) return { ignored: 'duplicate' };

    const key = `welcome:${group}:${user}`;
    if (this.cooledDown(key, now, WELCOME_COOLDOWN_MS)) return { ignored: 'cooldown' };

    this.cooldowns.set(key, now);
    const text = renderWelcome(config.welcomeTemplate, event);
    this.enqueue(() => this.onebot?.('send_group_msg', {
      group_id: group,
      message: [
        { type: 'at', data: { qq: user } },
        { type: 'text', data: { text: ` ${text}` } },
      ],
    }, config, 30));
    return this.accept(event, now, 'group_increase');
  }

  async pokeReaction(event) {
    if (typeof this.askModel === 'function') {
      try {
        const reply = await this.askModel({
          event,
          scope: event.group_id != null ? `group:${event.group_id}` : `private:${event.user_id}`,
          prompt: '有人戳了你一下，用一句俏皮的中文短句回应，不要超过 20 个字。',
          purpose: 'onebot_poke',
        });
        const text = String(reply ?? '').trim();
        if (text) return text.slice(0, 60);
      } catch (error) {
        this.log('warn', `戳一戳回复生成失败：${error?.message || error}`, { source: 'onebot-events' });
      }
    }
    return POKE_REACTIONS[Math.floor(Math.random() * POKE_REACTIONS.length)];
  }

  handlePoke(event, config, now) {
    if (config.pokeEnabled === false) return { ignored: 'poke_disabled' };
    if (String(event.target_id) !== String(event.self_id)) return { ignored: 'not_target' };
    const group = groupId(event), user = userIdOf(event);
    if (group && !QQ_PATTERN.test(group)) return { ignored: 'invalid_event' };
    if (!QQ_PATTERN.test(user)) return { ignored: 'invalid_event' };
    if (this.seen.has(eventKey(event))) return { ignored: 'duplicate' };

    const inGroup = Boolean(event.group_id != null);
    if (inGroup) {
      if (!allowedGroupEntry(config, group).allowed) return { ignored: 'group_not_allowed' };
    } else if (!privateAllowed(config, user)) {
      return { ignored: 'private_not_allowed' };
    }

    const scope = inGroup ? `group:${group}` : `private:${user}`;
    const key = `poke:${scope}`;
    if (this.cooledDown(key, now, POKE_COOLDOWN_MS)) return { ignored: 'cooldown' };
    this.cooldowns.set(key, now);

    this.enqueue(async () => {
      const text = await this.pokeReaction(event);
      if (inGroup) {
        await this.onebot?.('send_group_msg', {
          group_id: group,
          message: [{ type: 'text', data: { text } }],
        }, config, 30);
      } else {
        await this.onebot?.('send_private_msg', {
          user_id: user,
          message: [{ type: 'text', data: { text } }],
        }, config, 30);
      }
    });
    return this.accept(event, now, 'poke');
  }

  handleRequest(event, config, now) {
    if (this.seen.has(eventKey(event))) return { ignored: 'duplicate' };
    const friend = event.request_type === 'friend';
    const group = friend ? '' : groupId(event);
    if (!friend && !QQ_PATTERN.test(group)) return { ignored: 'invalid_event' };
    if (!QQ_PATTERN.test(userIdOf(event))) return { ignored: 'invalid_event' };

    const keyword = typeof config.requestAutoApproveKeyword === 'string' ? config.requestAutoApproveKeyword.trim() : '';
    const approve = Boolean(keyword) && String(event.comment || '').includes(keyword);
    const notifyAdmin = Boolean(config.requestNotifyAdminEnabled) && QQ_PATTERN.test(String(config.adminAlertQq || ''));
    if (!approve && !notifyAdmin) return { ignored: 'request_no_action' };

    let eventType = 'request';
    if (approve) eventType = friend ? 'friend_request' : 'group_request';

    if (approve) {
      const params = { flag: String(event.flag ?? ''), sub_type: String(event.sub_type ?? ''), approve: true };
      if (friend) this.enqueue(() => this.onebot?.('set_friend_add_request', params, config, 30));
      else this.enqueue(() => this.onebot?.('set_group_add_request', { group_id: group, ...params }, config, 30));
    }

    if (notifyAdmin) {
      const comment = sanitizeComment(event.comment);
      const lines = [
        friend ? '【好友申请】' : '【群申请】',
        `申请人：${userIdOf(event)}`,
        ...(group ? [`群号：${group}`] : []),
        ...(comment ? [`附言：${comment}`] : []),
      ];
      this.enqueue(() => this.onebot?.('send_private_msg', {
        user_id: String(config.adminAlertQq),
        message: [{ type: 'text', data: { text: lines.join('\n') } }],
      }, config, 30));
    }

    return this.accept(event, now, eventType);
  }

  close() {
    this.closed = true;
    this.jobs.clear();
    this.seen.clear();
    this.cooldowns.clear();
  }
}

export default OnebotEventHandler;
