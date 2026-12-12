import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseDecisionOptions,
  pickDecision,
  PollManager,
  parseGroupDecisionCommand
} from '../src/fun/decision.mjs';

test('parseDecisionOptions 支持多种分隔符、去重与空项过滤', () => {
  assert.deepEqual(parseDecisionOptions('火锅|烧烤'), ['火锅', '烧烤']);
  assert.deepEqual(parseDecisionOptions('火锅｜烧烤'), ['火锅', '烧烤']);
  assert.deepEqual(parseDecisionOptions('火锅/烧烤'), ['火锅', '烧烤']);
  assert.deepEqual(parseDecisionOptions('火锅,烧烤，奶茶'), ['火锅', '烧烤', '奶茶']);
  assert.deepEqual(parseDecisionOptions('  火锅   烧烤  '), ['火锅', '烧烤']);
  assert.deepEqual(parseDecisionOptions('火锅||烧烤|火锅|'), ['火锅', '烧烤']);
  assert.deepEqual(parseDecisionOptions(['火锅', ' 烧烤 ', '火锅', '']), ['火锅', '烧烤']);
  assert.deepEqual(parseDecisionOptions('a|b|c|d|e').length, 5);
});

test('parseDecisionOptions 校验数量与长度边界', () => {
  assert.throws(() => parseDecisionOptions(''), /至少提供 2 个备选项/);
  assert.throws(() => parseDecisionOptions('只有一个'), /至少提供 2 个备选项/);
  assert.throws(() => parseDecisionOptions('重复|重复'), /至少提供 2 个备选项/);

  const twenty = Array.from({ length: 20 }, (_, i) => `选项${i + 1}`).join('|');
  assert.equal(parseDecisionOptions(twenty).length, 20);
  const twentyOne = Array.from({ length: 21 }, (_, i) => `选项${i + 1}`).join('|');
  assert.throws(() => parseDecisionOptions(twentyOne), /最多支持 20 个备选项/);

  const okLength = 'x'.repeat(80);
  assert.deepEqual(parseDecisionOptions(`${okLength}|另一个`), [okLength, '另一个']);
  assert.throws(() => parseDecisionOptions(`${'x'.repeat(81)}|另一个`), /最多 80 个字符/);
});

test('pickDecision 返回固定结构并尊重 rng 边界', () => {
  const first = pickDecision('火锅|烧烤|奶茶', () => 0);
  assert.deepEqual(first.options, ['火锅', '烧烤', '奶茶']);
  assert.equal(first.index, 0);
  assert.equal(first.chosen, '火锅');
  assert.match(first.text, /火锅/);

  const last = pickDecision('火锅|烧烤|奶茶', () => 0.999);
  assert.equal(last.index, 2);
  assert.equal(last.chosen, '奶茶');

  // rng 越界或非法值不应越界访问
  assert.equal(pickDecision('a|b', () => 1).chosen, 'b');
  assert.equal(pickDecision('a|b', () => -1).index, 0);
  assert.equal(pickDecision('a|b', () => Number.NaN).index, 0);

  // 不同位置使用不同文案
  assert.notEqual(pickDecision('a|b', () => 0).text, pickDecision('a|b', () => 0.6).text);
  assert.throws(() => pickDecision('只有一个', () => 0), /至少提供 2 个备选项/);
});

test('PollManager 创建投票、拒绝重复与过期后重开', () => {
  let clock = 1_000_000;
  const polls = new PollManager({ now: () => clock, ttlMs: 10_000 });

  const created = polls.createPoll('10001', '20001', '午饭吃什么|面条|盖饭|麻辣烫');
  assert.equal(created.poll.title, '午饭吃什么');
  assert.deepEqual(created.poll.options, ['面条', '盖饭', '麻辣烫']);
  assert.equal(created.poll.creatorId, '20001');
  assert.equal(created.poll.expiresAt, clock + 10_000);
  assert.match(created.text, /投票已发起/);
  assert.match(created.text, /\/投票 序号/);

  assert.throws(
    () => polls.createPoll('10001', '20002', '晚饭|火锅|烧烤'),
    /已有进行中的投票/
  );

  // 不同群互不影响
  const other = polls.createPoll('10002', '20003', '周末去哪|爬山|看电影');
  assert.equal(other.poll.groupId, '10002');

  // 仅差 1ms 仍生效，超过 ttl 后可重新发起
  clock += 9_999;
  assert.ok(polls.getActivePoll('10001'));
  clock += 1;
  assert.equal(polls.getActivePoll('10001'), null);
  assert.equal(polls.getPoll('10001'), null);
  assert.doesNotThrow(() => polls.createPoll('10001', '20002', '晚饭|火锅|烧烤'));
});

test('PollManager 创建校验标题、选项数量与格式', () => {
  const polls = new PollManager({ now: () => 0 });
  assert.throws(() => polls.createPoll('', '20001', '标题|a|b'), /缺少群号/);
  assert.throws(() => polls.createPoll('10001', '', '标题|a|b'), /缺少发起人/);
  assert.throws(() => polls.createPoll('10001', '20001', ''), /格式：/);
  assert.throws(() => polls.createPoll('10001', '20001', '只有标题'), /至少需要 2 个选项/);
  assert.throws(() => polls.createPoll('10001', '20001', '|a|b'), /格式：/);
  assert.throws(
    () => polls.createPoll('10001', '20001', `标题|${Array.from({ length: 11 }, (_, i) => `o${i}`).join('|')}`),
    /最多 10 个选项/
  );

  const ok = polls.createPoll('10002', '20001', '标题｜A｜B');
  assert.deepEqual(ok.poll.options, ['A', 'B']);
});

test('PollManager 投票支持序号、原文与改票，并返回实时统计', () => {
  const polls = new PollManager({ now: () => 0 });
  polls.createPoll('10001', '20001', '喝什么|咖啡|奶茶');

  const first = polls.vote('10001', '30001', 1);
  assert.equal(first.votedIndex, 0);
  assert.equal(first.votedOption, '咖啡');
  assert.equal(first.previousIndex, null);
  assert.equal(first.totalVotes, 1);
  assert.equal(first.tally[0].count, 1);
  assert.equal(first.tally[1].count, 0);

  const byText = polls.vote('10001', '30002', '奶茶');
  assert.equal(byText.votedIndex, 1);

  // 同一用户改票：旧票被替换，总人数不增加
  const changed = polls.vote('10001', '30001', '奶茶');
  assert.equal(changed.votedIndex, 1);
  assert.equal(changed.previousIndex, 0);
  assert.equal(changed.changed, true);
  assert.equal(changed.totalVotes, 2);
  assert.equal(changed.tally[1].count, 2);
  assert.equal(changed.tally[1].percent, 100);

  // 支持数字字符串
  const numeric = polls.vote('10001', '30003', '1');
  assert.equal(numeric.votedIndex, 0);
  assert.equal(numeric.tally[0].percent, 33);

  assert.throws(() => polls.vote('10001', '30001', 0), /序号需在 1 到 2 之间/);
  assert.throws(() => polls.vote('10001', '30001', 3), /序号需在 1 到 2 之间/);
  assert.throws(() => polls.vote('10001', '30001', '可乐'), /没有找到选项/);
  assert.throws(() => polls.vote('10001', '30001', ''), /请发送选项序号或选项原文/);
  assert.throws(() => polls.vote('10001', '', 1), /缺少投票人身份/);
  assert.throws(() => polls.vote('99999', '30001', 1), /没有进行中的投票/);
});

test('PollManager status 输出票数、百分比与领先者，结束后输出获胜项', () => {
  let clock = 0;
  const polls = new PollManager({ now: () => clock, ttlMs: 60_000 });
  polls.createPoll('10001', '20001', '团建去哪|爬山|桌游|唱K');

  assert.throws(() => polls.status('99999'), /没有进行中的投票/);
  const empty = polls.status('10001');
  assert.equal(empty.totalVotes, 0);
  assert.deepEqual(empty.winners, []);
  assert.match(empty.text, /暂时还没有人投票/);
  assert.match(empty.text, /还剩 1 分钟/);

  polls.vote('10001', '30001', '爬山');
  polls.vote('10001', '30002', '爬山');
  polls.vote('10001', '30003', '桌游');
  const active = polls.status('10001');
  assert.equal(active.totalVotes, 3);
  assert.equal(active.winners[0], 0);
  assert.deepEqual(active.winnerOptions, ['爬山']);
  assert.match(active.text, /进行中的投票：团建去哪/);
  assert.match(active.text, /█/);
  assert.match(active.text, /2 票 \(67%\)/);
  assert.match(active.text, /当前领先：爬山/);

  const closed = polls.closePoll('10001', '20001');
  assert.equal(closed.poll.closedAt, 0);
  assert.deepEqual(closed.winnerOptions, ['爬山']);
  assert.match(closed.text, /投票已结束/);
  assert.match(closed.text, /最终结果：爬山（2 票）/);

  // 已结束后仍可查看结果，但不能再次结束或投票
  assert.match(polls.status('10001').text, /已结束的投票/);
  assert.throws(() => polls.closePoll('10001', '20001'), /已经结束了/);
  assert.throws(() => polls.vote('10001', '30004', 1), /没有进行中的投票/);
});

test('PollManager 平票与零票结束的文案，以及关闭权限', () => {
  const polls = new PollManager({ now: () => 0 });
  polls.createPoll('10001', '20001', '选一个|A|B');

  assert.throws(() => polls.closePoll('10001', '30001', false), /只有投票发起人或群管理员/);
  assert.throws(() => polls.closePoll('99999', '20001'), /没有进行中的投票/);

  polls.vote('10001', '30001', 'A');
  polls.vote('10001', '30002', 'B');
  const tieStatus = polls.status('10001');
  assert.deepEqual(tieStatus.winnerOptions, ['A', 'B']);
  assert.match(tieStatus.text, /当前平票：A、B/);

  const tieClose = polls.closePoll('10001', '30001', true);
  assert.match(tieClose.text, /平票：A、B/);

  // 管理员可结束他人发起的投票
  polls.createPoll('10002', '20001', '空投票|是|否');
  const adminClose = polls.closePoll('10002', '99999', true);
  assert.equal(adminClose.totalVotes, 0);
  assert.match(adminClose.text, /没有人投票/);

  // 发起人本人无需管理员身份
  polls.createPoll('10003', '20001', '发起人结束|是|否');
  assert.doesNotThrow(() => polls.closePoll('10003', '20001', false));
});

test('PollManager 过期后 status 与 vote 均按无投票处理', () => {
  let clock = 5_000;
  const polls = new PollManager({ now: () => clock, ttlMs: 1_000 });
  polls.createPoll('10001', '20001', '短投票|是|否');
  clock += 1_000;
  assert.throws(() => polls.status('10001'), /没有进行中的投票/);
  assert.throws(() => polls.vote('10001', '30001', 1), /没有进行中的投票/);
});

test('parseGroupDecisionCommand 解析发起投票与查看、结束指令', () => {
  assert.deepEqual(
    parseGroupDecisionCommand({ message: '/发起投票 午饭吃什么|面条|盖饭' }),
    {
      type: 'poll_create',
      spec: '午饭吃什么|面条|盖饭',
      title: '午饭吃什么',
      options: ['面条', '盖饭'],
      error: ''
    }
  );
  assert.deepEqual(
    parseGroupDecisionCommand({ message: '/群投票 周末安排｜爬山｜看电影' }),
    {
      type: 'poll_create',
      spec: '周末安排｜爬山｜看电影',
      title: '周末安排',
      options: ['爬山', '看电影'],
      error: ''
    }
  );
  assert.deepEqual(parseGroupDecisionCommand({ message: '/投票结果' }), { type: 'poll_status' });
  assert.deepEqual(parseGroupDecisionCommand({ message: '/结束投票' }), { type: 'poll_close' });

  // 参数不足时不抛出，而是返回错误信息交给上层提示
  const bad = parseGroupDecisionCommand({ message: '/发起投票 只有标题' });
  assert.equal(bad.type, 'poll_create');
  assert.deepEqual(bad.options, []);
  assert.match(bad.error, /至少需要 2 个选项/);
});

test('parseGroupDecisionCommand 解析 /帮我选 的多种分隔符与错误', () => {
  assert.deepEqual(
    parseGroupDecisionCommand({ message: '/帮我选 火锅 烧烤' }),
    { type: 'pick', raw: '火锅 烧烤', options: ['火锅', '烧烤'], error: '' }
  );
  assert.deepEqual(
    parseGroupDecisionCommand({ message: '/帮我选 火锅/烧烤,奶茶，咖啡' }).options,
    ['火锅', '烧烤', '奶茶', '咖啡']
  );

  const bad = parseGroupDecisionCommand({ message: '/帮我选 只有一个' });
  assert.equal(bad.type, 'pick');
  assert.deepEqual(bad.options, []);
  assert.match(bad.error, /至少提供 2 个备选项/);
});

test('parseGroupDecisionCommand 仅接管数字投票，@ 卧底投票返回 null', () => {
  assert.deepEqual(
    parseGroupDecisionCommand({ message: '/投票 2' }),
    { type: 'poll_vote', index: 2, raw: '2' }
  );
  assert.deepEqual(
    parseGroupDecisionCommand({ message: '/投票 12' }),
    { type: 'poll_vote', index: 12, raw: '12' }
  );

  // 卧底投票常见形态（@ 他人或纯文本）保持原样
  assert.equal(parseGroupDecisionCommand({ message: '/投票' }), null);
  assert.equal(parseGroupDecisionCommand({ message: '/投票 abc' }), null);
  assert.equal(parseGroupDecisionCommand({ message: '/投票 9999' }), null);
  assert.equal(
    parseGroupDecisionCommand({ self_id: 10001, message: '[CQ:at,qq=20002] /投票 2' }),
    null
  );
  assert.equal(
    parseGroupDecisionCommand({ self_id: 10001, message: '[CQ:at,qq=20002] /投票' }),
    null
  );
});

test('parseGroupDecisionCommand 忽略无关消息与损坏输入', () => {
  assert.equal(parseGroupDecisionCommand(null), null);
  assert.equal(parseGroupDecisionCommand({}), null);
  assert.equal(parseGroupDecisionCommand({ message: '' }), null);
  assert.equal(parseGroupDecisionCommand({ message: '发起投票 午饭|面条|盖饭' }), null);
  assert.equal(parseGroupDecisionCommand({ message: '/今日运势' }), null);
  assert.deepEqual(
    parseGroupDecisionCommand({ message: '/投票结果 多余参数' }),
    { type: 'poll_status' }
  );
  assert.match(parseGroupDecisionCommand({ message: '/帮我选' }).error, /至少提供 2 个备选项/);
  assert.deepEqual(parseGroupDecisionCommand({ message: '/帮我选' }).options, []);
});
