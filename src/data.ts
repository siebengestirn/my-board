/**
 * @fileoverview Note model helpers: normalization, query parsing, sorting, previews and
 * slim-metadata merging.
 */

import {
  AUTOMATION_ACTIONS,
  AUTOMATION_CONDITIONS,
  COLORS,
  DATA_VERSION,
  MAX_LABELS,
  NOTE_STATUSES,
  REPEATS,
  SORT_MODES,
  type AutomationRule,
  type BoardData,
  type ChecklistItem,
  type Note,
  type NoteColor,
  type NoteStatus,
  type Settings,
  type SortMode,
} from './types';
import { clamp, displayUrl, makeId } from './util';
import { getLocale, t } from './i18n';

/** Default settings used when no saved settings exist. */
export const DEFAULT_SETTINGS: Settings = {
  sortMode: 'custom',
  sortDescending: true,
  layout: 'grid',
  newChecklistItemsAtBottom: false,
  moveCheckedToBottom: false,
  showCompletedChecklistItems: true,
  deleteTrashAfterSevenDays: true,
  longPressSelect: true,
  sidebarPosition: 'left',
  sidebarCollapsed: false,
  boardDensity: 'comfortable',
  confirmBulkDelete: true,
  defaultColor: 'default',
  notesFolder: 'My Board',
  openInNewTabs: true,
  versionHistoryEnabled: true,
  versionHistoryLimit: 50,
  whiteboardSnapToGrid: false,
  whiteboardMinimap: true,
  language: 'auto',
  animateLogo: true,
  linkPreviewFetch: false,
};

/** Returns true when the value is a plain (non-array, non-null) object. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function asFiniteNumber(value: unknown, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function asOptionalNumber(value: unknown): number | undefined {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function asOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** Returns the value when it is one of the allowed strings; otherwise returns the fallback. */
export function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return allowed.includes(value as T) ? (value as T) : fallback;
}

/** Creates an empty note with the given board order and color. */
export function makeNote(order = 0, color: NoteColor = 'default'): Note {
  const now = Date.now();
  return {
    id: makeId(),
    title: '',
    text: '',
    color,
    pinned: false,
    archived: false,
    trashed: false,
    labels: [],
    checklist: [],
    attachments: [],
    reminderRepeat: 'none',
    reminderNotified: false,
    reminderFollowUpNotified: false,
    locked: false,
    privateNote: false,
    createdAt: now,
    updatedAt: now,
    sortOrder: order,
  };
}

/** Returns a deep copy of a note, including checklist items and attachments. */
export function cloneNote(note: Note): Note {
  return {
    ...note,
    labels: [...note.labels],
    checklist: note.checklist.map((item) => ({ ...item })),
    attachments: note.attachments.map((item) => ({ ...item })),
    ...(note.extraFrontmatter ? { extraFrontmatter: { ...note.extraFrontmatter } } : {}),
  };
}

/** De-duplicate label names case-insensitively while preserving first casing. */
export function validStringArray(value: unknown, limit = Number.MAX_SAFE_INTEGER): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const output: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const clean = item.trim();
    const key = clean.toLocaleLowerCase();
    if (!clean || seen.has(key)) continue;
    seen.add(key);
    output.push(clean);
    if (output.length >= limit) break;
  }
  return output;
}

function normalizeChecklist(value: unknown): ChecklistItem[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isRecord).map((item) => ({
    id: asString(item.id) || makeId(),
    text: asString(item.text),
    checked: !!item.checked,
    indent: clamp(Math.trunc(asFiniteNumber(item.indent, 0)), 0, 5),
  }));
}

function normalizeAttachments(value: unknown): Note['attachments'] {
  if (!Array.isArray(value)) return [];
  return value
    .filter(isRecord)
    .map((item) => {
      const path = asString(item.path);
      return {
        path,
        name: asString(item.name) || path || 'Attachment',
        mime: asString(item.mime) || 'application/octet-stream',
      };
    })
    .filter((item) => !!item.path);
}

/** True when a label is the private-vault tag (English or active-locale spelling). */
export function isPrivateTagLabel(label: string): boolean {
  const value = label.trim().toLocaleLowerCase();
  return value === 'private' || value === t('private.tag').trim().toLocaleLowerCase();
}

/**
 * Normalize one note-like object. Returns null for non-objects so callers can
 * safely filter imported JSON, frontmatter, or a whole board file.
 */
export function normalizeNote(rawNote: unknown, index = 0): Note | null {
  if (!isRecord(rawNote)) return null;
  const base = makeNote(index * 1000);
  const legacyReminder = asOptionalString(rawNote.reminder);
  const repeat = oneOf(rawNote.reminderRepeat, REPEATS, 'none');
  const reminderAt =
    asOptionalString(rawNote.reminderAt) ??
    (legacyReminder && !rawNote.reminderNotified ? legacyReminder : undefined);
  const anchorDate = reminderAt ? new Date(reminderAt) : undefined;
  const validAnchor = anchorDate && Number.isFinite(anchorDate.getTime()) ? anchorDate : undefined;
  const storedDay = asOptionalNumber(rawNote.reminderAnchorDay);
  const storedMonth = asOptionalNumber(rawNote.reminderAnchorMonth);
  const createdAt = asFiniteNumber(rawNote.createdAt, base.createdAt);
  const updatedAt = asFiniteNumber(rawNote.updatedAt, base.updatedAt);
  const trashed = !!rawNote.trashed;
  const sortOrder = Number.isFinite(Number(rawNote.sortOrder))
    ? Number(rawNote.sortOrder)
    : -updatedAt;

  const note: Note = {
    id: asString(rawNote.id) || base.id,
    title: asString(rawNote.title),
    text: asString(rawNote.text),
    color: oneOf<NoteColor>(rawNote.color, COLORS, 'default'),
    pinned: !!rawNote.pinned,
    archived: !!rawNote.archived,
    trashed,
    labels: validStringArray(rawNote.labels),
    checklist: normalizeChecklist(rawNote.checklist),
    attachments: normalizeAttachments(rawNote.attachments),
    reminderAt,
    reminderRepeat: repeat,
    reminderAnchorDay:
      storedDay !== undefined && Number.isInteger(storedDay) && storedDay >= 1 && storedDay <= 31
        ? storedDay
        : validAnchor?.getDate(),
    reminderAnchorMonth:
      storedMonth !== undefined &&
      Number.isInteger(storedMonth) &&
      storedMonth >= 0 &&
      storedMonth <= 11
        ? storedMonth
        : validAnchor?.getMonth(),
    reminderNotified: !!rawNote.reminderNotified,
    reminderFollowUpAt: asOptionalString(rawNote.reminderFollowUpAt),
    reminderFollowUpNotified: !!rawNote.reminderFollowUpNotified,
    reminderLastFiredAt: asOptionalNumber(rawNote.reminderLastFiredAt),
    createdAt,
    updatedAt,
    sortOrder,
    trashedAt: asOptionalNumber(rawNote.trashedAt) ?? (trashed ? Date.now() : undefined),
    trashedFromArchived: !!rawNote.trashedFromArchived || (trashed && !!rawNote.archived),
    locked: !!rawNote.locked,
    // Canonical private rule: the flag OR the Private tag (either signal,
    // in any locale spelling) vaults the note. An externally edited file
    // carrying only the tag must not load as a visible ordinary note.
    privateNote:
      !!rawNote.privateNote ||
      validStringArray(rawNote.labels).some((label) => isPrivateTagLabel(label)),
    ...(isRecord(rawNote.extraFrontmatter)
      ? { extraFrontmatter: { ...rawNote.extraFrontmatter } }
      : {}),
  };

  const keepId = asOptionalString(rawNote.keepId);
  if (keepId) note.keepId = keepId;
  const syncId = asOptionalString(rawNote.syncId);
  if (syncId) note.syncId = syncId;
  const syncServerId = asOptionalString(rawNote.syncServerId);
  if (syncServerId) note.syncServerId = syncServerId;
  const syncTextId = asOptionalString(rawNote.syncTextId);
  if (syncTextId) note.syncTextId = syncTextId;
  const cardSizeRaw = asOptionalString(rawNote.cardSize);
  if (cardSizeRaw === 's' || cardSizeRaw === 'm' || cardSizeRaw === 'l') {
    note.cardSize = cardSizeRaw;
  }
  if (rawNote.whiteboard === true) note.whiteboard = true;
  const statusRaw = asOptionalString(rawNote.status);
  if (statusRaw && (NOTE_STATUSES as readonly string[]).includes(statusRaw)) {
    note.status = statusRaw as NoteStatus;
  }
  const priorityRaw = asOptionalNumber(rawNote.priority);
  if (priorityRaw !== undefined) {
    const priority = Math.round(Math.min(3, Math.max(0, priorityRaw)));
    if (priority > 0) note.priority = priority;
  }

  // Trash never keeps the archived flag set; the origin is remembered above.
  if (note.trashed) note.archived = false;
  return note;
}

/** Validates automation rules from saved settings (unknown kinds dropped). */
export function normalizeAutomations(raw: unknown): AutomationRule[] {
  if (!Array.isArray(raw)) return [];
  const rules: AutomationRule[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const conditionType = asOptionalString(entry.conditionType);
    const actionType = asOptionalString(entry.actionType);
    if (!conditionType || !(AUTOMATION_CONDITIONS as readonly string[]).includes(conditionType))
      continue;
    if (!actionType || !(AUTOMATION_ACTIONS as readonly string[]).includes(actionType)) continue;
    rules.push({
      id: asOptionalString(entry.id) ?? makeId(),
      name: asOptionalString(entry.name) ?? '',
      enabled: entry.enabled !== false,
      conditionType: conditionType as AutomationRule['conditionType'],
      conditionValue: asString(entry.conditionValue),
      actionType: actionType as AutomationRule['actionType'],
      actionValue: asString(entry.actionValue),
    });
    if (rules.length >= 100) break;
  }
  return rules;
}

/**
 * Accepts v1 data (no explicit version), v2 data, and hand-edited data.
 * Unknown keys are dropped so a bad field can never poison the whole board.
 */
export function normalizeData(raw: unknown): BoardData {
  const source = isRecord(raw) ? raw : {};
  const rawSettings = isRecord(source.settings) ? source.settings : {};

  const settings: Settings = {
    sortMode: oneOf<SortMode>(rawSettings.sortMode, SORT_MODES, DEFAULT_SETTINGS.sortMode),
    sortDescending:
      typeof rawSettings.sortDescending === 'boolean'
        ? rawSettings.sortDescending
        : DEFAULT_SETTINGS.sortDescending,
    layout: oneOf(rawSettings.layout, ['grid', 'list', 'table'] as const, DEFAULT_SETTINGS.layout),
    newChecklistItemsAtBottom:
      typeof rawSettings.newChecklistItemsAtBottom === 'boolean'
        ? rawSettings.newChecklistItemsAtBottom
        : DEFAULT_SETTINGS.newChecklistItemsAtBottom,
    moveCheckedToBottom:
      typeof rawSettings.moveCheckedToBottom === 'boolean'
        ? rawSettings.moveCheckedToBottom
        : DEFAULT_SETTINGS.moveCheckedToBottom,
    showCompletedChecklistItems:
      typeof rawSettings.showCompletedChecklistItems === 'boolean'
        ? rawSettings.showCompletedChecklistItems
        : DEFAULT_SETTINGS.showCompletedChecklistItems,
    deleteTrashAfterSevenDays:
      typeof rawSettings.deleteTrashAfterSevenDays === 'boolean'
        ? rawSettings.deleteTrashAfterSevenDays
        : DEFAULT_SETTINGS.deleteTrashAfterSevenDays,
    longPressSelect:
      typeof rawSettings.longPressSelect === 'boolean'
        ? rawSettings.longPressSelect
        : DEFAULT_SETTINGS.longPressSelect,
    sidebarPosition: oneOf(
      rawSettings.sidebarPosition,
      ['left', 'right', 'top', 'bottom'] as const,
      DEFAULT_SETTINGS.sidebarPosition,
    ),
    sidebarCollapsed:
      typeof rawSettings.sidebarCollapsed === 'boolean'
        ? rawSettings.sidebarCollapsed
        : DEFAULT_SETTINGS.sidebarCollapsed,
    boardDensity: oneOf(
      rawSettings.boardDensity,
      ['compact', 'comfortable', 'large'] as const,
      DEFAULT_SETTINGS.boardDensity,
    ),
    confirmBulkDelete:
      typeof rawSettings.confirmBulkDelete === 'boolean'
        ? rawSettings.confirmBulkDelete
        : DEFAULT_SETTINGS.confirmBulkDelete,
    defaultColor: oneOf(rawSettings.defaultColor, COLORS, DEFAULT_SETTINGS.defaultColor),
    notesFolder:
      typeof rawSettings.notesFolder === 'string' && rawSettings.notesFolder.trim()
        ? rawSettings.notesFolder.trim()
        : DEFAULT_SETTINGS.notesFolder,
    versionHistoryEnabled:
      typeof rawSettings.versionHistoryEnabled === 'boolean'
        ? rawSettings.versionHistoryEnabled
        : DEFAULT_SETTINGS.versionHistoryEnabled,
    openInNewTabs:
      typeof rawSettings.openInNewTabs === 'boolean'
        ? rawSettings.openInNewTabs
        : DEFAULT_SETTINGS.openInNewTabs,
    versionHistoryLimit: Math.round(
      clamp(
        asFiniteNumber(rawSettings.versionHistoryLimit, DEFAULT_SETTINGS.versionHistoryLimit),
        5,
        200,
      ),
    ),
    whiteboardSnapToGrid:
      typeof rawSettings.whiteboardSnapToGrid === 'boolean'
        ? rawSettings.whiteboardSnapToGrid
        : DEFAULT_SETTINGS.whiteboardSnapToGrid,
    whiteboardMinimap:
      typeof rawSettings.whiteboardMinimap === 'boolean'
        ? rawSettings.whiteboardMinimap
        : DEFAULT_SETTINGS.whiteboardMinimap,
    language:
      typeof rawSettings.language === 'string' && rawSettings.language
        ? rawSettings.language
        : 'auto',
    animateLogo:
      typeof rawSettings.animateLogo === 'boolean'
        ? rawSettings.animateLogo
        : DEFAULT_SETTINGS.animateLogo,
    linkPreviewFetch:
      typeof rawSettings.linkPreviewFetch === 'boolean'
        ? rawSettings.linkPreviewFetch
        : DEFAULT_SETTINGS.linkPreviewFetch,
  };
  const pinHash = asOptionalString(rawSettings.privatePinHash);
  if (pinHash) settings.privatePinHash = pinHash;
  const pinSalt = asOptionalString(rawSettings.privatePinSalt);
  if (pinSalt) settings.privatePinSalt = pinSalt;
  settings.automations = normalizeAutomations(rawSettings.automations);
  if (typeof rawSettings.automationsEnabled === 'boolean') {
    settings.automationsEnabled = rawSettings.automationsEnabled;
  }

  const rawNotes = Array.isArray(source.notes) ? source.notes : [];
  const notes: Note[] = rawNotes
    .map((rawNote, index) => normalizeNote(rawNote, index))
    .filter((note): note is Note => note !== null);

  const labels = validStringArray(source.labels, MAX_LABELS);
  for (const note of notes) {
    const canonical: string[] = [];
    for (const label of note.labels) {
      let match = labels.find(
        (existing) => existing.toLocaleLowerCase() === label.toLocaleLowerCase(),
      );
      if (!match && labels.length < MAX_LABELS) {
        labels.push(label);
        match = label;
      }
      if (match && !canonical.includes(match)) canonical.push(match);
    }
    note.labels = canonical;
  }

  return {
    version: DATA_VERSION,
    notes,
    labels,
    settings,
    storage: source.storage === 'markdown' ? 'markdown' : 'json',
    migratedAt: asOptionalNumber(source.migratedAt),
  };
}

/** Returns the display title: the title, else the first text line, checklist item or attachment
 * name.
 */
export function noteDisplayTitle(note: Note): string {
  if (note.title.trim()) return note.title.trim();
  if (note.text.trim()) return note.text.trim().split(/\r?\n/)[0].slice(0, 80);
  if (note.checklist.length) {
    const first = note.checklist.find((item) => item.text.trim());
    if (first) return first.text.trim().slice(0, 80);
  }
  if (note.attachments.length) return note.attachments[0].name;
  return t('common.untitledNote');
}

/** Returns a sorted copy of the notes; pinned notes sort first in custom order. */
export function sortNotes(
  notes: Note[],
  mode: SortMode,
  descending: boolean,
  pinnedFirst = true,
): Note[] {
  const factor = descending ? -1 : 1;
  const copy = [...notes];
  if (mode === 'custom') {
    copy.sort(
      (a, b) =>
        (pinnedFirst ? Number(b.pinned) - Number(a.pinned) : 0) || a.sortOrder - b.sortOrder,
    );
    return copy;
  }
  if (mode === 'title') {
    copy.sort(
      (a, b) =>
        (pinnedFirst ? Number(b.pinned) - Number(a.pinned) : 0) ||
        factor *
          noteDisplayTitle(a).localeCompare(noteDisplayTitle(b), getLocale(), {
            sensitivity: 'base',
          }),
    );
    return copy;
  }
  const field = mode === 'created' ? 'createdAt' : 'updatedAt';
  copy.sort(
    (a, b) =>
      (pinnedFirst ? Number(b.pinned) - Number(a.pinned) : 0) || factor * (a[field] - b[field]),
  );
  return copy;
}

/** A parsed search query: free-text tokens, quoted phrases and structural filters. */
export interface ParsedQuery {
  tokens: string[];
  labels: string[];
  flags: Set<string>;
  colors: Set<string>;
}

function tokenize(query: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (const char of query) {
    if (quote) {
      if (char === quote) quote = null;
      else current += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (/\s/.test(char)) {
      if (current) tokens.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  if (current) tokens.push(current);
  return tokens;
}

/** Mini search grammar: free text, #label, label:"x y", is:flag, color:name. */
export function parseQuery(query: string): ParsedQuery {
  const parsed: ParsedQuery = {
    tokens: [],
    labels: [],
    flags: new Set(),
    colors: new Set(),
  };
  for (const token of tokenize(query.trim())) {
    const lower = token.toLocaleLowerCase();
    if (lower.startsWith('#') && token.length > 1) {
      parsed.labels.push(token.slice(1).toLocaleLowerCase());
    } else if (lower.startsWith('label:') && token.length > 6) {
      parsed.labels.push(token.slice(6).toLocaleLowerCase());
    } else if (lower.startsWith('is:') && token.length > 3) {
      parsed.flags.add(token.slice(3).toLocaleLowerCase());
    } else if (lower.startsWith('color:') && token.length > 6) {
      parsed.colors.add(token.slice(6).toLocaleLowerCase());
    } else {
      parsed.tokens.push(lower);
    }
  }
  return parsed;
}

/** Returns the concatenated searchable text of a note (title, labels, checklist, attachments,
 * body).
 */
export function noteSearchText(note: Note): string {
  return [
    note.title,
    note.text,
    ...note.checklist.map((item) => item.text),
    ...note.labels,
    ...note.attachments.map((item) => item.name),
  ]
    .join(' ')
    .toLocaleLowerCase();
}

/** Label / color / is: filters only — the non-text half of a query. */
export function matchesStructuralFilters(note: Note, parsed: ParsedQuery): boolean {
  for (const label of parsed.labels) {
    if (!note.labels.some((entry) => entry.toLocaleLowerCase() === label)) return false;
  }
  for (const color of parsed.colors) {
    if (note.color !== color) return false;
  }
  for (const flag of parsed.flags) {
    switch (flag) {
      case 'pinned':
        if (!note.pinned) return false;
        break;
      case 'unpinned':
        if (note.pinned) return false;
        break;
      case 'checklist':
      case 'list':
        if (!note.checklist.length) return false;
        break;
      case 'text':
        if (note.checklist.length) return false;
        break;
      case 'image':
        if (!note.attachments.some((item) => item.mime.startsWith('image/'))) return false;
        break;
      case 'audio':
        if (!note.attachments.some((item) => item.mime.startsWith('audio/'))) return false;
        break;
      case 'file':
        if (!note.attachments.length) return false;
        break;
      case 'reminder':
        if (!note.reminderAt && !note.reminderFollowUpAt) return false;
        break;
      case 'untagged':
        if (note.labels.length) return false;
        break;
      case 'hasattachment':
        if (!note.attachments.length) return false;
        break;
      default:
        // Unknown is: flags are ignored instead of hiding every note.
        break;
    }
  }
  return true;
}

/** Returns true when the note satisfies the query's structural (non-text) filters. */
export function matchesQuery(note: Note, parsed: ParsedQuery): boolean {
  if (!matchesStructuralFilters(note, parsed)) return false;
  if (!parsed.tokens.length) return true;
  const haystack = noteSearchText(note);
  return parsed.tokens.every((token) => haystack.includes(token));
}

/**
 * Cheap one-pass Markdown → plain-text reduction for card previews that
 * have not been rich-rendered yet: headings, emphasis, links and tables
 * lose their syntax but keep their words.
 */
function bareLinkTarget(target: string): string {
  const base = target.split('/').pop() ?? target;
  return base.replace(/\.md$/i, '').replace(/\s+\([a-z0-9-]{4,}\)$/i, '');
}

/** Reduces Markdown to the plain text shown on card previews before rich rendering. */
export function plainPreviewText(markdown: string): string {
  const lines: string[] = [];
  for (const rawLine of markdown.split(/\r\n|\r|\n/)) {
    const trimmed = rawLine.trim();
    if (/^\|?[\s:|-]+\|?$/.test(trimmed) && trimmed.includes('-') && trimmed.includes('|')) {
      continue; // table separator row
    }
    let line = rawLine;
    if (trimmed.startsWith('|') && trimmed.endsWith('|') && trimmed.length > 1) {
      line = trimmed
        .slice(1, -1)
        .split('|')
        .map((cell) => cell.trim())
        .join('  ·  ');
    }
    line = line
      .replace(/!\[\[([^\]|]+)(?:\|([^\]]*))?\]\]/g, (_m, target: string, alias?: string) =>
        alias?.trim() ? alias : bareLinkTarget(target),
      )
      .replace(/\[\[([^\]|]+)(?:\|([^\]]*))?\]\]/g, (_m, target: string, alias?: string) =>
        alias?.trim() ? alias : bareLinkTarget(target),
      )
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/<((?:https?:\/\/)[^>\s]+)>/g, (_m, url: string) => displayUrl(url))
      .replace(/https?:\/\/[^\s)\]]+/g, (url) => displayUrl(url))
      .replace(/<[^>]+>/g, '')
      .replace(/`+([^`]*)`+/g, '$1')
      .replace(/(\*\*|__)([\s\S]*?)\1/g, '$2')
      .replace(/~~([^~]*)~~/g, '$1')
      .replace(/==([^=]*)==/g, '$1')
      .replace(/(^|\s)\*([^*\s][^*]*)\*/g, '$1$2')
      .replace(/^\s{0,3}#{1,6}\s+/, '')
      .replace(/^\s{0,3}>\s?/, '')
      .replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, '')
      .replace(/\s+$/g, '');
    if (line.trim() || lines.length) lines.push(line);
  }
  return lines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Returns the effective reminder time in ms (primary, else follow-up), or 0. */
export function reminderDate(note: Note): number {
  const iso = note.reminderAt ?? note.reminderFollowUpAt;
  if (!iso) return Number.MAX_SAFE_INTEGER;
  const time = new Date(iso).getTime();
  return Number.isFinite(time) ? time : Number.MAX_SAFE_INTEGER;
}

/** Returns whole days left before a trashed note is permanently deleted. */
export function trashDaysLeft(note: Note, now = Date.now()): number {
  if (!note.trashedAt) return 7;
  return Math.max(0, 7 - Math.floor((now - note.trashedAt) / (24 * 60 * 60 * 1000)));
}

/** Compares two notes by display title, then by body text. */
export function compareNoteText(a: Note, b: Note): number {
  return noteDisplayTitle(a).localeCompare(noteDisplayTitle(b), getLocale(), {
    sensitivity: 'base',
  });
}

/** Make custom order dense without changing relative order. */
export function renumberCustomOrder(notes: Note[]): void {
  const sorted = [...notes]
    .filter((note) => !note.archived && !note.trashed)
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || a.sortOrder - b.sortOrder);
  sorted.forEach((note, index) => {
    note.sortOrder = index * 1000;
  });
}

/**
 * The sliver of data.json that remains once notes live as Markdown files:
 * settings + the label registry. Two devices both hold a copy (via vault
 * sync), so writes merge three-way against the last mutually-known state
 * (`base`) instead of blindly overwriting: a setting only this device
 * changed wins locally, a setting only the other device changed is kept,
 * and labels are unioned so a rename/creation on either device survives.
 */
export interface BoardMetaSlim {
  version: number;
  labels: string[];
  settings: Settings;
  storage?: string;
  migratedAt?: number;
}

/** Merges slim board metadata from two devices against their shared base state. */
export function mergeBoardMeta(
  base: BoardMetaSlim,
  local: BoardMetaSlim,
  remote: BoardMetaSlim,
): BoardMetaSlim {
  const mergedSettings: Record<string, unknown> = { ...local.settings };
  for (const key of Object.keys(local.settings) as Array<keyof Settings>) {
    const localValue = local.settings[key] as unknown;
    const baseValue = base.settings[key] as unknown;
    mergedSettings[key] =
      JSON.stringify(localValue) !== JSON.stringify(baseValue) ? localValue : remote.settings[key];
  }
  const settings = mergedSettings as unknown as Settings;

  const labels: string[] = [];
  const seen = new Set<string>();
  for (const label of [...local.labels, ...remote.labels]) {
    const folded = label.toLocaleLowerCase();
    if (seen.has(folded)) continue;
    seen.add(folded);
    if (labels.length < MAX_LABELS) labels.push(label);
  }

  return {
    version: local.version,
    labels,
    settings,
    storage: local.storage ?? remote.storage,
    migratedAt: local.migratedAt ?? remote.migratedAt,
  };
}
