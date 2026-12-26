import { cpSync, mkdirSync, lstatSync, existsSync, readdirSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const commonFiles = ['.github', 'src', 'frontend', 'test', 'scripts', 'tools/qq-sms-login', 'tools/qq-gui-auth', 'package.json', 'package-lock.json',
  'vite.config.mjs', 'Dockerfile', 'requirements-parser.txt', 'THIRD_PARTY_NOTICES.md', 'CHANGELOG.md', 'README.md',
  '.dockerignore', '.gitignore', '.env.example', '.env.ubuntu.example', 'compose.yaml', 'compose.integrated.yaml', 'compose.ubuntu.yaml', 'compose.rsshub.yaml', 'compose.qq-sms.yaml', 'compose.qq-gui-auth.yaml', 'ubuntu.sh'];
const deliveryDocs = ['UBUNTU.md', 'RUNBOOK.md', 'napcat-diagnostics.md', 'qq-gui-auth.md', 'checkin.md', 'subscriptions.md', 'tavern.md', 'health-planner.md', 'apple-watch-api.md', 'apple-watch-metrics.md', 'apple-watch-shortcut.md', 'fun-and-games.md', 'model-library.md', 'token-usage-and-pricing.md', 'help-visuals.md', 'music-and-web-search.md', 'private-chat.md', 'images.md', 'rsshub-maintenance.md', 'delivery'];

function copyFiltered(source, destination) {
  const filter = item => {
    if (lstatSync(item).isSymbolicLink()) throw new Error('交付源码中不能包含符号链接：' + item);
    return !['.DS_Store', '__pycache__'].includes(item.split('/').at(-1)) && !item.endsWith('.pyc');
  };
  mkdirSync(dirname(destination), { recursive: true });
  cpSync(source, destination, { recursive: true, filter });
}

export function copyReleaseSource(destination) {
  if (!existsSync(join(projectRoot, 'dist/index.html'))) throw new Error('缺少构建好的前端，请先运行 npm run build');
  mkdirSync(destination, { recursive: true });
  for (const file of [...commonFiles, 'dist']) copyFiltered(join(projectRoot, file), join(destination, file));
  if (existsSync(join(projectRoot, '.githooks'))) copyFiltered(join(projectRoot, '.githooks'), join(destination, '.githooks'));
  mkdirSync(join(destination, 'docs'));
  for (const file of deliveryDocs) copyFiltered(join(projectRoot, 'docs', file), join(destination, 'docs', file));
}

/** Export a clean source-only snapshot suitable for a single-commit public Git repository. */
export function copyOpenSourceTree(destination) {
  mkdirSync(destination, { recursive: true });
  for (const file of commonFiles) copyFiltered(join(projectRoot, file), join(destination, file));
  mkdirSync(join(destination, 'docs'));
  for (const entry of readdirSync(join(projectRoot, 'docs'), { withFileTypes: true })) {
    if (entry.name === 'GIT-WORKFLOW.md' || entry.name === '.DS_Store') continue;
    if (entry.isDirectory() || entry.name.endsWith('.md')) copyFiltered(join(projectRoot, 'docs', entry.name), join(destination, 'docs', entry.name));
  }
}
