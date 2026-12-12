import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { createEncryptedBackup } from './backup.mjs';
import { atomicWriteJson, quarantineCorruptFile, redactSecrets } from './security.mjs';

const HOUR_MS = 3_600_000;
const BACKUP_EXT = '.qqbak.enc';
const DEFAULT_SETTINGS = Object.freeze({ enabled: false, intervalHours: 24, keepCount: 7, passphrase: '' });
const SETTING_KEYS = new Set(['enabled', 'intervalHours', 'keepCount', 'passphrase']);

function assertNotSymlink(filePath, label) {
  try {
    if (lstatSync(filePath).isSymbolicLink()) throw new Error(`${label}不能是符号链接`);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

function validatePatch(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new Error('自动备份配置格式错误');
  }
  const next = {};
  for (const key of Object.keys(patch)) {
    if (!SETTING_KEYS.has(key)) throw new Error(`不支持的自动备份配置项：${key}`);
  }
  if (Object.hasOwn(patch, 'enabled')) {
    if (typeof patch.enabled !== 'boolean') throw new Error('自动备份开关必须为布尔值');
    next.enabled = patch.enabled;
  }
  if (Object.hasOwn(patch, 'intervalHours')) {
    const hours = Number(patch.intervalHours);
    if (!Number.isFinite(hours) || hours < 1 || hours > 720) {
      throw new Error('自动备份间隔需在 1–720 小时之间');
    }
    next.intervalHours = hours;
  }
  if (Object.hasOwn(patch, 'keepCount')) {
    const count = Number(patch.keepCount);
    if (!Number.isInteger(count) || count < 1 || count > 30) {
      throw new Error('自动备份保留份数需在 1–30 之间');
    }
    next.keepCount = count;
  }
  if (Object.hasOwn(patch, 'passphrase')) {
    const value = patch.passphrase;
    if (value === undefined || value === null) {
      // Omitted: keep the existing passphrase.
    } else if (typeof value !== 'string') {
      throw new Error('备份密码必须为字符串');
    } else if (value.trim() !== '') {
      if (value.length < 8) throw new Error('备份密码至少需要 8 个字符');
      next.passphrase = value;
    }
    // Blank input keeps the existing passphrase.
  }
  return next;
}

export class AutoBackupService {
  constructor(dataDir, store, { log = () => {}, now = () => Date.now() } = {}) {
    this.store = store;
    this.log = log;
    this.now = now;
    this.dataDir = resolve(dataDir);
    this.path = join(this.dataDir, 'auto-backup.json');
    this.backupDir = join(this.dataDir, 'backups');
    this.settings = { ...DEFAULT_SETTINGS };
    this.lastBackupAt = 0;
    this.lastBackupFile = '';
    this.lastError = '';
    this.timer = null;
    this.started = false;
    this.closed = false;
    this.running = false;
    mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    assertNotSymlink(this.path, '自动备份配置');
    assertNotSymlink(this.backupDir, '自动备份目录');
    this.load();
  }

  load() {
    if (!existsSync(this.path)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.path, 'utf8'));
      if (parsed?.version !== 1 || !parsed.settings || typeof parsed.settings !== 'object' || Array.isArray(parsed.settings)) {
        throw new Error('自动备份配置格式错误');
      }
      this.settings = { ...DEFAULT_SETTINGS, ...validatePatch(parsed.settings) };
      this.lastBackupAt = Number.isFinite(Number(parsed.lastBackupAt)) && Number(parsed.lastBackupAt) > 0
        ? Number(parsed.lastBackupAt)
        : 0;
      this.lastBackupFile = typeof parsed.lastBackupFile === 'string' ? parsed.lastBackupFile : '';
      this.lastError = typeof parsed.lastError === 'string' ? redactSecrets(parsed.lastError).slice(0, 500) : '';
    } catch (error) {
      const backup = quarantineCorruptFile(this.path);
      this.log('warn', `[auto-backup] 自动备份配置损坏，已隔离至 ${backup || this.path}: ${error.message}`);
      this.settings = { ...DEFAULT_SETTINGS };
      this.lastError = '自动备份配置损坏，已重置';
    }
  }

  persist() {
    atomicWriteJson(this.path, {
      version: 1,
      settings: { ...this.settings },
      lastBackupAt: this.lastBackupAt,
      lastBackupFile: this.lastBackupFile,
      lastError: this.lastError
    });
  }

  getSettings() {
    return {
      enabled: this.settings.enabled,
      intervalHours: this.settings.intervalHours,
      keepCount: this.settings.keepCount,
      passphraseConfigured: Boolean(this.settings.passphrase || process.env.BACKUP_PASSWORD),
      lastBackupAt: this.lastBackupAt,
      lastBackupFile: this.lastBackupFile,
      lastError: this.lastError
    };
  }

  saveSettings(patch) {
    const next = { ...this.settings, ...validatePatch(patch) };
    const previous = this.settings;
    this.settings = next;
    try {
      this.persist();
    } catch (error) {
      this.settings = previous;
      throw error;
    }
    return this.getSettings();
  }

  listBackups() {
    if (!existsSync(this.backupDir)) return [];
    if (lstatSync(this.backupDir).isSymbolicLink()) throw new Error('自动备份目录不能是符号链接');
    const backups = [];
    for (const dirent of readdirSync(this.backupDir, { withFileTypes: true })) {
      if (!dirent.name.endsWith(BACKUP_EXT)) continue;
      const full = join(this.backupDir, dirent.name);
      let stats;
      try {
        stats = lstatSync(full);
      } catch {
        continue;
      }
      if (!stats.isFile()) continue;
      backups.push({ name: dirent.name, bytes: stats.size, mtimeMs: stats.mtimeMs });
    }
    return backups.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
  }

  prune() {
    const stale = this.listBackups().slice(this.settings.keepCount);
    for (const item of stale) {
      try {
        unlinkSync(join(this.backupDir, item.name));
      } catch {
        this.log('warn', `[auto-backup] 清理旧备份失败：${item.name}`);
      }
    }
    return stale.map(item => item.name);
  }

  runBackup(overridePassphrase = '') {
    if (this.closed) throw new Error('自动备份服务已关闭');
    const passphrase = String(overridePassphrase || this.settings.passphrase || process.env.BACKUP_PASSWORD || '');
    try {
      if (!passphrase) throw new Error('尚未配置自动备份密码');
      if (passphrase.length < 8) throw new Error('备份密码至少需要 8 个字符');
      assertNotSymlink(this.backupDir, '自动备份目录');
      mkdirSync(this.backupDir, { recursive: true, mode: 0o700 });
      const stamp = new Date(this.now()).toISOString().replace(/[:.]/g, '-');
      const file = join(this.backupDir, `auto-${stamp}.qqbak.enc`);
      const result = createEncryptedBackup(this.dataDir, passphrase, file);
      const stats = statSync(result.path);
      this.lastBackupAt = this.now();
      this.lastBackupFile = result.path;
      this.lastError = '';
      this.persist();
      this.log('info', `[auto-backup] 自动备份完成：${basename(result.path)}（${result.files} 个文件，${stats.size} 字节）`);
      this.prune();
      return { path: result.path, files: result.files, bytes: stats.size };
    } catch (error) {
      this.lastError = redactSecrets(error.message).slice(0, 500);
      try {
        this.persist();
      } catch {}
      this.log('warn', `[auto-backup] 自动备份失败：${this.lastError}`);
      throw error;
    }
  }

  tick() {
    if (this.closed || this.running || !this.settings.enabled) return false;
    const intervalMs = this.settings.intervalHours * HOUR_MS;
    if (this.lastBackupAt > 0 && this.now() - this.lastBackupAt < intervalMs) return false;
    this.running = true;
    try {
      this.runBackup();
      return true;
    } catch {
      return false;
    } finally {
      this.running = false;
    }
  }

  start() {
    if (this.closed || this.started) return;
    this.started = true;
    this.timer = setInterval(() => { this.tick(); }, HOUR_MS);
    this.timer.unref?.();
    this.tick();
  }

  close() {
    this.closed = true;
    this.started = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
