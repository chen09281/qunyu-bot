import { extractCommandText, publicImageUrl } from './images.mjs';
import { escapeHtml } from './card-renderer.mjs';
import { groupRule, privateAllowed } from './bot.mjs';
import { downloadPublicJson, downloadWebPage } from './web-images.mjs';

const maxExtractChars = 16000;
const seenTtlMs = 10 * 60 * 1000;
const seenLimit = 2000;
const commandPattern = /^(?:[/#])\s*(读网页|总结网页|读仓库)(?=$|\s)([\s\S]*)$/;
const repoSegmentPattern = /^[A-Za-z0-9._-]{1,100}$/;
const slugPattern = /^([A-Za-z0-9._-]{1,100})\/([A-Za-z0-9._-]{1,100})$/;
const metaAttributePattern = /([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;

function decodeHtml(value) {
  return String(value ?? '')
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => {
      const point = Number.parseInt(code, 16);
      return Number.isSafeInteger(point) && point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : '';
    })
    .replace(/&#(\d+);/g, (_, code) => {
      const point = Number(code);
      return Number.isSafeInteger(point) && point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : '';
    })
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, '&');
}

function collapse(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function htmlToText(value) {
  return collapseLines(decodeHtml(String(value ?? '')
    .replace(/<(?:br|hr)\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|section|article|main|li|ul|ol|h[1-6]|tr|blockquote|pre|table|figure|figcaption)\s*>/gi, '\n')
    .replace(/<[^>]*>/g, ' ')));
}

function collapseLines(value) {
  return value
    .replace(/\u00a0/g, ' ')
    .split('\n')
    .map(line => line.replace(/[ \t\f\v]+/g, ' ').trim())
    .filter((line, index, lines) => line || (index > 0 && lines[index - 1]))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function limitedChars(value, limit) {
  return Array.from(String(value ?? '')).slice(0, limit).join('');
}

function metaContent(html) {
  for (const match of String(html ?? '').matchAll(/<meta\b[^>]{0,4000}>/gi)) {
    const attrs = Object.fromEntries([...match[0].matchAll(metaAttributePattern)]
      .map(item => [item[1].toLowerCase(), item[2] ?? item[3] ?? item[4] ?? '']));
    const name = String(attrs.name || attrs.property || '').toLowerCase();
    if (['description', 'og:description', 'twitter:description'].includes(name) && attrs.content) {
      return collapse(decodeHtml(attrs.content));
    }
  }
  return '';
}

export function extractReadableWebContent(html, url) {
  const source = String(html ?? '').slice(0, 2 * 1024 * 1024);
  const cleaned = source
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, ' ')
    .replace(/<nav\b[^>]*>[\s\S]*?<\/nav\s*>/gi, ' ')
    .replace(/<footer\b[^>]*>[\s\S]*?<\/footer\s*>/gi, ' ');

  const title = collapse(decodeHtml(cleaned.match(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i)?.[1] || '')).slice(0, 300);
  const description = metaContent(source).slice(0, 1000);

  const article = cleaned.match(/<article\b[^>]*>([\s\S]*?)<\/article\s*>/i)?.[1];
  const main = cleaned.match(/<main\b[^>]*>([\s\S]*?)<\/main\s*>/i)?.[1];
  const body = article || main || cleaned.match(/<body\b[^>]*>([\s\S]*?)<\/body\s*>/i)?.[1] || cleaned;

  return {
    title,
    description,
    text: limitedChars(htmlToText(body), maxExtractChars),
    url: String(url ?? '')
  };
}

export function extractGithubSummaryTarget(url) {
  let parsed;
  try { parsed = new URL(String(url ?? '')); } catch { return null; }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (parsed.hostname.toLowerCase().replace(/\.$/, '') !== 'github.com') return null;
  const parts = parsed.pathname.split('/').filter(Boolean);
  if (parts.length < 2) return null;
  const owner = parts[0];
  const repo = parts[1].replace(/\.git$/i, '');
  if (!repoSegmentPattern.test(owner) || !repoSegmentPattern.test(repo)) return null;
  return { owner, repo };
}

export function parseWebSummaryCommand(event) {
  const extracted = extractCommandText(event?.message, event?.self_id, { allowMedia: false, allowAtOther: false });
  if (!extracted) return null;
  const match = commandPattern.exec(extracted.text);
  if (!match) return null;

  const command = match[1];
  const raw = (match[2] || '').trim().split(/\s+/)[0];
  if (!raw) return null;

  let url = null;
  if (command === '读仓库' && !raw.includes('://')) {
    const slug = slugPattern.exec(raw);
    if (slug) url = `https://github.com/${slug[1]}/${slug[2]}`;
  }
  if (!url) url = publicImageUrl(raw);
  if (!url) return null;

  return { command, kind: command === '读仓库' ? 'repo' : 'page', url };
}

export function renderWebSummaryCardHtml({ title, url, summary, highlights, sourceLabel } = {}) {
  const safeTitle = escapeHtml(limitedChars(collapse(title) || '网页摘要', 160));
  const safeUrl = escapeHtml(limitedChars(String(url ?? ''), 2048));
  const safeSource = escapeHtml(limitedChars(collapse(sourceLabel), 80));
  const safeSummary = escapeHtml(String(summary ?? '').trim().slice(0, 2000));
  const items = (Array.isArray(highlights) ? highlights : [])
    .map(item => collapse(item))
    .filter(Boolean)
    .slice(0, 8);

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${safeTitle}</title>
<style>
*{box-sizing:border-box}
html,body{margin:0;padding:0;background:#0f172a}
body{font-family:"PingFang SC","Noto Sans CJK SC","Microsoft YaHei",sans-serif;color:#e2e8f0}
.card{width:880px;min-height:600px;padding:44px 52px;background:linear-gradient(160deg,#111c33 0%,#0b1324 60%,#0f172a 100%)}
.badge{display:inline-block;padding:6px 14px;border-radius:999px;background:#1d4ed833;color:#93c5fd;font-size:18px;letter-spacing:1px}
h1{margin:22px 0 14px;font-size:40px;line-height:1.28;word-break:break-word;color:#f8fafc}
.url{margin:0 0 28px;font-size:17px;color:#7dd3fc;word-break:break-all}
.summary{margin:0;font-size:23px;line-height:1.72;white-space:pre-wrap;word-break:break-word;color:#dbeafe}
.highlights{margin:30px 0 0;padding:0;list-style:none}
.highlights li{position:relative;margin:0 0 14px;padding:16px 20px 16px 48px;border-radius:14px;background:#1e293b99;font-size:20px;line-height:1.6;word-break:break-word}
.highlights li:before{content:"◆";position:absolute;left:20px;top:16px;color:#38bdf8;font-size:16px}
.footer{margin-top:34px;padding-top:18px;border-top:1px solid #334155;font-size:16px;color:#94a3b8}
</style>
</head>
<body>
<div class="card">
<div class="badge">${safeSource || '网页摘要'}</div>
<h1>${safeTitle}</h1>
<p class="url">${safeUrl}</p>
<p class="summary">${safeSummary}</p>
${items.length ? `<ul class="highlights">${items.map(item => `<li>${escapeHtml(item).slice(0, 300)}</li>`).join('')}</ul>` : ''}
<div class="footer">由机器人自动抓取并总结，内容以原网页为准</div>
</div>
</body>
</html>`;
}

function parseModelReply(raw, fallback) {
  const text = String(raw ?? '').trim();
  const jsonText = text.match(/\{[\s\S]*\}/)?.[0];
  if (jsonText) {
    try {
      const parsed = JSON.parse(jsonText);
      const summary = collapse(parsed?.summary).slice(0, 1200);
      if (summary) {
        const highlights = (Array.isArray(parsed.highlights) ? parsed.highlights : [])
          .map(item => collapse(item))
          .filter(Boolean)
          .slice(0, 6);
        return { summary, highlights };
      }
    } catch {}
  }
  return { summary: limitedChars(text || fallback, 1200), highlights: [] };
}

function plainSummaryText({ title, url, summary, highlights, sourceLabel }) {
  const lines = [`【${sourceLabel || '网页摘要'}】${title || ''}`.trim(), url, '', summary];
  if (highlights.length) lines.push('', ...highlights.map(item => `• ${item}`));
  return lines.join('\n').slice(0, 1800);
}

function stripMarkdown(value) {
  return String(value ?? '')
    .replace(/```[\s\S]*?```/g, code => code.replace(/```[^\n]*\n?/g, ''))
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/[*_~`>]+/g, '');
}

export class WebSummaryCommands {
  constructor(store, { onebot, cardRenderer = null, askModel, fetchPage = null, fetchJson = null, log = () => {} } = {}) {
    this.store = store;
    this.onebot = onebot;
    this.cardRenderer = cardRenderer;
    this.askModel = askModel;
    this.fetchPage = fetchPage || downloadWebPage;
    this.fetchJson = fetchJson || downloadPublicJson;
    this.log = log;
    this.jobs = new Set();
    this.controllers = new Set();
    this.seen = new Map();
    this.closed = false;
  }

  canSend(event, { requireEnabled = true } = {}) {
    const config = this.store?.config || {};
    if (this.closed || config.enabled === false || config.webSummaryEnabled === false) return false;
    if (requireEnabled) return true;
    return event.message_type === 'group'
      ? groupRule(config, event.group_id).allowed
      : privateAllowed(config, event.user_id);
  }

  async replyText(event, text) {
    const config = this.store?.config || {};
    const group = event.message_type === 'group';
    await this.onebot(group ? 'send_group_msg' : 'send_private_msg', {
      ...(group ? { group_id: event.group_id } : { user_id: event.user_id }),
      message: [...(group ? [{ type: 'at', data: { qq: String(event.user_id) } }] : []),
        { type: 'text', data: { text: group ? ` ${text}` : text } }]
    }, config, 30);
  }

  async replyImage(event, png) {
    const config = this.store?.config || {};
    const group = event.message_type === 'group';
    await this.onebot(group ? 'send_group_msg' : 'send_private_msg', {
      ...(group ? { group_id: event.group_id } : { user_id: event.user_id }),
      message: [{ type: 'image', data: { file: `base64://${png.toString('base64')}` } }]
    }, config, 120);
  }

  receive(event) {
    const parsed = parseWebSummaryCommand(event);
    if (!parsed) return null;
    const config = this.store?.config || {};
    const group = event.message_type === 'group';
    const qq = value => /^\d{5,20}$/.test(String(value));
    if (event.post_type !== 'message' || !['group', 'private'].includes(event.message_type)
      || !qq(event.self_id) || !qq(event.user_id) || String(event.user_id) === String(event.self_id)
      || event.message_id == null
      || (group && !qq(event.group_id))) {
      return { ignored: 'web_summary_unauthorized' };
    }
    const allowed = group
      ? groupRule(config, event.group_id).allowed
      : privateAllowed(config, event.user_id);
    if (config.enabled === false || !allowed) return { ignored: 'web_summary_unauthorized' };
    if (config.webSummaryEnabled === false) return { ignored: 'web_summary_disabled' };
    if (!this.canSend(event, { requireEnabled: false })) return { ignored: 'web_summary_unauthorized' };
    if (!this.markSeen(`${event.self_id}:${event.message_type}:${event.group_id || ''}:${event.message_id}`)) {
      return { ignored: 'duplicate' };
    }

    const controller = new AbortController();
    this.controllers.add(controller);
    const job = this.handle(event, parsed, controller.signal)
      .catch(async error => {
        this.log('warn', `网页总结失败：${error.message}`, { source: 'web_summary' });
        if (error?.qqSessionInvalid) return;
        await this.replyText(event, '网页读取或总结失败，请检查链接后稍后重试。').catch(() => {});
      })
      .finally(() => {
        this.controllers.delete(controller);
        this.jobs.delete(job);
      });
    this.jobs.add(job);
    return { accepted: true, plugin: 'web-summary' };
  }

  async handle(event, parsed, signal) {
    const target = extractGithubSummaryTarget(parsed.url);
    const source = target
      ? await this.collectGithub(target, parsed.url, signal)
      : await this.collectPage(parsed.url, signal);
    signal.throwIfAborted();

    const fallbackSummary = source.description || limitedChars(source.text.replace(/\s+/g, ' '), 320);
    const prompt = [
      `标题：${source.title || '（无标题）'}`,
      `来源：${source.sourceLabel}`,
      `链接：${parsed.url}`,
      '',
      '正文：',
      limitedChars(source.text, 14000)
    ].join('\n');
    const systemPrompt = '你是严谨的中文网页摘要助手。只依据给定的网页正文，用简洁准确的中文写出摘要，不编造事实。'
      + '只返回JSON：{"summary":"150-350字的中文摘要","highlights":["3-6条关键要点，每条不超过40字"]}';

    let summary = fallbackSummary;
    let highlights = [];
    if (source.text || source.description) {
      try {
        const raw = await this.askModel({ prompt, systemPrompt, purpose: 'web_summary' });
        ({ summary, highlights } = parseModelReply(raw, fallbackSummary));
      } catch (error) {
        this.log('warn', `网页摘要模型调用失败：${error.message}`, { source: 'web_summary' });
      }
    }
    if (!summary) summary = '该页面没有可提取的正文内容。';
    signal.throwIfAborted();

    const payload = {
      title: source.title || parsed.url,
      url: parsed.url,
      summary,
      highlights,
      sourceLabel: source.sourceLabel
    };

    if (this.cardRenderer?.available) {
      try {
        const html = renderWebSummaryCardHtml(payload);
        const png = await this.cardRenderer.renderHtmlToPng({
          html, width: 880, height: Math.max(600, 460 + highlights.length * 70), signal
        });
        if (png) {
          await this.replyImage(event, png);
          this.log('success', '已发送网页摘要卡片', this.logFields(event));
          return;
        }
      } catch (error) {
        this.log('warn', `网页摘要卡片渲染失败：${error.message}`, { source: 'web_summary' });
      }
    }

    await this.replyText(event, plainSummaryText(payload));
    this.log('success', '已发送网页摘要文字', this.logFields(event));
  }

  async collectPage(url, signal) {
    const page = await this.fetchPage(url, { signal, timeout: 25 });
    const finalUrl = page?.url || url;
    const extracted = extractReadableWebContent(page?.content || '', finalUrl);
    if (!extracted.text) throw new Error('网页没有可读取的正文');
    return {
      ...extracted,
      sourceLabel: `网页 · ${new URL(finalUrl).hostname}`
    };
  }

  async collectGithub({ owner, repo }, url, signal) {
    const fullName = `${owner}/${repo}`;
    let meta = null;
    try {
      const result = await this.fetchJson(`https://api.github.com/repos/${fullName}`, { signal, timeout: 20 });
      meta = result?.data || null;
    } catch (error) {
      this.log('warn', `GitHub 仓库信息读取失败：${error.message}`, { source: 'web_summary' });
    }

    let readme = '';
    try {
      const raw = await this.fetchPage(`https://raw.githubusercontent.com/${fullName}/HEAD/README.md`, { signal, timeout: 20 });
      readme = stripMarkdown(raw?.content || '');
    } catch {}

    if (!readme) {
      try {
        const payload = await this.fetchJson(`https://api.github.com/repos/${fullName}/readme`, { signal, timeout: 20 });
        const data = payload?.data ?? payload;
        if (data?.content && data?.encoding === 'base64') {
          readme = stripMarkdown(Buffer.from(data.content.replace(/\s+/g, ''), 'base64').toString('utf8'));
        }
      } catch (error) {
        this.log('warn', `GitHub README 接口读取失败：${error.message}`, { source: 'web_summary' });
      }
    }

    if (!readme) {
      try {
        const page = await this.fetchPage(url, { signal, timeout: 25 });
        readme = extractReadableWebContent(page?.content || '', page?.url || url).text;
      } catch (error) {
        this.log('warn', `GitHub README 读取失败：${error.message}`, { source: 'web_summary' });
      }
    }

    if (!meta && !readme) throw new Error('无法读取该 GitHub 仓库');
    const info = [
      meta?.full_name ? `仓库：${meta.full_name}` : `仓库：${fullName}`,
      meta?.description ? `简介：${meta.description}` : '',
      meta?.language ? `语言：${meta.language}` : '',
      Number.isFinite(meta?.stargazers_count) ? `Star：${meta.stargazers_count}` : '',
      Number.isFinite(meta?.forks_count) ? `Fork：${meta.forks_count}` : '',
      Array.isArray(meta?.topics) && meta.topics.length ? `主题：${meta.topics.slice(0, 8).join('、')}` : ''
    ].filter(Boolean).join('\n');

    return {
      title: meta?.full_name || fullName,
      description: collapse(meta?.description || ''),
      text: limitedChars([info, readme].filter(Boolean).join('\n\n'), 14000),
      url,
      sourceLabel: 'GitHub 仓库'
    };
  }

  markSeen(key) {
    const now = Date.now();
    for (const [seen, at] of this.seen) {
      if (now - at < seenTtlMs) break;
      this.seen.delete(seen);
    }
    if (this.seen.has(key)) return false;
    this.seen.set(key, now);
    while (this.seen.size > seenLimit) {
      this.seen.delete(this.seen.keys().next().value);
    }
    return true;
  }

  logFields(event) {
    return {
      ...(event.message_type === 'group' ? { group: String(event.group_id) } : { messageType: 'private', user: String(event.user_id) }),
      source: 'web_summary'
    };
  }

  close() {
    this.closed = true;
    this.seen.clear();
    for (const controller of this.controllers) controller.abort();
  }
}
