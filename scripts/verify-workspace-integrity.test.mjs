import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { findIntegrityIssues } from './verify-workspace-integrity.mjs';

async function withWorkspace(files, run) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'integrity-'));
  try {
    for (const [name, contents] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(root, name)), { recursive: true });
      await writeFile(path.join(root, name), contents);
    }
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('accepts a normal project', async () => {
  await withWorkspace(
    {
      '.git/config': '[core]\n\tfsmonitor = false\n[remote "origin"]\n\turl = https://github.com/o/r.git\n',
      '.git/hooks/pre-commit.sample': '',
      'vite.config.ts': '',
      'src/main.ts': '',
      'node_modules/dependency/.npmrc': '',
    },
    async (root) => {
      assert.deepEqual(await findIntegrityIssues(root), []);
    },
  );
});

test('does not skip symlinked Git control paths or a replaced shared Agent', async () => {
  await withWorkspace(
    {
      'src/evil-config': '[core]\n\tfsmonitor = run.sh\n',
      'src/agents/reviewer.agent.md': '',
      '.git/modules/.github/shared/config': '[core]\n\tworktree = ../shared\n\tsshcommand = run.sh\n',
    },
    async (root) => {
      await mkdir(path.join(root, '.github'));
      await symlink('../src/evil-config', path.join(root, '.git/config'));
      await symlink('../src', path.join(root, '.git/hooks'));
      await symlink('../src', path.join(root, '.github/shared'));
      assert.deepEqual(await findIntegrityIssues(root), [
        '.git/config: must not be a symlink',
        '.git/hooks: must not be a symlink',
        '.git/modules/.github/shared/config: core.sshcommand can execute or redirect commands',
        '.github/shared: must be a real directory',
      ]);
    },
  );
});

test('reports planted files that run outside the sandbox', async () => {
  await withWorkspace(
    {
      '.git/config': '[core]\n\tfsmonitor = src/run.sh\n[alias]\n\tst = !sh run.sh\n',
      '.git/commondir': '../src\n',
      '.git/hooks/post-checkout': '',
      'vite.config.js': '',
      'src/prettier.config.cjs': '',
      'src/nested/.git/config': '',
      'docs/bare/HEAD': '',
      'docs/bare/objects/x': '',
      'docs/bare/refs/x': '',
      '.npmrc': '',
      'src/AGENTS.md': '',
      'scripts/tool': '',
    },
    async (root) => {
      await symlink('../scripts', path.join(root, 'src/link'));
      const issues = await findIntegrityIssues(root);
      for (const expected of [
        '.git/commondir:',
        '.git/config: core.fsmonitor',
        '.git/config: alias.st',
        '.git/hooks/post-checkout:',
        '.npmrc:',
        'docs/bare: bare',
        'src/AGENTS.md:',
        'src/link: symlink',
        'src/nested/.git:',
        'src/prettier.config.cjs:',
        'vite.config.js:',
      ]) {
        assert.ok(
          issues.some((issue) => issue.startsWith(expected)),
          `missing ${expected}\n${issues.join('\n')}`,
        );
      }
      assert.equal(issues.length, 11, issues.join('\n'));
    },
  );
});
