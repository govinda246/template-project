import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  prepareGitInvocation,
  sandboxGitEnvironment,
  validateRepositoryLayout,
} from './git-policy.mjs';

const projectRoot = new URL('../', import.meta.url);
const PROTECTED_PROJECT_PATHS = [
  '.devcontainer',
  '.github',
  '.vscode',
  'scripts',
  '.gitattributes',
  '.gitignore',
  '.gitmodules',
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'vite.config.ts',
  'vitest.config.ts',
];

test('trusted runners do not add shared Agent executables to PATH', async () => {
  for (const relativePath of ['scripts/secure-run', 'scripts/local-secure-run.sh']) {
    const source = await readFile(new URL(relativePath, projectRoot), 'utf8');
    assert.doesNotMatch(source, /\.github\/shared\/bin/);
  }
});

test('secure validation tasks always run offline', async () => {
  const tasks = JSON.parse(
    await readFile(new URL('.vscode/tasks.json', projectRoot), 'utf8'),
  );

  for (const label of ['secure: typecheck', 'secure: test', 'secure: build']) {
    const task = tasks.tasks.find((candidate) => candidate.label === label);
    assert.ok(task, `missing task: ${label}`);
    assert.equal(task.args[0], '--offline', `${label} must run offline`);
  }
});

test('development server remains an explicit online exception', async () => {
  const tasks = JSON.parse(
    await readFile(new URL('.vscode/tasks.json', projectRoot), 'utf8'),
  );
  const task = tasks.tasks.find(
    ({ label }) => label === 'dev server (Dev Container only)',
  );

  assert.ok(task);
  assert.equal(task.args[0], 'npm');
  assert.equal(task.args.includes('--offline'), false);
});

test('Dev Container trusts the workspace and only checks generated instructions', async () => {
  const dockerfile = await readFile(
    new URL('.devcontainer/Dockerfile', projectRoot),
    'utf8',
  );
  const devcontainer = JSON.parse(
    (await readFile(
      new URL('.devcontainer/devcontainer.json', projectRoot),
      'utf8',
    )).replace(/^\s*\/\/.*$/gmu, ''),
  );

  assert.match(
    dockerfile,
    /git config --system --replace-all safe\.directory \/workspaces\/template-project/,
  );
  assert.match(
    devcontainer.postCreateCommand,
    /sync-shared-agent\.mjs --check/,
  );
  assert.doesNotMatch(
    devcontainer.postCreateCommand,
    /sync-shared-agent\.mjs(?!"? --check)/u,
  );
});

test('Git metadata is writable while configuration and hooks stay protected', async () => {
  for (const relativePath of [
    'scripts/secure-run',
    'scripts/local-secure-run.sh',
  ]) {
    const source = await readFile(new URL(relativePath, projectRoot), 'utf8');
    assert.match(source, /--bind "\$git_dir"/u);
    assert.match(source, /config config\.worktree hooks modules/u);
    assert.match(source, /--tmpfs/u);
    assert.match(source, /--remount-ro/u);
    assert.match(source, /-L "\$git_dir"/u);
    assert.match(source, /commondir/u);
    assert.match(source, /objects\/info\/alternates/u);
    assert.doesNotMatch(
      source,
      /for path in [^\n]*\/\.git(?:\/|["'\s])|--ro-bind "\$git_dir" "\$git_dir"/u,
    );
    assert.match(source, /linked worktrees with a \.git file are not supported/u);
  }
});

test('trusted runners protect executable and package configuration inputs', async () => {
  for (const relativePath of [
    'scripts/secure-run',
    'scripts/local-secure-run.sh',
  ]) {
    const source = await readFile(new URL(relativePath, projectRoot), 'utf8');
    for (const protectedPath of PROTECTED_PROJECT_PATHS) {
      assert.match(
        source,
        new RegExp(
          `(?:^|\\s)${protectedPath.replaceAll('.', '\\.')}(?:\\s|$)`,
          'u',
        ),
        `${relativePath} must protect ${protectedPath}`,
      );
    }
  }
});

test('Dev Container does not auto-approve mutating Git operations', async () => {
  const devcontainer = JSON.parse(
    (await readFile(
      new URL('.devcontainer/devcontainer.json', projectRoot),
      'utf8',
    )).replace(/^\s*\/\/.*$/gmu, ''),
  );
  const autoApprove =
    devcontainer.customizations.vscode.settings[
      'chat.tools.terminal.autoApprove'
    ];

  for (const operation of [' add', ' commit', ' push', ' fetch', ' pull']) {
    assert.equal(
      Object.keys(autoApprove).some((command) => command.includes(operation)),
      false,
      `${operation.trim()} must remain manually approved`,
    );
  }
});

test('trusted Agent Git policy is review-only', () => {
  assert.deepEqual(prepareGitInvocation(['status', '--short']), [
    '--no-pager',
    'status',
    '--short',
  ]);
  assert.deepEqual(prepareGitInvocation(['diff', 'src/main.ts']), [
    '--no-pager',
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    'src/main.ts',
  ]);
  assert.deepEqual(prepareGitInvocation(['log', '-p']), [
    '--no-pager',
    'log',
    '--no-ext-diff',
    '--no-textconv',
    '-p',
  ]);
  assert.deepEqual(prepareGitInvocation(['show', 'HEAD']), [
    '--no-pager',
    'show',
    '--no-ext-diff',
    '--no-textconv',
    'HEAD',
  ]);
  for (const args of [
    ['add', 'src/main.ts'],
    ['commit', '-m', 'test'],
    ['push'],
    ['pull'],
    ['fetch'],
    ['remote'],
    ['config', 'core.hooksPath', '/tmp'],
    ['submodule', 'update'],
    ['reset', '--hard'],
    ['rebase', 'main'],
    ['checkout', '-b', 'feature'],
    ['branch', '-D', 'main'],
    ['commit'],
    ['commit', '--author', 'attacker@example.test', '-m', 'test'],
    ['-c', 'core.hooksPath=/tmp/hooks', 'commit', '-m', 'test'],
    ['diff', '--ext-diff'],
  ]) {
    assert.throws(() => prepareGitInvocation(args), /git-policy:/u);
  }
});

test('Git policy removes untrusted environment and fixes commit identity', () => {
  const environment = sandboxGitEnvironment({
    PATH: '/secure-bin:/usr/bin',
    HOME: '/home/node',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'core.hooksPath',
    GIT_CONFIG_VALUE_0: '/tmp/hooks',
    GIT_AUTHOR_NAME: 'Untrusted',
    SSH_AUTH_SOCK: '/tmp/agent.sock',
  });

  assert.equal(environment.GIT_AUTHOR_NAME, 'Copilot Agent (Sandbox)');
  assert.equal(environment.GIT_AUTHOR_EMAIL, 'copilot-agent@example.local');
  assert.equal(environment.GIT_COMMITTER_NAME, 'Copilot Agent (Sandbox)');
  assert.equal(environment.HOME, '/nonexistent-secure-home');
  assert.equal(
    environment.XDG_CONFIG_HOME,
    '/nonexistent-secure-home/.config',
  );
  assert.equal(environment.GIT_CONFIG_SYSTEM, '/dev/null');
  assert.equal(environment.GIT_CONFIG_GLOBAL, '/dev/null');
  assert.equal(environment.GIT_ATTR_NOSYSTEM, '1');
  assert.equal(environment.GIT_CONFIG_COUNT, '4');
  assert.equal(environment.GIT_CONFIG_VALUE_0, '/dev/null');
  assert.equal(environment.GIT_CONFIG_VALUE_1, 'false');
  assert.equal(environment.GIT_CONFIG_VALUE_2, 'false');
  assert.equal(environment.GIT_CONFIG_VALUE_3, '*');
  assert.equal(environment.SSH_AUTH_SOCK, undefined);
});

test('Git policy rejects metadata indirection and accepts a normal repository', async () => {
  const fixture = await mkdtemp(path.join(os.tmpdir(), 'git-policy-'));
  try {
    const gitDir = path.join(fixture, '.git');
    await mkdir(gitDir);
    await writeFile(path.join(gitDir, 'config'), '[core]\nrepositoryformatversion = 0\n');
    assert.equal(validateRepositoryLayout(fixture, fixture), gitDir);

    await writeFile(path.join(gitDir, 'commondir'), '../outside\n');
    assert.throws(
      () => validateRepositoryLayout(fixture, fixture),
      /metadata indirection/u,
    );
    await rm(path.join(gitDir, 'commondir'));

    await symlink(path.join(fixture, 'outside-hooks'), path.join(gitDir, 'hooks'));
    assert.throws(
      () => validateRepositoryLayout(fixture, fixture),
      /hooks must not be a symlink/u,
    );
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});
