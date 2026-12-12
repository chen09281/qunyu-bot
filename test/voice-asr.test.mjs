import test from 'node:test';
import assert from 'node:assert/strict';
import { extractVoiceSegment, resolveAsrConfig, transcribeVoiceMessage } from '../src/voice-asr.mjs';

const event = (message, fields = {}) => ({
  post_type: 'message', message_type: 'group', self_id: 10001, user_id: 10002,
  group_id: 10003, message_id: 1, message, ...fields
});
const record = (data = {}) => ({
  type: 'record',
  data: { file: 'voice.amr', url: 'https://multimedia.nt.qq.com.cn/download?fileid=voice', ...data }
});
const reply = { type: 'reply', data: { id: '-123' } };
const asrConfig = (patch = {}) => ({
  voiceTranscriptionEnabled: true,
  asrUrl: 'https://asr.example.com/v1',
  asrApiKey: 'sk-asr-secret-12345678',
  asrModel: 'whisper-large-v3',
  ...patch
});

test('语音段提取支持数组与 CQ 字符串，并解析 get_record 链接', async () => {
  const calls = [];
  const onebot = async (action, params) => {
    calls.push({ action, params });
    return { url: 'https://cdn.example.com/voice.mp3' };
  };

  assert.deepEqual(await extractVoiceSegment(event([record()]), onebot), {
    file: 'voice.amr', url: 'https://cdn.example.com/voice.mp3'
  });
  assert.deepEqual(calls[0], { action: 'get_record', params: { file: 'voice.amr', out_format: 'mp3' } });

  calls.length = 0;
  const cq = await extractVoiceSegment(event('[CQ:record,file=voice.amr,url=https://cdn.example.com/cq.mp3]'), onebot);
  assert.equal(cq.file, 'voice.amr');
  assert.equal(cq.url, 'https://cdn.example.com/voice.mp3');

  assert.equal(await extractVoiceSegment(event([{ type: 'text', data: { text: '没有语音' } }]), onebot), null);
  assert.equal((await extractVoiceSegment(event([record()]), null))?.file, 'voice.amr');
  assert.equal(await extractVoiceSegment(event([record({ file: '', url: '' })]), null), null);
});

test('无直发语音时通过 get_msg 读取引用语音，并拒绝跨群引用', async () => {
  const calls = [];
  const onebot = async (action, params) => {
    calls.push({ action, params });
    if (action === 'get_msg') {
      return { group_id: 10003, message_type: 'group', message: [record({ file: 'reply.amr' })] };
    }
    return { url: 'https://cdn.example.com/reply.mp3' };
  };

  assert.deepEqual(await extractVoiceSegment(event([reply]), onebot), {
    file: 'reply.amr', url: 'https://cdn.example.com/reply.mp3'
  });
  assert.deepEqual(calls.map(item => item.action), ['get_msg', 'get_record']);
  assert.deepEqual(calls[0].params, { message_id: '-123' });

  calls.length = 0;
  const foreign = async action => action === 'get_msg'
    ? { group_id: 99999, message_type: 'group', message: [record()] }
    : { url: 'https://cdn.example.com/reply.mp3' };
  assert.equal(await extractVoiceSegment(event([reply]), foreign), null);
  assert.equal(calls.some(item => item.action === 'get_record'), false);

  assert.equal(await extractVoiceSegment(event([reply]), async () => { throw new Error('get_msg failed'); }), null);
  assert.equal(await extractVoiceSegment(event([reply], { message_type: 'private' }), async () => ({
    message_type: 'group', group_id: 10003, message: [record()]
  })), null);
});

test('get_record 在 out_format 不受支持时回退到普通参数', async () => {
  const calls = [];
  const onebot = async (action, params) => {
    calls.push(params);
    if (params.out_format) throw new Error('unsupported out_format');
    return { file: '/tmp/voice.mp3', url: 'https://cdn.example.com/fallback.mp3' };
  };

  assert.deepEqual(await extractVoiceSegment(event([record()]), onebot), {
    file: '/tmp/voice.mp3', url: 'https://cdn.example.com/fallback.mp3'
  });
  assert.deepEqual(calls, [
    { file: 'voice.amr', out_format: 'mp3' },
    { file: 'voice.amr' }
  ]);
});

test('转写配置优先使用 ASR 专用地址，未配置时回退 OpenAI', () => {
  assert.equal(resolveAsrConfig({ ...asrConfig(), voiceTranscriptionEnabled: false }), null);
  assert.equal(resolveAsrConfig({ ...asrConfig(), asrUrl: '' }), null);
  assert.equal(resolveAsrConfig({ ...asrConfig(), asrApiKey: '' }), null);
  assert.equal(resolveAsrConfig({ ...asrConfig(), asrUrl: 'not a url' }), null);

  assert.deepEqual(resolveAsrConfig(asrConfig({ asrUrl: 'https://asr.example.com/v1/' })), {
    baseUrl: 'https://asr.example.com/v1', apiKey: 'sk-asr-secret-12345678',
    model: 'whisper-large-v3', language: 'zh'
  });
  assert.equal(resolveAsrConfig(asrConfig({ asrModel: '' })).model, 'whisper-1');

  assert.deepEqual(resolveAsrConfig({
    voiceTranscriptionEnabled: true, asrUrl: '', asrApiKey: '',
    openaiUrl: 'https://api.openai.com/v1', openaiKey: 'sk-openai-secret-1234'
  }), {
    baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-openai-secret-1234',
    model: 'whisper-1', language: 'zh'
  });
  // ASR 地址已填写但缺少专用密钥时，不擅自使用另一服务的密钥。
  assert.equal(resolveAsrConfig({
    voiceTranscriptionEnabled: true, asrUrl: 'https://asr.example.com/v1', asrApiKey: '',
    openaiUrl: 'https://api.openai.com/v1', openaiKey: 'sk-openai-secret-1234'
  }), null);
});

test('以 multipart FormData 调用 /audio/transcriptions 并返回识别文字', async () => {
  const onebot = async () => ({ url: 'https://cdn.example.com/voice.mp3' });
  let captured;
  const fetchImpl = async (url, options) => {
    captured = { url, options };
    return { ok: true, status: 200, text: async () => JSON.stringify({ text: '  你好，世界。  ' }) };
  };

  const result = await transcribeVoiceMessage(event([record()]), asrConfig(), onebot, {
    fetchImpl, downloadAudio: async () => Buffer.from('fake-mp3-bytes')
  });

  assert.deepEqual(result, { text: '你好，世界。', source: 'voice' });
  assert.equal(captured.url, 'https://asr.example.com/v1/audio/transcriptions');
  assert.equal(captured.options.method, 'POST');
  assert.equal(captured.options.headers.Authorization, 'Bearer sk-asr-secret-12345678');
  assert.ok(captured.options.body instanceof FormData);
  assert.ok(captured.options.signal instanceof AbortSignal);

  const form = captured.options.body;
  assert.equal(form.get('model'), 'whisper-large-v3');
  assert.equal(form.get('response_format'), 'json');
  assert.equal(form.get('language'), 'zh');
  const file = form.get('file');
  assert.equal(file.name, 'voice.mp3');
  assert.equal(file.type, 'audio/mpeg');
  assert.equal(await file.text(), 'fake-mp3-bytes');
});

test('没有语音段返回 null，未开启转写则直接报错', async () => {
  const onebot = async () => ({ url: 'https://cdn.example.com/voice.mp3' });
  assert.equal(await transcribeVoiceMessage(
    event([{ type: 'text', data: { text: '普通消息' } }]), asrConfig(), onebot,
    { fetchImpl: async () => { throw new Error('不应请求'); }, downloadAudio: async () => Buffer.from('x') }
  ), null);
  await assert.rejects(transcribeVoiceMessage(
    event([record()]), asrConfig({ voiceTranscriptionEnabled: false }), onebot
  ), /未启用|未配置/);
});

test('下载音频超过大小上限时拒绝请求上游', async () => {
  let fetched = 0;
  await assert.rejects(transcribeVoiceMessage(
    event([record()]),
    asrConfig({ asrUrl: 'https://asr.example.com/v1' }),
    async () => ({ url: 'https://cdn.example.com/voice.mp3' }),
    {
      fetchImpl: async () => { fetched++; return { ok: true, status: 200, text: async () => '{}' }; },
      downloadAudio: async () => Buffer.alloc(16 * 1024 * 1024),
      maxBytes: 15 * 1024 * 1024
    }
  ), /大小限制/);
  assert.equal(fetched, 0);
});

test('拒绝内网或非公网语音链接，不发起下载请求', async () => {
  for (const url of [
    'http://127.0.0.1:8080/voice.mp3',
    'http://10.0.0.8/voice.mp3',
    'http://192.168.1.9/voice.mp3',
    'http://169.254.169.254/latest/meta-data',
    'file:///tmp/private.mp3'
  ]) {
    let fetched = 0;
    await assert.rejects(transcribeVoiceMessage(
      event([record({ file: '', url })]),
      asrConfig(),
      async () => { throw new Error('不应调用 get_record'); },
      { fetchImpl: async () => { fetched++; return { ok: true, status: 200, text: async () => '{}' }; } }
    ), /公网|链接|下载|转写/, url);
    assert.equal(fetched, 0, url);
  }
});

test('下载或上游错误中的密钥会被脱敏', async () => {
  const onebot = async () => ({ url: 'https://cdn.example.com/voice.mp3' });
  const base = { downloadAudio: async () => Buffer.from('fake-mp3') };

  await assert.rejects(transcribeVoiceMessage(event([record()]), asrConfig(), onebot, {
    ...base,
    fetchImpl: async () => { throw new Error('connect failed for Bearer sk-proj-LEAKEDSECRET12345678'); }
  }), error => {
    assert.doesNotMatch(error.message, /LEAKEDSECRET/);
    assert.match(error.message, /语音转写请求失败/);
    return true;
  });

  await assert.rejects(transcribeVoiceMessage(event([record()]), asrConfig(), onebot, {
    ...base,
    fetchImpl: async () => ({
      ok: false, status: 401,
      text: async () => 'invalid key sk-proj-LEAKEDSECRET12345678 authorization=Bearer abcdef123456'
    })
  }), error => {
    assert.doesNotMatch(error.message, /LEAKEDSECRET/);
    assert.match(error.message, /HTTP 401/);
    return true;
  });

  await assert.rejects(transcribeVoiceMessage(event([record()]), asrConfig(), onebot, {
    downloadAudio: async () => { throw new Error('download failed ?api_key=SECRETVALUE123'); },
    fetchImpl: async () => { throw new Error('不应请求'); }
  }), error => {
    assert.doesNotMatch(error.message, /SECRETVALUE123/);
    return true;
  });
});
