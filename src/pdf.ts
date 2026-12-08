/**
 * @fileoverview Minimal dependency-free PDF writer for note export: Helvetica text,
 * paginated, with latin-1 sanitisation (non-latin-1 scripts degrade to
 * "?" in PDF — DOCX/HTML exports preserve full Unicode; see README).
 */

import { t } from './i18n';
import type { Note } from './types';

function latin1(text: string): string {
  let out = '';
  for (const ch of text) {
    if (ch === '☑') out += '[x]';
    else if (ch === '☐') out += '[ ]';
    else if (ch === '•') out += '-';
    else {
      const code = ch.codePointAt(0) ?? 63;
      out += code <= 255 ? ch : '?';
    }
  }
  return out;
}

function escapePdf(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

function wrapWords(text: string, maxChars: number): string[] {
  const lines: string[] = [];
  for (const paragraph of text.split(/\r\n|\r|\n/)) {
    if (!paragraph.trim()) {
      lines.push('');
      continue;
    }
    let current = '';
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      if (!current) {
        current = word;
      } else if (current.length + 1 + word.length <= maxChars) {
        current += ` ${word}`;
      } else {
        lines.push(current);
        current = word.length > maxChars ? word.slice(0, maxChars) : word;
      }
      while (current.length > maxChars) {
        lines.push(current.slice(0, maxChars));
        current = current.slice(maxChars);
      }
    }
    if (current) lines.push(current);
  }
  return lines;
}

interface PdfLine {
  text: string;
  font: 'F1' | 'F2';
  size: number;
  leading: number;
  gapBefore: number;
}

function noteLines(note: Note): PdfLine[] {
  const lines: PdfLine[] = [];
  const push = (
    text: string,
    font: PdfLine['font'],
    size: number,
    leading: number,
    gapBefore = 0,
  ) => {
    for (const wrapped of wrapWords(text, font === 'F2' ? 44 : 88)) {
      lines.push({ text: wrapped, font, size, leading, gapBefore: lines.length ? gapBefore : 0 });
      gapBefore = 0;
    }
  };
  push(note.title || t('common.untitled'), 'F2', 20, 24);
  const meta: string[] = [new Date(note.updatedAt).toLocaleDateString()];
  if (note.pinned) meta.push('Pinned');
  if (note.archived) meta.push('Archived');
  if (note.labels.length) meta.push(note.labels.join(', '));
  push(meta.join(' · '), 'F1', 9, 12, 2);
  lines.push({ text: '', font: 'F1', size: 11, leading: 8, gapBefore: 0 });
  for (const rawLine of note.text.split(/\r\n|\r|\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      lines.push({ text: '', font: 'F1', size: 11, leading: 15, gapBefore: 0 });
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(trimmed);
    if (heading) {
      push(heading[2], 'F2', heading[1].length <= 2 ? 16 : 13, 19, 10);
      continue;
    }
    const clean = trimmed
      .replace(/^[-*+]\s+/, '- ')
      .replace(/^\d+[.)]\s+/, (m) => m)
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/\*([^*\s][^*]*)\*/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/<[^>]+>/g, '');
    push(clean, 'F1', 11, 15);
  }
  for (const item of note.checklist) {
    push(`${item.checked ? '☑' : '☐'} ${item.text}`, 'F1', 11, 15, 2);
  }
  if (note.attachments.length) {
    push(`Attachments: ${note.attachments.map((a) => a.name).join(', ')}`, 'F1', 9, 12, 8);
  }
  return lines;
}

function latin1Bytes(text: string): Uint8Array {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) out[i] = text.charCodeAt(i) & 0xff;
  return out;
}

/** Serializes notes to a paginated PDF document (Helvetica, latin-1). Throws when the list is
 * empty.
 */
export function notesToPdf(notes: Note[]): Uint8Array {
  if (!notes.length) throw new Error('There is nothing to export.');

  interface PageSpec {
    content: string;
  }
  const pages: PageSpec[] = [];
  const PAGE_HEIGHT = 792;
  const TOP = 720;
  const BOTTOM = 72;

  for (const note of notes) {
    let y = TOP;
    let ops: string[] = [];
    const flushPage = () => {
      pages.push({ content: ops.join('\n') });
      ops = [];
      y = TOP;
    };
    for (const line of noteLines(note)) {
      y -= line.gapBefore;
      if (y - line.leading < BOTTOM) flushPage();
      y -= line.leading;
      if (line.text) {
        ops.push(
          `BT /${line.font} ${line.size} Tf 1 0 0 1 72 ${Math.round(y)} Tm ` +
            `(${escapePdf(latin1(line.text))}) Tj ET`,
        );
      }
    }
    flushPage();
  }

  // Object layout: 1 catalog, 2 pages, 3 font, 4 font-bold, then pairs.
  const objects: string[] = [];
  const pageObjectIds: number[] = [];
  pages.forEach((page, i) => {
    void page;
    pageObjectIds.push(5 + i * 2);
  });
  objects[1] = '<</Type /Catalog /Pages 2 0 R>>';
  objects[2] =
    `<</Type /Pages /Kids [${pageObjectIds.map((id) => `${id} 0 R`).join(' ')}] ` +
    `/Count ` +
    `${pages.length}>>`;
  objects[3] = '<</Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding>>';
  objects[4] =
    '<</Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding>>';
  pages.forEach((page, i) => {
    const pageId = 5 + i * 2;
    const contentId = pageId + 1;
    objects[pageId] =
      `<</Type /Page /Parent 2 0 R /MediaBox [0 0 612 ${PAGE_HEIGHT}] ` +
      `/Resources <</Font <</F1 3 0 R /F2 4 0 R>>>> /Contents ${contentId} 0 R>>`;
    objects[contentId] =
      `<</Length ${latin1Bytes(page.content).length}>>\nstream\n${page.content}\nendstream`;
  });

  const chunks: Uint8Array[] = [];
  let length = 0;
  const pushBytes = (bytes: Uint8Array) => {
    chunks.push(bytes);
    length += bytes.length;
  };
  pushBytes(latin1Bytes('%PDF-1.4\n'));
  const offsets: number[] = [];
  const maxId = 4 + pages.length * 2;
  for (let id = 1; id <= maxId; id += 1) {
    offsets[id] = length;
    pushBytes(latin1Bytes(`${id} 0 obj\n${objects[id] ?? '<</Type /Page>>'}\nendobj\n`));
  }
  const xrefStart = length;
  let xref = `xref\n0 ${maxId + 1}\n0000000000 65535 f \n`;
  for (let id = 1; id <= maxId; id += 1) {
    xref += `${String(offsets[id] ?? 0).padStart(10, '0')} 00000 n \n`;
  }
  xref += `trailer\n<</Size ${maxId + 1} /Root 1 0 R>>\nstartxref\n${xrefStart}\n%%EOF\n`;
  pushBytes(latin1Bytes(xref));

  const out = new Uint8Array(length);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}
