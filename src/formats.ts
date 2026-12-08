/**
 * @fileoverview Portable note formats: JSON, standalone HTML and plain text export,
 * plus forgiving HTML import. These are the formats that move notes
 * between apps (finance tools, other note apps, the open web) without
 * losing structure — complementing the spreadsheet engine (CSV/XLSX/ODS/
 * XLS) and Word (.docx) support.
 */

import { t } from './i18n';
import { escapeHtml, markdownToHtml } from './html';
import { base64ToBytes, md5Hex } from './util';
import type { Note } from './types';

/** The portable JSON representation of a note used for import and export. */
export interface PortableNote {
  id?: string;
  title: string;
  text: string;
  color?: string;
  pinned?: boolean;
  archived?: boolean;
  trashed?: boolean;
  labels?: string[];
  checklist?: Array<{ text: string; checked?: boolean; indent?: number }>;
  attachments?: Array<{ name: string; mime: string; dataBase64?: string }>;
  reminderAt?: string;
  reminderRepeat?: string;
  createdAt?: number;
  updatedAt?: number;
  keepId?: string;
  syncId?: string;
  syncServerId?: string;
  locked?: boolean;
  privateNote?: boolean;
  status?: string;
  priority?: number;
}

function toPortable(note: Note): PortableNote {
  return {
    id: note.id,
    title: note.title,
    text: note.text,
    color: note.color,
    pinned: note.pinned,
    archived: note.archived,
    trashed: note.trashed,
    labels: [...note.labels],
    checklist: note.checklist.map((item) => ({
      text: item.text,
      checked: item.checked,
      indent: item.indent,
    })),
    attachments: note.attachments.map((item) => ({ name: item.name, mime: item.mime })),
    reminderAt: note.reminderAt,
    reminderRepeat: note.reminderRepeat,
    createdAt: note.createdAt,
    updatedAt: note.updatedAt,
    keepId: note.keepId,
    syncId: note.syncId,
    syncServerId: note.syncServerId,
    locked: note.locked,
    privateNote: note.privateNote,
    status: note.status,
    priority: note.priority,
  };
}

/** Serializes notes to the portable JSON export format. */
export function notesToJson(notes: Note[]): string {
  return `${JSON.stringify(
    {
      app: 'my-board',
      version: 1,
      exportedAt: new Date().toISOString(),
      notes: notes.map(toPortable),
    },
    null,
    2,
  )}\n`;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

/** Parse a My Board JSON export (or a loose [{title,text,…}] array). */
export function parseJsonNotes(text: string): PortableNote[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new Error('This file is not valid JSON.');
  }
  const list = Array.isArray(parsed)
    ? parsed
    : Array.isArray(asRecord(parsed)?.notes)
      ? (asRecord(parsed) as { notes: unknown[] }).notes
      : null;
  if (!list) throw new Error('No notes array found in this JSON file.');

  const notes: PortableNote[] = [];
  for (const entry of list) {
    const record = asRecord(entry);
    if (!record) continue;
    const title =
      typeof record.title === 'string'
        ? record.title
        : typeof record.name === 'string'
          ? record.name
          : '';
    const body =
      typeof record.text === 'string'
        ? record.text
        : typeof record.body === 'string'
          ? record.body
          : typeof record.content === 'string'
            ? record.content
            : '';
    if (!title && !body) continue;
    const checklist = Array.isArray(record.checklist)
      ? record.checklist
          .map((item) => asRecord(item))
          .filter((item): item is Record<string, unknown> => item !== null)
          .map((item) => ({
            text: typeof item.text === 'string' ? item.text : '',
            checked: item.checked === true,
            indent: typeof item.indent === 'number' ? item.indent : 0,
          }))
      : [];
    const attachments = Array.isArray(record.attachments)
      ? record.attachments
          .map((item) => asRecord(item))
          .filter((item): item is Record<string, unknown> => item !== null)
          .map((item) => ({
            name: typeof item.name === 'string' ? item.name : 'attachment',
            mime: typeof item.mime === 'string' ? item.mime : '',
            ...(typeof item.dataBase64 === 'string' && item.dataBase64
              ? { dataBase64: item.dataBase64 }
              : {}),
          }))
      : [];
    notes.push({
      id: typeof record.id === 'string' ? record.id : undefined,
      title,
      text: body,
      color: typeof record.color === 'string' ? record.color : undefined,
      pinned: record.pinned === true,
      archived: record.archived === true,
      trashed: record.trashed === true,
      locked: record.locked === true,
      privateNote: record.privateNote === true,
      status: typeof record.status === 'string' ? record.status : undefined,
      priority: typeof record.priority === 'number' ? record.priority : undefined,
      labels: [
        ...stringArray(record.labels),
        ...stringArray(record.tags).filter((t) => !stringArray(record.labels).includes(t)),
      ],
      checklist,
      attachments,
      reminderAt: typeof record.reminderAt === 'string' ? record.reminderAt : undefined,
      reminderRepeat: typeof record.reminderRepeat === 'string' ? record.reminderRepeat : undefined,
      createdAt: typeof record.createdAt === 'number' ? record.createdAt : undefined,
      updatedAt: typeof record.updatedAt === 'number' ? record.updatedAt : undefined,
      keepId: typeof record.keepId === 'string' ? record.keepId : undefined,
      syncId: typeof record.syncId === 'string' ? record.syncId : undefined,
      syncServerId: typeof record.syncServerId === 'string' ? record.syncServerId : undefined,
    });
  }
  return notes;
}

/** Serializes notes to a plain-text document with headings and checklist marks. */
export function notesToTxt(notes: Note[]): string {
  return notes
    .map((note) => {
      const lines: string[] = [];
      if (note.title.trim())
        lines.push(
          note.title.trim(),
          '='.repeat(Math.min(60, Math.max(3, note.title.trim().length))),
        );
      if (note.text.trim()) lines.push(note.text.trim());
      for (const item of note.checklist) {
        lines.push(`${'  '.repeat(item.indent)}${item.checked ? '☑' : '☐'} ${item.text}`);
      }
      if (note.attachments.length) {
        lines.push(`Attachments: ${note.attachments.map((item) => item.name).join(', ')}`);
      }
      return lines.join('\n');
    })
    .join('\n\n---\n\n');
}

/** Serializes notes to a standalone HTML document. */
export function notesToHtmlDocument(notes: Note[]): string {
  const articles = notes
    .map((note) => {
      const meta: string[] = [];
      meta.push(new Date(note.updatedAt).toLocaleDateString());
      if (note.pinned) meta.push('Pinned');
      if (note.archived) meta.push('Archived');
      if (note.labels.length) meta.push(note.labels.join(', '));
      const checklist = note.checklist.length
        ? `<ul>${note.checklist
            .map((item) => `<li>${item.checked ? '☑' : '☐'} ${escapeHtml(item.text)}</li>`)
            .join('')}</ul>`
        : '';
      const attachments = note.attachments.length
        ? `<p class="meta">Attachments: ` +
          `${note.attachments.map((item) => escapeHtml(item.name)).join(', ')}</p>`
        : '';
      return (
        `<article><h1>${escapeHtml(note.title || t('common.untitled'))}</h1>` +
        `<p class="meta">${escapeHtml(meta.join(' · '))}</p>` +
        `${markdownToHtml(note.text)}${checklist}${attachments}</article>`
      );
    })
    .join('\n');
  return (
    `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>My Board export</title>
<style>
body { font-family: -apple-system, "Segoe UI", Roboto, sans-serif; max-width: 720px; margin: ` +
    `2rem ` +
    `auto; padding: 0 1rem; line-height: 1.6; color: #202124; }
article { border-top: 1px solid #dadce0; padding: 1.5rem 0; }
article:first-of-type { border-top: 0; }
h1 { font-size: 1.4rem; margin: 0 0 .25rem; }
.meta { color: #70757a; font-size: .85rem; margin: 0 0 1rem; }
table { border-collapse: collapse; }
th, td { border: 1px solid #dadce0; padding: 4px 10px; text-align: left; }
pre { background: #f1f3f4; padding: .75rem 1rem; overflow-x: auto; border-radius: 8px; }
code { background: #f1f3f4; padding: .1em .35em; border-radius: 4px; }
blockquote { border-left: 3px solid #dadce0; margin-left: 0; padding-left: 1rem; color: #5f6368; }
</style>
</head>
<body>
${articles}
</body>
</html>
`
  );
}

// ---------------------------------------------------------------------------
// HTML -> Markdown (forgiving string converter; no DOM needed)
// ---------------------------------------------------------------------------

function decodeEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec: string) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&#39;/g, "'")
    .replace(/&amp;/gi, '&');
}

function stripTags(html: string): string {
  return html.replace(/<[^>]+>/g, '');
}

function inlineMd(fragment: string): string {
  let result = fragment;
  const stash: string[] = [];
  result = result.replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, (_m, inner: string) => {
    stash.push(`\`${decodeEntities(stripTags(inner))}\``);
    return `\u0000${stash.length - 1}\u0000`;
  });
  result = result.replace(/<u>([\s\S]*?)<\/u>/gi, (_m, inner: string) => {
    stash.push(`<u>${inner}</u>`);
    return `\u0000${stash.length - 1}\u0000`;
  });
  result = result
    .replace(/<a[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, inner: string) => {
      const label = decodeEntities(stripTags(inner)).trim();
      if (!href || href.startsWith('#')) return label;
      return label && label !== href ? `[${label}](${href})` : href;
    })
    .replace(/<img([^>]*)>/gi, (_m, attrs: string) => {
      const src = /src="([^"]*)"/i.exec(attrs)?.[1] ?? '';
      const alt = /alt="([^"]*)"/i.exec(attrs)?.[1] ?? '';
      if (!src) return alt ? `[image: ${alt}]` : '[image]';
      return `![${decodeEntities(alt)}](${src})`;
    })
    .replace(/<strong[^>]*>([\s\S]*?)<\/strong>/gi, '**$1**')
    .replace(/<b[^>]*>([\s\S]*?)<\/b>/gi, '**$1**')
    .replace(/<em[^>]*>([\s\S]*?)<\/em>/gi, '*$1*')
    .replace(/<i[^>]*>([\s\S]*?)<\/i>/gi, '*$1*')
    .replace(/<s[^>]*>([\s\S]*?)<\/s>/gi, '~~$1~~')
    .replace(/<strike[^>]*>([\s\S]*?)<\/strike>/gi, '~~$1~~')
    .replace(/<br\s*\/?>/gi, '\n');
  result = decodeEntities(stripTags(result));
  const restorePattern = new RegExp(
    `${String.fromCharCode(0)}(\\d+)${String.fromCharCode(0)}`,
    'g',
  );
  return result.replace(restorePattern, (_m, index: string) => stash[Number(index)] ?? '');
}

/** Converts an HTML document or fragment to Markdown text without a DOM. */
export function htmlToMarkdownText(html: string): string {
  let source = html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<head[\s\S]*?<\/head>/gi, '');

  // Tables first: build Markdown tables row by row.
  source = source.replace(/<table[\s\S]*?<\/table>/gi, (tableHtml) => {
    const rows: string[][] = [];
    for (const rowMatch of tableHtml.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
      const cells: string[] = [];
      for (const cellMatch of rowMatch[1].matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/gi)) {
        cells.push(
          inlineMd(cellMatch[1])
            .replace(/\s*\n\s*/g, ' ')
            .trim(),
        );
      }
      if (cells.length) rows.push(cells);
    }
    if (!rows.length) return '';
    const width = Math.max(...rows.map((row) => row.length));
    const lines = rows.map((row) => `| ${row.join(' | ')} |`);
    lines.splice(1, 0, `| ${Array.from({ length: width }, () => '---').join(' | ')} |`);
    return `\n\n${lines.join('\n')}\n\n`;
  });

  source = source
    .replace(
      /<pre[^>]*>([\s\S]*?)<\/pre>/gi,
      (_m, inner: string) => `\n\n\`\`\`\n${decodeEntities(stripTags(inner))}\n\`\`\`\n\n`,
    )
    .replace(
      /<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi,
      (_m, level: string, inner: string) =>
        `\n\n${'#'.repeat(Number(level))} ${inlineMd(inner).trim()}\n\n`,
    )
    .replace(/<blockquote[^>]*>([\s\S]*?)<\/blockquote>/gi, (_m, inner: string) => {
      const text = inlineMd(inner).trim();
      return `\n\n${text
        .split('\n')
        .map((line) => `> ${line}`)
        .join('\n')}\n\n`;
    })
    .replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (_m, inner: string) => `\n- ${inlineMd(inner).trim()}`)
    .replace(/<hr\s*\/?>/gi, '\n\n---\n\n')
    .replace(/<\/(p|div|section|article|tr)>/gi, '\n\n')
    .replace(/<br\s*\/?>/gi, '\n');

  // Remaining inline markup (paragraphs, spans) converts here; block
  // replacements above already emitted Markdown for their elements.
  const text = inlineMd(source);
  const lines = text
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n');
  return lines.trim();
}

// ---------------------------------------------------------------------------
// Evernote (.enex) interchange
// ---------------------------------------------------------------------------

/** One embedded resource for ENEX export (bytes travel base64-encoded). */
export interface EnexResource {
  name: string;
  mime: string;
  dataBase64: string;
  md5: string;
}

/** Decodes the small XML entity set used inside ENEX text nodes. */
export function decodeXmlEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_whole, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_whole, digits: string) => String.fromCodePoint(Number(digits)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/** Formats epoch ms as an ENEX timestamp (YYYYMMDDTHHMMSSZ). */
function enexDate(timestamp: number): string {
  return new Date(timestamp)
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z');
}

/** Parses an ENEX timestamp (YYYYMMDDTHHMMSSZ) to epoch ms, or undefined. */
function parseEnexDate(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(raw.trim());
  if (!match) return undefined;
  const ms = Date.parse(`${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}Z`);
  return Number.isFinite(ms) ? ms : undefined;
}

/** Text content of the first `<name>...</name>` element in a block. */
function enexTagText(block: string, name: string): string | undefined {
  const match = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(block);
  return match ? decodeXmlEntities(match[1].trim()) : undefined;
}

/**
 * Parses an Evernote .enex export into portable notes. Resources travel
 * as base64 attachment payloads keyed by their MD5 hash, and en-media
 * references in the content are rewritten to image embeds by file name
 * (the importer renames them on save and rewrites the references).
 */
export function parseEnex(text: string): PortableNote[] {
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const notes: PortableNote[] = [];
  for (const noteMatch of source.matchAll(/<note>([\s\S]*?)<\/note>/g)) {
    const block = noteMatch[1];
    const title = enexTagText(block, 'title') || t('common.untitled');
    const resourcesByHash = new Map<string, NonNullable<PortableNote['attachments']>[number]>();
    for (const resMatch of block.matchAll(/<resource>([\s\S]*?)<\/resource>/g)) {
      const resBlock = resMatch[1];
      const dataMatch = /<data[^>]*>([\s\S]*?)<\/data>/.exec(resBlock);
      const data = dataMatch ? dataMatch[1].replace(/\s+/g, '') : '';
      if (!data) continue;
      let hash: string;
      try {
        hash = md5Hex(base64ToBytes(data));
      } catch {
        continue;
      }
      resourcesByHash.set(hash, {
        name: enexTagText(resBlock, 'file-name') || `attachment-${resourcesByHash.size + 1}`,
        mime: enexTagText(resBlock, 'mime') || 'application/octet-stream',
        dataBase64: data,
      });
    }
    const contentMatch =
      /<content>\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*<\/content>|<content>([\s\S]*?)<\/content>/.exec(
        block,
      );
    const contentHtml = contentMatch?.[1] ?? contentMatch?.[2] ?? '';
    const used: NonNullable<PortableNote['attachments']> = [];
    const withImages = contentHtml.replace(/<en-media[^>]*>/gi, (tag) => {
      const hash = /hash=["']([0-9a-fA-F]+)["']/.exec(tag)?.[1]?.toLocaleLowerCase();
      const resource = hash ? resourcesByHash.get(hash) : undefined;
      if (!resource) return '';
      if (!used.includes(resource)) used.push(resource);
      return `<img src="${escapeHtml(resource.name)}" alt="">`;
    });
    const labels = [...block.matchAll(/<tag>([^<]*)<\/tag>/g)]
      .map((m) => decodeXmlEntities(m[1].trim()))
      .filter(Boolean);
    const created = parseEnexDate(enexTagText(block, 'created'));
    const updated = parseEnexDate(enexTagText(block, 'updated')) ?? created;
    notes.push({
      title,
      text: htmlToMarkdownText(withImages),
      ...(labels.length ? { labels } : {}),
      ...(used.length ? { attachments: used } : {}),
      ...(created ? { createdAt: created } : {}),
      ...(updated ? { updatedAt: updated } : {}),
    });
  }
  return notes;
}

/**
 * Serializes notes to an Evernote .enex document. Attachment bytes are
 * supplied by the caller (the vault layer resolves files); image
 * attachments are appended to the content as en-media references.
 */
export function notesToEnex(notes: Note[], resourcesByNoteId: Map<string, EnexResource[]>): string {
  const parts: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE en-export SYSTEM "http://xml.evernote.com/pub/evernote-export3.dtd">',
    `<en-export export-date="${enexDate(Date.now())}" application="My Board" version="0.0.1">`,
  ];
  for (const note of notes) {
    const resources = resourcesByNoteId.get(note.id) ?? [];
    const checklistHtml = note.checklist.length
      ? note.checklist
          .map(
            (item) =>
              `<div style="margin-left: ` +
              `${item.indent * 20}px;"><en-todo${item.checked ? ' checked="true"' : ''}/> ` +
              `${escapeHtml(item.text)}</div>`,
          )
          .join('')
      : '';
    const mediaHtml = resources
      .map((res) => `<en-media type="${escapeHtml(res.mime)}" hash="${res.md5}"/>`)
      .join('');
    const inner =
      `<?xml version="1.0" encoding="UTF-8"?><en-note>` +
      `${markdownToHtml(note.text)}${checklistHtml}${mediaHtml}</en-note>`;
    const cdata = inner.replace(/\]\]>/g, ']]]]><![CDATA[>');
    parts.push('<note>');
    parts.push(`<title>${escapeHtml(note.title || t('common.untitled'))}</title>`);
    parts.push(`<content><![CDATA[${cdata}]]></content>`);
    parts.push(`<created>${enexDate(note.createdAt)}</created>`);
    parts.push(`<updated>${enexDate(note.updatedAt)}</updated>`);
    for (const label of note.labels) parts.push(`<tag>${escapeHtml(label)}</tag>`);
    for (const res of resources) {
      parts.push(
        `<resource><data ` +
          `encoding="base64">${res.dataBase64}</data><mime>${escapeHtml(res.mime)}</mime>` +
          `<resource-attributes>` +
          `<file-name>${escapeHtml(res.name)}</file-name></resource-attributes></resource>`,
      );
    }
    parts.push('</note>');
  }
  parts.push('</en-export>');
  return `${parts.join('\n')}\n`;
}
