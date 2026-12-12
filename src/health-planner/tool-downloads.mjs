import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const moduleDir = dirname(fileURLToPath(import.meta.url));
const shortcutsDir = join(moduleDir, 'shortcuts');
const assetsDir = join(moduleDir, 'tool');

const VERSION = '1.1.3';
export const WATCH_SHARING_SETTINGS = '设置 → App → 快捷指令 → 高级 → 允许共享大量数据';

export const SHORTCUT_ITEMS = [
  {
    name: 'health-meals-bot-to-apple.shortcut',
    qqFilename: 'Bot记餐写回Apple健康.shortcut',
    title: 'Bot 记餐写回 Apple 健康',
    tag: 'RECOMMENDED · VPS → APPLE HEALTH',
    featured: true,
    summary: '将 VPS / QQ 端记录的待同步餐食（膳食能量、蛋白质、碳水、总脂肪）与体重/体脂，按原记录日期单向写入 Apple 健康并确认出队。',
    pills: ['单向 VPS → Apple 健康', '膳食能量 / 营养素 / 体征', '每次最多 50 条'],
    detail: '仅写入 Apple 健康，不读取或上传手机步数/活动消耗。建议在「快捷指令 → 自动化」新建每日定时个人自动化（如 13:00 / 19:30 / 22:30）静默写回。'
  },
  {
    name: 'health-watch-yesterday-to-bot.shortcut',
    qqFilename: '上传昨日AppleWatch健康.shortcut',
    title: '上传昨日 Apple Watch 健康',
    tag: 'DAILY 12:00 · APPLE WATCH → VPS',
    featured: true,
    summary: '批量读取 Apple Watch 昨日活动能耗、步数、运动/站立、心率/静息心率/HRV、血氧、呼吸频率、夜间腕温与睡眠阶段，静默上传到 VPS 按日加密归档。',
    pills: ['每天 12:00 定时自动化', '15 项核心 Watch 指标', '支持按日期补传'],
    detail: '按时间段分批读取原始样本。某项无法完整读取时会提示缺失项，其余完整指标继续上传。请先解锁手动运行一次。'
  },
  {
    name: 'health-quick-log-meal.shortcut',
    qqFilename: '桌面一键记一餐.shortcut',
    title: '桌面一键记一餐',
    tag: 'QUICK LOG · 记餐并写入健康',
    featured: false,
    summary: '支持直接识别剪贴板中复制的菜名/外卖文字或截图，也支持粘贴修改、拍照与相册选图，直连 VPS 估算入账并当场写回 Apple 健康。',
    pills: ['识别剪贴板文字/截图', '自动写回健康', '剩余预算通知'],
    detail: '默认置顶「识别剪贴板内容」，复制文字或截图后点一下即可在 VPS 入账、写回 Apple 健康并弹出今日剩余预算；亦可放到主屏幕随时记餐。'
  },
  {
    name: 'health-import-unsynced-to-apple.shortcut',
    qqFilename: '导入未同步记录到Apple健康.shortcut',
    title: '导入未同步记录到 Apple 健康',
    tag: 'ZERO CONFIG · 免配直接导入',
    featured: false,
    summary: '无需填写服务器地址与个人 Token！搭配网页后台「健康监看」生成未同步数据包，可一键唤起或从剪贴板按原日期批量写回 Apple 健康。',
    pills: ['免填服务器 / Token', '支持饮食与体重体脂', '一键唤起 / 剪贴板'],
    detail: '导入后无需配置任何参数；在健康监看后台生成「未同步数据包」并点一键唤起（或复制 JSON 后直接运行）即可按原记录时间补写。'
  }
];

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function readAsset(filename) {
  return readFileSync(join(assetsDir, filename));
}

function readShortcutBinary(name) {
  const fullPath = join(shortcutsDir, name);
  if (!existsSync(fullPath)) return null;
  try {
    const stat = lstatSync(fullPath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 32 || stat.size > 2 * 1024 * 1024) return null;
    return readFileSync(fullPath);
  } catch {
    return null;
  }
}

/** Return the validated, Apple-signed .shortcut installers available for QQ or HTTP delivery. */
export function listShortcutInstallers() {
  const result = [];
  for (const item of SHORTCUT_ITEMS) {
    const bytes = readShortcutBinary(item.name);
    if (bytes) {
      result.push({
        name: item.name,
        qqFilename: item.qqFilename || item.name,
        title: item.title,
        path: join(shortcutsDir, item.name),
        bytes
      });
    }
  }
  return result;
}

function formatBytes(bytes) {
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function renderPage({ publicUrl = '' } = {}) {
  const configured = String(publicUrl || '').trim().replace(/\/+$/, '');
  const fallbackDisplay = configured || '将自动识别当前网页地址';

  const cardsHtml = SHORTCUT_ITEMS.map(item => {
    const bytes = readShortcutBinary(item.name);
    const metaText = bytes
      ? `${item.name} · ${formatBytes(bytes.length)} · Apple 已签名`
      : '快捷指令文件暂未构建';
    const actionHtml = bytes
      ? `<a class="button ${item.featured ? 'button-mint' : 'button-light'}" href="/downloads/${item.name}">一键添加到 iPhone 快捷指令</a>`
      : `<span class="button button-light" aria-disabled="true">暂未就绪</span>`;
    return `
      <article class="card${item.featured ? ' card-featured' : ''}">
        <div class="card-top">
          <span class="badge">${item.tag}</span>
        </div>
        <h3>${item.title}</h3>
        <p class="card-desc">${item.summary}</p>
        <div class="pill-row">${item.pills.map(p => `<span>${p}</span>`).join('')}</div>
        <p class="card-detail">${item.detail}</p>
        <div class="card-action">
          ${actionHtml}
          <p class="meta">${metaText}</p>
        </div>
      </article>`;
  }).join('\n');

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="theme-color" content="#f6f7f2">
  <meta name="description" content="一键安装 QQ Bot 健康饮食管家所需的 Apple 快捷指令：将 VPS 端记录的饮食与体征数据单向同步写入 Apple 健康。">
  <title>Apple 健康快捷指令安装中心 · 健康饮食管家</title>
  <link rel="stylesheet" href="/tools/health/health.css">
</head>
<body>
<header class="site-header">
  <div class="header-inner">
    <a class="brand" href="/tools/health/">
      <span class="brand-mark" aria-hidden="true">
        <svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 21s-7-4.5-9-9.2C1.4 8 3.8 4.5 7.4 4.5c2 0 3.7 1 4.6 2.5.9-1.5 2.6-2.5 4.6-2.5C20.2 4.5 22.6 8 21 11.8 19 16.5 12 21 12 21Z"/></svg>
      </span>
      <span>健康快捷指令中心<small>APPLE HEALTH × WATCH</small></span>
    </a>
    <nav aria-label="页面导航">
      <a href="#shortcuts">一键安装</a>
      <a href="#steps">三步配置</a>
      <a href="#faq">常见问题</a>
      <a href="/health-monitor/">健康监看后台 ↗</a>
    </nav>
    <span class="version"><span class="dot"></span>v${VERSION}</span>
  </div>
</header>

<main>
  <section class="hero container">
    <div>
      <p class="eyebrow"><span class="dot"></span>Apple 官方签名 · 无需 macOS 应用 · 饮食写回 &amp; Watch 昨日归档</p>
      <h1>饮食体征写回 Apple 健康，<br><span>Watch 昨日数据每日自动归档。</span></h1>
      <p class="hero-desc">无需安装任何电脑端或 macOS 应用。直接在 QQ 私聊发 <code>/健康 同步</code>（或在群聊发 <code>/健康 快捷指令</code>），机器人会把 4 个已签名 <code>.shortcut</code> 直接发到你手机（含每日 12:00 定时上传 Apple Watch 昨日核心健康数据的指令）；也可在本页用 iPhone Safari 备用下载。</p>
    </div>
    <div class="server-box">
      <p class="server-box-kicker">STEP 0 / 先复制你的服务器地址</p>
      <h2>安装弹窗第一步会问「服务器地址」</h2>
      <div class="server-url-row">
        <code id="server-url-code" class="server-url-code" data-configured="${escapeHtml(configured)}">${escapeHtml(fallbackDisplay)}</code>
        <button id="copy-server-url" class="button button-dark" type="button">复制服务器地址</button>
      </div>
      <p id="copy-status" class="copy-status" role="status"></p>
      <p class="server-note">个人同步 Token 请回到 QQ 私聊发送 <code>/健康 同步</code> 获取，本页面不会收集或保存你的个人 Token。</p>
    </div>
  </section>

  <section class="downloads-section container" id="shortcuts">
    <div class="section-heading">
      <div>
        <p class="section-kicker">01 / ONE-TAP INSTALL</p>
        <h2>选择需要安装的快捷指令</h2>
      </div>
      <p>前 3 个联网指令按弹窗填入服务器地址与个人 Token，第 4 个免配置即可导入未同步数据包</p>
    </div>
    <div class="download-grid">${cardsHtml}</div>
  </section>

  <section class="guide-section container" id="steps">
    <div class="section-heading">
      <div>
        <p class="section-kicker">02 / SETUP GUIDE</p>
        <h2>iPhone 安装与权限只需 3 步</h2>
      </div>
    </div>
    <div class="steps-grid">
      <article class="step-card">
        <p class="step-num">STEP 01</p>
        <h3>QQ 直接收文件或复制地址</h3>
        <p>推荐在 QQ 私聊机器人发 <code>/健康 同步</code>，Bot 会把 4 个 <code>.shortcut</code> 文件、服务器地址和个人 Token 一并发给你；若从本页 Safari 下载，先点上方「复制服务器地址」再发 <code>/健康 同步</code> 拷 Token。</p>
      </article>
      <article class="step-card">
        <p class="step-num">STEP 02</p>
        <h3>导入快捷指令并授权</h3>
        <p>在快捷指令 App 导入文件。联网指令按提示粘贴服务器地址和个人 Token。解锁并手动运行一次 Apple Watch 上传指令，完成首次授权。</p>
      </article>
      <article class="step-card">
        <p class="step-num">STEP 03</p>
        <h3>配置 12:00 定时自动化</h3>
        <p>在「快捷指令 → 自动化 → 特定时间」为「上传昨日 Apple Watch 健康」设定<b>每天 12:00 · 立即运行（关闭运行前询问）</b>；同时可为「Bot 记餐写回 Apple 健康」设每日定时写回。</p>
      </article>
    </div>
  </section>

  <section class="faq-section container" id="faq">
    <div class="section-heading">
      <div>
        <p class="section-kicker">03 / FAQ</p>
        <h2>常见问题</h2>
      </div>
    </div>
    <div class="faq-list">
      <details>
        <summary>下载的文件为什么打不开，或提示无法在非 Safari 浏览器导入？</summary>
        <p>无需安装任何电脑端或 macOS 应用。建议直接在 QQ 发 <code>/健康 同步</code>（私聊）或 <code>/健康 快捷指令</code> 接收 <code>.shortcut</code> 文件后，在 iPhone 上点「用其他应用打开 → 快捷指令」；若从网页下载，请点击右上角切换为 iPhone 自带 <b>Safari</b>，或下载到「文件」App 后点击导入。</p>
      </details>
      <details>
        <summary>运行时提示「TLS 错误导致安全连接失败」怎么解决？</summary>
        <p>说明快捷指令里填的服务器地址用了 <code>https://</code>，而当前服务端监听的是 <code>http://</code> 端口（例如 <code>http://你的IP:3080</code>）。在「快捷指令」App 点开对应指令右上角「…」，把最顶部第 1 格「文本」改回 <code>http://...</code> 即可（也可直接在 QQ 私聊发 <code>/健康 同步</code>，长按复制单独发给你的那条纯地址消息）。</p>
      </details>
      <details>
        <summary>安装时如果漏填了服务器地址或 Token，还能修改吗？</summary>
        <p>可以。在「快捷指令」App 里点开对应指令右上角「…」，把最顶部两个「文本」动作里的内容分别改成你的服务器地址（注意保留正确的 <code>http://</code> 或 <code>https://</code>）和个人同步 Token 即可，无需重装。</p>
      </details>
      <details>
        <summary>需要设置 iPhone 自动定时把 VPS 数据同步到 Apple 健康吗？</summary>
        <p>推荐为「Bot 记餐写回 Apple 健康」添加 1～3 个个人自动化（如每天 13:00、19:30、22:30 选择「立即运行」并关闭「运行时通知」）。它只把 VPS 端待同步的饮食热量、三大营养素及体重/体脂按原记录时间单向写入 Apple 健康，不会读取或上传 Apple 健康里的任何数据。</p>
      </details>
      <details>
        <summary>提示「正尝试共享多个健康项目，这不受允许」怎么办？</summary>
        <p>请导入新版后解锁手动运行。若通知提示某项时间窗无法缩小，而你需要补传完整原始样本，可先在 iPhone 打开「${WATCH_SHARING_SETTINGS}」，再把快捷指令顶部第 4 个文本改成「完整」重跑。</p>
      </details>
      <details>
        <summary>「上传昨日 Apple Watch 健康」在 12:00 锁屏时自动运行没读到数据怎么办？</summary>
        <p>iOS 在锁屏状态下会加密保护 Apple 健康数据库，定时自动化启动时可能暂时无法读取健康样本。此时指令会发送一条提醒通知（不会泄露 Token）；你解锁手机后点一下该指令即可同日幂等补传，也可以额外加一条「打开常用 App / 连上家中 Wi-Fi 时立即运行」的无交互补传自动化。</p>
      </details>
      <details>
        <summary>我的个人 Token 会不会泄露给服务器上的其他人？</summary>
        <p>不会。4 个 <code>.shortcut</code> 安装包均为空白模板（只含签名后的指令逻辑，不含任何密钥或私人地址）；Token 只通过 Apple 原生「导入提问」保存在你自己的 iPhone 本地。如果怀疑泄露，在 QQ 私聊发送 <code>/健康 同步 重置</code> 即可立刻作废旧 Token。</p>
      </details>
    </div>
  </section>
</main>

<footer class="site-footer container">
  <span>健康饮食管家 · Apple Shortcuts 安装中心 v${VERSION}</span>
  <span>安装包经 macOS Apple 签名认证 · 不含任何个人凭据</span>
  <a href="/tools/health/manifest.json">查看文件 SHA-256 校验清单</a>
</footer>

<script src="/tools/health/health.js"></script>
</body>
</html>
`;
}

/**
 * Serve the public Apple Shortcuts landing page, manifest, and signed .shortcut installers.
 */
export function healthToolResponse(path, method, { publicUrl = '' } = {}) {
  if (!path.startsWith('/tools/health') && !path.startsWith('/downloads/health-')) return null;
  const json = (status, value, extraHeaders = {}) => ({
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...extraHeaders },
    body: Buffer.from(JSON.stringify(value))
  });

  const shortcutRoutes = new Map(SHORTCUT_ITEMS.map(item => [`/downloads/${item.name}`, item]));
  const staticRoutes = new Set([
    '/tools/health',
    '/tools/health/',
    '/tools/health/health.css',
    '/tools/health/health.js',
    '/tools/health/manifest.json'
  ]);

  if (!staticRoutes.has(path) && !shortcutRoutes.has(path)) {
    return json(404, { error: '快捷指令资源不存在' });
  }
  if (!['GET', 'HEAD'].includes(method)) {
    return json(405, { error: '此地址只提供快捷指令与说明下载' }, { Allow: 'GET, HEAD' });
  }
  if (path === '/tools/health') {
    return { status: 302, headers: { Location: '/tools/health/' }, body: Buffer.alloc(0) };
  }

  if (path === '/tools/health/manifest.json') {
    const files = SHORTCUT_ITEMS.map(item => {
      const bytes = readShortcutBinary(item.name);
      return {
        name: item.name,
        title: item.title,
        url: `/downloads/${item.name}`,
        available: Boolean(bytes),
        bytes: bytes ? bytes.length : 0,
        sha256: bytes ? sha256(bytes) : null
      };
    });
    return json(200, { version: VERSION, files });
  }

  let body;
  let contentType;
  const extraHeaders = {};

  if (shortcutRoutes.has(path)) {
    const item = shortcutRoutes.get(path);
    const bytes = readShortcutBinary(item.name);
    if (!bytes) return json(503, { error: '快捷指令安装包尚未生成，请联系管理员' });
    body = bytes;
    contentType = 'application/octet-stream';
    const unicodeFilename = encodeURIComponent(item.qqFilename || item.name)
      .replace(/['()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
    extraHeaders['Content-Disposition'] = `attachment; filename="${item.name}"; filename*=UTF-8''${unicodeFilename}`;
  } else if (path === '/tools/health/') {
    body = Buffer.from(renderPage({ publicUrl }));
    contentType = 'text/html; charset=utf-8';
  } else if (path === '/tools/health/health.css') {
    body = readAsset('health.css');
    contentType = 'text/css; charset=utf-8';
  } else {
    body = readAsset('health.js');
    contentType = 'text/javascript; charset=utf-8';
  }

  return {
    status: 200,
    headers: {
      'Content-Type': contentType,
      'Content-Length': String(body.length),
      ETag: `"${sha256(body)}"`,
      ...extraHeaders
    },
    body
  };
}
