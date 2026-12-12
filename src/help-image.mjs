import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromiumPath } from './douyin-browser.mjs';

// 限制全进程同时启动的无头 Chromium 帮助图渲染数量，防止突发请求挤占内存
const MAX_CONCURRENT_HELP_RENDERS = 2;
let activeHelpRenders = 0;
const helpRenderWaiters = [];

async function acquireHelpRenderSlot(signal) {
  if (signal?.aborted) throw new Error('渲染已取消');
  if (activeHelpRenders < MAX_CONCURRENT_HELP_RENDERS) {
    activeHelpRenders++;
    return;
  }
  await new Promise((resolve, reject) => {
    const entry = { resolve, reject };
    const onAbort = () => {
      const idx = helpRenderWaiters.indexOf(entry);
      if (idx >= 0) helpRenderWaiters.splice(idx, 1);
      reject(new Error('渲染已取消'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    entry.cleanup = () => signal?.removeEventListener('abort', onAbort);
    helpRenderWaiters.push(entry);
  });
}

function releaseHelpRenderSlot() {
  const next = helpRenderWaiters.shift();
  if (next) {
    next.cleanup?.();
    next.resolve();
    return;
  }
  activeHelpRenders = Math.max(0, activeHelpRenders - 1);
}

export class HelpImage {
  constructor({ executable = chromiumPath(), page, width, height, label } = {}) {
    this.page = page; this.size = { width, height }; this.label = label;
    this.executable = executable; this.controllers = new Set(); this.cached = null; this.pending = null;
  }
  async create() {
    if (this.cached) return this.cached;
    if (!this.pending) this.pending = this.render().finally(() => { this.pending = null; });
    return this.pending;
  }
  async render() {
    if (!this.executable) throw new Error(`${this.label}需要 Chromium`);
    const controller = new AbortController();
    this.controllers.add(controller);
    await acquireHelpRenderSlot(controller.signal).catch(err => {
      this.controllers.delete(controller);
      throw err;
    });
    const directory = mkdtempSync(join(tmpdir(), 'qqbot-help-image-'));
    const path = join(directory, 'help.png');
    try {
      await new Promise((resolve, reject) => {
        const child = spawn(this.executable, ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
          '--disable-background-networking', '--disable-extensions', '--disable-sync', '--no-first-run', '--no-default-browser-check',
          '--hide-scrollbars', '--force-device-scale-factor=1', '--proxy-server=http://127.0.0.1:9', '--proxy-bypass-list=<-loopback>',
          `--user-data-dir=${join(directory, 'profile')}`, `--window-size=${this.size.width},${this.size.height}`,
          `--screenshot=${path}`, this.page.href],
        { stdio: 'ignore', detached: process.platform !== 'win32' });
        const stop = () => { try { if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL'); else child.kill('SIGKILL'); } catch {} };
        controller.signal.addEventListener('abort', stop, { once: true });
        const timer = setTimeout(() => controller.abort(), 30000); timer.unref();
        const finish = error => {
          clearTimeout(timer); controller.signal.removeEventListener('abort', stop);
          error ? reject(error) : resolve();
        };
        child.once('error', () => finish(new Error(`${this.label}渲染启动失败`)));
        child.once('close', code => finish(code === 0 && !controller.signal.aborted ? null : new Error(`${this.label}生成失败或已取消`)));
      });
      if (controller.signal.aborted || statSync(path).size > 5 * 1024 * 1024) throw new Error(`${this.label}无效`);
      const bytes = readFileSync(path);
      if (bytes.length < 24 || !bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
        || bytes.readUInt32BE(16) !== this.size.width || bytes.readUInt32BE(20) !== this.size.height) throw new Error(`${this.label}格式无效`);
      this.cached = 'base64://' + bytes.toString('base64');
      return this.cached;
    } finally {
      releaseHelpRenderSlot();
      this.controllers.delete(controller); rmSync(directory, { recursive: true, force: true });
    }
  }
  cancel() { for (const controller of this.controllers) controller.abort(); }
}
