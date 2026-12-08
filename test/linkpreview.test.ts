import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { extractMetaContent, extractUrls, urlHost } from '../src/linkpreview';

describe('extractUrls', () => {
  test('extracts bare URLs in order and de-duplicates', () => {
    assert.deepEqual(
      extractUrls(
        'see https://example.com/a and http://foo.bar/b plus https://example.com/a again',
      ),
      ['https://example.com/a', 'http://foo.bar/b'],
    );
  });

  test('keeps balanced parentheses inside the URL path', () => {
    assert.deepEqual(extractUrls('wiki https://en.wikipedia.org/wiki/Obsidian_(software) end'), [
      'https://en.wikipedia.org/wiki/Obsidian_(software)',
    ]);
  });

  test('trims unbalanced closing parens and sentence punctuation', () => {
    assert.deepEqual(
      extractUrls('(see https://example.com/docs). And [x](https://github.com/a/b).'),
      ['https://example.com/docs', 'https://github.com/a/b'],
    );
    assert.deepEqual(extractUrls('wow https://example.com/x!'), ['https://example.com/x']);
  });

  test('ignores wikilinks and returns empty for plain text', () => {
    assert.deepEqual(extractUrls('a [[wikilink]] and plain text'), []);
    assert.deepEqual(extractUrls(''), []);
  });

  test('urlHost strips scheme and www prefix', () => {
    assert.equal(urlHost('https://www.example.com/path?q=1'), 'example.com');
    assert.equal(urlHost('not a url'), '');
  });
});

describe('extractMetaContent (bounded scanner)', () => {
  test('reads property/name in either order, quoted or unquoted', () => {
    assert.equal(
      extractMetaContent('<meta property="og:title" content="Hello &amp; Co">', 'og:title'),
      'Hello & Co',
    );
    assert.equal(
      extractMetaContent("<meta content='Single' name='og:title'>", 'og:title'),
      'Single',
    );
    assert.equal(
      extractMetaContent('<meta property=og:image content=https://x.test/p.png>', 'og:image'),
      'https://x.test/p.png',
    );
    assert.equal(
      extractMetaContent('<META PROPERTY="OG:TITLE" CONTENT="Upper">', 'og:title'),
      'Upper',
    );
  });

  test('ignores meta tags inside comments', () => {
    const html =
      '<!-- <meta property="og:title" content="Decoy"> -->' +
      '<meta property="og:title" content="Real">';
    assert.equal(extractMetaContent(html, 'og:title'), 'Real');
  });

  test('hostile incomplete tags complete in bounded time', () => {
    const hostile = '<meta '.repeat(20000) + '<meta property="og:title" content="Late">';
    const startedAt = performance.now();
    const result = extractMetaContent(hostile, 'og:title');
    const elapsed = performance.now() - startedAt;
    assert.equal(result, 'Late');
    assert.ok(elapsed < 1000, `scanner took ${elapsed.toFixed(1)}ms on hostile input`);
  });
});
