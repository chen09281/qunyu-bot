import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { messageSegments, publicImageUrl } from './images.mjs';
import { redactSecrets } from './security.mjs';

const DEFAULT_MODEL = 'whisper-1';
const MAX_TIMEOUT_MS = 120000;

const safeError = (message, cause) => {
  const error = new Error(redactSecrets(message));
  if (cause !== undefined) error.cause = cause;
  return error;
};

/**
 * 校验语音转写配置。未开启或缺少地址/密钥时返回 null。
 * 未单独配置 ASR 地址时，复用 OpenAI 兼容服务地址与密钥。
 */
export function resolveAsrConfig(config) {
  if (!config || config.voiceTranscriptionEnabled !== true) return null;
  let baseUrl = String(config.asrUrl || '').trim();
  let apiKey = String(config.asrApiKey || '').trim();
  if (!baseUrl && String(config.openaiKey || '').trim()) {
    baseUrl = String(config.openaiUrl || '').trim();
    apiKey = String(config.openaiKey).trim();
  }
  if (!baseUrl || !apiKey) return null;

  let parsed;
  try { parsed = new URL(baseUrl); } catch { return null; }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return null;

  baseUrl = parsed.href.replace(/\/+$/, '');
  const model = String(config.asrModel || '').trim() || DEFAULT_MODEL;
  return { baseUrl, apiKey, model, language: 'zh' };
}

/**
 * 从消息或个人/群引用消息中提取语音段，并解析可读取的文件或公网链接。
 * 引用消息只认可当前会话内可确认归属的语音，避免跨会话读取。
 */
export async function extractVoiceSegment(event, onebot, config) {
  if (!event || typeof event !== 'object') return null;
  const segments = messageSegments(event.message);
  let voice = segments.find(segment => segment?.type === 'record');

  if (!voice) {
    const reply = segments.find(segment => segment.type === 'reply');
    if (!reply || typeof onebot !== 'function') return null;
    const id = String(reply.data?.id ?? '');
    if (!/^-?\d{1,20}$/.test(id)) return null;

    let quoted;
    try { quoted = await onebot('get_msg', { message_id: id }, config); } catch (error) { if (error?.cancelled) throw error; return null; }

    if (event.message_type === 'private') {
      const sender = String(quoted?.sender?.user_id ?? '');
      const samePeer = sender === String(event.user_id)
        || (sender === String(event.self_id) && String(quoted?.target_id ?? '') === String(event.user_id));
      if (quoted?.message_type !== 'private' || quoted?.group_id != null || !samePeer) return null;
    } else if (event.message_type === 'group' || event.group_id != null) {
      if (String(quoted?.group_id) !== String(event.group_id) || quoted?.message_type === 'private') return null;
    }

    voice = messageSegments(quoted?.message).find(segment => segment?.type === 'record');
    if (!voice) return null;
  }

  const data = voice.data || {};
  let file = typeof data.file === 'string' ? data.file : '';
  const rawUrl = typeof data.url === 'string' ? data.url : '';
  // 保留原始链接供下载阶段统一校验，内网地址不会被实际请求。
  let url = publicImageUrl(rawUrl) || rawUrl;

  // NapCat 的语音文件通常需要 get_record 换取可下载链接；部分服务要求先带 out_format。
  const usableFile = file && file.length <= 512 && !['.', '..'].includes(file) && !/[\r\n\x00]/.test(file);
  if (usableFile) {
    for (const params of [{ file, out_format: 'mp3' }, { file }]) {
      let result;
      try { result = await onebot('get_record', params, config); } catch (error) { if (error?.cancelled) throw error; continue; }
      if (!result || typeof result !== 'object') continue;
      const record = result.data && typeof result.data === 'object' ? result.data : result;
      const recordUrl = publicImageUrl(record.url)
        || publicImageUrl(typeof record.file === 'string' && /^https?:\/\//i.test(record.file) ? record.file : '');
      if (recordUrl) url = recordUrl;
      if (typeof record.file === 'string' && record.file) file = record.file;
      else if (typeof record.base64 === 'string' && record.base64) {
        file = record.base64.startsWith('base64://') ? record.base64 : `base64://${record.base64}`;
      }
      if (url || file) break;
    }
  }

  if (!url && !file) return null;
  return { file, url };
}

async function downloadVoiceAudio(value, { maxBytes, timeoutMs }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.min(timeoutMs, MAX_TIMEOUT_MS));

  const load = async (value, redirects = 0) => {
    const safe = publicImageUrl(value);
    if (!safe) throw new Error('语音链接不是公网 HTTP(S) 地址');
    const url = new URL(safe);
    if (url.username || url.password) throw new Error('语音链接无效');
    if (url.port && !['80', '443'].includes(url.port)) throw new Error('语音链接端口不受支持');

    // 先解析并校验所有地址，随后在连接时固定使用该地址，避免 DNS 重绑定。
    const addresses = await dnsLookup(url.hostname, { all: true, family: 4 });
    if (!addresses.length || addresses.some(item => !publicImageUrl(`http://${item.address}/`))) {
      throw new Error('语音域名指向非公网地址');
    }
    controller.signal.throwIfAborted();

    const response = await new Promise((resolve, reject) => {
      const request = url.protocol === 'https:' ? httpsRequest : httpRequest;
      const req = request(url, {
        method: 'GET', signal: controller.signal, agent: false,
        headers: {
          Accept: 'audio/*,application/octet-stream;q=0.8,*/*;q=0.5',
          'User-Agent': 'QunyuBot/1.1',
          'Accept-Encoding': 'identity'
        },
        lookup: (_host, options, callback) => options.all
          ? callback(null, [addresses[0]])
          : callback(null, addresses[0].address, 4)
      }, resolve);
      req.once('error', reject);
      req.end();
    });

    if ([301, 302, 303, 307, 308].includes(response.statusCode)) {
      response.destroy();
      if (redirects >= 3 || !response.headers.location) throw new Error('语音下载重定向过多');
      return load(new URL(response.headers.location, url).href, redirects + 1);
    }
    if (response.statusCode !== 200) {
      response.destroy();
      throw new Error(`语音下载失败（HTTP ${response.statusCode}）`);
    }
    if (Number(response.headers['content-length']) > maxBytes) {
      response.destroy();
      throw new Error('语音文件超过大小限制');
    }

    const chunks = [];
    let bytes = 0;
    for await (const chunk of response) {
      bytes += chunk.length;
      if (bytes > maxBytes) {
        response.destroy();
        throw new Error('语音文件超过大小限制');
      }
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  };

  try {
    return await load(value);
  } catch (error) {
    const message = controller.signal.aborted ? '语音下载超时' : (error?.message || '语音下载失败');
    throw safeError(message, error);
  } finally {
    clearTimeout(timer);
  }
}

function base64Audio(file, maxBytes) {
  const raw = file.slice('base64://'.length);
  let buffer;
  try { buffer = Buffer.from(raw, 'base64'); } catch { throw new Error('语音文件格式无效'); }
  if (!buffer.length) throw new Error('语音文件为空');
  if (buffer.length > maxBytes) throw new Error('语音文件超过大小限制');
  return buffer;
}

async function readVoiceBytes(voice, { maxBytes, timeoutMs, downloadAudio }) {
  if (typeof downloadAudio === 'function') {
    const result = await downloadAudio(voice, { maxBytes });
    let buffer = result;
    if (result && typeof result === 'object' && !Buffer.isBuffer(result) && !(result instanceof Uint8Array)) {
      buffer = result.buffer ?? result.data ?? result;
    }
    if (typeof buffer === 'string') buffer = Buffer.from(buffer, 'base64');
    if (!Buffer.isBuffer(buffer) && buffer instanceof Uint8Array) buffer = Buffer.from(buffer);
    if (!Buffer.isBuffer(buffer) || !buffer.length) throw new Error('下载的语音文件无效');
    if (buffer.length > maxBytes) throw new Error('语音文件超过大小限制');
    return buffer;
  }

  if (voice.url) return downloadVoiceAudio(voice.url, { maxBytes, timeoutMs });
  if (typeof voice.file === 'string' && /^https?:\/\//i.test(voice.file)) {
    return downloadVoiceAudio(voice.file, { maxBytes, timeoutMs });
  }
  if (typeof voice.file === 'string' && voice.file.startsWith('base64://')) {
    return base64Audio(voice.file, maxBytes);
  }
  throw new Error('语音没有可供转写的公网链接');
}

/**
 * 下载语音并调用 OpenAI 兼容的 /audio/transcriptions 接口。
 * 没有语音段时返回 null，其余失败抛出已脱敏的错误。
 */
export async function transcribeVoiceMessage(event, config, onebot, {
  fetchImpl = fetch,
  downloadAudio = null,
  maxBytes = 15 * 1024 * 1024,
  timeoutMs = 45000
} = {}) {
  const asr = resolveAsrConfig(config);
  if (!asr) throw new Error('语音转写未启用或未配置，请在设置中开启语音转写');
  if (typeof fetchImpl !== 'function') throw new Error('语音转写请求失败');

  const voice = await extractVoiceSegment(event, onebot, config);
  if (!voice) return null;

  let buffer;
  try {
    buffer = await readVoiceBytes(voice, { maxBytes, timeoutMs, downloadAudio });
  } catch (error) {
    throw safeError(error?.message || '语音下载失败', error);
  }

  const form = new FormData();
  form.append('file', new Blob([buffer], { type: 'audio/mpeg' }), 'voice.mp3');
  form.append('model', asr.model);
  form.append('response_format', 'json');
  if (asr.language) form.append('language', asr.language);

  let response;
  try {
    response = await fetchImpl(`${asr.baseUrl}/audio/transcriptions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${asr.apiKey}` },
      body: form,
      signal: AbortSignal.timeout(Math.min(timeoutMs, MAX_TIMEOUT_MS))
    });
  } catch (error) {
    throw safeError(`语音转写请求失败：${error?.message || error}`, error);
  }

  let body;
  try { body = await response.text(); } catch (error) {
    throw safeError(`语音转写响应读取失败：${error?.message || error}`, error);
  }
  if (!response.ok) {
    const detail = body.slice(0, 300).trim();
    throw safeError(`语音转写失败（HTTP ${response.status}）${detail ? `：${detail}` : ''}`);
  }

  let data;
  try { data = JSON.parse(body); } catch { throw new Error('语音转写服务返回了无效结果'); }
  const text = typeof data?.text === 'string' ? data.text.trim() : '';
  if (!text) throw new Error('语音转写没有识别到文字');
  return { text, source: 'voice' };
}
