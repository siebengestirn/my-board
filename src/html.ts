/**
 * @fileoverview Markdown → HTML for rich-text clipboard interop: paste a My Board note
 * into Google Docs, Word, OneNote or an email with its formatting intact.
 * Covers headings, emphasis, code, links,
 * images, lists, quotes, task lists and tables.
 */

import { parseMarkdownTable } from './tables';
import { isSafeImageUrl, isSafeLinkUrl } from './url-safety';
import { displayUrl } from './util';

/** Escapes text for safe inclusion in HTML markup. */
export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function inlineHtml(text: string): string {
  const codeSpans: string[] = [];
  let result = text.replace(/`([^`]+)`/g, (_, code: string) => {
    codeSpans.push(`<code>${escapeHtml(code)}</code>`);
    return `\u0000${codeSpans.length - 1}\u0000`;
  });
  result = escapeHtml(result)
    // Restore the few inline HTML tags notes commonly carry.
    .replace(/&lt;u&gt;/gi, '<u>')
    .replace(/&lt;\/u&gt;/gi, '</u>')
    // URLs are scheme-validated before becoming markup: an exported note
    // must never turn untrusted Markdown into an executable link or image.
    // Unsafe destinations degrade to their (already escaped) label text.
    .replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_whole, alt: string, url: string) =>
      isSafeImageUrl(url) ? `<img alt="${alt}" src="${url}">` : alt,
    )
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_whole, label: string, url: string) =>
      isSafeLinkUrl(url) ? `<a href="${url}">${label}</a>` : label,
    )
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/__([^_]+)__/g, '<strong>$1</strong>')
    .replace(/==([^=]+)==/g, '<mark>$1</mark>')
    .replace(/~~([^~]+)~~/g, '<s>$1</s>')
    .replace(/(^|[^\w*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>')
    .replace(/&lt;((?:https?:\/\/)[^&\s]+)&gt;/g, '<a href="$1">$1</a>');
  const restorePattern = new RegExp(
    `${String.fromCharCode(0)}(\\d+)${String.fromCharCode(0)}`,
    'g',
  );
  return result.replace(restorePattern, (_, index: string) => codeSpans[Number(index)] ?? '');
}

const SEPARATOR_RE = /^\|?[\s:|-]+\|?$/;

/** Converts the supported Markdown subset to an HTML fragment. */
export function markdownToHtml(markdown: string): string {
  const lines = markdown.split(/\r\n|\r|\n/);
  const out: string[] = [];
  let index = 0;

  const isTableStart = (at: number): boolean =>
    at + 1 < lines.length &&
    lines[at].includes('|') &&
    SEPARATOR_RE.test(lines[at + 1].trim()) &&
    lines[at + 1].includes('-');

  while (index < lines.length) {
    const line = lines[index];
    const trimmed = line.trim();
    if (!trimmed) {
      index += 1;
      continue;
    }

    if (isTableStart(index)) {
      const block: string[] = [];
      while (index < lines.length && lines[index].trim().includes('|')) {
        block.push(lines[index]);
        index += 1;
      }
      const parsed = parseMarkdownTable(block.join('\n'));
      if (parsed) {
        const head = parsed.headers.map((cell) => `<th>${inlineHtml(cell)}</th>`).join('');
        const body = parsed.rows
          .map((row) => `<tr>${row.map((cell) => `<td>${inlineHtml(cell)}</td>`).join('')}</tr>`)
          .join('');
        out.push(
          `<table border="1" cellspacing="0" ` +
            `cellpadding="4"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`,
        );
      }
      continue;
    }

    const heading = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (heading) {
      const level = Math.min(6, heading[1].length);
      out.push(`<h${level}>${inlineHtml(heading[2])}</h${level}>`);
      index += 1;
      continue;
    }

    if (/^---+$/.test(trimmed) || /^\*\*\*+$/.test(trimmed)) {
      out.push('<hr>');
      index += 1;
      continue;
    }

    if (/^\s*[-*+]\s+/.test(line) || /^\s*\d+[.)]\s+/.test(line)) {
      const ordered = /^\s*\d+[.)]\s+/.test(line);
      const items: string[] = [];
      while (
        index < lines.length &&
        (/^\s*[-*+]\s+/.test(lines[index]) || /^\s*\d+[.)]\s+/.test(lines[index]))
      ) {
        const itemLine = lines[index].replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '');
        const task = /^\[( |x|X)\]\s+(.*)$/.exec(itemLine);
        if (task) {
          items.push(
            `<li>${task[1].toLocaleLowerCase() === 'x' ? '☑' : '☐'} ` +
              `${inlineHtml(task[2])}</li>`,
          );
        } else {
          items.push(`<li>${inlineHtml(itemLine)}</li>`);
        }
        index += 1;
      }
      out.push(ordered ? `<ol>${items.join('')}</ol>` : `<ul>${items.join('')}</ul>`);
      continue;
    }

    if (trimmed.startsWith('>')) {
      const quoted: string[] = [];
      while (index < lines.length && lines[index].trim().startsWith('>')) {
        quoted.push(lines[index].trim().replace(/^>\s?/, ''));
        index += 1;
      }
      out.push(`<blockquote>${quoted.map((entry) => inlineHtml(entry)).join('<br>')}</blockquote>`);
      continue;
    }

    if (/^(```|~~~)/.test(trimmed)) {
      const fence = trimmed.slice(0, 3);
      const codeLines: string[] = [];
      index += 1;
      while (index < lines.length && !lines[index].trim().startsWith(fence)) {
        codeLines.push(lines[index]);
        index += 1;
      }
      index += 1; // closing fence (or EOF)
      out.push(`<pre>${escapeHtml(codeLines.join('\n'))}</pre>`);
      continue;
    }

    // Paragraph: gather until a blank line or a block starter.
    const paragraph: string[] = [trimmed];
    index += 1;
    while (index < lines.length) {
      const next = lines[index].trim();
      if (!next || isTableStart(index) || /^(#{1,6})\s+/.test(next) || next.startsWith('>')) break;
      paragraph.push(next);
      index += 1;
    }
    out.push(`<p>${paragraph.map((entry) => inlineHtml(entry)).join('<br>')}</p>`);
  }

  return out.join('\n');
}

/**
 * Rewrites rendered links so no full URL is ever shown by default: bare
 * autolinks collapse to a compact pill (shortened host + path, full URL in
 * the hover title); named links and wikilinks keep their rendered label.
 * With pillAllLinks, every anchor gets the pill style (editor Live Preview).
 */
export function prettifyRenderedLinks(container: Element, pillAllLinks = false): void {
  container.querySelectorAll('a').forEach((anchor) => {
    const el = anchor;
    const href = el.getAttribute('href') ?? '';
    const text = (el.textContent ?? '').trim();
    const isExternal = /^(?:https?:)?\/\//i.test(href);
    const isAutolink =
      isExternal &&
      (text === href || /^https?:\/\//i.test(text) || text === href.replace(/^https?:\/\//i, ''));
    if (isAutolink) {
      el.classList.add('mb-live-link');
      el.textContent = displayUrl(href);
      el.title = href;
    } else if (pillAllLinks) {
      el.classList.add('mb-live-link');
    }
  });
}
