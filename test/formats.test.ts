import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';

import { makeNote } from '../src/data';
import {
  htmlToMarkdownText,
  notesToHtmlDocument,
  notesToJson,
  notesToTxt,
  parseJsonNotes,
} from '../src/formats';
import { notesToPdf } from '../src/pdf';
import { parseSpreadsheetBytes, readOds, writeOds } from '../src/tables';
import { parseXls, writeXls } from '../src/xls';

function sampleNote() {
  const note = makeNote(1, 'mint');
  note.title = 'Budget review';
  note.text = 'Quarterly **numbers** are in.\n\nSee [report](https://example.com/report).';
  note.labels = ['finance', 'work'];
  note.pinned = true;
  note.checklist = [
    { id: 'a', text: 'Send invoice', checked: true, indent: 0 },
    { id: 'b', text: 'Chase receipt', checked: false, indent: 1 },
  ];
  return note;
}

describe('ods', () => {
  test('write and read round-trip through the dispatch parser', async () => {
    const bytes = await writeOds([
      {
        name: 'People',
        headers: ['Name', 'Age'],
        rows: [
          ['Ada', 36],
          ['Bob', null],
        ],
      },
      { name: 'Flags', headers: ['On'], rows: [[true]] },
    ]);
    const sheets = await parseSpreadsheetBytes('people.ods', bytes);
    assert.equal(sheets.length, 2);
    assert.deepEqual(sheets[0].rows, [
      ['Name', 'Age'],
      ['Ada', 36],
      ['Bob', null],
    ]);
    assert.deepEqual(sheets[1].rows, [['On'], [true]]);
    assert.deepEqual((await readOds(bytes))[0].rows[1], ['Ada', 36]);
  });
});

describe('xls', () => {
  test('parses the xlwt-generated fixture (strings, numbers, booleans, dates)', async () => {
    const bytes = new Uint8Array(readFileSync(new URL('./fixtures/sample.xls', import.meta.url)));
    const sheets = parseXls(bytes);
    assert.equal(sheets[0].name, 'People');
    assert.deepEqual(sheets[0].rows[0], ['Name', 'Age', 'Joined', null]);
    assert.deepEqual(sheets[0].rows[1], ['Ada', 36, 'yes', null]);
    assert.equal(sheets[0].rows[2][0], 'Bob');
    assert.equal(sheets[0].rows[2][1], 4.5);
    assert.equal(sheets[0].rows[2][2], true);
    const joined = sheets[0].rows[2][3];
    assert.ok(joined instanceof Date);
    assert.equal((joined as Date).toISOString(), '2026-12-07T00:00:00.000Z');
  });

  test('write and read round-trip, and dispatch routes .xls', async () => {
    const when = new Date(Date.UTC(2026, 11, 7, 9, 30));
    const bytes = writeXls([
      { name: 'Data', headers: ['Name', 'Amount', 'When'], rows: [['Ada', 12.5, when]] },
    ]);
    const sheets = await parseSpreadsheetBytes('legacy.xls', bytes);
    assert.equal(sheets[0].name, 'Data');
    assert.equal(sheets[0].rows[1][0], 'Ada');
    assert.equal(sheets[0].rows[1][1], 12.5);
    const read = sheets[0].rows[1][2];
    assert.ok(read instanceof Date);
    assert.equal((read as Date).getTime(), when.getTime());
    assert.deepEqual(parseXls(bytes)[0].rows[0], ['Name', 'Amount', 'When']);
  });
});

describe('portable note formats', () => {
  test('JSON export imports back with structure intact', () => {
    const note = sampleNote();
    const parsed = parseJsonNotes(notesToJson([note]));
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].id, note.id);
    assert.equal(parsed[0].title, 'Budget review');
    assert.match(parsed[0].text, /Quarterly/);
    assert.deepEqual(parsed[0].labels, ['finance', 'work']);
    assert.equal(parsed[0].pinned, true);
    const first = parsed[0];
    assert.ok(first);
    assert.equal(first.checklist?.length, 2);
    assert.equal(first.checklist?.[0]?.checked, true);
    assert.equal(first.checklist?.[1]?.indent, 1);
  });

  test('JSON import accepts a loose array and rejects garbage', () => {
    const parsed = parseJsonNotes('[{"title":"Loose","body":"text"}]');
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].title, 'Loose');
    assert.equal(parsed[0].text, 'text');
    assert.throws(() => parseJsonNotes('not json'), /not valid JSON/);
    assert.throws(() => parseJsonNotes('{"a":1}'), /No notes array/);
  });

  test('HTML export is a standalone document with the note content', () => {
    const html = notesToHtmlDocument([sampleNote()]);
    assert.match(html, /^<!DOCTYPE html>/);
    assert.match(html, /Budget review/);
    assert.match(html, /Send invoice/);
    assert.match(html, /finance/);
  });

  test('plain text export keeps title, checklist state and separators', () => {
    const other = sampleNote();
    other.title = 'Second';
    const text = notesToTxt([sampleNote(), other]);
    assert.match(text, /Budget review/);
    assert.match(text, /---/);
    assert.match(text, /☑ Send invoice/);
    assert.match(text, /☐ Chase receipt/);
  });

  test('HTML import converts headings, lists, links and tables', () => {
    const md = htmlToMarkdownText(
      '<html><head><title>T</title></head><body><h2>Head</h2>' +
        '<p>Some <strong>bold</strong> and <a href="https://example.com/x">a link</a>.</p>' +
        '<ul><li>one</li><li>two</li></ul>' +
        '<table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>' +
        '</body></html>',
    );
    assert.match(md, /## Head/);
    assert.match(md, /\*\*bold\*\*/);
    assert.match(md, /\[a link\]\(https:\/\/example\.com\/x\)/);
    assert.match(md, /- one/);
    assert.match(md, /\| A \| B \|/);
    assert.match(md, /\| 1 \| 2 \|/);
    assert.doesNotMatch(md, /<title>/);
  });
});

describe('pdf export', () => {
  test('produces a valid-header PDF containing the note text', () => {
    const pdf = notesToPdf([sampleNote()]);
    const head = new TextDecoder('latin1').decode(pdf.slice(0, 8));
    assert.match(head, /^%PDF-1\.4/);
    const body = new TextDecoder('latin1').decode(pdf);
    assert.match(body, /Budget review/);
    assert.match(body, /\[x\] Send invoice/);
    assert.match(body, /trailer/);
    assert.throws(() => notesToPdf([]), /nothing to export/);
  });
});

describe('enex interchange', () => {
  test('parses titles, tags, dates, and resources keyed by md5 hash', async () => {
    const { parseEnex } = await import('../src/formats');
    const { md5Hex, bytesToBase64 } = await import('../src/util');
    const png = new TextEncoder().encode('fake-png-bytes');
    const hash = md5Hex(png);
    const enex = `<?xml version="1.0" encoding="UTF-8"?>
<en-export><note><title>Trip &amp; Ideas</title><content><![CDATA[<?xml version="1.0"?><en-note><div>Pack <b>warm</b> socks</div><en-media type="image/png" hash="${hash}"/></en-note>]]></content><created>20240102T030405Z</created><updated>20240103T040506Z</updated><tag>travel</tag><tag>winter</tag><resource><data encoding="base64">${bytesToBase64(png)}</data><mime>image/png</mime><resource-attributes><file-name>socks.png</file-name></resource-attributes></resource></note></en-export>`;
    const notes = parseEnex(enex);
    assert.equal(notes.length, 1);
    assert.equal(notes[0].title, 'Trip & Ideas');
    assert.deepEqual(notes[0].labels, ['travel', 'winter']);
    assert.equal(notes[0].createdAt, Date.parse('2024-01-02T03:04:05Z'));
    assert.equal(notes[0].updatedAt, Date.parse('2024-01-03T04:05:06Z'));
    assert.match(notes[0].text, /Pack \*\*warm\*\* socks/);
    assert.match(notes[0].text, /!\[.*\]\(socks\.png\)|socks\.png/);
    assert.equal(notes[0].attachments?.length, 1);
    assert.equal(notes[0].attachments?.[0].name, 'socks.png');
    assert.equal(notes[0].attachments?.[0].dataBase64, bytesToBase64(png));
  });

  test('builds ENEX that parses back with content and resources', async () => {
    const { notesToEnex, parseEnex } = await import('../src/formats');
    const { md5Hex, bytesToBase64 } = await import('../src/util');
    const notes = [sampleNote()];
    const png = new TextEncoder().encode('imgbytes');
    const resources = new Map([
      [
        notes[0].id,
        [
          {
            name: 'photo.png',
            mime: 'image/png',
            dataBase64: bytesToBase64(png),
            md5: md5Hex(png),
          },
        ],
      ],
    ]);
    const xml = notesToEnex(notes, resources);
    assert.match(xml, /<en-export/);
    assert.match(xml, /<en-media type="image\/png" hash="[0-9a-f]{32}"\/>/);
    const back = parseEnex(xml);
    assert.equal(back.length, 1);
    assert.equal(back[0].title, notes[0].title);
    assert.equal(back[0].attachments?.[0]?.name, 'photo.png');
  });
});
