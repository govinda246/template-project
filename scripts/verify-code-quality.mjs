import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const SOURCE_ROOTS = [
  'src',
  'scripts',
  '.devcontainer',
  '.github',
  '.vscode',
  'docs',
];
const SOURCE_EXTENSIONS = new Set([
  '.html',
  '.js',
  '.json',
  '.jsonc',
  '.md',
  '.mjs',
  '.sh',
  '.ts',
  '.yml',
  '.yaml',
]);
const EXCLUDED_DIRECTORIES = new Set(['.git', 'node_modules', 'dist', 'tmp']);
const TEXT_FILES = new Set([
  'CODEOWNERS',
  '.gitignore',
  '.gitattributes',
  '.gitmodules',
  'package.json',
  'tsconfig.json',
  'vite.config.ts',
  'vitest.config.ts',
]);

async function collectFiles(directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!EXCLUDED_DIRECTORIES.has(entry.name)) {
        files.push(...await collectFiles(path.join(directory, entry.name)));
      }
      continue;
    }
    if (
      entry.isFile() &&
      (SOURCE_EXTENSIONS.has(path.extname(entry.name)) ||
        TEXT_FILES.has(entry.name))
    ) {
      files.push(path.join(directory, entry.name));
    }
  }
  return files;
}

export function findCodeQualityIssues(contents, label) {
  const issues = [];
  const lines = contents.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].replace(/\r$/u, '');
    if (/[ \t]+$/u.test(line)) {
      issues.push(`${label}:${index + 1}: trailing whitespace`);
    }
    if (/^(?:<{7}|={7}|>{7})(?: |$)/u.test(line)) {
      issues.push(`${label}:${index + 1}: unresolved merge marker`);
    }
    if (line.includes('\u0000')) {
      issues.push(`${label}:${index + 1}: NUL byte`);
    }
  }
  if (!contents.endsWith('\n')) {
    issues.push(`${label}: missing final newline`);
  }
  return issues;
}

export async function verifyCodeQuality(root) {
  const files = [];
  for (const relativeRoot of SOURCE_ROOTS) {
    files.push(...await collectFiles(path.join(root, relativeRoot)));
  }
  for (const relativePath of [
    '.gitattributes',
    '.gitignore',
    '.gitmodules',
    'package.json',
    'package-lock.json',
    'tsconfig.json',
    'vite.config.ts',
    'vitest.config.ts',
  ]) {
    const target = path.join(root, relativePath);
    try {
      await readFile(target);
      files.push(target);
    } catch (error) {
      if (error.code !== 'ENOENT') {
        throw error;
      }
    }
  }

  const issues = [];
  for (const file of new Set(files)) {
    const contents = await readFile(file, 'utf8');
    issues.push(...findCodeQualityIssues(contents, path.relative(root, file)));
  }
  return issues;
}

async function main() {
  const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
  const issues = await verifyCodeQuality(root);
  if (issues.length) {
    console.error(issues.join('\n'));
    process.exitCode = 1;
    return;
  }
  console.log('Code quality guards passed.');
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
