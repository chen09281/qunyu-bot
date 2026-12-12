import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultConfig, normalizeGroup, normalizeGroups, publicConfig, validatePatch, openStore } from '../src/config.mjs';

const folder = async t => {
  const dir = await mkdtemp(join(tmpdir(), 'qqbot-config-ext-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
};

test('默认配置包含全部自动化与媒体开关', () => {
  const config = defaultConfig();
  for (const key of ['longTermMemoryEnabled', 'knowledgeBaseEnabled', 'remindersEnabled', 'customCommandsEnabled',
    'webSummaryEnabled', 'forwardReadingEnabled', 'fileReadingEnabled', 'pokeEnabled']) {
    assert.equal(config[key], true, key);
  }
  for (const key of ['welcomeEnabled', 'requestNotifyAdminEnabled', 'voiceTranscriptionEnabled', 'groupContextWindowEnabled']) {
    assert.equal(config[key], false, key);
  }
  assert.equal(config.groupContextWindowSize, 12);
  assert.equal(config.welcomeTemplate, '欢迎 {{user}} 加入本群！发送 /帮助 可查看可用功能～');
  assert.equal(config.requestAutoApproveKeyword, '');
  assert.equal(config.adminAlertQq, '');
  assert.equal(config.asrUrl, '');
  assert.equal(config.asrApiKey, '');
  assert.equal(config.asrModel, 'whisper-1');
});

test('旧版配置文件缺少新字段时按默认值加载且群白名单结构保持不变', async t => {
  const dir = await folder(t);
  await writeFile(join(dir, 'config.json'), JSON.stringify({
    enabled: true,
    deepseekKey: 'legacy-key',
    allowedGroups: ['123456789', { id: '987654321', ds: false }]
  }));
  const store = await openStore(dir, 'password8');
  assert.equal(store.config.longTermMemoryEnabled, true);
  assert.equal(store.config.knowledgeBaseEnabled, true);
  assert.equal(store.config.welcomeEnabled, false);
  assert.equal(store.config.pokeEnabled, true);
  assert.equal(store.config.groupContextWindowSize, 12);
  assert.equal(store.config.asrModel, 'whisper-1');
  assert.equal(store.config.asrApiKey, '');
  // 旧群规则不会被写入额外的 welcome 字段。
  assert.deepEqual(store.config.allowedGroups, [
    { id: '123456789', ds: true, video: true, scheduledChat: true },
    { id: '987654321', ds: false, video: true, scheduledChat: true }
  ]);
  const persisted = JSON.parse(await readFile(join(dir, 'config.json'), 'utf8'));
  assert.equal(persisted.groupContextWindowEnabled, false);
  assert.equal(persisted.voiceTranscriptionEnabled, false);
  assert.deepEqual(persisted.allowedGroups, store.config.allowedGroups);
});

test('群级 welcome 关闭状态可持久化并在重新加载后保留', async t => {
  const dir = await folder(t);
  await writeFile(join(dir, 'config.json'), JSON.stringify({
    ...defaultConfig(),
    allowedGroups: [{ id: '123456789', ds: true, video: true, scheduledChat: true, welcome: false }]
  }));
  const store = await openStore(dir, 'password8');
  assert.deepEqual(store.config.allowedGroups, [
    { id: '123456789', ds: true, video: true, scheduledChat: true, welcome: false }
  ]);
  const persisted = JSON.parse(await readFile(join(dir, 'config.json'), 'utf8'));
  assert.equal(persisted.allowedGroups[0].welcome, false);
});

test('publicConfig 隐藏 ASR 密钥并仅暴露是否已配置', () => {
  const config = validatePatch(defaultConfig(), { asrApiKey: 'PRIVATE_ASR_SECRET', asrUrl: 'https://asr.example.com/v1' });
  const pub = publicConfig(config);
  assert.equal(pub.asrApiKey, undefined);
  assert.equal(pub.asrApiKeyConfigured, true);
  assert.equal(pub.asrUrl, 'https://asr.example.com/v1');
  assert.equal(JSON.stringify(pub).includes('PRIVATE_ASR_SECRET'), false);
  assert.equal(publicConfig(defaultConfig()).asrApiKeyConfigured, false);
});

test('群白名单 welcome 默认为开启，显式关闭后旧编辑器漏传该字段也不会重开', () => {
  assert.notEqual(normalizeGroup('123456789').welcome, false);
  assert.notEqual(normalizeGroup({ id: '123456789' }).welcome, false);
  const off = validatePatch(defaultConfig(), { allowedGroups: [{ id: '123456789', welcome: false }] });
  assert.deepEqual(off.allowedGroups, [{ id: '123456789', ds: true, video: true, scheduledChat: true, welcome: false }]);
  // 旧版编辑器只提交群号或 ds/video/scheduledChat，welcome 沿用上次的关闭状态。
  const kept = validatePatch(off, { allowedGroups: [{ id: '123456789', ds: true }] });
  assert.equal(kept.allowedGroups[0].welcome, false);
  assert.equal(validatePatch(off, { allowedGroups: ['123456789'] }).allowedGroups[0].welcome, false);
  // 显式重新开启后恢复缺省开启。
  const on = validatePatch(kept, { allowedGroups: [{ id: '123456789', welcome: true }] });
  assert.equal(on.allowedGroups[0].welcome, true);
  assert.notEqual(validatePatch(on, { allowedGroups: ['123456789'] }).allowedGroups[0].welcome, false);
  // 新加入的群默认开启，scheduledChat 的沿用逻辑不受影响。
  const mixed = validatePatch(defaultConfig(), {
    allowedGroups: ['123456789', { id: '987654321', welcome: false }]
  });
  assert.notEqual(mixed.allowedGroups[0].welcome, false);
  assert.equal(mixed.allowedGroups[1].welcome, false);
  const scheduled = validatePatch(defaultConfig(), { allowedGroups: [{ id: '123456789', scheduledChat: false }] });
  assert.equal(validatePatch(scheduled, { allowedGroups: ['123456789'] }).allowedGroups[0].scheduledChat, false);
  assert.throws(() => validatePatch(defaultConfig(), { allowedGroups: [{ id: '123456789', welcome: 'false' }] }), /入群欢迎开关必须是布尔值/);
  assert.throws(() => validatePatch(defaultConfig(), { allowedGroups: [{ id: '123456789', welcome: 1 }] }), /入群欢迎开关必须是布尔值/);
});

test('新布尔开关必须是布尔值', () => {
  for (const key of ['longTermMemoryEnabled', 'knowledgeBaseEnabled', 'remindersEnabled', 'customCommandsEnabled',
    'webSummaryEnabled', 'forwardReadingEnabled', 'fileReadingEnabled', 'welcomeEnabled', 'pokeEnabled',
    'requestNotifyAdminEnabled', 'voiceTranscriptionEnabled', 'groupContextWindowEnabled']) {
    assert.throws(() => validatePatch(defaultConfig(), { [key]: 'yes' }), /必须是布尔值/, key);
    assert.throws(() => validatePatch(defaultConfig(), { [key]: 1 }), /必须是布尔值/, key);
    assert.equal(validatePatch(defaultConfig(), { [key]: false })[key], false);
  }
});

test('群聊上下文窗口大小限制在 3–25 的整数', () => {
  assert.equal(validatePatch(defaultConfig(), { groupContextWindowSize: 3 }).groupContextWindowSize, 3);
  assert.equal(validatePatch(defaultConfig(), { groupContextWindowSize: 25 }).groupContextWindowSize, 25);
  for (const value of [2, 26, 12.5, '12', null]) {
    assert.throws(() => validatePatch(defaultConfig(), { groupContextWindowSize: value }), /groupContextWindowSize 必须为 3–25 的整数/);
  }
});

test('欢迎模板、自动通过关键词、管理员 QQ 与 ASR 配置校验', () => {
  assert.equal(validatePatch(defaultConfig(), { welcomeTemplate: 'x'.repeat(500) }).welcomeTemplate, 'x'.repeat(500));
  assert.throws(() => validatePatch(defaultConfig(), { welcomeTemplate: 'x'.repeat(501) }), /welcomeTemplate 格式错误或过长/);
  assert.equal(validatePatch(defaultConfig(), { requestAutoApproveKeyword: 'x'.repeat(100) }).requestAutoApproveKeyword, 'x'.repeat(100));
  assert.throws(() => validatePatch(defaultConfig(), { requestAutoApproveKeyword: 'x'.repeat(101) }), /最多 100 个字符/);
  assert.equal(validatePatch(defaultConfig(), { adminAlertQq: '' }).adminAlertQq, '');
  assert.equal(validatePatch(defaultConfig(), { adminAlertQq: '12345' }).adminAlertQq, '12345');
  for (const value of ['1234', 'abc12345', '123456789012345678901']) {
    assert.throws(() => validatePatch(defaultConfig(), { adminAlertQq: value }), /管理员提醒 QQ 号/);
  }
  assert.equal(validatePatch(defaultConfig(), { asrUrl: '' }).asrUrl, '');
  assert.equal(validatePatch(defaultConfig(), { asrUrl: 'https://asr.example.com/v1/' }).asrUrl, 'https://asr.example.com/v1');
  for (const value of ['not a url', 'ftp://asr.example.com', 'https://user:pass@asr.example.com']) {
    assert.throws(() => validatePatch(defaultConfig(), { asrUrl: value }), /语音转写服务地址/);
  }
  assert.equal(validatePatch(defaultConfig(), { asrModel: '' }).asrModel, '');
  assert.equal(validatePatch(defaultConfig(), { asrModel: 'whisper-large-v3' }).asrModel, 'whisper-large-v3');
  assert.throws(() => validatePatch(defaultConfig(), { asrModel: 'x'.repeat(101) }), /最多 100 个字符/);
  assert.throws(() => validatePatch(defaultConfig(), { asrApiKey: 'line1\nline2' }), /不能包含换行/);
});

test('更新时提交空白 ASR 密钥保留原密钥，与 SMTP 授权码一致', () => {
  const config = validatePatch(defaultConfig(), { asrApiKey: 'PRIVATE_ASR_SECRET' });
  for (const blank of ['', '   ', '\t']) {
    const next = validatePatch(config, { asrApiKey: blank });
    assert.equal(next.asrApiKey, 'PRIVATE_ASR_SECRET');
  }
  // 新配置允许暂时留空，之后再填写。
  assert.equal(validatePatch(defaultConfig(), { asrApiKey: '' }).asrApiKey, '');
  assert.equal(validatePatch(config, { asrApiKey: ' NEXT_SECRET ' }).asrApiKey, 'NEXT_SECRET');
});

test('保存后 ASR 密钥写入磁盘且公开配置不含明文', async t => {
  const dir = await folder(t);
  const store = await openStore(dir, 'password8');
  const pub = store.save({ asrApiKey: 'PRIVATE_ASR_SECRET', asrUrl: 'https://asr.example.com/v1', voiceTranscriptionEnabled: true });
  assert.equal(pub.asrApiKey, undefined);
  assert.equal(pub.asrApiKeyConfigured, true);
  const persisted = JSON.parse(await readFile(join(dir, 'config.json'), 'utf8'));
  assert.equal(persisted.asrApiKey, 'PRIVATE_ASR_SECRET');
  assert.equal(persisted.voiceTranscriptionEnabled, true);
  // 旧配置里不带 asrApiKey 时视为未配置。
  assert.deepEqual(normalizeGroups([{ id: '123456789' }]).map(g => g.id), ['123456789']);
});
