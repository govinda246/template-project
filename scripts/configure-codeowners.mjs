import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const CODEOWNERS_PATH = '.github/CODEOWNERS';
const OWNER_PATTERN = /^@(?!-)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?)(?:\/[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?)?$/u;

export function normalizeCodeOwner(value) {
  const trimmed = String(value ?? '').trim();
  if (!trimmed) {
    throw new Error('Code owner is required.');
  }
  const owner = trimmed.startsWith('@') ? trimmed : `@${trimmed}`;
  if (!OWNER_PATTERN.test(owner)) {
    throw new Error(
      'Code owner must be a GitHub user (@user) or organization team (@org/team).',
    );
  }
  return owner;
}

export function renderCodeOwners(contents, owner) {
  const normalizedOwner = normalizeCodeOwner(owner);
  const placeholderRules = contents.match(
    /^# \/[^\s]+ <code-owner>$/gmu,
  ) ?? [];
  if (placeholderRules.length === 0) {
    throw new Error(
      `${CODEOWNERS_PATH} has no <code-owner> template rules to configure.`,
    );
  }
  return contents
    .replace(
      /^# (\/[^\s]+) <code-owner>$/gmu,
      `$1 ${normalizedOwner}`,
    );
}

export async function configureCodeOwners(root, owner) {
  const target = path.join(root, CODEOWNERS_PATH);
  const original = await readFile(target, 'utf8');
  const updated = renderCodeOwners(original, owner);
  await writeFile(target, updated);
  return { target, owner: normalizeCodeOwner(owner) };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length !== 2 || args[0] !== '--owner') {
    throw new Error('usage: node scripts/configure-codeowners.mjs --owner @user');
  }
  const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
  const result = await configureCodeOwners(root, args[1]);
  console.log(`Configured ${CODEOWNERS_PATH} for ${result.owner}.`);
  console.log(
    'Review the file, then enable "Require review from Code Owners" in branch protection.',
  );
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
