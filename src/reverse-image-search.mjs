import { detectPageGate, readDynamicWebpage, uploadFileAndReadPage, validatePublicNavigationUrl } from './browser-agent.mjs';

const DEFAULT_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';
const BAIDU_UPLOAD_URL = 'https://graph.baidu.com/upload';
const BAIDU_REFERER = 'https://graph.baidu.com/pcpage/index?tpl_from=pc';
const SERPAPI_URL = 'https://serpapi.com/search.json';
const SEARCHAPI_IO_URL = 'https://www.searchapi.io/api/v1/search';

function cleanText(value, maxLen = 240) {
  return String(value || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function sniffMimeFromBuffer(buffer, fallback = 'image/jpeg') {
  if (Buffer.isBuffer(buffer) && buffer.length >= 12) {
    if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'image/png';
    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
    if (buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x38) return 'image/gif';
    if (buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  }
  return fallback || 'image/jpeg';
}

function mimeToExtension(mime) {
  if (/png/i.test(mime)) return 'png';
  if (/webp/i.test(mime)) return 'webp';
  if (/gif/i.test(mime)) return 'gif';
  return 'jpg';
}

function hostnameOf(rawUrl) {
  try {
    return new URL(rawUrl).hostname.replace(/^www\./i, '');
  } catch {
    return '';
  }
}

function isBaiduOwnedUrl(rawUrl) {
  const host = hostnameOf(rawUrl).toLowerCase();
  if (!host) return true;
  return host === 'baidu.com' || host.endsWith('.baidu.com') || host.endsWith('.bdstatic.com') || host.endsWith('.bcebos.com');
}

function extractBalancedJson(source, startIndex) {
  const open = source[startIndex];
  const close = open === '[' ? ']' : open === '{' ? '}' : '';
  if (!close) return null;
  let depth = 0;
  let inString = false;
  let quote = '';
  let escaped = false;
  for (let i = startIndex; i < source.length; i++) {
    const ch = source[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === quote) {
        inString = false;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      inString = true;
      quote = ch;
      continue;
    }
    if (ch === open) {
      depth++;
    } else if (ch === close) {
      depth--;
      if (depth === 0) {
        return source.slice(startIndex, i + 1);
      }
    }
  }
  return null;
}

function extractAssignedJson(html, patterns) {
  for (const pattern of patterns) {
    const match = pattern.exec(html);
    if (!match) continue;
    let idx = match.index + match[0].length;
    while (idx < html.length && /\s/.test(html[idx])) idx++;
    if (html[idx] !== '[' && html[idx] !== '{') continue;
    const raw = extractBalancedJson(html, idx);
    if (!raw) continue;
    try {
      return JSON.parse(raw);
    } catch {}
  }
  return null;
}

function normalizeMatchEntry(item, defaultEngine) {
  if (!item || typeof item !== 'object') return null;
  const rawUrl = item.url || item.fromUrl || item.objUrl || item.link || item.pageUrl || item.targetUrl || '';
  const url = String(rawUrl || '').trim();
  let safeUrl = '';
  if (url) {
    try {
      safeUrl = validatePublicNavigationUrl(url).href;
    } catch {
      safeUrl = '';
    }
  }
  const title = cleanText(
    item.title || item.fromPageTitle || item.text || item.name || item.contSignTitle || item.subTitle || '',
    180
  );
  const snippet = cleanText(
    item.snippet || item.abstract || item.desc || item.description || item.subTitle || item.summary || '',
    240
  );
  const source = cleanText(item.source || item.siteName || item.fromSite || item.domain || (safeUrl ? hostnameOf(safeUrl) : ''), 80);
  if (!safeUrl && !title) return null;
  return {
    title: title || source || safeUrl,
    ...(safeUrl ? { url: safeUrl } : {}),
    ...(source ? { source } : {}),
    ...(snippet && snippet !== title ? { snippet } : {}),
    engine: defaultEngine
  };
}

function pushUniqueMatch(target, seen, item, limit = 12) {
  if (!item || target.length >= limit) return;
  const key = item.url ? item.url.replace(/#.*$/, '') : `title:${item.title}:${item.source || ''}`;
  if (seen.has(key)) return;
  seen.add(key);
  target.push(item);
}

/**
 * 解析百度识图结果页 HTML，优先提取内嵌 cardData / tplData JSON，失败时降级提取外链。
 */
export function parseBaiduGraphHtml(html) {
  const rawHtml = String(html || '');
  const matches = [];
  const seen = new Set();
  let guess = '';

  const cardData = extractAssignedJson(rawHtml, [
    /(?:window\.)?cardData\s*=\s*/g,
    /"cardData"\s*:\s*/g,
    /(?:window\.)?tplData\s*=\s*/g
  ]);

  const inspectNode = node => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) inspectNode(item);
      return;
    }
    const tpl = node.tplData && typeof node.tplData === 'object' ? node.tplData : node;
    if (!guess) {
      const candidateGuess = cleanText(
        tpl.guessWord || tpl.guess || tpl.queryWord || tpl.keyword || tpl.baikeName || tpl.titleName
          || node.guessWord || node.guess || node.queryWord || node.keyword || node.baikeName || node.titleName || '',
        120
      );
      if (candidateGuess && !/百度识图|以图搜图/.test(candidateGuess)) guess = candidateGuess;
    }
    const listCandidates = [
      ...(Array.isArray(tpl.sameList) ? tpl.sameList : []),
      ...(Array.isArray(tpl.simiList) ? tpl.simiList : []),
      ...(Array.isArray(tpl.list) ? tpl.list : []),
      ...(Array.isArray(tpl.items) ? tpl.items : []),
      ...(Array.isArray(tpl.cards) ? tpl.cards : []),
      ...(Array.isArray(tpl.baikeList) ? tpl.baikeList : [])
    ];
    for (const entry of listCandidates) {
      const normalized = normalizeMatchEntry(entry, 'baidu');
      if (normalized && (!normalized.url || !isBaiduOwnedUrl(normalized.url) || /baike\.baidu\.com/i.test(normalized.url))) {
        pushUniqueMatch(matches, seen, normalized, 12);
      }
    }
    if (!guess && tpl.baike && typeof tpl.baike === 'object') {
      const bkTitle = cleanText(tpl.baike.title || tpl.baike.name || '', 120);
      if (bkTitle) guess = bkTitle;
      const bkEntry = normalizeMatchEntry(tpl.baike, 'baidu');
      if (bkEntry) pushUniqueMatch(matches, seen, bkEntry, 12);
    }
    for (const key of ['data', 'result', 'results', 'children']) {
      if (node[key] && typeof node[key] === 'object') inspectNode(node[key]);
    }
  };

  if (cardData) inspectNode(cardData);

  if (!matches.length) {
    const anchorRe = /<a\b[^>]*href=(["'])(https?:\/\/[^"']+)\1[^>]*>([\s\S]*?)<\/a>/gi;
    let m;
    while ((m = anchorRe.exec(rawHtml)) !== null && matches.length < 12) {
      const href = m[2];
      const text = cleanText(m[3], 180);
      if (!text || text.length < 3) continue;
      if (isBaiduOwnedUrl(href) && !/baike\.baidu\.com/i.test(href)) continue;
      const normalized = normalizeMatchEntry({ url: href, title: text }, 'baidu');
      if (normalized) pushUniqueMatch(matches, seen, normalized, 12);
    }
  }

  return { guess, matches };
}

function createBoundSignal(signal, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs);
  timer.unref?.();
  const onAbort = () => controller.abort(signal?.reason || new Error('aborted'));
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
    }
  };
}

function parseRenderedBaiduResult(rendered, resultUrl = '') {
  if (!rendered || typeof rendered !== 'object') return null;
  if (rendered.gate || rendered.blockedByGate) {
    const gate = rendered.gate || 'captcha';
    return {
      ok: false,
      engine: 'baidu',
      gate,
      resultUrl: rendered.url || resultUrl,
      guess: '',
      matches: [],
      error: gate === 'captcha' ? '百度识图触发安全验证，已停止' : '百度识图需要登录验证，已停止'
    };
  }
  const matches = [];
  const seen = new Set();
  for (const link of rendered.links || []) {
    const item = normalizeMatchEntry({ url: link.url, title: link.text }, 'baidu');
    if (item && (!item.url || !isBaiduOwnedUrl(item.url) || /baike\.baidu\.com/i.test(item.url))) {
      pushUniqueMatch(matches, seen, item, 12);
    }
  }
  const textLines = String(rendered.text || '').split('\n').map(s => s.trim()).filter(Boolean);
  let guess = '';
  for (const line of textLines) {
    const gm = /^(?:猜你想找|可能是|相关人物|相似词)[:：\s]*(.+)$/.exec(line);
    if (gm && gm[1]) {
      guess = cleanText(gm[1], 120);
      break;
    }
  }
  if (matches.length || guess) {
    return {
      ok: true,
      engine: 'baidu',
      resultUrl: rendered.url || resultUrl,
      guess,
      matches,
      snippet: textLines.slice(0, 6).join(' | ').slice(0, 500)
    };
  }
  return null;
}

/**
 * 通过百度识图（graph.baidu.com/upload + 结果页解析 + 沙箱浏览器兜底）进行以图搜图。
 * 遇到验证码或人机验证时立即停止并返回 gate 标记。
 */
export async function searchBaiduImage({
  imageBuffer,
  mime = '',
  timeoutMs = 25000,
  signal = null,
  fetchImpl = fetch,
  browserFallback = readDynamicWebpage,
  browserUploadFallback = uploadFileAndReadPage,
  skipBrowserUploadFallback = false
} = {}) {
  if (!Buffer.isBuffer(imageBuffer) || !imageBuffer.length) {
    return { ok: false, engine: 'baidu', guess: '', matches: [], error: '缺少原图数据，无法上传百度识图' };
  }
  signal?.throwIfAborted?.();
  const realMime = mime || sniffMimeFromBuffer(imageBuffer);
  const ext = mimeToExtension(realMime);
  const { signal: boundedSignal, cleanup } = createBoundSignal(signal, timeoutMs);

  try {
    let directError = '';
    let resultUrl = '';
    const form = new FormData();
    form.append('image', new Blob([imageBuffer], { type: realMime }), `query.${ext}`);
    form.append('from', 'pc');
    form.append('tn', 'pc');
    form.append('image_source', 'PC_UPLOAD_SEARCH_FILE');

    try {
      const uploadRes = await fetchImpl(BAIDU_UPLOAD_URL, {
        method: 'POST',
        body: form,
        signal: boundedSignal,
        headers: {
          'User-Agent': DEFAULT_USER_AGENT,
          Referer: BAIDU_REFERER,
          Origin: 'https://graph.baidu.com',
          Accept: 'application/json, text/plain, */*'
        }
      });
      if (!uploadRes.ok) {
        directError = `百度识图上传失败（HTTP ${uploadRes.status}）`;
      } else {
        const uploadJson = await uploadRes.json().catch(() => null);
        const resultUrlRaw = uploadJson?.data?.url || '';
        if (!uploadJson) {
          directError = '百度识图未返回有效 JSON';
        } else if (Number(uploadJson?.status) !== 0 || !resultUrlRaw) {
          const msg = cleanText(uploadJson?.msg || uploadJson?.message || '', 120);
          directError = `百度识图拒绝或未返回结果页${msg ? `：${msg}` : ''}`;
        } else {
          try {
            const parsed = validatePublicNavigationUrl(resultUrlRaw);
            if (!/(?:^|\.)baidu\.com$/i.test(parsed.hostname)) {
              return { ok: false, engine: 'baidu', guess: '', matches: [], error: '百度识图返回非预期域名，已拦截' };
            }
            resultUrl = parsed.href;
          } catch {
            directError = '百度识图返回的结果地址无效';
          }
        }
      }
    } catch (error) {
      if (signal?.aborted) throw error;
      directError = `百度识图上传异常：${error?.message || '未知错误'}`;
    }

    if (resultUrl) {
      let html = '';
      try {
        const pageRes = await fetchImpl(resultUrl, {
          method: 'GET',
          signal: boundedSignal,
          headers: {
            'User-Agent': DEFAULT_USER_AGENT,
            Referer: BAIDU_REFERER,
            Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'Accept-Language': 'zh-CN,zh;q=0.9'
          }
        });
        if (pageRes.ok) html = await pageRes.text();
      } catch (error) {
        if (signal?.aborted) throw error;
      }

      if (html) {
        const gate = detectPageGate({ title: '', url: resultUrl, text: html.replace(/<[^>]+>/g, ' ').slice(0, 2000) });
        if (gate) {
          return {
            ok: false,
            engine: 'baidu',
            gate,
            resultUrl,
            guess: '',
            matches: [],
            error: gate === 'captcha' ? '百度识图触发安全验证，已停止' : '百度识图需要登录验证，已停止'
          };
        }
        const parsed = parseBaiduGraphHtml(html);
        if (parsed.matches.length || parsed.guess) {
          return { ok: true, engine: 'baidu', resultUrl, ...parsed };
        }
      }

      if (typeof browserFallback === 'function') {
        try {
          const rendered = await browserFallback(resultUrl, { signal: boundedSignal, timeoutMs: Math.min(timeoutMs, 22000) });
          const parsedRendered = parseRenderedBaiduResult(rendered, resultUrl);
          if (parsedRendered) return parsedRendered;
        } catch (error) {
          if (signal?.aborted) throw error;
        }
      }

      return { ok: false, engine: 'baidu', resultUrl, guess: '', matches: [], error: '百度识图未解析到可用相似来源' };
    }

    if (!skipBrowserUploadFallback && typeof browserUploadFallback === 'function') {
      try {
        const rendered = await browserUploadFallback(BAIDU_REFERER, imageBuffer, `query.${ext}`, {
          inputSelector: 'input[type="file"]',
          signal: boundedSignal,
          timeoutMs: Math.min(timeoutMs, 25000)
        });
        const parsedRendered = parseRenderedBaiduResult(rendered, BAIDU_REFERER);
        if (parsedRendered) return parsedRendered;
      } catch (error) {
        if (signal?.aborted) throw error;
      }
    }

    return { ok: false, engine: 'baidu', guess: '', matches: [], error: directError || '百度识图未解析到可用相似来源' };
  } catch (error) {
    if (signal?.aborted) throw Object.assign(new Error('以图搜图已取消'), { cancelled: true });
    return { ok: false, engine: 'baidu', guess: '', matches: [], error: `百度识图请求异常：${error?.message || '未知错误'}` };
  } finally {
    cleanup();
  }
}

/**
 * 通过 SerpApi 或 SearchApi.io 的 Google Lens 接口对公网图片 URL 进行反向搜索。
 * 64 位十六进制密钥自动路由至 serpapi.com，其他密钥自动路由至 searchapi.io。
 */
export async function searchGoogleLensSerpApi({
  imageUrl,
  serpApiKey = '',
  timeoutMs = 20000,
  signal = null,
  fetchImpl = fetch
} = {}) {
  const key = String(serpApiKey || '').trim();
  if (!key) {
    return { ok: false, engine: 'google_lens', guess: '', matches: [], error: '未配置 Google Lens API Key（SerpApi / SearchApi.io），无法调用 Google Lens' };
  }
  let validImageUrl;
  try {
    validImageUrl = validatePublicNavigationUrl(imageUrl).href;
  } catch (error) {
    return { ok: false, engine: 'google_lens', guess: '', matches: [], error: `Google Lens 仅支持公网图片 URL：${error.message}` };
  }

  signal?.throwIfAborted?.();
  const { signal: boundedSignal, cleanup } = createBoundSignal(signal, timeoutMs);
  const endpointUrl = /^[0-9a-f]{64}$/i.test(key) ? SERPAPI_URL : SEARCHAPI_IO_URL;
  const endpoint = new URL(endpointUrl);
  endpoint.searchParams.set('engine', 'google_lens');
  endpoint.searchParams.set('url', validImageUrl);
  endpoint.searchParams.set('api_key', key);
  endpoint.searchParams.set('hl', 'zh-cn');
  endpoint.searchParams.set('country', 'cn');

  const safeError = text => String(text || '').replaceAll(key, '[REDACTED]').slice(0, 200);

  try {
    const res = await fetchImpl(endpoint.href, {
      method: 'GET',
      signal: boundedSignal,
      headers: { Accept: 'application/json' }
    });
    let json = null;
    try {
      json = await res.json();
    } catch {
      json = null;
    }
    if (!res.ok) {
      const apiMsg = safeError(json?.error || `HTTP ${res.status}`);
      return { ok: false, engine: 'google_lens', guess: '', matches: [], error: `Google Lens 查询失败：${apiMsg}` };
    }
    if (json?.error) {
      return { ok: false, engine: 'google_lens', guess: '', matches: [], error: `Google Lens 查询失败：${safeError(json.error)}` };
    }

    const matches = [];
    const seen = new Set();
    let guess = '';

    const kgList = Array.isArray(json?.knowledge_graph) ? json.knowledge_graph : [];
    for (const kg of kgList) {
      const label = [cleanText(kg?.title, 100), cleanText(kg?.subtitle, 80)].filter(Boolean).join(' · ');
      if (label && !guess) guess = label;
      const item = normalizeMatchEntry({
        title: label || kg?.title,
        url: kg?.link,
        source: kg?.source || 'Google 知识图谱',
        snippet: kg?.description
      }, 'google_lens');
      if (item) pushUniqueMatch(matches, seen, item, 12);
    }

    const visualMatches = Array.isArray(json?.visual_matches) ? json.visual_matches : [];
    for (const vm of visualMatches.slice(0, 12)) {
      const item = normalizeMatchEntry({
        title: vm?.title,
        url: vm?.link,
        source: vm?.source,
        snippet: vm?.snippet || (vm?.price?.value ? `参考信息：${vm.price.value}` : '')
      }, 'google_lens');
      if (item) pushUniqueMatch(matches, seen, item, 12);
    }

    const textResults = Array.isArray(json?.text_results)
      ? json.text_results.map(t => cleanText(t?.text || t, 120)).filter(Boolean).slice(0, 5)
      : [];

    return {
      ok: matches.length > 0 || Boolean(guess),
      engine: 'google_lens',
      guess,
      matches,
      ...(textResults.length ? { textResults } : {}),
      ...(!matches.length && !guess ? { error: 'Google Lens 未找到匹配来源' } : {})
    };
  } catch (error) {
    if (signal?.aborted) throw Object.assign(new Error('以图搜图已取消'), { cancelled: true });
    return { ok: false, engine: 'google_lens', guess: '', matches: [], error: `Google Lens 请求异常：${safeError(error?.message || '未知错误')}` };
  } finally {
    cleanup();
  }
}

/**
 * 组合式以图搜图：默认优先百度识图；命中不足、失败或触发验证且配置了 SerpApi Key 时自动补充 Google Lens。
 */
export async function reverseImageSearch({
  imageBuffer = null,
  mime = '',
  imageUrl = '',
  serpApiKey = '',
  engine = 'auto',
  timeoutMs = 30000,
  signal = null,
  baiduImpl = searchBaiduImage,
  googleLensImpl = searchGoogleLensSerpApi
} = {}) {
  const mode = ['auto', 'baidu', 'google_lens', 'both'].includes(engine) ? engine : 'auto';
  const hasSerpKey = Boolean(String(serpApiKey || '').trim());
  let publicUrl = '';
  if (imageUrl) {
    try {
      publicUrl = validatePublicNavigationUrl(imageUrl).href;
    } catch {
      publicUrl = '';
    }
  }

  const enginesTried = [];
  const warnings = [];
  const guesses = [];
  const matches = [];
  const seen = new Set();
  const gates = [];

  const absorb = result => {
    if (!result) return;
    if (result.guess) guesses.push(result.guess);
    for (const item of result.matches || []) pushUniqueMatch(matches, seen, item, 12);
    if (result.gate) gates.push(`${result.engine}:${result.gate}`);
    if (!result.ok && result.error) warnings.push(result.error);
  };

  if (mode === 'google_lens') {
    if (!hasSerpKey) {
      return {
        ok: false,
        enginesTried: [],
        guess: '',
        matches: [],
        warnings: ['未配置 SerpApi Key，无法单独使用 Google Lens；可先使用百度识图或在后台填写 SerpApi Key'],
        error: '未配置 SerpApi Key，无法调用 Google Lens'
      };
    }
    if (!publicUrl) {
      return {
        ok: false,
        enginesTried: [],
        guess: '',
        matches: [],
        warnings: ['当前图片缺少公网可访问 URL，无法直接调用 Google Lens；请改用百度识图（auto/baidu）'],
        error: '当前图片无公网 URL，无法调用 Google Lens'
      };
    }
    enginesTried.push('google_lens');
    const lens = await googleLensImpl({ imageUrl: publicUrl, serpApiKey, timeoutMs, signal });
    absorb(lens);
    return {
      ok: matches.length > 0 || Boolean(guesses[0]),
      enginesTried,
      guess: guesses[0] || '',
      matches,
      ...(warnings.length ? { warnings } : {})
    };
  }

  enginesTried.push('baidu');
  const skipSlowBrowser = mode === 'auto' && hasSerpKey && Boolean(publicUrl);
  const baidu = await baiduImpl({
    imageBuffer,
    mime,
    timeoutMs: Math.min(timeoutMs, skipSlowBrowser ? 8000 : 25000),
    skipBrowserUploadFallback: skipSlowBrowser,
    signal
  });
  absorb(baidu);

  const shouldTryLens = mode === 'both'
    || (mode === 'auto' && (!baidu?.ok || (baidu?.matches?.length || 0) < 3));

  if (shouldTryLens) {
    if (hasSerpKey && publicUrl) {
      enginesTried.push('google_lens');
      const lens = await googleLensImpl({
        imageUrl: publicUrl,
        serpApiKey,
        timeoutMs: Math.min(timeoutMs, 20000),
        signal
      });
      absorb(lens);
    } else if (mode === 'both') {
      warnings.push(hasSerpKey ? '当前图片无公网 URL，跳过 Google Lens' : '未配置 SerpApi Key，本次仅使用了百度识图');
    }
  }

  return {
    ok: matches.length > 0 || Boolean(guesses[0]),
    enginesTried,
    guess: guesses[0] || '',
    matches,
    ...(gates.length ? { gates } : {}),
    ...(warnings.length ? { warnings } : {}),
    ...(!matches.length && !guesses[0] && warnings.length ? { error: warnings[0] } : {})
  };
}
