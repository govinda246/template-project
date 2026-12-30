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
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  prepareGitInvocation,
  sandboxGitEnvironment,
  validateRepositoryLayout,
} from './git-policy.mjs';

const projectRoot = new URL('../', import.meta.url);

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
    /git config --system --replace-all safe\.directory \/workspaces\/[a-z0-9-]+\s/u,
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

// bwrapを引数を出力する偽物へ置き換え、最後に適用されるmountから書き込み可否を求める。
async function mountPolicy(runner, flags, prepare) {
  const fixture = await mkdtemp(path.join(os.tmpdir(), 'runner-'));
  try {
    const project = path.join(fixture, 'project');
    const bin = path.join(fixture, 'bin');
    await mkdir(path.join(project, '.git'), { recursive: true });
    await mkdir(path.join(project, 'src'));
    await mkdir(path.join(project, 'scripts'));
    await mkdir(bin);
    await writeFile(path.join(project, '.git/config'), '[core]\n');
    for (const [name, body] of [
      ['bwrap', "printf '%s\\0' \"$@\""],
      ['node', 'echo v26.0.0'],
      ['npm', 'echo 11.0.0'],
    ]) {
      await writeFile(path.join(bin, name), `#!/usr/bin/env bash\n${body}\n`, {
        mode: 0o755,
      });
    }
    await prepare?.(project);

    const local = runner.endsWith('local-secure-run.sh');
    const result = spawnSync(
      'bash',
      [
        fileURLToPath(new URL(runner, projectRoot)),
        ...(local ? ['--project-path', project] : []),
        '--offline',
        ...flags,
        'true',
      ],
      {
        encoding: 'utf8',
        env: {
          PATH: `${bin}:/usr/bin:/bin`,
          HOME: '/nonexistent',
          USER: 'node',
          TMPDIR: fixture,
          SECURE_PROJECT_ROOT: project,
        },
      },
    );

    const mounts = [];
    const tokens = result.stdout.split('\0');
    for (let index = 0; index < tokens.length; index += 1) {
      if (tokens[index] === '--bind' || tokens[index] === '--ro-bind') {
        mounts.push([tokens[index + 2], tokens[index] === '--bind']);
      } else if (tokens[index] === '--remount-ro') {
        mounts.push([tokens[index + 1], false]);
      }
    }
    const root = local ? '/workspace' : project;
    return {
      status: result.status,
      stderr: result.stderr,
      writable(relativePath) {
        const target = path.join(root, relativePath);
        return mounts.findLast(
          ([mount]) => target === mount || target.startsWith(`${mount}/`),
        )?.[1] ?? false;
      },
    };
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
}

for (const runner of ['scripts/secure-run', 'scripts/local-secure-run.sh']) {
  test(`${runner} denies writes outside the explicit writable areas`, async () => {
    const policy = await mountPolicy(runner, []);
    assert.equal(policy.status, 0, policy.stderr);
    for (const allowed of ['src/main.ts', 'dist/a.js', 'node_modules/.vite/x']) {
      assert.equal(policy.writable(allowed), true, allowed);
    }
    for (const denied of [
      'scripts/secure-run',
      'package.json',
      'vite.config.js',
      '.npmrc',
      'AGENTS.md',
      'node_modules/vite/index.js',
      '.git/index',
      '.git/commondir',
    ]) {
      assert.equal(policy.writable(denied), false, denied);
    }
  });

  test(`${runner} opens dependencies and Git state only on request`, async () => {
    const policy = await mountPolicy(runner, ['--interactive', '--git-write']);
    assert.equal(policy.status, 0, policy.stderr);
    assert.equal(policy.writable('node_modules/vite/index.js'), true);
    assert.equal(policy.writable('.git/index'), true);
    for (const denied of [
      '.git/config',
      '.git/config.worktree',
      '.git/hooks/pre-commit',
      '.git/info/attributes',
      '.git/modules/x',
    ]) {
      assert.equal(policy.writable(denied), false, denied);
    }
  });

  test(`${runner} refuses a writable area that is a symlink`, async () => {
    const policy = await mountPolicy(runner, [], (project) =>
      symlink('scripts', path.join(project, 'docs')),
    );
    assert.equal(policy.status, 73);
    assert.match(policy.stderr, /must not be a symlink/u);
  });
}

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
    SECURE_PROJECT_ROOT: '/workspaces/example',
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
  assert.equal(environment.GIT_CONFIG_COUNT, '5');
  assert.equal(environment.GIT_CONFIG_VALUE_0, '/dev/null');
  assert.equal(environment.GIT_CONFIG_VALUE_1, 'false');
  assert.equal(environment.GIT_CONFIG_VALUE_2, 'false');
  assert.equal(environment.GIT_CONFIG_VALUE_3, '/workspaces/example');
  assert.equal(environment.GIT_CONFIG_VALUE_4, 'explicit');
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
