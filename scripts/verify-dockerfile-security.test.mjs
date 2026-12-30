import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const dockerfile = await readFile(
  new URL('../.devcontainer/Dockerfile', import.meta.url),
  'utf8',
);

for (const [name, version] of [
  ['brace-expansion', '5.0.11'],
  ['cross-spawn', '7.1.1'],
  ['http-cache-semantics', '4.3.0'],
  ['tar', '8.1.5'],
  ['undici', '6.29.1'],
]) {
  test(`Dev Container patches npm bundled ${name}`, () => {
    assert.match(
      dockerfile,
      new RegExp(`${name}@${version.replaceAll('.', '\\.')}`),
    );
    assert.match(
      dockerfile,
      new RegExp(
        `require\\('/tmp/npm-security-patches/node_modules/${name}/package\\.json'\\).*${version.replaceAll('.', '\\.')}`,
      ),
    );
    assert.match(
      dockerfile,
      new RegExp(
        `npm_root|/usr/local/lib/node_modules/npm/node_modules/${name}`,
      ),
    );
  });
}

test('Dockerfile variable names do not trip the Trivy secret rule', () => {
  // Trivy DS-0031の判定。CIで初めて失敗するのを防ぐ。
  const secretName =
    /(?:_|^)(?:apikey|auth|credentials?|key|password|pword|passwd|secret|token|usr|psw)(?:_|$)/iu;
  for (const [, name] of dockerfile.matchAll(/^\s*(?:ENV|ARG)\s+([A-Za-z0-9_]+)/gmu)) {
    assert.doesNotMatch(name, secretName);
  }
});

test('Dev Container installs the complete patched dependency tree', () => {
  assert.match(
    dockerfile,
    /\/tmp\/npm-security-patches\/node_modules\/\.\s+\\\s*\n\s*"\$npm_root\/node_modules\/"\s*\\/u,
  );
  assert.match(
    dockerfile,
    /find \/usr\/local[\s\S]*-name cross-spawn[\s\S]*-name tar/u,
  );
  assert.match(dockerfile, /eslint --version/);
  assert.match(dockerfile, /pnpm --version/);
  assert.match(dockerfile, /readlink -f "\$\(command -v npm\)"/);
  assert.match(dockerfile, /version": "7\.1\.0"/);
  assert.match(dockerfile, /7\\\.5\\\.23\|8\\\.0\\\.2/);
});
