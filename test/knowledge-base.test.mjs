import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { KnowledgeBase, KnowledgeCommands, parseKnowledgeCommand } from '../src/knowledge-base.mjs';

const tempDir = t => {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-knowledge-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('知识条目增删改查与字段校验', t => {
  const kb = new KnowledgeBase(':memory:');
  t.after(() => kb.close());

  const entry = kb.addEntry({ title: '群活动规则', tags: '活动,规则', content: '每周六晚八点在群内举行活动。' });
  assert.equal(entry.scopeId, 'all');
  assert.equal(entry.enabled, true);
  assert.equal(entry.tags, '活动,规则');
  assert.ok(entry.id > 0);
  assert.equal(kb.listEntries().total, 1);

  const updated = kb.updateEntry(entry.id, { title: '群活动说明', content: '改为每周日晚八点。', enabled: false });
  assert.equal(updated.title, '群活动说明');
  assert.equal(updated.enabled, false);
  assert.equal(kb.listEntries({ scopeId: 'all' }).items[0].title, '群活动说明');
  assert.equal(kb.updateEntry(99999, { title: '不存在' }), null);

  assert.equal(kb.deleteEntry(entry.id), true);
  assert.equal(kb.deleteEntry(entry.id), false);
  assert.equal(kb.listEntries().total, 0);

  assert.throws(() => kb.addEntry({ title: '', content: 'x' }), /标题/);
  assert.throws(() => kb.addEntry({ title: 'x'.repeat(121), content: 'x' }), /标题/);
  assert.throws(() => kb.addEntry({ title: '标题', content: '' }), /正文/);
  assert.throws(() => kb.addEntry({ title: '标题', content: 'x'.repeat(4001) }), /正文/);
  assert.throws(() => kb.addEntry({ title: '标题', content: '正文', tags: 'x'.repeat(201) }), /标签/);
  assert.throws(() => kb.addEntry({ title: '标题', content: '正文', scopeId: '1234' }), /范围/);
  assert.throws(() => kb.addEntry({ title: '标题', content: '正文', scopeId: 'not-a-group' }), /范围/);
});

test('数据库文件权限、符号链接防护与重开持久化', t => {
  const dir = tempDir(t);
  const kb = new KnowledgeBase(dir);
  kb.addEntry({ title: '持久化条目', content: '重开后仍应存在。' });
  kb.close();
  assert.equal(statSync(join(dir, 'knowledge.sqlite')).mode & 0o777, 0o600);

  const reopened = new KnowledgeBase(dir);
  t.after(() => reopened.close());
  assert.equal(reopened.listEntries().items[0].title, '持久化条目');

  const linkDir = tempDir(t);
  mkdirSync(linkDir, { recursive: true });
  writeFileSync(join(linkDir, 'target.sqlite'), '');
  symlinkSync(join(linkDir, 'target.sqlite'), join(linkDir, 'knowledge.sqlite'));
  assert.throws(() => new KnowledgeBase(linkDir), /符号链接/);
});

test('中文与英文检索覆盖 1-2 字短词和 3 字以上 FTS 查询', t => {
  const kb = new KnowledgeBase(':memory:');
  t.after(() => kb.close());
  kb.addEntry({ title: '抽奖说明', tags: '福利', content: '参与抽奖请阅读本说明。' });
  kb.addEntry({ title: '活动规则', tags: '活动', content: '每周六晚八点开始。' });
  kb.addEntry({ title: 'Deploy Guide', tags: 'ops', content: 'Use npm run deploy to publish.' });

  assert.deepEqual(kb.searchRelevant({ query: '奖' }).map(e => e.title), ['抽奖说明']);
  assert.deepEqual(kb.searchRelevant({ query: '抽奖' }).map(e => e.title), ['抽奖说明']);
  assert.deepEqual(kb.searchRelevant({ query: '活动规则' }).map(e => e.title), ['活动规则']);
  assert.deepEqual(kb.searchRelevant({ query: 'deploy' }).map(e => e.title), ['Deploy Guide']);
  assert.deepEqual(kb.searchRelevant({ query: 'np' }).map(e => e.title), ['Deploy Guide']);
  assert.deepEqual(kb.searchRelevant({ query: '完全不存在的词' }), []);
  assert.deepEqual(kb.searchRelevant({ query: '' }), []);
});

test('无空格中文长句可命中短标题条目', t => {
  const kb = new KnowledgeBase(':memory:');
  t.after(() => kb.close());
  kb.addEntry({ title: '门禁卡', content: '在三楼前台领取' });
  kb.addEntry({ title: '报销', content: '每月 5 号前提交' });

  assert.deepEqual(kb.searchRelevant({ query: '门禁卡在哪领' }).map(e => e.title), ['门禁卡']);
  assert.deepEqual(kb.searchRelevant({ query: '请问差旅怎么报销' }).map(e => e.title), ['报销']);
});

test('FTS 索引随更新与删除同步，不会命中旧内容', t => {
  const kb = new KnowledgeBase(':memory:');
  t.after(() => kb.close());
  const entry = kb.addEntry({ title: '旧标题', content: '旧正文关键词甲。' });
  assert.equal(kb.searchRelevant({ query: '关键词甲' }).length, 1);

  kb.updateEntry(entry.id, { title: '新标题', content: '新正文关键词乙。' });
  assert.equal(kb.searchRelevant({ query: '关键词甲' }).length, 0);
  assert.equal(kb.searchRelevant({ query: '关键词乙' }).length, 1);

  kb.deleteEntry(entry.id);
  assert.equal(kb.searchRelevant({ query: '关键词乙' }).length, 0);
});

test('群范围与全局范围互相隔离，群条目优先返回', t => {
  const kb = new KnowledgeBase(':memory:');
  t.after(() => kb.close());
  const global = kb.addEntry({ title: '全局规则总则', content: '所有群都适用的规则。' });
  const local = kb.addEntry({ scopeId: '10003', title: '本群规则', content: '本群专用的补充规则。' });
  const other = kb.addEntry({ scopeId: '10005', title: '他群规则', content: '其他群的私有规则。' });

  const mine = kb.searchRelevant({ groupId: '10003', query: '规则' });
  assert.deepEqual(mine.map(e => e.id), [local.id, global.id]);
  assert.ok(!mine.some(e => e.id === other.id));

  const theirs = kb.searchRelevant({ groupId: '10005', query: '规则' });
  assert.deepEqual(theirs.map(e => e.id), [other.id, global.id]);

  const anonymous = kb.searchRelevant({ query: '规则' });
  assert.deepEqual(anonymous.map(e => e.id), [global.id]);

  kb.updateEntry(local.id, { enabled: false });
  assert.deepEqual(kb.searchRelevant({ groupId: '10003', query: '规则' }).map(e => e.id), [global.id]);
  assert.deepEqual(kb.searchRelevant({ groupId: '10003', query: '专' }).map(e => e.id), []);
});

test('检索结果受 limit 与 maxChars 限制，参考资料格式稳定', t => {
  const kb = new KnowledgeBase(':memory:');
  t.after(() => kb.close());
  kb.addEntry({ title: '长文甲', content: '知'.repeat(500) });
  kb.addEntry({ title: '短文', content: '知识补充。' });

  assert.equal(kb.searchRelevant({ query: '知', limit: 1 }).length, 1);
  const capped = kb.searchRelevant({ query: '长文甲', maxChars: 40 });
  assert.equal(capped.length, 1);
  assert.equal(capped[0].content.length, 40);

  const note = kb.buildPromptNote('', '知识补充');
  assert.match(note, /^\[群知识库参考资料（如适用请优先依据回答）\]/);
  assert.match(note, /【短文】/);
  assert.equal(kb.buildPromptNote('', '完全没有'), '');
  assert.equal(kb.buildPromptNote('', ''), '');
});

test('解析知识库指令及各别名', () => {
  const event = text => ({ self_id: '10001', message: [{ type: 'text', data: { text } }] });
  assert.deepEqual(parseKnowledgeCommand(event('/知识库')), { action: 'help' });
  assert.deepEqual(parseKnowledgeCommand(event('/kb 帮助')), { action: 'help' });
  assert.deepEqual(parseKnowledgeCommand(event('/知识库 列表')), { action: 'list' });
  assert.deepEqual(parseKnowledgeCommand(event('/知识库 查 活动')), { action: 'search', query: '活动' });
  assert.deepEqual(parseKnowledgeCommand(event('/知识库 查')), { action: 'search', query: '' });
  assert.deepEqual(parseKnowledgeCommand(event('/知识库 添加 标题|正文|可含竖线')), { action: 'add', title: '标题', content: '正文|可含竖线' });
  assert.deepEqual(parseKnowledgeCommand(event('/知识库 添加 只有标题')), { action: 'add', title: '只有标题', content: '' });
  assert.deepEqual(parseKnowledgeCommand(event('/知识库 删 12')), { action: 'delete', id: 12 });
  assert.deepEqual(parseKnowledgeCommand(event('/知识库 删')), { action: 'delete', id: null });
  assert.deepEqual(parseKnowledgeCommand(event('/知识库 啊啊')), { action: 'unknown', arg: '啊啊' });
  assert.equal(parseKnowledgeCommand(event('普通聊天 /知识库 列表')), null);
});

function commandFixture(t) {
  const kb = new KnowledgeBase(':memory:');
  const sent = [];
  const store = { config: { enabled: true, knowledgeBaseEnabled: true, allowedGroups: ['10003'], allowedPrivateUsers: ['20002'] } };
  const commands = new KnowledgeCommands(store, kb, {
    onebot: async (action, params) => { sent.push({ action, params }); },
  });
  t.after(() => { commands.close(); kb.close(); });
  const textOf = call => (call.params.message || []).filter(s => s.type === 'text').map(s => s.data.text).join('');
  const event = (text, extra = {}) => ({
    self_id: '10001', post_type: 'message', message_type: 'group', group_id: '10003',
    user_id: '20002', message_id: 1, sender: { role: 'admin' },
    message: [{ type: 'text', data: { text } }], ...extra,
  });
  const send = async (text, extra = {}) => {
    const result = commands.receive(event(text, extra));
    await Promise.all(commands.jobs);
    return result;
  };
  return { kb, store, commands, sent, textOf, send, event };
}

test('群内管理员可添加、检索、删除条目，普通成员只能查看', async t => {
  const f = commandFixture(t);
  const added = await f.send('/知识库 添加 群规|每周六晚八点活动');
  assert.equal(added.accepted, true);
  assert.match(f.textOf(f.sent.at(-1)), /已添加知识条目/);
  assert.equal(f.kb.listEntries({ scopeId: '10003' }).total, 1);

  await f.send('/知识库 列表');
  assert.match(f.textOf(f.sent.at(-1)), /群规/);

  await f.send('/知识库 查 活动', { sender: { role: 'member' } });
  assert.match(f.textOf(f.sent.at(-1)), /知识库检索/);
  assert.match(f.textOf(f.sent.at(-1)), /每周六晚八点活动/);

  await f.send('/知识库 添加 成员条目|不应写入', { sender: { role: 'member' } });
  assert.match(f.textOf(f.sent.at(-1)), /管理员权限/);
  assert.equal(f.kb.listEntries({ scopeId: '10003' }).total, 1);

  const entry = f.kb.listEntries({ scopeId: '10003' }).items[0];
  await f.send(`/知识库 删 ${entry.id}`, { sender: { role: 'member' } });
  assert.match(f.textOf(f.sent.at(-1)), /管理员权限/);
  assert.equal(f.kb.listEntries({ scopeId: '10003' }).total, 1);

  await f.send(`/知识库 删 ${entry.id}`);
  assert.match(f.textOf(f.sent.at(-1)), /已删除知识条目/);
  assert.equal(f.kb.listEntries({ scopeId: '10003' }).total, 0);
});

test('群管理员不能删除全局或其他群条目', async t => {
  const f = commandFixture(t);
  const global = f.kb.addEntry({ title: '全局条目', content: '全局内容。' });
  const other = f.kb.addEntry({ scopeId: '10005', title: '他群条目', content: '他群内容。' });

  await f.send(`/知识库 删 ${global.id}`);
  assert.match(f.textOf(f.sent.at(-1)), /只能删除本群/);
  assert.equal(f.kb.entry(global.id).id, global.id);

  await f.send(`/知识库 删 ${other.id}`);
  assert.match(f.textOf(f.sent.at(-1)), /只能删除本群/);
  assert.equal(f.kb.entry(other.id).id, other.id);
});

test('私聊白名单可直接添加全局条目并删除，未授权用户被忽略', async t => {
  const f = commandFixture(t);
  await f.send('/知识库 添加 全局说明|所有群共享', { message_type: 'private', group_id: undefined });
  assert.match(f.textOf(f.sent.at(-1)), /全局/);
  const entry = f.kb.listEntries({ scopeId: 'all' }).items[0];
  assert.ok(entry);

  await f.send('/知识库 查 共享', { message_type: 'private', group_id: undefined, user_id: '29999' });
  assert.equal(f.sent.filter(call => call.action === 'send_private_msg').length, 1);

  const ignored = f.commands.receive(f.event('/知识库 列表', { message_type: 'private', group_id: undefined, user_id: '29999' }));
  assert.equal(ignored.ignored, 'knowledge_unauthorized');

  await f.send(`/知识库 删 ${entry.id}`, { message_type: 'private', group_id: undefined });
  assert.match(f.textOf(f.sent.at(-1)), /已删除知识条目/);
});

test('配置关闭、插件关闭或群未授权时不响应，切换登录账号可正常响应', async t => {
  const f = commandFixture(t);
  f.store.config.knowledgeBaseEnabled = false;
  assert.equal(f.commands.receive(f.event('/知识库 列表')).ignored, 'knowledge_base_disabled');

  f.store.config.knowledgeBaseEnabled = true;
  f.store.config.enabled = false;
  assert.equal(f.commands.receive(f.event('/知识库 列表')).ignored, 'disabled');

  f.store.config.enabled = true;
  assert.equal(f.commands.receive(f.event('/知识库 列表', { group_id: '10099' })).ignored, 'knowledge_unauthorized');

  f.store.config.botId = '19999';
  const switched = await f.send('/知识库 列表', { self_id: '3865033985' });
  assert.equal(switched.accepted, true);
});
