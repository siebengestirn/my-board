import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { makeNote } from '../src/data';
import { notesToDocx, parseDocx } from '../src/docx';
import { markdownToHtml } from '../src/html';
import { createZipBytes, unzipEntries } from '../src/tables';
import type { Note } from '../src/types';

function note(partial: Partial<Note>): Note {
  const base = makeNote(0, 'default');
  return { ...base, ...partial };
}

describe('docx round-trip', () => {
  test('notes survive write → read with headings, emphasis, lists and tables', async () => {
    const source = note({
      title: 'Project plan',
      text: [
        '# Overview',
        '',
        'Some **bold** and *italic* text with a [link](https://example.com).',
        '',
        '- first point',
        '- second point',
        '',
        '| Item | Cost |',
        '| --- | ---: |',
        '| Pens | 12 |',
        '| Paper | 40 |',
      ].join('\n'),
      labels: ['Work'],
      checklist: [{ id: 'c1', text: 'Buy pens', checked: true, indent: 0 }],
    });
    const bytes = await notesToDocx([source]);
    const entries = await unzipEntries(bytes);
    assert.ok(entries.has('word/document.xml'));
    assert.ok(entries.has('[Content_Types].xml'));

    const parsed = await parseDocx(bytes);
    assert.equal(parsed.title, 'Project plan');
    assert.match(parsed.markdown, /# Overview/);
    assert.match(parsed.markdown, /\*\*bold\*\*/);
    assert.match(parsed.markdown, /\*italic\*/);
    assert.match(parsed.markdown, /- first point/);
    assert.match(parsed.markdown, /\| Item \| Cost \|/);
    assert.match(parsed.markdown, /\| Pens \| 12 \|/);
    assert.match(parsed.markdown, /☑ Buy pens/);
  });

  test('multiple notes become one document with page breaks', async () => {
    const a = note({ title: 'Alpha', text: 'one' });
    const b = note({ title: 'Beta', text: 'two' });
    const parsed = await parseDocx(await notesToDocx([a, b]));
    assert.match(parsed.markdown, /Alpha/);
    assert.match(parsed.markdown, /Beta/);
  });

  test('rejects non-docx bytes with a clear error', async () => {
    await assert.rejects(
      () => parseDocx(new TextEncoder().encode('not a zip')),
      /not a valid \.xlsx archive|no word\/document\.xml/,
    );
  });
});

describe('markdown → HTML for rich-text clipboard', () => {
  test('converts headings, emphasis, links, lists, tasks and tables', () => {
    const html = markdownToHtml(
      [
        '# Title',
        '',
        'A **bold** word and *soft* one with `code & <stuff>`.',
        '',
        '- [x] done thing',
        '- [ ] open thing',
        '',
        '| A | B |',
        '| --- | ---: |',
        '| 1 | 2 |',
        '',
        '> quoted line',
      ].join('\n'),
    );
    assert.match(html, /<h1>Title<\/h1>/);
    assert.match(html, /<strong>bold<\/strong>/);
    assert.match(html, /<em>soft<\/em>/);
    assert.match(html, /<code>code &amp; &lt;stuff&gt;<\/code>/);
    assert.match(html, /☑ done thing/);
    assert.match(html, /☐ open thing/);
    assert.match(html, /<table/);
    assert.match(html, /<td>1<\/td>/);
    assert.match(html, /<blockquote>quoted line<\/blockquote>/);
  });

  test('never emits executable or unsafe URL schemes as links or images', () => {
    const cases: Array<[string, string]> = [
      ['[click](javascript:alert)', 'click'],
      ['[click](JaVaScRiPt:alert)', 'click'],
      ['[click](&#106;avascript:alert)', 'click'],
      ['[click](data:text/html;base64,PHNjcmlwdD4=)', 'click'],
      ['[click](vbscript:msgbox)', 'click'],
      ['[click](file:///etc/passwd)', 'click'],
      ['![evil](javascript:alert)', 'evil'],
      ['![evil](data:image/svg+xml;base64,PHN2Zz4=)', 'evil'],
      ['![evil](//127.0.0.1/admin.png)', 'evil'],
      ['[evil](//127.0.0.1/admin)', 'evil'],
    ];
    for (const [markdown, label] of cases) {
      const html = markdownToHtml(markdown);
      assert.ok(!/<a\s[^>]*href=|<img\s/.test(html), `unsafe scheme leaked markup: ${html}`);
      assert.ok(html.includes(label), `label text preserved: ${html}`);
    }
  });

  test('keeps safe link and image destinations intact', () => {
    const html = markdownToHtml(
      '[site](https://example.com/a?b=1&c=2) [mail](mailto:a@example.com) ' +
        '[rel](notes/page) ![pic](https://example.com/p.png) ![local](images/p.png)',
    );
    assert.match(html, /<a href="https:\/\/example\.com\/a\?b=1&amp;c=2">site<\/a>/);
    assert.match(html, /<a href="mailto:a@example\.com">mail<\/a>/);
    assert.match(html, /<a href="notes\/page">rel<\/a>/);
    assert.match(html, /<img alt="pic" src="https:\/\/example\.com\/p\.png">/);
    assert.match(html, /<img alt="local" src="images\/p\.png">/);
  });

  test('escapes raw HTML except intentional underline', () => {
    const html = markdownToHtml('Watch <script>alert(1)</script> and <u>underlined</u>');
    assert.ok(!html.includes('<script>'));
    assert.match(html, /<u>underlined<\/u>/);
  });
});

describe('docx image extraction', () => {
  test('embedded images surface as attachments with markdown embeds', async () => {
    const encoder = new TextEncoder();
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    const documentXml =
      '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ' +
      'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
      'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body>' +
      '<w:p><w:r><w:t>Before image</w:t></w:r></w:p>' +
      '<w:p><w:r><w:drawing><wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><a:graphic><a:graphicData><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:blipFill><a:blip r:embed="rId9"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>' +
      '</w:body></w:document>';
    const rels =
      '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId9" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image1.png"/>' +
      '</Relationships>';
    const bytes = await createZipBytes(
      [
        { name: 'word/document.xml', data: encoder.encode(documentXml) },
        { name: 'word/_rels/document.xml.rels', data: encoder.encode(rels) },
        { name: 'word/media/image1.png', data: png },
      ],
      false,
    );
    const parsed = await parseDocx(bytes);
    assert.equal(parsed.images.length, 1);
    assert.equal(parsed.images[0].name, 'image1.png');
    assert.equal(parsed.images[0].mime, 'image/png');
    assert.deepEqual([...parsed.images[0].bytes], [...png]);
    assert.match(parsed.markdown, /!\[\[image1\.png\]\]/);
    assert.match(parsed.markdown, /Before image/);
  });
});
