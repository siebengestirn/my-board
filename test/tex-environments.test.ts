import assert from 'node:assert/strict';
import test from 'node:test';

import { splitUnescapedAmpersand, texToMarkdown } from '../src/tex';

const markdown = (source: string): string => texToMarkdown(source).markdown;

test('LaTeX tabular splitting respects escaped ampersands', () => {
  assert.deepEqual(splitUnescapedAmpersand('a & b & c'), ['a ', ' b ', ' c']);
  assert.deepEqual(splitUnescapedAmpersand('R\\&D & x'), ['R\\&D ', ' x']);
  assert.deepEqual(splitUnescapedAmpersand('&a'), ['', 'a']);
  assert.deepEqual(splitUnescapedAmpersand(''), ['']);
});

test('a one-line tabular does not swallow content that follows it', () => {
  const out = markdown(
    'Before\n\\begin{tabular}{ll}A & B \\\\ C & D\\end{tabular}\n\nAfter text\n\nMore',
  );
  assert.match(out, /\| A \| B \|/);
  assert.match(out, /\| C \| D \|/);
  assert.match(out, /After text/);
  assert.match(out, /More/);
});

test('the final row is retained when the closing token shares its line', () => {
  const out = markdown('\\begin{tabular}{ll}\nA & B \\\\\nC & D \\end{tabular}\n\nAfter');
  assert.match(out, /\| C \| D \|/);
  assert.match(out, /After/);
});

test('one-line math environments preserve their content and following text', () => {
  const out = markdown('\\begin{equation}x=1\\end{equation}\n\nAfter');
  assert.match(out, /\$\$x=1\$\$/);
  assert.match(out, /After/);
});

test('text after an environment closing token is parsed normally', () => {
  const out = markdown('\\begin{tabular}{l}\nA\n\\end{tabular} trailing words\n');
  assert.match(out, /\| A \|/);
  assert.match(out, /trailing words/);
});

test('unterminated tabular environments retain collected rows', () => {
  const out = markdown('\\begin{tabular}{ll}\nA & B \\\\\nC & D\n');
  assert.match(out, /\| A \| B \|/);
  assert.match(out, /\| C \| D \|/);
});
