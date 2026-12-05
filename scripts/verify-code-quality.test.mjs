import assert from 'node:assert/strict';
import test from 'node:test';
import { findCodeQualityIssues } from './verify-code-quality.mjs';

test('accepts normalized text files', () => {
  assert.deepEqual(findCodeQualityIssues('const value = 1;\n', 'sample.ts'), []);
});

test('reports formatting and merge hazards', () => {
  assert.deepEqual(
    findCodeQualityIssues('const value = 1;  \n<<<<<<< conflict', 'sample.ts'),
    [
      'sample.ts:1: trailing whitespace',
      'sample.ts:2: unresolved merge marker',
      'sample.ts: missing final newline',
    ],
  );
});
