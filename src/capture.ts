/**
 * @fileoverview Smart capture: one-line natural syntax parsed into a
 * structured note. Tokens anywhere in the title segment: #label,
 * !1..!3 priority, ~status, @today/@tomorrow/@next-week/@in-N-days/
 * @YYYY-MM-DD reminders. Everything after the first "|" is body;
 * "- [ ]" lines become checklist items.
 */

import { NOTE_STATUSES, type NoteStatus } from './types';

/** Structured result of parsing one smart-capture line. */
export interface CapturedNote {
  title: string;
  text: string;
  labels: string[];
  priority?: number;
  status?: NoteStatus;
  reminderAt?: string;
  checklist: Array<{ text: string; checked: boolean }>;
}

const DAY_MS = 86_400_000;

function dateAt(now: Date, daysAhead: number, hour = 9): Date {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + daysAhead, hour, 0, 0, 0);
  return d;
}

/** Resolves one @date token to an ISO datetime, or null when unknown. */
export function parseReminderToken(token: string, now: Date): string | null {
  const value = token.trim().toLocaleLowerCase();
  if (value === 'today') return dateAt(now, 0).toISOString();
  if (value === 'tomorrow') return dateAt(now, 1).toISOString();
  if (value === 'next-week') return dateAt(now, 7).toISOString();
  const inDays = /^in-(\d+)-days?$/.exec(value);
  if (inDays) return dateAt(now, Number(inDays[1])).toISOString();
  const isoDate = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (isoDate) {
    const d = new Date(Number(isoDate[1]), Number(isoDate[2]) - 1, Number(isoDate[3]), 9, 0, 0, 0);
    return Number.isFinite(d.getTime()) ? d.toISOString() : null;
  }
  return null;
}

/** Parses one smart-capture line into structured note fields. */
export function parseQuickCapture(input: string, now: Date): CapturedNote {
  const pipeAt = input.indexOf('|');
  const head = (pipeAt === -1 ? input : input.slice(0, pipeAt)).trim();
  const rest = pipeAt === -1 ? '' : input.slice(pipeAt + 1);

  const labels: string[] = [];
  let priority: number | undefined;
  let status: NoteStatus | undefined;
  let reminderAt: string | undefined;

  let title = head
    .replace(/#([A-Za-z0-9_][A-Za-z0-9_/-]*)/g, (_m, label: string) => {
      if (!labels.includes(label)) labels.push(label);
      return '';
    })
    .replace(/!([0-3])(?!\d)/g, (_m, level: string) => {
      priority = Number(level) || undefined;
      return '';
    })
    .replace(/~([A-Za-z]+)/g, (whole, word: string) => {
      const candidate = word.toLocaleLowerCase() as NoteStatus;
      if ((NOTE_STATUSES as readonly string[]).includes(candidate)) {
        status = candidate === 'inbox' ? undefined : candidate;
        return '';
      }
      return whole;
    })
    .replace(/@([A-Za-z0-9_-]+)/g, (whole, token: string) => {
      const parsed = parseReminderToken(token, now);
      if (parsed) {
        reminderAt = parsed;
        return '';
      }
      return whole;
    })
    .replace(/\s+/g, ' ')
    .trim();

  const textLines: string[] = [];
  const checklist: Array<{ text: string; checked: boolean }> = [];
  for (const rawLine of rest.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const task = /^- \[([ xX])\]\s+(.*)$/.exec(line);
    if (task) {
      checklist.push({ text: task[2].trim(), checked: task[1].toLowerCase() === 'x' });
    } else {
      textLines.push(line);
    }
  }

  if (!title && textLines.length) {
    title = textLines.shift() ?? '';
  }

  return {
    title,
    text: textLines.join('\n\n'),
    labels,
    priority,
    status,
    reminderAt,
    checklist,
  };
}

export { DAY_MS };
