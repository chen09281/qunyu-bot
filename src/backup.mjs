import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';

const MAGIC = Buffer.from('QQBOTBAK1');
const SALT_BYTES = 16;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = MAGIC.length + SALT_BYTES + IV_BYTES + TAG_BYTES;
const SKIP_DIRS = new Set(['media', 'napcat', 'backups', 'downloads']);
const SKIP_FILES = new Set(['admin-setup-code.txt']);

/**
 * 解密并解析备份清单。文件与内存 Buffer 解密共用同一段头部/密码/GCM 校验逻辑。
 */
function decryptBackupPayload(raw, password) {
  if (!password) throw new Error('请提供备份解密密码');
  const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(raw || []);
  if (bytes.length < HEADER_BYTES || !bytes.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new Error('无效的加密备份文件格式');
  }
  let offset = MAGIC.length;
  const salt = bytes.subarray(offset, offset + SALT_BYTES); offset += SALT_BYTES;
  const iv = bytes.subarray(offset, offset + IV_BYTES); offset += IV_BYTES;
  const tag = bytes.subarray(offset, offset + TAG_BYTES); offset += TAG_BYTES;
  const key = scryptSync(String(password), salt, 32);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  let compressed;
  try {
    compressed = Buffer.concat([decipher.update(bytes.subarray(offset)), decipher.final()]);
  } catch {
    throw new Error('备份解密失败，密码错误或文件已损坏');
  }
  let parsed;
  try {
    parsed = JSON.parse(gunzipSync(compressed).toString('utf8'));
  } catch {
    throw new Error('备份解密失败，密码错误或文件已损坏');
  }
  if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.entries)) {
    throw new Error('备份清单格式无效');
  }
  for (const entry of parsed.entries) {
    if (!entry || typeof entry.path !== 'string' || typeof entry.data !== 'string') {
      throw new Error('备份清单格式无效');
    }
  }
  return parsed;
}

/**
 * 校验清单内的相对路径：拒绝绝对路径、盘符、空段以及 . / .. 段落。
 */
function safeEntryPath(entryPath) {
  const normalized = String(entryPath).replaceAll('\\', '/');
  if (!normalized || normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
    throw new Error(`备份包含非法路径: ${entryPath}`);
  }
  const parts = normalized.split('/');
  if (parts.some(part => !part || part === '.' || part === '..')) {
    throw new Error(`备份包含非法路径: ${entryPath}`);
  }
  return parts.join(sep);
}

/**
 * 拒绝目标目录及其任意祖先层级中的符号链接，防止备份内容被写到目录之外。
 */
function assertNoSymlinkInPath(root, relativePath, originalPath) {
  let current = root;
  if (existsSync(current) && lstatSync(current).isSymbolicLink()) {
    throw new Error(`备份目标路径包含符号链接: ${originalPath}`);
  }
  for (const part of relativePath.split(sep).filter(Boolean)) {
    current = join(current, part);
    let stats;
    try {
      stats = lstatSync(current);
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    if (stats.isSymbolicLink()) throw new Error(`备份目标路径包含符号链接: ${originalPath}`);
  }
}



function collectFiles(rootDir, currentDir = rootDir, list = []) {
  for (const name of readdirSync(currentDir)) {
    const full = join(currentDir, name);
    const rel = relative(rootDir, full);
    if (SKIP_DIRS.has(rel.split(/[\\/]/)[0])) continue;
    if (SKIP_FILES.has(rel)) continue;
    const st = lstatSync(full);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      collectFiles(rootDir, full, list);
    } else if (st.isFile()) {
      if (/\.(?:sqlite-(?:wal|shm)|tmp)$/i.test(name) || /\.corrupt\./i.test(name)) continue;
      list.push({ rel, full });
    }
  }
  return list;
}

export function createEncryptedBackup(dataDir, password, outFile = '') {
  if (!password || String(password).length < 8) {
    throw new Error('备份密码至少需要 8 个字符');
  }
  const sourceDir = resolve(dataDir);
  if (!existsSync(sourceDir)) throw new Error(`数据目录不存在: ${sourceDir}`);
  const snapshotDir = mkdtempSync(join(tmpdir(), 'qqbot-backup-'));
  try {
    const files = collectFiles(sourceDir);
    const jsonChunks = [
      Buffer.from(`{"version":1,"createdAt":${JSON.stringify(new Date().toISOString())},"entries":[`, 'utf8')
    ];
    for (let i = 0; i < files.length; i++) {
      const { rel, full } = files[i];
      let content;
      if (rel.endsWith('.sqlite')) {
        const snapPath = join(snapshotDir, basename(rel));
        const db = new DatabaseSync(full, { readOnly: true });
        try {
          db.exec(`VACUUM INTO '${snapPath.replaceAll("'", "''")}'`);
        } finally {
          db.close();
        }
        content = readFileSync(snapPath);
        rmSync(snapPath, { force: true });
      } else {
        content = readFileSync(full);
      }
      const entryJson = JSON.stringify({ path: rel.replaceAll('\\', '/'), data: content.toString('base64') });
      content = null;
      jsonChunks.push(Buffer.from(i === 0 ? entryJson : `,${entryJson}`, 'utf8'));
    }
    jsonChunks.push(Buffer.from(']}', 'utf8'));
    const rawJson = Buffer.concat(jsonChunks);
    jsonChunks.length = 0;
    const payload = gzipSync(rawJson);
    const salt = randomBytes(16);
    const iv = randomBytes(12);
    const key = scryptSync(String(password), salt, 32);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const encrypted = Buffer.concat([cipher.update(payload), cipher.final()]);
    const tag = cipher.getAuthTag();
    const out = outFile ? resolve(outFile) : join(sourceDir, 'backups', `backup-${new Date().toISOString().replace(/[:.]/g, '-')}.qqbak.enc`);
    mkdirSync(resolve(out, '..'), { recursive: true, mode: 0o700 });
    writeFileSync(out, Buffer.concat([MAGIC, salt, iv, tag, encrypted]), { mode: 0o600 });
    return { path: out, files: files.length };
  } finally {
    rmSync(snapshotDir, { recursive: true, force: true });
  }
}

export function inspectEncryptedBackup(backupInput, password) {
  const raw = Buffer.isBuffer(backupInput) ? backupInput : readFileSync(resolve(String(backupInput)));
  const parsed = decryptBackupPayload(raw, password);
  return {
    version: parsed.version,
    createdAt: parsed.createdAt,
    filesCount: parsed.entries.length,
    entries: parsed.entries.map(entry => ({
      path: String(entry.path).replaceAll('\\', '/'),
      bytes: Buffer.byteLength(entry.data, 'base64')
    }))
  };
}

export function restoreEncryptedBackupBuffer(buffer, targetDir, password) {
  const parsed = decryptBackupPayload(buffer, password);
  const destRoot = resolve(targetDir);

  // Validate every entry up front so a malicious archive cannot write a prefix
  // of its files before being rejected.
  const planned = parsed.entries.map(entry => {
    const relPath = safeEntryPath(entry.path);
    const target = resolve(destRoot, relPath);
    const relToRoot = relative(destRoot, target);
    if (!relToRoot || relToRoot === '..' || relToRoot.startsWith(`..${sep}`) || isAbsolute(relToRoot)) {
      throw new Error(`备份路径越界: ${entry.path}`);
    }
    assertNoSymlinkInPath(destRoot, relToRoot, entry.path);
    return { relPath, target, content: Buffer.from(entry.data, 'base64') };
  });

  const paths = new Set();
  for (const { relPath, target } of planned) {
    if (paths.has(relPath) || [...paths].some(path => relPath.startsWith(`${path}${sep}`) || path.startsWith(`${relPath}${sep}`))) {
      throw new Error(`备份包含重复或冲突的路径: ${relPath}`);
    }
    paths.add(relPath);
    if (target.endsWith('.sqlite') && ['-wal', '-shm'].some(suffix => existsSync(`${target}${suffix}`))) {
      throw new Error(`目标数据库仍有 WAL/SHM 文件，请确认服务已停止并先安全处理: ${relPath}`);
    }
  }

  if (existsSync(destRoot) && lstatSync(destRoot).isSymbolicLink()) {
    throw new Error('备份目标目录不能是符号链接');
  }
  mkdirSync(destRoot, { recursive: true, mode: 0o700 });
  const stageDir = mkdtempSync(join(destRoot, '.restore-'));
  const committed = [];
  let rollbackFailed = false;
  try {
    for (const [index, item] of planned.entries()) {
      item.newFile = join(stageDir, `${index}.new`);
      item.oldFile = join(stageDir, `${index}.old`);
      writeFileSync(item.newFile, item.content, { mode: 0o600 });
      item.content = null;
      if (item.target.endsWith('.sqlite')) {
        let db;
        try {
          db = new DatabaseSync(item.newFile, { readOnly: true });
          const rows = db.prepare('PRAGMA quick_check').all();
          if (rows.length !== 1 || Object.values(rows[0])[0] !== 'ok') throw new Error('quick_check 未通过');
        } catch {
          throw new Error(`备份中的 SQLite 数据库校验失败: ${item.relPath}`);
        } finally {
          db?.close();
        }
      }
      item.hadOriginal = existsSync(item.target);
      if (item.hadOriginal) copyFileSync(item.target, item.oldFile);
    }
    for (const item of planned) {
      assertNoSymlinkInPath(destRoot, item.relPath, item.relPath);
      mkdirSync(resolve(item.target, '..'), { recursive: true, mode: 0o700 });
      renameSync(item.newFile, item.target);
      committed.push(item);
    }
  } catch (error) {
    try {
      for (const item of committed.reverse()) {
        if (item.hadOriginal) renameSync(item.oldFile, item.target);
        else rmSync(item.target, { force: true });
      }
    } catch (rollbackError) {
      rollbackFailed = true;
      throw new AggregateError([error, rollbackError], '恢复失败，且回滚未完成；请保持服务停止并检查数据目录');
    }
    throw error;
  } finally {
    if (!rollbackFailed) rmSync(stageDir, { recursive: true, force: true });
  }
  return { files: planned.length, createdAt: parsed.createdAt };
}

export function restoreEncryptedBackup(backupFile, targetDir, password) {
  if (!password) throw new Error('请提供备份解密密码');
  const raw = readFileSync(resolve(backupFile));
  const result = restoreEncryptedBackupBuffer(raw, targetDir, password);
  return { files: result.files, createdAt: result.createdAt };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const mode = process.argv[2] || 'backup';
  const password = process.env.BACKUP_PASSWORD || '';
  const dataDir = resolve(process.env.DATA_DIR || './data');
  try {
    if (mode === 'restore') {
      const file = process.argv[3];
      if (!file) throw new Error('用法: BACKUP_PASSWORD=xxx npm run restore -- <备份文件路径> [目标目录]');
      const dest = process.argv[4] || dataDir;
      const result = restoreEncryptedBackup(file, dest, password);
      console.log(`备份恢复完成：共恢复 ${result.files} 个文件（备份时间 ${result.createdAt}）。`);
    } else {
      const out = process.argv[3] || '';
      const result = createEncryptedBackup(dataDir, password, out);
      console.log(`加密备份已生成：${result.path}（共 ${result.files} 个文件）。`);
    }
  } catch (error) {
    console.error('备份操作失败：', error.message);
    process.exitCode = 1;
  }
}
