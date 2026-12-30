#!/usr/bin/env node
// サンドボックスの外で自動実行される仕掛けが、workspaceに植え込まれていないかを検査する。
// root所有の/opt/secure-templateから起動できるよう、workspaceのmoduleをimportしない。
import { spawnSync } from 'node:child_process';
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const REAL_GIT = '/usr/bin/git';
const SKIPPED_DIRECTORIES = new Set(['node_modules', 'dist']);
// 固定commitと内容の一致は、コンテナ作成時とCIでverify-shared-agent.mjsが検証する。
const SKIPPED_PATHS = new Set(['.git', '.github/shared']);
const APPROVED_TOOL_CONFIGS = new Set(['vite.config.ts', 'vitest.config.ts']);
const PROTECTED_PREFIXES = ['.git', '.github', '.devcontainer', '.vscode', 'scripts'];
const UNEXPECTED_FILES = [
  [
    /^(?:eslint|prettier|postcss|vite|vitest|tailwind|babel|webpack|rollup)(?:\.workspace)?\.config\.[cm]?[jt]s$|^\.(?:eslintrc|prettierrc|postcssrc|babelrc)(?:\..+)?$/u,
    'executable tool configuration runs outside the sandbox',
  ],
  [
    /^(?:\.npmrc|\.yarnrc(?:\.yml)?|\.pnpmfile\.[cm]?js)$/u,
    'package manager configuration can execute code',
  ],
  [
    /^(?:AGENTS\.md|CLAUDE\.md|GEMINI\.md|\.mcp\.json|\.claude|\.codex|\.agents)$/u,
    'unreviewed Agent instructions or tools',
  ],
  [
    /^\.devcontainer\.json$|\.code-workspace$/u,
    'alternative editor or container configuration',
  ],
];
const COMMAND_CONFIG_KEYS = [
  /^core\.(?:hookspath|sshcommand|pager|editor|askpass|attributesfile|worktree|alternaterefscommand)$/u,
  /^(?:credential(?:\..+)?\.helper|diff\.external|sequence\.editor|uploadpack\.packobjectshook)$/u,
  /^(?:diff\..+\.(?:command|textconv)|filter\..+\.(?:clean|smudge|process)|merge\..+\.driver)$/u,
  /^(?:gpg(?:\..+)?\.program|include\.path|includeif\..+\.path|remote\..+\.(?:uploadpack|receivepack))$/u,
];

async function statOrNull(target) {
  try {
    return await lstat(target);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      return null;
    }
    throw error;
  }
}

function inspectGitConfig(file, label) {
  const result = spawnSync(
    REAL_GIT,
    ['config', '--file', file, '--no-includes', '--null', '--list'],
    { encoding: 'utf8' },
  );
  if (result.status !== 0) {
    return [`${label}: unable to parse Git configuration`];
  }
  const issues = [];
  for (const entry of result.stdout.split('\0').filter(Boolean)) {
    const separator = entry.indexOf('\n');
    const key = (separator === -1 ? entry : entry.slice(0, separator)).toLowerCase();
    const value = separator === -1 ? 'true' : entry.slice(separator + 1);
    if (
      COMMAND_CONFIG_KEYS.some((pattern) => pattern.test(key)) ||
      (key === 'core.fsmonitor' && !/^(?:true|false|yes|no|on|off|0|1)?$/iu.test(value)) ||
      (key.startsWith('alias.') && value.startsWith('!'))
    ) {
      issues.push(`${label}: ${key} can execute or redirect commands`);
    }
  }
  return issues;
}

// submoduleのconfigにはcore.worktree等の正当な指定があるため、実行につながるkeyだけを見る。
async function inspectSubmoduleConfigs(gitDir, relativePath) {
  const directory = path.join(gitDir, relativePath);
  if (!(await statOrNull(directory))?.isDirectory()) {
    return [];
  }
  const issues = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const child = `${relativePath}/${entry.name}`;
    if (entry.name === 'config' && entry.isFile()) {
      issues.push(
        ...inspectGitConfig(path.join(gitDir, child), `.git/${child}`).filter(
          (issue) => !issue.includes(': core.worktree '),
        ),
      );
    } else if (entry.isSymbolicLink()) {
      issues.push(`.git/${child}: must not be a symlink`);
    } else if (entry.isDirectory() && !['objects', 'refs', 'logs'].includes(entry.name)) {
      issues.push(...await inspectSubmoduleConfigs(gitDir, child));
    }
  }
  return issues;
}

// 共有Agentは走査を省略するため、差し替えられていないことだけは確認する。
async function inspectSharedAgent(root) {
  const shared = path.join(root, '.github/shared');
  const stats = await statOrNull(shared);
  if (!stats) {
    return [];
  }
  if (!stats.isDirectory()) {
    return ['.github/shared: must be a real directory'];
  }
  const metadata = path.join(shared, '.git');
  const entry = await statOrNull(metadata);
  if (!entry) {
    return [];
  }
  const pointer = entry.isFile()
    ? /^gitdir: (.+)$/mu.exec(await readFile(metadata, 'utf8'))?.[1].trim()
    : undefined;
  const modules = path.join(root, '.git/modules') + path.sep;
  return pointer && path.resolve(shared, pointer).startsWith(modules)
    ? []
    : ['.github/shared/.git: must point into .git/modules'];
}

async function inspectGitDirectory(root) {
  const gitDir = path.join(root, '.git');
  const stats = await statOrNull(gitDir);
  if (!stats) {
    return [];
  }
  if (!stats.isDirectory()) {
    return ['.git: must be a real directory'];
  }

  const issues = [];
  for (const name of ['commondir', 'gitdir', 'objects/info/alternates']) {
    if (await statOrNull(path.join(gitDir, name))) {
      issues.push(`.git/${name}: redirects Git to unprotected metadata`);
    }
  }
  // symlinkにすると、中身の検査を避けつつGitには読み込ませられる。
  for (const name of ['config', 'config.worktree', 'hooks', 'info', 'modules']) {
    if ((await statOrNull(path.join(gitDir, name)))?.isSymbolicLink()) {
      issues.push(`.git/${name}: must not be a symlink`);
    }
  }
  for (const name of ['config', 'config.worktree']) {
    const file = path.join(gitDir, name);
    if ((await statOrNull(file))?.isFile()) {
      issues.push(...inspectGitConfig(file, `.git/${name}`));
    }
  }
  issues.push(...await inspectSubmoduleConfigs(gitDir, 'modules'));
  const hooks = path.join(gitDir, 'hooks');
  if ((await statOrNull(hooks))?.isDirectory()) {
    for (const name of await readdir(hooks)) {
      if (!name.endsWith('.sample')) {
        issues.push(`.git/hooks/${name}: active Git hook`);
      }
    }
  }
  return issues;
}

async function inspectSymlink(root, target, relativePath) {
  let resolved;
  try {
    resolved = await realpath(target);
  } catch {
    return [`${relativePath}: dangling symlink`];
  }
  const destination = path.relative(root, resolved);
  const top = destination.split(path.sep)[0];
  if (top === '..' || path.isAbsolute(destination) || PROTECTED_PREFIXES.includes(top)) {
    return [`${relativePath}: symlink leaves the writable workspace`];
  }
  return [];
}

export async function findIntegrityIssues(projectRoot) {
  const root = await realpath(projectRoot);
  const issues = [
    ...await inspectGitDirectory(root),
    ...await inspectSharedAgent(root),
  ];

  async function visit(directory) {
    const entries = await readdir(directory, { withFileTypes: true });
    const names = new Set(entries.map((entry) => entry.name));
    if (directory !== root && ['HEAD', 'objects', 'refs'].every((name) => names.has(name))) {
      issues.push(`${path.relative(root, directory)}: bare Git repository`);
    }
    for (const entry of entries) {
      const target = path.join(directory, entry.name);
      const relativePath = path.relative(root, target).split(path.sep).join('/');
      if (SKIPPED_PATHS.has(relativePath) || SKIPPED_DIRECTORIES.has(entry.name)) {
        continue;
      }
      if (entry.name === '.git') {
        issues.push(`${relativePath}: nested Git repository`);
        continue;
      }
      if (!APPROVED_TOOL_CONFIGS.has(relativePath)) {
        for (const [pattern, reason] of UNEXPECTED_FILES) {
          if (pattern.test(entry.name)) {
            issues.push(`${relativePath}: ${reason}`);
          }
        }
      }
      if (entry.isSymbolicLink()) {
        issues.push(...await inspectSymlink(root, target, relativePath));
      } else if (entry.isDirectory()) {
        await visit(target);
      }
    }
  }

  await visit(root);
  return issues.sort();
}

async function main() {
  const root = process.argv[2] ?? fileURLToPath(new URL('..', import.meta.url));
  const issues = await findIntegrityIssues(root);
  if (issues.length > 0) {
    console.error(`Workspace integrity check failed (review before continuing):\n${issues.join('\n')}`);
    process.exitCode = 1;
    return;
  }
  console.log('Workspace integrity check passed.');
}

if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1])
) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
