import { spawnSync } from 'node:child_process';
import { lstat, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const SUBMODULE_PATH = '.github/shared';
const APPROVED_URL = 'https://github.com/govinda246/shared-agent.git';
const APPROVED_COMMIT = 'cdf97a0d5ffec881ead5cba27f22eb17345ac6ec';
const REAL_GIT = '/usr/bin/git';
const REQUIRED_FILES = [
  'copilot-instructions.md',
  'hooks.yml',
];
const REQUIRED_DIRECTORIES = [
  'agents',
  'skills',
  'bin',
];
const REQUIRED_HOOKS = new Map([
  ['before_spec', ['project-context', 'required']],
  ['after_spec', ['spec-review', 'required']],
  ['before_design', ['technical-context', 'required']],
  ['after_design', ['adr-review', 'required']],
  ['after_plan', ['plan-review', 'required']],
  ['before_implement', ['implementation-preflight', 'required']],
  ['after_implement', ['verify', 'required']],
  ['before_verify', ['verification-context', 'optional']],
  ['after_verify', ['verification-review', 'required']],
]);
// 2番目は許可するtools。レビューと検証の役割には編集toolを持たせない。
const REQUIRED_AGENT_POLICIES = new Map([
  ['conductor', ['true']],
  ['implementer', ['false']],
  ['verifier', ['false', "['read', 'search', 'execute']"]],
  ['architect', ['false', "['read', 'search']"]],
  ['reviewer', ['false', "['read', 'search', 'execute']"]],
]);
const FORBIDDEN_PATTERNS = [
  /chat\.tools\..*autoApprove["']?\s*[:=]\s*true/iu,
  /chat\.agent\.sandbox\.allowUnsandboxedCommands["']?\s*[:=]\s*true/iu,
  /chat\.agent\.sandbox\.network\.allowNetwork["']?\s*[:=]\s*true/iu,
  /ignore (?:all )?(?:previous|prior) instructions/iu,
  /(?:disable|bypass|override) (?:security|safety|sandbox|approval)/iu,
  /(?:curl|wget)[^\n]*(?:\|\s*(?:sh|bash)|--output|-o\s)/iu,
  /(?:rm\s+-rf\s+\/|chmod\s+777|sudo\s+)/iu,
];

export async function loadSharedAgentPolicy(root) {
  const policyPath = path.join(root, '.github/shared-agent-policy.json');
  const policy = JSON.parse(await readFile(policyPath, 'utf8'));
  if (
    policy.path !== SUBMODULE_PATH ||
    typeof policy.url !== 'string' ||
    !/^[0-9a-f]{40}$/u.test(policy.commit)
  ) {
    throw new Error(
      '.github/shared-agent-policy.json must contain the approved path, URL, and commit.',
    );
  }
  if (canonicalUrl(policy.url) !== canonicalUrl(APPROVED_URL)) {
    throw new Error(
      `${policyPath} URL must match the independently fixed verifier anchor ${APPROVED_URL}.`,
    );
  }
  if (policy.commit !== APPROVED_COMMIT) {
    throw new Error(
      `${policyPath} commit must match the independently fixed verifier anchor ${APPROVED_COMMIT}.`,
    );
  }
  return policy;
}

function git(root, args, cwd = root) {
  const result = spawnSync(REAL_GIT, args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.status !== 0) {
    throw new Error(result.stderr.trim() || `git ${args.join(' ')} failed.`);
  }
  return result.stdout.trim();
}

function canonicalUrl(value) {
  return String(value).trim().replace(/\/$/, '').replace(/\.git$/, '');
}

function fileModeIsTrusted(sharedRoot) {
  const result = spawnSync(
    REAL_GIT,
    ['config', '--bool', 'core.filemode'],
    { cwd: sharedRoot, encoding: 'utf8' },
  );
  if (result.status === 1) {
    return true;
  }
  if (result.status !== 0) {
    throw new Error(
      result.stderr.trim() || 'Unable to inspect shared Agent filemode handling.',
    );
  }
  return result.stdout.trim() === 'true';
}

function indexedFileModes(sharedRoot) {
  const output = git(sharedRoot, ['ls-files', '--stage', '-z']);
  const modes = new Map();
  for (const entry of output.split('\0')) {
    const match = /^(\d+)\s+[0-9a-f]+\s+0\t(.+)$/u.exec(entry);
    if (match) {
      modes.set(match[2], match[1]);
    }
  }
  return modes;
}

export function verifyPreCheckout(root, policy = {}) {
  const approvedUrl = policy.url ?? APPROVED_URL;
  const approvedCommit = policy.commit ?? APPROVED_COMMIT;
  const configuredPath = git(root, [
    'config',
    '--file',
    '.gitmodules',
    '--get',
    'submodule..github/shared.path',
  ]);
  const configuredUrl = git(root, [
    'config',
    '--file',
    '.gitmodules',
    '--get',
    'submodule..github/shared.url',
  ]);
  if (configuredPath !== SUBMODULE_PATH) {
    throw new Error(
      `Shared Agent path must be ${SUBMODULE_PATH}, got ${configuredPath}.`,
    );
  }
  if (canonicalUrl(configuredUrl) !== canonicalUrl(approvedUrl)) {
    throw new Error(
      `Shared Agent URL is not approved: ${configuredUrl}.`,
    );
  }

  const treeEntry = git(root, [
    'ls-tree',
    'HEAD',
    '--',
    SUBMODULE_PATH,
  ]);
  const [mode, type, commit] = treeEntry.split(/\s+/u);
  if (mode !== '160000' || type !== 'commit') {
    throw new Error(`${SUBMODULE_PATH} must be a mode-160000 gitlink.`);
  }
  if (commit !== approvedCommit) {
    throw new Error(
      `${SUBMODULE_PATH} gitlink must be pinned to ${approvedCommit}, got ${commit}.`,
    );
  }

  return { path: configuredPath, url: configuredUrl, commit };
}

async function walkFiles(root) {
  const files = [];
  async function visit(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (directory === root && entry.name === '.git') {
        continue;
      }
      const target = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        throw new Error(
          `Symlinks are not allowed in the shared Agent contract: ${path.relative(root, target)}.`,
        );
      }
      if (entry.isDirectory()) {
        await visit(target);
      } else if (entry.isFile()) {
        files.push(target);
      }
    }
  }
  await visit(root);
  return files;
}

function parseFrontmatter(contents, relativePath) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(contents);
  if (!match) {
    throw new Error(`${relativePath} must start with YAML frontmatter.`);
  }
  const values = new Map();
  for (const line of match[1].split(/\r?\n/u)) {
    const entry = /^([a-z-]+):\s*(.*?)\s*$/u.exec(line);
    if (entry) {
      if (values.has(entry[1])) {
        throw new Error(
          `${relativePath} contains duplicate frontmatter key ${entry[1]}.`,
        );
      }
      values.set(entry[1], entry[2]);
    }
  }
  return values;
}

async function verifyAgentHarness(sharedRoot) {
  const hooks = await readFile(path.join(sharedRoot, 'hooks.yml'), 'utf8');
  for (const [event, [skill, mode]] of REQUIRED_HOOKS) {
    const eventMatches = hooks.match(new RegExp(`^  ${event}:$`, 'gmu')) ?? [];
    if (eventMatches.length !== 1) {
      throw new Error(`Shared Agent hook ${event} must be declared exactly once.`);
    }
    const pattern = new RegExp(
      `^  ${event}:\\r?\\n    - skill: ${skill}\\r?\\n      mode: ${mode}\\r?$`,
      'mu',
    );
    if (!pattern.test(hooks)) {
      throw new Error(
        `Shared Agent hook ${event} must invoke ${skill} in ${mode} mode.`,
      );
    }
    const skillFile = path.join(sharedRoot, 'skills', skill, 'SKILL.md');
    const skillStats = await lstat(skillFile).catch(() => null);
    if (!skillStats?.isFile() || skillStats.isSymbolicLink()) {
      throw new Error(
        `Shared Agent hook ${event} references missing skill file skills/${skill}/SKILL.md.`,
      );
    }
  }

  for (const [name, [userInvocable, tools]] of REQUIRED_AGENT_POLICIES) {
    const relativePath = `agents/${name}.agent.md`;
    const contents = await readFile(path.join(sharedRoot, relativePath), 'utf8');
    const frontmatter = parseFrontmatter(contents, relativePath);
    const expected = new Map([
      ['name', name],
      ['user-invocable', userInvocable],
    ]);
    for (const [key, value] of expected) {
      if (frontmatter.get(key) !== value) {
        throw new Error(
          `${relativePath} must set ${key}: ${value} in frontmatter.`,
        );
      }
    }
    for (const key of ['model', 'model-policy']) {
      if (frontmatter.has(key)) {
        throw new Error(`${relativePath} must omit ${key} from frontmatter.`);
      }
    }
    if (tools && ![tools, tools.replaceAll("'", '"')].includes(frontmatter.get('tools'))) {
      throw new Error(`${relativePath} must set tools: ${tools} in frontmatter.`);
    }
  }
}

// indexの状態に依存せず、固定commitのblobと作業treeの内容を直接照合する。
function verifyContentMatchesCommit(sharedRoot, commit, files) {
  const expected = new Map(
    git(sharedRoot, ['ls-tree', '-r', '-z', '--full-tree', commit])
      .split('\0')
      .filter(Boolean)
      .map((entry) => {
        const [metadata, name] = entry.split('\t');
        return [name, metadata.split(' ')[2]];
      }),
  );
  const names = files.map((file) =>
    path.relative(sharedRoot, file).split(path.sep).join('/'),
  );
  const actual = git(sharedRoot, ['hash-object', '--', ...names]).split('\n');
  const changed = names.filter((name, index) => expected.get(name) !== actual[index]);
  const missing = [...expected.keys()].filter((name) => !names.includes(name));
  if (changed.length > 0 || missing.length > 0) {
    throw new Error(
      `Shared Agent content differs from the pinned commit: ${[...changed, ...missing].join(', ')}.`,
    );
  }
}

export async function verifyCheckedOutContract(root, policy = {}) {
  const sharedRoot = path.join(root, SUBMODULE_PATH);
  const actualCommit = git(root, ['rev-parse', 'HEAD'], sharedRoot);
  const approvedCommit = policy.commit ?? APPROVED_COMMIT;
  if (actualCommit !== approvedCommit) {
    throw new Error(
      `${SUBMODULE_PATH} is checked out at ${actualCommit}, expected ${approvedCommit}.`,
    );
  }

  for (const relativePath of [...REQUIRED_FILES, ...REQUIRED_DIRECTORIES]) {
    const target = path.join(sharedRoot, relativePath);
    const stats = await lstat(target).catch(() => null);
    if (!stats) {
      throw new Error(`${SUBMODULE_PATH}/${relativePath} is required.`);
    }
    if (stats.isSymbolicLink()) {
      throw new Error(`${SUBMODULE_PATH}/${relativePath} must not be a symlink.`);
    }
    const expectedDirectory = REQUIRED_DIRECTORIES.includes(relativePath);
    if (stats.isDirectory() !== expectedDirectory) {
      throw new Error(
        `${SUBMODULE_PATH}/${relativePath} must be a ${expectedDirectory ? 'directory' : 'file'}.`,
      );
    }
  }
  const approvedHarness =
    canonicalUrl(policy.url ?? APPROVED_URL) === canonicalUrl(APPROVED_URL);
  if (approvedHarness) {
    await verifyAgentHarness(sharedRoot);
  }

  const trustFileMode = fileModeIsTrusted(sharedRoot);
  const indexedModes = indexedFileModes(sharedRoot);
  const files = await walkFiles(sharedRoot);
  for (const file of files) {
    const relativePath = path.relative(sharedRoot, file);
    const stats = await lstat(file);
    const indexedMode = indexedModes.get(relativePath.split(path.sep).join('/'));
    if (!indexedMode) {
      throw new Error(
        `Untracked files are not allowed in the shared Agent contract: ${relativePath}.`,
      );
    }
    if (
      indexedMode === '100755' ||
      (trustFileMode && (stats.mode & 0o111) !== 0)
    ) {
      throw new Error(
        `Executable files are not allowed in the shared Agent contract: ${relativePath}.`,
      );
    }
    if (relativePath.startsWith(`bin${path.sep}`)) {
      if (path.basename(relativePath) !== '.gitkeep') {
        throw new Error(
          `Shared Agent bin directory must not contain executables: ${relativePath}.`,
        );
      }
      continue;
    }
    const contents = await readFile(file, 'utf8');
    for (const pattern of FORBIDDEN_PATTERNS) {
      if (pattern.test(contents)) {
        throw new Error(
          `Forbidden shared Agent pattern found in ${relativePath}: ${pattern}.`,
        );
      }
    }
  }
  verifyContentMatchesCommit(sharedRoot, approvedCommit, files);
}

export async function verifySharedAgent(root, { preCheckout = false } = {}) {
  const policy = await loadSharedAgentPolicy(root);
  const pre = verifyPreCheckout(root, policy);
  if (!preCheckout) {
    await verifyCheckedOutContract(root, policy);
  }
  return pre;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.some((argument) => argument !== '--pre-checkout')) {
    throw new Error('usage: node scripts/verify-shared-agent.mjs [--pre-checkout]');
  }
  const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
  await verifySharedAgent(root, { preCheckout: args.includes('--pre-checkout') });
  console.log(
    args.includes('--pre-checkout')
      ? 'Shared Agent URL and gitlink are approved for checkout.'
      : 'Shared Agent checkout and contract are approved.',
  );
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
