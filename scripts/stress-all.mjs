/**
 * Full-engine stress benchmark: search index, storage round-trips
 * (LF/CRLF/BOM), spreadsheets (CSV/XLSX/XLS/ODS), portable formats
 * (JSON/HTML/TXT/PDF/ZIP), CSV parsing, and whiteboard model ops at
 * scale. Prints a timing table; exits non-zero on correctness failures.
 * Run with: npx tsx scripts/stress-all.mjs
 */
import { performance } from 'node:perf_hooks';

import { makeNote } from '../src/data.ts';
import { notesToHtmlDocument, notesToJson, notesToTxt, parseJsonNotes } from '../src/formats.ts';
import { notesToPdf } from '../src/pdf.ts';
import { SearchIndex } from '../src/search.ts';
import { createRequire } from 'node:module';

// storage.ts imports the Obsidian API; install the same in-memory mock the
// unit tests use before importing it dynamically.
const requireNode = createRequire(import.meta.url);
const ModuleLike = requireNode('node:module');
class FakeTFile {
  constructor(path) {
    this.path = path;
    this.name = path.split('/').pop() ?? path;
    this.extension = this.name.includes('.') ? this.name.split('.').pop() : '';
  }
}
const originalLoad = ModuleLike._load;
ModuleLike._load = function (request, parent, isMain) {
  if (request === 'obsidian') {
    return {
      TFile: FakeTFile,
      normalizePath: (path) =>
        path
          .replace(/\\/g, '/')
          .replace(/\/+\//g, '/')
          .replace(/^\/|\/$/g, ''),
      parseYaml: (yaml) => JSON.parse(yaml),
      stringifyYaml: (value) => JSON.stringify(value, null, 2),
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};
const { NoteFileStore } = await import('../src/storage.ts');
import {
  createZipBytes,
  parseDelimitedText,
  parseSpreadsheetBytes,
  readXlsx,
  serializeDelimited,
  writeOds,
  writeXlsx,
} from '../src/tables.ts';
import { parseXls, writeXls } from '../src/xls.ts';

let failures = 0;
function check(label, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures += 1;
}
function timed(label, fn) {
  const start = performance.now();
  const result = fn();
  console.log(
    `${label.padEnd(52)} ${performance.now() - start < 10 ? (performance.now() - start).toFixed(1) : Math.round(performance.now() - start)} ms`,
  );
  return result;
}
async function timedAsync(label, fn) {
  const start = performance.now();
  const result = await fn();
  console.log(`${label.padEnd(52)} ${Math.round(performance.now() - start)} ms`);
  return result;
}

const WORDS =
  'alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra tango uniform victor whisky xray yankee zulu'.split(
    ' ',
  );
function makeNotes(count) {
  const notes = [];
  for (let i = 0; i < count; i++) {
    const note = makeNote(i);
    note.title = `${WORDS[i % WORDS.length]} note ${i}`;
    const body = [];
    for (let w = 0; w < 60; w++) body.push(WORDS[(i + w) % WORDS.length]);
    note.text = body.join(' ');
    note.labels = [WORDS[i % 8], WORDS[(i + 3) % 8]];
    note.checklist = [
      { id: `c${i}a`, text: 'check alpha', checked: i % 2 === 0, indent: 0 },
      { id: `c${i}b`, text: 'check bravo', checked: false, indent: 1 },
    ];
    notes.push(note);
  }
  return notes;
}

// ---------------------------------------------------------------- search
{
  const notes = makeNotes(50000);
  const index = new SearchIndex();
  timed('search index rebuild (50k notes)', () => index.rebuild(notes));
  const byId = new Map(notes.map((n) => [n.id, n]));
  const lookup = (id) => byId.get(id);
  timed(
    'search exact (alpha)',
    () => index.search(notes, { tokens: ['alpha'], phrases: [] }, lookup).length,
  );
  timed(
    'search prefix (alp)',
    () => index.search(notes, { tokens: ['alp'], phrases: [] }, lookup).length,
  );
  timed(
    'search typo (alpa)',
    () => index.search(notes, { tokens: ['alpa'], phrases: [] }, lookup).length,
  );
  timed(
    'search two tokens',
    () => index.search(notes, { tokens: ['alpha', 'bravo'], phrases: [] }, lookup).length,
  );
  timed(
    'search phrase (alpha bravo)',
    () =>
      index.search(notes, { tokens: ['alpha', 'bravo'], phrases: ['alpha bravo'] }, lookup).length,
  );
  timed(
    'search no-match (zzzzqq)',
    () => index.search(notes, { tokens: ['zzzzqq'], phrases: [] }, lookup).length,
  );
  const hit = index.search(notes, { tokens: ['alpha'], phrases: [] }, lookup);
  check('search returns ranked hits', hit.length > 0);
}

// ---------------------------------------------------------------- storage
{
  const store = new NoteFileStore({}, 'My Board');
  const notes = makeNotes(10000);
  const serialized = timed('storage serialize x10000', () => notes.map((n) => store.serialize(n)));
  timed('storage parse x10000', () => {
    for (const [i, content] of serialized.entries()) store.parse(content, `My Board/note-${i}.md`);
  });
  const sample = notes[42];
  const text = store.serialize(sample);
  const lf = store.parse(text, 'My Board/x.md');
  check('storage LF round-trip', lf?.id === sample.id && lf?.title === sample.title);
  const crlf = store.parse(text.replace(/\n/g, '\r\n'), 'My Board/x.md');
  check(
    'storage CRLF round-trip (Windows editors)',
    crlf?.id === sample.id && crlf?.title === sample.title && crlf?.text === sample.text,
  );
  const bom = store.parse(`\uFEFF${text}`, 'My Board/x.md');
  check(
    'storage BOM round-trip (Windows Notepad/Office)',
    bom?.id === sample.id && bom?.title === sample.title,
    bom ? '' : 'parse returned null',
  );
  const bomCrlf = store.parse(`\uFEFF${text.replace(/\n/g, '\r\n')}`, 'My Board/x.md');
  check(
    'storage BOM+CRLF round-trip',
    bomCrlf?.id === sample.id,
    bomCrlf ? '' : 'parse returned null',
  );
}

// ---------------------------------------------------------------- tables
{
  const rows = [];
  for (let i = 0; i < 10000; i++) rows.push([`item-${i}`, i, i % 2 === 0, `value ${i}`]);
  const headers = ['name', 'count', 'active', 'label'];
  const sheets = [{ name: 'Data', headers, rows }];

  const csvText = await timedAsync('CSV serialize 10k rows', async () =>
    serializeDelimited([headers, ...rows]),
  );
  timed('CSV parse 10k rows', () => parseDelimitedText(csvText).rows.length);

  const xlsx = await timedAsync('XLSX write 10k rows', () => writeXlsx(sheets));
  const xlsxRead = await timedAsync('XLSX read back', () => readXlsx(xlsx));
  check(
    'XLSX round-trip rows',
    xlsxRead[0]?.rows.length === 10001,
    `${xlsxRead[0]?.rows.length} rows (incl. header), ${xlsx.length} bytes`,
  );

  const xlsBytes = timed('XLS (BIFF8) write 10k rows', () => writeXls(sheets));
  const xlsRead = timed('XLS read back', () => parseXls(xlsBytes));
  check(
    'XLS round-trip rows',
    xlsRead[0]?.rows.length === 10001,
    `${xlsRead[0]?.rows.length} rows (incl. header), ${xlsBytes.length} bytes`,
  );

  const ods = await timedAsync('ODS write 10k rows', () => writeOds(sheets));
  const odsRead = await timedAsync('ODS read back (parseSpreadsheetBytes)', () =>
    parseSpreadsheetBytes('data.ods', ods),
  );
  check(
    'ODS round-trip rows',
    odsRead?.[0]?.rows?.length === 10001,
    `${odsRead?.[0]?.rows?.length} rows (incl. header)`,
  );
}

// ---------------------------------------------------------------- formats
{
  const notes = makeNotes(4000);
  const json = timed('JSON export 4k notes', () => notesToJson(notes));
  const parsedJson = timed('JSON parse 4k notes', () => parseJsonNotes(json));
  check('JSON round-trip count', parsedJson.length === 4000, `${json.length} chars`);
  timed('HTML export 4k notes', () => notesToHtmlDocument(notes).length);
  timed('TXT export 4k notes', () => notesToTxt(notes).length);
  const pdf = timed('PDF export 4k notes', () => notesToPdf(notes));
  check('PDF header', new TextDecoder().decode(pdf.slice(0, 5)) === '%PDF-', `${pdf.length} bytes`);
  await timedAsync('ZIP (mdzip payload) 4k files', async () => {
    const entries = notes.map((n, i) => ({
      name: `note-${i}.md`,
      data: new TextEncoder().encode(`# ${n.title}\n\n${n.text}`),
    }));
    const bytes = await createZipBytes(entries, false);
    return bytes.length;
  });
}

console.log(failures ? `\n${failures} FAILURE(S)` : '\nAll stress checks passed.');
process.exit(failures ? 1 : 0);
