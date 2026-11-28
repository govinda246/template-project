#!/usr/bin/env node
import { spawn } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  realpathSync,
} from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const SANDBOX_AUTHOR_NAME = 'Copilot Agent (Sandbox)';
const SANDBOX_AUTHOR_EMAIL = 'copilot-agent@example.local';
const REAL_GIT = '/usr/bin/git';

function reject(reason) {
  throw new Error(`git-policy: ${reason}`);
}

function hasDangerousGlobalOption(argument) {
  return (
    argument === '-c' ||
    argument.startsWith('-c=') ||
    argument.startsWith('--config-env') ||
    argument.startsWith('--exec-path') ||
    argument.startsWith('--git-dir') ||
    argument.startsWith('--work-tree') ||
    argument.startsWith('--namespace')
  );
}

function validateCommonOptions(args) {
  for (const argument of args) {
    if (
      argument === '--ext-diff' ||
      argument === '--textconv' ||
      argument === '--help' ||
      argument === '-h' ||
      argument.startsWith('--external-diff') ||
      argument === '--output' ||
      argument.startsWith('--output=') ||
      argument === '--amend' ||
      argument === '--signoff' ||
      argument.startsWith('--gpg-sign') ||
      argument === '-S' ||
      hasDangerousGlobalOption(argument)
    ) {
      reject(`option '${argument}' is not permitted`);
    }
  }
}

function validateBranch(args) {
  if (args.length === 0) {
    return;
  }
  if (args.length === 1 && args[0] === '--show-current') {
    return;
  }
  if (!['--list', '-l'].includes(args[0])) {
    reject('branch changes are not permitted; use "branch --show-current" or "branch --list"');
  }
  const patterns = args.slice(1);
  if (patterns.some((argument) => argument.startsWith('-'))) {
    reject('branch options other than --list are not permitted');
  }
}

function validateAdd(args) {
  const allowedOptions = new Set(['--', '-A', '--all', '-u', '--update', '-n', '--dry-run']);
  let pathspecStarted = false;
  for (const argument of args) {
    if (argument === '--') {
      pathspecStarted = true;
      continue;
    }
    if (!pathspecStarted && argument.startsWith('-') && !allowedOptions.has(argument)) {
      reject(`add option '${argument}' is not permitted`);
    }
  }
}

function validateCommit(args) {
  let hasMessage = false;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === '-m') {
      if (index + 1 >= args.length) {
        reject('commit -m requires a message');
      }
      hasMessage = true;
      index += 1;
      continue;
    }
    if (argument.startsWith('--message=')) {
      hasMessage = true;
      continue;
    }
    reject(`commit option '${argument}' is not permitted`);
  }
  if (!hasMessage) {
    reject('commit requires an explicit -m or --message value');
  }
}

export function prepareGitInvocation(input) {
  const args = [...input];
  while (args[0] === '--no-pager') {
    args.shift();
  }
  if (args.length === 0) {
    reject('a subcommand is required');
  }
  if (args[0].startsWith('-')) {
    reject(`global option '${args[0]}' is not permitted`);
  }

  const subcommand = args[0];
  const options = args.slice(1);
  validateCommonOptions(options);

  switch (subcommand) {
    case 'status':
    case 'log':
    case 'show':
      return ['--no-pager', ...args];
    case 'branch':
      validateBranch(options);
      return ['--no-pager', ...args];
    case 'diff':
      return ['--no-pager', 'diff', '--no-ext-diff', '--no-textconv', ...options];
    case 'add':
      validateAdd(options);
      return args;
    case 'commit':
      validateCommit(options);
      return args;
    default:
      reject(`subcommand '${subcommand}' is not permitted`);
  }
}

export function sandboxGitEnvironment(source = process.env) {
  const environment = Object.fromEntries(
    Object.entries(source).filter(
      ([key]) =>
        !key.startsWith('GIT_') &&
        ![
          'SSH_ASKPASS',
          'SSH_AUTH_SOCK',
          'GIT_ASKPASS',
          'XDG_CONFIG_HOME',
          'PAGER',
          'LESS',
          'EDITOR',
          'VISUAL',
        ].includes(key),
    ),
  );

  return {
    ...environment,
    HOME: '/nonexistent-secure-home',
    XDG_CONFIG_HOME: '/nonexistent-secure-home/.config',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: SANDBOX_AUTHOR_NAME,
    GIT_AUTHOR_EMAIL: SANDBOX_AUTHOR_EMAIL,
    GIT_COMMITTER_NAME: SANDBOX_AUTHOR_NAME,
    GIT_COMMITTER_EMAIL: SANDBOX_AUTHOR_EMAIL,
    GIT_CONFIG_COUNT: '4',
    GIT_CONFIG_KEY_0: 'core.hooksPath',
    GIT_CONFIG_VALUE_0: '/dev/null',
    GIT_CONFIG_KEY_1: 'commit.gpgSign',
    GIT_CONFIG_VALUE_1: 'false',
    GIT_CONFIG_KEY_2: 'core.fsmonitor',
    GIT_CONFIG_VALUE_2: 'false',
    GIT_CONFIG_KEY_3: 'safe.directory',
    GIT_CONFIG_VALUE_3: '*',
    GIT_TERMINAL_PROMPT: '0',
    GIT_PAGER: 'cat',
    PAGER: 'cat',
    GIT_EDITOR: 'false',
  };
}

export function validateRepositoryLayout(projectRoot, workingDirectory = process.cwd()) {
  let realRoot;
  try {
    realRoot = realpathSync(projectRoot);
  } catch (error) {
    reject(`project root is unavailable: ${error.message}`);
  }
  const gitDir = path.join(realRoot, '.git');
  if (!existsSync(gitDir) || lstatSync(gitDir).isSymbolicLink()) {
    reject('a real .git directory is required');
  }
  if (!lstatSync(gitDir).isDirectory()) {
    reject('linked worktrees and non-directory .git metadata are not supported');
  }
  if (realpathSync(gitDir) !== gitDir) {
    reject('.git must resolve directly inside the project root');
  }

  const config = path.join(gitDir, 'config');
  if (!existsSync(config) || lstatSync(config).isSymbolicLink()) {
    reject('.git/config must exist as a real file');
  }
  if (!lstatSync(config).isFile()) {
    reject('.git/config must be a regular file');
  }

  for (const relativePath of ['config.worktree', 'hooks', 'modules']) {
    const target = path.join(gitDir, relativePath);
    const entry = lstatSync(target, { throwIfNoEntry: false });
    if (entry?.isSymbolicLink()) {
      reject(`.git/${relativePath} must not be a symlink`);
    }
  }
  for (const relativePath of [
    'commondir',
    'gitdir',
    'worktrees',
    'objects/info/alternates',
  ]) {
    const target = path.join(gitDir, relativePath);
    if (existsSync(target) || lstatSync(target, { throwIfNoEntry: false })) {
      reject(`Git metadata indirection .git/${relativePath} is not supported`);
    }
  }

  const cwd = realpathSync(workingDirectory);
  const relativeCwd = path.relative(realRoot, cwd);
  if (relativeCwd.startsWith('..') || path.isAbsolute(relativeCwd)) {
    reject('Git policy execution must stay inside the project root');
  }

  let cursor = cwd;
  while (cursor !== realRoot) {
    if (lstatSync(path.join(cursor, '.git'), { throwIfNoEntry: false })) {
      reject('nested Git repositories are not permitted');
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      break;
    }
    cursor = parent;
  }
  return gitDir;
}

async function main() {
  let args;
  let environment;
  try {
    args = prepareGitInvocation(process.argv.slice(2));
    environment = sandboxGitEnvironment();
    validateRepositoryLayout(
      environment.SECURE_PROJECT_ROOT,
      process.cwd(),
    );
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 126;
    return;
  }

  const child = spawn(REAL_GIT, args, {
    env: environment,
    stdio: 'inherit',
  });
  child.on('error', (error) => {
    process.stderr.write(`git-policy: unable to execute Git: ${error.message}\n`);
    process.exitCode = 126;
  });
  child.on('exit', (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
      return;
    }
    process.exitCode = code ?? 1;
  });
}

if (
  process.argv[1] &&
  new URL(import.meta.url).pathname === process.argv[1]
) {
  await main();
}
