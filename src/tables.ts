/**
 * @fileoverview Spreadsheet & table engine for My Board.
 *
 * Pure TypeScript with no Obsidian or DOM dependencies (other than the
 * standard `DecompressionStream` used to inflate real-world .xlsx files),
 * so the whole surface — CSV/TSV parsing, Markdown tables, and
 * XLSX/ODS/XLS reading and writing — is unit-testable in Node and runs
 * identically on macOS
 * and Android WebViews.
 *
 * XLSX is a ZIP of XML parts. The writer emits stored (uncompressed)
 * entries with inline strings, which every spreadsheet application reads;
 * the reader reads both stored and deflated entries, shared strings,
 * inline strings, booleans, numbers and Excel serial dates.
 */

import type { Note } from './types';

/** One spreadsheet cell value. */
export type CellValue = string | number | boolean | Date | null | undefined;

/** One worksheet: a name and every row, header row included. */
export interface SheetTable {
  name: string;
  /** Every row in the sheet, including a possible header row at index 0. */
  rows: CellValue[][];
}

/** One worksheet prepared for export: a name, headers and body rows. */
export interface ExportSheet {
  name: string;
  headers: string[];
  rows: CellValue[][];
}

// ---------------------------------------------------------------------------
// Small shared helpers
// ---------------------------------------------------------------------------

/** Formats a cell value as display text (dates use ISO date and time). */
export function formatCell(value: CellValue): string {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? '' : formatDateCell(value);
  }
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return String(value);
    return String(parseFloat(value.toPrecision(12)));
  }
  return String(value);
}

function formatDateCell(date: Date): string {
  const iso = date.toISOString();
  return iso.endsWith('T00:00:00.000Z')
    ? iso.slice(0, 10)
    : `${iso.slice(0, 10)} ${iso.slice(11, 16)}`;
}

/** Numeric interpretation of a cell for sorting/alignment; null for non-numeric cells. */
export function numericCellValue(value: CellValue): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (value instanceof Date) return value.getTime();
  if (typeof value !== 'string') return null;
  const cleaned = value.trim().replace(/[$€£¥,%\s]/g, '');
  if (!cleaned) return null;
  const num = Number(cleaned);
  return Number.isFinite(num) ? num : null;
}

/** Compares two cell values for sorting (numbers and dates numerically). */
export function compareCells(a: CellValue, b: CellValue): number {
  const aEmpty = a === null || a === undefined || a === '';
  const bEmpty = b === null || b === undefined || b === '';
  if (aEmpty && bEmpty) return 0;
  if (aEmpty) return 1;
  if (bEmpty) return -1;
  if (a instanceof Date && b instanceof Date) return a.getTime() - b.getTime();
  const aNum = numericCellValue(a);
  const bNum = numericCellValue(b);
  if (aNum !== null && bNum !== null) return aNum < bNum ? -1 : aNum > bNum ? 1 : 0;
  if (typeof a === 'boolean' && typeof b === 'boolean') return a === b ? 0 : a ? 1 : -1;
  return formatCell(a).localeCompare(formatCell(b), undefined, {
    numeric: true,
    sensitivity: 'base',
  });
}

/** Column width in cells (never 0), padding ragged rows with empties. */
export function tableWidth(rows: CellValue[][]): number {
  return rows.reduce((max, row) => Math.max(max, row.length), 0);
}

/** Returns the row padded with empty cells to the given width. */
export function padRow(row: CellValue[], width: number): CellValue[] {
  if (row.length >= width) return row.slice(0, width);
  return [...row, ...Array<null>(width - row.length).fill(null)];
}

/** Splits sheet rows into header labels and body rows. */
export function splitHeader(
  rows: CellValue[][],
  hasHeader: boolean,
): { headers: string[]; body: CellValue[][]; width: number } {
  const width = tableWidth(rows);
  if (!width) return { headers: [], body: [], width: 0 };
  if (hasHeader && rows.length) {
    const headers = padRow(rows[0], width).map((cell, index) => {
      const text = formatCell(cell).trim();
      return text || `Column ${index + 1}`;
    });
    return { headers, body: rows.slice(1).map((row) => padRow(row, width)), width };
  }
  return {
    headers: Array.from({ length: width }, (_, index) => `Column ${index + 1}`),
    body: rows.map((row) => padRow(row, width)),
    width,
  };
}

/** Returns true when the file name or MIME type denotes a supported spreadsheet. */
export function isSpreadsheetName(name: string, mime = ''): boolean {
  const lower = name.toLowerCase();
  if (/\.(csv|tsv|xlsx|xls|ods)$/.test(lower)) return true;
  return /spreadsheet|ms-excel|comma-separated|text\/csv/.test(mime.toLowerCase());
}

/** Returns the lowercase extension of a spreadsheet name, or empty. */
export function spreadsheetExtension(name: string): string {
  const match = /\.([a-z0-9]+)$/i.exec(name.trim());
  return match ? match[1].toLowerCase() : '';
}

// ---------------------------------------------------------------------------
// CSV / TSV
// ---------------------------------------------------------------------------

/** Parses delimited text (CSV/TSV) honoring quotes and embedded newlines. */
export function parseDelimited(text: string, delimiter = ','): string[][] {
  const input = text.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let fieldStarted = false;
  let i = 0;

  const endField = () => {
    row.push(field);
    field = '';
    fieldStarted = false;
  };
  const endRow = () => {
    endField();
    const isBlank = row.length === 1 && row[0] === '' && !fieldStarted;
    if (!isBlank || rows.length) {
      if (!(isBlank && rows.length === 0)) rows.push(row);
    }
    row = [];
  };

  while (i < input.length) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i += 2;
        } else {
          inQuotes = false;
          i += 1;
        }
      } else {
        field += ch;
        i += 1;
      }
      continue;
    }
    if (ch === '"' && field === '' && !fieldStarted) {
      inQuotes = true;
      fieldStarted = true;
      i += 1;
    } else if (ch === delimiter) {
      endField();
      i += 1;
    } else if (ch === '\r') {
      if (input[i + 1] === '\n') i += 1;
      endRow();
      i += 1;
    } else if (ch === '\n') {
      endRow();
      i += 1;
    } else {
      field += ch;
      fieldStarted = true;
      i += 1;
    }
  }
  if (inQuotes || fieldStarted || field !== '' || row.length) {
    // A final line without a trailing newline (or an unterminated quote,
    // accepted here as spreadsheet apps accept it).
    endField();
    if (row.length > 1 || row[0] !== '') rows.push(row);
  }
  // Drop trailing fully-blank rows produced by a final newline.
  while (rows.length && rows[rows.length - 1].every((cell) => cell === '')) {
    rows.pop();
  }
  return rows;
}

const DELIMITER_CANDIDATES = [',', ';', '\t', '|'] as const;

/** Detects the delimiter of delimited text from its first lines. */
export function sniffDelimiter(text: string): string {
  const sample = text.replace(/^\uFEFF/, '').slice(0, 16384);
  let best = ',';
  let bestScore = 0;
  for (const candidate of DELIMITER_CANDIDATES) {
    const rows = parseDelimited(sample, candidate);
    const counts = new Map<number, number>();
    for (const row of rows) counts.set(row.length, (counts.get(row.length) ?? 0) + 1);
    let modeCols = 1;
    let modeRows = 0;
    for (const [cols, count] of counts) {
      if (cols > 1 && count > modeRows) {
        modeCols = cols;
        modeRows = count;
      }
    }
    const score = modeRows > 1 ? modeCols * modeRows : 0;
    if (score > bestScore) {
      bestScore = score;
      best = candidate;
    }
  }
  return best;
}

/** Serializes rows as delimited text, quoting fields where required. */
export function serializeDelimited(rows: CellValue[][], delimiter = ','): string {
  const escape = (value: CellValue): string => {
    const text = formatCell(value);
    return text.includes(delimiter) ||
      text.includes('"') ||
      text.includes('\n') ||
      text.includes('\r')
      ? `"${text.replace(/"/g, '""')}"`
      : text;
  };
  return rows.map((row) => row.map(escape).join(delimiter)).join('\r\n') + '\r\n';
}

/** Sniffs the delimiter and parses delimited text with it. */
export function parseDelimitedText(text: string): { delimiter: string; rows: CellValue[][] } {
  const delimiter = sniffDelimiter(text);
  return { delimiter, rows: parseDelimited(text, delimiter) };
}

// ---------------------------------------------------------------------------
// Markdown tables
// ---------------------------------------------------------------------------

function escapeMarkdownCell(value: CellValue, maxLength = 160): string {
  let text = formatCell(value).replace(/\r\n?/g, '\n');
  if (text.length > maxLength) text = `${text.slice(0, maxLength)}…`;
  return text.replace(/\|/g, '\\|').replace(/\n/g, '<br>');
}

/** Limits and alignment overrides for Markdown table generation. */
export interface MarkdownTableOptions {
  maxRows?: number;
  maxCols?: number;
  maxCellLength?: number;
  alignments?: Array<'left' | 'right' | 'center'>;
}

/** Detect right-alignment for columns whose body cells are all numeric. */
export function detectAlignments(headers: string[], body: CellValue[][]): Array<'left' | 'right'> {
  return headers.map((_, col) => {
    let numeric = 0;
    let seen = 0;
    for (const row of body) {
      const cell = row[col];
      if (cell === null || cell === undefined || cell === '') continue;
      seen += 1;
      if (numericCellValue(cell) !== null) numeric += 1;
    }
    return seen > 0 && numeric === seen ? 'right' : 'left';
  });
}

/** Renders headers and body rows as a Markdown table. */
export function rowsToMarkdownTable(
  headers: string[],
  body: CellValue[][],
  options: MarkdownTableOptions = {},
): string {
  const width = Math.max(headers.length, tableWidth(body));
  if (!width) return '';
  const maxCols = Math.max(1, options.maxCols ?? width);
  const cols = Math.min(width, maxCols);
  const maxRows = Math.max(0, options.maxRows ?? body.length);
  const head = headers.slice(0, cols);
  while (head.length < cols) head.push(`Column ${head.length + 1}`);
  const alignments =
    options.alignments ??
    detectAlignments(
      head,
      body.slice(0, maxRows).map((r) => r.slice(0, cols)),
    );
  const separator = head.map((_, index) =>
    alignments[index] === 'right' ? '---:' : alignments[index] === 'center' ? ':---:' : '---',
  );
  const lines = [
    `| ${head.map((h) => escapeMarkdownCell(h, options.maxCellLength)).join(' | ')} |`,
    `| ${separator.join(' | ')} |`,
  ];
  for (const row of body.slice(0, maxRows)) {
    const cells = padRow(row, cols).map((cell) => escapeMarkdownCell(cell, options.maxCellLength));
    lines.push(`| ${cells.join(' | ')} |`);
  }
  return lines.join('\n');
}

/** Generates an empty editable Markdown table with placeholder headers. */
export function emptyMarkdownTable(cols: number, bodyRows: number, hasHeader = true): string {
  const safeCols = Math.max(1, Math.min(20, Math.floor(cols) || 1));
  const safeRows = Math.max(0, Math.min(100, Math.floor(bodyRows) || 0));
  const headers = Array.from({ length: safeCols }, (_, i) => `Column ${i + 1}`);
  const body: CellValue[][] = Array.from({ length: safeRows }, () =>
    Array<null>(safeCols).fill(null),
  );
  return hasHeader
    ? rowsToMarkdownTable(headers, body)
    : rowsToMarkdownTable(
        headers.map((_, i) => `Column ${i + 1}`),
        [[...headers], ...body],
      );
}

function splitMarkdownRow(line: string): string[] {
  const cells: string[] = [];
  let current = '';
  const trimmed = line.trim();
  const body = trimmed.startsWith('|') ? trimmed.slice(1) : trimmed;
  const endTrimmed = body.endsWith('|') && !body.endsWith('\\|') ? body.slice(0, -1) : body;
  for (let i = 0; i < endTrimmed.length; i += 1) {
    const ch = endTrimmed[i];
    if (ch === '\\' && endTrimmed[i + 1] === '|') {
      current += '|';
      i += 1;
    } else if (ch === '|') {
      cells.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells.map((cell) => cell.replace(/<br\s*\/?>/gi, '\n'));
}

function isSeparatorRow(line: string): boolean {
  if (!line.includes('-')) return false;
  const cells = splitMarkdownRow(line);
  return cells.length > 0 && cells.every((cell) => /^:?-{2,}:?$/.test(cell.trim()));
}

/** Parse the first Markdown table found in a block of text, if any. */
export function parseMarkdownTable(text: string): { headers: string[]; rows: string[][] } | null {
  const lines = text.split(/\r\n|\r|\n/);
  for (let i = 0; i + 1 < lines.length; i += 1) {
    if (!lines[i].includes('|') || !isSeparatorRow(lines[i + 1])) continue;
    const headers = splitMarkdownRow(lines[i]);
    const rows: string[][] = [];
    for (let j = i + 2; j < lines.length; j += 1) {
      if (!lines[j].trim() || !lines[j].includes('|')) break;
      rows.push(splitMarkdownRow(lines[j]));
    }
    return { headers, rows };
  }
  return null;
}

// ---------------------------------------------------------------------------
// ZIP container (stored writer, stored + deflated reader)
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** Computes the CRC-32 checksum used by ZIP entries. */
export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) {
    crc = CRC_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8');

/** One file inside a ZIP archive. */
export interface ZipEntry {
  name: string;
  data: Uint8Array;
}

async function deflateRaw(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as BlobPart])
    .stream()
    .pipeThrough(new CompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Resource budgets for untrusted archives (see unzipEntries). */
export const MAX_ZIP_COMPRESSED_BYTES = 256 * 1024 * 1024;
export const MAX_ZIP_ENTRIES = 50000;

/**
 * Reads a picked archive file into memory only after its compressed size
 * passes the budget — a huge compressed input must not allocate first.
 */
export async function readArchiveFileBytes(file: {
  size: number;
  arrayBuffer(): Promise<ArrayBuffer>;
}): Promise<Uint8Array> {
  // Lower bound on low-core-count (typically mobile) devices, where the
  // compressed buffer plus decompressed entries share a smaller budget.
  const cores = typeof navigator === 'undefined' ? 8 : (navigator.hardwareConcurrency ?? 8);
  const cap = cores <= 4 ? MAX_ZIP_COMPRESSED_BYTES / 4 : MAX_ZIP_COMPRESSED_BYTES;
  if (file.size > cap) {
    throw new Error('This archive is too large to import safely.');
  }
  return new Uint8Array(await file.arrayBuffer());
}
export const MAX_ZIP_ENTRY_BYTES = 256 * 1024 * 1024;
export const MAX_ZIP_TOTAL_BYTES = 512 * 1024 * 1024;
const MAX_ZIP_COMPRESSION_RATIO = 1000;
const MAX_ZIP_RATIO_MIN_BYTES = 64 * 1024 * 1024;

async function inflateRaw(data: Uint8Array, maxBytes: number): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('This device cannot inflate compressed spreadsheet files.');
  }
  const stream = new Blob([data as BlobPart])
    .stream()
    .pipeThrough(new DecompressionStream('deflate-raw'));
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new Error('This archive expands beyond the maximum allowed size.');
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

/**
 * Rejects archive entry names that could escape their extraction folder:
 * absolute paths, drive qualifiers, and `..` segments (with either slash
 * direction treated as a separator).
 */
function assertSafeZipEntryName(name: string): void {
  const unified = name.replace(/\\/g, '/');
  const segments = unified.split('/');
  if (
    unified.startsWith('/') ||
    /^[a-zA-Z]:/.test(unified) ||
    segments.some((segment) => segment === '..')
  ) {
    throw new Error('This archive contains an unsafe file path.');
  }
}

/** Builds a ZIP archive from name/bytes entries. */
export async function createZipBytes(entries: ZipEntry[], compress = false): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  const push = (bytes: Uint8Array) => {
    parts.push(bytes);
    offset += bytes.length;
  };

  for (const entry of entries) {
    const nameBytes = textEncoder.encode(entry.name);
    const method = compress ? 8 : 0;
    const stored = compress ? await deflateRaw(entry.data) : entry.data;
    const crc = crc32(entry.data);
    const localOffset = offset;

    const local = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true);
    lv.setUint16(8, method, true);
    lv.setUint16(10, 0, true);
    lv.setUint16(12, 0x21, true); // 1980-01-01
    lv.setUint32(14, crc, true);
    lv.setUint32(18, stored.length, true);
    lv.setUint32(22, entry.data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    local.set(nameBytes, 30);
    push(local);
    push(stored);

    const head = new Uint8Array(46 + nameBytes.length);
    const hv = new DataView(head.buffer);
    hv.setUint32(0, 0x02014b50, true);
    hv.setUint16(4, 20, true);
    hv.setUint16(6, 20, true);
    hv.setUint16(8, 0x0800, true);
    hv.setUint16(10, method, true);
    hv.setUint16(12, 0, true);
    hv.setUint16(14, 0x21, true);
    hv.setUint32(16, crc, true);
    hv.setUint32(20, stored.length, true);
    hv.setUint32(24, entry.data.length, true);
    hv.setUint16(28, nameBytes.length, true);
    hv.setUint32(42, localOffset, true);
    head.set(nameBytes, 46);
    central.push(head);
  }
  const centralStart = offset;
  for (const part of central) push(part);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, offset - centralStart, true);
  ev.setUint32(16, centralStart, true);
  push(end);

  const out = new Uint8Array(offset);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** Reads a ZIP archive into a name → bytes map. */
export async function unzipEntries(bytes: Uint8Array): Promise<Map<string, Uint8Array>> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // Find the End Of Central Directory record by scanning backwards.
  let eocd = -1;
  const min = Math.max(0, bytes.length - 22 - 65536);
  for (let i = bytes.length - 22; i >= min; i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('This spreadsheet file is not a valid .xlsx archive.');
  const count = view.getUint16(eocd + 10, true);
  if (count > MAX_ZIP_ENTRIES) {
    throw new Error('This archive contains too many files.');
  }
  let cursor = view.getUint32(eocd + 16, true);

  const out = new Map<string, Uint8Array>();
  let totalBytes = 0;
  for (let n = 0; n < count; n += 1) {
    if (cursor + 46 > bytes.length || view.getUint32(cursor, true) !== 0x02014b50) {
      throw new Error('This spreadsheet file is damaged.');
    }
    const method = view.getUint16(cursor + 10, true);
    const expectedCrc = view.getUint32(cursor + 16, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const localOffset = view.getUint32(cursor + 42, true);
    if (cursor + 46 + nameLen > bytes.length) {
      throw new Error('This spreadsheet file is damaged.');
    }
    const name = textDecoder.decode(bytes.subarray(cursor + 46, cursor + 46 + nameLen));
    assertSafeZipEntryName(name);
    // Declared-size budgets are enforced before any decompression work.
    if (
      uncompressedSize > MAX_ZIP_ENTRY_BYTES ||
      totalBytes + uncompressedSize > MAX_ZIP_TOTAL_BYTES
    ) {
      throw new Error('This archive expands beyond the maximum allowed size.');
    }
    if (
      compressedSize > 0 &&
      uncompressedSize > MAX_ZIP_RATIO_MIN_BYTES &&
      uncompressedSize > compressedSize * MAX_ZIP_COMPRESSION_RATIO
    ) {
      throw new Error('This archive expands beyond the maximum allowed size.');
    }

    if (localOffset + 30 > bytes.length || view.getUint32(localOffset, true) !== 0x04034b50) {
      throw new Error('This spreadsheet file is damaged.');
    }
    const localNameLen = view.getUint16(localOffset + 26, true);
    const localExtraLen = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    if (dataStart + compressedSize > bytes.length) {
      throw new Error('This spreadsheet file is damaged.');
    }
    const compressed = bytes.subarray(dataStart, dataStart + compressedSize);
    let data: Uint8Array;
    if (method === 0) {
      data = new Uint8Array(compressed);
    } else if (method === 8) {
      data = await inflateRaw(
        new Uint8Array(compressed),
        Math.min(MAX_ZIP_ENTRY_BYTES, MAX_ZIP_TOTAL_BYTES - totalBytes),
      );
    } else {
      throw new Error(`Unsupported compression in spreadsheet file (method ${method}).`);
    }
    if (data.byteLength !== uncompressedSize) {
      throw new Error('This spreadsheet file is damaged.');
    }
    if (crc32(data) !== expectedCrc) {
      throw new Error('This spreadsheet file is damaged.');
    }
    const normalizedName = name.replace(/\\/g, '/');
    if (out.has(normalizedName)) {
      throw new Error('This archive contains duplicate file paths.');
    }
    totalBytes += data.byteLength;
    out.set(normalizedName, data);
    cursor += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Minimal XML parser (spreadsheet parts only)
// ---------------------------------------------------------------------------

/** One node of the minimal XML tree used for spreadsheet and Word parts. */
export interface XmlNode {
  tag: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  text: string;
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_: string, hex: string) =>
      String.fromCodePoint(parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_: string, dec: string) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/** Parses XML text into a minimal element tree. */
export function parseXml(xml: string): XmlNode {
  const root: XmlNode = { tag: '#root', attrs: {}, children: [], text: '' };
  const stack: XmlNode[] = [root];
  let i = 0;
  const top = () => stack[stack.length - 1];
  while (i < xml.length) {
    const lt = xml.indexOf('<', i);
    if (lt < 0) {
      top().text += decodeXmlEntities(xml.slice(i));
      break;
    }
    if (lt > i) top().text += decodeXmlEntities(xml.slice(i, lt));
    if (xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt + 4);
      i = end < 0 ? xml.length : end + 3;
      continue;
    }
    if (xml.startsWith('<![CDATA[', lt)) {
      const end = xml.indexOf(']]>', lt + 9);
      top().text += end < 0 ? xml.slice(lt + 9) : xml.slice(lt + 9, end);
      i = end < 0 ? xml.length : end + 3;
      continue;
    }
    if (xml.startsWith('<?', lt) || xml.startsWith('<!', lt)) {
      const end = xml.indexOf('>', lt);
      i = end < 0 ? xml.length : end + 1;
      continue;
    }
    const gt = xml.indexOf('>', lt);
    if (gt < 0) break;
    const inside = xml.slice(lt + 1, gt);
    if (inside.startsWith('/')) {
      if (stack.length > 1) stack.pop();
      i = gt + 1;
      continue;
    }
    const selfClosing = inside.endsWith('/');
    const body = selfClosing ? inside.slice(0, -1) : inside;
    const spaceAt = body.search(/\s/);
    const tag = (spaceAt < 0 ? body : body.slice(0, spaceAt)).trim();
    const attrSource = spaceAt < 0 ? '' : body.slice(spaceAt + 1);
    const attrs: Record<string, string> = {};
    const attrRe = /([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
    let match: RegExpExecArray | null;
    while ((match = attrRe.exec(attrSource)) !== null) {
      attrs[match[1]] = decodeXmlEntities(match[2] ?? match[3] ?? '');
    }
    const node: XmlNode = { tag, attrs, children: [], text: '' };
    top().children.push(node);
    if (!selfClosing) stack.push(node);
    i = gt + 1;
  }
  return root;
}

/** Returns the local (prefix-free) tag name of an XML node. */
export function localTag(node: XmlNode): string {
  const colon = node.tag.indexOf(':');
  return colon >= 0 ? node.tag.slice(colon + 1) : node.tag;
}

/** Collects descendant elements with the given local tag name. */
export function findAll(node: XmlNode, name: string, out: XmlNode[] = []): XmlNode[] {
  for (const child of node.children) {
    if (localTag(child) === name) out.push(child);
    findAll(child, name, out);
  }
  return out;
}

/** Returns the first direct child element with the given local tag name. */
export function firstChild(node: XmlNode, name: string): XmlNode | undefined {
  return node.children.find((child) => localTag(child) === name);
}

/** Returns the concatenated text content of an XML node and its descendants. */
export function deepText(node: XmlNode): string {
  let text = node.text;
  for (const child of node.children) {
    // Phonetic guides (<rPh>) are not cell content.
    if (localTag(child) === 'rPh') continue;
    text += deepText(child);
  }
  return text;
}

/** Returns an XML attribute value by local name, or undefined. */
export function attrValue(node: XmlNode, name: string): string | undefined {
  if (node.attrs[name] !== undefined) return node.attrs[name];
  for (const key of Object.keys(node.attrs)) {
    if (key.endsWith(`:${name}`)) return node.attrs[key];
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// XLSX reading
// ---------------------------------------------------------------------------

function columnIndexFromRef(ref: string): number {
  let index = 0;
  for (const ch of ref) {
    if (ch >= 'A' && ch <= 'Z') index = index * 26 + (ch.charCodeAt(0) - 64);
    else if (ch >= 'a' && ch <= 'z') index = index * 26 + (ch.charCodeAt(0) - 96);
    else break;
  }
  return index - 1;
}

function columnLetters(index: number): string {
  let letters = '';
  let n = index + 1;
  while (n > 0) {
    const rem = (n - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return letters;
}

const EXCEL_EPOCH_1900 = Date.UTC(1899, 11, 30);
const EXCEL_EPOCH_1904 = Date.UTC(1904, 0, 1);

function serialToDate(serial: number, date1904: boolean): Date {
  const base = date1904 ? EXCEL_EPOCH_1904 : EXCEL_EPOCH_1900;
  return new Date(base + Math.round(serial * 86400000));
}

function dateToSerial(date: Date): number {
  return (date.getTime() - EXCEL_EPOCH_1900) / 86400000;
}

const BUILTIN_DATE_FORMATS = new Set([
  14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47, 50, 57,
]);

/** Returns true when a number format id denotes a date or time format. */
export function isDateFormat(formatId: number, custom: Map<number, string>): boolean {
  if (BUILTIN_DATE_FORMATS.has(formatId)) return true;
  const code = custom.get(formatId);
  if (!code) return false;
  const lowered = code.toLowerCase();
  return (
    /yyyy|yy|dd|hh/.test(lowered) ||
    (/mm/.test(lowered) && /[:/w]/.test(lowered) && !/0\.00%/.test(lowered))
  );
}

/** Reads every sheet of an .xlsx workbook. */
export async function readXlsx(bytes: Uint8Array): Promise<SheetTable[]> {
  const entries = await unzipEntries(bytes);
  const workbookBytes = entries.get('xl/workbook.xml');
  if (!workbookBytes) throw new Error('This .xlsx file has no workbook.');
  const workbook = parseXml(textDecoder.decode(workbookBytes));

  const date1904 = findAll(workbook, 'workbookPr').some(
    (node) => attrValue(node, 'date1904') === '1' || attrValue(node, 'date1904') === 'true',
  );

  const rels = new Map<string, string>();
  const relsBytes = entries.get('xl/_rels/workbook.xml.rels');
  if (relsBytes) {
    const relsRoot = parseXml(textDecoder.decode(relsBytes));
    for (const rel of findAll(relsRoot, 'Relationship')) {
      const id = attrValue(rel, 'Id');
      const target = attrValue(rel, 'Target');
      if (id && target) rels.set(id, target);
    }
  }

  const sharedStrings: string[] = [];
  const sharedBytes = entries.get('xl/sharedStrings.xml');
  if (sharedBytes) {
    const sharedRoot = parseXml(textDecoder.decode(sharedBytes));
    for (const si of sharedRoot.children.flatMap((child) =>
      localTag(child) === 'sst' ? child.children.filter((c) => localTag(c) === 'si') : [],
    )) {
      sharedStrings.push(deepText(si));
    }
    if (!sharedStrings.length) {
      for (const si of findAll(sharedRoot, 'si')) sharedStrings.push(deepText(si));
    }
  }

  const customFormats = new Map<number, string>();
  const styleDateFlags: boolean[] = [];
  const stylesBytes = entries.get('xl/styles.xml');
  if (stylesBytes) {
    const stylesRoot = parseXml(textDecoder.decode(stylesBytes));
    for (const fmt of findAll(stylesRoot, 'numFmt')) {
      const id = Number(attrValue(fmt, 'numFmtId'));
      const code = attrValue(fmt, 'formatCode');
      if (Number.isFinite(id) && code) customFormats.set(id, code);
    }
    const cellXfs = findAll(stylesRoot, 'cellXfs')[0];
    if (cellXfs) {
      for (const xf of cellXfs.children.filter((c) => localTag(c) === 'xf')) {
        const formatId = Number(attrValue(xf, 'numFmtId') ?? 0);
        styleDateFlags.push(isDateFormat(formatId, customFormats));
      }
    }
  }

  const sheets: SheetTable[] = [];
  const sheetNodes = findAll(workbook, 'sheet');
  for (const sheetNode of sheetNodes) {
    const name = attrValue(sheetNode, 'name') ?? `Sheet ${sheets.length + 1}`;
    const relId = attrValue(sheetNode, 'id');
    let target = relId ? rels.get(relId) : undefined;
    if (!target) target = `worksheets/sheet${sheets.length + 1}.xml`;
    const normalized = target.startsWith('/')
      ? target.slice(1)
      : target.startsWith('xl/')
        ? target
        : `xl/${target}`;
    const sheetBytes = entries.get(normalized);
    if (!sheetBytes) continue;
    sheets.push(
      parseSheetXml(textDecoder.decode(sheetBytes), name, sharedStrings, styleDateFlags, date1904),
    );
  }
  if (!sheets.length) throw new Error('No readable sheets were found in this .xlsx file.');
  return sheets;
}

function parseSheetXml(
  xml: string,
  name: string,
  sharedStrings: string[],
  styleDateFlags: boolean[],
  date1904: boolean,
): SheetTable {
  const root = parseXml(xml);
  const sheetData = findAll(root, 'sheetData')[0];
  const rows: CellValue[][] = [];
  if (!sheetData) return { name, rows };

  for (const rowNode of sheetData.children.filter((c) => localTag(c) === 'row')) {
    const rowAttr = Number(attrValue(rowNode, 'r'));
    const rowIndex = Number.isFinite(rowAttr) && rowAttr > 0 ? rowAttr - 1 : rows.length;
    while (rows.length <= rowIndex) rows.push([]);
    const outRow = rows[rowIndex];
    let nextCol = 0;
    for (const cell of rowNode.children.filter((c) => localTag(c) === 'c')) {
      const ref = attrValue(cell, 'r') ?? '';
      const colIndex = ref ? columnIndexFromRef(ref) : nextCol;
      nextCol = colIndex + 1;
      while (outRow.length <= colIndex) outRow.push(null);
      const type = attrValue(cell, 't') ?? 'n';
      const styleIndex = Number(attrValue(cell, 's') ?? -1);
      const isDate = styleDateFlags[styleIndex] ?? false;
      const valueNode = firstChild(cell, 'v');
      const raw = valueNode ? deepText(valueNode) : '';
      let value: CellValue = null;
      if (type === 's') {
        value = sharedStrings[Number(raw)] ?? '';
      } else if (type === 'inlineStr') {
        const isNode = firstChild(cell, 'is');
        value = isNode ? deepText(isNode) : '';
      } else if (type === 'str') {
        value = raw;
      } else if (type === 'b') {
        value = raw === '1' || raw.toLowerCase() === 'true';
      } else if (type === 'e') {
        value = null;
      } else if (raw.trim() !== '') {
        const num = Number(raw);
        value = Number.isFinite(num) ? (isDate ? serialToDate(num, date1904) : num) : raw;
      }
      outRow[colIndex] = value;
    }
  }

  const width = tableWidth(rows);
  return { name, rows: rows.map((row) => padRow(row, width)) };
}

// ---------------------------------------------------------------------------
// XLSX writing
// ---------------------------------------------------------------------------

/** Escapes text for safe inclusion in XML markup. */
export function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function sanitizeCellText(text: string): string {
  // XML 1.0 forbids most control characters; tabs/newlines are legal.
  const cc = String.fromCharCode;
  const pattern = new RegExp(
    `[${cc(0)}-${cc(8)}${cc(11)}${cc(12)}${cc(14)}-${cc(31)}\uFFFE\uFFFF]`,
    'g',
  );
  return text.replace(pattern, ' ');
}

/** Returns a valid, unique worksheet name derived from the input. */
export function sanitizeSheetName(name: string, taken: Set<string>): string {
  let cleaned =
    name
      .replace(/[\\/?*[\]:]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 31) || 'Sheet';
  let candidate = cleaned;
  let suffix = 2;
  while (taken.has(candidate.toLowerCase())) {
    const tail = ` ${suffix}`;
    candidate = cleaned.slice(0, 31 - tail.length) + tail;
    suffix += 1;
  }
  taken.add(candidate.toLowerCase());
  return candidate;
}

function sheetXml(sheet: ExportSheet): string {
  const width = Math.max(sheet.headers.length, tableWidth(sheet.rows));
  const allRows: CellValue[][] = [sheet.headers, ...sheet.rows];
  const widths: number[] = Array.from({ length: width }, () => 10);
  for (const row of allRows) {
    row.forEach((cell, index) => {
      const len = formatCell(cell).length;
      if (len + 2 > widths[index]) widths[index] = Math.min(48, len + 2);
    });
  }

  const lines: string[] = [];
  lines.push('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>');
  lines.push(
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
      'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">',
  );
  lines.push(
    `<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" ` +
      `activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A2" ` +
      `sqref="A2"/></sheetView></sheetViews>`,
  );
  if (width) {
    const cols = widths
      .map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`)
      .join('');
    lines.push(`<cols>${cols}</cols>`);
  }
  lines.push('<sheetData>');
  allRows.forEach((row, rowIndex) => {
    const rowNum = rowIndex + 1;
    const cells: string[] = [];
    row.forEach((cell, colIndex) => {
      if (cell === null || cell === undefined || cell === '') return;
      const ref = `${columnLetters(colIndex)}${rowNum}`;
      if (cell instanceof Date) {
        const serial = dateToSerial(cell);
        const midnight = Math.abs(serial - Math.round(serial)) < 1e-9;
        cells.push(`<c r="${ref}" s="${midnight ? '2' : '1'}"><v>${serial}</v></c>`);
      } else if (typeof cell === 'number') {
        if (!Number.isFinite(cell)) return;
        cells.push(`<c r="${ref}"><v>${cell}</v></c>`);
      } else if (typeof cell === 'boolean') {
        cells.push(`<c r="${ref}" t="b"><v>${cell ? 1 : 0}</v></c>`);
      } else {
        const text = sanitizeCellText(String(cell));
        const preserve = /^\s|\s$/.test(text) ? ' xml:space="preserve"' : '';
        cells.push(`<c r="${ref}" t="inlineStr"><is><t${preserve}>${escapeXml(text)}</t></is></c>`);
      }
    });
    lines.push(
      cells.length ? `<row r="${rowNum}">${cells.join('')}</row>` : `<row r="${rowNum}"/>`,
    );
  });
  lines.push('</sheetData>');
  if (allRows.length > 1 && width) {
    lines.push(`<autoFilter ref="A1:${columnLetters(width - 1)}${allRows.length}"/>`);
  }
  lines.push('</worksheet>');
  return lines.join('');
}

/** Writes sheets as .xlsx bytes with typed cells. */
export async function writeXlsx(sheets: ExportSheet[]): Promise<Uint8Array> {
  if (!sheets.length) throw new Error('There is nothing to export.');
  const taken = new Set<string>();
  const names = sheets.map((sheet) => sanitizeSheetName(sheet.name, taken));
  const sheetParts = sheets.map((sheet, index) => sheetXml({ ...sheet, name: names[index] }));

  const contentTypes = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
    '<Default Extension="rels" ' +
      'ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
    '<Default Extension="xml" ContentType="application/xml"/>',
    '<Override PartName="/xl/workbook.xml" ' +
      'ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>',
    '<Override PartName="/xl/styles.xml" ' +
      'ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>',
    ...sheetParts.map(
      (_, i) =>
        `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ` +
        `ContentType="application/vnd.openxmlformats-officedocument.` +
        `spreadsheetml.worksheet+xml"/>`,
    ),
    '</Types>',
  ].join('');

  const rootRels = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
    '<Relationship Id="rId1" ' +
      'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" ' +
      'Target="xl/workbook.xml"/>',
    '</Relationships>',
  ].join('');

  const workbook = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
      'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>',
    ...names.map(
      (name, i) => `<sheet name="${escapeXml(name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`,
    ),
    '</sheets></workbook>',
  ].join('');

  const workbookRels = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
    ...sheetParts.map(
      (_, i) =>
        `<Relationship Id="rId${i + 1}" ` +
        `Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" ` +
        `Target="worksheets/sheet${i + 1}.xml"/>`,
    ),
    `<Relationship Id="rId${sheetParts.length + 1}" ` +
      `Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" ` +
      `Target="styles.xml"/>`,
    '</Relationships>',
  ].join('');

  const styles = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">',
    '<numFmts count="2"><numFmt numFmtId="164" formatCode="yyyy-mm-dd"/><numFmt numFmtId="165" ' +
      'formatCode="yyyy-mm-dd hh:mm"/></numFmts>',
    '<fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>',
    '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill ' +
      'patternType="gray125"/></fill></fills>',
    '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>',
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>',
    '<cellXfs count="3">',
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>',
    '<xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>',
    '<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>',
    '</cellXfs>',
    '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>',
    '</styleSheet>',
  ].join('');

  const entries: ZipEntry[] = [
    { name: '[Content_Types].xml', data: textEncoder.encode(contentTypes) },
    { name: '_rels/.rels', data: textEncoder.encode(rootRels) },
    { name: 'xl/workbook.xml', data: textEncoder.encode(workbook) },
    { name: 'xl/_rels/workbook.xml.rels', data: textEncoder.encode(workbookRels) },
    { name: 'xl/styles.xml', data: textEncoder.encode(styles) },
    ...sheetParts.map((xml, i) => ({
      name: `xl/worksheets/sheet${i + 1}.xml`,
      data: textEncoder.encode(xml),
    })),
  ];
  return createZipBytes(entries, false);
}

// ---------------------------------------------------------------------------
// ODS (OpenDocument Spreadsheet) reading & writing
// ---------------------------------------------------------------------------

/** Reads every table of an .ods spreadsheet. */
export async function readOds(bytes: Uint8Array): Promise<SheetTable[]> {
  const entries = await unzipEntries(bytes);
  const contentBytes = entries.get('content.xml');
  if (!contentBytes) throw new Error('This .ods file has no content.xml (not a spreadsheet?).');
  const root = parseXml(textDecoder.decode(contentBytes));
  const tables = findAll(root, 'table').filter((node) => node.attrs['table:name'] !== undefined);
  if (!tables.length) throw new Error('No sheets were found in this .ods file.');

  return tables.map((table, tableIndex) => {
    const rows: CellValue[][] = [];
    const cellValue = (cell: XmlNode): CellValue => {
      const valueType = attrValue(cell, 'value-type') ?? '';
      const rawValue = attrValue(cell, 'value');
      const dateValue = attrValue(cell, 'date-value');
      const boolValue = attrValue(cell, 'boolean-value');
      const text = firstChild(cell, 'p') ? deepText(cell).trim() : '';
      if (valueType === 'float' && rawValue !== undefined) {
        const num = Number(rawValue);
        return Number.isFinite(num) ? num : text;
      }
      if (valueType === 'date' && dateValue) {
        const ms = Date.parse(dateValue);
        return Number.isFinite(ms) ? new Date(ms) : text;
      }
      if (valueType === 'boolean') return boolValue === 'true';
      return text || null;
    };
    for (const rowNode of table.children.filter((c) => localTag(c) === 'table-row')) {
      const rowRepeat = Math.min(
        5000,
        Math.max(1, Number(attrValue(rowNode, 'number-rows-repeated') ?? 1) || 1),
      );
      const row: CellValue[] = [];
      for (const cell of rowNode.children) {
        const tag = localTag(cell);
        if (tag !== 'table-cell' && tag !== 'covered-table-cell') continue;
        const colRepeat = Math.min(
          1000,
          Math.max(1, Number(attrValue(cell, 'number-columns-repeated') ?? 1) || 1),
        );
        const value = cellValue(cell);
        for (let i = 0; i < colRepeat; i += 1) row.push(value);
      }
      if (rowRepeat > 1 && row.every((cell) => cell === null || cell === '')) {
        break; // trailing repeated empties
      }
      for (let i = 0; i < rowRepeat; i += 1) rows.push([...row]);
      if (rows.length > 10000) break;
    }
    while (rows.length && rows[rows.length - 1].every((cell) => cell === null || cell === ''))
      rows.pop();
    const width = tableWidth(rows);
    return {
      name: table.attrs['table:name'] || `Sheet${tableIndex + 1}`,
      rows: rows.map((row) => padRow(row, width)),
    };
  });
}

/** Writes sheets as .ods bytes. */
export async function writeOds(sheetsInput: ExportSheet[]): Promise<Uint8Array> {
  if (!sheetsInput.length) throw new Error('There is nothing to export.');
  const taken = new Set<string>();
  const tablesXml = sheetsInput
    .map((sheet) => {
      const name = sanitizeSheetName(sheet.name, taken);
      const allRows: CellValue[][] = [sheet.headers, ...sheet.rows];
      const rowsXml = allRows
        .map((row) => {
          const cells = row
            .map((cell) => {
              if (cell === null || cell === undefined || cell === '') {
                return '<table:table-cell/>';
              }
              if (cell instanceof Date) {
                const iso = cell.toISOString();
                return (
                  `<table:table-cell office:value-type="date" office:date-value="${iso}">` +
                  `<text:p>${escapeXml(formatCell(cell))}</text:p></table:table-cell>`
                );
              }
              if (typeof cell === 'number') {
                return (
                  `<table:table-cell office:value-type="float" office:value="${cell}">` +
                  `<text:p>${escapeXml(formatCell(cell))}</text:p></table:table-cell>`
                );
              }
              if (typeof cell === 'boolean') {
                return (
                  `<table:table-cell office:value-type="boolean" office:boolean-value="${cell}">` +
                  `<text:p>${cell ? 'TRUE' : 'FALSE'}</text:p></table:table-cell>`
                );
              }
              return (
                `<table:table-cell office:value-type="string">` +
                `<text:p>${escapeXml(sanitizeCellText(String(cell)))}</text:p></table:table-cell>`
              );
            })
            .join('');
          return `<table:table-row>${cells}</table:table-row>`;
        })
        .join('');
      return `<table:table table:name="${escapeXml(name)}">${rowsXml}</table:table>`;
    })
    .join('');

  const contentXml =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" ` +
    `xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" ` +
    `xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" office:version="1.2">` +
    `<office:body><office:spreadsheet>` +
    `${tablesXml}</office:spreadsheet></office:body></office:document-content>`;

  const stylesXml =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<office:document-styles xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" ` +
    `office:version="1.2"><office:styles/></office:document-styles>`;

  const manifestXml =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" ` +
    `manifest:version="1.2">` +
    `<manifest:file-entry manifest:full-path="/" ` +
    `manifest:media-type="application/vnd.oasis.opendocument.spreadsheet"/>` +
    `<manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/>` +
    `<manifest:file-entry manifest:full-path="styles.xml" manifest:media-type="text/xml"/>` +
    `</manifest:manifest>`;

  // ODF requires "mimetype" as the first entry, stored uncompressed —
  // createZipBytes with compress=false stores everything, so order suffices.
  return createZipBytes(
    [
      {
        name: 'mimetype',
        data: encoderAlias.encode('application/vnd.oasis.opendocument.spreadsheet'),
      },
      { name: 'content.xml', data: encoderAlias.encode(contentXml) },
      { name: 'styles.xml', data: encoderAlias.encode(stylesXml) },
      { name: 'META-INF/manifest.xml', data: encoderAlias.encode(manifestXml) },
    ],
    false,
  );
}
const encoderAlias = new TextEncoder();

// ---------------------------------------------------------------------------
// Dispatch: bytes + filename -> sheets
// ---------------------------------------------------------------------------

/** Detects a spreadsheet format from its name and parses it. */
export async function parseSpreadsheetBytes(
  name: string,
  bytes: Uint8Array,
): Promise<SheetTable[]> {
  const ext = spreadsheetExtension(name);
  if (ext === 'xlsx') return readXlsx(bytes);
  if (ext === 'ods') return readOds(bytes);
  if (ext === 'xls') {
    // Loaded lazily: xls.ts imports helpers from this module.
    const { parseXls } = await import('./xls');
    return parseXls(bytes);
  }
  if (ext === 'csv' || ext === 'tsv' || ext === 'txt' || ext === '') {
    const text = new TextDecoder('utf-8').decode(bytes).replace(/^\uFEFF/, '');
    const sheetName = name.replace(/\.[^.]+$/, '') || 'Sheet1';
    if (ext === 'tsv') {
      return [{ name: sheetName, rows: parseDelimited(text, '\t') }];
    }
    const { rows } = parseDelimitedText(text);
    return [{ name: sheetName, rows }];
  }
  throw new Error('Only .csv, .tsv, .xlsx, .xls and .ods spreadsheets are supported.');
}

// ---------------------------------------------------------------------------
// Notes <-> spreadsheet export
// ---------------------------------------------------------------------------

/** Column headers of the notes-to-spreadsheet export. */
export const NOTES_EXPORT_HEADERS = [
  'Title',
  'Text',
  'Labels',
  'Pinned',
  'Archived',
  'Color',
  'Reminder',
  'Created',
  'Updated',
  'Checklist',
  'Attachments',
  'Note ID',
  'Keep ID',
] as const;

/** Flattens notes into spreadsheet headers and rows for export. */
export function notesToExportRows(notes: Note[]): { headers: string[]; rows: CellValue[][] } {
  const rows = notes.map((note) => [
    note.title,
    note.text,
    note.labels.join(', '),
    note.pinned ? 'Yes' : 'No',
    note.archived ? 'Yes' : 'No',
    note.color,
    note.reminderAt ?? '',
    new Date(note.createdAt).toISOString(),
    new Date(note.updatedAt).toISOString(),
    note.checklist
      .map((item) => `${item.checked ? '[x]' : '[ ]'} ${'  '.repeat(item.indent)}${item.text}`)
      .join('\n'),
    note.attachments.map((item) => item.name).join('\n'),
    note.id,
    note.keepId ?? '',
  ]);
  return { headers: [...NOTES_EXPORT_HEADERS], rows };
}

/** Build the Markdown body for a table imported as a single note. */
export function sheetToNoteMarkdown(
  sheet: SheetTable,
  options: { hasHeader?: boolean; maxRows?: number; maxCols?: number; sourceName?: string } = {},
): { markdown: string; totalRows: number; totalCols: number; shownRows: number } {
  const hasHeader = options.hasHeader ?? true;
  const { headers, body, width } = splitHeader(sheet.rows, hasHeader);
  const maxRows = options.maxRows ?? 500;
  const maxCols = options.maxCols ?? 26;
  const shownBody = body.slice(0, maxRows);
  const table = rowsToMarkdownTable(headers, shownBody, { maxCols });
  const lines: string[] = [];
  if (options.sourceName) lines.push(`_Imported from ${options.sourceName}_`, '');
  lines.push(table);
  if (body.length > maxRows || width > maxCols) {
    lines.push(
      '',
      `_Showing ${shownBody.length} of ${body.length} ` +
        `rows${width > maxCols ? ` and ${maxCols} of ${width} columns` : ''}. The complete file ` +
        `is ` +
        `attached to this note._`,
    );
  }
  return {
    markdown: lines.join('\n'),
    totalRows: body.length,
    totalCols: width,
    shownRows: shownBody.length,
  };
}
