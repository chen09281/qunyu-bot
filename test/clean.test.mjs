import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'qqbot-clean-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const script = join(root, 'scripts', 'clean.mjs');
  mkdirSync(dirname(script));
  copyFileSync(new URL('../scripts/clean.mjs', import.meta.url), script);

  return {
    put(relativePath) {
      const path = join(root, relativePath);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, 'fixture');
      return path;
    },
    path: relativePath => join(root, relativePath),
    run: (...args) => spawnSync(process.execPath, [script, ...args], { cwd: tmpdir(), encoding: 'utf8' }),
  };
}

test('清理预览、实际删除和重复运行只涉及白名单产物', t => {
  const workspace = fixture(t);
  const generated = [
    'dist/assets/index.js',
    'release/qq-bot-ubuntu.tar.gz',
    'release/qq-bot-ubuntu.sha256',
    '.DS_Store',
    'ios/.DS_Store',
    'src/health-planner/.DS_Store',
  ];
  const preserved = [
    'release/opensource-repo/.git/HEAD',
    'release/other.tar.gz',
    '交付版本/旧交付.zip',
    'node_modules/example/index.js',
    'data/test.json',
    '.env',
  ];
  for (const file of [...generated, ...preserved]) workspace.put(file);

  const preview = workspace.run('--dry-run');
  assert.equal(preview.status, 0, preview.stderr);
  assert.deepEqual(preview.stdout.trim().split('\n'), [
    '待清理 dist',
    ...generated.slice(1).map(path => `待清理 ${path}`),
  ]);
  for (const file of generated) assert.equal(existsSync(workspace.path(file)), true, file);

  const result = workspace.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(workspace.path('dist')), false);
  for (const file of generated) assert.equal(existsSync(workspace.path(file)), false, file);
  for (const file of preserved) assert.equal(existsSync(workspace.path(file)), true, file);

  const repeated = workspace.run();
  assert.equal(repeated.status, 0, repeated.stderr);
  assert.match(repeated.stdout, /没有可清理的产物/);
});

test('清理拒绝路径及其父目录的符号链接', t => {
  const workspace = fixture(t);
  const protectedFile = workspace.put('protected/qq-bot-ubuntu.tar.gz');
  symlinkSync(workspace.path('protected'), workspace.path('release'), 'dir');
  symlinkSync(workspace.path('protected'), workspace.path('dist'), 'dir');
  symlinkSync(protectedFile, workspace.path('.DS_Store'), 'file');

  const result = workspace.run();
  assert.equal(result.status, 0, result.stderr);
  for (const path of ['release/qq-bot-ubuntu.tar.gz', 'dist', '.DS_Store']) {
    assert.ok(result.stderr.includes(`已跳过 ${path}`), path);
  }
  assert.equal(existsSync(protectedFile), true);
  for (const path of ['release', 'dist', '.DS_Store']) {
    assert.equal(lstatSync(workspace.path(path)).isSymbolicLink(), true, path);
  }
});

test('清理保留包含独立 Git 工作树的构建目录', t => {
  const workspace = fixture(t);
  const gitFile = workspace.put('dist/nested/.git');
  const result = workspace.run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /已跳过 dist/);
  assert.equal(existsSync(gitFile), true);
});

test('清理保留包含符号链接的构建目录', t => {
  const workspace = fixture(t);
  const protectedFile = workspace.put('protected/file');
  const asset = workspace.put('dist/assets/index.js');
  const link = workspace.path('dist/assets/link');
  symlinkSync(protectedFile, link, 'file');

  const result = workspace.run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /已跳过 dist/);
  assert.equal(lstatSync(link).isSymbolicLink(), true);
  assert.equal(existsSync(asset), true);
  assert.equal(existsSync(protectedFile), true);
});
