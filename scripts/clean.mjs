import { lstatSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
const generatedFiles = [
  'release/qq-bot-ubuntu.tar.gz',
  'release/qq-bot-ubuntu.sha256',
  '.DS_Store',
  'ios/.DS_Store',
  'src/health-planner/.DS_Store',
];

function containsProtectedEntry(directory) {
  return readdirSync(directory, { withFileTypes: true }).some(entry =>
    entry.name.toLowerCase() === '.git' || entry.isSymbolicLink()
    || (entry.isDirectory() && containsProtectedEntry(join(directory, entry.name))),
  );
}

function clean(relativePath, { dryRun, directory = false }) {
  const segments = relativePath.split('/');
  let path = projectRoot;
  for (const [index, segment] of segments.entries()) {
    path = join(path, segment);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return false;
    const expectsDirectory = directory || index < segments.length - 1;
    if (!(expectsDirectory ? stat.isDirectory() : stat.isFile())) {
      console.warn(`已跳过 ${relativePath}（包含符号链接或路径类型与预期不符）`);
      return true;
    }
  }
  if (directory && containsProtectedEntry(path)) {
    console.warn(`已跳过 ${relativePath}（包含 Git 元数据或符号链接）`);
    return true;
  }

  if (!dryRun) rmSync(path, { recursive: directory, force: true });
  console.log(`${dryRun ? '待清理' : '已清理'} ${relativePath}`);
  return true;
}

const args = process.argv.slice(2);
if (args.length > 1 || (args.length === 1 && args[0] !== '--dry-run')) {
  console.error('用法：npm run clean [-- --dry-run]');
  process.exitCode = 1;
} else {
  const dryRun = args.includes('--dry-run');
  const directoryFound = clean('dist', { dryRun, directory: true });
  const filesFound = generatedFiles.map(file => clean(file, { dryRun }));
  if (!directoryFound && !filesFound.some(Boolean)) console.log('没有可清理的产物。');
}
