import assert from 'node:assert/strict';
import test from 'node:test';
import {
  verifyCommonSettings,
  verifyEffectiveSettings,
  verifyWorkspaceSettings,
} from './verify-vscode-settings.mjs';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

function remoteSettings() {
  return {
    customizations: {
      vscode: {
        settings: {
          'chat.defaultConfiguration': {
            mode: 'interactive',
            approvals: 'manual',
          },
          'chat.tools.global.autoApprove': false,
          'chat.tools.edits.autoApprove': {
            'src/**': true,
            'test/**': true,
            'tests/**': true,
            'public/**': true,
            'docs/**': true,
          },
          'chat.tools.eligibleForAutoApproval': {
            runInTerminal: true,
            sendToTerminal: false,
          },
          'chat.tools.terminal.enableAutoApprove': true,
          'chat.tools.terminal.autoApprove': {
            'git --no-pager status --short': true,
            'git --no-pager diff --no-ext-diff --no-textconv': true,
            'git --no-pager diff --no-ext-diff --no-textconv --check': true,
          },
          'chat.tools.urls.autoApprove': {},
          'chat.agent.sandbox.enabled': 'on',
          'chat.agent.sandbox.network.allowNetwork': true,
          'chat.agent.sandbox.network.allowedDomains': [
            'registry.npmjs.org',
            'github.com',
            'api.github.com',
            'objects.githubusercontent.com',
            'codeload.github.com',
            'raw.githubusercontent.com',
            'marketplace.visualstudio.com',
            'main.vscode-cdn.net',
            'github.gallerycdn.vsassets.io',
            'dbaeumer.gallerycdn.vsassets.io',
            'esbenp.gallerycdn.vsassets.io',
            'dbaeumer.gallery.vsassets.io',
            'esbenp.gallery.vsassets.io',
            'ms-ceintl.gallerycdn.vsassets.io',
            'ms-ceintl.gallery.vsassets.io',
            'api.individual.githubcopilot.com',
            'api.githubcopilot.com',
            'copilot-proxy.githubusercontent.com',
          ],
          'chat.agent.sandbox.network.allowLocalNetwork': false,
          'chat.agent.sandbox.fileSystem.allowDevToolAccess': false,
          'chat.agent.sandbox.credentials.authenticategit': false,
          'chat.agent.sandbox.credentials.authenticategh': false,
          'chat.agent.sandbox.allowUnsandboxedCommands': false,
          'chat.agent.sandbox.mcpServers': true,
          'chat.agent.sandbox.lspServers': true,
          'chat.agentFilesLocations': {
            '.github/agents': true,
            '.github/shared/agents': true,
          },
          'chat.agentSkillsLocations': {
            '.github/shared/skills': true,
          },
          'chat.sessionSync.enabled': false,
          'terminal.integrated.defaultProfile.linux': 'Secure shell',
          'terminal.integrated.profiles.linux': {
            'Secure shell': {
              path: '/bin/bash',
              args: [
                '--noprofile',
                '--norc',
                '/opt/secure-template/secure-shell',
              ],
            },
          },
        },
      },
    },
  };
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
