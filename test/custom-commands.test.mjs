import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CustomCommandDispatcher,
  CustomCommandStore,
  validateCustomCommandRules
} from '../src/custom-commands.mjs';

function makeDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'custom-commands-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function rule(overrides = {}) {
  return {
    id: 'r1',
    trigger: '/help',
    matchType: 'exact',
    actionType: 'reply',
    content: '帮助内容',
    groups: [],
    allowPrivate: false,
    cooldownSeconds: 0,
    enabled: true,
    ...overrides
  };
}

function configStore(overrides = {}) {
  return {
    config: {
      enabled: true,
      customCommandsEnabled: true,
      allowedGroups: ['12345'],
      allowedPrivateUsers: ['30003'],
      ...overrides
    }
  };
}

function groupEvent(text, overrides = {}) {
  return {
    post_type: 'message',
    message_type: 'group',
    self_id: '10001',
    user_id: '20002',
    group_id: '12345',
    message_id: 1,
    message: [{ type: 'text', data: { text } }],
    ...overrides
  };
}

function privateEvent(text, overrides = {}) {
  return {
    post_type: 'message',
    message_type: 'private',
    self_id: '10001',
    user_id: '30003',
    message_id: 1,
    message: [{ type: 'text', data: { text } }],
    ...overrides
  };
}

function dispatcher(store, overrides = {}) {
  const calls = { onebot: [], ai: [] };
  const options = {
    onebot: async (...args) => { calls.onebot.push(args); },
    onAiPrompt: async (...args) => { calls.ai.push(args); },
    now: () => 1000,
    ...overrides
  };
  return {
    calls,
    dispatcher: new CustomCommandDispatcher(configStore(), store, options)
  };
}

async function settle(d) {
  await Promise.all([...d.jobs]);
}

test('validateCustomCommandRules normalizes defaults and trims fields', () => {
  const [normalized] = validateCustomCommandRules([
    { id: ' a ', trigger: '/hi', content: ' hello ', groups: ['12345', '12345'] }
  ]);
  assert.equal(normalized.id, 'a');
  assert.equal(normalized.trigger, '/hi');
  assert.equal(normalized.content, 'hello');
  assert.deepEqual(normalized.groups, ['12345']);
  assert.equal(normalized.matchType, 'exact');
  assert.equal(normalized.actionType, 'reply');
  assert.equal(normalized.allowPrivate, false);
  assert.equal(normalized.cooldownSeconds, 0);
  assert.equal(normalized.enabled, true);
});

test('validateCustomCommandRules rejects malformed rules', () => {
  const cases = [
    [{ trigger: '/a', content: 'x' }],
    [{ id: 'a', trigger: 'hi', content: 'x' }],
    [{ id: 'a', trigger: ' /hi', content: 'x' }],
    [{ id: 'a', trigger: '/has space', content: 'x' }],
    [{ id: 'a', trigger: '/' + 'x'.repeat(33), content: 'x' }],
    [{ id: 'a', trigger: '/a', content: 'x', matchType: 'fuzzy' }],
    [{ id: 'a', trigger: '/a', content: 'x', actionType: 'send' }],
    [{ id: 'a', trigger: '/a', content: '   ' }],
    [{ id: 'a', trigger: '/a', content: 'x'.repeat(4001) }],
    [{ id: 'a', trigger: '/a', content: 'x', groups: ['1234'] }],
    [{ id: 'a', trigger: '/a', content: 'x', groups: '12345' }],
    [{ id: 'a', trigger: '/a', content: 'x', cooldownSeconds: -1 }],
    [{ id: 'a', trigger: '/a', content: 'x', cooldownSeconds: 3601 }],
    [{ id: 'a', trigger: '/a', content: 'x', cooldownSeconds: 1.5 }],
    'not-an-array'
  ];
  for (const input of cases) {
    assert.throws(() => validateCustomCommandRules(input));
  }
});

test('validateCustomCommandRules enforces case-insensitive trigger uniqueness and id uniqueness', () => {
  assert.throws(() => validateCustomCommandRules([
    rule({ id: 'a', trigger: '/Help' }),
    rule({ id: 'b', trigger: '/help' })
  ]), /trigger 重复/);
  assert.throws(() => validateCustomCommandRules([
    rule({ id: 'same', trigger: '/a' }),
    rule({ id: 'same', trigger: '/b' })
  ]), /id 重复/);
});

test('validateCustomCommandRules caps rules at 100', () => {
  const rules = Array.from({ length: 100 }, (_, i) => rule({ id: `r${i}`, trigger: `/c${i}` }));
  assert.equal(validateCustomCommandRules(rules).length, 100);
  rules.push(rule({ id: 'r100', trigger: '/c100' }));
  assert.throws(() => validateCustomCommandRules(rules), /最多 100/);
});

test('store persists rules and supports add/delete/replaceAll', t => {
  const dir = makeDir(t);
  const store = new CustomCommandStore(dir);
  assert.deepEqual(store.list(), []);

  const added = store.addRule(rule({ id: '', trigger: '/ping', content: 'pong' }));
  assert.match(added.id, /^[a-f0-9]{12}$/);
  assert.equal(store.list().length, 1);

  const reloaded = new CustomCommandStore(dir);
  assert.equal(reloaded.list()[0].trigger, '/ping');

  assert.throws(() => store.addRule(rule({ trigger: '/PING' })), /trigger 重复/);
  assert.equal(store.deleteRule(added.id), true);
  assert.equal(store.deleteRule(added.id), false);
  assert.deepEqual(store.list(), []);

  store.replaceAll([rule({ id: 'x', trigger: '/x', content: 'y' })]);
  assert.equal(store.list()[0].id, 'x');
});

test('store quarantines corrupt JSON and starts empty', t => {
  const dir = makeDir(t);
  writeFileSync(join(dir, 'custom-commands.json'), '{not json');
  const store = new CustomCommandStore(dir);
  assert.deepEqual(store.list(), []);
  assert.ok(readdirSync(dir).some(name => name.startsWith('custom-commands.json.corrupt.')));
});

test('store quarantines JSON whose rules fail validation', t => {
  const dir = makeDir(t);
  writeFileSync(join(dir, 'custom-commands.json'), JSON.stringify({ rules: [{ id: 'a' }] }));
  const store = new CustomCommandStore(dir);
  assert.deepEqual(store.list(), []);
  assert.ok(readdirSync(dir).some(name => name.startsWith('custom-commands.json.corrupt.')));
});

test('store refuses symlink data file', t => {
  const dir = makeDir(t);
  const outside = join(makeDir(t), 'outside.json');
  writeFileSync(outside, '{"rules":[]}');
  symlinkSync(outside, join(dir, 'custom-commands.json'));
  assert.throws(() => new CustomCommandStore(dir), /符号链接/);
  assert.ok(existsSync(outside));
});

test('exact match takes precedence over longest prefix', async t => {
  const store = new CustomCommandStore(makeDir(t));
  store.replaceAll([
    rule({ id: 'prefix', trigger: '/he', matchType: 'prefix', content: 'prefix {{input}}' }),
    rule({ id: 'exact', trigger: '/help', content: 'exact' })
  ]);
  const { dispatcher: d, calls } = dispatcher(store);
  const result = d.receive(groupEvent('/help'));
  assert.equal(result.ruleId, 'exact');
  await settle(d);
  assert.equal(calls.onebot[0][1].message[0].data.text, 'exact');
});

test('longest prefix wins and remainder fills {{input}}', async t => {
  const store = new CustomCommandStore(makeDir(t));
  store.replaceAll([
    rule({ id: 'short', trigger: '/a', matchType: 'prefix', content: 'short {{input}}' }),
    rule({ id: 'long', trigger: '/ab', matchType: 'prefix', content: 'long:{{input}}' })
  ]);
  const { dispatcher: d, calls } = dispatcher(store);
  const result = d.receive(groupEvent('/ab cd'));
  assert.equal(result.ruleId, 'long');
  await settle(d);
  assert.equal(calls.onebot[0][1].message[0].data.text, 'long:cd');
});

test('remainder is appended when template has no {{input}}', async t => {
  const store = new CustomCommandStore(makeDir(t));
  store.replaceAll([rule({ id: 'p', trigger: '/cmd', matchType: 'prefix', content: '固定回复' })]);
  const { dispatcher: d, calls } = dispatcher(store);
  d.receive(groupEvent('/cmd 你好'));
  await settle(d);
  assert.equal(calls.onebot[0][1].message[0].data.text, '固定回复 你好');
});

test('reply dispatch returns accepted synchronously and never calls AI callback', async t => {
  const store = new CustomCommandStore(makeDir(t));
  store.replaceAll([rule({ id: 'r', trigger: '/ping', content: 'pong' })]);
  const { dispatcher: d, calls } = dispatcher(store);
  const result = d.receive(groupEvent('/ping'));
  assert.deepEqual(
    { accepted: result.accepted, plugin: result.plugin, actionType: result.actionType },
    { accepted: true, plugin: 'custom-commands', actionType: 'reply' }
  );
  await settle(d);
  assert.equal(calls.onebot.length, 1);
  assert.equal(calls.onebot[0][0], 'send_group_msg');
  assert.equal(calls.onebot[0][1].group_id, '12345');
  assert.equal(calls.ai.length, 0);
});

test('ai_prompt dispatch invokes callback with rendered prompt and rule', async t => {
  const store = new CustomCommandStore(makeDir(t));
  store.replaceAll([rule({ id: 'ai', trigger: '/问', matchType: 'prefix', actionType: 'ai_prompt', content: '请回答：{{input}}' })]);
  const { dispatcher: d, calls } = dispatcher(store);
  const event = groupEvent('/问 今天天气');
  const result = d.receive(event);
  assert.equal(result.actionType, 'ai_prompt');
  await settle(d);
  assert.equal(calls.onebot.length, 0);
  assert.equal(calls.ai.length, 1);
  assert.equal(calls.ai[0][0], event);
  assert.equal(calls.ai[0][1], '请回答：今天天气');
  assert.equal(calls.ai[0][2].id, 'ai');
});

test('per-rule per-user cooldown blocks repeat until elapsed', async t => {
  const store = new CustomCommandStore(makeDir(t));
  store.replaceAll([rule({ id: 'cd', trigger: '/cd', content: 'ok', cooldownSeconds: 60 })]);
  let clock = 1000;
  const { dispatcher: d, calls } = dispatcher(store, { now: () => clock });

  assert.equal(d.receive(groupEvent('/cd', { message_id: 1 })).accepted, true);
  await settle(d);
  const blocked = d.receive(groupEvent('/cd', { message_id: 2 }));
  assert.equal(blocked.ignored, 'cooldown');
  assert.equal(blocked.ruleId, 'cd');
  assert.equal(calls.onebot.length, 1);

  clock += 60_000;
  assert.equal(d.receive(groupEvent('/cd', { message_id: 3 })).accepted, true);
  await settle(d);
  assert.equal(calls.onebot.length, 2);
});

test('cooldown is scoped per user and per rule', async t => {
  const store = new CustomCommandStore(makeDir(t));
  store.replaceAll([
    rule({ id: 'a', trigger: '/a', content: 'a', cooldownSeconds: 60 }),
    rule({ id: 'b', trigger: '/b', content: 'b', cooldownSeconds: 60 })
  ]);
  const { dispatcher: d } = dispatcher(store);
  assert.equal(d.receive(groupEvent('/a', { message_id: 1 })).accepted, true);
  assert.equal(d.receive(groupEvent('/a', { message_id: 2, user_id: '20099' })).accepted, true);
  assert.equal(d.receive(groupEvent('/b', { message_id: 3 })).accepted, true);
  await settle(d);
});

test('duplicate message_id is ignored', async t => {
  const store = new CustomCommandStore(makeDir(t));
  store.replaceAll([rule({ id: 'r', trigger: '/x', content: 'x' })]);
  const { dispatcher: d, calls } = dispatcher(store);
  assert.equal(d.receive(groupEvent('/x')).accepted, true);
  await settle(d);
  assert.equal(d.receive(groupEvent('/x')).ignored, 'duplicate');
  assert.equal(calls.onebot.length, 1);
});

test('group scoping respects rule groups and whitelist', async t => {
  const store = new CustomCommandStore(makeDir(t));
  store.replaceAll([
    rule({ id: 'scoped', trigger: '/g', content: 'group', groups: ['99999'] }),
    rule({ id: 'all', trigger: '/all', content: 'all' })
  ]);
  const { dispatcher: d, calls } = dispatcher(store);
  assert.equal(d.receive(groupEvent('/g')), null);
  assert.equal(d.receive(groupEvent('/all')).accepted, true);
  await settle(d);
  assert.equal(calls.onebot.length, 1);
});

test('rules with groups allow matching inside that group', async t => {
  const store = new CustomCommandStore(makeDir(t));
  store.replaceAll([rule({ id: 'scoped', trigger: '/g', content: 'group', groups: ['12345'] })]);
  const { dispatcher: d } = dispatcher(store);
  assert.equal(d.receive(groupEvent('/g')).accepted, true);
  await settle(d);
});

test('private events require allowPrivate and private whitelist', async t => {
  const store = new CustomCommandStore(makeDir(t));
  store.replaceAll([
    rule({ id: 'no', trigger: '/no', content: 'no', allowPrivate: false }),
    rule({ id: 'yes', trigger: '/yes', content: 'yes', allowPrivate: true })
  ]);
  const { dispatcher: d, calls } = dispatcher(store);

  assert.equal(d.receive(privateEvent('/no')), null);
  assert.equal(d.receive(privateEvent('/yes', { message_id: 2 })).accepted, true);
  await settle(d);
  assert.equal(calls.onebot[0][0], 'send_private_msg');
  assert.equal(calls.onebot[0][1].user_id, '30003');

  const outsider = dispatcher(store, {
    onebot: async (...args) => calls.onebot.push(args)
  }).dispatcher;
  assert.equal(outsider.receive(privateEvent('/yes', { user_id: '30004', message_id: 3 })), null);
});

test('unwhitelisted group is ignored', async t => {
  const store = new CustomCommandStore(makeDir(t));
  store.replaceAll([rule({ id: 'r', trigger: '/x', content: 'x' })]);
  const { dispatcher: d, calls } = dispatcher(store);
  assert.equal(d.receive(groupEvent('/x', { group_id: '55555' })), null);
  await settle(d);
  assert.equal(calls.onebot.length, 0);
});

test('disabled config or customCommandsEnabled=false ignores everything', async t => {
  const store = new CustomCommandStore(makeDir(t));
  store.replaceAll([rule({ id: 'r', trigger: '/x', content: 'x' })]);

  const disabled = new CustomCommandDispatcher(configStore({ enabled: false }), store, {
    onebot: async () => {}, now: () => 1000
  });
  assert.equal(disabled.receive(groupEvent('/x')), null);

  const off = new CustomCommandDispatcher(configStore({ customCommandsEnabled: false }), store, {
    onebot: async () => {}, now: () => 1000
  });
  assert.equal(off.receive(groupEvent('/x')), null);
});

test('disabled rule is skipped', async t => {
  const store = new CustomCommandStore(makeDir(t));
  store.replaceAll([rule({ id: 'r', trigger: '/x', content: 'x', enabled: false })]);
  const { dispatcher: d, calls } = dispatcher(store);
  assert.equal(d.receive(groupEvent('/x')), null);
  await settle(d);
  assert.equal(calls.onebot.length, 0);
});

test('non-command text and unrelated media are ignored', async t => {
  const store = new CustomCommandStore(makeDir(t));
  store.replaceAll([rule({ id: 'r', trigger: '/x', content: 'x' })]);
  const { dispatcher: d } = dispatcher(store);
  assert.equal(d.receive(groupEvent('普通聊天')), null);
  assert.equal(d.receive(groupEvent('', { message: [{ type: 'video', data: {} }] })), null);
  assert.equal(d.receive(groupEvent('完全不匹配的指令')), null);
});

test('text with image segment still permits command match', async t => {
  const store = new CustomCommandStore(makeDir(t));
  store.replaceAll([rule({ id: 'r', trigger: '/x', content: 'x' })]);
  const { dispatcher: d } = dispatcher(store);
  const event = groupEvent('/x', {
    message: [
      { type: 'text', data: { text: '/x' } },
      { type: 'image', data: { file: 'a.jpg' } }
    ]
  });
  assert.equal(d.receive(event).accepted, true);
  await settle(d);
});

test('invalid event shape is ignored', async t => {
  const store = new CustomCommandStore(makeDir(t));
  store.replaceAll([rule({ id: 'r', trigger: '/x', content: 'x' })]);
  const { dispatcher: d } = dispatcher(store);
  assert.equal(d.receive(null), null);
  assert.equal(d.receive(groupEvent('/x', { post_type: 'notice' })), null);
  assert.equal(d.receive(groupEvent('/x', { message_id: null })), null);
  assert.equal(d.receive(groupEvent('/x', { self_id: '20002' })), null);
});

test('close stops dispatch and clears pending state', async t => {
  const store = new CustomCommandStore(makeDir(t));
  store.replaceAll([rule({ id: 'r', trigger: '/x', content: 'x' })]);
  const { dispatcher: d, calls } = dispatcher(store);
  assert.equal(d.receive(groupEvent('/x')).accepted, true);
  await settle(d);
  d.close();
  assert.equal(d.receive(groupEvent('/x', { message_id: 2 })), null);
  assert.equal(calls.onebot.length, 1);
});
