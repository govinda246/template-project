import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { findVersionMismatches } from './verify-installed-versions.mjs';

test('reports stale and missing dependencies', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'versions-'));
  try {
    const write = async (name, value) => {
      await mkdir(path.dirname(path.join(root, name)), { recursive: true });
      await writeFile(path.join(root, name), JSON.stringify(value));
    };
    await write('package.json', {
      dependencies: { phaser: '4.2.1' },
      devDependencies: { vite: '8.3.8', vitest: '5.1.1' },
    });
    await write('package-lock.json', {
      packages: {
        'node_modules/phaser': { version: '4.2.1' },
        'node_modules/vite': { version: '8.3.8' },
        'node_modules/vitest': { version: '5.1.1' },
      },
    });
    await write('node_modules/phaser/package.json', { version: '3.90.0' });
    await write('node_modules/vite/package.json', { version: '8.3.8' });

    assert.deepEqual(await findVersionMismatches(root), [
      'phaser: expected 4.2.1, found 3.90.0',
      'vitest: expected 5.1.1, found not installed',
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
