import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isCommandAutoApproved,
  isEditAutoApproved,
  parseJsonc,
  verifyCommonSettings,
  verifyEffectiveSettings,
  verifyWorkspaceSettings,
} from './verify-vscode-settings.mjs';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repositoryRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const repositoryDevcontainer = await parseJsonc(
  path.join(repositoryRoot, '.devcontainer/devcontainer.json'),
);

function remoteSettings() {
  return structuredClone(repositoryDevcontainer);
}

test('accepts secure effective Dev Container settings', () => {
  assert.doesNotThrow(() => verifyEffectiveSettings(remoteSettings(), {}));
  assert.doesNotThrow(() =>
    verifyCommonSettings(
      remoteSettings().customizations.vscode.settings,
      'test',
    ),
  );
});

test('rejects divergent source settings before merge', () => {
  const divergent = remoteSettings().customizations.vscode.settings;
  divergent['chat.tools.terminal.autoApprove'] = {
    'git --no-pager status --short': true,
    'git --no-pager diff --no-ext-diff --no-textconv': true,
    'git --no-pager diff --no-ext-diff --no-textconv --check': true,
    'git --no-pager diff --no-ext-diff --no-textconv --stat': true,
  };
  assert.throws(
    () => verifyCommonSettings(divergent, 'test'),
    /terminal\.autoApprove/,
  );
});

test('repository egress and Agent allowlists stay identical', async () => {
  await assert.doesNotReject(
    verifyWorkspaceSettings(
      path.resolve(new URL('..', import.meta.url).pathname),
    ),
  );
});

test('rejects an egress allowlist drift from Agent settings', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'settings-policy-'));
  try {
    await mkdir(path.join(root, '.devcontainer'), { recursive: true });
    await mkdir(path.join(root, '.vscode'), { recursive: true });
    const repositoryRoot = path.resolve(new URL('..', import.meta.url).pathname);
    await writeFile(
      path.join(root, '.devcontainer/devcontainer.json'),
      await readFile(path.join(repositoryRoot, '.devcontainer/devcontainer.json')),
    );
    await writeFile(
      path.join(root, '.vscode/settings.json'),
      await readFile(path.join(repositoryRoot, '.vscode/settings.json')),
    );
    await writeFile(
      path.join(root, '.devcontainer/egress-allowlist.txt'),
      'registry.npmjs.org\nunreviewed.example.com\n',
    );
    await assert.rejects(
      verifyWorkspaceSettings(root),
      /allowlists must match exactly/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('rejects workspace overrides that weaken approval, network, or edit boundaries', () => {
  assert.throws(
    () =>
      verifyEffectiveSettings(remoteSettings(), {
        'chat.tools.global.autoApprove': true,
      }),
    /global\.autoApprove/,
  );
  assert.throws(
    () =>
      verifyEffectiveSettings(remoteSettings(), {
        'chat.agent.sandbox.network.allowNetwork': false,
      }),
    /allowNetwork/,
  );
  assert.throws(
    () =>
      verifyEffectiveSettings(remoteSettings(), {
        'chat.tools.terminal.autoApprove': {
          'git --no-pager status --short': true,
          npm: true,
        },
      }),
    /terminal\.autoApprove/,
  );
  assert.throws(
    () =>
      verifyEffectiveSettings(remoteSettings(), {
        'chat.tools.edits.autoApprove': {
          'src/**': true,
          '.github/**': true,
        },
      }),
    /edits\.autoApprove/,
  );
  assert.throws(
    () =>
      verifyEffectiveSettings(remoteSettings(), {
        'chat.agent.sandbox.network.allowedDomains': [
          'registry.npmjs.org',
          'unreviewed.example.com',
        ],
      }),
    /allowedDomains/,
  );
});

test('rejects edit approval lists that silently approve guardrail files', () => {
  // 以前の許可リストは先頭の全拒否がなく、一致しないscripts/なども自動承認された。
  const previous = { 'src/**': true, 'docs/**': true };
  assert.equal(isEditAutoApproved(previous, 'scripts/secure-run'), true);
  assert.throws(
    () =>
      verifyEffectiveSettings(remoteSettings(), {
        'chat.tools.edits.autoApprove': previous,
      }),
    /edits\.autoApprove/,
  );
});

test('treats plain terminal rules as prefix matches', () => {
  const rules = { 'git --no-pager diff': true };
  assert.equal(
    isCommandAutoApproved(rules, 'git --no-pager diff --output=src/x'),
    true,
  );
});

test('rejects workspace overrides that omit diff content approval', () => {
  assert.throws(
    () =>
      verifyEffectiveSettings(remoteSettings(), {
        'chat.tools.terminal.autoApprove': {
          'git --no-pager status --short': true,
          'git --no-pager diff --no-ext-diff --no-textconv --check': true,
        },
      }),
    /terminal\.autoApprove/,
  );
});
