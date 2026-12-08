/**
 * @fileoverview Note templates: Markdown files in the vault folder
 * "My Board Templates" become one-click note scaffolds. Optional
 * frontmatter sets labels/color/status/priority/pinned; the body
 * supports {{date}}, {{time}}, {{datetime}}, {{weekday}}, {{title}}
 * tokens and "- [ ]" checklist lines.
 */

import { formatDate } from './i18n';
import { COLORS, NOTE_STATUSES, type NoteColor, type NoteStatus } from './types';

/** Folder holding user templates (created with a starter on first use). */
export const TEMPLATE_FOLDER = 'My Board Templates';

/** Parsed template ready to become a note. */
export interface ParsedTemplate {
  title: string;
  text: string;
  labels: string[];
  color?: NoteColor;
  pinned: boolean;
  status?: NoteStatus;
  priority?: number;
  checklist: Array<{ text: string; checked: boolean }>;
}

/** Replaces {{token}} placeholders with values derived from `now`. */
export function expandTemplateTokens(body: string, now: Date, title: string): string {
  const time = formatDate(now, { hour: 'numeric', minute: '2-digit' });
  const values: Record<string, string> = {
    date: formatDate(now, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }),
    time,
    datetime: `${formatDate(now, { day: 'numeric', month: 'short', year: 'numeric' })} ${time}`,
    weekday: formatDate(now, { weekday: 'long' }),
    title,
    year: String(now.getFullYear()),
    month: String(now.getMonth() + 1).padStart(2, '0'),
    day: String(now.getDate()).padStart(2, '0'),
  };
  return body.replace(/\{\{\s*([A-Za-z]+)\s*\}\}/g, (whole, key: string) =>
    Object.prototype.hasOwnProperty.call(values, key.toLocaleLowerCase())
      ? values[key.toLocaleLowerCase()]
      : whole,
  );
}

/**
 * Parses template Markdown. Frontmatter is a small, fixed subset:
 * `labels: a, b`, `color:`, `pinned: true`, `status:`, `priority:`,
 * `title:`. The first "# heading" becomes the title when no frontmatter
 * title is set; "- [ ]" lines become checklist items.
 */
export function parseTemplate(content: string, fallbackTitle: string, now: Date): ParsedTemplate {
  const text = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
  let meta: Record<string, string> = {};
  let body = text;
  const fm = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (fm) {
    body = text.slice(fm[0].length);
    for (const line of fm[1].split('\n')) {
      const kv = /^([A-Za-z_-]+):\s*(.*)$/.exec(line.trim());
      if (kv) meta[kv[1].toLocaleLowerCase()] = kv[2].trim().replace(/^["']|["']$/g, '');
    }
  }

  let title = meta.title ? expandTemplateTokens(meta.title, now, fallbackTitle) : '';
  body = body.replace(/^\s*#\s+(.+?)\s*$/m, (_m, heading: string) => {
    if (!title) title = expandTemplateTokens(heading.trim(), now, fallbackTitle);
    return '';
  });
  if (!title) title = fallbackTitle;

  const labels = (meta.labels ?? '')
    .split(',')
    .map((l) => l.trim().replace(/^\[/, '').replace(/\]$/, '').trim())
    .filter(Boolean);
  const colorRaw = (meta.color ?? '').toLocaleLowerCase();
  const color = (COLORS as readonly string[]).includes(colorRaw)
    ? (colorRaw as NoteColor)
    : undefined;
  const statusRaw = (meta.status ?? '').toLocaleLowerCase() as NoteStatus;
  const status =
    (NOTE_STATUSES as readonly string[]).includes(statusRaw) && statusRaw !== 'inbox'
      ? statusRaw
      : undefined;
  const priorityParsed = Number(meta.priority);
  const priority =
    Number.isFinite(priorityParsed) && priorityParsed > 0
      ? Math.min(3, Math.round(priorityParsed))
      : undefined;

  const expanded = expandTemplateTokens(body, now, title);
  const textLines: string[] = [];
  const checklist: Array<{ text: string; checked: boolean }> = [];
  for (const rawLine of expanded.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const task = /^- \[([ xX])\]\s+(.*)$/.exec(line);
    if (task) checklist.push({ text: task[2].trim(), checked: task[1].toLowerCase() === 'x' });
    else textLines.push(line);
  }

  return {
    title,
    text: textLines.join('\n\n'),
    labels,
    color,
    pinned: meta.pinned === 'true',
    status,
    priority,
    checklist,
  };
}
