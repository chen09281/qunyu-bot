import { extractCommandText } from '../images.mjs';

const OPTION_SPLIT_RE = /[|｜\/,，\s]+/u;
const POLL_SPLIT_RE = /[|｜\n]+/u;
const MAX_OPTION_LENGTH = 80;
const MAX_DECISION_OPTIONS = 20;
const MAX_POLL_OPTIONS = 10;

const PICK_PHRASES = [
  chosen => `天意如此，就选「${chosen}」吧！`,
  chosen => `我掐指一算，答案是「${chosen}」✨`,
  chosen => `别纠结了，「${chosen}」就是你的天选之子。`,
  chosen => `「${chosen}」！这是宇宙刚刚给你的暗示。`,
  chosen => `就「${chosen}」了，再问就不礼貌啦。`
];

function normalizeOption(value) {
  const text = String(value ?? '').trim();
  if (!text) return '';
  if (text.length > MAX_OPTION_LENGTH) {
    throw new Error(`每个选项最多 ${MAX_OPTION_LENGTH} 个字符，太长了选不动`);
  }
  return text;
}

export function parseDecisionOptions(raw) {
  const cells = Array.isArray(raw) ? raw : String(raw ?? '').split(OPTION_SPLIT_RE);
  const options = [];
  const seen = new Set();
  for (const cell of cells) {
    const option = normalizeOption(cell);
    if (!option || seen.has(option)) continue;
    seen.add(option);
    options.push(option);
  }
  if (options.length < 2) throw new Error('至少提供 2 个备选项，例如：/帮我选 火锅 烧烤');
  if (options.length > MAX_DECISION_OPTIONS) {
    throw new Error(`最多支持 ${MAX_DECISION_OPTIONS} 个备选项，选项太多也会选择困难`);
  }
  return options;
}

export function pickDecision(options, rng = Math.random) {
  const list = parseDecisionOptions(options);
  const roll = Number(rng());
  const ratio = Number.isFinite(roll) ? Math.min(0.999999, Math.max(0, roll)) : 0;
  const index = Math.floor(ratio * list.length);
  const chosen = list[index];
  const phrase = PICK_PHRASES[index % PICK_PHRASES.length];
  return { chosen, options: list, index, text: phrase(chosen) };
}

function parsePollSpec(spec) {
  const cells = String(spec ?? '').split(POLL_SPLIT_RE).map(cell => cell.trim());
  const title = String(cells.shift() ?? '').trim();
  if (!title) throw new Error('格式：/发起投票 标题|选项1|选项2（至少 2 个选项）');
  if (title.length > MAX_OPTION_LENGTH) throw new Error(`标题最多 ${MAX_OPTION_LENGTH} 个字符`);
  const options = [];
  const seen = new Set();
  for (const cell of cells) {
    const option = normalizeOption(cell);
    if (!option || seen.has(option)) continue;
    seen.add(option);
    options.push(option);
  }
  if (options.length < 2) throw new Error('投票至少需要 2 个选项，例如：/发起投票 午饭|面条|盖饭');
  if (options.length > MAX_POLL_OPTIONS) {
    throw new Error(`一次投票最多 ${MAX_POLL_OPTIONS} 个选项，先精简一下再发起吧`);
  }
  return { title, options };
}

function resolveChoice(poll, choice) {
  const raw = typeof choice === 'number' ? String(choice) : String(choice ?? '').trim();
  if (!raw) throw new Error('请发送选项序号或选项原文，例如：/投票 1');
  if (/^\d+$/.test(raw)) {
    const index = Number(raw) - 1;
    if (!Number.isInteger(index) || index < 0 || index >= poll.options.length) {
      throw new Error(`序号需在 1 到 ${poll.options.length} 之间`);
    }
    return index;
  }
  const index = poll.options.findIndex(option => option === raw);
  if (index < 0) throw new Error(`没有找到选项「${raw}」，请发送 /投票结果 查看当前选项`);
  return index;
}

function barOf(count, max) {
  if (!count || !max) return '░'.repeat(10);
  const filled = Math.max(1, Math.min(10, Math.round((count / max) * 10)));
  return '█'.repeat(filled) + '░'.repeat(10 - filled);
}

function summarize(poll) {
  const counts = poll.options.map(() => 0);
  for (const index of poll.votes.values()) {
    if (Number.isInteger(index) && counts[index] !== undefined) counts[index] += 1;
  }
  const totalVotes = poll.votes.size;
  const max = counts.reduce((a, b) => Math.max(a, b), 0);
  const tally = poll.options.map((option, index) => ({
    index,
    position: index + 1,
    option,
    count: counts[index],
    percent: totalVotes > 0 ? Math.round((counts[index] / totalVotes) * 100) : 0
  }));
  const winners = max > 0 ? counts.map((count, index) => (count === max ? index : -1)).filter(index => index >= 0) : [];
  return {
    tally,
    totalVotes,
    maxVotes: max,
    winners,
    winnerOptions: winners.map(index => poll.options[index])
  };
}

function tallyLines(tally, maxVotes) {
  return tally.map(item => (
    `${item.position}. ${item.option}  ${barOf(item.count, maxVotes)}  ${item.count} 票 (${item.percent}%)`
  ));
}

function pollCreatedText(poll) {
  const minutes = Math.max(1, Math.round((poll.expiresAt - poll.createdAt) / 60000));
  const lines = poll.options.map((option, index) => `${index + 1}. ${option}`);
  return [
    `🗳️ 投票已发起：${poll.title}`,
    ...lines,
    `发送「/投票 序号」参与，${minutes} 分钟内有效。`
  ].join('\n');
}

function pollStatusText(poll, summary, now) {
  const closed = poll.closedAt != null;
  const lines = [`${closed ? '📊 已结束的投票' : '📊 进行中的投票'}：${poll.title}`];
  lines.push(...tallyLines(summary.tally, summary.maxVotes));
  lines.push(`共 ${summary.totalVotes} 票`);
  if (!closed) {
    const minutes = Math.max(0, Math.ceil((poll.expiresAt - now) / 60000));
    lines.push(`还剩 ${minutes} 分钟，发送「/投票 序号」参与。`);
  }
  if (summary.totalVotes === 0) {
    lines.push('暂时还没有人投票，等你来投第一票。');
  } else if (summary.winners.length > 1) {
    lines.push(`👑 当前平票：${summary.winnerOptions.join('、')}`);
  } else {
    lines.push(`👑 当前领先：${summary.winnerOptions[0]}`);
  }
  return lines.join('\n');
}

function pollClosedText(poll, summary) {
  const lines = [`🔒 投票已结束：${poll.title}`];
  lines.push(...tallyLines(summary.tally, summary.maxVotes));
  lines.push(`共 ${summary.totalVotes} 票`);
  if (summary.totalVotes === 0) {
    lines.push('这次没有人投票，结果作废。');
  } else if (summary.winners.length > 1) {
    lines.push(`🤝 平票：${summary.winnerOptions.join('、')}，不分胜负。`);
  } else {
    lines.push(`🏆 最终结果：${summary.winnerOptions[0]}（${summary.maxVotes} 票）`);
  }
  return lines.join('\n');
}

export class PollManager {
  constructor({ now = () => Date.now(), ttlMs = 30 * 60 * 1000 } = {}) {
    this.now = now;
    this.ttlMs = ttlMs;
    this.polls = new Map();
    this.seq = 0;
  }

  cleanupExpired() {
    const current = this.now();
    for (const [gid, poll] of this.polls.entries()) {
      if (poll.expiresAt <= current) this.polls.delete(gid);
    }
  }

  getPoll(groupId) {
    this.cleanupExpired();
    return this.polls.get(String(groupId)) || null;
  }

  getActivePoll(groupId) {
    const poll = this.getPoll(groupId);
    if (!poll || poll.closedAt != null) return null;
    if (poll.expiresAt <= this.now()) return null;
    return poll;
  }

  createPoll(groupId, creatorId, spec) {
    const gid = String(groupId ?? '').trim();
    if (!gid) throw new Error('缺少群号，无法发起投票');
    const cid = String(creatorId ?? '').trim();
    if (!cid) throw new Error('缺少发起人，无法发起投票');
    if (this.getActivePoll(gid)) {
      throw new Error('本群已有进行中的投票，先发送「/投票结果」查看，或「/结束投票」结束它');
    }
    const { title, options } = parsePollSpec(spec);
    this.seq += 1;
    const createdAt = this.now();
    const poll = {
      id: `poll_${this.seq}`,
      groupId: gid,
      title,
      options,
      votes: new Map(),
      creatorId: cid,
      createdAt,
      expiresAt: createdAt + this.ttlMs,
      closedAt: null
    };
    this.polls.set(gid, poll);
    return { poll, text: pollCreatedText(poll) };
  }

  vote(groupId, userId, choiceIndexOrText) {
    const poll = this.getActivePoll(groupId);
    if (!poll) throw new Error('本群当前没有进行中的投票，先发送「/发起投票 标题|选项1|选项2」吧');
    const uid = String(userId ?? '').trim();
    if (!uid) throw new Error('缺少投票人身份');
    const index = resolveChoice(poll, choiceIndexOrText);
    const previousIndex = poll.votes.has(uid) ? poll.votes.get(uid) : null;
    poll.votes.set(uid, index);
    return {
      poll,
      votedIndex: index,
      votedOption: poll.options[index],
      previousIndex,
      changed: previousIndex !== index,
      ...summarize(poll)
    };
  }

  status(groupId) {
    const poll = this.getPoll(groupId);
    if (!poll) throw new Error('本群当前没有进行中的投票');
    const summary = summarize(poll);
    return { poll, ...summary, text: pollStatusText(poll, summary, this.now()) };
  }

  closePoll(groupId, requesterId, isAdmin = false) {
    const poll = this.getPoll(groupId);
    if (!poll) throw new Error('本群当前没有进行中的投票');
    if (poll.closedAt != null) throw new Error('这次投票已经结束了');
    const rid = String(requesterId ?? '').trim();
    if (!isAdmin && rid !== poll.creatorId) {
      throw new Error('只有投票发起人或群管理员可以结束投票');
    }
    poll.closedAt = this.now();
    const summary = summarize(poll);
    return { poll, ...summary, text: pollClosedText(poll, summary) };
  }
}

export function parseGroupDecisionCommand(event) {
  const extracted = extractCommandText(event?.message, event?.self_id);
  if (!extracted || !extracted.text) return null;
  const match = /^[/#](发起投票|群投票|投票结果|结束投票|帮我选|投票)(?:\s+([\s\S]*))?$/.exec(extracted.text);
  if (!match) return null;
  const cmd = match[1];
  const arg = String(match[2] ?? '').trim();

  if (cmd === '发起投票' || cmd === '群投票') {
    let title = '';
    let options = [];
    let error = '';
    try {
      ({ title, options } = parsePollSpec(arg));
    } catch (err) {
      error = err.message;
    }
    return { type: 'poll_create', spec: arg, title, options, error };
  }

  if (cmd === '投票结果') return { type: 'poll_status' };
  if (cmd === '结束投票') return { type: 'poll_close' };

  if (cmd === '帮我选') {
    let options = [];
    let error = '';
    try {
      options = parseDecisionOptions(arg);
    } catch (err) {
      error = err.message;
    }
    return { type: 'pick', raw: arg, options, error };
  }

  // /投票 <序号> 用于群投票；@ 他人的卧底投票保持原样，交给原有逻辑处理
  if (!/^\d{1,3}$/.test(arg)) return null;
  return { type: 'poll_vote', index: Number(arg), raw: arg };
}
