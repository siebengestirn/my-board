/**
 * @fileoverview Google Takeout JSON conversion into local notes.
 */

import { makeNote, oneOf } from './data';
import {
  annotationsToMarkdown,
  htmlToMarkdown,
  type GoogleKeepAnnotation,
} from './google_keep_html';
import { COLORS, type Note, type NoteColor, type TakeoutAttachmentRef } from './types';
import { clamp, makeId } from './util';

const KEEP_COLOR_MAP: Record<string, NoteColor> = {
  DEFAULT: 'default',
  WHITE: 'default',
  RED: 'coral',
  CORAL: 'coral',
  ORANGE: 'peach',
  PEACH: 'peach',
  YELLOW: 'sand',
  SAND: 'sand',
  GREEN: 'mint',
  MINT: 'mint',
  TEAL: 'sage',
  SAGE: 'sage',
  BLUE: 'blue',
  CERULEAN: 'blue',
  PURPLE: 'lavender',
  LAVENDER: 'lavender',
  FUCHSIA: 'pink',
  PINK: 'pink',
  BROWN: 'peach',
  GRAY: 'gray',
  GREY: 'gray',
};

interface GoogleKeepListEntry {
  text?: unknown;
  textHtml?: unknown;
  isChecked?: unknown;
}

interface GoogleKeepJson {
  [key: string]: unknown;
}

/** Returns true when the value is a plain (non-array, non-null) object. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Returns true when the value has the shape of a Google Takeout note. */
export function isKeepNoteJson(raw: unknown): raw is GoogleKeepJson {
  if (!isRecord(raw)) return false;
  const hasBody =
    typeof raw.textContent === 'string' ||
    typeof raw.textContentHtml === 'string' ||
    Array.isArray(raw.listContent);
  const hasMeta =
    'createdTimestampUsec' in raw ||
    'userEditedTimestampUsec' in raw ||
    typeof raw.color === 'string' ||
    'isArchived' in raw ||
    'isPinned' in raw ||
    'isTrashed' in raw;
  return hasBody && hasMeta;
}

function textFromHtml(html: unknown, fallback: string): string {
  if (typeof html !== 'string' || !html.trim()) return fallback;
  const converted = htmlToMarkdown(html);
  if (!converted) return fallback;
  // If the converter lost most of the content (unusual markup), prefer plain text.
  const plainLength = fallback.replace(/\s+/g, '').length;
  const convertedLength = converted.replace(/[#*_~`<>[\]()\s-]/g, '').length;
  if (plainLength > 20 && convertedLength < plainLength * 0.5) return fallback;
  return converted;
}

function timestampFromUsec(value: unknown, fallback: number): number {
  const usec = Number(value);
  if (!Number.isFinite(usec) || usec <= 0) return fallback;
  // Keep exports microseconds; tolerate exports that already use milliseconds.
  return usec > 1e14 ? Math.round(usec / 1000) : Math.round(usec);
}

function labelsFrom(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const labels: string[] = [];
  for (const entry of raw) {
    const entryValue: unknown = entry;
    const name: unknown = isRecord(entryValue) ? entryValue.name : entryValue;
    if (typeof name !== 'string') continue;
    const clean = name.trim();
    const key = clean.toLocaleLowerCase();
    if (!clean || seen.has(key)) continue;
    seen.add(key);
    labels.push(clean);
  }
  return labels;
}

function annotationsFrom(raw: unknown): GoogleKeepAnnotation[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(isRecord).map((entry) => ({
    title: typeof entry.title === 'string' ? entry.title : undefined,
    url: typeof entry.url === 'string' ? entry.url : undefined,
    description: typeof entry.description === 'string' ? entry.description : undefined,
    source: typeof entry.source === 'string' ? entry.source : undefined,
  }));
}

/** Options controlling Takeout note conversion. */
export interface ParseOptions {
  /** Monotonic board order for the imported note. */
  order: number;
  /** Stable identity used to make re-imports idempotent. */
  keepId: string;
  now?: number;
}

/**
 * Convert one Takeout JSON note. Attachments are returned separately because
 * the caller must copy those files into the vault before they can be linked.
 */
export function parseGoogleKeepNote(
  raw: unknown,
  options: ParseOptions,
): { note: Note; attachmentRefs: TakeoutAttachmentRef[] } | undefined {
  if (!isKeepNoteJson(raw)) return undefined;
  const now = options.now ?? Date.now();
  const created = timestampFromUsec(raw.createdTimestampUsec, now);
  const updated = timestampFromUsec(raw.userEditedTimestampUsec, created);
  const note = makeNote(options.order);
  note.keepId = options.keepId;
  note.title = typeof raw.title === 'string' ? raw.title.trim() : '';
  note.color = oneOf(
    KEEP_COLOR_MAP[(typeof raw.color === 'string' ? raw.color : 'DEFAULT').toUpperCase()],
    COLORS,
    'default',
  );
  note.pinned = !!raw.isPinned;
  note.trashed = !!raw.isTrashed;
  note.archived = !!raw.isArchived && !note.trashed;
  note.createdAt = created;
  note.updatedAt = updated;
  note.sortOrder = -updated;
  note.labels = labelsFrom(raw.labels);

  const list = Array.isArray(raw.listContent) ? (raw.listContent as GoogleKeepListEntry[]) : [];
  if (list.length) {
    note.checklist = list.filter(isRecord).map((entry) => {
      const plain = typeof entry.text === 'string' ? entry.text : '';
      const text = textFromHtml(entry.textHtml, plain).replace(/\n+/g, ' ').trim();
      return {
        id: makeId(),
        text,
        checked: !!entry.isChecked,
        indent: 0,
      };
    });
  }

  const plainText =
    typeof raw.textContent === 'string' ? raw.textContent.replace(/\r\n?/g, '\n') : '';
  const body = textFromHtml(raw.textContentHtml, plainText).trim();
  const annotationMarkdown = annotationsToMarkdown(annotationsFrom(raw.annotations));
  note.text = [body, annotationMarkdown].filter(Boolean).join('\n\n').trim();

  if (note.trashed) {
    // Takeout can contain notes that were trashed long before the export.
    // Give the user the full seven-day recovery window from import time.
    note.trashedAt = now;
    note.trashedFromArchived = false;
  }

  const attachmentRefs: TakeoutAttachmentRef[] = [];
  if (Array.isArray(raw.attachments)) {
    for (const entry of raw.attachments) {
      if (!isRecord(entry)) continue;
      const filePath = typeof entry.filePath === 'string' ? entry.filePath : '';
      if (!filePath) continue;
      attachmentRefs.push({
        filePath,
        mimetype: typeof entry.mimetype === 'string' ? entry.mimetype : '',
      });
    }
  }

  return { note, attachmentRefs };
}

/** Keep's HTML sometimes encodes the same body as textContent; useful for tests. */
export function normalizeKeepHtmlForTest(html: string): string {
  return htmlToMarkdown(html);
}

/** Clamp an indent from imported nested lists (Keep export currently flattens). */
export function clampImportedIndent(value: number): number {
  return clamp(Math.trunc(value), 0, 5);
}
