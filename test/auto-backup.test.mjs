import test from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, randomBytes, scryptSync } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { createEncryptedBackup, inspectEncryptedBackup, restoreEncryptedBackup, restoreEncryptedBackupBuffer } from '../src/backup.mjs';
import { AutoBackupService } from '../src/auto-backup.mjs';

const PASSWORD = 'backup-pass-1234';
const MAGIC = Buffer.from('QQBOTBAK1');

function makeDataDir(t, files = { 'data.txt': 'hello' }) {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-auto-bak-'));
  for (const [name, content] of Object.entries(files)) {
    const full = join(dir, name);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Keep the ambient BACKUP_PASSWORD from changing what these tests observe. */
function clearBackupPasswordEnv(t) {
  const previous = process.env.BACKUP_PASSWORD;
  delete process.env.BACKUP_PASSWORD;
  t.after(() => {
    if (previous === undefined) delete process.env.BACKUP_PASSWORD;
    else process.env.BACKUP_PASSWORD = previous;
  });
}

/** Build an archive in the same on-disk format so malicious manifests can be tested. */
function buildArchive(entries, password = PASSWORD) {
  const manifest = JSON.stringify({ version: 1, createdAt: new Date().toISOString(), entries });
  const payload = gzipSync(Buffer.from(manifest, 'utf8'));
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = scryptSync(password, salt, 32);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(payload), cipher.final()]);
  return Buffer.concat([MAGIC, salt, iv, cipher.getAuthTag(), encrypted]);
}

test('inspectEncryptedBackup decrypts a file path or Buffer in memory and reports entries', t => {
  const dir = makeDataDir(t, { 'a.txt': 'hello world', 'nested/b.bin': Buffer.from([0, 1, 2, 3]) });
  const out = join(dir, 'backups', 'manual.qqbak.enc');
  const created = createEncryptedBackup(dir, PASSWORD, out);

  const fromFile = inspectEncryptedBackup(created.path, PASSWORD);
  assert.equal(fromFile.version, 1);
  assert.equal(fromFile.filesCount, 2);
  assert.ok(Number.isFinite(Date.parse(fromFile.createdAt)));
  assert.deepEqual(
    fromFile.entries.slice().sort((a, b) => a.path.localeCompare(b.path)),
    [
      { path: 'a.txt', bytes: 11 },
      { path: 'nested/b.bin', bytes: 4 }
    ]
  );

  const fromBuffer = inspectEncryptedBackup(readFileSync(created.path), PASSWORD);
  assert.deepEqual(fromBuffer, fromFile);

  // Inspection must not extract anything onto disk.
  assert.equal(existsSync(join(dir, 'nested')), true);
  assert.equal(existsSync(join(dir, 'a.txt')), true);
  assert.deepEqual(readdirSync(dir).sort(), ['a.txt', 'backups', 'nested']);
});

test('encrypted backup excludes ephemeral setup code and QQ login cache', t => {
  const dir = makeDataDir(t, {
    'config.json': '{}',
    'admin-setup-code.txt': 'ephemeral-secret',
    'napcat/qq/session.bin': 'qq-session'
  });
  const out = join(dir, 'backups', 'manual.qqbak.enc');
  createEncryptedBackup(dir, PASSWORD, out);
  assert.deepEqual(inspectEncryptedBackup(out, PASSWORD).entries.map(entry => entry.path), ['config.json']);
});

test('encrypted backup does not follow symlinks outside the data directory', t => {
  const dir = makeDataDir(t, { 'config.json': '{}' });
  const outside = makeDataDir(t, { 'private.txt': 'outside-secret' });
  symlinkSync(join(outside, 'private.txt'), join(dir, 'linked-secret.txt'));
  symlinkSync(outside, join(dir, 'linked-dir'));
  const out = join(dir, 'backups', 'manual.qqbak.enc');
  createEncryptedBackup(dir, PASSWORD, out);
  assert.deepEqual(inspectEncryptedBackup(out, PASSWORD).entries.map(entry => entry.path), ['config.json']);
});

test('inspectEncryptedBackup rejects corrupt headers, wrong passwords, and malformed manifests', t => {
  const dir = makeDataDir(t);
  const out = join(dir, 'backups', 'manual.qqbak.enc');
  createEncryptedBackup(dir, PASSWORD, out);
  const good = readFileSync(out);

  assert.throws(() => inspectEncryptedBackup(join(dir, 'missing.qqbak.enc'), PASSWORD), /ENOENT/);
  assert.throws(() => inspectEncryptedBackup(Buffer.from('QQBOTBAK1'), PASSWORD), /无效的加密备份文件格式/);
  assert.throws(() => inspectEncryptedBackup(Buffer.alloc(200), PASSWORD), /无效的加密备份文件格式/);
  assert.throws(() => inspectEncryptedBackup(good, 'wrong-password'), /备份解密失败/);
  assert.throws(() => inspectEncryptedBackup(good, ''), /请提供备份解密密码/);

  const tampered = Buffer.from(good);
  tampered[tampered.length - 1] ^= 0xff;
  assert.throws(() => inspectEncryptedBackup(tampered, PASSWORD), /备份解密失败/);

  const malformedManifest = (() => {
    const payload = gzipSync(Buffer.from(JSON.stringify({ version: 2, entries: [] }), 'utf8'));
    const salt = randomBytes(16);
    const iv = randomBytes(12);
    const key = scryptSync(PASSWORD, salt, 32);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const encrypted = Buffer.concat([cipher.update(payload), cipher.final()]);
    return Buffer.concat([MAGIC, salt, iv, cipher.getAuthTag(), encrypted]);
  })();
  assert.throws(() => inspectEncryptedBackup(malformedManifest, PASSWORD), /备份清单格式无效/);
});

test('restoreEncryptedBackupBuffer writes private files and nested directories', t => {
  const dir = makeDataDir(t, { 'a.txt': 'hello world', 'nested/b.bin': Buffer.from([9, 8, 7]) });
  const backup = buildArchive([
    { path: 'a.txt', data: Buffer.from('hello world').toString('base64') },
    { path: 'nested\\c.txt', data: Buffer.from('windows style').toString('base64') }
  ]);
  const target = mkdtempSync(join(tmpdir(), 'qqbot-restore-'));
  t.after(() => rmSync(target, { recursive: true, force: true }));

  const result = restoreEncryptedBackupBuffer(backup, target, PASSWORD);
  assert.equal(result.files, 2);
  assert.equal(readFileSync(join(target, 'a.txt'), 'utf8'), 'hello world');
  assert.equal(readFileSync(join(target, 'nested', 'c.txt'), 'utf8'), 'windows style');
  assert.equal(statSync(join(target, 'a.txt')).mode & 0o777, 0o600);
  assert.equal(statSync(join(target, 'nested', 'c.txt')).mode & 0o777, 0o600);

  // The file-based wrapper must accept the same archives.
  const out = join(dir, 'backups', 'roundtrip.qqbak.enc');
  createEncryptedBackup(dir, PASSWORD, out);
  const legacy = restoreEncryptedBackup(out, join(target, 'legacy'), PASSWORD);
  assert.ok(legacy.files >= 1);
  assert.equal(readFileSync(join(target, 'legacy', 'a.txt'), 'utf8'), 'hello world');
});

test('offline restore refuses stale SQLite WAL before replacing any file', t => {
  const target = makeDataDir(t, { 'config.json': 'old', 'chat.sqlite': 'old-db', 'chat.sqlite-wal': 'old-wal' });
  const archive = buildArchive([
    { path: 'config.json', data: Buffer.from('new').toString('base64') },
    { path: 'chat.sqlite', data: Buffer.from('new-db').toString('base64') }
  ]);
  assert.throws(() => restoreEncryptedBackupBuffer(archive, target, PASSWORD), /WAL\/SHM/);
  assert.equal(readFileSync(join(target, 'config.json'), 'utf8'), 'old');
  assert.equal(readFileSync(join(target, 'chat.sqlite'), 'utf8'), 'old-db');
});

test('offline restore validates staged SQLite before replacing any file', t => {
  const target = makeDataDir(t, { 'config.json': 'old', 'chat.sqlite': 'old-db' });
  const archive = buildArchive([
    { path: 'config.json', data: Buffer.from('new').toString('base64') },
    { path: 'chat.sqlite', data: Buffer.from('corrupt-db').toString('base64') }
  ]);
  assert.throws(() => restoreEncryptedBackupBuffer(archive, target, PASSWORD), /SQLite 数据库校验失败/);
  assert.equal(readFileSync(join(target, 'config.json'), 'utf8'), 'old');
  assert.equal(readFileSync(join(target, 'chat.sqlite'), 'utf8'), 'old-db');
});

test('offline restore rolls back earlier replacements if a later target cannot be created', t => {
  const target = makeDataDir(t, { 'config.json': 'old', 'blocked': 'file-not-directory' });
  const archive = buildArchive([
    { path: 'config.json', data: Buffer.from('new').toString('base64') },
    { path: 'blocked/child.txt', data: Buffer.from('new').toString('base64') }
  ]);
  assert.throws(() => restoreEncryptedBackupBuffer(archive, target, PASSWORD), /ENOTDIR/);
  assert.equal(readFileSync(join(target, 'config.json'), 'utf8'), 'old');
  assert.equal(readdirSync(target).some(name => name.startsWith('.restore-')), false);
});

test('restoreEncryptedBackupBuffer rejects wrong passwords, corrupt bodies, and traversal before writing', t => {
  const target = mkdtempSync(join(tmpdir(), 'qqbot-restore-bad-'));
  t.after(() => rmSync(target, { recursive: true, force: true }));

  assert.throws(() => restoreEncryptedBackupBuffer(Buffer.from('nope'), target, PASSWORD), /无效的加密备份文件格式/);
  const backup = buildArchive([{ path: 'ok.txt', data: Buffer.from('ok').toString('base64') }]);
  assert.throws(() => restoreEncryptedBackupBuffer(backup, target, 'wrong-password'), /备份解密失败/);
  assert.equal(existsSync(join(target, 'ok.txt')), false);

  const traversalCases = [
    '../escape.txt',
    '..\\escape.txt',
    '/etc/passwd',
    'nested/../../escape.txt',
    'C:\\Windows\\win.ini',
    './relative.txt'
  ];
  for (const badPath of traversalCases) {
    const archive = buildArchive([{ path: badPath, data: Buffer.from('x').toString('base64') }]);
    assert.throws(() => restoreEncryptedBackupBuffer(archive, target, PASSWORD), /非法路径|越界/, badPath);
  }

  // A valid entry that precedes a malicious one must not be written either.
  const mixed = buildArchive([
    { path: 'first.txt', data: Buffer.from('first').toString('base64') },
    { path: '../evil.txt', data: Buffer.from('evil').toString('base64') }
  ]);
  assert.throws(() => restoreEncryptedBackupBuffer(mixed, target, PASSWORD), /非法路径|越界/);
  assert.equal(existsSync(join(target, 'first.txt')), false);
});

test('restoreEncryptedBackupBuffer refuses symlinked ancestors and targets', t => {
  const target = mkdtempSync(join(tmpdir(), 'qqbot-restore-link-'));
  const outside = mkdtempSync(join(tmpdir(), 'qqbot-restore-outside-'));
  t.after(() => {
    rmSync(target, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  symlinkSync(outside, join(target, 'linked-dir'), 'dir');
  const throughDir = buildArchive([{ path: 'linked-dir/pwn.txt', data: Buffer.from('pwn').toString('base64') }]);
  assert.throws(() => restoreEncryptedBackupBuffer(throughDir, target, PASSWORD), /符号链接/);
  assert.equal(existsSync(join(outside, 'pwn.txt')), false);

  const outsideFile = join(outside, 'secret.txt');
  writeFileSync(outsideFile, 'original');
  symlinkSync(outsideFile, join(target, 'linked-file.txt'));
  const throughFile = buildArchive([{ path: 'linked-file.txt', data: Buffer.from('overwritten').toString('base64') }]);
  assert.throws(() => restoreEncryptedBackupBuffer(throughFile, target, PASSWORD), /符号链接/);
  assert.equal(readFileSync(outsideFile, 'utf8'), 'original');

  const symlinkRoot = join(outside, 'root-link');
  symlinkSync(target, symlinkRoot, 'dir');
  assert.throws(
    () => restoreEncryptedBackupBuffer(buildArchive([{ path: 'new.txt', data: 'bmV3' }]), symlinkRoot, PASSWORD),
    /符号链接/
  );
  assert.equal(existsSync(join(target, 'new.txt')), false);
});

test('AutoBackupService defaults, persistence, and passphrase redaction', t => {
  clearBackupPasswordEnv(t);
  const dir = makeDataDir(t);
  const service = new AutoBackupService(dir, {}, { now: () => 1_000 });
  t.after(() => service.close());

  assert.deepEqual(service.getSettings(), {
    enabled: false,
    intervalHours: 24,
    keepCount: 7,
    passphraseConfigured: false,
    lastBackupAt: 0,
    lastBackupFile: '',
    lastError: ''
  });
  assert.equal(Object.hasOwn(service.getSettings(), 'passphrase'), false);

  const invalid = [
    { enabled: 'yes' },
    { intervalHours: 0 },
    { intervalHours: 721 },
    { intervalHours: 'nope' },
    { keepCount: 0 },
    { keepCount: 31 },
    { keepCount: 1.5 },
    { passphrase: 'short' },
    { passphrase: 12345678 },
    { unexpected: true }
  ];
  for (const patch of invalid) {
    assert.throws(() => service.saveSettings(patch), undefined, JSON.stringify(patch));
  }

  const saved = service.saveSettings({ enabled: true, intervalHours: 2, keepCount: 3, passphrase: 'super-secret-pass' });
  assert.equal(saved.enabled, true);
  assert.equal(saved.intervalHours, 2);
  assert.equal(saved.keepCount, 3);
  assert.equal(saved.passphraseConfigured, true);
  assert.equal(Object.hasOwn(saved, 'passphrase'), false);
  assert.doesNotMatch(JSON.stringify(saved), /super-secret-pass/);

  const settingsPath = join(dir, 'auto-backup.json');
  assert.ok(existsSync(settingsPath));
  assert.equal(statSync(settingsPath).mode & 0o777, 0o600);
  assert.match(readFileSync(settingsPath, 'utf8'), /"enabled": true/);

  // Omitting or blanking the passphrase keeps the existing one.
  service.saveSettings({ intervalHours: 4 });
  service.saveSettings({ passphrase: '' });
  service.saveSettings({ passphrase: '   ' });
  assert.equal(service.getSettings().passphraseConfigured, true);

  const reloaded = new AutoBackupService(dir, {}, { now: () => 1_000 });
  t.after(() => reloaded.close());
  assert.equal(reloaded.getSettings().enabled, true);
  assert.equal(reloaded.getSettings().intervalHours, 4);
  assert.equal(reloaded.getSettings().passphraseConfigured, true);
  assert.doesNotMatch(JSON.stringify(reloaded.getSettings()), /super-secret-pass/);

  // Environment fallback only reports that a passphrase exists.
  const envDir = makeDataDir(t);
  const envService = new AutoBackupService(envDir, {}, { now: () => 1_000 });
  t.after(() => envService.close());
  const previous = process.env.BACKUP_PASSWORD;
  process.env.BACKUP_PASSWORD = 'env-secret-pass';
  try {
    assert.equal(envService.getSettings().passphraseConfigured, true);
    assert.doesNotMatch(JSON.stringify(envService.getSettings()), /env-secret-pass/);
  } finally {
    if (previous === undefined) delete process.env.BACKUP_PASSWORD;
    else process.env.BACKUP_PASSWORD = previous;
  }
});

test('AutoBackupService quarantines corrupt settings and rejects symlinked storage', t => {
  const dir = makeDataDir(t);
  writeFileSync(join(dir, 'auto-backup.json'), '{ not json');
  const service = new AutoBackupService(dir, {}, { now: () => 1_000 });
  t.after(() => service.close());
  assert.equal(service.getSettings().enabled, false);
  assert.match(service.getSettings().lastError, /损坏/);
  const quarantined = readdirSync(dir).filter(name => name.startsWith('auto-backup.json.corrupt.'));
  assert.equal(quarantined.length, 1);

  const realDir = makeDataDir(t);
  const linkedDir = mkdtempSync(join(tmpdir(), 'qqbot-auto-link-'));
  t.after(() => rmSync(linkedDir, { recursive: true, force: true }));
  symlinkSync(join(realDir, 'auto-backup.json'), join(linkedDir, 'auto-backup.json'));
  assert.throws(() => new AutoBackupService(linkedDir, {}, { now: () => 1_000 }), /符号链接/);

  const backupsLinked = mkdtempSync(join(tmpdir(), 'qqbot-auto-backups-link-'));
  t.after(() => rmSync(backupsLinked, { recursive: true, force: true }));
  symlinkSync(join(realDir, 'backups'), join(backupsLinked, 'backups'), 'dir');
  assert.throws(() => new AutoBackupService(backupsLinked, {}, { now: () => 1_000 }), /符号链接/);
});

test('AutoBackupService runBackup creates, records, and prunes encrypted archives', t => {
  let clock = Date.UTC(2026, 0, 1, 0, 0, 0);
  const dir = makeDataDir(t, { 'data.txt': 'payload' });
  const service = new AutoBackupService(dir, {}, { now: () => clock });
  t.after(() => service.close());
  service.saveSettings({ passphrase: 'auto-pass-123', keepCount: 2 });

  const first = service.runBackup();
  assert.ok(existsSync(first.path));
  assert.match(first.path, /\.qqbak\.enc$/);
  assert.ok(first.bytes > 0);
  assert.ok(first.files >= 1);

  const settings = service.getSettings();
  assert.equal(settings.lastBackupAt, clock);
  assert.equal(settings.lastBackupFile, first.path);
  assert.equal(settings.lastError, '');
  assert.deepEqual(service.listBackups().map(item => item.name), [first.path.split('/').pop()]);

  const inspected = inspectEncryptedBackup(first.path, 'auto-pass-123');
  assert.ok(inspected.entries.some(entry => entry.path === 'data.txt'));

  const kept = [];
  for (let i = 0; i < 3; i++) {
    clock += 3_600_000;
    kept.push(service.runBackup().path);
  }
  const listed = service.listBackups();
  assert.equal(listed.length, 2);
  assert.deepEqual(listed.map(item => item.name), [kept[2].split('/').pop(), kept[1].split('/').pop()]);
  assert.equal(existsSync(first.path), false);
  assert.equal(existsSync(kept[0]), false);
  assert.ok(listed.every(item => item.bytes > 0 && item.mtimeMs > 0));
});

test('AutoBackupService reports a missing passphrase and accepts a backup override', t => {
  clearBackupPasswordEnv(t);
  let clock = Date.UTC(2026, 1, 1);
  const dir = makeDataDir(t);
  const service = new AutoBackupService(dir, {}, { now: () => clock });
  t.after(() => service.close());

  assert.throws(() => service.runBackup(), /尚未配置自动备份密码/);
  assert.match(service.getSettings().lastError, /尚未配置/);
  assert.deepEqual(service.listBackups(), []);

  const result = service.runBackup('override-pass-99');
  assert.ok(existsSync(result.path));
  assert.equal(service.getSettings().lastError, '');
  assert.equal(inspectEncryptedBackup(result.path, 'override-pass-99').filesCount, result.files);
  clock += 1000;
});

test('AutoBackupService tick respects enabled state and the hourly interval', t => {
  let clock = 1_000_000;
  const dir = makeDataDir(t);
  const service = new AutoBackupService(dir, {}, { now: () => clock });
  t.after(() => service.close());

  service.saveSettings({ enabled: false, intervalHours: 1, passphrase: 'tick-pass-123' });
  assert.equal(service.tick(), false);
  assert.deepEqual(service.listBackups(), []);

  service.saveSettings({ enabled: true });
  assert.equal(service.tick(), true);
  assert.equal(service.listBackups().length, 1);
  assert.equal(service.tick(), false);
  assert.equal(service.listBackups().length, 1);

  clock += 3_599_000;
  assert.equal(service.tick(), false);
  clock += 1_000;
  assert.equal(service.tick(), true);
  assert.equal(service.listBackups().length, 2);

  service.saveSettings({ enabled: false });
  clock += 7_200_000;
  assert.equal(service.tick(), false);
  assert.equal(service.listBackups().length, 2);
});

test('AutoBackupService start schedules hourly checks and close stops them', t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let clock = Date.UTC(2026, 2, 1);
  const dir = makeDataDir(t);
  const service = new AutoBackupService(dir, {}, { now: () => clock });
  t.after(() => service.close());
  service.saveSettings({ enabled: true, intervalHours: 1, passphrase: 'timer-pass-123' });

  service.start();
  service.start();
  assert.equal(service.listBackups().length, 1, 'start performs an immediate due check');

  clock += 3_600_000;
  t.mock.timers.tick(3_600_000);
  assert.equal(service.listBackups().length, 2);

  service.close();
  clock += 3_600_000;
  t.mock.timers.tick(3_600_000);
  assert.equal(service.listBackups().length, 2);
  assert.equal(service.timer, null);
});

test('AutoBackupService listBackups ignores unrelated files and symlinks', t => {
  const dir = makeDataDir(t);
  const backupDir = join(dir, 'backups');
  mkdirSync(backupDir, { recursive: true });
  writeFileSync(join(backupDir, 'real.qqbak.enc'), 'x');
  writeFileSync(join(backupDir, 'notes.txt'), 'x');
  const outside = join(dir, 'outside.qqbak.enc');
  writeFileSync(outside, 'x');
  symlinkSync(outside, join(backupDir, 'linked.qqbak.enc'));

  const service = new AutoBackupService(dir, {}, { now: () => 1_000 });
  t.after(() => service.close());
  assert.deepEqual(service.listBackups().map(item => item.name), ['real.qqbak.enc']);
  assert.equal(lstatSync(join(backupDir, 'linked.qqbak.enc')).isSymbolicLink(), true);
});
