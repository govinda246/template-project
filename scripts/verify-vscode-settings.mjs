import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

// VS Codeは後の一致を優先するため、値だけでなく順序も固定する。
const EDITS_ALLOWLIST = [
  ['**/*', false],
  ['**/src/**', true],
  ['**/test/**', true],
  ['**/tests/**', true],
  ['**/public/**', true],
  ['**/docs/**', true],
  ['**/{.git,.github,.devcontainer,.vscode,scripts,node_modules,dist}/**', false],
  ['**/{package.json,package-lock.json,jsconfig.json,AGENTS.md,CLAUDE.md,GEMINI.md,SKILL.md}', false],
  ['**/tsconfig*.json', false],
  ['**/*.config.{js,cjs,mjs,ts,cts,mts,json}', false],
  ['**/*.code-workspace', false],
  ['**/.*', false],
  ['**/.*/**', false],
];

const EDITS_MUST_APPROVE = [
  'src/main.ts',
  'src/scenes/GameScene.ts',
  'tests/player.test.ts',
  'public/sprite.png',
  'docs/adr/0001-record.md',
];

const EDITS_MUST_PROMPT = [
  '.git/config',
  '.git/commondir',
  '.devcontainer/devcontainer.json',
  '.devcontainer/initialize-docker.ps1',
  '.github/workflows/security.yml',
  '.github/shared/docs/index.html',
  '.vscode/tasks.json',
  'scripts/secure-run',
  'package.json',
  'src/package.json',
  'package-lock.json',
  'tsconfig.json',
  'vite.config.js',
  'vitest.config.mjs',
  'eslint.config.js',
  'src/prettier.config.js',
  'src/.eslintrc.cjs',
  'src/nested/.git/config',
  '.npmrc',
  '.env.local',
  'AGENTS.md',
  'src/AGENTS.md',
  '.claude/settings.json',
  'node_modules/dependency/src/index.js',
  'index.html',
  'README.md',
  'project.code-workspace',
];

const NETWORK_ALLOWLIST = [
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
];

const APPROVED_COMMANDS = [
  'git --no-pager status --short',
  'git --no-pager diff --no-ext-diff --no-textconv',
  'git --no-pager diff --no-ext-diff --no-textconv --check',
];

const TERMINAL_AUTO_APPROVE = Object.fromEntries(
  APPROVED_COMMANDS.map((command) => [
    `/^${command}$/`,
    { approve: true, matchCommandLine: true },
  ]),
);

const COMMANDS_MUST_PROMPT = [
  'git --no-pager status --short --ignored',
  'git --no-pager diff --no-ext-diff --no-textconv --output=src/main.ts',
  'git --no-pager diff --no-ext-diff --no-textconv --ext-diff',
  'git --no-pager status --short && curl https://github.com',
  'git --no-pager status --short\nrm -rf src',
  'git log',
  'ls',
  'cat .env',
  'npm test',
];

const GUARDRAIL_DIRECTORIES = ['.devcontainer', '.github', '.vscode', 'scripts'];

const COMMON_REQUIRED_VALUES = new Map([
  ['chat.defaultConfiguration.mode', 'interactive'],
  ['chat.defaultConfiguration.approvals', 'manual'],
  ['chat.tools.global.autoApprove', false],
  ['chat.tools.eligibleForAutoApproval.runInTerminal', true],
  ['chat.tools.eligibleForAutoApproval.sendToTerminal', false],
  ['chat.tools.terminal.enableAutoApprove', true],
  ['chat.tools.terminal.ignoreDefaultAutoApproveRules', true],
  ['chat.tools.terminal.autoApproveWorkspaceNpmScripts', false],
  ['chat.agent.sandbox.retryWithAllowNetworkRequests', false],
  ['git.autoRepositoryDetection', false],
  ['git.openRepositoryInParentFolders', 'never'],
  ['task.allowAutomaticTasks', 'off'],
  ['chat.agent.sandbox.enabled', 'on'],
  ['chat.agent.sandbox.network.allowNetwork', true],
  ['chat.agent.sandbox.network.allowLocalNetwork', false],
  ['chat.agent.sandbox.fileSystem.allowDevToolAccess', false],
  ['chat.agent.sandbox.credentials.authenticategit', false],
  ['chat.agent.sandbox.credentials.authenticategh', false],
  ['chat.agent.sandbox.allowUnsandboxedCommands', false],
  ['chat.agent.sandbox.mcpServers', true],
  ['chat.agent.sandbox.lspServers', true],
  ['chat.sessionSync.enabled', false],
]);

function stripJsonComments(contents) {
  let result = '';
  let string = false;
  let escaped = false;
  for (let index = 0; index < contents.length; index += 1) {
    const char = contents[index];
    const next = contents[index + 1];
    if (string) {
      result += char;
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === '"') {
        string = false;
      }
      continue;
    }
    if (char === '"') {
      string = true;
      result += char;
    } else if (char === '/' && next === '/') {
      while (index < contents.length && contents[index] !== '\n') {
        index += 1;
      }
      result += '\n';
    } else if (char === '/' && next === '*') {
      index += 2;
      while (
        index < contents.length &&
        !(contents[index] === '*' && contents[index + 1] === '/')
      ) {
        if (contents[index] === '\n') {
          result += '\n';
        }
        index += 1;
      }
      index += 1;
    } else {
      result += char;
    }
  }
  return result.replace(/,\s*([}\]])/gu, '$1');
}

export async function parseJsonc(file) {
  return JSON.parse(stripJsonComments(await readFile(file, 'utf8')));
}

function valueAt(object, dottedPath) {
  if (Object.hasOwn(object, dottedPath)) {
    return object[dottedPath];
  }
  const parts = dottedPath.split('.');
  for (let end = parts.length; end > 0; end -= 1) {
    const prefix = parts.slice(0, end).join('.');
    if (Object.hasOwn(object, prefix)) {
      return parts.slice(end).reduce(
        (value, key) => value?.[key],
        object[prefix],
      );
    }
  }
  return undefined;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function globToRegExp(glob) {
  let source = '';
  let depth = 0;
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index];
    if (char === '*' && glob[index + 1] === '*') {
      const slash = glob[index + 2] === '/';
      source += slash ? '(?:.*/)?' : '.*';
      index += slash ? 2 : 1;
    } else if (char === '*') {
      source += '[^/]*';
    } else if (char === '{') {
      depth += 1;
      source += '(?:';
    } else if (char === '}' && depth > 0) {
      depth -= 1;
      source += ')';
    } else if (char === ',' && depth > 0) {
      source += '|';
    } else {
      source += escapeRegExp(char);
    }
  }
  return new RegExp(`^${source}$`, 'u');
}

// VS Codeの判定を模擬する。どのパターンにも一致しないファイルは自動承認される。
export function isEditAutoApproved(patterns, file) {
  let approved = true;
  for (const [glob, value] of Object.entries(patterns)) {
    if ((value === true) !== approved && globToRegExp(glob).test(file)) {
      approved = value === true;
    }
  }
  return approved;
}

// 正規表現でないキーは、VS Codeでは前方一致になる。
export function isCommandAutoApproved(rules, command) {
  return Object.entries(rules).some(([key, value]) => {
    if (value !== true && value?.approve !== true) {
      return false;
    }
    const regex = /^\/(.+)\/([dimsuvy]*)$/u.exec(key);
    return (
      regex
        ? new RegExp(regex[1], regex[2])
        : new RegExp(`^${escapeRegExp(key)}\\b`, 'u')
    ).test(command);
  });
}

function verifyApprovalPolicy(settings, label) {
  const edits = settings['chat.tools.edits.autoApprove'];
  assert.deepEqual(
    Object.entries(edits ?? {}),
    EDITS_ALLOWLIST,
    `${label} setting chat.tools.edits.autoApprove must match the ordered allowlist.`,
  );
  // 絶対パス(Agent Host)とworkspace相対パスの両方で判定する。
  for (const prefix of ['', '/workspaces/project/']) {
    for (const file of EDITS_MUST_APPROVE) {
      assert.equal(isEditAutoApproved(edits, `${prefix}${file}`), true, file);
    }
    for (const file of EDITS_MUST_PROMPT) {
      assert.equal(
        isEditAutoApproved(edits, `${prefix}${file}`),
        false,
        `${label}: editing ${file} must require approval.`,
      );
    }
  }

  const rules = settings['chat.tools.terminal.autoApprove'];
  assert.deepEqual(
    rules,
    TERMINAL_AUTO_APPROVE,
    `${label} setting chat.tools.terminal.autoApprove must match the allowlist.`,
  );
  for (const command of APPROVED_COMMANDS) {
    assert.equal(isCommandAutoApproved(rules, command), true, command);
  }
  for (const command of COMMANDS_MUST_PROMPT) {
    assert.equal(
      isCommandAutoApproved(rules, command),
      false,
      `${label}: ${JSON.stringify(command)} must require approval.`,
    );
  }
}

export function verifyEffectiveSettings(devcontainer, workspace) {
  const remoteSettings = devcontainer.customizations?.vscode?.settings;
  assert.ok(remoteSettings, 'Dev Container VS Code settings are required.');
  const effective = { ...remoteSettings, ...workspace };

  const requiredValues = new Map([
    ...COMMON_REQUIRED_VALUES,
    ['terminal.integrated.defaultProfile.linux', 'Secure shell'],
    ['git.terminalAuthentication', false],
    ['git.useIntegratedAskPass', false],
    ['github.gitAuthentication', false],
  ]);

  const nestedDefaultConfiguration = {
    ...remoteSettings['chat.defaultConfiguration'],
    ...workspace['chat.defaultConfiguration'],
  };
  effective['chat.defaultConfiguration'] = nestedDefaultConfiguration;
  for (const [setting, expected] of requiredValues) {
    assert.deepEqual(
      valueAt(effective, setting),
      expected,
      `Effective VS Code setting ${setting} must be ${JSON.stringify(expected)}.`,
    );
  }

  verifyApprovalPolicy(effective, 'Effective VS Code');
  const denyWrite =
    effective['chat.agent.sandbox.fileSystem.linux']?.denyWrite ?? [];
  for (const directory of GUARDRAIL_DIRECTORIES) {
    assert.ok(
      denyWrite.includes(`${devcontainer.workspaceFolder}/${directory}`),
      `Agent sandbox denyWrite must include ${directory}.`,
    );
  }
  assert.deepEqual(effective['chat.tools.urls.autoApprove'], {});
  assert.deepEqual(
    effective['terminal.integrated.profiles.linux']['Secure shell'],
    {
      path: '/bin/bash',
      args: [
        '--noprofile',
        '--norc',
        '/opt/secure-template/secure-shell',
      ],
    },
  );
  assert.deepEqual(
    effective['chat.agent.sandbox.network.allowedDomains'],
    NETWORK_ALLOWLIST,
    'Effective VS Code setting chat.agent.sandbox.network.allowedDomains must match the allowlist.',
  );
  return effective;
}

export function verifyCommonSettings(settings, label) {
  for (const [setting, expected] of COMMON_REQUIRED_VALUES) {
    assert.deepEqual(
      valueAt(settings, setting),
      expected,
      `${label} setting ${setting} must be ${JSON.stringify(expected)}.`,
    );
  }
  verifyApprovalPolicy(settings, label);
  assert.deepEqual(
    settings['chat.tools.urls.autoApprove'],
    {},
    `${label} setting chat.tools.urls.autoApprove must remain empty.`,
  );
  assert.deepEqual(
    settings['chat.agent.sandbox.network.allowedDomains'],
    NETWORK_ALLOWLIST,
    `${label} setting chat.agent.sandbox.network.allowedDomains must match the allowlist.`,
  );
  assert.deepEqual(
    settings['chat.agentFilesLocations'],
    {
      '.github/agents': true,
      '.github/shared/agents': true,
    },
    `${label} setting chat.agentFilesLocations must be limited to approved locations.`,
  );
  assert.deepEqual(
    settings['chat.agentSkillsLocations'],
    {
      '.github/shared/skills': true,
    },
    `${label} setting chat.agentSkillsLocations must be limited to the shared skills location.`,
  );
  return settings;
}

export async function verifyWorkspaceSettings(root) {
  const devcontainer = await parseJsonc(
    path.join(root, '.devcontainer/devcontainer.json'),
  );
  const workspace = await parseJsonc(
    path.join(root, '.vscode/settings.json'),
  );
  const egressAllowlist = (await readFile(
    path.join(root, '.devcontainer/egress-allowlist.txt'),
    'utf8',
  ))
    .split(/\r?\n/u)
    .map((line) => line.trim().toLowerCase())
    .filter((line) => line && !line.startsWith('#'));
  assert.deepEqual(
    egressAllowlist,
    NETWORK_ALLOWLIST,
    'Dev Container egress and Agent sandbox allowlists must match exactly.',
  );
  verifyCommonSettings(
    devcontainer.customizations?.vscode?.settings,
    'Dev Container',
  );
  verifyCommonSettings(workspace, 'workspace');
  return verifyEffectiveSettings(devcontainer, workspace);
}

async function main() {
  if (process.argv.length > 2) {
    throw new Error('verify-vscode-settings does not accept arguments.');
  }
  const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
  await verifyWorkspaceSettings(root);
  console.log('Effective Copilot and VS Code security settings are intact.');
}

if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1])
) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
