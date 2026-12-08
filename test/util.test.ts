import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { safeFileName, splitFileName } from '../src/util';

describe('safeFileName', () => {
  test('strips characters invalid on Windows and control chars', () => {
    assert.equal(safeFileName('a/b:c*d?e"f<g>h|i'), 'a-b-c-d-e-f-g-h-i');
    assert.equal(safeFileName('tab\tname'), 'tab-name');
  });

  test('trims leading and trailing dots and spaces', () => {
    assert.equal(safeFileName('  ..note..  '), 'note');
    assert.equal(safeFileName('trailing. '), 'trailing');
  });

  test('prefixes reserved Windows device names', () => {
    assert.equal(safeFileName('CON'), '_CON');
    assert.equal(safeFileName('con.txt'), '_con.txt');
    assert.equal(safeFileName('lpt1.md'), '_lpt1.md');
    assert.equal(safeFileName('console.log'), 'console.log');
  });

  test('falls back for names that clean out completely', () => {
    assert.ok(safeFileName('...').startsWith('attachment-'));
    assert.ok(safeFileName('').startsWith('attachment-'));
  });

  test('caps length at 180 while preserving the extension', () => {
    const long = `${'x'.repeat(300)}.md`;
    const cleaned = safeFileName(long);
    assert.equal(cleaned.length, 180);
    assert.ok(cleaned.endsWith('.md'));
  });

  test('splitFileName separates stem and extension', () => {
    assert.deepEqual(splitFileName('a.b.md'), { stem: 'a.b', ext: '.md' });
    assert.deepEqual(splitFileName('noext'), { stem: 'noext', ext: '' });
    assert.deepEqual(splitFileName('.hidden'), { stem: '.hidden', ext: '' });
  });
});
