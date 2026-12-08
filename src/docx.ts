/**
 * @fileoverview Word (.docx) interop: read documents into Markdown notes and write notes
 * back out as real .docx files (Word, Google Docs and LibreOffice all open
 * them). A .docx is a ZIP of XML parts, so this reuses the spreadsheet
 * engine's ZIP container and XML parser — no extra dependencies.
 *
 * Reading covers headings, bold/italic/underline runs, bullet and numbered
 * lists, tables, links (text) and line breaks. Writing covers headings,
 * paragraphs, bold/italic/code/link runs, bullet lists and Markdown tables,
 * which is the subset that round-trips through Keep-style notes.
 */

import { t } from './i18n';
import {
  attrValue,
  createZipBytes,
  deepText,
  escapeXml,
  findAll,
  firstChild,
  localTag,
  parseMarkdownTable,
  parseXml,
  rowsToMarkdownTable,
  unzipEntries,
  type XmlNode,
} from './tables';
import type { Note } from './types';
import { mimeFromName } from './util';

const W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const R_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CT_NS = 'http://schemas.openxmlformats.org/package/2006/content-types';
const CP_NS = 'http://schemas.openxmlformats.org/package/2006/metadata/core-properties';
const DC_NS = 'http://purl.org/dc/elements/1.1/';

const decoder = new TextDecoder('utf-8');
const encoder = new TextEncoder();

// ---------------------------------------------------------------------------
// Reading: .docx -> Markdown
// ---------------------------------------------------------------------------

/** A parsed Word document: its title and Markdown body. */
export interface ParsedDocx {
  title: string;
  markdown: string;
  /** Embedded images in document order; markdown references them by name. */
  images: Array<{ name: string; bytes: Uint8Array; mime: string }>;
}

function directChildren(node: XmlNode, name: string): XmlNode[] {
  return node.children.filter((child) => localTag(child) === name);
}

function runText(run: XmlNode): string {
  let text = '';
  for (const child of run.children) {
    const tag = localTag(child);
    if (tag === 't') text += deepText(child);
    else if (tag === 'tab') text += '\t';
    else if (tag === 'br' || tag === 'cr') text += '\n';
  }
  return text;
}

function isSwitchOn(node: XmlNode | undefined): boolean {
  if (!node) return false;
  const val = attrValue(node, 'val');
  return val === undefined || !['false', '0', 'off', 'none'].includes(val.toLocaleLowerCase());
}

interface DocxImageContext {
  rels: Map<string, string>;
  entries: Map<string, Uint8Array>;
  seen: Set<string>;
  images: ParsedDocx['images'];
}

/** Appends markdown embeds for any images drawn inside one run. */
function runImages(run: XmlNode, ctx: DocxImageContext | undefined): string {
  if (!ctx) return '';
  let out = '';
  const embeds: string[] = [];
  for (const blip of findAll(run, 'blip')) {
    const relId = attrValue(blip, 'embed');
    if (relId) embeds.push(relId);
  }
  for (const data of findAll(run, 'imagedata')) {
    const relId = attrValue(data, 'id');
    if (relId) embeds.push(relId);
  }
  for (const relId of embeds) {
    const target = ctx.rels.get(relId);
    if (!target) continue;
    const key = target.startsWith('/') ? target.slice(1) : `word/${target}`;
    if (ctx.seen.has(key)) continue;
    const bytes = ctx.entries.get(key);
    if (!bytes) continue;
    ctx.seen.add(key);
    const name = key.split('/').pop() ?? key;
    ctx.images.push({ name, bytes, mime: mimeFromName(name) });
    out += `![[${name}]]`;
  }
  return out;
}

function runsToMarkdown(paragraph: XmlNode, ctx?: DocxImageContext): string {
  let markdown = '';
  const walk = (node: XmlNode): void => {
    for (const child of node.children) {
      const tag = localTag(child);
      if (tag === 'r') {
        const props = firstChild(child, 'rPr');
        const text = runText(child);
        const images = runImages(child, ctx);
        if (!text && !images) continue;
        let rendered = text;
        if (text) {
          if (isSwitchOn(firstChild(props ?? EMPTY_NODE, 'i'))) rendered = `*${rendered}*`;
          if (isSwitchOn(firstChild(props ?? EMPTY_NODE, 'b'))) rendered = `**${rendered}**`;
          if (isSwitchOn(firstChild(props ?? EMPTY_NODE, 'u'))) rendered = `<u>${rendered}</u>`;
        }
        markdown += rendered + images;
      } else if (tag === 'hyperlink' || tag === 'smartTag' || tag === 'ins') {
        walk(child);
      }
    }
  };
  walk(paragraph);
  return markdown;
}

const EMPTY_NODE: XmlNode = { tag: '#none', attrs: {}, children: [], text: '' };

function paragraphStyle(paragraph: XmlNode): string {
  const props = firstChild(paragraph, 'pPr');
  const style = props ? firstChild(props, 'pStyle') : undefined;
  return style ? (attrValue(style, 'val') ?? '') : '';
}

function isListParagraph(paragraph: XmlNode): boolean {
  const props = firstChild(paragraph, 'pPr');
  if (!props) return false;
  return Boolean(firstChild(props, 'numPr'));
}

function tableToMarkdown(table: XmlNode, ctx?: DocxImageContext): string {
  const rows: string[][] = [];
  for (const tr of directChildren(table, 'tr')) {
    const cells: string[] = [];
    for (const tc of directChildren(tr, 'tc')) {
      const cellText = directChildren(tc, 'p')
        .map((p) => runsToMarkdown(p, ctx).trim())
        .filter(Boolean)
        .join('<br>');
      cells.push(cellText);
    }
    if (cells.length) rows.push(cells);
  }
  if (!rows.length) return '';
  const [head, ...body] = rows;
  return rowsToMarkdownTable(head, body);
}

/** Parses .docx bytes into ordered Markdown blocks, tables and images. */
export async function parseDocx(bytes: Uint8Array): Promise<ParsedDocx> {
  const entries = await unzipEntries(bytes);
  const documentBytes = entries.get('word/document.xml');
  if (!documentBytes) {
    throw new Error('This file is not a Word document (no word/document.xml inside).');
  }
  const root = parseXml(decoder.decode(documentBytes));
  const body = findAll(root, 'body')[0];
  if (!body) throw new Error('This Word document has no body content.');

  const rels = new Map<string, string>();
  const relsBytes = entries.get('word/_rels/document.xml.rels');
  if (relsBytes) {
    const relsRoot = parseXml(decoder.decode(relsBytes));
    for (const rel of findAll(relsRoot, 'Relationship')) {
      const id = attrValue(rel, 'Id');
      const target = attrValue(rel, 'Target');
      if (id && target) rels.set(id, target);
    }
  }
  const imageCtx: DocxImageContext = {
    rels,
    entries,
    seen: new Set(),
    images: [],
  };

  const blocks: string[] = [];
  let firstHeading = '';
  for (const child of body.children) {
    const tag = localTag(child);
    if (tag === 'p') {
      const text = runsToMarkdown(child, imageCtx).trim();
      if (!text) continue;
      const style = paragraphStyle(child);
      const headingMatch = /Heading([1-6])/i.exec(style) ?? /Title/i.exec(style);
      if (headingMatch && style.toLocaleLowerCase().includes('title')) {
        blocks.push(`# ${text}`);
        if (!firstHeading) firstHeading = text;
      } else if (headingMatch) {
        const level = Math.min(6, Number(/([1-6])/.exec(headingMatch[0])?.[1] ?? 1));
        blocks.push(`${'#'.repeat(level)} ${text}`);
        if (!firstHeading) firstHeading = text;
      } else if (isListParagraph(child)) {
        blocks.push(`- ${text}`);
      } else {
        blocks.push(text);
      }
    } else if (tag === 'tbl') {
      const table = tableToMarkdown(child, imageCtx);
      if (table) blocks.push(table);
    }
  }

  let title = firstHeading;
  const coreBytes = entries.get('docProps/core.xml');
  if (coreBytes) {
    const core = parseXml(decoder.decode(coreBytes));
    const coreTitle = findAll(core, 'title')[0];
    const coreTitleText = coreTitle ? deepText(coreTitle).trim() : '';
    if (coreTitleText) title = coreTitleText;
  }

  return {
    title,
    markdown: blocks
      .join('\n\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim(),
    images: imageCtx.images,
  };
}

// ---------------------------------------------------------------------------
// Writing: notes -> .docx
// ---------------------------------------------------------------------------

interface RunSpec {
  text: string;
  bold?: boolean;
  italic?: boolean;
  code?: boolean;
  underline?: boolean;
  link?: string;
}

function parseInlineRuns(line: string): RunSpec[] {
  const runs: RunSpec[] = [];
  const pattern = /(\*\*[^*]+\*\*|\*[^*]+\*|`[^`]+`|\[[^\]]+\]\([^)\s]+\)|<u>.*?<\/u>)/g;
  let last = 0;
  let match: RegExpExecArray | null;
  const pushPlain = (text: string) => {
    if (text) runs.push({ text });
  };
  while ((match = pattern.exec(line)) !== null) {
    pushPlain(line.slice(last, match.index));
    const token = match[0];
    if (token.startsWith('**')) runs.push({ text: token.slice(2, -2), bold: true });
    else if (token.startsWith('`')) runs.push({ text: token.slice(1, -1), code: true });
    else if (token.startsWith('<u>'))
      runs.push({ text: token.replace(/<\/?u>/g, ''), underline: true });
    else if (token.startsWith('[')) {
      const linkMatch = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(token);
      if (linkMatch) runs.push({ text: linkMatch[1], link: linkMatch[2] });
      else pushPlain(token);
    } else if (token.startsWith('*')) runs.push({ text: token.slice(1, -1), italic: true });
    last = match.index + token.length;
  }
  pushPlain(line.slice(last));
  return runs;
}

class DocxWriter {
  private relCounter = 10;
  private hyperlinkRels: Array<{ id: string; url: string }> = [];

  private runXml(run: RunSpec): string {
    const props: string[] = [];
    if (run.bold) props.push('<w:b/>');
    if (run.italic) props.push('<w:i/>');
    if (run.underline) props.push('<w:u w:val="single"/>');
    if (run.code) props.push('<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/>');
    const rPr = props.length ? `<w:rPr>${props.join('')}</w:rPr>` : '';
    const textPart = run.text
      .split('\n')
      .map((part, index, parts) => {
        const textXml = part ? `<w:t xml:space="preserve">${escapeXml(part)}</w:t>` : '';
        return index < parts.length - 1 ? `${textXml}<w:br/>` : textXml;
      })
      .join('');
    const runElement = `<w:r>${rPr}${textPart}</w:r>`;
    if (run.link) {
      const id = `rId${this.relator()}`;
      this.hyperlinkRels.push({ id, url: run.link });
      return `<w:hyperlink r:id="${id}">${runElement}</w:hyperlink>`;
    }
    return runElement;
  }

  private relator(): number {
    return this.relCounter++;
  }

  private paragraphXml(line: string, style?: string, list = false): string {
    const props: string[] = [];
    if (style) props.push(`<w:pStyle w:val="${style}"/>`);
    if (list) props.push('<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>');
    const pPr = props.length ? `<w:pPr>${props.join('')}</w:pPr>` : '';
    const runs = parseInlineRuns(line)
      .map((run) => this.runXml(run))
      .join('');
    return `<w:p>${pPr}${runs}</w:p>`;
  }

  private tableXml(headers: string[], rows: string[][]): string {
    const cell = (text: string, header: boolean): string => {
      const shade = header ? '<w:shd w:val="clear" w:fill="EDEEF0"/>' : '';
      const inner = text
        .split('<br>')
        .map((line) => this.paragraphXml(line))
        .join('');
      return `<w:tc><w:tcPr>${shade}</w:tcPr>${inner}</w:tc>`;
    };
    const rowXml = (cells: string[], header: boolean) =>
      `<w:tr>${cells.map((text) => cell(text, header)).join('')}</w:tr>`;
    return `<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/></w:tblPr>${rowXml(headers, true)}${rows
      .map((row) => rowXml(row, false))
      .join('')}</w:tbl>`;
  }

  noteToBodyXml(note: Note): string {
    const parts: string[] = [];
    if (note.title.trim()) {
      parts.push(this.paragraphXml(note.title.trim(), 'Title'));
    }
    const meta: string[] = [];
    if (note.labels.length) meta.push(`Labels: ${note.labels.join(', ')}`);
    if (note.pinned) meta.push('Pinned');
    if (note.archived) meta.push('Archived');
    if (meta.length) parts.push(this.paragraphXml(`_${meta.join(' · ')}_`));

    const lines = note.text.split(/\r\n|\r|\n/);
    let index = 0;
    while (index < lines.length) {
      const line = lines[index];
      const trimmed = line.trim();
      if (!trimmed) {
        index += 1;
        continue;
      }
      if (
        trimmed.includes('|') &&
        index + 1 < lines.length &&
        /^\|?[\s:|-]+\|?$/.test(lines[index + 1].trim()) &&
        lines[index + 1].includes('-')
      ) {
        const blockLines: string[] = [];
        while (index < lines.length && lines[index].trim().includes('|')) {
          blockLines.push(lines[index]);
          index += 1;
        }
        const parsed = parseMarkdownTable(blockLines.join('\n'));
        if (parsed) parts.push(this.tableXml(parsed.headers, parsed.rows));
        continue;
      }
      const heading = /^(#{1,6})\s+(.+)$/.exec(trimmed);
      if (heading) {
        parts.push(this.paragraphXml(heading[2], `Heading${Math.min(3, heading[1].length)}`));
        index += 1;
        continue;
      }
      const listItem = /^(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.*)$/.exec(trimmed);
      if (listItem) {
        parts.push(this.paragraphXml(listItem[1], undefined, true));
        index += 1;
        continue;
      }
      if (/^---+$/.test(trimmed)) {
        parts.push(
          '<w:p><w:pPr><w:pBdr><w:bottom w:val="single" w:sz="6" w:space="4" ' +
            'w:color="B8BCC0"/></w:pBdr></w:pPr></w:p>',
        );
        index += 1;
        continue;
      }
      parts.push(this.paragraphXml(trimmed));
      index += 1;
    }

    if (note.checklist.length) {
      parts.push(this.paragraphXml('Checklist', 'Heading2'));
      for (const item of note.checklist) {
        const prefix = `${'  '.repeat(item.indent)}${item.checked ? '☑' : '☐'}`;
        parts.push(this.paragraphXml(`${prefix} ${item.text}`, undefined, true));
      }
    }
    return parts.join('');
  }

  hyperlinkRelXml(): string {
    return this.hyperlinkRels
      .map(
        (rel) =>
          `<Relationship Id="${rel.id}" Type="${R_NS}/hyperlink" Target="${escapeXml(rel.url)}" ` +
          `TargetMode="External"/>`,
      )
      .join('');
  }
}

const STYLES_XML =
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="${W_NS}">
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name ` +
  `w:val="Normal"/><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri"/><w:sz ` +
  `w:val="22"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn ` +
  `w:val="Normal"/><w:pPr><w:spacing w:after="160"/></w:pPr><w:rPr><w:b/><w:sz ` +
  `w:val="44"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn ` +
  `w:val="Normal"/><w:pPr><w:keepNext/><w:spacing w:before="320" ` +
  `w:after="120"/></w:pPr><w:rPr><w:b/><w:sz w:val="32"/><w:color w:val="202124"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn ` +
  `w:val="Normal"/><w:pPr><w:keepNext/><w:spacing w:before="240" ` +
  `w:after="100"/></w:pPr><w:rPr><w:b/><w:sz w:val="26"/><w:color w:val="202124"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:basedOn ` +
  `w:val="Normal"/><w:pPr><w:keepNext/><w:spacing w:before="200" ` +
  `w:after="80"/></w:pPr><w:rPr><w:b/><w:i/><w:sz w:val="22"/></w:rPr></w:style>
<w:style w:type="table" w:styleId="TableGrid"><w:name w:val="Table ` +
  `Grid"/><w:tblPr><w:tblBorders><w:top w:val="single" w:sz="4" w:color="B8BCC0"/><w:left ` +
  `w:val="single" w:sz="4" w:color="B8BCC0"/><w:bottom w:val="single" w:sz="4" ` +
  `w:color="B8BCC0"/><w:right w:val="single" w:sz="4" w:color="B8BCC0"/><w:insideH ` +
  `w:val="single" ` +
  `w:sz="4" w:color="B8BCC0"/><w:insideV w:val="single" w:sz="4" ` +
  `w:color="B8BCC0"/></w:tblBorders></w:tblPr></w:style>
</w:styles>`;

const NUMBERING_XML =
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:numbering xmlns:w="${W_NS}">
<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt ` +
  `w:val="bullet"/><w:lvlText w:val="•"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="360" ` +
  `w:hanging="360"/></w:pPr></w:lvl></w:abstractNum>
<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
</w:numbering>`;

/** Serializes notes to genuine .docx bytes (Word, Docs and LibreOffice). */
export async function notesToDocx(notes: Note[]): Promise<Uint8Array> {
  if (!notes.length) throw new Error('There is nothing to export.');
  const writer = new DocxWriter();
  const bodyXml = notes
    .map((note, index) => {
      const xml = writer.noteToBodyXml(note);
      return index < notes.length - 1 ? `${xml}<w:p><w:r><w:br w:type="page"/></w:r></w:p>` : xml;
    })
    .join('');

  const documentXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<w:document xmlns:w="${W_NS}" xmlns:r="${R_NS}"><w:body>${bodyXml}` +
    `<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1134" ` +
    `w:bottom="1134" ` +
    `w:left="1134"/></w:sectPr>` +
    `</w:body></w:document>`;

  const documentRels =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="${REL_NS}">` +
    `<Relationship Id="rId1" Type="${R_NS}/styles" Target="styles.xml"/>` +
    `<Relationship Id="rId2" Type="${R_NS}/numbering" Target="numbering.xml"/>` +
    writer.hyperlinkRelXml() +
    `</Relationships>`;

  const contentTypes =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Types xmlns="${CT_NS}">` +
    `<Default Extension="rels" ` +
    `ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
    `<Default Extension="xml" ContentType="application/xml"/>` +
    `<Override PartName="/word/document.xml" ` +
    `ContentType="application/vnd.openxmlformats-officedocument.` +
    `wordprocessingml.document.main+xml"/>` +
    `<Override PartName="/word/styles.xml" ` +
    `ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>` +
    `<Override PartName="/word/numbering.xml" ` +
    `ContentType="application/vnd.openxmlformats-officedocument.` +
    `wordprocessingml.numbering+xml"/>` +
    `<Override PartName="/docProps/core.xml" ` +
    `ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>` +
    `</Types>`;

  const rootRels =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="${REL_NS}">` +
    `<Relationship Id="rId1" Type="${R_NS}/officeDocument" Target="word/document.xml"/>` +
    `<Relationship Id="rId2" Type="${R_NS}/metadata/core-properties" Target="docProps/core.xml"/>` +
    `</Relationships>`;

  const firstTitle = notes.find((note) => note.title.trim())?.title.trim() ?? t('export.sheetName');
  const coreXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<cp:coreProperties xmlns:cp="${CP_NS}" xmlns:dc="${DC_NS}">` +
    `<dc:title>${escapeXml(firstTitle)}</dc:title>` +
    `<dc:creator>My Board</dc:creator>` +
    `</cp:coreProperties>`;

  return createZipBytes(
    [
      { name: '[Content_Types].xml', data: encoder.encode(contentTypes) },
      { name: '_rels/.rels', data: encoder.encode(rootRels) },
      { name: 'docProps/core.xml', data: encoder.encode(coreXml) },
      { name: 'word/document.xml', data: encoder.encode(documentXml) },
      { name: 'word/styles.xml', data: encoder.encode(STYLES_XML) },
      { name: 'word/numbering.xml', data: encoder.encode(NUMBERING_XML) },
      { name: 'word/_rels/document.xml.rels', data: encoder.encode(documentRels) },
    ],
    false,
  );
}
