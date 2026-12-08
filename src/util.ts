/**
 * @fileoverview Small shared helpers: dates, file names, MIME types and text escaping.
 */

import { formatDate, formatRelative, t } from './i18n';
import type { Repeat } from './types';

/** RFC4122-ish id with a safe fallback for old WebViews. */
export function makeId(): string {
  const cryptoApi = typeof crypto !== 'undefined' ? crypto : undefined;
  if (cryptoApi && typeof cryptoApi.randomUUID === 'function') {
    return cryptoApi.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

/** Clamps a number into the inclusive range [min, max]. */
export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/** Convert an ISO timestamp into the value a datetime-local input expects. */
export function localDateTimeValue(iso: string | undefined): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const offset = date.getTimezoneOffset() * 60000;
  return new Date(date.getTime() - offset).toISOString().slice(0, 16);
}

/** Formats an ISO timestamp as Today/Tomorrow/date plus time, for reminders. */
export function friendlyDate(iso: string | undefined, now = new Date()): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const sameDay = date.toDateString() === now.toDateString();
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  const isTomorrow = date.toDateString() === tomorrow.toDateString();
  const day = sameDay
    ? t('date.today')
    : isTomorrow
      ? t('date.tomorrow')
      : formatDate(date, { month: 'short', day: 'numeric' });
  return `${day} · ${formatDate(date, { hour: 'numeric', minute: '2-digit' })}`;
}

/** Formats an ISO timestamp as a full localized date and time. */
export function fullDate(iso: string | undefined): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return formatDate(date, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

/** Formats a timestamp as a relative age (for example, "3d ago"). */
export function relativeAge(timestamp: number, now = Date.now()): string {
  const seconds = Math.max(0, Math.floor((now - timestamp) / 1000));
  if (seconds < 60) return t('date.justNow');
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return formatRelative(-minutes, 'minute');
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return formatRelative(-hours, 'hour');
  const days = Math.floor(hours / 24);
  if (days < 7) return formatRelative(-days, 'day');
  return formatDate(new Date(timestamp), { month: 'short', day: 'numeric' });
}

const INVALID_FILE_CHARS = new RegExp(
  '[\\\\/:*?"<>|' + String.fromCharCode(0) + '-' + String.fromCharCode(31) + ']',
  'g',
);

/** Returns a file-name-safe version of the input (invalid characters replaced). */
const WINDOWS_RESERVED_NAMES = new Set([
  'con',
  'prn',
  'aux',
  'nul',
  'com1',
  'com2',
  'com3',
  'com4',
  'com5',
  'com6',
  'com7',
  'com8',
  'com9',
  'lpt1',
  'lpt2',
  'lpt3',
  'lpt4',
  'lpt5',
  'lpt6',
  'lpt7',
  'lpt8',
  'lpt9',
]);

/**
 * Makes a name safe on every filesystem: strips characters invalid on
 * Windows/macOS/Linux, trims leading/trailing dots and spaces (which
 * Windows rejects), prefixes reserved device names, and caps the length
 * so long vault paths stay within Windows' 260-character limit.
 */
export function safeFileName(name: string): string {
  const cleaned = name
    .replace(INVALID_FILE_CHARS, '-')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+/, '')
    .replace(/[.\s]+$/, '')
    .trim();
  const fallback = cleaned || `attachment-${Date.now()}`;
  const firstDot = fallback.indexOf('.');
  const stem = (firstDot === -1 ? fallback : fallback.slice(0, firstDot)).toLocaleLowerCase();
  const named = WINDOWS_RESERVED_NAMES.has(stem) ? `_${fallback}` : fallback;
  if (named.length <= 180) return named;
  const extDot = named.lastIndexOf('.');
  const ext = extDot > 0 ? named.slice(extDot) : '';
  const stemPart = (extDot > 0 ? named.slice(0, extDot) : named).slice(
    0,
    Math.max(1, 180 - ext.length),
  );
  return `${stemPart}${ext}`;
}

/**
 * Copies text to the clipboard, falling back to a temporary textarea and
 * execCommand on platforms/WebViews where the async Clipboard API is
 * unavailable or denied. Returns true when the copy succeeded.
 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Fall through to the legacy path below.
  }
  try {
    const area = document.createElement('textarea');
    area.className = 'mb-clipboard-fallback';
    area.value = text;
    document.body.appendChild(area);
    area.focus();
    area.select();
    const copied = document.execCommand('copy');
    area.remove();
    return copied;
  } catch {
    return false;
  }
}

/** Splits a file name into stem and extension (the extension includes the dot). */
export function splitFileName(name: string): { stem: string; ext: string } {
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return { stem: name, ext: '' };
  return { stem: name.slice(0, dot), ext: name.slice(dot) };
}

const MIME_BY_EXTENSION: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  svg: 'image/svg+xml',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/opus',
  wav: 'audio/wav',
  webm: 'audio/webm',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  pdf: 'application/pdf',
  txt: 'text/plain',
  md: 'text/markdown',
  json: 'application/json',
  zip: 'application/zip',
};

/** Returns the MIME type inferred from a file name extension. */
export function mimeFromName(name: string): string {
  const dot = name.lastIndexOf('.');
  if (dot < 0) return 'application/octet-stream';
  return MIME_BY_EXTENSION[name.slice(dot + 1).toLowerCase()] ?? 'application/octet-stream';
}

/**
 * Advance a reminder while preserving the original calendar day across short
 * months and leap years (e.g. Jan 31 -> Feb 28 -> Mar 31).
 */
export function nextReminderDate(
  current: Date,
  repeat: Repeat,
  anchorDay = current.getDate(),
  anchorMonth = current.getMonth(),
): Date {
  const next = new Date(current);
  const day = clamp(Math.trunc(anchorDay), 1, 31);
  switch (repeat) {
    case 'daily':
      next.setDate(next.getDate() + 1);
      break;
    case 'weekly':
      next.setDate(next.getDate() + 7);
      break;
    case 'monthly': {
      next.setDate(1);
      next.setMonth(next.getMonth() + 1);
      const finalDay = new Date(next.getFullYear(), next.getMonth() + 1, 0).getDate();
      next.setDate(Math.min(day, finalDay));
      break;
    }
    case 'yearly': {
      const year = next.getFullYear() + 1;
      const month = clamp(Math.trunc(anchorMonth), 0, 11);
      const finalDay = new Date(year, month + 1, 0).getDate();
      next.setFullYear(year, month, Math.min(day, finalDay));
      break;
    }
    case 'none':
    default:
      break;
  }
  return next;
}

/** First occurrence strictly after `now`, starting from a stored reminder. */
export function nextOccurrenceAfter(
  iso: string,
  repeat: Repeat,
  anchorDay: number | undefined,
  anchorMonth: number | undefined,
  now = Date.now(),
): Date | undefined {
  const start = new Date(iso);
  if (Number.isNaN(start.getTime())) return undefined;
  if (repeat === 'none') return start.getTime() > now ? start : undefined;
  let next = start;
  let guard = 0;
  while (next.getTime() <= now && guard < 100_000) {
    next = nextReminderDate(next, repeat, anchorDay, anchorMonth);
    guard += 1;
  }
  return next;
}

/** True when the event target is a text field, modal, or other editor. */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return !!target.closest(
    'input, textarea, select, [contenteditable="true"], [contenteditable=""], .modal, .cm-editor',
  );
}

/** Shortens a URL for display: hostname plus a truncated path. */
export function displayUrl(raw: string): string {
  try {
    const url = new URL(raw);
    const path = url.pathname.length > 18 ? `${url.pathname.slice(0, 18)}…` : url.pathname;
    return url.hostname.replace(/^www\./, '') + path;
  } catch {
    return raw;
  }
}

/** Escapes text for safe inclusion in HTML markup. */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Returns the singular or plural form of a word for the given count. */
export function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

/** Encodes bytes as base64 text (chunked so large files cannot overflow the stack). */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/** Decodes base64 text (whitespace tolerated) back to bytes. */
export function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64.replace(/\s+/g, ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * MD5 hex digest (RFC 1321), implemented locally because WebCrypto has no
 * MD5 — Evernote resource hashes are MD5 digests of the resource bytes.
 */
export function md5Hex(bytes: Uint8Array): string {
  const shifts = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9,
    14, 20, 5, 9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10, 15, 21,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
  ];
  const table: number[] = [];
  for (let i = 0; i < 64; i++) {
    table.push(Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) | 0);
  }
  const paddedLength = ((bytes.length + 9 + 63) >> 6) << 6 || 64;
  const padded = new Uint8Array(paddedLength);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLength - 8, (bytes.length * 8) >>> 0, true);
  view.setUint32(paddedLength - 4, Math.floor(bytes.length / 536870912) >>> 0, true);
  let a0 = 0x67452301 | 0;
  let b0 = 0xefcdab89 | 0;
  let c0 = 0x98badcfe | 0;
  let d0 = 0x10325476 | 0;
  const words = new Int32Array(16);
  const rotateLeft = (value: number, shift: number): number =>
    (value << shift) | (value >>> (32 - shift));
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i++) words[i] = view.getInt32(offset + i * 4, true);
    let a = a0;
    let b = b0;
    let c = c0;
    let d = d0;
    for (let i = 0; i < 64; i++) {
      let f: number;
      let g: number;
      if (i < 16) {
        f = (b & c) | (~b & d);
        g = i;
      } else if (i < 32) {
        f = (d & b) | (~d & c);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        f = b ^ c ^ d;
        g = (3 * i + 5) % 16;
      } else {
        f = c ^ (b | ~d);
        g = (7 * i) % 16;
      }
      f = (f + a + table[i] + words[g]) | 0;
      a = d;
      d = c;
      c = b;
      b = (b + rotateLeft(f, shifts[i])) | 0;
    }
    a0 = (a0 + a) | 0;
    b0 = (b0 + b) | 0;
    c0 = (c0 + c) | 0;
    d0 = (d0 + d) | 0;
  }
  const hexWord = (word: number): string =>
    [0, 8, 16, 24].map((shift) => ((word >>> shift) & 0xff).toString(16).padStart(2, '0')).join('');
  return hexWord(a0) + hexWord(b0) + hexWord(c0) + hexWord(d0);
}
