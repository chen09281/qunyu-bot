import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore, parseMemoryCommand, MemoryCommands } from '../src/memory-store.mjs';

const folder = t => {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-memory-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const waitJobs = async handler => {
  for (let i = 0; i < 300; i++) {
    if (!handler.jobs.size) return;
    await delay(5);
  }
  throw new Error('记忆指令任务未按预期完成');
};

const groupEvent = (text, { user = 10002, group = 10003, bot = 10001, id = 1, card = '小明' } = {}) => ({
  post_type: 'message', message_type: 'group', self_id: bot, user_id: user, group_id: group, message_id: id,
  sender: { card }, message: [{ type: 'text', data: { text } }]
});
const privateEvent = (text, { user = 10002, bot = 10001, id = 1, card = '小明' } = {}) => ({
  post_type: 'message', message_type: 'private', self_id: bot, user_id: user, message_id: id,
  sender: { card }, message: [{ type: 'text', data: { text } }]
});
const configStore = (config = {}) => ({
  config: { enabled: true, allowedGroups: ['10003'], allowedPrivateUsers: ['10002'], ...config }
});
const replyText = reply => reply.params.message.filter(segment => segment.type === 'text').map(segment => segment.data.text).join('');

test('MemoryStore 持久化到 SQLite 并设置文件权限', t => {
  const dir = folder(t), path = join(dir, 'memory.sqlite');
  let store = new MemoryStore(dir);
  const added = store.addFact({ botId: '10001', scopeType: 'user', scopeId: '10002', userId: '10002', userName: '小明', content: '喜欢猫' });
  assert.equal(added.created, true);
  assert.equal(added.content, '喜欢猫');
  assert.equal(added.id, 1);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  store.close();

  store = new MemoryStore(dir);
  const { total, items } = store.listFacts({ botId: '10001', scopeType: 'user', scopeId: '10002' });
  assert.equal(total, 1);
  assert.equal(items[0].content, '喜欢猫');
  assert.equal(items[0].userName, '小明');
  store.close();
});

test('MemoryStore 拒绝符号链接数据库文件', t => {
  const dir = folder(t);
  symlinkSync(join(dir, 'target.sqlite'), join(dir, 'memory.sqlite'));
  assert.throws(() => new MemoryStore(dir), /符号链接/);
});

test('addFact 去重相同范围的相同内容并更新时间', () => {
  const store = new MemoryStore();
  const first = store.addFact({ botId: '10001', scopeType: 'group', scopeId: '10003', content: '群规第一条' });
  const second = store.addFact({ botId: '10001', scopeType: 'group', scopeId: '10003', content: '  群规第一条  ' });
  assert.equal(first.created, true);
  assert.equal(second.created, false);
  assert.equal(second.id, first.id);
  assert.ok(second.updatedAt >= first.updatedAt);
  assert.equal(store.listFacts({ botId: '10001', scopeType: 'group', scopeId: '10003' }).total, 1);
  // 不同范围不算重复
  store.addFact({ botId: '10001', scopeType: 'group', scopeId: '10004', content: '群规第一条' });
  assert.equal(store.listFacts({ botId: '10001', scopeType: 'group', scopeId: '10004' }).total, 1);
  store.close();
});

test('addFact 每个范围最多保留 100 条并淘汰最旧的', () => {
  const store = new MemoryStore();
  for (let i = 0; i < 105; i++) store.addFact({ botId: '10001', scopeType: 'user', scopeId: '10002', content: `记忆${i}` });
  const { total, items } = store.listFacts({ botId: '10001', scopeType: 'user', scopeId: '10002', limit: 200 });
  assert.equal(total, 100);
  const contents = new Set(items.map(fact => fact.content));
  assert.equal(contents.has('记忆4'), false);
  assert.equal(contents.has('记忆104'), true);
  assert.equal(contents.size, 100);
  store.close();
});

test('addFact 校验范围与内容长度', () => {
  const store = new MemoryStore();
  assert.throws(() => store.addFact({ scopeType: 'other', scopeId: '1', content: 'x' }), /user 或 group/);
  assert.throws(() => store.addFact({ scopeType: 'user', scopeId: '', content: 'x' }), /编号不能为空/);
  assert.throws(() => store.addFact({ scopeType: 'user', scopeId: '1', content: '   ' }), /不能为空/);
  assert.throws(() => store.addFact({ scopeType: 'user', scopeId: '1', content: 'x'.repeat(401) }), /最多 400 字/);
  const ok = store.addFact({ scopeType: 'user', scopeId: '1', content: 'x'.repeat(400) });
  assert.equal(ok.content.length, 400);
  store.close();
});

test('listFacts 支持关键词、分页与总数', () => {
  const store = new MemoryStore();
  for (const content of ['喜欢苹果', '喜欢香蕉', '苹果派很好吃']) {
    store.addFact({ botId: '10001', scopeType: 'user', scopeId: '10002', content });
  }
  const all = store.listFacts({ botId: '10001', scopeType: 'user', scopeId: '10002' });
  assert.equal(all.total, 3);
  assert.equal(all.items.length, 3);
  const filtered = store.listFacts({ botId: '10001', scopeType: 'user', scopeId: '10002', query: '苹果' });
  assert.equal(filtered.total, 2);
  const page = store.listFacts({ botId: '10001', scopeType: 'user', scopeId: '10002', query: '苹果', limit: 1, offset: 1 });
  assert.equal(page.total, 2);
  assert.equal(page.items.length, 1);
  store.close();
});

test('deleteFact 与 clearScope 只作用于指定范围', () => {
  const store = new MemoryStore();
  const a = store.addFact({ botId: '10001', scopeType: 'group', scopeId: '10003', content: '第一条' });
  store.addFact({ botId: '10001', scopeType: 'group', scopeId: '10003', content: '第二条' });
  store.addFact({ botId: '10001', scopeType: 'group', scopeId: '10004', content: '别的群' });
  assert.equal(store.deleteFact(a.id, { botId: '10001', scopeType: 'group', scopeId: '10004' }), false);
  assert.equal(store.deleteFact(a.id, { botId: '10001', scopeType: 'group', scopeId: '10003' }), true);
  assert.equal(store.deleteFact(0), false);
  assert.equal(store.deleteFact('2'), false);
  assert.equal(store.clearScope({ botId: '10001', scopeType: 'group', scopeId: '10003' }), 1);
  assert.equal(store.listFacts({ botId: '10001', scopeType: 'group', scopeId: '10004' }).total, 1);
  store.close();
});

test('buildPromptNote 汇总用户与群记忆并遵守字符预算', () => {
  const store = new MemoryStore();
  assert.equal(store.buildPromptNote({ botId: '10001', groupId: '10003', userId: '10002' }), '');
  store.addFact({ botId: '10001', scopeType: 'user', scopeId: '10002', content: '用户喜欢猫' });
  store.addFact({ botId: '10001', scopeType: 'group', scopeId: '10003', content: '本群禁止广告' });

  const privateNote = store.buildPromptNote({ botId: '10001', userId: '10002', isPrivate: true });
  assert.match(privateNote, /长期记忆/);
  assert.match(privateNote, /用户喜欢猫/);
  assert.equal(privateNote.includes('本群禁止广告'), false);

  const groupNote = store.buildPromptNote({ botId: '10001', groupId: '10003', userId: '10002' });
  assert.match(groupNote, /用户喜欢猫/);
  assert.match(groupNote, /本群禁止广告/);
  assert.match(groupNote, /\[用户\]/);
  assert.match(groupNote, /\[群聊\]/);

  // 预算不足时整行截断，总长度不超过 maxChars
  assert.equal(store.buildPromptNote({ botId: '10001', userId: '10002', maxChars: 10 }), '');
  const limited = store.buildPromptNote({ botId: '10001', groupId: '10003', userId: '10002', maxChars: 60 });
  assert.ok(limited.length <= 60);
  assert.match(limited, /长期记忆/);
  assert.match(limited, /用户喜欢猫/);
  store.close();
});

test('parseMemoryCommand 解析记忆指令并忽略普通消息', () => {
  assert.deepEqual(parseMemoryCommand(groupEvent('/记住 我喜欢猫')), { type: 'add', content: '我喜欢猫' });
  assert.deepEqual(parseMemoryCommand(groupEvent('#记住 你好')), { type: 'add', content: '你好' });
  assert.deepEqual(parseMemoryCommand(groupEvent('/记住')), { type: 'add', content: '' });
  assert.deepEqual(parseMemoryCommand(groupEvent('/记忆')), { type: 'list' });
  assert.deepEqual(parseMemoryCommand(groupEvent('/查看记忆')), { type: 'list' });
  assert.deepEqual(parseMemoryCommand(groupEvent('/忘记 12')), { type: 'forget', target: '12' });
  assert.deepEqual(parseMemoryCommand(groupEvent('/忘记 天气')), { type: 'forget', target: '天气' });
  assert.deepEqual(parseMemoryCommand(groupEvent('/清空记忆')), { type: 'clear' });
  assert.equal(parseMemoryCommand(groupEvent('记住 我喜欢猫')), null);
  assert.equal(parseMemoryCommand(groupEvent('/记住你')), null);
  assert.equal(parseMemoryCommand(groupEvent('今天天气不错')), null);
  assert.equal(parseMemoryCommand({ message: [{ type: 'image', data: { file: 'x' } }, { type: 'text', data: { text: '/记忆' } }], self_id: 10001 }), null);
  assert.equal(parseMemoryCommand(null), null);
});

test('MemoryCommands 在群聊中记住、查看、忘记和清空', async t => {
  const store = configStore();
  const memory = new MemoryStore();
  t.after(() => memory.close());
  const replies = [];
  const onebot = async (action, params) => { replies.push({ action, params }); };
  const handler = new MemoryCommands(store, memory, { onebot });

  assert.deepEqual(handler.receive(groupEvent('/记住 今天天气不错', { id: 1 })), { accepted: true, plugin: 'memory' });
  await waitJobs(handler);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].action, 'send_group_msg');
  assert.equal(replies[0].params.group_id, 10003);
  assert.match(replyText(replies[0]), /已记住（#1）：今天天气不错/);
  assert.equal(memory.listFacts({ botId: '10001', scopeType: 'group', scopeId: '10003' }).total, 1);

  // 相同 message_id 去重
  assert.deepEqual(handler.receive(groupEvent('/记住 今天天气不错', { id: 1 })), { ignored: 'duplicate' });
  await waitJobs(handler);
  assert.equal(replies.length, 1);

  // 重复内容提示已存在
  handler.receive(groupEvent('/记住 今天天气不错', { id: 2 }));
  await waitJobs(handler);
  assert.match(replyText(replies[1]), /已经记过了（#1）/);

  // 查看
  handler.receive(groupEvent('/记忆', { id: 3 }));
  await waitJobs(handler);
  assert.match(replyText(replies[2]), /本群长期记忆（共 1 条）/);
  assert.match(replyText(replies[2]), /#1 今天天气不错/);

  // 按编号忘记
  handler.receive(groupEvent('/忘记 1', { id: 4 }));
  await waitJobs(handler);
  assert.match(replyText(replies[3]), /已忘记记忆 #1/);
  assert.equal(memory.listFacts({ botId: '10001', scopeType: 'group', scopeId: '10003' }).total, 0);

  // 按关键词忘记
  memory.addFact({ botId: '10001', scopeType: 'group', scopeId: '10003', content: '周五开黑' });
  memory.addFact({ botId: '10001', scopeType: 'group', scopeId: '10003', content: '周六休息' });
  handler.receive(groupEvent('/忘记 周五', { id: 5 }));
  await waitJobs(handler);
  assert.match(replyText(replies[4]), /已忘记 1 条包含「周五」的记忆/);
  assert.equal(memory.listFacts({ botId: '10001', scopeType: 'group', scopeId: '10003' }).total, 1);

  // 清空
  handler.receive(groupEvent('/清空记忆', { id: 6 }));
  await waitJobs(handler);
  assert.match(replyText(replies[5]), /已清空 1 条本群记忆/);

  // 空内容与空关键词
  handler.receive(groupEvent('/记住', { id: 7 }));
  await waitJobs(handler);
  assert.match(replyText(replies[6]), /内容不能为空/);
  handler.receive(groupEvent('/忘记', { id: 8 }));
  await waitJobs(handler);
  assert.match(replyText(replies[7]), /请发送「\/忘记/);
});

test('MemoryCommands 在私聊中按用户范围保存记忆', async t => {
  const memory = new MemoryStore();
  t.after(() => memory.close());
  const replies = [];
  const onebot = async (action, params) => { replies.push({ action, params }); };
  const handler = new MemoryCommands(configStore(), memory, { onebot });

  handler.receive(privateEvent('/记住 我的生日是五月', { id: 1 }));
  await waitJobs(handler);
  assert.equal(replies[0].action, 'send_private_msg');
  assert.equal(replies[0].params.user_id, 10002);
  assert.match(replyText(replies[0]), /已记住（#1）：我的生日是五月/);
  const { total, items } = memory.listFacts({ botId: '10001', scopeType: 'user', scopeId: '10002' });
  assert.equal(total, 1);
  assert.equal(items[0].userId, '10002');
  assert.equal(items[0].userName, '小明');
  assert.equal(memory.listFacts({ botId: '10001', scopeType: 'group', scopeId: '10003' }).total, 0);

  handler.receive(privateEvent('/查看记忆', { id: 2 }));
  await waitJobs(handler);
  assert.match(replyText(replies[1]), /你的长期记忆（共 1 条）/);
  assert.match(replyText(replies[1]), /我的生日是五月/);

  handler.receive(privateEvent(`/记住 ${'长'.repeat(401)}`, { id: 3 }));
  await waitJobs(handler);
  assert.match(replyText(replies[2]), /最多 400 字/);

  handler.receive(privateEvent('/清空记忆', { id: 4 }));
  await waitJobs(handler);
  assert.match(replyText(replies[3]), /已清空 1 条个人记忆/);
});

test('MemoryCommands 尊重开关与授权范围', async t => {
  const memory = new MemoryStore();
  t.after(() => memory.close());
  const replies = [];
  const onebot = async (action, params) => { replies.push({ action, params }); };

  const unauthorizedGroup = new MemoryCommands(configStore(), memory, { onebot });
  assert.deepEqual(unauthorizedGroup.receive(groupEvent('/记住 你好', { group: 99999, id: 1 })), { ignored: 'memory_unauthorized' });

  const unauthorizedPrivate = new MemoryCommands(configStore(), memory, { onebot });
  assert.deepEqual(unauthorizedPrivate.receive(privateEvent('/记住 你好', { user: 88888, id: 1 })), { ignored: 'memory_unauthorized' });

  const disabled = new MemoryCommands(configStore({ enabled: false }), memory, { onebot });
  assert.deepEqual(disabled.receive(groupEvent('/记住 你好', { id: 1 })), { ignored: 'memory_unauthorized' });

  const memoryOff = new MemoryCommands(configStore({ longTermMemoryEnabled: false }), memory, { onebot });
  assert.deepEqual(memoryOff.receive(groupEvent('/记住 你好', { id: 1 })), { ignored: 'memory_unauthorized' });

  await Promise.all([waitJobs(unauthorizedGroup), waitJobs(unauthorizedPrivate), waitJobs(disabled), waitJobs(memoryOff)]);
  assert.equal(replies.length, 0);
  assert.equal(memory.listFacts({ botId: '10001', scopeType: 'group', scopeId: '10003' }).total, 0);
});
