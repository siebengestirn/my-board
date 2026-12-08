/**
 * @fileoverview Core data model shared by every My Board surface.
 *
 * Notes are Markdown files with YAML frontmatter (see storage.ts).
 * data.json holds only settings and the label registry, so Obsidian Sync
 * (or any vault sync) moves notes between desktop and Android without a
 * database or a network service.
 */

export const VIEW_TYPE_MY_BOARD = 'my-board-view';

/** Bumped whenever normalizeData() gains a migration step. */
export const DATA_VERSION = 4;

/** Google Keep's documented recovery window. */
export const TRASH_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** Label ceiling (Google Keep documents 50; My Board allows 500 so large archives keep every
 * label).
 */
export const MAX_LABELS = 500;

/** The available note colors, in palette order. */
export const COLORS = [
  'default',
  'coral',
  'peach',
  'sand',
  'mint',
  'sage',
  'blue',
  'lavender',
  'pink',
  'gray',
] as const;

/** One of the available note colors. */
export type NoteColor = (typeof COLORS)[number];

/** The available board sort modes. */
export const SORT_MODES = ['custom', 'created', 'modified', 'title'] as const;
/** One board sort mode. */
export type SortMode = (typeof SORT_MODES)[number];

/** Board layout: masonry grid, single-column list, or database table. */
export type Layout = 'grid' | 'list' | 'table';

/** Workflow status property (Notion-style select, stored in frontmatter). */
export const NOTE_STATUSES = ['inbox', 'next', 'doing', 'waiting', 'done'] as const;
/** One workflow status value. */
export type NoteStatus = (typeof NOTE_STATUSES)[number];

/** Automation trigger conditions evaluated against a note. */
export const AUTOMATION_CONDITIONS = [
  'labelIncludes',
  'titleContains',
  'textContains',
  'statusIs',
  'priorityAtLeast',
  'checklistComplete',
  'hasOpenChecklist',
  'reminderWithinDays',
  'noLabels',
] as const;
/** One automation condition kind. */
export type AutomationConditionType = (typeof AUTOMATION_CONDITIONS)[number];

/** Automation actions applied when the condition matches. */
export const AUTOMATION_ACTIONS = [
  'addLabel',
  'removeLabel',
  'pin',
  'unpin',
  'archive',
  'setStatus',
  'setPriority',
  'appendChecklist',
] as const;
/** One automation action kind. */
export type AutomationActionType = (typeof AUTOMATION_ACTIONS)[number];

/** One local automation rule: when condition matches, apply action. */
export interface AutomationRule {
  id: string;
  name: string;
  enabled: boolean;
  conditionType: AutomationConditionType;
  conditionValue: string;
  actionType: AutomationActionType;
  actionValue: string;
}

/** The available reminder repeat intervals. */
export const REPEATS = ['none', 'daily', 'weekly', 'monthly', 'yearly'] as const;
/** One reminder repeat interval. */
export type Repeat = (typeof REPEATS)[number];

/** One checklist item within a note. */
export interface ChecklistItem {
  id: string;
  text: string;
  checked: boolean;
  indent: number;
}

/** One file attached to a note, stored in the vault. */
export interface Attachment {
  path: string;
  name: string;
  mime: string;
}

/** One board note, persisted as a Markdown file with YAML frontmatter. */
export interface Note {
  id: string;
  /** Stable id from an imported Google Keep note (createdTimestampUsec). */
  keepId?: string;
  /** Google Keep sync: client node id (format "<mshex>.<randhex>"). */
  syncId?: string;
  /** Google Keep sync: server-assigned node id once synced. */
  syncServerId?: string;
  /** Google Keep sync: stable id of the note's text list-item node. */
  syncTextId?: string;
  /** Per-note card size override (undefined = board default). */
  cardSize?: 's' | 'm' | 'l';
  /** Whiteboard note: layout lives in a sidecar JSON file; text is a mirror of its sticky/text
   * content.
   */
  whiteboard?: boolean;
  title: string;
  /** Markdown body. Google Keep HTML is converted to Markdown on import. */
  text: string;
  color: NoteColor;
  pinned: boolean;
  archived: boolean;
  trashed: boolean;
  labels: string[];
  checklist: ChecklistItem[];
  attachments: Attachment[];
  reminderAt?: string;
  reminderRepeat: Repeat;
  reminderAnchorDay?: number;
  reminderAnchorMonth?: number;
  reminderNotified: boolean;
  reminderFollowUpAt?: string;
  reminderFollowUpNotified: boolean;
  reminderLastFiredAt?: number;
  createdAt: number;
  updatedAt: number;
  sortOrder: number;
  trashedAt?: number;
  trashedFromArchived?: boolean;
  /** Edit-locked: content cannot be changed until unlocked. */
  locked: boolean;
  /** In the PIN-protected private vault (hidden from board/search). */
  privateNote: boolean;
  /** Workflow status property; undefined means inbox. */
  status?: NoteStatus;
  /** Priority property 1..3 (3 highest); undefined means none. */
  priority?: number;
  /** Frontmatter owned by the user or other Obsidian plugins; preserved verbatim on save. */
  extraFrontmatter?: Record<string, unknown>;
}

/** All user-facing plugin settings. Fields are documented individually. */
export interface Settings {
  sortMode: SortMode;
  sortDescending: boolean;
  layout: Layout;
  newChecklistItemsAtBottom: boolean;
  moveCheckedToBottom: boolean;
  showCompletedChecklistItems: boolean;
  deleteTrashAfterSevenDays: boolean;
  /** Long-press on a card selects it on touch devices. */
  longPressSelect: boolean;
  /** Sidebar placement around the board. */
  sidebarPosition: 'left' | 'right' | 'top' | 'bottom';
  /** Left/right sidebars collapsed to an icon rail (expands on hover). */
  sidebarCollapsed: boolean;
  /** Board card density: compact / comfortable / large masonry columns. */
  boardDensity: 'compact' | 'comfortable' | 'large';
  /** Ask before permanently deleting more than one note. */
  confirmBulkDelete: boolean;
  /** New notes get this color. */
  defaultColor: NoteColor;
  /** Vault folder that holds one Markdown file per note. */
  notesFolder: string;
  /** New tabs start on the My Board instead of an empty tab. */
  openInNewTabs: boolean;
  /** Snapshot previous contents of edited notes for version history. */
  versionHistoryEnabled: boolean;
  /** Maximum snapshots kept per note (oldest pruned first). */
  versionHistoryLimit: number;
  /** Snap moved whiteboard elements to a 12px grid. */
  whiteboardSnapToGrid: boolean;
  /** Show the overview minimap in the whiteboard editor. */
  whiteboardMinimap: boolean;
  /** Interface language: 'auto' follows the system, otherwise a locale code. */
  language: string;
  /** Show the live local-time clock in the sidebar brand tile. */
  animateLogo: boolean;
  /** Fetch OpenGraph metadata for link previews (off by default: no network on open). */
  linkPreviewFetch: boolean;
  /** Versioned PBKDF2-SHA-256 verifier for the private-area PIN (never the PIN itself). */
  privatePinHash?: string;
  /** Legacy salt retained only for migration from pre-PBKDF2 releases. */
  privatePinSalt?: string;
  /** Local automation rules evaluated on note save and on demand. */
  automations?: AutomationRule[];
  /** Master switch for automations (undefined means on). */
  automationsEnabled?: boolean;
}

/** The full board state held in memory: notes plus slim metadata. */
export interface BoardData {
  version: number;
  notes: Note[];
  labels: string[];
  settings: Settings;
  /**
   * `json` is the pre-3.1 layout where every note lived in data.json.
   * `markdown` means the vault folder is authoritative and data.json is only
   * settings/labels. Markdown storage is what makes vault sync two-way.
   */
  storage?: 'json' | 'markdown';
  migratedAt?: number;
}

/** An attachment reference from a Google Takeout note export. */
export interface TakeoutAttachmentRef {
  filePath: string;
  mimetype: string;
}

/** A Google Takeout note converted to the local note shape. */
export interface ParsedTakeoutNote {
  note: Note;
  attachmentRefs: TakeoutAttachmentRef[];
}

/** Counts produced by a Google Takeout import run. */
export interface TakeoutImportSummary {
  imported: number;
  skipped: number;
  attachments: number;
  labels: number;
  errors: string[];
}
