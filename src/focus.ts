/**
 * @fileoverview Focus intelligence: an explainable attention ranking
 * over the whole board. Every score point is attributable to a named
 * reason (due dates, priority, status, open tasks, recency, links), so
 * the Focus queue can show its work instead of a black-box order.
 */

import { reminderDate } from './data';
import type { Note } from './types';

const DAY_MS = 86_400_000;

/** One scored note with its human-readable reason codes. */
export interface FocusScore {
  note: Note;
  score: number;
  reasons: string[];
}

/** Extracts wikilink targets (Obsidian [[..]] embeds) from a note. */
export function noteLinkTargets(note: Note): string[] {
  const targets: string[] = [];
  const scan = (text: string): void => {
    for (const match of text.matchAll(/\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g)) {
      const target = match[1].trim().replace(/\.md$/i, '');
      if (target) targets.push(target);
    }
  };
  scan(note.text);
  for (const item of note.checklist) scan(item.text);
  return targets;
}

/** Resolution key for a link target: drops a trailing "(shortid)" suffix. */
function linkKey(target: string): string {
  return target
    .trim()
    .replace(/\s*\([^)]*\)\s*$/, '')
    .toLocaleLowerCase();
}

/** Builds inbound-link counts per note id from every note's wikilinks. */
export function buildInboundLinkCounts(notes: Note[]): Map<string, number> {
  const byKey = new Map<string, string>();
  for (const note of notes) {
    byKey.set(note.id.toLocaleLowerCase(), note.id);
    const shortId = note.id
      .replace(/[^a-z0-9]/gi, '')
      .slice(0, 8)
      .toLocaleLowerCase();
    if (note.title) byKey.set(linkKey(note.title), note.id);
    if (shortId) byKey.set(`${linkKey(note.title)} (${shortId})`.trim(), note.id);
    if (shortId) byKey.set(shortId, note.id);
    const fileStem = `${note.title} (${shortId})`;
    byKey.set(linkKey(fileStem), note.id);
  }
  const counts = new Map<string, number>();
  for (const note of notes) {
    for (const target of noteLinkTargets(note)) {
      const id = byKey.get(linkKey(target)) ?? byKey.get(target.toLocaleLowerCase());
      if (id && id !== note.id) counts.set(id, (counts.get(id) ?? 0) + 1);
    }
  }
  return counts;
}

/** Number of outbound wikilinks in one note. */
export function countOutboundLinks(note: Note): number {
  return noteLinkTargets(note).length;
}

/** Checklist progress as {done, total}. */
export function checklistProgress(note: Note): { done: number; total: number } {
  const done = note.checklist.filter((i) => i.checked).length;
  return { done, total: note.checklist.length };
}

/**
 * Scores one note's claim on attention right now. Higher is sooner.
 * Trashed, archived, private and done notes score 0 (never queued).
 */
export function scoreNote(note: Note, now: Date, inboundLinks: number): FocusScore {
  const reasons: string[] = [];
  if (note.trashed || note.archived || note.privateNote || note.status === 'done') {
    return { note, score: 0, reasons };
  }
  let score = 0;
  const nowMs = now.getTime();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const endOfToday = startOfToday + DAY_MS;

  if (note.reminderAt) {
    const due = reminderDate(note);
    if (due < startOfToday) {
      score += 100 + Math.min(40, Math.floor((startOfToday - due) / DAY_MS) * 5);
      reasons.push('overdue');
    } else if (due < endOfToday) {
      score += 80;
      reasons.push('due-today');
    } else if (due <= nowMs + 3 * DAY_MS) {
      score += 50;
      reasons.push('due-soon');
    } else if (due <= nowMs + 7 * DAY_MS) {
      score += 30;
      reasons.push('due-soon');
    }
  }
  if (note.reminderFollowUpAt && !note.reminderFollowUpNotified) {
    score += 15;
    reasons.push('follow-up');
  }

  const priority = note.priority ?? 0;
  if (priority > 0) {
    score += priority * 12;
    if (priority >= 3) reasons.push('high-priority');
  }

  if (note.status === 'next') {
    score += 25;
    reasons.push('status-next');
  } else if (note.status === 'doing') {
    score += 20;
  } else if (note.status === 'waiting') {
    score += 10;
  }

  if (note.pinned) {
    score += 20;
    reasons.push('pinned');
    if (nowMs - note.updatedAt > 30 * DAY_MS) {
      score += 15;
      reasons.push('stale-pinned');
    }
  }

  const openTasks = note.checklist.filter((i) => !i.checked).length;
  if (openTasks > 0) {
    score += Math.min(openTasks, 10) * 3;
    reasons.push('open-tasks');
  }

  const age = nowMs - note.updatedAt;
  if (age < DAY_MS) {
    score += 10;
    reasons.push('recent');
  } else if (age < 7 * DAY_MS) {
    score += 5;
  }

  if (inboundLinks > 0) {
    score += Math.min(inboundLinks, 10) * 2;
    reasons.push('linked');
  }

  if (note.labels.length === 0 && !note.pinned) {
    score += 5;
    reasons.push('no-labels');
  }

  return { note, score, reasons };
}

/** Top focus candidates across the board, best first. */
export function rankFocusNotes(
  notes: Note[],
  now: Date,
  inbound: Map<string, number>,
  limit = 8,
): FocusScore[] {
  return notes
    .map((note) => scoreNote(note, now, inbound.get(note.id) ?? 0))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || b.note.updatedAt - a.note.updatedAt)
    .slice(0, limit);
}
