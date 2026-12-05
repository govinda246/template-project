import assert from 'node:assert/strict';
import test from 'node:test';
import {
  normalizeCodeOwner,
  renderCodeOwners,
} from './configure-codeowners.mjs';

test('normalizes GitHub users and organization teams', () => {
  assert.equal(normalizeCodeOwner('example-user'), '@example-user');
  assert.equal(normalizeCodeOwner('@example-org/security-team'), '@example-org/security-team');
});

test('rejects unsafe or invalid Code Owner values', () => {
  for (const owner of [
    '',
    'https://github.com/example-user',
    '@-invalid',
    '@org/team/extra',
    '@user settings',
  ]) {
    assert.throws(() => normalizeCodeOwner(owner), /Code owner/);
  }
});

test('activates every portable Code Owner rule', () => {
  const rendered = renderCodeOwners(
    '# Template\n# /.github/ <code-owner>\n# /scripts/ <code-owner>\n',
    '@example-org/security-team',
  );
  assert.equal(
    rendered,
    '# Template\n/.github/ @example-org/security-team\n/scripts/ @example-org/security-team\n',
  );
  assert.doesNotMatch(rendered, /<code-owner>/);
});

test('refuses to overwrite a CODEOWNERS file without placeholders', () => {
  assert.throws(
    () => renderCodeOwners('/.github/ @existing-owner\\n', '@replacement'),
    /no <code-owner> template rules/,
  );
});
