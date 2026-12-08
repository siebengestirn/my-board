/**
 * @fileoverview Legacy Excel (.xls / BIFF8 inside an OLE2 compound file) reader & writer.
 *
 * .xls is the pre-XML Excel format finance teams still exchange. Reading
 * reads the shared string table, numbers, RK-encoded numbers, booleans,
 * cached formula results and Excel serial dates. Writing produces a
 * minimal but valid BIFF8 workbook (verified readable by xlrd) with
 * numbers, strings, booleans and real Excel dates. Both directions are
 * dependency-free, like the rest of the spreadsheet engine.
 */

import { isDateFormat, type CellValue, type ExportSheet, type SheetTable } from './tables';

const ENDOFCHAIN = 0xfffffffe;
const FREESECT = 0xffffffff;

function u16(bytes: Uint8Array, offset: number): number {
  return bytes[offset] | (bytes[offset + 1] << 8);
}
function u32(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset] |
      (bytes[offset + 1] << 8) |
      (bytes[offset + 2] << 16) |
      (bytes[offset + 3] << 24)) >>>
    0
  );
}
function putU16(out: number[], value: number): void {
  out.push(value & 0xff, (value >> 8) & 0xff);
}
// ---------------------------------------------------------------------------
// OLE2 / Compound File Binary reader
// ---------------------------------------------------------------------------

interface CfbEntry {
  name: string;
  type: number;
  startSector: number;
  size: number;
}

function readCfb(bytes: Uint8Array): Map<string, Uint8Array> {
  const signature = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
  if (bytes.length < 512 || signature.some((byte, i) => bytes[i] !== byte)) {
    throw new Error('This .xls file is not an OLE2 compound document.');
  }
  const sectorSize = 1 << u16(bytes, 30);
  const miniSectorSize = 1 << u16(bytes, 32);
  const miniCutoff = u32(bytes, 56);
  const sectorAt = (id: number): Uint8Array =>
    bytes.subarray((id + 1) * sectorSize, (id + 2) * sectorSize);

  // DIFAT: header entries first, then the DIFAT chain.
  const difat: number[] = [];
  for (let i = 0; i < 109; i += 1) {
    const id = u32(bytes, 76 + i * 4);
    if (id !== FREESECT) difat.push(id);
  }
  let difatSector = u32(bytes, 68);
  let guard = 0;
  while (difatSector !== ENDOFCHAIN && difatSector !== FREESECT && guard < 64) {
    guard += 1;
    const sector = sectorAt(difatSector);
    const perSector = sectorSize / 4 - 1;
    for (let i = 0; i < perSector; i += 1) {
      const id = u32(sector, i * 4);
      if (id !== FREESECT) difat.push(id);
    }
    difatSector = u32(sector, perSector * 4);
  }

  const fat: number[] = [];
  for (const fatSectorId of difat) {
    const sector = sectorAt(fatSectorId);
    for (let i = 0; i < sectorSize / 4; i += 1) fat.push(u32(sector, i * 4));
  }

  const readFatChain = (start: number): Uint8Array => {
    const parts: Uint8Array[] = [];
    let current = start;
    let hops = 0;
    while (current !== ENDOFCHAIN && current !== FREESECT && hops < 100000) {
      hops += 1;
      parts.push(sectorAt(current));
      current = fat[current] ?? ENDOFCHAIN;
    }
    const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
    let at = 0;
    for (const part of parts) {
      out.set(part, at);
      at += part.length;
    }
    return out;
  };

  const firstDirSector = u32(bytes, 48);
  const dirBytes = readFatChain(firstDirSector);
  const entries: CfbEntry[] = [];
  for (let offset = 0; offset + 128 <= dirBytes.length; offset += 128) {
    const nameLen = u16(dirBytes, offset + 64);
    if (nameLen < 2) continue;
    let name = '';
    for (let i = 0; i < nameLen - 2; i += 2) {
      name += String.fromCharCode(u16(dirBytes, offset + i));
    }
    entries.push({
      name,
      type: dirBytes[offset + 66],
      startSector: u32(dirBytes, offset + 116),
      size: u32(dirBytes, offset + 120),
    });
  }
  const root = entries.find((entry) => entry.type === 5);
  const miniStream = root
    ? readFatChain(root.startSector).subarray(0, root.size || undefined)
    : new Uint8Array(0);

  const miniFat: number[] = [];
  let miniFatSector = u32(bytes, 60);
  guard = 0;
  while (miniFatSector !== ENDOFCHAIN && miniFatSector !== FREESECT && guard < 64) {
    guard += 1;
    const sector = sectorAt(miniFatSector);
    for (let i = 0; i < sectorSize / 4; i += 1) miniFat.push(u32(sector, i * 4));
    miniFatSector = fat[miniFatSector] ?? ENDOFCHAIN;
  }

  const readMiniChain = (start: number): Uint8Array => {
    const parts: Uint8Array[] = [];
    let current = start;
    let hops = 0;
    while (current !== ENDOFCHAIN && current !== FREESECT && hops < 100000) {
      hops += 1;
      parts.push(miniStream.subarray(current * miniSectorSize, (current + 1) * miniSectorSize));
      current = miniFat[current] ?? ENDOFCHAIN;
    }
    const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
    let at = 0;
    for (const part of parts) {
      out.set(part, at);
      at += part.length;
    }
    return out;
  };

  const streams = new Map<string, Uint8Array>();
  for (const entry of entries) {
    if (entry.type !== 2) continue;
    const data =
      entry.size < miniCutoff
        ? readMiniChain(entry.startSector).subarray(0, entry.size)
        : readFatChain(entry.startSector).subarray(0, entry.size);
    streams.set(entry.name.toLocaleLowerCase(), data);
  }
  return streams;
}

// ---------------------------------------------------------------------------
// BIFF8 reader
// ---------------------------------------------------------------------------

const REC = {
  BOF: 0x0809,
  EOF: 0x000a,
  CODEPAGE: 0x0042,
  FORMAT: 0x041e,
  XF: [0x00e0, 0x00e1],
  BOUNDSHEET: 0x0085,
  SST: 0x00fc,
  CONTINUE: 0x003c,
  LABELSST: 0x00fd,
  LABEL: 0x0204,
  NUMBER: 0x0203,
  RK: 0x027e,
  MULRK: 0x00bd,
  BOOLERR: 0x0205,
  FORMULA: 0x0006,
  STRING: 0x0207,
} as const;

/** Segment-aware reader over SST + CONTINUE records. */
class SegmentReader {
  private segment: Uint8Array;
  private pos = 0;
  private unicode = false;
  private started = false;

  constructor(
    first: Uint8Array,
    private readonly rest: Uint8Array[],
  ) {
    this.segment = first;
  }

  private advance(): boolean {
    const next = this.rest.shift();
    if (!next) return false;
    this.segment = next;
    this.pos = 0;
    // First byte of a continuation segment is the character-encoding flag.
    this.unicode = (this.segment[0] & 1) === 1;
    this.pos = 1;
    this.started = true;
    return true;
  }

  private ensure(count: number): boolean {
    while (this.pos + count > this.segment.length) {
      if (!this.advance()) return false;
    }
    return true;
  }

  u8(): number {
    if (!this.ensure(1)) return 0;
    return this.segment[this.pos++];
  }

  u16(): number {
    if (!this.ensure(2)) return 0;
    const value = u16(this.segment, this.pos);
    this.pos += 2;
    return value;
  }

  u32(): number {
    if (!this.ensure(4)) return 0;
    const value = u32(this.segment, this.pos);
    this.pos += 4;
    return value;
  }

  skip(count: number): void {
    let remaining = count;
    while (remaining > 0) {
      const available = this.segment.length - this.pos;
      if (available <= 0) {
        if (!this.advance()) return;
        continue;
      }
      const take = Math.min(available, remaining);
      this.pos += take;
      remaining -= take;
    }
  }

  /** Read `count` characters in the current string encoding. */
  chars(count: number): string {
    let out = '';
    let read = 0;
    while (read < count) {
      if (this.pos >= this.segment.length) {
        if (!this.advance()) break;
      }
      if (this.unicode) {
        if (this.pos + 2 > this.segment.length) {
          // Split code unit across the boundary: take low byte now, high next seg.
          const low = this.segment[this.pos++];
          if (!this.advance()) break;
          const high = this.segment[this.pos++] ?? 0;
          out += String.fromCharCode(low | (high << 8));
          read += 1;
          continue;
        }
        out += String.fromCharCode(u16(this.segment, this.pos));
        this.pos += 2;
        read += 1;
      } else {
        out += String.fromCharCode(this.segment[this.pos++]);
        read += 1;
      }
    }
    void this.started;
    return out;
  }

  useFlags(flags: number): void {
    this.unicode = (flags & 1) === 1;
  }
}

function parseSst(first: Uint8Array, continues: Uint8Array[][]): string[] {
  if (first.length < 8) return [];
  const view = new DataView(first.buffer, first.byteOffset, first.byteLength);
  const unique = view.getUint32(4, true);
  const reader = new SegmentReader(first.subarray(8), continues.flat());
  const strings: string[] = [];
  for (let i = 0; i < unique; i += 1) {
    const cch = reader.u16();
    const flags = reader.u8();
    const richRuns = flags & 0x08 ? reader.u16() : 0;
    const extLen = flags & 0x04 ? reader.u32() : 0;
    reader.useFlags(flags);
    const text = reader.chars(cch);
    if (richRuns) reader.skip(richRuns * 4);
    if (extLen) reader.skip(extLen);
    strings.push(text);
  }
  return strings;
}

function excelSerialToDate(serial: number): Date {
  const epoch = Date.UTC(1899, 11, 30);
  return new Date(epoch + Math.round(serial * 86400000));
}

/** Parses a legacy .xls (BIFF8) workbook into sheets. */
export function parseXls(bytes: Uint8Array): SheetTable[] {
  const streams = readCfb(bytes);
  const workbook = streams.get('workbook') ?? streams.get('book');
  if (!workbook) throw new Error('This .xls file has no Workbook stream.');

  interface SheetMeta {
    name: string;
    offset: number;
  }
  const sheetsMeta: SheetMeta[] = [];
  const customFormats = new Map<number, string>();
  const xfFormats: number[] = [];
  let sst: string[] = [];
  let pendingFormulaString = false;

  interface CellPos {
    sheet: number;
    row: number;
    col: number;
  }
  const cellValues = new Map<string, CellValue>();
  const sheetIndexAt = (offset: number): number => {
    let index = -1;
    sheetsMeta.forEach((sheet, i) => {
      if (offset >= sheet.offset) index = i;
    });
    return index;
  };
  const setCell = (sheet: number, row: number, col: number, value: CellValue) => {
    // BIFF8 limits: 65536 rows x 256 cols. Anything beyond is corrupt input.
    if (sheet < 0 || row < 0 || row > 0xffff || col < 0 || col > 0xff) return;
    cellValues.set(`${sheet}:${row}:${col}`, value);
  };
  const dateAware = (value: number, xf: number): CellValue => {
    const fmt = xfFormats[xf];
    return fmt !== undefined && isDateFormat(fmt, customFormats) ? excelSerialToDate(value) : value;
  };

  // Walk records, gathering SST segments first (they precede sheets).
  interface RawRecord {
    id: number;
    offset: number;
    body: Uint8Array;
  }
  const records: RawRecord[] = [];
  for (let offset = 0; offset + 4 <= workbook.length;) {
    const id = u16(workbook, offset);
    const len = u16(workbook, offset + 2);
    records.push({ id, offset, body: workbook.subarray(offset + 4, offset + 4 + len) });
    offset += 4 + len;
    if (
      id === REC.BOF &&
      records.length > 1 &&
      sheetsMeta.length &&
      offset > (sheetsMeta[0]?.offset ?? Infinity)
    ) {
      // Sheet BOFs after the first are boundaries only; offsets locate sheets.
    }
  }
  const sortedSheets = [...sheetsMeta].sort((a, b) => a.offset - b.offset);

  let sstContinues: Uint8Array[][] = [];
  let sstFirst: Uint8Array | null = null;
  for (const record of records) {
    if (record.id === REC.SST) {
      sstFirst = record.body;
      sstContinues = [];
    } else if (record.id === REC.CONTINUE && sstFirst && !sst.length) {
      sstContinues.push([record.body]);
    }
  }
  if (sstFirst) sst = parseSst(sstFirst, sstContinues);

  for (const record of records) {
    const { id, body } = record;
    if (id === REC.BOUNDSHEET && body.length >= 8) {
      const pos = u32(body, 0);
      const cch = body[6];
      const unicode = (body[7] & 1) === 1;
      let name = '';
      for (let i = 0; i < cch; i += 1) {
        name += unicode
          ? String.fromCharCode(u16(body, 8 + i * 2))
          : String.fromCharCode(body[8 + i] ?? 0);
      }
      sheetsMeta.push({ name: name || `Sheet ${sheetsMeta.length + 1}`, offset: pos });
    } else if (id === REC.FORMAT && body.length >= 5) {
      const fmtIndex = u16(body, 0);
      const cch = u16(body, 2);
      const unicode = (body[4] & 1) === 1;
      let text = '';
      for (let i = 0; i < cch; i += 1) {
        text += unicode
          ? String.fromCharCode(u16(body, 5 + i * 2))
          : String.fromCharCode(body[5 + i] ?? 0);
      }
      customFormats.set(fmtIndex, text);
    } else if (id === REC.XF[0] || id === REC.XF[1]) {
      if (body.length >= 4) xfFormats.push(u16(body, 2));
    }
  }
  sortedSheets.length = 0;
  sortedSheets.push(...[...sheetsMeta].sort((a, b) => a.offset - b.offset));

  const dataViewOf = (body: Uint8Array) =>
    new DataView(body.buffer, body.byteOffset, body.byteLength);
  for (const record of records) {
    const { id, body, offset } = record;
    const sheet = sheetIndexAt(offset);
    if (pendingFormulaString && id === REC.STRING) {
      pendingFormulaString = false;
      // The formula cell was recorded when FORMULA was seen (see below);
      // STRING payload replaces it via the stored position.
      const last = (window as unknown as { __kbPendingFormula?: CellPos }).__kbPendingFormula;
      if (last) {
        const cch = body.length >= 2 ? u16(body, 0) : 0;
        const unicode = body.length >= 3 && (body[2] & 1) === 1;
        let text = '';
        for (let i = 0; i < cch; i += 1) {
          text += unicode
            ? String.fromCharCode(u16(body, 3 + i * 2))
            : String.fromCharCode(body[3 + i] ?? 0);
        }
        setCell(last.sheet, last.row, last.col, text);
      }
      continue;
    }
    if (sheet < 0) continue;
    const view = dataViewOf(body);
    if (id === REC.LABELSST && body.length >= 10) {
      const row = u16(body, 0);
      const col = u16(body, 2);
      const sstIndex = u32(body, 6);
      setCell(sheet, row, col, sst[sstIndex] ?? '');
    } else if (id === REC.NUMBER && body.length >= 14) {
      const row = u16(body, 0);
      const col = u16(body, 2);
      const xf = u16(body, 4);
      setCell(sheet, row, col, dateAware(view.getFloat64(6, true), xf));
    } else if (id === REC.RK && body.length >= 10) {
      const row = u16(body, 0);
      const col = u16(body, 2);
      const xf = u16(body, 4);
      setCell(sheet, row, col, dateAware(decodeRk(u32(body, 6)), xf));
    } else if (id === REC.MULRK && body.length >= 6) {
      const row = u16(body, 0);
      const firstCol = u16(body, 2);
      const lastCol = u16(body, body.length - 2);
      for (let col = firstCol; col <= lastCol; col += 1) {
        const at = 4 + (col - firstCol) * 6;
        if (at + 6 > body.length - 2) break;
        const xf = u16(body, at);
        setCell(sheet, row, col, dateAware(decodeRk(u32(body, at + 2)), xf));
      }
    } else if (id === REC.BOOLERR && body.length >= 8) {
      const row = u16(body, 0);
      const col = u16(body, 2);
      const isError = body[7] === 1;
      setCell(sheet, row, col, isError ? null : body[6] !== 0);
    } else if (id === REC.LABEL && body.length >= 8) {
      const row = u16(body, 0);
      const col = u16(body, 2);
      const cch = u16(body, 6);
      const unicode = body.length > 8 && (body[8] & 1) === 1;
      let text = '';
      for (let i = 0; i < cch; i += 1) {
        text += unicode
          ? String.fromCharCode(u16(body, 9 + i * 2))
          : String.fromCharCode(body[9 + i] ?? 0);
      }
      setCell(sheet, row, col, text);
    } else if (id === REC.FORMULA && body.length >= 14) {
      const row = u16(body, 0);
      const col = u16(body, 2);
      const xf = u16(body, 4);
      const marker = u16(body, 12);
      if (marker === 0xffff) {
        const kind = body[6];
        if (kind === 0) {
          pendingFormulaString = true;
          (globalThis as unknown as { __kbPendingFormula?: CellPos }).__kbPendingFormula = {
            sheet,
            row,
            col,
          };
          setCell(sheet, row, col, '');
        } else if (kind === 1) {
          setCell(sheet, row, col, body[8] !== 0);
        } else {
          setCell(sheet, row, col, null);
        }
      } else {
        setCell(sheet, row, col, dateAware(view.getFloat64(6, true), xf));
      }
    }
  }

  const sheets: SheetTable[] = sortedSheets.map((sheet, sheetIdx) => {
    void sheet;
    let maxRow = -1;
    let maxCol = -1;
    for (const key of cellValues.keys()) {
      const [s, r, c] = key.split(':').map(Number);
      if (s !== sheetIdx) continue;
      maxRow = Math.max(maxRow, r);
      maxCol = Math.max(maxCol, c);
    }
    const rows: CellValue[][] = [];
    for (let r = 0; r <= maxRow; r += 1) {
      const row: CellValue[] = Array.from({ length: maxCol + 1 }, () => null);
      for (let c = 0; c <= maxCol; c += 1) {
        row[c] = cellValues.get(`${sheetIdx}:${r}:${c}`) ?? null;
      }
      rows.push(row);
    }
    return { name: sheet.name, rows };
  });

  return sheets.length ? sheets : [{ name: 'Sheet1', rows: [] }];
}

function decodeRk(rk: number): number {
  const divide100 = (rk & 0x01) === 1;
  const isInt = (rk & 0x02) === 2;
  let value: number;
  if (isInt) {
    value = (rk | 0) >> 2;
  } else {
    const buffer = new ArrayBuffer(8);
    const view = new DataView(buffer);
    view.setUint32(4, rk >>> 0, true);
    value = view.getFloat64(0, true);
  }
  return divide100 ? value / 100 : value;
}

// ---------------------------------------------------------------------------
// BIFF8 writer (Workbook stream) + CFB container writer
// ---------------------------------------------------------------------------

function record(id: number, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + body.length);
  const view = new DataView(out.buffer);
  view.setUint16(0, id, true);
  view.setUint16(2, body.length, true);
  out.set(body, 4);
  return out;
}

function utf16le(text: string): Uint8Array {
  const out = new Uint8Array(text.length * 2);
  const view = new DataView(out.buffer);
  for (let i = 0; i < text.length; i += 1) view.setUint16(i * 2, text.charCodeAt(i), true);
  return out;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function bofRecord(workbookType: boolean): Uint8Array {
  const body = new Uint8Array(16);
  const view = new DataView(body.buffer);
  view.setUint16(0, 0x0600, true);
  view.setUint16(2, workbookType ? 0x0005 : 0x0010, true);
  view.setUint16(4, 0x0dbb, true);
  view.setUint32(8, 0, true);
  return record(REC.BOF, body);
}

const EOF_RECORD = record(REC.EOF, new Uint8Array(0));

function dateToSerial(date: Date): number {
  return (date.getTime() - Date.UTC(1899, 11, 30)) / 86400000;
}

/** Serializes sheets as a legacy .xls (BIFF8) workbook. */
export function writeXls(sheetsInput: ExportSheet[]): Uint8Array {
  const sheets = sheetsInput.map((sheet) => ({
    name: sheet.name || 'Sheet1',
    rows: [sheet.headers, ...sheet.rows],
  }));

  // Shared strings.
  const sst: string[] = [];
  const sstIndex = new Map<string, number>();
  const intern = (text: string): number => {
    let idx = sstIndex.get(text);
    if (idx === undefined) {
      idx = sst.length;
      sstIndex.set(text, idx);
      sst.push(text);
    }
    return idx;
  };
  let cellCount = 0;
  for (const sheet of sheets) {
    for (const row of sheet.rows) {
      for (const cell of row) {
        if (cell === null || cell === undefined || cell === '') continue;
        cellCount += 1;
        if (typeof cell === 'string' && !isNumericString(cell)) intern(cell);
      }
    }
  }

  const usesDateOnly = sheets.some((s) =>
    s.rows.some((r) => r.some((c) => c instanceof Date && isMidnight(c))),
  );
  const usesDateTime = sheets.some((s) =>
    s.rows.some((r) => r.some((c) => c instanceof Date && !isMidnight(c))),
  );
  // Cell XF indices follow the 16 built-ins: default 16, date-only 17,
  // date-time 18 when date-only cells occur (17 otherwise).
  const dateXf = (cell: Date): number => {
    if (isMidnight(cell)) return 17;
    return usesDateOnly ? 18 : 17;
  };

  const xfRecord = (font: number, fmt: number, flags: number): Uint8Array => {
    const body = new Uint8Array(20);
    const view = new DataView(body.buffer);
    view.setUint16(0, font, true);
    view.setUint16(2, fmt, true);
    view.setUint16(4, flags, true);
    body.set([0x20, 0x00, 0x00, 0xf8], 6);
    body[19] = 0x20;
    return record(0x00e0, body);
  };

  const fontRecord = (name: string): Uint8Array => {
    const parts: number[] = [];
    putU16(parts, 200);
    putU16(parts, 0);
    putU16(parts, 0x7fff);
    putU16(parts, 0);
    putU16(parts, 0);
    putU8(parts, 0);
    putU8(parts, 2);
    putU8(parts, 0);
    putU16(parts, name.length);
    return record(0x0031, concat([Uint8Array.from(parts), utf16le(name)]));
  };
  const putU8 = (out: number[], value: number): void => {
    out.push(value & 0xff);
  };

  const formatRecord = (index: number, text: string): Uint8Array => {
    const parts: number[] = [];
    putU16(parts, index);
    putU16(parts, text.length);
    putU8(parts, 1);
    return record(REC.FORMAT, concat([Uint8Array.from(parts), utf16le(text)]));
  };

  // Sheet streams first (BOUNDSHEET offsets depend on globals size; sheet
  // streams are self-contained so offsets are computed after assembly by
  // measuring the globals, then patching BOUNDSHEET positions).
  const sheetStreams = sheets.map((sheet) => {
    const parts: Uint8Array[] = [bofRecord(false)];
    let maxRow = -1;
    let maxCol = -1;
    sheet.rows.forEach((row, r) => {
      row.forEach((cell, c) => {
        if (cell === null || cell === undefined || cell === '') return;
        maxRow = Math.max(maxRow, r);
        maxCol = Math.max(maxCol, c);
      });
    });
    if (maxRow >= 0) {
      const dim = new Uint8Array(14);
      const dv = new DataView(dim.buffer);
      dv.setUint32(0, 0, true);
      dv.setUint32(4, maxRow + 1, true);
      dv.setUint16(8, 0, true);
      dv.setUint16(10, maxCol + 1, true);
      dv.setUint16(12, 0, true);
      parts.push(record(0x0200, dim));
      sheet.rows.forEach((row, r) => {
        row.forEach((cell, c) => {
          if (cell === null || cell === undefined || cell === '') return;
          if (cell instanceof Date) {
            const body = new Uint8Array(14);
            const bv = new DataView(body.buffer);
            bv.setUint16(0, r, true);
            bv.setUint16(2, c, true);
            bv.setUint16(4, dateXf(cell), true);
            bv.setFloat64(6, dateToSerial(cell), true);
            parts.push(record(REC.NUMBER, body));
          } else if (typeof cell === 'number') {
            if (!Number.isFinite(cell)) return;
            const body = new Uint8Array(14);
            const bv = new DataView(body.buffer);
            bv.setUint16(0, r, true);
            bv.setUint16(2, c, true);
            bv.setUint16(4, 16, true);
            bv.setFloat64(6, cell, true);
            parts.push(record(REC.NUMBER, body));
          } else if (typeof cell === 'boolean') {
            const body = new Uint8Array(8);
            const bv = new DataView(body.buffer);
            bv.setUint16(0, r, true);
            bv.setUint16(2, c, true);
            bv.setUint16(4, 16, true);
            body[6] = cell ? 1 : 0;
            parts.push(record(REC.BOOLERR, body));
          } else {
            const text = String(cell);
            if (isNumericString(text)) {
              const body = new Uint8Array(14);
              const bv = new DataView(body.buffer);
              bv.setUint16(0, r, true);
              bv.setUint16(2, c, true);
              bv.setUint16(4, 16, true);
              bv.setFloat64(6, Number(text), true);
              parts.push(record(REC.NUMBER, body));
            } else {
              const body = new Uint8Array(10);
              const bv = new DataView(body.buffer);
              bv.setUint16(0, r, true);
              bv.setUint16(2, c, true);
              bv.setUint16(4, 16, true);
              bv.setUint32(6, intern(text), true);
              parts.push(record(REC.LABELSST, body));
            }
          }
        });
      });
    }
    parts.push(EOF_RECORD);
    return concat(parts);
  });

  // SST stream (split between whole strings into <=8000-byte records).
  const sstPayloads: Uint8Array[] = [];
  {
    const header = new Uint8Array(8);
    const hv = new DataView(header.buffer);
    hv.setUint32(0, cellCount, true);
    hv.setUint32(4, sst.length, true);
    let current: number[] = [...header];
    const flush = (more: boolean) => {
      if (current.length > (more ? 8 : 0)) sstPayloads.push(Uint8Array.from(current));
      current = more ? [1] : [];
    };
    for (const text of sst) {
      const encoded = utf16le(text.slice(0, 32767));
      const entry: number[] = [];
      putU16(entry, Math.min(text.length, 32767));
      entry.push(1);
      const entryBytes = concat([Uint8Array.from(entry), encoded]);
      if (current.length + entryBytes.length > 8000 && current.length > 8) flush(true);
      current.push(...entryBytes);
    }
    if (current.length) sstPayloads.push(Uint8Array.from(current));
    if (!sstPayloads.length) sstPayloads.push(header);
  }

  // Globals: sizes must be measured before BOUNDSHEET offsets are known —
  // build everything except BOUNDSHEET, measure, then insert.
  const globalsHead: Uint8Array[] = [bofRecord(true)];
  {
    const cp = new Uint8Array(2);
    new DataView(cp.buffer).setUint16(0, 1200, true);
    globalsHead.push(record(REC.CODEPAGE, cp));
  }
  globalsHead.push(fontRecord('Calibri'));
  globalsHead.push(formatRecord(164, 'yyyy-mm-dd'));
  globalsHead.push(formatRecord(165, 'yyyy-mm-dd hh:mm'));
  for (let i = 0; i < 16; i += 1) globalsHead.push(xfRecord(0, 0, 0xfff5));
  globalsHead.push(xfRecord(0, 0, 0x0001));
  if (usesDateOnly || usesDateTime) globalsHead.push(xfRecord(0, 164, 0x0001));
  if (usesDateTime) globalsHead.push(xfRecord(0, 165, 0x0001));
  sstPayloads.forEach((payload, i) => {
    globalsHead.push(record(i === 0 ? REC.SST : REC.CONTINUE, payload));
  });

  const globalsBytes = concat(globalsHead);
  const boundsheetSize = 4 + 8 + Math.max(...sheets.map((s) => s.name.length * 2), 0);
  let offset = globalsBytes.length + boundsheetSize * sheets.length;
  const boundsheets: Uint8Array[] = [];
  for (const sheet of sheets) {
    const nameBytes = utf16le(sheet.name.slice(0, 31));
    const body = new Uint8Array(8 + nameBytes.length);
    const bv = new DataView(body.buffer);
    bv.setUint32(0, offset, true);
    body[6] = Math.min(31, sheet.name.length);
    body[7] = 1;
    body.set(nameBytes.subarray(0, body[6] * 2), 8);
    boundsheets.push(record(REC.BOUNDSHEET, body));
    offset += sheetStreams[sheets.indexOf(sheet)].length;
  }

  const workbook = concat([globalsBytes, ...boundsheets, ...sheetStreams, EOF_RECORD]);
  return writeCfb([{ name: 'Workbook', data: workbook }]);
}

function isMidnight(date: Date): boolean {
  return (
    date.getUTCHours() === 0 &&
    date.getUTCMinutes() === 0 &&
    date.getUTCSeconds() === 0 &&
    date.getUTCMilliseconds() === 0
  );
}

function isNumericString(text: string): boolean {
  const trimmed = text.trim();
  return (
    trimmed !== '' &&
    Number.isFinite(Number(trimmed)) &&
    /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(trimmed)
  );
}

// ---------------------------------------------------------------------------
// OLE2 writer (single FAT stream, 512-byte sectors, version 3)
// ---------------------------------------------------------------------------

function writeCfb(streams: Array<{ name: string; data: Uint8Array }>): Uint8Array {
  const SECTOR = 512;
  const stream = streams[0];
  const useMiniStream = stream.data.length < 4096;

  const padTo = (bytes: Uint8Array, multiple: number): Uint8Array => {
    const padded = Math.ceil(bytes.length / multiple) * multiple || multiple;
    const out = new Uint8Array(padded);
    out.set(bytes);
    return out;
  };

  // Layout planning. Sector ids are 0-based immediately after the header.
  let containerBytes: Uint8Array;
  let containerSectors: number;
  let miniFatBytes = new Uint8Array(0);
  let miniFatSectors = 0;
  let streamStartSector: number;
  if (useMiniStream) {
    // Short stream: data lives in 64-byte mini sectors inside a regular
    // container owned by the Root entry, chained through the MiniFAT.
    containerBytes = padTo(stream.data, SECTOR);
    containerSectors = containerBytes.length / SECTOR;
    const miniCount = Math.ceil(stream.data.length / 64) || 1;
    const miniFat = new Uint32Array(Math.ceil((miniCount * 4) / SECTOR) * (SECTOR / 4)).fill(
      FREESECT,
    );
    for (let i = 0; i < miniCount; i += 1) {
      miniFat[i] = i === miniCount - 1 ? ENDOFCHAIN : i + 1;
    }
    miniFatBytes = new Uint8Array(miniFat.buffer);
    miniFatSectors = miniFatBytes.length / SECTOR;
    streamStartSector = 0; // first mini sector inside the container
  } else {
    containerBytes = padTo(stream.data, SECTOR);
    containerSectors = containerBytes.length / SECTOR;
    streamStartSector = 0;
  }

  const dirSector = containerSectors;
  const miniFatStart = dirSector + 1;
  const fatStart = dirSector + 1 + miniFatSectors;
  let fatSectors = 1;
  for (;;) {
    const total = containerSectors + 1 + miniFatSectors + fatSectors;
    const needed = Math.ceil(total / (SECTOR / 4));
    if (needed === fatSectors) break;
    fatSectors = needed;
  }

  // Directory: Root Entry + Workbook + padding entries (one sector).
  const dir = new Uint8Array(SECTOR);
  const writeEntry = (index: number, name: string, type: number, start: number, size: number) => {
    const base = index * 128;
    const nameBytes = utf16le(name + '\0');
    dir.set(nameBytes.subarray(0, 64), base);
    const view = new DataView(dir.buffer);
    view.setUint16(base + 64, Math.min(64, nameBytes.length), true);
    dir[base + 66] = type;
    // Directory tree links: every entry defaults to NOSTREAM; the caller
    // wires Root.childID to the first stream entry below.
    view.setUint32(base + 68, 0xffffffff, true);
    view.setUint32(base + 72, 0xffffffff, true);
    view.setUint32(base + 76, 0xffffffff, true);
    view.setUint32(base + 116, start, true);
    view.setUint32(base + 120, size, true);
  };
  // Root owns the mini-stream container; its start sector is the container's
  // first regular sector (0), its size the unpadded mini-stream length.
  writeEntry(0, 'Root Entry', 5, 0, useMiniStream ? stream.data.length : 0);
  if (!useMiniStream) {
    // Regular streams have no mini container; root entry points nowhere.
    new DataView(dir.buffer).setUint32(116, ENDOFCHAIN, true);
  }
  writeEntry(1, stream.name, 2, streamStartSector, stream.data.length);
  new DataView(dir.buffer).setUint32(76, 1, true); // Root.childID -> Workbook entry

  // FAT: container chain, directory, MiniFAT chain, FAT chain.
  const fat = new Uint32Array(fatSectors * (SECTOR / 4)).fill(FREESECT);
  for (let i = 0; i < containerSectors; i += 1) {
    fat[i] = i === containerSectors - 1 ? ENDOFCHAIN : i + 1;
  }
  fat[dirSector] = ENDOFCHAIN;
  for (let i = 0; i < miniFatSectors; i += 1) {
    fat[miniFatStart + i] = i === miniFatSectors - 1 ? ENDOFCHAIN : miniFatStart + i + 1;
  }
  for (let i = 0; i < fatSectors; i += 1) {
    fat[fatStart + i] = i === fatSectors - 1 ? ENDOFCHAIN : fatStart + i + 1;
  }

  const header = new Uint8Array(SECTOR);
  const hv = new DataView(header.buffer);
  header.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1], 0);
  hv.setUint16(24, 0x003e, true);
  hv.setUint16(26, 3, true);
  hv.setUint16(28, 0xfffe, true);
  hv.setUint16(30, 9, true);
  hv.setUint16(32, 6, true);
  hv.setUint32(44, fatSectors, true);
  hv.setUint32(48, dirSector, true);
  hv.setUint32(56, 4096, true);
  hv.setUint32(60, useMiniStream ? miniFatStart : ENDOFCHAIN, true);
  hv.setUint32(64, miniFatSectors, true);
  hv.setUint32(68, ENDOFCHAIN, true);
  hv.setUint32(72, 0, true);
  for (let i = 0; i < 109; i += 1) {
    hv.setUint32(76 + i * 4, i < fatSectors ? fatStart + i : FREESECT, true);
  }

  const fatBytes = new Uint8Array(fat.buffer);
  return concat([header, containerBytes, dir, miniFatBytes, fatBytes]);
}
