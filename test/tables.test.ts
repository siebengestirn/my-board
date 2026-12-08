import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { makeNote } from '../src/data';
import {
  createZipBytes,
  emptyMarkdownTable,
  notesToExportRows,
  parseDelimited,
  parseMarkdownTable,
  parseSpreadsheetBytes,
  readXlsx,
  rowsToMarkdownTable,
  sniffDelimiter,
  unzipEntries,
  writeXlsx,
} from '../src/tables';

describe('delimited text', () => {
  test('parses quoted fields, escaped quotes and embedded newlines', () => {
    const rows = parseDelimited('name,note\n"Ada ""A""","line one\nline two"\nBob,plain\n');
    assert.deepEqual(rows, [
      ['name', 'note'],
      ['Ada "A"', 'line one\nline two'],
      ['Bob', 'plain'],
    ]);
  });

  test('handles CRLF, a BOM and a ragged final row', () => {
    const rows = parseDelimited('\uFEFFa,b,c\r\n1,2\r\n3,4,5,6');
    assert.deepEqual(rows, [
      ['a', 'b', 'c'],
      ['1', '2'],
      ['3', '4', '5', '6'],
    ]);
  });

  test('sniffs semicolon and tab dialects', () => {
    assert.equal(sniffDelimiter('a;b;c\n1;2;3\n4;5;6'), ';');
    assert.equal(sniffDelimiter('a\tb\tc\n1\t2\t3\n4\t5\t6'), '\t');
    assert.equal(sniffDelimiter('a,b,c\n1,2,3'), ',');
  });
});

describe('markdown tables', () => {
  test('round-trips headers, pipes, breaks and numeric alignment', () => {
    const md = rowsToMarkdownTable(
      ['Name', 'Score'],
      [
        ['a|b', 12],
        ['two\nlines', 3.5],
      ],
    );
    assert.match(md, /---:\s*\|\s*$/m);
    const parsed = parseMarkdownTable(md);
    assert.deepEqual(parsed?.headers, ['Name', 'Score']);
    assert.equal(parsed?.rows[0][0], 'a|b');
    assert.equal(parsed?.rows[1][0], 'two\nlines');
  });

  test('generates an empty editable table', () => {
    assert.match(emptyMarkdownTable(3, 2), /\| Column 1 \| Column 2 \| Column 3 \|/);
    assert.match(emptyMarkdownTable(2, 1, false), /\| Column 1 \| Column 2 \|/);
  });
});

describe('xlsx', () => {
  test('write and read round-trip strings, numbers, booleans and dates', async () => {
    const when = new Date(Date.UTC(2026, 11, 7, 9, 30));
    const bytes = await writeXlsx([
      {
        name: 'People',
        headers: ['Name', 'Age', 'Active', 'Joined'],
        rows: [
          ['Ada', 36, true, when],
          ['Bob <b>& co</b>', 4, false, null],
        ],
      },
      { name: 'Empty-ish', headers: ['A'], rows: [] },
    ]);
    const sheets = await readXlsx(bytes);
    assert.equal(sheets.length, 2);
    assert.deepEqual(sheets[0].rows[0], ['Name', 'Age', 'Active', 'Joined']);
    assert.equal(sheets[0].rows[1][0], 'Ada');
    assert.equal(sheets[0].rows[1][1], 36);
    assert.equal(sheets[0].rows[1][2], true);
    const joined = sheets[0].rows[1][3];
    assert.ok(joined instanceof Date);
    assert.equal((joined as Date).getTime(), when.getTime());
    assert.equal(sheets[0].rows[2][0], 'Bob <b>& co</b>');
    assert.equal(sheets[1].name, 'Empty-ish');
  });

  test('reads a deflated archive (what Excel itself writes)', async () => {
    const stored = await writeXlsx([{ name: 'Data', headers: ['A', 'B'], rows: [['one', 2]] }]);
    const entries = await unzipEntries(stored);
    const rezipped = await createZipBytes(
      [...entries.entries()].map(([name, data]) => ({ name, data })),
      true,
    );
    const sheets = await readXlsx(rezipped);
    assert.equal(sheets[0].rows[1][0], 'one');
    assert.equal(sheets[0].rows[1][1], 2);
  });

  test('rejects unsafe entry paths and over-budget declared sizes', async () => {
    const traversal = await createZipBytes([
      { name: '../evil.txt', data: new TextEncoder().encode('x') },
    ]);
    await assert.rejects(() => unzipEntries(traversal), /unsafe file path/);

    const absolute = await createZipBytes([
      { name: '/etc/passwd', data: new TextEncoder().encode('x') },
    ]);
    await assert.rejects(() => unzipEntries(absolute), /unsafe file path/);

    // Inflate the declared uncompressed size in the central directory:
    // the budget must trip on the declaration, before decompression.
    const zip = await createZipBytes([{ name: 'big.bin', data: new Uint8Array(1024) }], true);
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    const centralAt = [...zip].findIndex(
      (_, i) =>
        i + 4 <= zip.length &&
        zip[i] === 0x50 &&
        zip[i + 1] === 0x4b &&
        zip[i + 2] === 0x01 &&
        zip[i + 3] === 0x02,
    );
    assert.ok(centralAt > 0, 'central directory found');
    view.setUint32(centralAt + 24, 300 * 1024 * 1024, true);
    await assert.rejects(() => unzipEntries(zip), /maximum allowed size/);

    // Entry-count budget via the EOCD count fields.
    const many = await createZipBytes([{ name: 'a.txt', data: new TextEncoder().encode('x') }]);
    const manyView = new DataView(many.buffer, many.byteOffset, many.byteLength);
    const eocd = many.length - 22;
    manyView.setUint16(eocd + 8, 50001, true);
    manyView.setUint16(eocd + 10, 50001, true);
    await assert.rejects(() => unzipEntries(many), /too many files/);
  });
});

test('rejects CRC mismatches, duplicate paths, and truncated central directories', async () => {
  const good = await createZipBytes([{ name: 'a.txt', data: new TextEncoder().encode('hello') }]);

  const corrupted = new Uint8Array(good);
  corrupted[30 + 'a.txt'.length] ^= 0xff; // first payload byte
  await assert.rejects(() => unzipEntries(corrupted), /damaged/);

  const duplicates = await createZipBytes([
    { name: 'same.txt', data: new TextEncoder().encode('one') },
    { name: 'same.txt', data: new TextEncoder().encode('two') },
  ]);
  await assert.rejects(() => unzipEntries(duplicates), /duplicate/);

  const truncated = new Uint8Array(good);
  const truncatedView = new DataView(truncated.buffer, truncated.byteOffset, truncated.byteLength);
  const eocd = truncated.length - 22;
  truncatedView.setUint16(eocd + 8, 2, true);
  truncatedView.setUint16(eocd + 10, 2, true);
  await assert.rejects(() => unzipEntries(truncated), /damaged/);
});

describe('spreadsheet dispatch and notes export', () => {
  test('parses csv bytes by extension', async () => {
    const sheets = await parseSpreadsheetBytes(
      'scores.csv',
      new TextEncoder().encode('name,score\nAda,10\n'),
    );
    assert.equal(sheets[0].name, 'scores');
    assert.deepEqual(sheets[0].rows[1], ['Ada', '10']);
  });

  test('exports notes as spreadsheet rows', () => {
    const note = makeNote(1, 'mint');
    note.title = 'Groceries';
    note.text = 'Milk';
    note.labels = ['Shopping'];
    note.checklist.push({ id: 'c1', text: 'Eggs', checked: true, indent: 0 });
    const { headers, rows } = notesToExportRows([note]);
    assert.equal(headers[0], 'Title');
    assert.equal(rows[0][0], 'Groceries');
    assert.equal(rows[0][2], 'Shopping');
    assert.match(String(rows[0][9]), /\[x\] Eggs/);
  });
});
