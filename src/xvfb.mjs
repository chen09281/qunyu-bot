import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

const CACHE_SUBDIRS = [
  join('Default', 'Cache'),
  join('Default', 'Code Cache'),
  join('Default', 'GPUCache'),
  join('Default', 'Service Worker', 'CacheStorage'),
  'ShaderCache',
  'GrShaderCache'
];

const SINGLETON_FILES = ['SingletonLock', 'SingletonSocket', 'SingletonCookie'];
const HASH_FILE = '.douyin-cookie-hash';

export function xvfbPath(env = process.env) {
  return [env.QQBOT_XVFB, '/usr/bin/Xvfb', '/usr/X11R6/bin/Xvfb']
    .find(candidate => candidate && existsSync(candidate)) || '';
}

export function sanitizeDesktopUserAgent(ua = '') {
  return String(ua || '').replace(/HeadlessChrome\//g, 'Chrome/').trim();
}

export function stealthNewDocumentScript() {
  return `(() => {
    try {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined, configurable: true });
      Object.defineProperty(navigator, 'languages', { get: () => ['zh-CN', 'zh', 'en'], configurable: true });
    } catch {}
  })();`;
}

export async function applyStealthToPage(call) {
  await call('Page.addScriptToEvaluateOnNewDocument', { source: stealthNewDocumentScript() }).catch(() => {});
  const versionInfo = await call('Browser.getVersion', {}, '').catch(() => null);
  if (versionInfo?.userAgent && /HeadlessChrome\//i.test(versionInfo.userAgent)) {
    await call('Emulation.setUserAgentOverride', {
      userAgent: sanitizeDesktopUserAgent(versionInfo.userAgent),
      acceptLanguage: 'zh-CN,zh;q=0.9,en;q=0.8'
    }).catch(() => {});
  }
}

export function buildChromiumArgs({
  headless = true,
  proxyArgs = [],
  profileDir = '',
  width = 1280,
  height = 900,
  muteAudio = true
} = {}) {
  const args = [
    ...(headless ? ['--headless=new'] : []),
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-blink-features=AutomationControlled',
    '--disable-infobars',
    '--lang=zh-CN',
    ...(muteAudio ? ['--mute-audio'] : []),
    '--remote-debugging-address=127.0.0.1',
    '--remote-debugging-port=0',
    `--window-size=${width},${height}`,
    ...proxyArgs,
    ...(profileDir ? [`--user-data-dir=${profileDir}`] : []),
    'about:blank'
  ];
  return args;
}

export async function startXvfb({
  width = 1280,
  height = 900,
  bin = xvfbPath(),
  timeoutMs = 4000,
  spawnImpl = spawn,
  checkExists = existsSync
} = {}) {
  if (!bin || process.platform === 'win32') return null;
  let child;
  try {
    child = spawnImpl(
      bin,
      ['-displayfd', '3', '-screen', '0', `${width}x${height}x24`, '-nolisten', 'tcp', '-ac'],
      { detached: true, stdio: ['ignore', 'ignore', 'pipe', 'pipe'] }
    );
  } catch {
    return null;
  }
  child.stderr?.resume?.();

  let exited = false;
  const onExit = () => { exited = true; };
  child.once('error', onExit);
  child.once('exit', onExit);
  const displayFd = child.stdio?.[3];
  let displayNum = null;
  let displayOutput = '';
  let invalidOutput = !displayFd;
  displayFd?.on('data', chunk => {
    displayOutput += chunk.toString();
    if (displayOutput.length > 32) invalidOutput = true;
    const match = /^(\d+)\n/.exec(displayOutput);
    if (match && Number.isSafeInteger(Number(match[1]))) displayNum = Number(match[1]);
    else if (displayOutput.includes('\n')) invalidOutput = true;
  });
  displayFd?.once('error', () => { invalidOutput = true; });
  displayFd?.once('end', () => { if (displayNum === null) invalidOutput = true; });

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    if (!exited && child.pid) {
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch {
        try { child.kill('SIGTERM'); } catch {}
      }
      const killTimer = setTimeout(() => {
        if (exited) return;
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          try { child.kill('SIGKILL'); } catch {}
        }
      }, 1000);
      killTimer.unref?.();
    }
  };

  const deadline = Date.now() + Math.max(500, timeoutMs);
  while (Date.now() < deadline && !exited && !invalidOutput) {
    if (displayNum !== null && checkExists(`/tmp/.X11-unix/X${displayNum}`)) {
      const display = `:${displayNum}`;
      return { display, displayNum, env: { DISPLAY: display }, close };
    }
    await pause(40);
  }
  close();
  return null;
}

function dirSizeBytes(dir, maxDepth = 4) {
  if (maxDepth < 0) return 0;
  let total = 0;
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return 0; }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const target = join(dir, entry.name);
    try {
      const stat = lstatSync(target);
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) total += dirSizeBytes(target, maxDepth - 1);
      else if (stat.isFile()) total += stat.size;
    } catch {}
  }
  return total;
}

export function assertSafeProfileDir(profileDir) {
  if (!profileDir || typeof profileDir !== 'string') throw new Error('浏览器档案目录无效');
  try {
    const stat = lstatSync(profileDir);
    if (stat.isSymbolicLink()) throw new Error('抖音浏览器档案目录不能是符号链接');
    if (!stat.isDirectory()) throw new Error('抖音浏览器档案路径无效');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  }
}

export function preparePersistentProfile(profileDir, { maxCacheBytes = 80 * 1024 * 1024 } = {}) {
  assertSafeProfileDir(profileDir);
  for (const lockName of SINGLETON_FILES) {
    const lockPath = join(profileDir, lockName);
    try {
      lstatSync(lockPath);
      unlinkSync(lockPath);
    } catch {}
  }
  let cacheBytes = 0;
  const presentCaches = [];
  for (const rel of CACHE_SUBDIRS) {
    const dir = join(profileDir, rel);
    try {
      const stat = lstatSync(dir);
      if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
      presentCaches.push(dir);
      cacheBytes += dirSizeBytes(dir);
    } catch {}
  }
  if (cacheBytes > maxCacheBytes) {
    for (const dir of presentCaches) {
      try { rmSync(dir, { recursive: true, force: true }); } catch {}
    }
  }
  return profileDir;
}

export function clearPersistentProfile(profileDir) {
  if (!profileDir) return;
  try {
    const stat = lstatSync(profileDir);
    if (stat.isSymbolicLink()) {
      unlinkSync(profileDir);
      return;
    }
    rmSync(profileDir, { recursive: true, force: true });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

export function cookieTextDigest(cookieText = '') {
  return createHash('sha256').update(String(cookieText || '')).digest('hex');
}

export function readProfileCookieHash(profileDir) {
  if (!profileDir) return '';
  const file = join(profileDir, HASH_FILE);
  let fd;
  try {
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 256) return '';
    return readFileSync(fd, 'utf8').trim();
  } catch {
    return '';
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch {}
  }
}

export function writeProfileCookieHash(profileDir, digest) {
  if (!profileDir) return;
  assertSafeProfileDir(profileDir);
  const file = join(profileDir, HASH_FILE);
  try {
    const stat = lstatSync(file);
    if (stat.isSymbolicLink()) unlinkSync(file);
  } catch {}
  writeFileSync(file, `${String(digest || '').trim()}\n`, { mode: 0o600 });
}
