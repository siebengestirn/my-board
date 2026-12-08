/**
 * @fileoverview Local automation rules: pure condition evaluation and
 * action application over notes. Rules run on-device only — when a
 * note is saved through the editor, and on demand over the whole board.
 */

import { reminderDate } from './data';
import { NOTE_STATUSES, type AutomationRule, type Note, type NoteStatus } from './types';
import { makeId } from './util';

const DAY_MS = 86_400_000;

/** Case-insensitive label membership used by label conditions/actions. */
function hasLabel(note: Note, label: string): boolean {
  const wanted = label.trim().toLocaleLowerCase();
  return wanted.length > 0 && note.labels.some((l) => l.toLocaleLowerCase() === wanted);
}

/** Evaluates one rule condition against a note at `now`. */
export function evaluateCondition(rule: AutomationRule, note: Note, now: Date): boolean {
  const value = rule.conditionValue.trim();
  switch (rule.conditionType) {
    case 'labelIncludes':
      return hasLabel(note, value);
    case 'titleContains':
      return value.length > 0 && note.title.toLocaleLowerCase().includes(value.toLocaleLowerCase());
    case 'textContains': {
      const haystack = [note.title, note.text, note.checklist.map((i) => i.text).join('\n')].join(
        '\n',
      );
      return value.length > 0 && haystack.toLocaleLowerCase().includes(value.toLocaleLowerCase());
    }
    case 'statusIs': {
      const wanted = value.toLocaleLowerCase() as NoteStatus;
      const current = note.status ?? 'inbox';
      return (NOTE_STATUSES as readonly string[]).includes(wanted) && current === wanted;
    }
    case 'priorityAtLeast': {
      const wanted = Number(value);
      return Number.isFinite(wanted) && (note.priority ?? 0) >= wanted;
    }
    case 'checklistComplete':
      return note.checklist.length > 0 && note.checklist.every((i) => i.checked);
    case 'hasOpenChecklist':
      return note.checklist.some((i) => !i.checked);
    case 'reminderWithinDays': {
      const days = Number(value);
      if (!Number.isFinite(days) || !note.reminderAt) return false;
      const due = reminderDate(note);
      return due >= now.getTime() - DAY_MS && due <= now.getTime() + days * DAY_MS;
    }
    case 'noLabels':
      return note.labels.length === 0;
    default:
      return false;
  }
}

/**
 * Applies one rule's action to a note in place. Returns true when the
 * note changed (so callers can skip no-op writes).
 */
export function applyAutomationRule(rule: AutomationRule, note: Note): boolean {
  const value = rule.actionValue.trim();
  switch (rule.actionType) {
    case 'addLabel': {
      if (!value || hasLabel(note, value)) return false;
      note.labels.push(value);
      return true;
    }
    case 'removeLabel': {
      const before = note.labels.length;
      note.labels = note.labels.filter((l) => l.toLocaleLowerCase() !== value.toLocaleLowerCase());
      return note.labels.length !== before;
    }
    case 'pin':
      if (note.pinned) return false;
      note.pinned = true;
      return true;
    case 'unpin':
      if (!note.pinned) return false;
      note.pinned = false;
      return true;
    case 'archive':
      if (note.archived || note.trashed) return false;
      note.archived = true;
      return true;
    case 'setStatus': {
      const wanted = value.toLocaleLowerCase() as NoteStatus;
      if (!(NOTE_STATUSES as readonly string[]).includes(wanted)) return false;
      const next = wanted === 'inbox' ? undefined : wanted;
      if (note.status === next) return false;
      note.status = next;
      return true;
    }
    case 'setPriority': {
      const parsed = Number(value);
      if (!Number.isFinite(parsed)) return false;
      const next = Math.round(Math.min(3, Math.max(0, parsed)));
      const current = note.priority ?? 0;
      if (current === next) return false;
      note.priority = next === 0 ? undefined : next;
      return true;
    }
    case 'appendChecklist': {
      if (!value) return false;
      if (note.checklist.some((i) => i.text === value && !i.checked)) return false;
      note.checklist.push({ id: makeId(), text: value, checked: false, indent: 0 });
      return true;
    }
    default:
      return false;
  }
}

/**
 * Runs enabled rules over one note in order (each at most once, so
 * cascades are bounded by the rule count). Returns how many rules fired.
 */
export function applyAutomationsToNote(note: Note, rules: AutomationRule[], now: Date): number {
  if (note.trashed) return 0;
  let applied = 0;
  for (const rule of rules) {
    if (!rule.enabled) continue;
    if (evaluateCondition(rule, note, now) && applyAutomationRule(rule, note)) applied += 1;
  }
  return applied;
}
