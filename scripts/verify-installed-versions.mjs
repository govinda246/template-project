#!/usr/bin/env node
// lockfileを更新してもnode_modulesが古いままだと、別の版のAPIで開発してしまう。
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

async function readJson(file) {
  return JSON.parse(await readFile(file, 'utf8'));
}

export async function findVersionMismatches(root) {
  const manifest = await readJson(path.join(root, 'package.json'));
  const lock = await readJson(path.join(root, 'package-lock.json'));
  const names = Object.keys({ ...manifest.dependencies, ...manifest.devDependencies });
  const mismatches = [];
  for (const name of names) {
    const expected = lock.packages[`node_modules/${name}`]?.version;
    const installed = await readJson(
      path.join(root, 'node_modules', name, 'package.json'),
    ).then(
      (contents) => contents.version,
      (error) => {
        if (error.code === 'ENOENT') {
          return 'not installed';
        }
        throw error;
      },
    );
    if (installed !== expected) {
      mismatches.push(`${name}: expected ${expected}, found ${installed}`);
    }
  }
  return mismatches;
}

async function main() {
  const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
  const mismatches = await findVersionMismatches(root);
  if (mismatches.length > 0) {
    console.error(
      `Installed dependencies differ from package-lock.json. Run "npm ci".\n${mismatches.join('\n')}`,
    );
    process.exitCode = 1;
  }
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
