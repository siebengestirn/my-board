/**
 * @fileoverview Plugin entry point: lifecycle, board data, vault Markdown storage, commands,
 * settings and sync wiring.
 */

import {
  addIcon,
  Notice,
  Platform,
  requestUrl,
  Plugin,
  PluginSettingTab,
  Setting,
  TFile,
  normalizePath,
  type App,
  type WorkspaceLeaf,
} from 'obsidian';

import {
  cloneNote,
  isPrivateTagLabel,
  makeNote,
  mergeBoardMeta,
  normalizeData,
  noteDisplayTitle,
  reminderDate,
  type BoardMetaSlim,
} from './data';
import { notesToDocx, parseDocx } from './docx';
import {
  applyPulledNotes,
  buildPushLabel,
  buildPushNodes,
  generateGoogleKeepClientId,
  generateGoogleKeepLabelId,
  GoogleKeepResyncRequiredError,
  GoogleKeepSyncClient,
  type GoogleKeepTransport,
  type PulledBlobRef,
} from './google_keep_sync';
import { escapeHtml, markdownToHtml } from './html';
import { googleKeepStateStorageKey, restoreGoogleKeepToken } from './google_keep_secrets';
import { parseGoogleKeepNote } from './takeout_import';
import { NoteFileStore, type LoadedVaultNotes } from './storage';
import { SearchIndex } from './search';
import { shouldYield, yieldToEventLoop } from './performance';
import { mergeSaveRequests, type SaveRequest, type SaveResult } from './save-queue';
import {
  COLORS,
  DATA_VERSION,
  MAX_LABELS,
  TRASH_RETENTION_MS,
  VIEW_TYPE_MY_BOARD,
  type BoardData,
  type Note,
  type NoteColor,
  type AutomationRule,
  type Settings,
  type TakeoutImportSummary,
} from './types';
import {
  base64ToBytes,
  bytesToBase64,
  copyTextToClipboard,
  friendlyDate,
  makeId,
  md5Hex,
  mimeFromName,
  nextOccurrenceAfter,
  plural,
  safeFileName,
  splitFileName,
} from './util';
import { LOCALE_NAMES, SUPPORTED_LOCALES, initLocale, t } from './i18n';
import { MyBoardView } from './view';
import { MyBoardNoteModal } from './editor';
import {
  AutomationRuleModal,
  ConfirmModal,
  FocusQueueModal,
  FolderPickSuggestModal,
  NoteHistoryModal,
  PrivatePinModal,
  SmartCaptureModal,
  SpreadsheetImportModal,
  SpreadsheetViewerModal,
  TakeoutImportModal,
  TemplatePickerModal,
  UrlImportModal,
  type SpreadsheetImportChoice,
} from './modals';
import { WhiteboardModal } from './whiteboard_modal';
import { parseWhiteboardElements, whiteboardMirrorText, type WbElement } from './whiteboard';
import {
  createZipBytes,
  readArchiveFileBytes,
  emptyMarkdownTable,
  formatCell,
  notesToExportRows,
  parseSpreadsheetBytes,
  serializeDelimited,
  sheetToNoteMarkdown,
  splitHeader,
  unzipEntries,
  writeOds,
  writeXlsx,
  type SheetTable,
} from './tables';
import {
  decodeXmlEntities,
  htmlToMarkdownText,
  notesToEnex,
  notesToHtmlDocument,
  notesToJson,
  notesToTxt,
  parseEnex,
  parseJsonNotes,
  type EnexResource,
  type PortableNote,
} from './formats';
import { notesToPdf } from './pdf';
import { applyAutomationsToNote } from './automations';
import { parseQuickCapture } from './capture';
import { buildInboundLinkCounts, rankFocusNotes } from './focus';
import { parseTemplate, TEMPLATE_FOLDER } from './templates';
import { bibToNotes, notesToBib, notesToTex, parseBibtex, texToMarkdown } from './tex';
import { parseXls, writeXls } from './xls';

const ATTACHMENT_FOLDER = 'My Board Attachments';
const WHITEBOARD_FOLDER = 'My Board Whiteboards';

/**
 * My Board's mark: a minimal analog clock — ring, twelve applied hour
 * indices, tapered hour/minute hands and a slim counterweighted second
 * hand in watch red, drawn in Obsidian's 100-unit icon space. The
 * board view drives the brand-tile hands from local time; other
 * surfaces (ribbon, settings) show the static 10:10:35 pose.
 */
export const MY_BOARD_LOGO_ID = 'my-board-logo';
const LOGO_INDICES = Array.from(
  { length: 12 },
  (_, i) =>
    `<line x1="50" y1="14.5" x2="50" y2="19.5" stroke="currentColor" ` +
    `stroke-width="${i % 3 === 0 ? 3.2 : 2.2}" stroke-linecap="round" ` +
    `transform="rotate(${i * 30} ` +
    `50 50)"/>`,
).join('');
/** Inner SVG markup of the My Board logo in Obsidian's 100-unit icon space (addIcon wraps it in its
 * own svg element).
 */
export const MY_BOARD_LOGO_SVG =
  '<circle cx="50" cy="50" r="39" fill="none" stroke="currentColor" stroke-width="4"/>' +
  LOGO_INDICES +
  '<g class="mb-clock-hour" transform="rotate(305 50 50)"><polygon points="46.2,58 53.8,58 ' +
  '50.8,31 ' +
  '50,27.5 49.2,31" fill="currentColor"/></g>' +
  '<g class="mb-clock-minute" transform="rotate(60 50 50)"><polygon points="47.4,58 52.6,58 ' +
  '50.6,22 ' +
  '50,19 49.4,22" fill="currentColor"/></g>' +
  '<g class="mb-clock-second" transform="rotate(210 50 50)"><polygon points="48.9,64 51.1,64 ' +
  '50.4,20 ' +
  '50,17.5 49.6,20" fill="#e5484d"/><circle cx="50" cy="66.5" r="2.6" fill="#e5484d"/></g>' +
  '<circle cx="50" cy="50" r="5" fill="currentColor"/>' +
  '<circle cx="50" cy="50" r="2.2" fill="#e5484d"/>';
const KEEP_SYNC_STORAGE_KEY = 'my-board:google-keep-sync:v1';
const KEEP_TOKEN_SECRET_ID = 'my-board-google-keep-master-token';

/**
 * Local Google Keep sync metadata. The token is hydrated from Obsidian
 * SecretStorage and is never serialized to this localStorage record.
 */
export interface GoogleKeepSyncLocalState {
  email: string;
  token: string;
  deviceId: string;
  cursor: string | null;
  enabledAt: number | null;
  lastPulledAt: number | null;
  lastReport: string;
  labels: Array<{ id: string; name: string }>;
  remote: Record<string, { u: number; b?: number }>;
}
const EXPORT_FOLDER = 'My Board Exports';
/** How long one successful private-area unlock stays valid (ms). */
const PRIVATE_UNLOCK_MS = 5 * 60_000;
/** OWASP baseline for PBKDF2-HMAC-SHA-256 password verifiers. */
const PRIVATE_PIN_ITERATIONS = 600_000;
/** File-picker accept list for spreadsheet imports. */
export const SPREADSHEET_ACCEPT = '.csv,.tsv,.xlsx,.xls,.ods';
/** Portable export formats available from the board export menu. */
export type NotesExportFormat =
  'ods' | 'xls' | 'pdf' | 'html' | 'json' | 'mdzip' | 'txt' | 'enex' | 'tex' | 'bib';
const MAX_ROW_NOTES = 1000;
const REMINDER_INTERVAL_MS = 30_000;

/** Options for a Google Takeout import run. */
export interface TakeoutImportOptions {
  skipTrashed: boolean;
  includeArchived: boolean;
}

/** Options for an undoable note mutation. */
export interface UndoOptions {
  /** Human label shown in the undo toast, e.g. "3 notes archived". */
  message?: string;
  /** Offer an Undo button that restores the pre-mutation notes. */
  undoable?: boolean;
}

/** The My Board plugin: board data, vault storage, editor and view surfaces, commands and settings.
 */
export default class MyBoardPlugin extends Plugin {
  data: BoardData = normalizeData(undefined);
  store!: NoteFileStore;
  storageReady = false;
  /** True after the initial Markdown scan/migration has settled (success or failure). */
  storageInitializationFinished = false;
  readonly searchIndex = new SearchIndex();
  private searchIndexDirty = true;
  private indexedUpdatedAt = new Map<string, number>();
  private searchIndexSeenGeneration = -1;
  private whiteboardCache = new Map<string, WbElement[]>();
  private activeWhiteboard: WhiteboardModal | null = null;
  private noteIndex = new Map<string, Note>();
  private noteIndexGeneration = 0;
  private noteIndexBuiltGeneration = -1;
  private activeOrderCache: Note[] | null = null;
  private preserveActiveOrderCache = false;
  private versionSignatures = new Map<string, string>();
  private convertingEmptyLeaf = false;
  private metaBase: BoardMetaSlim | null = null;
  private lastMetaWritten: string | null = null;
  private saveInFlight = false;
  private dirtySinceSave = false;
  private pendingSaveRequest: SaveRequest | null = null;
  private pendingSaveWaiters: Array<(result: SaveResult) => void> = [];
  private importingTakeout = false;
  private unloadRequested = false;
  private pendingStorageFiles = new Map<string, TFile>();
  private pendingStorageDeletes = new Set<string>();
  private pendingStorageDeletePaths = new Set<string>();
  private storageInitializing = false;
  private storageReloadTimer: number | null = null;
  private storageFlushInFlight = false;

  override async onload(): Promise<void> {
    const raw: unknown = await this.loadData();
    this.data = normalizeData(raw);
    initLocale(this.data.settings.language);
    this.metaBase = this.slimMeta();

    // Keep plugin onload lightweight. Reading/reconciling thousands of
    // Markdown files is deferred until after Obsidian has loaded plugins and
    // restored its workspace. The board shows a lightweight loading state in
    // the meantime, then refreshes once the canonical vault scan completes.
    addIcon(MY_BOARD_LOGO_ID, MY_BOARD_LOGO_SVG);
    this.registerView(VIEW_TYPE_MY_BOARD, (leaf: WorkspaceLeaf) => new MyBoardView(leaf, this));
    this.addSettingTab(new MyBoardSettingTab(this.app, this));

    this.addRibbonIcon(
      MY_BOARD_LOGO_ID,
      t('command.open-my-board'),
      () => void this.activateView(),
    );
    this.addCommand({
      id: 'open-my-board',
      name: t('command.open-my-board'),
      callback: () => void this.activateView(),
    });
    this.addCommand({
      id: 'create-note',
      name: t('command.create-note'),
      callback: () => this.openEditor(makeNote(this.nextOrder(), this.data.settings.defaultColor)),
    });
    this.addCommand({
      id: 'create-checklist',
      name: t('command.create-checklist'),
      callback: () => {
        const note = makeNote(this.nextOrder(), this.data.settings.defaultColor);
        note.checklist.push({ id: makeId(), text: '', checked: false, indent: 0 });
        this.openEditor(note);
      },
    });
    this.addCommand({
      id: 'create-whiteboard',
      name: t('command.create-whiteboard'),
      callback: () => this.createWhiteboardNote(),
    });
    this.addCommand({
      id: 'whiteboard-export-png',
      name: t('command.whiteboard-export-png'),
      callback: () => {
        if (this.activeWhiteboard) this.activeWhiteboard.exportPngNow();
        else new Notice(t('notice.openWhiteboardFirst'));
      },
    });
    this.addCommand({
      id: 'whiteboard-fit',
      name: t('command.whiteboard-fit'),
      callback: () => {
        if (this.activeWhiteboard) this.activeWhiteboard.fitNow();
        else new Notice(t('notice.openWhiteboardFirst'));
      },
    });
    this.addCommand({
      id: 'toggle-layout',
      name: t('command.toggle-layout'),
      callback: () => {
        const order: Settings['layout'][] = ['grid', 'list', 'table'];
        const at = order.indexOf(this.data.settings.layout);
        this.data.settings.layout = order[(at + 1) % order.length];
        void this.saveBoard({ kind: 'metadata' });
        this.refreshViews();
      },
    });
    this.addCommand({
      id: 'focus-queue',
      name: t('command.focus-queue'),
      callback: () => this.openFocusQueue(),
    });
    this.addCommand({
      id: 'create-briefing',
      name: t('command.create-briefing'),
      callback: () => void this.createDailyBriefing(),
    });
    this.addCommand({
      id: 'smart-capture',
      name: t('command.smart-capture'),
      callback: () => this.openSmartCapture(),
    });
    this.addCommand({
      id: 'new-from-template',
      name: t('command.new-from-template'),
      callback: () => void this.openTemplatePicker(),
    });
    this.addCommand({
      id: 'run-automations',
      name: t('command.run-automations'),
      callback: () => void this.runAutomationsNow(),
    });
    this.addCommand({
      id: 'empty-trash',
      name: t('command.empty-trash'),
      callback: () => void this.confirmEmptyTrash(),
    });
    this.addCommand({
      id: 'check-reminders',
      name: t('command.check-reminders'),
      callback: () => this.checkReminders(),
    });
    this.addCommand({
      id: 'import-takeout',
      name: t('command.import-takeout'),
      callback: () => new TakeoutImportModal(this.app, this).open(),
    });
    this.addCommand({
      id: 'import-spreadsheet',
      name: t('command.import-spreadsheet'),
      callback: () => void this.pickSpreadsheetFile(),
    });
    this.addCommand({
      id: 'create-table-note',
      name: t('command.create-table'),
      callback: () => this.openTableNote(),
    });
    this.addCommand({
      id: 'export-csv',
      name: t('command.export-csv'),
      callback: () =>
        void this.exportNotes(
          this.data.notes.filter((note) => !note.trashed && !note.privateNote),
          'csv',
        ),
    });
    this.addCommand({
      id: 'import-word',
      name: t('command.import-docx'),
      callback: () => this.pickWordFile(),
    });
    this.addCommand({
      id: 'open-settings',
      name: t('command.open-settings'),
      callback: () => this.openSettings(),
    });
    this.addCommand({
      id: 'lock-private-vault',
      name: t('command.lockPrivateVault'),
      callback: () => void this.lockVaultSession(),
    });
    this.addCommand({
      id: 'google-pull',
      name: t('command.google-pull'),
      callback: () => void this.pullGoogleKeep(true),
    });
    this.addCommand({
      id: 'google-push',
      name: t('command.google-push'),
      callback: () => void this.pushGoogleKeep(),
    });
    this.addCommand({
      id: 'import-notes-file',
      name: t('command.import-notes-file'),
      callback: () => this.pickNotesFile(),
    });
    this.addCommand({
      id: 'import-url',
      name: t('command.import-url'),
      callback: () => this.openUrlImport(),
    });
    this.addCommand({
      id: 'import-folder',
      name: t('command.import-folder'),
      callback: () => this.openFolderImport(),
    });
    this.addCommand({
      id: 'export-enex',
      name: t('command.export-enex'),
      callback: () =>
        void this.exportNotesByFormat(
          this.data.notes.filter((note) => !note.trashed && !note.privateNote),
          'enex',
        ),
    });
    this.addCommand({
      id: 'export-tex',
      name: t('command.export-tex'),
      callback: () =>
        void this.exportNotesByFormat(
          this.data.notes.filter((note) => !note.trashed && !note.privateNote),
          'tex',
        ),
    });
    this.addCommand({
      id: 'export-bib',
      name: t('command.export-bib'),
      callback: () =>
        void this.exportNotesByFormat(
          this.data.notes.filter((note) => !note.trashed && !note.privateNote),
          'bib',
        ),
    });
    this.addCommand({
      id: 'export-pdf',
      name: t('command.export-pdf'),
      callback: () =>
        void this.exportNotesByFormat(
          this.data.notes.filter((note) => !note.trashed && !note.privateNote),
          'pdf',
        ),
    });
    this.addCommand({
      id: 'export-docx',
      name: t('command.export-docx'),
      callback: () =>
        void this.exportNotesAsDocx(
          this.data.notes.filter((note) => !note.trashed && !note.privateNote),
        ),
    });
    this.addCommand({
      id: 'export-html',
      name: t('command.export-html'),
      callback: () =>
        void this.exportNotesByFormat(
          this.data.notes.filter((note) => !note.trashed && !note.privateNote),
          'html',
        ),
    });
    this.addCommand({
      id: 'export-json',
      name: t('command.export-json'),
      callback: () =>
        void this.exportNotesByFormat(
          this.data.notes.filter((note) => !note.trashed && !note.privateNote),
          'json',
        ),
    });
    this.addCommand({
      id: 'export-txt',
      name: t('command.export-txt'),
      callback: () =>
        void this.exportNotesByFormat(
          this.data.notes.filter((note) => !note.trashed && !note.privateNote),
          'txt',
        ),
    });
    this.addCommand({
      id: 'export-mdzip',
      name: t('command.export-mdzip'),
      callback: () =>
        void this.exportNotesByFormat(
          this.data.notes.filter((note) => !note.trashed && !note.privateNote),
          'mdzip',
        ),
    });
    this.addCommand({
      id: 'export-ods',
      name: t('command.export-ods'),
      callback: () =>
        void this.exportNotesByFormat(
          this.data.notes.filter((note) => !note.trashed && !note.privateNote),
          'ods',
        ),
    });
    this.addCommand({
      id: 'export-xls',
      name: t('command.export-xls'),
      callback: () =>
        void this.exportNotesByFormat(
          this.data.notes.filter((note) => !note.trashed && !note.privateNote),
          'xls',
        ),
    });
    this.addCommand({
      id: 'export-xlsx',
      name: t('command.export-xlsx'),
      callback: () =>
        void this.exportNotes(
          this.data.notes.filter((note) => !note.trashed && !note.privateNote),
          'xlsx',
        ),
    });

    this.registerDefaultTabBehavior();
    this.registerInterval(window.setInterval(() => this.checkReminders(), REMINDER_INTERVAL_MS));
    this.registerInterval(
      window.setInterval(() => void this.purgeExpiredTrash(true), 60 * 60 * 1000),
    );
    this.register(() => {
      if (this.vaultLockTimer !== null) window.clearTimeout(this.vaultLockTimer);
    });
    if (typeof document !== 'undefined') {
      this.registerDomEvent(document, 'visibilitychange', () => {
        if (document.hidden && this.isVaultUnlocked()) void this.lockVaultSession();
      });
    }
    // Obsidian loads plugins before the vault/workspace is fully ready. Defer
    // the Markdown scan until layout-ready: create events may be emitted for
    // every existing file during vault load, and subscribing then would storm
    // the handler. initializeStorage subscribes (buffering only) immediately
    // before scanning and replays buffered events after the scan, so changes
    // made during the scan window are still reconciled.
    this.app.workspace.onLayoutReady(() => {
      if (!this.unloadRequested) void this.finishStorageInitialization(raw);
    });
  }

  override onunload(): void {
    this.unloadRequested = true;
    if (this.storageReloadTimer !== null) window.clearTimeout(this.storageReloadTimer);
    this.storageReloadTimer = null;
    this.pendingStorageFiles.clear();
    this.pendingStorageDeletes.clear();
    this.pendingStorageDeletePaths.clear();
    // Obsidian owns workspace leaf restoration. Detaching here discarded the
    // user's pane placement across plugin reloads. Every mutation already
    // saves itself; only flush when a write is genuinely outstanding.
    if (this.dirtySinceSave) void this.saveBoard();
  }

  private async finishStorageInitialization(raw: unknown): Promise<void> {
    try {
      // A verified pre-upgrade backup gates the first storage mutations of
      // a new version: if it cannot be created and checked, initialization
      // stops here with every note file untouched.
      if (!(await this.ensurePreUpgradeBackup())) return;
      const storageDirty = await this.initializeStorage(raw);
      const purgedOnLoad = await this.purgeExpiredTrash(false);
      if (storageDirty && !purgedOnLoad) await this.saveBoard();
    } catch (error) {
      console.error('My Board: startup storage initialization failed', error);
      new Notice(t('notice.folderReadFailed'));
    } finally {
      this.storageInitializing = false;
      this.storageInitializationFinished = true;
      this.refreshViews();
      this.checkReminders();
      // Keep background sync off the critical startup path and do not race it
      // against the canonical Markdown scan/migration.
      const keepAutoPullTimer = window.setTimeout(() => {
        if (this.unloadRequested) return;
        const state = this.loadGoogleKeepSyncState();
        const due =
          state.token &&
          state.email &&
          state.enabledAt &&
          (!state.lastPulledAt || Date.now() - state.lastPulledAt > 3_600_000);
        if (due) void this.pullGoogleKeep(false);
      }, 6_000);
      this.register(() => window.clearTimeout(keepAutoPullTimer));
    }
  }

  // ---------------------------------------------------------------------------
  // Persistence and vault-file storage
  // ---------------------------------------------------------------------------

  /** Sibling folder derived from the notes folder ("My Board" -> "My Board History"). */
  private siblingFolder(suffix: string): string {
    const folder = this.data.settings.notesFolder.replace(/\\/g, '/').replace(/\/+$/, '');
    const slash = folder.lastIndexOf('/');
    const parent = slash >= 0 ? folder.slice(0, slash + 1) : '';
    return normalizePath(`${parent}${folder.slice(parent.length)} ${suffix}`);
  }

  private async listVaultFilesRecursive(folders: string[]): Promise<string[]> {
    const adapter = this.app.vault.adapter;
    const out: string[] = [];
    const seen = new Set<string>();
    for (const root of folders) {
      if (seen.has(root)) continue;
      seen.add(root);
      // A missing folder legitimately contributes no files; an existing
      // folder that cannot be enumerated aborts the backup (fail closed).
      if (!(await adapter.exists(root))) continue;
      const queue = [root];
      while (queue.length) {
        const folder = queue.shift() as string;
        const listing = await adapter.list(folder);
        out.push(...listing.files);
        for (const sub of listing.folders) {
          if (!seen.has(sub)) {
            seen.add(sub);
            queue.push(sub);
          }
        }
      }
    }
    return out.sort();
  }

  private async sha256Hex(data: ArrayBuffer): Promise<string> {
    const digest = await crypto.subtle.digest('SHA-256', data);
    return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  }

  /**
   * On the first run of a new plugin version, writes a verified ZIP backup
   * of the managed folders (notes, attachments, whiteboards, history) with
   * a hash manifest, before any storage mutation of this version. Returns
   * false when the backup cannot be created or verified — initialization
   * then stops with all note files untouched. Fresh installs with no files
   * record the version marker. Note: hidden/private notes are
   * plaintext Markdown, so their backups are plaintext too.
   */
  private async ensurePreUpgradeBackup(): Promise<boolean> {
    const version = this.manifest.version ?? '';
    if (!version || !this.manifest.dir) return true;
    const adapter = this.app.vault.adapter;
    const markerPath = this.metaFilePath('last-version.txt');
    let previous: string | null = null;
    try {
      previous = (await adapter.read(markerPath)).trim() || null;
    } catch {
      // No marker yet: first run of a version-aware release (or fresh install).
    }
    if (previous === version) return true;
    try {
      const folders = [
        normalizePath(this.data.settings.notesFolder),
        this.siblingFolder('Attachments'),
        this.siblingFolder('History'),
        this.siblingFolder('Removed'),
        WHITEBOARD_FOLDER,
      ];
      const files = await this.listVaultFilesRecursive(folders);
      if (previous !== null || files.length) {
        await this.writePreUpgradeBackup(previous, version, files);
      }
      await adapter.write(markerPath, version).catch(() => undefined);
      return true;
    } catch (error) {
      console.error(
        'My Board: pre-upgrade backup failed; startup storage initialization stopped',
        error,
      );
      new Notice(t('notice.markdownWriteFailed'));
      return false;
    }
  }

  private async writePreUpgradeBackup(
    previous: string | null,
    version: string,
    files: string[],
  ): Promise<void> {
    const adapter = this.app.vault.adapter;
    const MAX_TOTAL = 512 * 1024 * 1024;
    const MAX_SINGLE = 256 * 1024 * 1024;
    const entries: Array<{ name: string; data: Uint8Array }> = [];
    const manifestFiles: Array<{
      path: string;
      size: number;
      sha256: string;
      backedUp: boolean;
    }> = [];
    let total = 0;
    for (const path of files) {
      // Fail closed on every anomaly: an unverifiable or oversized backup
      // must stop initialization, never silently skip files.
      const stat = await adapter.stat(path);
      if (!stat) throw new Error(`backup stat failed for ${path}`);
      if (stat.size > MAX_SINGLE || total + stat.size > MAX_TOTAL) {
        throw new Error(`backup exceeds size budget at ${path}`);
      }
      const data = await adapter.readBinary(path);
      if (
        data.byteLength !== stat.size ||
        data.byteLength > MAX_SINGLE ||
        total + data.byteLength > MAX_TOTAL
      ) {
        throw new Error(`backup size mismatch for ${path}`);
      }
      const hash = await this.sha256Hex(data);
      entries.push({ name: path, data: new Uint8Array(data) });
      total += data.byteLength;
      manifestFiles.push({ path, size: data.byteLength, sha256: hash, backedUp: true });
    }
    const manifest = {
      createdAt: Date.now(),
      fromVersion: previous,
      toVersion: version,
      complete: true,
      plaintextWarning:
        'Hidden/private notes are plaintext Markdown; this backup is plaintext too.',
      files: manifestFiles,
    };
    entries.unshift({
      name: 'manifest.json',
      data: new TextEncoder().encode(JSON.stringify(manifest, null, 2)),
    });
    const zip = await createZipBytes(entries, false);
    const backupFolder = this.siblingFolder('Backups');
    if (!(await adapter.exists(backupFolder))) {
      await this.app.vault.createFolder(backupFolder);
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const path = normalizePath(
      `${backupFolder}/pre-${previous ?? 'unknown'}-to-${version}-${stamp}.zip`,
    );
    await adapter.writeBinary(path, zip.buffer as ArrayBuffer);
    // Verify: re-read, unzip, and re-hash every backed-up file.
    const verified = await unzipEntries(new Uint8Array(await adapter.readBinary(path)));
    if (verified.size !== entries.length) throw new Error('backup entry count mismatch');
    const verifiedManifest = JSON.parse(
      new TextDecoder().decode(verified.get('manifest.json') ?? new Uint8Array()),
    ) as { complete?: unknown; files?: unknown[] };
    if (
      verifiedManifest.complete !== true ||
      verifiedManifest.files?.length !== manifestFiles.length
    ) {
      throw new Error('backup manifest is incomplete');
    }
    for (const file of manifestFiles) {
      if (!file.backedUp || !file.sha256) continue;
      const data = verified.get(file.path);
      if (!data) throw new Error(`backup missing ${file.path}`);
      const hash = await this.sha256Hex(data.buffer as ArrayBuffer);
      if (hash !== file.sha256) throw new Error(`backup hash mismatch for ${file.path}`);
    }
  }

  /**
   * Notes are Markdown files inside the vault, so Obsidian Sync and any file
   * sync transport move them in both directions. data.json keeps only settings
   * and labels; it is a tiny, non-critical file.
   */
  private async initializeStorage(raw: unknown): Promise<boolean> {
    const source =
      raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
    this.store = new NoteFileStore(this.app, this.data.settings.notesFolder);
    // Subscribe and BUFFER vault events before the scan starts: a file
    // created, modified, renamed, or deleted by vault sync during the scan
    // must be reconciled afterwards instead of being silently missed.
    // flushStorageEvents retains buffered events while initialization runs
    // and replays them once this method completes (see below).
    this.storageInitializing = true;
    this.registerStorageEvents();
    const hadJsonNotes = this.data.notes.length > 0;

    if (hadJsonNotes && source.storage !== 'markdown') {
      await this.backupLegacyBoard();
    }

    let loaded: LoadedVaultNotes;
    try {
      loaded = await this.store.load();
    } catch (error) {
      // Never lose the JSON board because the vault index was unavailable.
      console.error('My Board: could not read the notes folder', error);
      new Notice(t('notice.folderReadFailed'));
      this.storageReady = false;
      this.storageInitializing = false;
      return true;
    }
    let liveNotesMerged = false;
    // A recovery artifact from a failed previous save merges underneath the
    // canonical Markdown copies (which win equal timestamps), then is
    // removed once the merged board is written back below.
    const recovery = await this.readRecoveryArtifact();
    if (recovery && recovery.notes.length) {
      const merged = new Map(recovery.notes.map((note) => [note.id, note]));
      for (const note of this.data.notes) {
        const existing = merged.get(note.id);
        if (!existing || note.updatedAt >= existing.updatedAt) merged.set(note.id, note);
      }
      for (const note of loaded.notes) {
        const existing = merged.get(note.id);
        if (!existing || note.updatedAt >= existing.updatedAt) merged.set(note.id, note);
      }
      this.data.notes = [...merged.values()];
      liveNotesMerged = true;
    } else if (hadJsonNotes) {
      // Upgrade path: keep the newer copy of each note, whether it came from
      // data.json or from a Markdown file already synced to this device.
      // Markdown is the canonical store, so it also wins equal timestamps:
      // a stale JSON snapshot must never overwrite current note state.
      const merged = new Map(this.data.notes.map((note) => [note.id, note]));
      for (const note of loaded.notes) {
        const existing = merged.get(note.id);
        if (!existing || note.updatedAt >= existing.updatedAt) merged.set(note.id, note);
      }
      this.data.notes = [...merged.values()];
    } else {
      // Commands can run while the deferred vault scan is in flight. Preserve
      // any note created in that window instead of replacing the live array.
      const liveNotes = this.data.notes;
      if (liveNotes.length) {
        const merged = new Map(loaded.notes.map((note) => [note.id, note]));
        for (const note of liveNotes) {
          const existing = merged.get(note.id);
          if (!existing || note.updatedAt >= existing.updatedAt) {
            merged.set(note.id, note);
            liveNotesMerged = true;
          }
        }
        this.data.notes = [...merged.values()];
      } else {
        this.data.notes = loaded.notes;
      }
    }

    this.data.storage = 'markdown';
    this.data.migratedAt = this.data.migratedAt ?? Date.now();
    this.storageReady = true;
    const labelsChanged = this.mergeLabelsFromNotes();

    if (hadJsonNotes || liveNotesMerged || loaded.adopted || loaded.conflicts) {
      const notice = new Notice(t('notice.preparingMarkdown'));
      try {
        await this.store.sync(this.data.notes, {
          onProgress: (done, total) => {
            notice.setMessage(`My Board: writing notes ${done}/${total}…`);
          },
        });
        if (recovery) {
          // The merged board is safely in Markdown; the artifact has served
          // its purpose and stops being a second board copy.
          await this.app.vault.adapter.remove(recovery.path).catch(() => undefined);
        }
      } catch (error) {
        console.error('My Board: Markdown migration failed', error);
        new Notice(t('notice.markdownWriteFailed'));
      } finally {
        notice.hide();
      }
    }

    if (loaded.resolvedConflicts) {
      new Notice(t('notice.conflictsMerged', { count: loaded.resolvedConflicts }));
    }
    const unresolvedConflicts = loaded.conflicts - loaded.resolvedConflicts;
    if (unresolvedConflicts > 0) {
      new Notice(t('notice.duplicateFiles', { count: unresolvedConflicts }));
    }
    if (loaded.adopted) {
      new Notice(
        t('notice.markdownAdopted', { count: loaded.adopted, folder: this.store.folderPath }),
      );
    }
    if (loaded.errors) {
      console.warn(
        'My Board: these note files were left untouched because they could not be read:',
        loaded.unreadable,
      );
      new Notice(t('notice.filesUnreadable', { count: loaded.errors }));
    }
    // Initialization is complete: replay every vault event buffered during
    // the scan/migration so no mid-scan external change is lost.
    this.storageInitializing = false;
    if (
      this.pendingStorageFiles.size ||
      this.pendingStorageDeletes.size ||
      this.pendingStorageDeletePaths.size
    ) {
      this.scheduleStorageEventFlush();
    }
    return (
      hadJsonNotes || liveNotesMerged || loaded.adopted > 0 || loaded.conflicts > 0 || labelsChanged
    );
  }

  private async backupLegacyBoard(): Promise<void> {
    const dir = this.manifest.dir;
    if (!dir) return;
    const adapter = this.app.vault.adapter;
    const source = `${dir}/data.json`;
    const target = `${dir}/data.pre-markdown-backup.json`;
    try {
      if (!(await adapter.exists(source)) || (await adapter.exists(target))) return;
      await adapter.write(target, await adapter.read(source));
    } catch (error) {
      console.warn('My Board: could not create the pre-Markdown backup', error);
    }
  }

  private registerStorageEvents(): void {
    const schedule = (file: TFile): void => {
      this.pendingStorageFiles.set(file.path, file);
      this.scheduleStorageEventFlush();
    };
    this.registerEvent(
      this.app.vault.on('modify', (file) => {
        if (file instanceof TFile && this.store.isMarkdownFile(file)) schedule(file);
      }),
    );
    this.registerEvent(
      this.app.vault.on('create', (file) => {
        if (file instanceof TFile && this.store.isMarkdownFile(file)) schedule(file);
      }),
    );
    this.registerEvent(
      this.app.vault.on('delete', (file) => {
        if (!(file instanceof TFile)) return;
        if (!this.store.isManaged(file.path)) return;
        // Buffer by path as well as id: during the initial scan the path map
        // is not populated yet, so forgetPath cannot resolve the id until
        // the scan completes and the buffered flush replays.
        this.pendingStorageDeletePaths.add(file.path);
        const id = this.store.forgetPath(file.path);
        if (id) this.pendingStorageDeletes.add(id);
        this.pendingStorageFiles.delete(file.path);
        this.scheduleStorageEventFlush();
      }),
    );
    this.registerEvent(
      this.app.vault.on('rename', (file, oldPath) => {
        if (!(file instanceof TFile)) return;
        this.store.renamePath(oldPath, file.path);
        if (this.store.isMarkdownFile(file)) {
          schedule(file);
          return;
        }
        // Renamed out of the notes folder: buffer both paths so a rename
        // that happened during the initial scan still resolves after it.
        this.pendingStorageDeletePaths.add(oldPath);
        this.pendingStorageDeletePaths.add(file.path);
        const id = this.store.forgetPath(file.path) ?? this.store.forgetPath(oldPath);
        if (id) this.pendingStorageDeletes.add(id);
        this.scheduleStorageEventFlush();
      }),
    );
    this.registerEvent(
      this.app.vault.on('modify', (file) => {
        if (!(file instanceof TFile)) return;
        if (!file.path.startsWith(`${WHITEBOARD_FOLDER}/`)) return;
        this.whiteboardCache.delete(file.basename.replace(/\.json$/i, ''));
        this.refreshViews();
      }),
    );
  }

  /** Coalesce file-sync bursts into one bounded reconciliation and one refresh/save. */
  private scheduleStorageEventFlush(): void {
    if (this.storageReloadTimer !== null) window.clearTimeout(this.storageReloadTimer);
    this.storageReloadTimer = window.setTimeout(() => {
      this.storageReloadTimer = null;
      void this.flushStorageEvents();
    }, 180);
  }

  private async flushStorageEvents(): Promise<void> {
    if (this.unloadRequested || this.storageFlushInFlight) return;
    if (!this.storageReady || this.storageInitializing) {
      // Events buffered before/during the initial scan stay queued (the maps
      // are untouched) and replay when initialization completes.
      if (this.storageInitializing) this.scheduleStorageEventFlush();
      return;
    }
    this.storageFlushInFlight = true;
    try {
      const files = [...this.pendingStorageFiles.values()];
      const deletedIds = [...this.pendingStorageDeletes];
      // Resolve deletes buffered by path (notably during the initial scan,
      // when the store's path map was still empty).
      for (const path of this.pendingStorageDeletePaths) {
        const id = this.store.forgetPath(path);
        if (id && !deletedIds.includes(id)) deletedIds.push(id);
      }
      this.pendingStorageFiles.clear();
      this.pendingStorageDeletes.clear();
      this.pendingStorageDeletePaths.clear();
      if (!files.length && !deletedIds.length) return;

      let changed = false;
      const changedNotes: Note[] = [];
      if (deletedIds.length) {
        const deleted = new Set(deletedIds);
        const before = this.data.notes.length;
        this.data.notes = this.data.notes.filter((note) => !deleted.has(note.id));
        changed = this.data.notes.length !== before;
      }
      // Build once after the batched deletions. This avoids O(notes × deletes)
      // index reconstruction during large Obsidian Sync bursts.
      const indexById = new Map(this.data.notes.map((note, index) => [note.id, index]));

      let processed = 0;
      for (const file of files) {
        processed += 1;
        try {
          const note = await this.store.readFile(file);
          if (note) {
            const index = indexById.get(note.id);
            if (index !== undefined) {
              const existing = this.data.notes[index];
              if (note.updatedAt >= existing.updatedAt) {
                const unchanged =
                  note.updatedAt === existing.updatedAt &&
                  JSON.stringify(existing) === JSON.stringify(note);
                if (!unchanged) {
                  await this.snapshotNotePreviousVersion(existing);
                  const currentIndex = indexById.get(note.id);
                  if (currentIndex !== undefined) {
                    const current = this.data.notes[currentIndex];
                    if (!current || current.updatedAt <= note.updatedAt) {
                      this.data.notes[currentIndex] = note;
                      changedNotes.push(note);
                      changed = true;
                    }
                  }
                }
              }
            } else {
              indexById.set(note.id, this.data.notes.length);
              this.data.notes.push(note);
              changedNotes.push(note);
              changed = true;
            }
          }
        } catch (error) {
          console.warn(`My Board: could not reload ${file.path}`, error);
        }
        // Yield even for unreadable/unchanged files: they still consumed I/O
        // and must not let a large sync burst monopolize the main thread.
        if (shouldYield(processed, 12)) {
          await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
        }
      }

      if (changed) {
        this.mergeLabelsFromNotes();
        this.refreshViews();
        void this.saveBoard({ kind: 'delta', upserts: changedNotes, deletedIds: [] });
      }
    } finally {
      this.storageFlushInFlight = false;
      // Events arriving during the asynchronous batch are reconciled in a
      // subsequent coalesced pass; never run two vault reconciliations at once.
      if (
        !this.unloadRequested &&
        (this.pendingStorageFiles.size ||
          this.pendingStorageDeletes.size ||
          this.pendingStorageDeletePaths.size)
      ) {
        this.scheduleStorageEventFlush();
      }
    }
  }

  private mergeLabelsFromNotes(): boolean {
    let changed = false;
    for (const note of this.data.notes) {
      for (const label of note.labels) {
        // The Private tag is a reserved system label, never a registry entry.
        if (this.isPrivateTag(label)) continue;
        if (
          !this.data.labels.some(
            (existing) => existing.toLocaleLowerCase() === label.toLocaleLowerCase(),
          ) &&
          this.data.labels.length < MAX_LABELS
        ) {
          this.data.labels.push(label);
          changed = true;
        }
      }
    }
    return changed;
  }

  /**
   * Serialize writes and coalesce bursts (checklist taps, drags) into one
   * write. Markdown files are written first; data.json then holds settings.
   */
  saveBoard(request: SaveRequest = { kind: 'full' }): Promise<SaveResult> {
    this.dirtySinceSave = true;
    if (request.kind !== 'metadata') {
      this.noteIndexGeneration += 1;
      if (!this.preserveActiveOrderCache) this.activeOrderCache = null;
    }
    this.data.version = DATA_VERSION;

    // Freeze note values at enqueue time: callers and the editor may continue
    // mutating their live objects while an earlier vault write is in flight.
    const stableRequest: SaveRequest =
      request.kind === 'delta'
        ? {
            kind: 'delta',
            upserts: request.upserts.map((note) => cloneNote(note)),
            deletedIds: [...request.deletedIds],
            authorizedDeletionIds: [...(request.authorizedDeletionIds ?? [])],
          }
        : request.kind === 'full'
          ? {
              kind: 'full',
              authorizedDeletionIds: [...(request.authorizedDeletionIds ?? [])],
            }
          : request;
    this.pendingSaveRequest = mergeSaveRequests(this.pendingSaveRequest, stableRequest);

    // Each caller gets its own receipt for the merged batch that
    // persists its request — never a shared aggregate that an unrelated
    // earlier failure could poison (which made permanent deletion restore
    // notes whose files were already gone).
    const receipt = new Promise<SaveResult>((resolve) => {
      this.pendingSaveWaiters.push(resolve);
    });
    if (!this.saveInFlight) {
      this.saveInFlight = true;
      void this.drainSaveQueue();
    }
    return receipt;
  }

  /**
   * Drain coalesced requests serially; unrelated edits never trigger a
   * full-board scan. Each merged batch resolves exactly the waiters that
   * were coalesced into it, with that batch's own structured outcome.
   */
  private async drainSaveQueue(): Promise<void> {
    let successful = true;
    while (this.pendingSaveRequest) {
      const request = this.pendingSaveRequest;
      const waiters = this.pendingSaveWaiters;
      this.pendingSaveRequest = null;
      this.pendingSaveWaiters = [];
      let result: SaveResult;
      try {
        result = await this.persistBoard(request);
      } catch (error) {
        result = {
          noteDataPersisted: false,
          metadataPersisted: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
      if (!result.noteDataPersisted || !result.metadataPersisted) {
        successful = false;
        console.error('My Board: failed to save data', result.error);
        new Notice(t('notice.saveFailed'));
      }
      for (const resolve of waiters) resolve(result);
    }
    if (successful && !this.pendingSaveRequest) this.dirtySinceSave = false;
    this.saveInFlight = false;
  }

  private slimMeta(): BoardMetaSlim {
    return {
      version: this.data.version,
      labels: [...this.data.labels],
      settings: { ...this.data.settings },
      storage: this.data.storage,
      migratedAt: this.data.migratedAt,
    };
  }

  private metaFilePath(file: string): string {
    const dir = this.manifest.dir ?? `.obsidian/plugins/${this.manifest.id}`;
    return normalizePath(`${dir}/${file}`);
  }

  private async persistBoard(request: SaveRequest): Promise<SaveResult> {
    if (!this.storageReady) {
      // Before the initial vault scan completes, only the complete JSON
      // snapshot can safely represent both pre-existing and newly-created notes.
      await this.saveData(this.data);
      return { noteDataPersisted: true, metadataPersisted: true };
    }
    try {
      if (request.kind === 'full') {
        await this.store.sync(this.data.notes, {
          authorizedDeletionIds: request.authorizedDeletionIds ?? [],
        });
        if (this.data.notes.length > 0 && this.store.noteCount < this.data.notes.length) {
          throw new Error('Not every note reached the vault folder');
        }
      } else if (request.kind === 'delta') {
        await this.store.syncDelta(request.upserts, request.deletedIds, {
          authorizedDeletionIds: request.authorizedDeletionIds ?? [],
        });
      }
    } catch (error) {
      // If a Markdown write fails (disk full, permissions, sync lock, or the
      // deletion circuit breaker tripped), preserve the board in a dedicated
      // recovery artifact instead of silently turning the slim settings file
      // into a second full-board store. Only if even that fails does the
      // legacy full-board data.json write apply.
      const recovered = await this.writeRecoveryArtifact().catch(() => false);
      if (!recovered) {
        await this.saveData({ ...this.data, storage: 'json', version: DATA_VERSION }).catch(
          () => undefined,
        );
      }
      return {
        noteDataPersisted: false,
        metadataPersisted: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    // Markdown is persisted; a metadata failure must not retroactively
    // report the note operation as failed (its files are already written).
    try {
      // Metadata is always merged after the note operation, including for
      // delta and metadata-only saves; no full note serialization is needed.
      await this.writeMetaMerged();
      return { noteDataPersisted: true, metadataPersisted: true };
    } catch (error) {
      return {
        noteDataPersisted: true,
        metadataPersisted: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * Writes a dedicated, verifiable recovery artifact when Markdown
   * persistence fails. Unlike the legacy emergency fallback it does not
   * turn the slim settings file into a second board store: the artifact is
   * a timestamped JSON record in the plugin folder, read back and compared
   * before it is trusted, and merged back on the next startup (Markdown
   * copies still win equal timestamps) before being removed.
   */
  private async writeRecoveryArtifact(): Promise<boolean> {
    if (!this.manifest.dir) return false;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const path = this.metaFilePath(`recovery-${stamp}.json`);
    const serialized = JSON.stringify({
      createdAt: Date.now(),
      reason: 'markdown-save-failed',
      version: DATA_VERSION,
      notes: this.data.notes,
      labels: this.data.labels,
      settings: this.data.settings,
    });
    const adapter = this.app.vault.adapter;
    await adapter.write(path, serialized);
    if ((await adapter.read(path)) !== serialized) return false;
    // Keep the newest few artifacts; older ones are superseded by a verified
    // newer capture of the same board and only add sync surface.
    try {
      const listing = await adapter.list(this.metaFilePath(''));
      const recoveries = listing.files
        .map((file) => file.split('/').pop() ?? file)
        .filter((name) => /^recovery-.*\.json$/i.test(name))
        .sort();
      for (const name of recoveries.slice(0, -3)) {
        await adapter.remove(this.metaFilePath(name)).catch(() => undefined);
      }
    } catch {
      // Pruning is best-effort; the new artifact is already verified.
    }
    return true;
  }

  /** Reads the newest recovery artifact, if any, for startup merge. */
  private async readRecoveryArtifact(): Promise<{ notes: Note[]; path: string } | null> {
    if (!this.manifest.dir) return null;
    try {
      const adapter = this.app.vault.adapter;
      const listing = await adapter.list(this.metaFilePath(''));
      const names = listing.files
        .map((file) => file.split('/').pop() ?? file)
        .filter((name) => /^recovery-.*\.json$/i.test(name))
        .sort();
      const newest = names[names.length - 1];
      if (!newest) return null;
      const parsed: unknown = JSON.parse(await adapter.read(this.metaFilePath(newest)));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      const record = parsed as Record<string, unknown>;
      const notes = normalizeData({ notes: record.notes }).notes;
      return notes.length ? { notes, path: this.metaFilePath(newest) } : null;
    } catch {
      return null;
    }
  }

  /**
   * Write the slim data.json (settings + label registry) sync-safely:
   * re-read the on-disk copy (another device may have saved since the last
   * write from this device), three-way merge it against the last
   * mutually-known state, and skip the write when nothing changed. A rolling
   * backup mirror is refreshed whenever a write does happen.
   */
  private async writeMetaMerged(): Promise<void> {
    let payload: BoardMetaSlim = { ...this.slimMeta(), storage: 'markdown', version: DATA_VERSION };
    try {
      const diskRaw = await this.app.vault.adapter.read(this.metaFilePath('data.json'));
      const remote = normalizeData(JSON.parse(diskRaw));
      if (this.metaBase) {
        const remoteSlim: BoardMetaSlim = {
          version: remote.version,
          labels: remote.labels,
          settings: remote.settings,
          storage: remote.storage,
          migratedAt: remote.migratedAt,
        };
        payload = mergeBoardMeta(this.metaBase, payload, remoteSlim);
        // Adopt merged values locally so this device converges immediately.
        this.data.settings = { ...payload.settings };
        this.data.labels = [...payload.labels];
      }
    } catch {
      // Unreadable/absent on-disk meta: write the local copy as-is.
    }
    const serialized = JSON.stringify({
      version: payload.version,
      notes: [],
      labels: payload.labels,
      settings: payload.settings,
      storage: payload.storage ?? 'markdown',
      migratedAt: payload.migratedAt,
    });
    if (serialized === this.lastMetaWritten) return;
    await this.saveData(JSON.parse(serialized) as BoardData);
    this.lastMetaWritten = serialized;
    this.metaBase = {
      version: payload.version,
      labels: [...payload.labels],
      settings: { ...payload.settings },
      storage: payload.storage,
      migratedAt: payload.migratedAt,
    };
    try {
      await this.app.vault.adapter.write(this.metaFilePath('data.backup.json'), serialized);
    } catch {
      // The backup mirror is best-effort insurance for settings/labels.
    }
  }

  /** Diagnose on-disk storage against the index (missing/orphan/duplicate files). */
  async verifyStorage(): Promise<string> {
    const report = await this.store.verify();
    const summary = t('notice.storageCheck', {
      indexed: report.indexedNotes,
      files: report.filesOnDisk,
      missing: report.missingFiles.length,
      orphaned: report.orphanFiles.length,
      duplicates: report.duplicateIds.length,
      snapshots: report.historySnapshots,
    });
    new Notice(summary);
    return summary;
  }

  /**
   * Keeps the inverted search index current. Full rebuild once; after that,
   * only notes whose updatedAt changed since the last sync are re-indexed
   * (change detection the file store already relies on for write-skipping).
   */
  ensureSearchIndex(): void {
    if (!this.searchIndexDirty && this.searchIndexSeenGeneration === this.noteIndexGeneration) {
      return;
    }
    if (this.searchIndexDirty || this.indexedUpdatedAt.size === 0) {
      this.searchIndex.rebuild(this.data.notes);
      this.indexedUpdatedAt.clear();
      for (const note of this.data.notes) this.indexedUpdatedAt.set(note.id, note.updatedAt);
    } else {
      const current = new Set<string>();
      for (const note of this.data.notes) {
        current.add(note.id);
        if (this.indexedUpdatedAt.get(note.id) !== note.updatedAt) {
          this.searchIndex.setNote(note);
          this.indexedUpdatedAt.set(note.id, note.updatedAt);
        }
      }
      for (const id of [...this.indexedUpdatedAt.keys()]) {
        if (!current.has(id)) {
          this.searchIndex.removeById(id);
          this.indexedUpdatedAt.delete(id);
        }
      }
    }
    this.searchIndexDirty = false;
    this.searchIndexSeenGeneration = this.noteIndexGeneration;
  }

  // ---------------------------------------------------------------------------
  // Google Keep sync (experimental, unofficial protocol)
  //
  // The Google master token lives in Obsidian SecretStorage. Non-secret
  // cursor and mapping metadata is device-local; it is never written to notes
  // or the plugin's synced data.json. Push remains manual.
  // ---------------------------------------------------------------------------

  loadGoogleKeepSyncState(): GoogleKeepSyncLocalState {
    const fallback: GoogleKeepSyncLocalState = {
      email: '',
      token: '',
      deviceId: generateGoogleKeepClientId()
        .replace(/[^0-9a-f]/gi, '')
        .slice(0, 16),
      cursor: null,
      enabledAt: null,
      lastPulledAt: null,
      lastReport: '',
      labels: [],
      remote: {},
    };
    let parsed: Partial<GoogleKeepSyncLocalState> = {};
    try {
      const storageKey = this.keepSyncStorageKey();
      const raw =
        window.localStorage.getItem(storageKey) ??
        (storageKey === KEEP_SYNC_STORAGE_KEY
          ? null
          : window.localStorage.getItem(KEEP_SYNC_STORAGE_KEY));
      if (raw) parsed = JSON.parse(raw) as Partial<GoogleKeepSyncLocalState>;
    } catch {
      // Corrupt metadata falls back to a fresh state without touching the token.
    }

    const secretStorage = (
      this.app as App & {
        secretStorage?: {
          getSecret: (id: string) => string | null;
          setSecret: (id: string, secret: string) => void;
        };
      }
    ).secretStorage;
    const restored = restoreGoogleKeepToken(
      parsed,
      secretStorage,
      {
        write: (safeRecord) =>
          window.localStorage.setItem(this.keepSyncStorageKey(), JSON.stringify(safeRecord)),
        remove: () => {
          window.localStorage.removeItem(this.keepSyncStorageKey());
          window.localStorage.removeItem(KEEP_SYNC_STORAGE_KEY);
        },
      },
      KEEP_TOKEN_SECRET_ID,
    );
    if (restored.warning) {
      if (restored.warning === 'secret-unavailable') {
        new Notice(t('notice.keepSecretUnavailable'));
      } else {
        console.error(`My Board: Google Keep credential restore failed (${restored.warning})`);
        new Notice(t('notice.keepSecretMigrationFailed'));
      }
    }
    const token = restored.token;

    return {
      ...fallback,
      ...parsed,
      token,
      labels: Array.isArray(parsed.labels) ? parsed.labels : [],
      remote: parsed.remote && typeof parsed.remote === 'object' ? parsed.remote : {},
    };
  }

  saveGoogleKeepSyncState(state: GoogleKeepSyncLocalState): void {
    const secretStorage = (
      this.app as App & {
        secretStorage?: {
          getSecret: (id: string) => string | null;
          setSecret: (id: string, secret: string) => void;
        };
      }
    ).secretStorage;
    if (!secretStorage) {
      new Notice(t('notice.keepSecretUnavailable'));
      return;
    }
    try {
      // The public SecretStorage API has no remove method. An empty value is
      // the explicit disconnected marker; the restore helper distinguishes it
      // from null (which means no secret exists) and never revives old tokens.
      secretStorage.setSecret(KEEP_TOKEN_SECRET_ID, state.token);
      const persisted = { ...state, token: '' };
      window.localStorage.setItem(this.keepSyncStorageKey(), JSON.stringify(persisted));
    } catch (error) {
      console.error(
        'My Board: could not save the Google Keep token in Obsidian SecretStorage',
        error,
      );
      new Notice(t('notice.keepSecretSaveFailed'));
    }
  }

  /** Vault-scoped localStorage key for Google Keep sync metadata. */
  private keepSyncStorageKey(): string {
    const basePath = (this.app.vault.adapter as { basePath?: string }).basePath ?? '';
    return googleKeepStateStorageKey(basePath);
  }

  private keepTransport: GoogleKeepTransport = async (request) => {
    const response = await requestUrl({
      url: request.url,
      method: request.method,
      headers: request.headers,
      body: request.form ? new URLSearchParams(request.form).toString() : request.body,
      contentType: request.form
        ? 'application/x-www-form-urlencoded'
        : request.body
          ? 'application/json'
          : undefined,
      throw: false,
    });
    return {
      status: response.status,
      headers: response.headers,
      text: response.text,
      bodyBytes: response.arrayBuffer,
    };
  };

  private googleKeepClient(state: GoogleKeepSyncLocalState): GoogleKeepSyncClient {
    return new GoogleKeepSyncClient(
      { email: state.email, masterToken: state.token, deviceId: state.deviceId },
      this.keepTransport,
    );
  }

  async pullGoogleKeep(manual: boolean): Promise<void> {
    const state = this.loadGoogleKeepSyncState();
    if (!state.token || !state.email) {
      if (manual) {
        new Notice(t('notice.googleConnectFirst'));
      }
      return;
    }
    const client = this.googleKeepClient(state);
    let result;
    try {
      try {
        result = await client.syncAll(state.cursor);
      } catch (error) {
        if (!(error instanceof GoogleKeepResyncRequiredError)) throw error;
        state.cursor = null;
        result = await client.syncAll(null);
      }
    } catch (error) {
      console.error('My Board Google Keep pull failed', error);
      if (manual) {
        new Notice(
          t('notice.googlePullFailed', {
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      }
      return;
    }

    // Merge server label registry into local sync state.
    const labelById = new Map<string, string>(state.labels.map((l) => [l.id, l.name]));
    for (const label of result.parsed.labels) labelById.set(label.id, label.name);

    // Download missing attachments (keyed by blob server id).
    const attachmentsByBlobServerId = new Map<
      string,
      { path: string; name: string; mime: string }
    >();
    let downloaded = 0;
    let failedDownloads = 0;
    const existingAttachmentPaths = new Set(
      this.data.notes.flatMap((note) => note.attachments.map((item) => item.path)),
    );
    for (const note of this.data.notes) {
      for (const item of note.attachments) {
        const match = /keep-([a-z0-9-]+)\./i.exec(item.name);
        if (match) attachmentsByBlobServerId.set(match[1], { ...item });
      }
    }
    for (const pulledNote of result.parsed.notes) {
      for (const blob of pulledNote.blobs) {
        if (!blob.serverId || attachmentsByBlobServerId.has(blob.serverId)) continue;
        try {
          const bytes = await client.downloadBlob(blob);
          const ext = keepBlobExtension(blob);
          const folder = await this.ensureAttachmentFolder();
          const name = `keep-${blob.serverId}.${ext}`;
          let path = normalizePath(`${folder}/${name}`);
          let attempt = 2;
          while (existingAttachmentPaths.has(path)) {
            path = normalizePath(`${folder}/keep-${blob.serverId}-${attempt}.${ext}`);
            attempt += 1;
          }
          const created = await this.app.vault.createBinary(path, bytes);
          existingAttachmentPaths.add(created.path);
          attachmentsByBlobServerId.set(blob.serverId, {
            path: created.path,
            name,
            mime: blob.mimetype || mimeFromName(name),
          });
          downloaded += 1;
        } catch (error) {
          console.warn('My Board could not download a Google Keep attachment', error);
          failedDownloads += 1;
        }
      }
    }

    const baseRemoteUpdated: Record<string, number> = {};
    for (const [syncId, entry] of Object.entries(state.remote)) baseRemoteUpdated[syncId] = entry.u;
    const { notes: mergedNotes, report } = applyPulledNotes(this.data.notes, result.parsed, {
      baseRemoteUpdated,
      labelNamesById: labelById,
      now: Date.now(),
      makeId: () => makeId(),
      nextSortOrder: this.nextOrder(),
      attachmentsByBlobServerId,
    });

    for (const snapshotId of report.snapshotIds) {
      const old = this.noteById(snapshotId);
      if (old) await this.snapshotNotePreviousVersion(old);
    }
    this.data.notes = mergedNotes;
    this.mergeLabelsFromNotes();

    state.labels = [...labelById.entries()].map(([id, name]) => ({ id, name }));
    state.cursor = result.cursor || state.cursor;
    state.lastPulledAt = Date.now();
    for (const [syncId, updatedAt] of Object.entries(report.newRemoteUpdated)) {
      const echoed = result.echoed.get(syncId);
      state.remote[syncId] = {
        u: updatedAt,
        b: echoed?.baseVersion ?? state.remote[syncId]?.b,
      };
    }
    const summary =
      t('notice.googlePullSummary', {
        created: report.created,
        updated: report.updated,
        trashed: report.trashed,
        kept: report.keptLocal,
        downloaded,
      }) +
      (failedDownloads ? t('notice.googlePullFailedDownloads', { count: failedDownloads }) : '.');
    state.lastReport = summary;
    this.saveGoogleKeepSyncState(state);
    await this.saveBoard();
    this.refreshViews();
    if (manual) new Notice(summary);
  }

  async pushGoogleKeep(): Promise<void> {
    const state = this.loadGoogleKeepSyncState();
    if (!state.token || !state.email) {
      new Notice(t('notice.googleConnectFirst'));
      return;
    }
    if (!state.enabledAt) state.enabledAt = Date.now();
    const enabledAt = state.enabledAt;

    // Private and edit-locked notes never push, unlocked or not: a note
    // vaulted after an earlier sync keeps its existing remote copy (push
    // exclusion cannot delete it), but no new private content is uploaded.
    const updates = this.data.notes.filter(
      (note) =>
        note.syncId &&
        !note.privateNote &&
        !note.locked &&
        note.updatedAt > (state.remote[note.syncId]?.u ?? 0),
    );
    const creates = this.data.notes.filter(
      (note) =>
        !note.syncId &&
        !note.trashed &&
        !note.privateNote &&
        !note.locked &&
        note.createdAt >= enabledAt,
    );
    const candidates = [...creates, ...updates];
    if (!candidates.length) {
      new Notice(t('notice.googleNoLocalChanges'));
      return;
    }

    // Assign stable sync ids BEFORE pushing, and persist them first in the
    // vault — a retry after a lost response then reuses the same ids
    // instead of creating duplicates on the server.
    for (const note of candidates) {
      if (!note.syncId) note.syncId = generateGoogleKeepClientId(note.createdAt);
      if (!note.syncTextId) note.syncTextId = generateGoogleKeepClientId(note.createdAt);
    }
    await this.saveBoard({ kind: 'delta', upserts: candidates, deletedIds: [] });

    const labelIdByName = new Map(state.labels.map((label) => [label.name, label.id]));
    const pushLabels: Array<Record<string, unknown>> = [];
    for (const note of candidates) {
      for (const name of note.labels) {
        if (!labelIdByName.has(name)) {
          const id = generateGoogleKeepLabelId();
          labelIdByName.set(name, id);
          state.labels.push({ id, name });
          pushLabels.push(buildPushLabel(name, id, Date.now()));
        }
      }
    }

    const nodes = candidates.flatMap((note) =>
      buildPushNodes(cloneNote(note), {
        now: Date.now(),
        textItemId: note.syncTextId ?? generateGoogleKeepClientId(note.createdAt),
        labelIdsByName: labelIdByName,
        baseVersion: note.syncId ? state.remote[note.syncId]?.b : undefined,
      }),
    );

    const client = this.googleKeepClient(state);
    let result;
    try {
      result = await client.syncAll(state.cursor, nodes, pushLabels);
    } catch (error) {
      console.error('My Board Google Keep push failed', error);
      new Notice(
        t('notice.googlePushFailed', {
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      return;
    }

    for (const note of candidates) {
      if (!note.syncId) continue;
      const echoed = result.echoed.get(note.syncId);
      if (echoed?.serverId) note.syncServerId = echoed.serverId;
      state.remote[note.syncId] = {
        u: echoed?.updatedAt ?? note.updatedAt,
        b: echoed?.baseVersion ?? state.remote[note.syncId]?.b,
      };
    }
    if (result.parsed.labels.length) {
      const byId = new Map(state.labels.map((label) => [label.id, label.name]));
      for (const label of result.parsed.labels) byId.set(label.id, label.name);
      state.labels = [...byId.entries()].map(([id, name]) => ({ id, name }));
    }
    state.cursor = result.cursor || state.cursor;
    state.lastReport = t('notice.googlePushed', { count: candidates.length });
    this.saveGoogleKeepSyncState(state);
    await this.saveBoard({ kind: 'delta', upserts: candidates, deletedIds: [] });
    this.refreshViews();
    new Notice(state.lastReport);
  }

  // ---------------------------------------------------------------------------
  // Version history
  // ---------------------------------------------------------------------------

  private noteContentSignature(note: Note): string {
    return JSON.stringify({
      t: note.title,
      x: note.text,
      c: note.color,
      p: note.pinned,
      a: note.archived,
      tr: note.trashed,
      l: note.labels,
      cl: note.checklist,
      at: note.attachments.map((item) => item.path),
      r: note.reminderAt ?? null,
      rr: note.reminderRepeat,
      s: note.status ?? null,
      pr: note.priority ?? null,
      cs: note.cardSize ?? null,
      lk: note.locked,
      pv: note.privateNote,
    });
  }

  /**
   * Snapshot a note's outgoing contents before they are replaced, once per
   * distinct content state. Returns false when a required snapshot could
   * not be written (callers performing destructive mutations must abort);
   * editor-save callers may ignore the result. When history is disabled or
   * storage is not ready there is nothing to snapshot and it returns true.
   */
  async snapshotNotePreviousVersion(note: Note): Promise<boolean> {
    if (!this.data.settings.versionHistoryEnabled || !this.storageReady) return true;
    const signature = this.noteContentSignature(note);
    if (this.versionSignatures.get(note.id) === signature) return true;
    try {
      await this.store.saveVersion(cloneNote(note), this.data.settings.versionHistoryLimit);
      this.versionSignatures.set(note.id, signature);
      return true;
    } catch (error) {
      console.warn('My Board could not save a version snapshot', error);
      return false;
    }
  }

  async listNoteVersions(noteId: string) {
    if (!this.storageReady) return [];
    return this.store.listVersions(noteId);
  }

  /**
   * Restore a snapshot as the live note. The current contents are
   * snapshotted first (inside saveEditorNote), so a restore is reversible.
   */
  async restoreNoteVersion(noteId: string, path: string): Promise<boolean> {
    const version = await this.store.readVersion(path).catch(() => null);
    if (!version || version.id !== noteId) {
      new Notice(t('notice.versionUnreadable'));
      return false;
    }
    if (version.privateNote && !(await this.requirePrivateUnlock())) return false;
    const when = friendlyDate(new Date(version.updatedAt).toISOString());
    version.id = noteId;
    await this.saveEditorNote(version, [], []);
    new Notice(t('notice.versionRestored', { when }));
    return true;
  }

  /** Open the version-history browser for a note (used by editor/card menus). */
  openVersionHistory(noteId: string): void {
    const note = this.noteById(noteId);
    if (note?.locked) {
      new Notice(t('notice.lockedEditBlocked'));
      return;
    }
    if (note?.privateNote && !this.isVaultUnlocked()) {
      void this.requirePrivateUnlock().then((ok) => {
        if (ok) this.openVersionHistory(noteId);
      });
      return;
    }
    const modal = new NoteHistoryModal(this.app, this, noteId);
    modal.onClosed = () => {
      if (this.activeHistoryModal === modal) this.activeHistoryModal = null;
    };
    this.activeHistoryModal = modal;
    modal.open();
  }

  /** Import a Word document as a Markdown note with the original attached. */
  pickWordFile(): void {
    const input = createEl('input');
    input.type = 'file';
    input.accept = '.docx';
    input.addEventListener('change', () => {
      const file = input.files?.[0];
      if (file) void this.importWordFile(file);
    });
    input.click();
  }

  /**
   * Saves files as attachments on a note, then rewrites markdown embed
   * references from their original names to the saved vault basenames.
   */
  private async attachFilesAndRewrite(
    note: Note,
    files: File[],
    originalNames: string[],
    persist = true,
  ): Promise<void> {
    if (!files.length) return;
    const folder = await this.ensureAttachmentFolder();
    const savedNames: string[] = [];
    for (const file of files) {
      const { stem, ext } = splitFileName(safeFileName(file.name));
      let base = `${stem}-${Date.now().toString(36)}-${makeId().slice(0, 6)}${ext}`;
      let path = normalizePath(`${folder}/${base}`);
      if (this.app.vault.getAbstractFileByPath(path)) {
        base = `${stem}-${Date.now().toString(36)}-${makeId().slice(0, 8)}${ext}`;
        path = normalizePath(`${folder}/${base}`);
      }
      const created = await this.app.vault.createBinary(path, await file.arrayBuffer());
      note.attachments.push({
        path: created.path,
        name: file.name || created.name,
        mime: file.type || mimeFromName(file.name),
      });
      savedNames.push(created.name);
    }
    originalNames.forEach((orig, i) => {
      const saved = savedNames[i];
      if (saved && saved !== orig) note.text = note.text.split(orig).join(saved);
    });
    // Direct find, not noteById: the id index may not include a note that
    // was pushed by the bulk importer.
    const stored = this.data.notes.find((n) => n.id === note.id);
    if (stored && stored !== note) {
      stored.attachments = [...note.attachments];
      stored.text = note.text;
      stored.updatedAt = Date.now();
    } else if (!stored) {
      this.data.notes.push(note);
    }
    // Bump updatedAt so the storage sync rewrites the file;
    // otherwise the watcher reloads the pre-attachment version.
    note.updatedAt = Date.now();
    this.mergeLabelsFromNotes();
    if (persist) {
      await this.saveBoard({ kind: 'delta', upserts: [stored ?? note], deletedIds: [] });
    }
  }

  /** Opens the URL import prompt (web page clipping into a note). */
  openUrlImport(): void {
    new UrlImportModal(this.app, (url) => void this.importUrl(url)).open();
  }

  /** Fetches a web page and opens it as a draft note for review. */
  async importUrl(rawUrl: string): Promise<void> {
    const url = rawUrl.trim();
    if (!/^https?:\/\//i.test(url)) {
      new Notice(t('notice.importUrlInvalid'));
      return;
    }
    let html: string;
    try {
      const response = await requestUrl({ url, throw: false });
      if (response.status < 200 || response.status >= 400) {
        new Notice(t('notice.importUrlFailed', { error: `HTTP ${response.status}` }));
        return;
      }
      html = response.text;
    } catch (error) {
      new Notice(
        t('notice.importUrlFailed', {
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      return;
    }
    const ogTitle = /<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i.exec(
      html,
    )?.[1];
    const titleMatch = /<title[^>]*>([^<]+)<\/title>/i.exec(html);
    let host: string;
    try {
      host = new URL(url).hostname;
    } catch {
      host = '';
    }
    const note = makeNote(this.nextOrder(), this.data.settings.defaultColor);
    note.title = decodeXmlEntities((ogTitle || titleMatch?.[1] || host || url).trim());
    note.text = htmlToMarkdownText(html);
    this.openEditor(note);
  }

  /** Opens the vault folder picker for folder import. */
  openFolderImport(): void {
    new FolderPickSuggestModal(
      this.app,
      (folder) => void this.importVaultFolder(folder.path),
    ).open();
  }

  /**
   * Imports every Markdown file under a vault folder as notes; subfolders
   * become labels and local image embeds are copied in as attachments.
   */
  async importVaultFolder(folderPath: string): Promise<void> {
    const root = normalizePath(folderPath);
    const notesFolder = normalizePath(this.data.settings.notesFolder);
    const collected: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      let listing: Awaited<ReturnType<typeof this.app.vault.adapter.list>>;
      try {
        listing = await this.app.vault.adapter.list(dir);
      } catch {
        return;
      }
      for (const f of listing.files) {
        if (/\.md$/i.test(f)) collected.push(f);
      }
      for (const d of listing.folders) {
        if ((d.split('/').pop() ?? '').startsWith('.')) continue;
        await walk(d);
      }
    };
    await walk(root);
    let imported = 0;
    let skipped = 0;
    const importedNotes: Note[] = [];
    for (const path of collected) {
      if (path.startsWith(`${notesFolder}/`)) {
        skipped += 1;
        continue;
      }
      let raw: string;
      try {
        raw = await this.app.vault.adapter.read(path);
      } catch {
        continue;
      }
      const parsed = parsePlainMarkdown(raw, path);
      const relDir = root
        ? path
            .slice(root.length + 1)
            .split('/')
            .slice(0, -1)
            .join('/')
        : '';
      const note = makeNote(this.nextOrder() - imported * 1000, this.data.settings.defaultColor);
      note.title = parsed.title;
      note.labels = relDir ? [relDir] : [];
      const embedded = await this.extractFolderEmbeds(parsed.text, path);
      note.text = embedded.text;
      if (embedded.files.length) {
        await this.attachFilesAndRewrite(note, embedded.files, embedded.names, false);
      } else {
        this.data.notes.push(note);
      }
      importedNotes.push(note);
      imported += 1;
    }
    this.mergeLabelsFromNotes();
    if (importedNotes.length) {
      await this.saveBoard({ kind: 'delta', upserts: importedNotes, deletedIds: [] });
    } else {
      await this.saveBoard({ kind: 'metadata' });
    }
    this.refreshViews();
    new Notice(t('notice.folderImported', { count: imported, skipped }));
  }

  /** Copies local image embeds referenced by a folder note into attachments. */
  private async extractFolderEmbeds(
    text: string,
    mdPath: string,
  ): Promise<{ text: string; files: File[]; names: string[] }> {
    const refs = new Set<string>();
    for (const m of text.matchAll(/!\[\[([^\]]+)\]\]/g)) {
      refs.add(m[1].split('|')[0].trim());
    }
    for (const m of text.matchAll(/!\[[^\]]*\]\(([^)\s]+)\)/g)) {
      if (!/^(https?:|data:)/i.test(m[1])) refs.add(m[1].split('#')[0]);
    }
    const dir = mdPath.split('/').slice(0, -1).join('/');
    const resolveRel = (rel: string): string => {
      const out: string[] = [];
      for (const part of `${dir}/${rel}`.split('/')) {
        if (!part || part === '.') continue;
        else if (part === '..') out.pop();
        else out.push(part);
      }
      return out.join('/');
    };
    const files: File[] = [];
    const names: string[] = [];
    const byRef = new Map<string, string>();
    for (const ref of refs) {
      const base = ref.split('/').pop() ?? ref;
      let file =
        this.app.vault.getAbstractFileByPath(resolveRel(ref)) ??
        this.app.vault.getAbstractFileByPath(ref);
      if (!(file instanceof TFile)) {
        file = this.app.vault.getFiles().find((f) => f.name === base) ?? null;
      }
      if (!(file instanceof TFile)) continue;
      const bytes = new Uint8Array(await this.app.vault.readBinary(file));
      files.push(new File([new Uint8Array(bytes)], file.name, { type: mimeFromName(file.name) }));
      names.push(file.name);
      byRef.set(ref, file.name);
    }
    let out = text;
    for (const [ref, name] of byRef) {
      out = out.split(`![[${ref}]]`).join(`![[${name}]]`);
      out = out.split(`](${ref})`).join(`](${name})`);
    }
    return { text: out, files, names };
  }

  async importWordFile(file: File): Promise<void> {
    try {
      const bytes = await readArchiveFileBytes(file);
      const parsed = await parseDocx(bytes);
      const note = makeNote(this.nextOrder(), this.data.settings.defaultColor);
      note.title = parsed.title || (file.name || t('import.wordDocument')).replace(/\.docx$/i, '');
      note.text = parsed.markdown;
      if (parsed.images.length) {
        const imageFiles = parsed.images.map(
          (img) => new File([new Uint8Array(img.bytes)], img.name, { type: img.mime }),
        );
        await this.attachFilesAndRewrite(
          note,
          [file, ...imageFiles],
          [file.name, ...parsed.images.map((img) => img.name)],
        );
        const stored = this.noteById(note.id);
        this.openEditor(stored ? cloneNote(stored) : note);
      } else {
        this.openEditor(note, [file]);
      }
    } catch (error) {
      console.error('My Board could not read that Word document', error);
      new Notice(
        t('notice.wordReadFailed', {
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  }

  /** Export notes as a single Word document (opens in Word/Google Docs). */
  async exportNotesAsDocx(notes: Note[]): Promise<void> {
    if (!notes.length) {
      new Notice(t('notice.noNotesToExport'));
      return;
    }
    try {
      const bytes = await notesToDocx(notes);
      await this.saveExportFile(
        `my-board-notes-${exportStamp()}.docx`,
        bytes,
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      );
      new Notice(t('notice.exportedAsWord', { count: notes.length }));
    } catch (error) {
      console.error('My Board could not export as Word', error);
      new Notice(t('notice.wordExportFailed'));
    }
  }

  /** Copy a note as rich text (HTML) so it pastes formatted into Docs/Word/OneNote. */
  async copyNoteAsRichText(note: Note): Promise<void> {
    if (!(await this.requireNoteAccess(note))) return;
    const checklistMd = note.checklist.length
      ? '\n\n' +
        note.checklist
          .map((item) => `- [${item.checked ? 'x' : ' '}] ${'  '.repeat(item.indent)}${item.text}`)
          .join('\n')
      : '';
    const bodyMd = `${note.text}${checklistMd}`;
    const html =
      (note.title.trim() ? `<h1>${escapeHtml(note.title.trim())}</h1>\n` : '') +
      markdownToHtml(bodyMd);
    const plain = [note.title, bodyMd].filter((part) => part && part.trim()).join('\n\n');
    try {
      await navigator.clipboard.write([
        new ClipboardItem({
          'text/html': new Blob([html], { type: 'text/html' }),
          'text/plain': new Blob([plain], { type: 'text/plain' }),
        }),
      ]);
      new Notice(t('notice.copiedRich'));
    } catch {
      if (await copyTextToClipboard(plain)) {
        new Notice(t('notice.copiedPlainFallback'));
      } else {
        new Notice(t('notice.copyFailed'));
      }
    }
  }

  /** Delete one version snapshot of a note. */
  async deleteNoteVersion(noteId: string, path: string): Promise<boolean> {
    try {
      const removed = await this.store.deleteVersion(noteId, path);
      if (removed) {
        // The latest snapshot may be gone; let the next save re-snapshot.
        this.versionSignatures.delete(noteId);
      }
      return removed;
    } catch (error) {
      console.warn('My Board could not delete a version snapshot', error);
      new Notice(t('notice.versionDeleteFailed'));
      return false;
    }
  }

  /** Delete every version snapshot of a note (current contents untouched). */
  async clearNoteVersions(noteId: string): Promise<void> {
    this.versionSignatures.delete(noteId);
    await this.store.deleteVersions(noteId);
  }

  /** Save a text file into the exports folder (also downloads on desktop). */
  async exportTextFile(name: string, text: string): Promise<void> {
    await this.saveExportFile(name, new TextEncoder().encode(text), 'text/markdown');
  }

  scheduleSave(): void {
    void this.saveBoard();
  }

  refreshViews(): void {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_MY_BOARD)) {
      const view = leaf.view;
      if (view instanceof MyBoardView) view.render();
    }
  }

  // ---------------------------------------------------------------------------
  // Workspace
  // ---------------------------------------------------------------------------

  /**
   * When enabled, freshly opened empty tabs become My Board tabs, so
   * the board is the default home view after installation. Opt out in
   * Settings → General → "Open My Board in new tabs".
   */
  private registerDefaultTabBehavior(): void {
    const whenReady = (callback: () => void): void => {
      if (typeof this.app.workspace.onLayoutReady === 'function') {
        this.app.workspace.onLayoutReady(callback);
      } else {
        callback();
      }
    };
    whenReady(() => {
      this.registerEvent(
        this.app.workspace.on('active-leaf-change', (leaf) => {
          if (leaf) this.maybeConvertEmptyLeaf(leaf);
        }),
      );
      const active = this.app.workspace.getMostRecentLeaf();
      if (active) this.maybeConvertEmptyLeaf(active);
      if (
        this.data.settings.openInNewTabs &&
        !this.app.workspace.getLeavesOfType(VIEW_TYPE_MY_BOARD).length
      ) {
        window.setTimeout(() => void this.activateView(), 0);
      }
    });
  }

  private maybeConvertEmptyLeaf(leaf: WorkspaceLeaf): void {
    if (!this.data.settings.openInNewTabs || this.convertingEmptyLeaf) return;
    let type: string | undefined;
    try {
      type = leaf.getViewState().type;
    } catch {
      return;
    }
    if (type !== 'empty') return;
    this.convertingEmptyLeaf = true;
    void leaf
      .setViewState({ type: VIEW_TYPE_MY_BOARD, active: true })
      .then(() => {
        this.convertingEmptyLeaf = false;
      })
      .catch(() => {
        this.convertingEmptyLeaf = false;
      });
  }

  async activateView(): Promise<void> {
    const existing = this.app.workspace.getLeavesOfType(VIEW_TYPE_MY_BOARD);
    const first = existing[0];
    if (first) {
      // A board restored into a narrow sidebar dock is nearly unusable (the
      // search box collapses and cards stack in one column). On wide screens
      // move it into a main-area tab so it gets the room Keep expects.
      const viewEl = (first.view as unknown as { contentEl?: HTMLElement }).contentEl;
      const width = viewEl?.clientWidth ?? 0;
      const wideScreen = window.innerWidth >= 760;
      if (wideScreen && width > 0 && width < 560 && !Platform.isMobile) {
        const leaf = this.app.workspace.getLeaf(true);
        await leaf.setViewState({ type: VIEW_TYPE_MY_BOARD, active: true });
        first.detach();
        await this.app.workspace.revealLeaf(leaf);
        return;
      }
      await this.app.workspace.revealLeaf(first);
      return;
    }
    const leaf = this.app.workspace.getLeaf(true);
    await leaf.setViewState({ type: VIEW_TYPE_MY_BOARD, active: true });
    await this.app.workspace.revealLeaf(leaf);
  }

  nextOrder(): number {
    let min = Number.POSITIVE_INFINITY;
    for (const note of this.data.notes) {
      if (!note.archived && !note.trashed && note.sortOrder < min) min = note.sortOrder;
    }
    return Number.isFinite(min) ? min - 1000 : 0;
  }

  /** Monotonic revision used by views to memoize derived note collections. */
  get noteDataRevision(): number {
    return this.noteIndexGeneration;
  }

  /** O(1) note lookup by id; the index rebuilds lazily after each save. */
  noteById(id: string): Note | undefined {
    if (
      this.noteIndexBuiltGeneration !== this.noteIndexGeneration ||
      this.noteIndex.size !== this.data.notes.length
    ) {
      this.noteIndex.clear();
      for (const note of this.data.notes) this.noteIndex.set(note.id, note);
      this.noteIndexBuiltGeneration = this.noteIndexGeneration;
    }
    return this.noteIndex.get(id);
  }

  /** Active notes in board order (pinned first, then fractional sortOrder). */
  private activeOrder(): Note[] {
    if (!this.activeOrderCache) {
      this.activeOrderCache = this.data.notes
        .filter((note) => !note.archived && !note.trashed)
        .sort((a, b) => Number(b.pinned) - Number(a.pinned) || a.sortOrder - b.sortOrder);
    }
    return this.activeOrderCache;
  }

  openEditor(note: Note, initialFiles: File[] = []): void {
    if (note.privateNote && !this.isVaultUnlocked()) {
      void this.requirePrivateUnlock().then((ok) => {
        if (ok) this.openEditor(note, initialFiles);
      });
      return;
    }
    if (note.whiteboard) {
      this.openWhiteboard(note);
      return;
    }
    const modal = new MyBoardNoteModal(this.app, this, note, initialFiles);
    modal.onClosed = () => {
      if (this.activeEditor === modal) {
        this.activeEditor = null;
        this.activeEditorNoteId = null;
      }
    };
    this.activeEditor = modal;
    this.activeEditorNoteId = note.id;
    modal.open();
  }

  /** Vault path of a whiteboard note's sidecar layout file. */
  whiteboardPath(note: Note): string {
    return normalizePath(`${WHITEBOARD_FOLDER}/${note.id}.json`);
  }

  /** Resource URL for a vault file (whiteboard images). */
  imageSrc(path: string): string {
    const file = this.app.vault.getAbstractFileByPath(path);
    return file instanceof TFile ? this.app.vault.getResourcePath(file) : path;
  }

  /** Loads a whiteboard's elements from its sidecar file (cached). */
  async loadWhiteboardElements(note: Note, force = false): Promise<WbElement[]> {
    if (!force) {
      const hit = this.whiteboardCache.get(note.id);
      if (hit) return hit;
    }
    let elements: WbElement[] = [];
    try {
      const path = this.whiteboardPath(note);
      if (await this.app.vault.adapter.exists(path)) {
        const parsed: unknown = JSON.parse(await this.app.vault.adapter.read(path));
        const list = Array.isArray(parsed)
          ? parsed
          : parsed && typeof parsed === 'object'
            ? (parsed as { elements?: unknown }).elements
            : undefined;
        elements = parseWhiteboardElements(list);
      }
    } catch {
      // Unreadable sidecar: start from an empty board rather than failing.
      elements = [];
    }
    this.whiteboardCache.set(note.id, elements);
    return elements;
  }

  /** Persists whiteboard elements and refreshes the note's text mirror. */
  async saveWhiteboardElements(note: Note, elements: WbElement[]): Promise<void> {
    this.whiteboardCache.set(note.id, elements);
    if (!this.app.vault.getAbstractFileByPath(WHITEBOARD_FOLDER)) {
      await this.app.vault.createFolder(WHITEBOARD_FOLDER);
    }
    const path = this.whiteboardPath(note);
    const content = `${JSON.stringify({ version: 1, elements }, null, 2)}\n`;
    const tmp = `${path}.tmp-${makeId().slice(0, 8)}`;
    try {
      await this.app.vault.adapter.write(tmp, content);
      await this.app.vault.adapter.rename(tmp, path);
    } catch {
      try {
        await this.app.vault.adapter.remove(tmp);
      } catch {
        // Temp cleanup is best-effort.
      }
      await this.app.vault.adapter.write(path, content);
    }
    const stored = this.noteById(note.id) ?? note;
    stored.text = whiteboardMirrorText(elements);
    stored.updatedAt = Date.now();
    await this.saveBoard({ kind: 'delta', upserts: [stored], deletedIds: [] });
  }

  /** Creates an empty whiteboard note and opens it. */
  createWhiteboardNote(): void {
    const note = makeNote(this.nextOrder(), this.data.settings.defaultColor);
    note.whiteboard = true;
    this.data.notes.push(note);
    void this.saveBoard({ kind: 'delta', upserts: [note], deletedIds: [] }).then(() => {
      this.refreshViews();
      this.openWhiteboard(note);
    });
  }

  /** Creates one note per dropped file (text files also fill the body). */
  async createNotesFromFiles(files: File[]): Promise<void> {
    if (!files.length) return;
    for (const file of files) {
      if (/\.(tex|latex|ltx)$/i.test(file.name)) {
        await this.importTexFile(await file.text(), file.name);
        continue;
      }
      if (/\.(bib|bibtex)$/i.test(file.name)) {
        await this.importPortableNotes(bibToNotes(parseBibtex(await file.text())), file.name);
        continue;
      }
      const note = makeNote(this.nextOrder(), this.data.settings.defaultColor);
      const isText = /\.(txt|md|markdown)$/i.test(file.name) || file.type.startsWith('text/');
      if (isText) {
        try {
          note.text = (await file.text()).replace(/\s+$/, '');
        } catch {
          // Unreadable text file: keep it as a plain attachment.
        }
        note.title = splitFileName(safeFileName(file.name)).stem;
      }
      this.data.notes.push(note);
      await this.saveEditorNote(note, [file], []);
    }
    this.refreshViews();
    new Notice(t('notice.createdFromDrop', { count: files.length }));
  }

  /** Opens the full-screen whiteboard editor for a note. */
  openWhiteboard(note: Note): void {
    if (note.locked) {
      new Notice(t('notice.lockedEditBlocked'));
      return;
    }
    if (note.privateNote && !this.isVaultUnlocked()) {
      void this.requirePrivateUnlock().then((ok) => {
        if (ok) this.openWhiteboard(note);
      });
      return;
    }
    const modal = new WhiteboardModal(this.app, this, cloneNote(note));
    modal.onClosed = () => {
      if (this.activeWhiteboard === modal) this.activeWhiteboard = null;
    };
    this.activeWhiteboard = modal;
    modal.open();
  }

  /** Applies a language setting immediately and re-renders open views. */
  applyLanguage(settingValue: string): void {
    initLocale(settingValue);
    this.refreshViews();
  }

  /** Opens this plugin's full settings tab in Obsidian Settings. */
  openSettings(): void {
    const setting = (
      this.app as unknown as {
        setting?: {
          openTabById?: (id: string) => void;
          open?: () => void;
          lastTabId?: string;
        };
      }
    ).setting;
    const selectTab = (): void => {
      try {
        setting?.openTabById?.('my-board');
      } catch {
        // Tab selection is best-effort once the modal is open.
      }
    };
    try {
      if (setting && typeof setting.open === 'function') {
        // The settings modal's onOpen reopens lastTabId after its open
        // animation, which would override an immediate openTabById and
        // land on the previously used tab. Pointing lastTabId at this
        // plugin's tab makes onOpen land here; the delayed reselections
        // cover versions where the animation finishes later.
        setting.lastTabId = 'my-board';
        setting.open();
        selectTab();
        window.setTimeout(selectTab, 80);
        window.setTimeout(selectTab, 450);
        return;
      }
      if (setting && typeof setting.openTabById === 'function') {
        setting.lastTabId = 'my-board';
        setting.openTabById('my-board');
        return;
      }
    } catch (error) {
      console.error('My Board: failed to open settings', error);
    }
    void (
      this.app as unknown as {
        commands?: { executeCommandById?: (id: string) => boolean };
      }
    ).commands?.executeCommandById?.('app:open-settings');
  }

  openEditorWithFiles(note: Note, files: File[]): void {
    this.openEditor(note, files);
  }

  openTableNote(): void {
    const note = makeNote(this.nextOrder(), this.data.settings.defaultColor);
    note.title = '';
    note.text = emptyMarkdownTable(3, 3, true);
    this.openEditor(note);
  }

  /** File picker for a single spreadsheet, used by the board and commands. */
  pickSpreadsheetFile(): void {
    const input = createEl('input');
    input.type = 'file';
    input.accept = SPREADSHEET_ACCEPT;
    input.addEventListener('change', () => {
      const file = input.files?.[0];
      if (file) void this.openSpreadsheetImport(file);
    });
    input.click();
  }

  /**
   * Parse a spreadsheet file and ask how to import it. `onChoice` receives
   * the file again for "append" flows (the editor keeps the original file
   * as an attachment); the default creates notes on the board.
   */
  async openSpreadsheetImport(
    file: File,
    options: {
      allowAppend?: boolean;
      onChoice?: (file: File, choice: SpreadsheetImportChoice) => void | Promise<void>;
    } = {},
  ): Promise<void> {
    let sheets: SheetTable[];
    try {
      const bytes = /\.(xlsx|ods)$/i.test(file.name)
        ? await readArchiveFileBytes(file)
        : new Uint8Array(await file.arrayBuffer());
      sheets = await this.parseSpreadsheetFile(file.name || 'spreadsheet.csv', bytes);
    } catch (error) {
      console.error('My Board could not read that spreadsheet', error);
      new Notice(
        t('notice.spreadsheetReadFailed', {
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      return;
    }
    if (!sheets.some((sheet) => sheet.rows.length)) {
      new Notice(t('notice.spreadsheetNoRows'));
      return;
    }
    new SpreadsheetImportModal(
      this.app,
      file.name || t('import.spreadsheetFallback'),
      sheets,
      (choice) => {
        if (options.onChoice) void options.onChoice(file, choice);
        else void this.applySpreadsheetChoice(file, choice);
      },
      { allowAppend: options.allowAppend ?? false },
    ).open();
  }

  /** Create board notes from an imported spreadsheet. */
  async applySpreadsheetChoice(file: File, choice: SpreadsheetImportChoice): Promise<void> {
    const { sheet, hasHeader, mode } = choice;
    const { headers, body } = splitHeader(sheet.rows, hasHeader);
    const stem = (file.name || t('import.spreadsheetFallback')).replace(/\.[^.]+$/, '');
    if (mode === 'append-table') return; // Handled by the editor, which owns the draft.

    if (mode === 'row-notes') {
      const capped = body.slice(0, MAX_ROW_NOTES);
      const created: Note[] = capped.map((row, index) => {
        const cells = row.map((cell) => formatCell(cell).trim());
        const titleParts = cells.filter(Boolean).slice(0, 2);
        const note = makeNote(this.nextOrder() - index * 1000, this.data.settings.defaultColor);
        note.title = (titleParts.join(' · ') || `Row ${index + 1}`).slice(0, 120);
        note.text = headers
          .map((header, col) => (cells[col] ? `**${header}:** ${cells[col]}` : ''))
          .filter(Boolean)
          .join('\n');
        return note;
      });
      if (created[0]) {
        await this.saveEditorNote(created[0], [file], []);
        for (const note of created.slice(1)) this.data.notes.push(note);
        await this.saveBoard({ kind: 'delta', upserts: created, deletedIds: [] });
        this.refreshViews();
      }
      new Notice(
        t('notice.importedRows', { count: created.length, name: file.name }) +
          (body.length > MAX_ROW_NOTES
            ? t('notice.importedRowsCapped', { count: MAX_ROW_NOTES })
            : '.'),
      );
      return;
    }

    const note = makeNote(this.nextOrder(), this.data.settings.defaultColor);
    note.title = stem;
    note.text = sheetToNoteMarkdown(sheet, {
      hasHeader,
      sourceName: file.name,
    }).markdown;
    this.openEditor(note, [file]);
  }

  /** Parse a spreadsheet attached to a note and show it in the viewer. */
  async openSpreadsheetViewer(attachmentPath: string, title: string): Promise<void> {
    const file = this.app.vault.getAbstractFileByPath(attachmentPath);
    if (!(file instanceof TFile)) {
      new Notice(t('notice.spreadsheetNotFound'));
      return;
    }
    let sheets: SheetTable[];
    try {
      const bytes = new Uint8Array(await this.app.vault.readBinary(file));
      sheets = await this.parseSpreadsheetFile(file.name, bytes);
    } catch (error) {
      console.error('My Board could not read that spreadsheet', error);
      new Notice(
        `Could not read this spreadsheet: ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
      return;
    }
    new SpreadsheetViewerModal(this.app, title || file.name, sheets, (sheet, format) => {
      void this.exportSheet(sheet, format, file.name);
    }).open();
  }

  /** Show a spreadsheet File (not yet saved to the vault) in the viewer. */
  async openSpreadsheetFileViewer(file: File): Promise<void> {
    try {
      const bytes = /\.(xlsx|ods)$/i.test(file.name)
        ? await readArchiveFileBytes(file)
        : new Uint8Array(await file.arrayBuffer());
      const sheets = await this.parseSpreadsheetFile(file.name || 'spreadsheet.csv', bytes);
      new SpreadsheetViewerModal(
        this.app,
        file.name || t('import.spreadsheetFallback'),
        sheets,
        (sheet, format) => {
          void this.exportSheet(sheet, format, file.name);
        },
      ).open();
    } catch (error) {
      console.error('My Board could not read that spreadsheet', error);
      new Notice(
        `Could not read this spreadsheet: ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async exportSheet(
    sheet: SheetTable,
    format: 'csv' | 'ods' | 'xls' | 'xlsx',
    sourceName = '',
  ): Promise<void> {
    const { headers, body } = splitHeader(sheet.rows, sheet.rows.length > 0);
    const stamp = exportStamp();
    const stem = (sourceName.replace(/\.[^.]+$/, '') || sheet.name || 'sheet').replace(
      /[\\/:*?"<>|]/g,
      '-',
    );
    if (format === 'csv') {
      const csv = `\uFEFF${serializeDelimited([headers, ...body])}`;
      await this.saveExportFile(`${stem}-${stamp}.csv`, new TextEncoder().encode(csv), 'text/csv');
    } else if (format === 'ods') {
      const bytes = await writeOds([{ name: sheet.name || 'Sheet1', headers, rows: body }]);
      await this.saveExportFile(
        `${stem}-${stamp}.ods`,
        bytes,
        'application/vnd.oasis.opendocument.spreadsheet',
      );
    } else if (format === 'xls') {
      const bytes = writeXls([{ name: sheet.name || 'Sheet1', headers, rows: body }]);
      await this.saveExportFile(`${stem}-${stamp}.xls`, bytes, 'application/vnd.ms-excel');
    } else {
      const bytes = await writeXlsx([{ name: sheet.name || 'Sheet1', headers, rows: body }]);
      await this.saveExportFile(
        `${stem}-${stamp}.xlsx`,
        bytes,
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      );
    }
  }

  /** Share one note via the platform share sheet, or copy it for pasting. */
  async shareNote(note: Note): Promise<void> {
    if (!(await this.requireNoteAccess(note))) return;
    const lines: string[] = [];
    if (note.title.trim()) lines.push(note.title.trim());
    if (note.text.trim()) lines.push(note.text.trim());
    for (const item of note.checklist) {
      lines.push(`- [${item.checked ? 'x' : ' '}] ${item.text}`);
    }
    const text = lines.join('\n\n');
    if (!text) {
      new Notice(t('notice.noteEmptyShare'));
      return;
    }
    const nav = navigator as Navigator & {
      share?: (data: { title?: string; text?: string }) => Promise<void>;
    };
    if (typeof nav.share === 'function') {
      try {
        await nav.share({ title: note.title.trim() || 'Note', text });
        return;
      } catch (error) {
        if ((error as Error)?.name === 'AbortError') return;
      }
    }
    if (await copyTextToClipboard(text)) {
      new Notice(t('notice.noteCopiedShare'));
    } else {
      new Notice(t('notice.shareFailed'));
    }
  }

  /** Export the given notes as CSV or Excel (.xlsx). */
  async exportNotes(notes: Note[], format: 'csv' | 'xlsx'): Promise<void> {
    if (!notes.length) {
      new Notice(t('notice.noNotesToExport'));
      return;
    }
    const { headers, rows } = notesToExportRows(notes);
    const stamp = exportStamp();
    if (format === 'csv') {
      const csv = `\uFEFF${serializeDelimited([headers, ...rows])}`;
      await this.saveExportFile(
        `my-board-notes-${stamp}.csv`,
        new TextEncoder().encode(csv),
        'text/csv',
      );
    } else {
      const bytes = await writeXlsx([{ name: t('export.sheetName'), headers, rows }]);
      await this.saveExportFile(
        `my-board-notes-${stamp}.xlsx`,
        bytes,
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      );
    }
    new Notice(
      t('notice.exportedAsFormat', {
        count: notes.length,
        format: format === 'csv' ? 'CSV' : 'Excel',
      }),
    );
  }

  /** Parse any supported spreadsheet by extension, including legacy .xls. */
  private async parseSpreadsheetFile(name: string, bytes: Uint8Array): Promise<SheetTable[]> {
    if (/\.xls$/i.test(name)) return parseXls(bytes);
    return parseSpreadsheetBytes(name, bytes);
  }

  /** Export notes in one of the portable formats (ODS/XLS/PDF/HTML/JSON/MD-ZIP/TXT). */
  async exportNotesByFormat(notes: Note[], format: NotesExportFormat): Promise<void> {
    if (!notes.length) {
      new Notice(t('notice.noNotesToExport'));
      return;
    }
    const stamp = exportStamp();
    const encoder = new TextEncoder();
    let bytes: Uint8Array;
    let name: string;
    let mime: string;
    let label: string;
    try {
      switch (format) {
        case 'ods': {
          const { headers, rows } = notesToExportRows(notes);
          bytes = await writeOds([{ name: t('export.sheetName'), headers, rows }]);
          name = `my-board-notes-${stamp}.ods`;
          mime = 'application/vnd.oasis.opendocument.spreadsheet';
          label = t('export.formatLabel.ods');
          break;
        }
        case 'xls': {
          const { headers, rows } = notesToExportRows(notes);
          bytes = writeXls([{ name: t('export.sheetName'), headers, rows }]);
          name = `my-board-notes-${stamp}.xls`;
          mime = 'application/vnd.ms-excel';
          label = t('export.formatLabel.xls');
          break;
        }
        case 'pdf':
          bytes = notesToPdf(notes);
          name = `my-board-notes-${stamp}.pdf`;
          mime = 'application/pdf';
          label = t('export.formatLabel.pdf');
          break;
        case 'html':
          bytes = encoder.encode(notesToHtmlDocument(notes));
          name = `my-board-notes-${stamp}.html`;
          mime = 'text/html';
          label = t('export.formatLabel.html');
          break;
        case 'json': {
          const portable = JSON.parse(notesToJson(notes)) as { notes: PortableNote[] };
          for (const pnote of portable.notes) {
            const source = notes.find((n) => n.id === pnote.id);
            if (!source || !pnote.attachments) continue;
            for (let i = 0; i < pnote.attachments.length; i++) {
              const att = source.attachments[i];
              const file = att ? this.app.vault.getAbstractFileByPath(att.path) : null;
              if (!(file instanceof TFile)) continue;
              const raw = new Uint8Array(await this.app.vault.readBinary(file));
              if (raw.length <= 10 * 1024 * 1024) {
                pnote.attachments[i].dataBase64 = bytesToBase64(raw);
              }
            }
          }
          bytes = encoder.encode(`${JSON.stringify(portable, null, 2)}
`);
          name = `my-board-notes-${stamp}.json`;
          mime = 'application/json';
          label = t('export.formatLabel.json');
          break;
        }
        case 'enex': {
          const resourcesByNote = new Map<string, EnexResource[]>();
          for (const note of notes) {
            const list: EnexResource[] = [];
            for (const att of note.attachments) {
              const file = this.app.vault.getAbstractFileByPath(att.path);
              if (!(file instanceof TFile)) continue;
              const raw = new Uint8Array(await this.app.vault.readBinary(file));
              list.push({
                name: att.name,
                mime: att.mime,
                dataBase64: bytesToBase64(raw),
                md5: md5Hex(raw),
              });
            }
            resourcesByNote.set(note.id, list);
          }
          bytes = encoder.encode(notesToEnex(notes, resourcesByNote));
          name = `my-board-notes-${stamp}.enex`;
          mime = 'text/xml';
          label = t('export.formatLabel.enex');
          break;
        }
        case 'tex':
          bytes = encoder.encode(notesToTex(notes));
          name = `my-board-notes-${stamp}.tex`;
          mime = 'application/x-tex';
          label = t('export.formatLabel.tex');
          break;
        case 'bib':
          bytes = encoder.encode(notesToBib(notes));
          name = `my-board-references-${stamp}.bib`;
          mime = 'application/x-bibtex';
          label = t('export.formatLabel.bib');
          break;
        case 'txt':
          bytes = encoder.encode(notesToTxt(notes));
          name = `my-board-notes-${stamp}.txt`;
          mime = 'text/plain';
          label = t('export.formatLabel.txt');
          break;
        case 'mdzip': {
          const used = new Map<string, number>();
          const entries = notes.map((note) => {
            const stem = safeFileName(note.title || 'Untitled').slice(0, 60) || 'Untitled';
            const shortId = note.id.replace(/[^a-z0-9]/gi, '').slice(0, 8) || 'note';
            const base = `${stem} (${shortId})`;
            const count = (used.get(base) ?? 0) + 1;
            used.set(base, count);
            return {
              name: `${base}${count > 1 ? `-${count}` : ''}.md`,
              data: encoder.encode(this.store.serialize(note)),
            };
          });
          bytes = await createZipBytes(entries, false);
          name = `my-board-notes-${stamp}.zip`;
          mime = 'application/zip';
          label = t('export.formatLabel.mdzip');
          break;
        }
      }
    } catch (error) {
      console.error('My Board format export failed', error);
      new Notice(
        t('notice.exportFailed', { error: error instanceof Error ? error.message : String(error) }),
      );
      return;
    }
    await this.saveExportFile(name, bytes, mime);
    new Notice(t('notice.exportedAsFormat', { count: notes.length, format: label }));
  }

  /** File picker for portable note files (JSON/HTML/TXT/Markdown/ZIP). */
  pickNotesFile(): void {
    const input = createEl('input');
    input.type = 'file';
    input.accept = '.json,.html,.htm,.txt,.md,.markdown,.zip,.enex,.tex,.latex,.ltx,.bib,.bibtex';
    input.addEventListener('change', () => {
      const file = input.files?.[0];
      if (file) void this.importNotesFile(file);
    });
    input.click();
  }

  /** Import a portable notes file: JSON export, HTML, plain text, Markdown or ZIP. */
  async importNotesFile(file: File): Promise<void> {
    const ext = file.name.split('.').pop()?.toLocaleLowerCase() ?? '';
    const decoder = new TextDecoder('utf-8');
    try {
      const bytes =
        ext === 'zip' ? await readArchiveFileBytes(file) : new Uint8Array(await file.arrayBuffer());
      if (ext === 'json') {
        await this.importPortableNotes(parseJsonNotes(decoder.decode(bytes)), file.name);
      } else if (ext === 'html' || ext === 'htm') {
        const html = decoder.decode(bytes);
        const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
        const note = makeNote(this.nextOrder(), this.data.settings.defaultColor);
        note.title =
          titleMatch?.[1]?.replace(/<[^>]+>/g, '').trim() || file.name.replace(/\.html?$/i, '');
        note.text = htmlToMarkdownText(html);
        this.openEditor(note, [file]);
      } else if (ext === 'txt' || ext === 'md' || ext === 'markdown') {
        const note = makeNote(this.nextOrder(), this.data.settings.defaultColor);
        note.title = file.name.replace(/\.(txt|md|markdown)$/i, '');
        note.text = decoder.decode(bytes).replace(/\s+$/, '');
        this.openEditor(note, [file]);
      } else if (ext === 'tex' || ext === 'latex' || ext === 'ltx') {
        await this.importTexFile(decoder.decode(bytes), file.name);
      } else if (ext === 'bib' || ext === 'bibtex') {
        await this.importPortableNotes(bibToNotes(parseBibtex(decoder.decode(bytes))), file.name);
      } else if (ext === 'enex') {
        await this.importPortableNotes(parseEnex(decoder.decode(bytes)), file.name);
      } else if (ext === 'zip') {
        await this.importZipNotes(bytes, file.name);
      } else {
        new Notice(t('notice.unsupportedFile', { name: file.name }));
      }
    } catch (error) {
      console.error('My Board notes import failed', error);
      new Notice(
        t('notice.importFileFailed', {
          name: file.name,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  }

  /**
   * Imports a LaTeX document as a Markdown note: \input/\include files
   * are pulled from the vault, and images referenced by embeds that
   * exist in the vault are copied in as attachments.
   */
  private async importTexFile(source: string, fileName: string): Promise<void> {
    const included = await this.loadTexIncludes(source);
    const { title, markdown } = texToMarkdown(source, (path) => included.get(path));
    const attachments: NonNullable<PortableNote['attachments']> = [];
    const seen = new Set<string>();
    for (const match of markdown.matchAll(/!\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g)) {
      const base = match[1].trim().split('/').pop() ?? '';
      if (!base || seen.has(base)) continue;
      seen.add(base);
      const target = this.app.vault.getFiles().find((file) => file.name === base);
      if (!target) continue;
      const raw = new Uint8Array(await this.app.vault.readBinary(target));
      if (raw.length <= 10 * 1024 * 1024) {
        attachments.push({ name: base, mime: mimeFromName(base), dataBase64: bytesToBase64(raw) });
      }
    }
    await this.importPortableNotes(
      [
        {
          title: title || fileName.replace(/\.(tex|latex|ltx)$/i, ''),
          text: markdown,
          attachments,
        },
      ],
      fileName,
    );
  }

  /** Preloads vault files referenced by \input/\include for the sync resolver. */
  private async loadTexIncludes(source: string): Promise<Map<string, string>> {
    const loaded = new Map<string, string>();
    const scanned = new Set<string>();
    const queue: string[] = [source];
    while (queue.length && scanned.size < 100) {
      const current = queue.pop() ?? '';
      const includeRe = /\\(?:input|include)\{([^}]+)\}/g;
      let match: RegExpExecArray | null;
      while ((match = includeRe.exec(current)) !== null) {
        const rel = match[1].trim();
        const withExt = rel.endsWith('.tex') ? rel : `${rel}.tex`;
        if (scanned.has(withExt)) continue;
        scanned.add(withExt);
        scanned.add(rel);
        const byPath =
          this.app.vault.getAbstractFileByPath(normalizePath(withExt)) ??
          this.app.vault.getAbstractFileByPath(normalizePath(rel));
        const file =
          byPath instanceof TFile
            ? byPath
            : this.app.vault
                .getFiles()
                .find(
                  (candidate) =>
                    candidate.name === withExt.split('/').pop() ||
                    candidate.name === rel.split('/').pop(),
                );
        if (!file) continue;
        const content = await this.app.vault.read(file);
        loaded.set(rel, content);
        loaded.set(withExt, content);
        queue.push(content);
      }
    }
    return loaded;
  }

  private async importPortableNotes(list: PortableNote[], sourceName: string): Promise<void> {
    let created = 0;
    let skipped = 0;
    const fresh: Note[] = [];
    const pendingFiles: Array<{ note: Note; files: File[]; names: string[] }> = [];
    for (const portable of list) {
      const existing =
        (portable.syncId
          ? this.data.notes.find((note) => note.syncId === portable.syncId)
          : undefined) ?? (portable.id ? this.noteById(portable.id) : undefined);
      if (existing) {
        skipped += 1;
        continue;
      }
      const note = makeNote(
        this.nextOrder() - created * 1000,
        (COLORS as readonly string[]).includes(portable.color ?? '')
          ? (portable.color as NoteColor)
          : this.data.settings.defaultColor,
      );
      note.title = portable.title;
      note.text = portable.text;
      note.labels = portable.labels ?? [];
      note.pinned = portable.pinned === true;
      note.archived = portable.archived === true;
      note.trashed = portable.trashed === true;
      note.locked = portable.locked === true;
      note.privateNote = portable.privateNote === true;
      if (
        portable.status &&
        (['inbox', 'next', 'doing', 'waiting', 'done'] as string[]).includes(portable.status)
      ) {
        note.status = portable.status as Note['status'];
      }
      if (typeof portable.priority === 'number' && portable.priority > 0) {
        note.priority = Math.min(3, Math.round(portable.priority));
      }
      note.checklist = (portable.checklist ?? []).map((item) => ({
        id: makeId(),
        text: item.text,
        checked: item.checked === true,
        indent: item.indent ?? 0,
      }));
      note.reminderAt = portable.reminderAt;
      note.reminderRepeat = (portable.reminderRepeat as Note['reminderRepeat']) || 'none';
      if (portable.keepId) note.keepId = portable.keepId;
      if (portable.syncId) note.syncId = portable.syncId;
      if (portable.syncServerId) note.syncServerId = portable.syncServerId;
      if (portable.createdAt) note.createdAt = portable.createdAt;
      if (portable.updatedAt) note.updatedAt = portable.updatedAt;
      const withData = (portable.attachments ?? []).filter((a) => a.dataBase64);
      if (withData.length) {
        pendingFiles.push({
          note,
          files: withData.map(
            (a) =>
              new File([new Uint8Array(base64ToBytes(a.dataBase64 ?? ''))], a.name, {
                type: a.mime,
              }),
          ),
          names: withData.map((a) => a.name),
        });
      }
      fresh.push(note);
      created += 1;
    }
    this.data.notes.push(...fresh);
    this.mergeLabelsFromNotes();
    await this.saveBoard({ kind: 'delta', upserts: fresh, deletedIds: [] });
    this.refreshViews();
    for (const pending of pendingFiles) {
      await this.attachFilesAndRewrite(pending.note, pending.files, pending.names);
    }
    new Notice(
      t('notice.importedFrom', { count: created, name: sourceName }) +
        (skipped ? t('notice.importedSkipped', { count: skipped }) : '') +
        '.',
    );
  }

  private async importZipNotes(bytes: Uint8Array, sourceName: string): Promise<void> {
    const entries = await unzipEntries(bytes);
    const names = [...entries.keys()];
    const isTakeout = names.some((name) => /(^|\/)Keep\/[^/]+\.json$/i.test(name));
    if (isTakeout) {
      const folder = normalizePath(
        `Imports/Google Takeout ${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}`,
      );
      for (const [path, data] of entries) {
        if (path.endsWith('/')) continue;
        await this.app.vault.adapter.writeBinary(
          normalizePath(`${folder}/${path}`),
          data.buffer as ArrayBuffer,
        );
      }
      const summary = await this.importTakeout(folder, {
        skipTrashed: true,
        includeArchived: true,
      });
      new Notice(
        t('notice.importedTakeout', {
          count: summary.imported,
          name: sourceName,
          skipped: summary.skipped,
        }),
      );
      return;
    }
    // Plan every destination before writing anything: preserve the archive
    // structure, never overwrite an existing note, never let two entries
    // flatten onto one basename, and skip files whose My Board id already
    // exists here or elsewhere in the archive.
    const decoder = new TextDecoder('utf-8');
    const adapter = this.app.vault.adapter;
    const folder = this.data.settings.notesFolder;
    const planned: Array<{ dest: string; content: string }> = [];
    const plannedKeys = new Set<string>();
    const plannedIds = new Set<string>();
    const existingIds = new Set(this.data.notes.map((note) => note.id));
    let skipped = 0;
    const isTaken = async (dest: string): Promise<boolean> =>
      plannedKeys.has(dest.toLocaleLowerCase()) ||
      !!this.app.vault.getAbstractFileByPath(dest) ||
      (await adapter.exists(dest).catch(() => false));
    for (const path of [...entries.keys()].sort()) {
      if (!/\.md$/i.test(path)) continue;
      const content = decoder.decode(entries.get(path) ?? new Uint8Array());
      const parsed = this.store?.parse(content, path) ?? null;
      if (parsed) {
        if (existingIds.has(parsed.id) || plannedIds.has(parsed.id)) {
          skipped += 1;
          continue;
        }
        plannedIds.add(parsed.id);
      }
      let dest = normalizePath(`${folder}/${path}`);
      if (await isTaken(dest)) {
        const slash = dest.lastIndexOf('/');
        const dir = dest.slice(0, slash);
        const stem = dest.slice(slash + 1).replace(/\.md$/i, '');
        dest = normalizePath(`${dir}/${stem} (imported).md`);
        let attempt = 2;
        while (await isTaken(dest)) {
          dest = normalizePath(`${dir}/${stem} (imported ${attempt}).md`);
          attempt += 1;
        }
      }
      plannedKeys.add(dest.toLocaleLowerCase());
      planned.push({ dest, content });
    }
    // Create destination folders, then write only the planned new files.
    const parentDirs = new Set(
      planned.map((entry) => entry.dest.slice(0, entry.dest.lastIndexOf('/'))),
    );
    for (const dir of parentDirs) {
      let current = '';
      for (const segment of dir.split('/')) {
        current = current ? `${current}/${segment}` : segment;
        if (!(await adapter.exists(current).catch(() => false))) {
          await this.app.vault.createFolder(current).catch(() => undefined);
        }
      }
    }
    // Exclusive creation through the Vault API (serialized operations;
    // create fails rather than overwriting if a destination appeared since
    // preflight, e.g. via vault sync). On any failure, roll back only the
    // files this import created — never pre-existing vault files.
    const created: string[] = [];
    let count = 0;
    try {
      for (const entry of planned) {
        await this.app.vault.create(entry.dest, entry.content);
        created.push(entry.dest);
        count += 1;
      }
    } catch (error) {
      for (const dest of created.reverse()) {
        const file = this.app.vault.getAbstractFileByPath(dest);
        if (file instanceof TFile) {
          if (typeof this.app.fileManager?.trashFile === 'function') {
            await this.app.fileManager.trashFile(file).catch(() => undefined);
          } else {
            await this.app.vault.delete(file, true).catch(() => undefined);
          }
        } else {
          await adapter.remove(dest).catch(() => undefined);
        }
      }
      throw error;
    }
    new Notice(
      count
        ? t('notice.importedMarkdownZip', { count, name: sourceName }) +
            (skipped ? t('notice.importedSkipped', { count: skipped }) : '')
        : t('notice.noMarkdownInZip', { name: sourceName }),
    );
  }

  /**
   * Save an export into the vault (so it syncs to Android) and also trigger
   * a browser download where the platform supports it.
   */
  private async saveExportFile(name: string, bytes: Uint8Array, mime: string): Promise<void> {
    try {
      if (!this.app.vault.getAbstractFileByPath(EXPORT_FOLDER)) {
        await this.app.vault.createFolder(EXPORT_FOLDER);
      }
      let path = normalizePath(`${EXPORT_FOLDER}/${name}`);
      let attempt = 2;
      while (this.app.vault.getAbstractFileByPath(path)) {
        const withExt = name.replace(/(\.[^.]+)$/, `-${attempt}$1`);
        path = normalizePath(`${EXPORT_FOLDER}/${withExt}`);
        attempt += 1;
      }
      await this.app.vault.createBinary(path, bytes.buffer.slice(0) as ArrayBuffer);
      new Notice(t('notice.savedTo', { path }));
    } catch (error) {
      console.error('My Board could not save the export to the vault', error);
    }
    try {
      const blob = new Blob([bytes as BlobPart], { type: mime });
      const url = URL.createObjectURL(blob);
      const anchor = createEl('a');
      anchor.href = url;
      anchor.download = name;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 4000);
    } catch {
      // Vault copy above is the reliable path on mobile.
    }
  }

  // ---------------------------------------------------------------------------
  // Note mutations
  // ---------------------------------------------------------------------------

  async saveEditorNote(note: Note, pendingFiles: File[], removedPaths: string[]): Promise<boolean> {
    const existing = this.noteById(note.id);
    if ((existing?.privateNote || note.privateNote) && !this.isVaultUnlocked()) return false;
    const attachments = note.attachments.filter(
      (attachment) => !removedPaths.includes(attachment.path),
    );
    if (pendingFiles.length) {
      const folder = await this.ensureAttachmentFolder();
      for (const file of pendingFiles) {
        const { stem, ext } = splitFileName(safeFileName(file.name));
        let base = `${stem}-${Date.now().toString(36)}-${makeId().slice(0, 6)}${ext}`;
        let path = normalizePath(`${folder}/${base}`);
        if (this.app.vault.getAbstractFileByPath(path)) {
          base = `${stem}-${Date.now().toString(36)}-${makeId().slice(0, 8)}${ext}`;
          path = normalizePath(`${folder}/${base}`);
        }
        const buffer = await file.arrayBuffer();
        const created = await this.app.vault.createBinary(path, buffer);
        attachments.push({
          path: created.path,
          name: file.name || created.name,
          mime: file.type || mimeFromName(file.name),
        });
      }
    }
    note.attachments = attachments;
    note.updatedAt = Date.now();
    if (note.trashed) {
      note.trashed = false;
      note.trashedAt = undefined;
      note.trashedFromArchived = undefined;
    }
    const index = this.data.notes.findIndex((item) => item.id === note.id);
    if (index >= 0) {
      // Preserve the outgoing contents as a restorable version.
      await this.snapshotNotePreviousVersion(this.data.notes[index]);
      // Store a copy: callers (the editor) keep mutating their draft object,
      // and aliasing it would corrupt both snapshots and later saves.
      this.data.notes[index] = cloneNote(note);
    } else {
      this.data.notes.unshift(cloneNote(note));
    }

    const storedAfterSave = this.data.notes.find((item) => item.id === note.id);
    if (storedAfterSave) {
      this.applyAutomationsToStoredNote(storedAfterSave);
      this.syncPrivateTag(storedAfterSave);
    }

    for (const label of storedAfterSave?.labels ?? note.labels) {
      if (this.isPrivateTag(label)) continue;
      if (
        !this.data.labels.some(
          (existing) => existing.toLocaleLowerCase() === label.toLocaleLowerCase(),
        ) &&
        this.data.labels.length < MAX_LABELS
      ) {
        this.data.labels.push(label);
      }
    }
    await this.saveBoard({
      kind: 'delta',
      upserts: storedAfterSave ? [storedAfterSave] : [note],
      deletedIds: [],
    });
    this.refreshViews();
    return true;
  }

  /** Cycle a note's card size override: auto → compact → medium → large → auto. */
  async cycleNoteCardSize(noteId: string): Promise<void> {
    const note = this.noteById(noteId);
    if (!note) return;
    const order: Array<Note['cardSize'] | undefined> = [undefined, 's', 'm', 'l'];
    const next = order[(order.indexOf(note.cardSize) + 1) % order.length];
    await this.mutateNotes(
      [noteId],
      (target) => {
        if (next) target.cardSize = next;
        else delete target.cardSize;
      },
      { message: `Card size: ${next ?? 'auto'}`, undoable: true },
    );
  }

  /**
   * Apply a mutation to many notes. Previous contents are snapshotted to
   * persistent version history BEFORE anything changes (bounded batches);
   * if a required snapshot fails the whole mutation is refused with the
   * notes untouched. With `undoable`, a snackbar additionally restores the
   * exact previous note objects in-session.
   */
  async mutateNotes(
    ids: string[],
    mutation: (note: Note) => void,
    options: UndoOptions = {},
  ): Promise<void> {
    const now = Date.now();
    const targets: Note[] = [];
    const seen = new Set<string>();
    for (const id of ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      const note = this.noteById(id);
      if (note) targets.push(note);
    }
    if (!targets.length) return;
    const previousStates = targets.map((note) => cloneNote(note));
    let processed = 0;
    for (const previous of previousStates) {
      const ok = await this.snapshotNotePreviousVersion(previous);
      if (!ok) {
        new Notice(t('notice.markdownWriteFailed'));
        return;
      }
      processed += 1;
      if (shouldYield(processed, 24)) await yieldToEventLoop();
    }
    const snapshots: Note[] = options.undoable ? previousStates : [];
    const changedNotes: Note[] = [];
    for (const note of targets) {
      mutation(note);
      this.syncPrivateTag(note);
      note.updatedAt = now;
      changedNotes.push(note);
    }
    if (!changedNotes.length) return;
    await this.saveBoard({ kind: 'delta', upserts: changedNotes, deletedIds: [] });
    this.refreshViews();
    if (options.undoable && snapshots.length) {
      const message = options.message ?? `${plural(snapshots.length, 'note')} updated`;
      this.showUndoNotice(message, async () => {
        const restored: Note[] = [];
        for (const snapshot of snapshots) {
          const restoredNote = cloneNote(snapshot);
          const index = this.data.notes.findIndex((item) => item.id === snapshot.id);
          if (index >= 0) this.data.notes[index] = restoredNote;
          else this.data.notes.push(restoredNote);
          restored.push(restoredNote);
        }
        await this.saveBoard({ kind: 'delta', upserts: restored, deletedIds: [] });
        this.refreshViews();
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Private vault and note locking
  // ---------------------------------------------------------------------------

  private vaultUnlockedUntil = 0;
  private pinFailureCount = 0;
  private pinBlockedUntil = 0;
  private vaultLockTimer: number | null = null;
  private unlockInFlight: Promise<boolean> | null = null;
  private activeEditor: MyBoardNoteModal | null = null;
  private activeEditorNoteId: string | null = null;
  private activeHistoryModal: NoteHistoryModal | null = null;
  /** True when a lock preserved an editor whose final flush failed. */
  private preservedEditorOnLock = false;

  /** True while a recent successful unlock covers this device session. */
  isVaultUnlocked(): boolean {
    return Date.now() < this.vaultUnlockedUntil;
  }

  /** Central private-access authority: unlocked session covers private notes. */
  canAccessNote(note: Note): boolean {
    return !note.privateNote || this.isVaultUnlocked();
  }

  /** Gates a private note behind the PIN prompt; resolves false on cancel. */
  async requireNoteAccess(note: Note): Promise<boolean> {
    if (this.canAccessNote(note)) return true;
    return this.requirePrivateUnlock();
  }

  private scheduleVaultLockTimer(): void {
    if (this.vaultLockTimer !== null) window.clearTimeout(this.vaultLockTimer);
    this.vaultLockTimer = window.setTimeout(() => void this.lockVaultSession(), PRIVATE_UNLOCK_MS);
  }

  /**
   * Ends the unlocked session for real: pending private-editor saves flush
   * while still unlocked, private editor/whiteboard/history surfaces close,
   * then every view re-renders behind the lock screen. A flush that fails
   * never discards the draft: the editor stays open (its next save retries
   * after the next unlock), a recovery stash is written, and the user is
   * told explicitly instead of losing the edit silently.
   */
  async lockVaultSession(): Promise<void> {
    if (this.vaultLockTimer !== null) {
      window.clearTimeout(this.vaultLockTimer);
      this.vaultLockTimer = null;
    }
    const editor = this.activeEditor;
    const editorNoteId = this.activeEditorNoteId;
    let preservedEditor = false;
    if (editor && editorNoteId) {
      const editorNote = this.noteById(editorNoteId);
      if (editorNote?.privateNote) {
        const flushed = await editor.flushPendingSave().catch(() => false);
        if (flushed) {
          editor.close();
        } else {
          preservedEditor = true;
          await this.writeEditorRecoveryStash(editor).catch(() => undefined);
        }
      }
    }
    this.preservedEditorOnLock = preservedEditor;
    this.vaultUnlockedUntil = 0;
    const whiteboard = this.activeWhiteboard;
    if (whiteboard) {
      const boardNote = (whiteboard as unknown as { note?: Note }).note;
      if (boardNote?.privateNote) whiteboard.close();
    }
    this.activeHistoryModal?.close();
    this.activeHistoryModal = null;
    this.refreshViews();
    if (preservedEditor) {
      new Notice(t('notice.privateEditorPreserved'));
    }
  }

  /** Best-effort stash of an unflushed private draft (note JSON only). */
  private async writeEditorRecoveryStash(editor: MyBoardNoteModal): Promise<void> {
    const draft = editor.getDraftForRecovery();
    const path = this.metaFilePath(`editor-recovery-${draft.id}.json`);
    await this.app.vault.adapter.write(
      path,
      JSON.stringify({ savedAt: Date.now(), note: draft }, null, 2),
    );
  }

  /**
   * After a successful unlock, retries the save of an editor preserved by
   * a failed lock flush and closes it when the retry lands.
   */
  async resumePreservedEditor(): Promise<void> {
    if (!this.preservedEditorOnLock || !this.activeEditor) return;
    this.preservedEditorOnLock = false;
    const editor = this.activeEditor;
    const flushed = await editor.flushPendingSave().catch(() => false);
    if (flushed) editor.close();
    else this.preservedEditorOnLock = true;
  }

  /** True when a private PIN has been enrolled. */
  hasPrivatePin(): boolean {
    return !!this.data.settings.privatePinHash;
  }

  /** True when a label is the private-vault tag (any locale spelling). */
  private isPrivateTag(label: string): boolean {
    return isPrivateTagLabel(label);
  }

  /**
   * Keeps the private flag and the private tag in agreement after a
   * label edit: tagging a note tucks it into the vault; untagging
   * (only possible with the vault unlocked, or via Trash) returns it.
   */
  syncPrivateTag(note: Note): void {
    const tagged = note.labels.some((label) => this.isPrivateTag(label));
    if (tagged) {
      note.privateNote = true;
    } else if (note.privateNote && (this.isVaultUnlocked() || note.trashed)) {
      note.privateNote = false;
    }
  }

  private async hashPin(
    pin: string,
    salt: string,
    iterations = PRIVATE_PIN_ITERATIONS,
  ): Promise<string> {
    const key = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(pin),
      'PBKDF2',
      false,
      ['deriveBits'],
    );
    const saltBytes = Uint8Array.from(
      salt.match(/.{2}/g)?.map((byte) => Number.parseInt(byte, 16)) ?? [],
    );
    const derived = await crypto.subtle.deriveBits(
      { name: 'PBKDF2', salt: saltBytes, iterations, hash: 'SHA-256' },
      key,
      256,
    );
    return [...new Uint8Array(derived)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  }

  private constantTimeEqual(left: string, right: string): boolean {
    if (left.length !== right.length) return false;
    let difference = 0;
    for (let i = 0; i < left.length; i += 1) {
      difference |= left.charCodeAt(i) ^ right.charCodeAt(i);
    }
    return difference === 0;
  }

  private async setPrivatePin(pin: string): Promise<boolean> {
    if (pin.length < 8) throw new Error('Private PINs must contain at least 8 characters.');
    const salt = [...crypto.getRandomValues(new Uint8Array(16))]
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join('');
    const hash = await this.hashPin(pin, salt);
    this.data.settings.privatePinHash = `pbkdf2-sha256$${PRIVATE_PIN_ITERATIONS}$${salt}$${hash}`;
    delete this.data.settings.privatePinSalt;
    const result = await this.saveBoard({ kind: 'metadata' });
    return result.metadataPersisted;
  }

  private async verifyPrivatePin(pin: string): Promise<boolean> {
    if (Date.now() < this.pinBlockedUntil) return false;
    const stored = this.data.settings.privatePinHash;
    if (!stored) return false;
    let valid = false;
    if (stored.startsWith('pbkdf2-sha256$')) {
      const [, iterationText, salt, expected] = stored.split('$');
      const iterations = Number(iterationText);
      if (
        !Number.isInteger(iterations) ||
        iterations < 100_000 ||
        iterations > 1_000_000 ||
        !/^[a-f0-9]{32}$/.test(salt ?? '') ||
        !/^[a-f0-9]{64}$/.test(expected ?? '')
      ) {
        valid = false;
      } else {
        valid = this.constantTimeEqual(await this.hashPin(pin, salt, iterations), expected);
        // Raise old PBKDF2 verifiers to the current work factor after a valid
        // unlock; this is a transparent migration with a fresh random salt.
        if (valid && iterations < PRIVATE_PIN_ITERATIONS) await this.setPrivatePin(pin);
      }
    } else {
      // Verify and transparently upgrade old single-round SHA-256 PIN hashes.
      const salt = this.data.settings.privatePinSalt;
      if (salt) {
        const digest = await crypto.subtle.digest(
          'SHA-256',
          new TextEncoder().encode(`${salt}:${pin}`),
        );
        const legacyHash = [...new Uint8Array(digest)]
          .map((byte) => byte.toString(16).padStart(2, '0'))
          .join('');
        valid = this.constantTimeEqual(legacyHash, stored);
        if (valid) await this.setPrivatePin(pin);
      }
    }
    if (valid) {
      this.pinFailureCount = 0;
      this.pinBlockedUntil = 0;
      return true;
    }
    this.pinFailureCount += 1;
    if (this.pinFailureCount >= 5) {
      const delay = Math.min(60_000, 1_000 * 2 ** Math.min(6, this.pinFailureCount - 5));
      this.pinBlockedUntil = Date.now() + delay;
    }
    return false;
  }

  /**
   * Ensures the UI-gated private area is unlocked for this session. This is
   * not at-rest encryption; note files remain readable Markdown. Resolves
   * false when the user cancels.
   */
  async requirePrivateUnlock(): Promise<boolean> {
    if (this.isVaultUnlocked()) return true;
    if (this.unlockInFlight) return this.unlockInFlight;
    const attempt = this.runPrivateUnlock();
    this.unlockInFlight = attempt;
    try {
      return await attempt;
    } finally {
      if (this.unlockInFlight === attempt) this.unlockInFlight = null;
    }
  }

  private async runPrivateUnlock(): Promise<boolean> {
    if (!this.hasPrivatePin()) {
      const pin = await new PrivatePinModal(this.app, 'setup').run();
      if (!pin) return false;
      if (!(await this.setPrivatePin(pin))) {
        new Notice(t('notice.saveFailed'));
        return false;
      }
    } else {
      const pin = await new PrivatePinModal(this.app, 'unlock', {
        verify: (candidate) => this.verifyPrivatePin(candidate),
      }).run();
      if (pin === null) return false;
    }
    this.vaultUnlockedUntil = Date.now() + PRIVATE_UNLOCK_MS;
    this.scheduleVaultLockTimer();
    void this.resumePreservedEditor();
    return true;
  }

  /**
   * Locks or unlocks a note for editing. Both directions require an
   * unlocked vault session unless the caller already authenticated.
   */
  async setNoteLocked(
    id: string,
    locked: boolean,
    opts?: { skipAuth?: boolean },
  ): Promise<boolean> {
    const note = this.noteById(id);
    if (!note || note.locked === locked) return true;
    if (!opts?.skipAuth && !(await this.requirePrivateUnlock())) return false;
    await this.mutateNotes(
      [id],
      (target) => {
        target.locked = locked;
      },
      { message: t(locked ? 'notice.noteLocked' : 'notice.noteUnlocked'), undoable: true },
    );
    return true;
  }

  // ---------------------------------------------------------------------------
  // Focus queue, daily briefing, smart capture, templates, automations
  // ---------------------------------------------------------------------------

  /** Automation rules from settings (always an array). */
  getAutomationRules(): AutomationRule[] {
    return this.data.settings.automations ?? [];
  }

  /** Whether automations should run (master switch defaults on). */
  automationsEnabled(): boolean {
    return this.data.settings.automationsEnabled !== false;
  }

  /** Runs rules over one stored note in place; returns rules fired. */
  private applyAutomationsToStoredNote(note: Note): number {
    if (!this.automationsEnabled() || note.locked) return 0;
    if (note.privateNote && !this.isVaultUnlocked()) return 0;
    return applyAutomationsToNote(note, this.getAutomationRules(), new Date());
  }

  /** Applies every enabled rule to the whole board (undoable). */
  async runAutomationsNow(): Promise<void> {
    const rules = this.getAutomationRules().filter((rule) => rule.enabled);
    if (!rules.length || !this.automationsEnabled()) {
      new Notice(t('automations.empty'));
      return;
    }
    const now = new Date();
    const changed = new Map<string, Note>();
    const vaultUnlocked = this.isVaultUnlocked();
    for (const note of this.data.notes) {
      if (note.trashed || note.locked) continue;
      if (note.privateNote && !vaultUnlocked) continue;
      const clone = cloneNote(note);
      if (applyAutomationsToNote(clone, rules, now) > 0) changed.set(note.id, clone);
    }
    if (!changed.size) {
      new Notice(t('notice.automationsApplied', { count: 0 }));
      return;
    }
    await this.mutateNotes(
      [...changed.keys()],
      (note) => {
        const next = changed.get(note.id);
        if (!next) return;
        note.labels = [...next.labels];
        note.checklist = next.checklist.map((item) => ({ ...item }));
        note.pinned = next.pinned;
        note.archived = next.archived;
        note.status = next.status;
        note.priority = next.priority;
      },
      { message: t('notice.automationsApplied', { count: changed.size }), undoable: true },
    );
  }

  /** Opens the ranked, reason-annotated next-actions queue. */
  openFocusQueue(): void {
    const exposedNotes = this.isVaultUnlocked()
      ? this.data.notes
      : this.data.notes.filter((note) => !note.privateNote);
    const inbound = buildInboundLinkCounts(exposedNotes);
    const scores = rankFocusNotes(exposedNotes, new Date(), inbound, 8);
    new FocusQueueModal(this.app, scores, (noteId) => {
      const note = this.noteById(noteId);
      if (note) this.openEditor(cloneNote(note));
    }).open();
  }

  /** Creates (or reopens) today’s briefing note from live board state. */
  async createDailyBriefing(): Promise<void> {
    const now = new Date();
    const title = t('briefing.title', { date: friendlyDate(now.toISOString()) });
    const existing = this.data.notes.find((note) => note.title === title && !note.trashed);
    if (existing) {
      this.openEditor(cloneNote(existing));
      return;
    }
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const endOfToday = startOfToday + 86_400_000;
    const link = (note: Note): string => `[[${note.title.trim() || t('focus.untitled')}]]`;
    const section = (heading: string, lines: string[]): string =>
      lines.length
        ? `## ${heading}\n${lines.map((l) => `- ${l}`).join('\n')}`
        : `## ${heading}\n- ${t('briefing.none')}`;
    const active = this.data.notes.filter((n) => !n.privateNote);
    const overdue = active
      .filter((n) => !n.trashed && n.reminderAt && reminderDate(n) < startOfToday)
      .sort((a, b) => reminderDate(a) - reminderDate(b))
      .slice(0, 8)
      .map((n) => `${link(n)} — ${friendlyDate(n.reminderAt)}`);
    const dueToday = active
      .filter(
        (n) =>
          !n.trashed &&
          n.reminderAt &&
          reminderDate(n) >= startOfToday &&
          reminderDate(n) < endOfToday,
      )
      .sort((a, b) => reminderDate(a) - reminderDate(b))
      .slice(0, 8)
      .map((n) => `${link(n)} — ${friendlyDate(n.reminderAt)}`);
    const inbound = buildInboundLinkCounts(this.data.notes);
    const focus = rankFocusNotes(this.data.notes, now, inbound, 5).map(
      (entry) =>
        `${link(entry.note)} (${entry.score}) — ` +
        `${entry.reasons.map((r) => t(`focus.reason.${r}`)).join(', ')}`,
    );
    const recent = active
      .filter((n) => !n.trashed && now.getTime() - n.updatedAt < 86_400_000)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 8)
      .map((n) => link(n));
    const inbox = active
      .filter(
        (n) =>
          !n.trashed &&
          !n.archived &&
          !n.pinned &&
          n.labels.length === 0 &&
          now.getTime() - n.updatedAt > 7 * 86_400_000,
      )
      .slice(0, 8)
      .map((n) => link(n));
    const text = [
      section(t('briefing.overdue'), overdue),
      section(t('briefing.dueToday'), dueToday),
      section(t('briefing.focusNext'), focus),
      section(t('briefing.recent'), recent),
      section(t('briefing.inbox'), inbox),
    ].join('\n\n');
    const note = makeNote(this.nextOrder(), this.data.settings.defaultColor);
    note.title = title;
    note.text = text;
    this.data.notes.unshift(note);
    await this.saveBoard({ kind: 'delta', upserts: [note], deletedIds: [] });
    new Notice(t('notice.briefingCreated'));
    this.openEditor(cloneNote(note));
  }

  /** Opens the one-line smart capture prompt. */
  openSmartCapture(): void {
    new SmartCaptureModal(this.app, (raw) => {
      void this.createFromSmartCapture(raw);
    }).open();
  }

  private async createFromSmartCapture(raw: string): Promise<void> {
    const parsed = parseQuickCapture(raw, new Date());
    if (!parsed.title && !parsed.text && !parsed.checklist.length) return;
    const note = makeNote(this.nextOrder(), this.data.settings.defaultColor);
    note.title = parsed.title;
    note.text = parsed.text;
    note.labels = parsed.labels;
    if (parsed.priority) note.priority = parsed.priority;
    if (parsed.status) note.status = parsed.status;
    if (parsed.reminderAt) note.reminderAt = parsed.reminderAt;
    note.checklist = parsed.checklist.map((item) => ({
      id: makeId(),
      text: item.text,
      checked: item.checked,
      indent: 0,
    }));
    await this.saveEditorNote(note, [], []);
    const stored = this.noteById(note.id);
    this.openEditor(stored ? cloneNote(stored) : note);
  }

  /** Ensures the templates folder exists (with a localized starter). */
  private async ensureTemplateStarter(): Promise<void> {
    const folderPath = TEMPLATE_FOLDER;
    const existing = this.app.vault.getAbstractFileByPath(folderPath);
    if (!existing) {
      try {
        await this.app.vault.createFolder(folderPath);
      } catch {
        return;
      }
    }
    const starterPath = `${folderPath}/${t('template.starterName')}.md`;
    if (this.app.vault.getAbstractFileByPath(starterPath)) return;
    const starter = [
      '---',
      'labels:',
      '---',
      `# ${t('template.starterName')}`,
      '',
      t('template.starterBody'),
      '',
      '- [ ] ',
      '',
    ].join('\n');
    try {
      await this.app.vault.adapter.write(starterPath, starter);
    } catch {
      // The picker will show its empty state if the write failed.
    }
  }

  /** Opens the template picker after seeding the starter template. */
  async openTemplatePicker(): Promise<void> {
    await this.ensureTemplateStarter();
    const choices = this.app.vault
      .getMarkdownFiles()
      .filter((file) => file.path.startsWith(`${TEMPLATE_FOLDER}/`))
      .map((file) => ({ path: file.path, title: file.basename }));
    new TemplatePickerModal(this.app, choices, (path) => {
      void this.createFromTemplate(path);
    }).open();
  }

  private async createFromTemplate(path: string): Promise<void> {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) return;
    const parsed = parseTemplate(await this.app.vault.read(file), file.basename, new Date());
    const note = makeNote(this.nextOrder(), parsed.color ?? this.data.settings.defaultColor);
    note.title = parsed.title;
    note.text = parsed.text;
    note.labels = parsed.labels;
    note.pinned = parsed.pinned;
    if (parsed.status) note.status = parsed.status;
    if (parsed.priority) note.priority = parsed.priority;
    note.checklist = parsed.checklist.map((item) => ({
      id: makeId(),
      text: item.text,
      checked: item.checked,
      indent: 0,
    }));
    await this.saveEditorNote(note, [], []);
    const stored = this.noteById(note.id);
    this.openEditor(stored ? cloneNote(stored) : note);
  }

  async moveNote(sourceId: string, targetId: string, before: boolean): Promise<void> {
    if (sourceId === targetId) return;
    const source = this.noteById(sourceId);
    const target = this.noteById(targetId);
    if (
      !source ||
      !target ||
      source.archived ||
      source.trashed ||
      target.archived ||
      target.trashed
    ) {
      return;
    }
    // Pinned and unpinned notes are separate visual groups, so a drag cannot
    // silently change pin state. Pinned notes stay fixed at the top and are
    // never repositioned by dragging (unpin first to move them).
    if (source.pinned || target.pinned) return;

    const active = this.activeOrder();
    const from = active.indexOf(source);
    if (from < 0) return;
    active.splice(from, 1);
    const targetAt = active.indexOf(target);
    if (targetAt < 0) return;
    const at = targetAt + (before ? 0 : 1);
    if (at === from) {
      active.splice(from, 0, source);
      return;
    }
    active.splice(at, 0, source);

    const prev = at > 0 && active[at - 1].pinned === source.pinned ? active[at - 1] : undefined;
    const next =
      at + 1 < active.length && active[at + 1].pinned === source.pinned
        ? active[at + 1]
        : undefined;
    const STEP = 1000;
    let fractional: number | null = null;
    if (prev && next) {
      if (next.sortOrder - prev.sortOrder > 1e-6) {
        fractional = (prev.sortOrder + next.sortOrder) / 2;
      }
    } else if (prev) {
      fractional = prev.sortOrder + STEP;
    } else if (next) {
      fractional = next.sortOrder - STEP;
    } else {
      fractional = source.sortOrder;
    }
    const changedNotes: Note[] = [];
    if (fractional === null) {
      // Neighbor gap exhausted by repeated midpoint splits: renumber once
      // and persist every changed note (rare; gaps halve from 1000).
      const now = Date.now();
      active.forEach((note, index) => {
        const value = index * STEP;
        if (note.sortOrder !== value) {
          note.sortOrder = value;
          note.updatedAt = now;
          changedNotes.push(note);
        }
      });
    } else {
      source.sortOrder = fractional;
      changedNotes.push(source);
    }
    source.updatedAt = Date.now();
    if (!changedNotes.includes(source)) changedNotes.push(source);
    this.preserveActiveOrderCache = true;
    try {
      await this.saveBoard({ kind: 'delta', upserts: changedNotes, deletedIds: [] });
    } finally {
      this.preserveActiveOrderCache = false;
    }
    this.refreshViews();
  }

  async reorderChecklistItem(noteId: string, itemId: string, delta: number): Promise<void> {
    const note = this.noteById(noteId);
    if (!note) return;
    const index = note.checklist.findIndex((item) => item.id === itemId);
    const next = index + delta;
    if (index < 0 || next < 0 || next >= note.checklist.length) return;
    const [item] = note.checklist.splice(index, 1);
    note.checklist.splice(next, 0, item);
    note.updatedAt = Date.now();
    await this.saveBoard({ kind: 'delta', upserts: [note], deletedIds: [] });
    this.refreshViews();
  }

  async toggleChecklistItem(
    noteId: string,
    itemId: string,
    checked: boolean,
    refresh = true,
  ): Promise<void> {
    const note = this.noteById(noteId);
    if (!note) return;
    const item = note.checklist.find((entry) => entry.id === itemId);
    if (!item) return;
    item.checked = checked;
    if (checked && this.data.settings.moveCheckedToBottom) {
      note.checklist = note.checklist.filter((entry) => entry.id !== itemId);
      note.checklist.push(item);
    }
    note.updatedAt = Date.now();
    await this.saveBoard({ kind: 'delta', upserts: [note], deletedIds: [] });
    if (refresh) this.refreshViews();
  }

  async duplicateNote(id: string): Promise<void> {
    const source = this.noteById(id);
    if (!source) return;
    const copy = cloneNote(source);
    copy.id = makeId();
    delete copy.keepId;
    copy.title = source.title ? `${source.title} copy` : source.title;
    copy.pinned = false;
    copy.archived = false;
    copy.trashed = false;
    copy.trashedAt = undefined;
    copy.trashedFromArchived = undefined;
    copy.createdAt = Date.now();
    copy.updatedAt = copy.createdAt;
    copy.sortOrder = source.sortOrder - 1;
    copy.checklist = copy.checklist.map((item) => ({ ...item, id: makeId() }));
    copy.reminderNotified = false;
    copy.reminderFollowUpAt = undefined;
    copy.reminderFollowUpNotified = false;
    this.data.notes.push(copy);
    await this.saveBoard({ kind: 'delta', upserts: [copy], deletedIds: [] });
    this.refreshViews();
    new Notice(t('notice.noteDuplicated'));
  }

  // ---------------------------------------------------------------------------
  // Labels
  // ---------------------------------------------------------------------------

  async createLabel(label: string): Promise<boolean> {
    const clean = label.trim();
    if (!clean) return false;
    if (this.data.labels.some((item) => item.toLocaleLowerCase() === clean.toLocaleLowerCase())) {
      new Notice(t('notice.labelExists'));
      return false;
    }
    if (this.data.labels.length >= MAX_LABELS) {
      new Notice(t('notice.labelLimit', { count: MAX_LABELS }));
      return false;
    }
    this.data.labels.push(clean);
    await this.saveBoard({ kind: 'metadata' });
    this.refreshViews();
    return true;
  }

  async renameLabel(oldLabel: string, newLabel: string): Promise<boolean> {
    const clean = newLabel.trim();
    if (!clean) return false;
    if (this.isPrivateTag(oldLabel) || this.isPrivateTag(clean)) {
      new Notice(t('notice.privateLabelReserved'));
      return false;
    }
    if (clean === oldLabel) return true;
    if (
      this.data.labels.some(
        (label) => label.toLocaleLowerCase() === clean.toLocaleLowerCase() && label !== oldLabel,
      )
    ) {
      new Notice(t('notice.labelExists'));
      return false;
    }
    this.data.labels = this.data.labels.map((label) => (label === oldLabel ? clean : label));
    const changedNotes: Note[] = [];
    for (const note of this.data.notes) {
      if (note.labels.includes(oldLabel)) {
        note.labels = note.labels.map((label) => (label === oldLabel ? clean : label));
        changedNotes.push(note);
      }
    }
    await this.saveBoard({ kind: 'delta', upserts: changedNotes, deletedIds: [] });
    this.refreshViews();
    return true;
  }

  async deleteLabel(label: string): Promise<void> {
    if (this.isPrivateTag(label)) {
      new Notice(t('notice.privateLabelReserved'));
      return;
    }
    this.data.labels = this.data.labels.filter((item) => item !== label);
    const changedNotes: Note[] = [];
    for (const note of this.data.notes) {
      if (note.labels.includes(label)) {
        note.labels = note.labels.filter((item) => item !== label);
        changedNotes.push(note);
      }
    }
    await this.saveBoard({ kind: 'delta', upserts: changedNotes, deletedIds: [] });
    this.refreshViews();
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  async moveToTrash(ids: string[]): Promise<void> {
    await this.mutateNotes(
      ids,
      (note) => {
        note.trashedFromArchived = note.archived;
        note.trashed = true;
        note.trashedAt = Date.now();
        note.archived = false;
        // Trashing leaves the private vault (and drops its tag).
        note.privateNote = false;
        note.labels = note.labels.filter((label) => !this.isPrivateTag(label));
      },
      {
        message: `${plural(ids.length, 'note')} moved to Trash`,
        undoable: true,
      },
    );
  }

  async restoreFromTrash(ids: string[]): Promise<void> {
    await this.mutateNotes(
      ids,
      (note) => {
        note.trashed = false;
        note.trashedAt = undefined;
        note.archived = !!note.trashedFromArchived;
        note.trashedFromArchived = undefined;
      },
      { message: `${plural(ids.length, 'note')} restored`, undoable: true },
    );
  }

  /**
   * Permanently deletes notes and only then their version history. The
   * exact ids are authorized through the save queue; if the Markdown
   * deletion does not succeed the notes are restored in memory and their
   * history is left intact, so a failed delete can never strand undeletable
   * notes with no recovery snapshots. Returns whether deletion persisted.
   */
  async permanentlyDelete(ids: string[]): Promise<boolean> {
    const uniqueIds = [...new Set(ids)];
    const removed = this.data.notes.filter((note) => uniqueIds.includes(note.id));
    if (!removed.length) return true;
    this.data.notes = this.data.notes.filter((note) => !uniqueIds.includes(note.id));
    const saved = await this.saveBoard({
      kind: 'delta',
      upserts: [],
      deletedIds: uniqueIds,
      authorizedDeletionIds: uniqueIds,
    });
    if (!saved.noteDataPersisted) {
      this.data.notes = [...removed, ...this.data.notes];
      this.refreshViews();
      return false;
    }
    for (const id of uniqueIds) {
      this.versionSignatures.delete(id);
      await this.store.deleteVersions(id).catch(() => undefined);
    }
    this.refreshViews();
    return true;
  }

  async confirmEmptyTrash(): Promise<void> {
    const trashed = this.data.notes.filter((note) => note.trashed);
    if (!trashed.length) {
      new Notice(t('notice.trashAlreadyEmpty'));
      return;
    }
    new ConfirmModal(
      this.app,
      t('confirm.deleteNotesTitle', { count: trashed.length }),
      t('confirm.cannotBeUndone'),
      async () => {
        if (await this.permanentlyDelete(trashed.map((note) => note.id))) {
          new Notice(t('notice.trashEmptied'));
        }
      },
    ).open();
  }

  async purgeExpiredTrash(showNotice: boolean): Promise<boolean> {
    if (!this.data.settings.deleteTrashAfterSevenDays) return false;
    const cutoff = Date.now() - TRASH_RETENTION_MS;
    const expired = this.data.notes.filter(
      (note) => note.trashed && (note.trashedAt ?? Date.now()) <= cutoff,
    );
    if (!expired.length) return false;
    const expiredIds = expired.map((note) => note.id);
    const expiredSet = new Set(expiredIds);
    this.data.notes = this.data.notes.filter((note) => !expiredSet.has(note.id));
    const saved = await this.saveBoard({
      kind: 'delta',
      upserts: [],
      deletedIds: expiredIds,
      authorizedDeletionIds: expiredIds,
    });
    if (!saved.noteDataPersisted) {
      this.data.notes = [...expired, ...this.data.notes];
      this.refreshViews();
      return false;
    }
    for (const id of expiredIds) {
      this.versionSignatures.delete(id);
      await this.store.deleteVersions(id).catch(() => undefined);
    }
    this.refreshViews();
    if (showNotice) {
      new Notice(t('notice.trashAutoPurged'));
    }
    return true;
  }

  // ---------------------------------------------------------------------------
  // Reminders
  // ---------------------------------------------------------------------------

  checkReminders(now = Date.now()): void {
    const changedNotes: Note[] = [];
    for (const note of this.data.notes) {
      // Private notes never surface in notifications (title or preview),
      // whatever the session state; their reminders stay stored silently.
      if (note.trashed || note.privateNote) continue;

      if (note.reminderAt && !note.reminderNotified) {
        const due = new Date(note.reminderAt).getTime();
        if (Number.isFinite(due) && due <= now) {
          note.reminderLastFiredAt = now;
          if (note.reminderRepeat !== 'none') {
            const next = nextOccurrenceAfter(
              note.reminderAt,
              note.reminderRepeat,
              note.reminderAnchorDay,
              note.reminderAnchorMonth,
              now,
            );
            note.reminderAt = next?.toISOString();
            note.reminderNotified = false;
          } else {
            // Keep's one-time reminders send a second alert 24 hours later.
            note.reminderNotified = true;
            note.reminderFollowUpAt = new Date(due + 24 * 60 * 60 * 1000).toISOString();
            note.reminderFollowUpNotified = false;
            note.reminderAt = undefined;
          }
          this.showReminderNotice(note, false);
          changedNotes.push(note);
        }
      }

      if (note.reminderFollowUpAt && !note.reminderFollowUpNotified) {
        const followUp = new Date(note.reminderFollowUpAt).getTime();
        if (Number.isFinite(followUp) && followUp <= now) {
          note.reminderFollowUpNotified = true;
          note.reminderFollowUpAt = undefined;
          this.showReminderNotice(note, true);
          changedNotes.push(note);
        }
      }
    }
    if (changedNotes.length)
      void this.saveBoard({ kind: 'delta', upserts: changedNotes, deletedIds: [] });
  }

  private showReminderNotice(note: Note, followUp: boolean): void {
    const label = noteDisplayTitle(note);
    const preview = note.text.trim().replace(/\s+/g, ' ').slice(0, 120);
    const notice = new Notice('', 20_000);
    notice.messageEl.empty();
    notice.messageEl.addClass('mb-reminder-notice');
    const heading = notice.messageEl.createDiv({ cls: 'mb-reminder-notice-title' });
    heading.createSpan({ text: followUp ? t('reminder.followUp') : t('reminder.title') });
    notice.messageEl.createDiv({ cls: 'mb-reminder-notice-note', text: label });
    if (preview) notice.messageEl.createDiv({ cls: 'mb-reminder-notice-preview', text: preview });
    const actions = notice.messageEl.createDiv({ cls: 'mb-reminder-notice-actions' });

    const open = actions.createEl('button', { text: t('common.open'), cls: 'mb-primary-button' });
    open.addEventListener('click', () => {
      notice.hide();
      this.openEditor(cloneNote(note));
    });

    const snooze = (minutes: number) => {
      note.reminderAt = new Date(Date.now() + minutes * 60 * 1000).toISOString();
      note.reminderRepeat = 'none';
      note.reminderNotified = false;
      note.reminderFollowUpAt = undefined;
      note.reminderFollowUpNotified = false;
      note.reminderAnchorDay = undefined;
      note.reminderAnchorMonth = undefined;
      note.updatedAt = Date.now();
      void this.saveBoard({ kind: 'delta', upserts: [note], deletedIds: [] });
      this.refreshViews();
      new Notice(
        t(minutes === 1 ? 'reminder.snoozedOne' : 'reminder.snoozedOther', { count: minutes }),
      );
    };

    const snoozeTen = actions.createEl('button', {
      text: t('reminder.snooze10'),
      cls: 'mb-secondary-button',
    });
    snoozeTen.addEventListener('click', () => {
      notice.hide();
      snooze(10);
    });
    const snoozeHour = actions.createEl('button', {
      text: t('reminder.snoozeHour'),
      cls: 'mb-secondary-button',
    });
    snoozeHour.addEventListener('click', () => {
      notice.hide();
      snooze(60);
    });
    const dismiss = actions.createEl('button', {
      text: t('common.dismiss'),
      cls: 'mb-text-button',
    });
    dismiss.addEventListener('click', () => notice.hide());
  }

  // ---------------------------------------------------------------------------
  // Attachments
  // ---------------------------------------------------------------------------

  get attachmentFolder(): string {
    return ATTACHMENT_FOLDER;
  }

  async ensureAttachmentFolder(): Promise<string> {
    const folder = ATTACHMENT_FOLDER;
    if (!this.app.vault.getAbstractFileByPath(folder)) {
      await this.app.vault.createFolder(folder);
    }
    return folder;
  }

  openAttachment(path: string): void {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (file instanceof TFile) {
      void this.app.workspace.openLinkText(file.path, '', true);
    } else {
      new Notice(t('notice.attachmentMissing'));
    }
  }

  // ---------------------------------------------------------------------------
  // Google Keep Takeout
  // ---------------------------------------------------------------------------

  async findTakeoutRoots(): Promise<string[]> {
    const files = this.app.vault.getFiles();
    const roots = new Set<string>();
    for (const file of files) {
      if (file.name === 'Labels.txt') {
        const parent = file.parent?.path ?? '';
        if (parent) roots.add(parent);
      }
    }
    // Also accept a folder literally named Keep/Takeout even without Labels.txt.
    for (const folder of this.app.vault.getAllLoadedFiles()) {
      if (!('children' in folder)) continue;
      const path = folder.path;
      if (!path) continue;
      if (/(^|\/)(Takeout\/Keep|Keep Takeout|Google Keep)$/i.test(path)) roots.add(path);
    }
    return [...roots].sort((a, b) => a.localeCompare(b));
  }

  isTakeoutImporting(): boolean {
    return this.importingTakeout;
  }

  async importTakeout(
    root: string,
    options: TakeoutImportOptions,
    onProgress?: (done: number, total: number, label: string) => void,
  ): Promise<TakeoutImportSummary> {
    if (this.importingTakeout) throw new Error('An import is already running.');
    this.importingTakeout = true;
    const summary: TakeoutImportSummary = {
      imported: 0,
      skipped: 0,
      attachments: 0,
      labels: 0,
      errors: [],
    };
    try {
      const cleanRoot = normalizePath(root).replace(/\/+$/, '');
      const allFiles = this.app.vault.getFiles();
      const jsonFiles = allFiles
        .filter(
          (file) =>
            file.extension === 'json' &&
            file.path.startsWith(`${cleanRoot}/`) &&
            !file.path.includes('__MACOSX') &&
            !file.name.startsWith('.'),
        )
        .sort((a, b) => a.path.localeCompare(b.path));
      if (!jsonFiles.length) {
        throw new Error(`No Keep JSON files found in "${cleanRoot}".`);
      }

      const existingKeepIds = new Set(
        this.data.notes.map((note) => note.keepId).filter((id): id is string => !!id),
      );
      const existingFingerprints = new Set(
        this.data.notes.map((note) => `${note.createdAt}|${note.title}|${note.text.length}`),
      );
      const attachmentFolder = await this.ensureAttachmentFolder();
      const copiedAttachments = new Map<string, string>();
      let index = 0;

      for (const file of jsonFiles) {
        index += 1;
        if (index % 25 === 0) {
          onProgress?.(index, jsonFiles.length, file.name);
          await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
        }
        let raw: unknown;
        try {
          raw = JSON.parse(await this.app.vault.read(file));
        } catch (error) {
          summary.errors.push(
            `${file.path}: ${error instanceof Error ? error.message : String(error)}`,
          );
          summary.skipped += 1;
          continue;
        }
        const createdUsec =
          raw && typeof raw === 'object' && 'createdTimestampUsec' in raw
            ? String((raw as Record<string, unknown>).createdTimestampUsec)
            : '';
        const keepId = createdUsec || file.path;
        if (existingKeepIds.has(keepId)) {
          summary.skipped += 1;
          continue;
        }
        const parsed = parseGoogleKeepNote(raw, { order: 0, keepId });
        if (!parsed) {
          summary.skipped += 1;
          continue;
        }
        const { note, attachmentRefs } = parsed;
        if (note.trashed && options.skipTrashed) {
          summary.skipped += 1;
          continue;
        }
        if (!options.includeArchived) note.archived = false;
        const fingerprint = `${note.createdAt}|${note.title}|${note.text.length}`;
        if (existingFingerprints.has(fingerprint)) {
          summary.skipped += 1;
          continue;
        }

        for (const ref of attachmentRefs) {
          const candidates = [
            normalizePath(`${cleanRoot}/${ref.filePath}`),
            normalizePath(`${cleanRoot}/${ref.filePath.split('/').pop() ?? ''}`),
          ];
          let source = candidates
            .map((path) => this.app.vault.getAbstractFileByPath(path))
            .find((entry): entry is TFile => entry instanceof TFile);
          if (!source) {
            const basename = ref.filePath.split('/').pop();
            source = allFiles.find((entry) => entry.name === basename);
          }
          if (!source) {
            summary.errors.push(`${file.name}: missing attachment ${ref.filePath}`);
            continue;
          }
          let targetPath = copiedAttachments.get(source.path);
          if (!targetPath) {
            const { stem, ext } = splitFileName(safeFileName(source.name));
            const stamp = makeId().slice(0, 6);
            targetPath = normalizePath(
              `${attachmentFolder}/keep-${keepId.replace(/[^a-z0-9]/gi, '').slice(0, 18)}` +
                `-${stem.slice(0, 40)}-${stamp}${ext}`,
            );
            const buffer = await this.app.vault.readBinary(source);
            await this.app.vault.createBinary(targetPath, buffer);
            copiedAttachments.set(source.path, targetPath);
            summary.attachments += 1;
          }
          note.attachments.push({
            path: targetPath,
            name: source.name,
            mime: ref.mimetype || mimeFromName(source.name),
          });
        }

        this.data.notes.push(note);
        for (const label of note.labels) {
          if (
            !this.data.labels.some(
              (existing) => existing.toLocaleLowerCase() === label.toLocaleLowerCase(),
            ) &&
            this.data.labels.length < MAX_LABELS
          ) {
            this.data.labels.push(label);
          }
        }
        existingKeepIds.add(keepId);
        existingFingerprints.add(fingerprint);
        summary.imported += 1;
      }

      // Newest imported notes first in custom order.
      for (const note of this.data.notes) {
        if (note.keepId) note.sortOrder = -note.updatedAt;
      }
      summary.labels = this.data.labels.length;
      await this.saveBoard();
      this.refreshViews();
      return summary;
    } finally {
      this.importingTakeout = false;
    }
  }

  // ---------------------------------------------------------------------------
  // UI helpers
  // ---------------------------------------------------------------------------

  showUndoNotice(message: string, undo: () => Promise<void> | void, duration = 8000): void {
    const notice = new Notice('', duration);
    notice.messageEl.empty();
    notice.messageEl.addClass('mb-undo-notice');
    notice.messageEl.createSpan({ text: message, cls: 'mb-undo-message' });
    const button = notice.messageEl.createEl('button', {
      text: t('common.undo'),
      cls: 'mb-undo-button',
      attr: { type: 'button' },
    });
    button.addEventListener('click', () => {
      notice.hide();
      void Promise.resolve(undo());
    });
  }

  showError(error: unknown, fallback: string): void {
    console.error('My Board:', error);
    new Notice(`${fallback} ${error instanceof Error ? error.message : ''}`.trim());
  }
}

// -----------------------------------------------------------------------------
// Settings
// -----------------------------------------------------------------------------

class MyBoardSettingTab extends PluginSettingTab {
  private readonly plugin: MyBoardPlugin;

  constructor(app: App, plugin: MyBoardPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  override display(): void {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.addClass('mb-settings-tab');
    containerEl.createEl('p', {
      text: t('settings.subtitle'),
    });

    const save = async (request: SaveRequest = { kind: 'metadata' }) => {
      await this.plugin.saveBoard(request);
      this.plugin.refreshViews();
    };

    new Setting(containerEl).setName(t('settings.section.general')).setHeading();
    new Setting(containerEl)
      .setName(t('settings.language.name'))
      .setDesc(t('settings.language.desc'))
      .addDropdown((dropdown) => {
        dropdown.addOption('auto', t('settings.language.auto'));
        for (const code of SUPPORTED_LOCALES) dropdown.addOption(code, LOCALE_NAMES[code]);
        dropdown.setValue(this.plugin.data.settings.language).onChange(async (value) => {
          this.plugin.data.settings.language = value;
          this.plugin.applyLanguage(value);
          await save();
          this.display();
        });
      });
    new Setting(containerEl)
      .setName(t('settings.openInNewTabs.name'))
      .setDesc(t('settings.openInNewTabs.desc'))
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.data.settings.openInNewTabs).onChange(async (value) => {
          this.plugin.data.settings.openInNewTabs = value;
          await save();
        }),
      );
    new Setting(containerEl)
      .setName(t('settings.sidebarPosition.name'))
      .setDesc(t('settings.sidebarPosition.desc'))
      .addDropdown((dropdown) =>
        dropdown
          .addOption('left', t('settings.position.left'))
          .addOption('right', t('settings.position.right'))
          .addOption('top', t('settings.position.top'))
          .addOption('bottom', t('settings.position.bottom'))
          .setValue(this.plugin.data.settings.sidebarPosition)
          .onChange(async (value) => {
            this.plugin.data.settings.sidebarPosition =
              value as typeof this.plugin.data.settings.sidebarPosition;
            await save();
          }),
      );
    new Setting(containerEl)
      .setName(t('settings.sidebarCollapsed.name'))
      .setDesc(t('settings.sidebarCollapsed.desc'))
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.data.settings.sidebarCollapsed).onChange(async (value) => {
          this.plugin.data.settings.sidebarCollapsed = value;
          await save();
        }),
      );
    new Setting(containerEl)
      .setName(t('settings.whiteboardSnap.name'))
      .setDesc(t('settings.whiteboardSnap.desc'))
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.data.settings.whiteboardSnapToGrid).onChange(async (value) => {
          this.plugin.data.settings.whiteboardSnapToGrid = value;
          await save();
        }),
      );
    new Setting(containerEl)
      .setName(t('settings.whiteboardMinimap.name'))
      .setDesc(t('settings.whiteboardMinimap.desc'))
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.data.settings.whiteboardMinimap).onChange(async (value) => {
          this.plugin.data.settings.whiteboardMinimap = value;
          await save();
        }),
      );
    new Setting(containerEl)
      .setName(t('settings.animateLogo.name'))
      .setDesc(t('settings.animateLogo.desc'))
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.data.settings.animateLogo).onChange(async (value) => {
          this.plugin.data.settings.animateLogo = value;
          await save();
          this.plugin.refreshViews();
        }),
      );
    new Setting(containerEl)
      .setName(t('settings.linkPreviewFetch.name'))
      .setDesc(t('settings.linkPreviewFetch.desc'))
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.data.settings.linkPreviewFetch).onChange(async (value) => {
          this.plugin.data.settings.linkPreviewFetch = value;
          await save();
          this.plugin.refreshViews();
        }),
      );
    new Setting(containerEl)
      .setName(t('settings.defaultSorting.name'))
      .setDesc(t('settings.defaultSorting.desc'))
      .addDropdown((dropdown) =>
        dropdown
          .addOption('custom', t('settings.sort.custom'))
          .addOption('created', t('settings.sort.created'))
          .addOption('modified', t('settings.sort.modified'))
          .addOption('title', t('settings.sort.title'))
          .setValue(this.plugin.data.settings.sortMode)
          .onChange(async (value) => {
            this.plugin.data.settings.sortMode = value as Settings['sortMode'];
            await save();
          }),
      );

    new Setting(containerEl)
      .setName(t('settings.newestFirst.name'))
      .setDesc(t('settings.newestFirst.desc'))
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.data.settings.sortDescending).onChange(async (value) => {
          this.plugin.data.settings.sortDescending = value;
          await save();
        }),
      );

    new Setting(containerEl).setName(t('settings.defaultLayout.name')).addDropdown((dropdown) =>
      dropdown
        .addOption('grid', t('settings.layout.grid'))
        .addOption('list', t('settings.layout.list'))
        .addOption('table', t('settings.layout.table'))
        .setValue(this.plugin.data.settings.layout)
        .onChange(async (value) => {
          this.plugin.data.settings.layout = value as Settings['layout'];
          await save();
        }),
    );

    new Setting(containerEl)
      .setName(t('settings.cardDensity.name'))
      .setDesc(t('settings.cardDensity.desc'))
      .addDropdown((dropdown) =>
        dropdown
          .addOption('compact', t('settings.density.compact'))
          .addOption('comfortable', t('settings.density.comfortable'))
          .addOption('large', t('settings.density.large'))
          .setValue(this.plugin.data.settings.boardDensity)
          .onChange(async (value) => {
            this.plugin.data.settings.boardDensity =
              value as typeof this.plugin.data.settings.boardDensity;
            await save();
          }),
      );
    new Setting(containerEl).setName(t('settings.defaultColor.name')).addDropdown((dropdown) => {
      for (const color of COLORS) dropdown.addOption(color, t(`settings.color.${color}`));
      dropdown.setValue(this.plugin.data.settings.defaultColor).onChange(async (value) => {
        this.plugin.data.settings.defaultColor = value as NoteColor;
        await save();
      });
    });

    new Setting(containerEl).setName(t('settings.section.editor')).setHeading();
    new Setting(containerEl).setName(t('settings.newChecklistAtBottom.name')).addToggle((toggle) =>
      toggle
        .setValue(this.plugin.data.settings.newChecklistItemsAtBottom)
        .onChange(async (value) => {
          this.plugin.data.settings.newChecklistItemsAtBottom = value;
          await save();
        }),
    );

    new Setting(containerEl).setName(t('settings.moveCompletedToBottom.name')).addToggle((toggle) =>
      toggle.setValue(this.plugin.data.settings.moveCheckedToBottom).onChange(async (value) => {
        this.plugin.data.settings.moveCheckedToBottom = value;
        await save();
      }),
    );

    new Setting(containerEl).setName(t('settings.showCompletedItems.name')).addToggle((toggle) =>
      toggle
        .setValue(this.plugin.data.settings.showCompletedChecklistItems)
        .onChange(async (value) => {
          this.plugin.data.settings.showCompletedChecklistItems = value;
          await save();
        }),
    );

    new Setting(containerEl)
      .setName(t('settings.longPressSelect.name'))
      .setDesc(t('settings.longPressSelect.desc'))
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.data.settings.longPressSelect).onChange(async (value) => {
          this.plugin.data.settings.longPressSelect = value;
          await save();
        }),
      );

    new Setting(containerEl).setName(t('settings.confirmBulkDelete.name')).addToggle((toggle) =>
      toggle.setValue(this.plugin.data.settings.confirmBulkDelete).onChange(async (value) => {
        this.plugin.data.settings.confirmBulkDelete = value;
        await save();
      }),
    );

    new Setting(containerEl)
      .setName(t('settings.trashAutoDelete.name'))
      .setDesc(
        "Matches Google Keep's recovery window. Turn off to keep deleted notes until you empty " +
          'Trash.',
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.data.settings.deleteTrashAfterSevenDays)
          .onChange(async (value) => {
            this.plugin.data.settings.deleteTrashAfterSevenDays = value;
            await save();
          }),
      );

    new Setting(containerEl).setName(t('settings.section.automations')).setHeading();
    containerEl.createEl('p', { text: t('automations.desc') });
    new Setting(containerEl).setName(t('automations.enabledName')).addToggle((toggle) =>
      toggle.setValue(this.plugin.automationsEnabled()).onChange(async (value) => {
        this.plugin.data.settings.automationsEnabled = value;
        await save();
      }),
    );
    for (const rule of this.plugin.getAutomationRules()) {
      const conditionText =
        t(`automation.condition.${rule.conditionType}`) +
        (rule.conditionValue ? `: ${rule.conditionValue}` : '');
      const actionText =
        t(`automation.action.${rule.actionType}`) +
        (rule.actionValue ? `: ${rule.actionValue}` : '');
      const summary = `${conditionText} → ${actionText}`;
      new Setting(containerEl)
        .setName(rule.name || t('automation.untitled'))
        .setDesc(summary)
        .addToggle((toggle) =>
          toggle.setValue(rule.enabled).onChange(async (value) => {
            rule.enabled = value;
            await save();
          }),
        )
        .addButton((button) =>
          button.setIcon('trash-2').onClick(async () => {
            this.plugin.data.settings.automations = this.plugin
              .getAutomationRules()
              .filter((entry) => entry.id !== rule.id);
            await save();
            this.display();
          }),
        )
        .addButton((button) =>
          button.setButtonText(t('automation.edit')).onClick(() => {
            new AutomationRuleModal(this.app, rule, (updated) => {
              this.plugin.data.settings.automations = this.plugin
                .getAutomationRules()
                .map((entry) => (entry.id === updated.id ? updated : entry));
              void save().then(() => this.display());
            }).open();
          }),
        );
    }
    new Setting(containerEl)
      .addButton((button) =>
        button
          .setButtonText(t('automations.add'))
          .setCta()
          .onClick(() => {
            new AutomationRuleModal(this.app, null, (rule) => {
              this.plugin.data.settings.automations = [...this.plugin.getAutomationRules(), rule];
              void save().then(() => this.display());
            }).open();
          }),
      )
      .addButton((button) =>
        button.setButtonText(t('automations.runNow')).onClick(() => {
          void this.plugin.runAutomationsNow();
        }),
      );
    if (!this.plugin.getAutomationRules().length) {
      containerEl.createEl('p', { text: t('automations.empty') });
    }

    new Setting(containerEl).setName(t('settings.section.import')).setHeading();
    new Setting(containerEl)
      .setName(t('settings.importTakeout.name'))
      .setDesc(t('settings.importTakeout.desc'))
      .addButton((button) =>
        button.setButtonText(t('settings.importTakeout.button')).onClick(() => {
          new TakeoutImportModal(this.app, this.plugin).open();
        }),
      );

    new Setting(containerEl).setName(t('settings.section.sync')).setHeading();
    containerEl.createEl('p', { text: t('settings.keepSyncPrivacy') });
    new Setting(containerEl).setName(t('settings.googleEmail.name')).addText((text) =>
      text
        .setPlaceholder('you@gmail.com')
        .setValue(this.plugin.loadGoogleKeepSyncState().email)
        .onChange((value) => {
          const state = this.plugin.loadGoogleKeepSyncState();
          state.email = value.trim();
          this.plugin.saveGoogleKeepSyncState(state);
        }),
    );
    new Setting(containerEl)
      .setName(t('settings.masterToken.name'))
      .setDesc(t('settings.masterToken.desc'))
      .addText((text) => {
        text.inputEl.type = 'password';
        text
          .setPlaceholder('mt.… or token')
          .setValue(this.plugin.loadGoogleKeepSyncState().token)
          .onChange((value) => {
            const state = this.plugin.loadGoogleKeepSyncState();
            state.token = value.trim();
            this.plugin.saveGoogleKeepSyncState(state);
          });
      });
    const syncStatus = containerEl.createEl('p', { text: '' });
    const refreshSyncStatus = (): void => {
      const state = this.plugin.loadGoogleKeepSyncState();
      syncStatus.setText(
        state.lastReport
          ? t('settings.lastSync', { report: state.lastReport })
          : state.token
            ? t('settings.credentialsSaved')
            : t('settings.notConnected'),
      );
    };
    refreshSyncStatus();
    new Setting(containerEl)
      .setName(t('settings.pullGoogle.name'))
      .setDesc(t('settings.pullGoogle.desc'))
      .addButton((button) =>
        button.setButtonText(t('settings.pullGoogle.button')).onClick(async () => {
          const state = this.plugin.loadGoogleKeepSyncState();
          if (state.token && state.email && !state.enabledAt) {
            state.enabledAt = Date.now();
            this.plugin.saveGoogleKeepSyncState(state);
          }
          await this.plugin.pullGoogleKeep(true);
          refreshSyncStatus();
        }),
      );
    new Setting(containerEl)
      .setName(t('settings.pushGoogle.name'))
      .setDesc(t('settings.pushGoogle.desc'))
      .addButton((button) =>
        button.setButtonText(t('settings.pushGoogle.button')).onClick(() => {
          new ConfirmModal(
            this.app,
            t('settings.pushGoogle.confirmTitle'),
            t('settings.pushGoogle.confirmBody'),
            async () => {
              await this.plugin.pushGoogleKeep();
              refreshSyncStatus();
            },
            t('settings.pushGoogle.button'),
          ).open();
        }),
      );
    new Setting(containerEl)
      .setName(t('settings.disconnectGoogle.name'))
      .setDesc(t('settings.disconnectGoogle.desc'))
      .addButton((button) =>
        button.setButtonText(t('settings.disconnectGoogle.button')).onClick(() => {
          const state = this.plugin.loadGoogleKeepSyncState();
          state.token = '';
          state.email = '';
          state.cursor = null;
          state.enabledAt = null;
          state.lastPulledAt = null;
          state.lastReport = '';
          state.labels = [];
          state.remote = {};
          this.plugin.saveGoogleKeepSyncState(state);
          refreshSyncStatus();
          new Notice(t('notice.googleDisconnected'));
        }),
      );

    new Setting(containerEl).setName(t('settings.section.history')).setHeading();
    new Setting(containerEl)
      .setName(t('settings.keepVersions.name'))
      .setDesc(t('settings.keepVersions.desc'))
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.data.settings.versionHistoryEnabled).onChange(async (value) => {
          this.plugin.data.settings.versionHistoryEnabled = value;
          await save();
        }),
      );
    new Setting(containerEl)
      .setName(t('settings.versionsPerNote.name'))
      .setDesc(t('settings.versionsPerNote.desc'))
      .addDropdown((dropdown) =>
        dropdown
          .addOptions({ '10': '10', '30': '30', '50': '50', '100': '100', '200': '200' })
          .setValue(String(this.plugin.data.settings.versionHistoryLimit))
          .onChange(async (value) => {
            this.plugin.data.settings.versionHistoryLimit = Number(value);
            await save();
          }),
      );

    new Setting(containerEl).setName(t('settings.section.storage')).setHeading();
    const noteCount = this.plugin.data.notes.length;
    const activeCount = this.plugin.data.notes.filter(
      (note) => !note.archived && !note.trashed,
    ).length;
    const attachmentCount = this.plugin.data.notes.reduce(
      (total, note) => total + note.attachments.length,
      0,
    );
    containerEl.createEl('p', {
      text: t('settings.storageSummary', {
        notes: noteCount,
        active: activeCount,
        labels: this.plugin.data.labels.length,
        attachments: attachmentCount,
      }),
    });
    containerEl.createEl('p', {
      text: t('settings.storageInfo', { attachments: ATTACHMENT_FOLDER, exports: EXPORT_FOLDER }),
    });
    const historyInfo = containerEl.createEl('p', { text: t('settings.countingSnapshots') });
    void this.plugin.store
      .countHistorySnapshots()
      .then((count) => {
        historyInfo.setText(
          t('settings.historyInfo', { count, folder: this.plugin.store.historyFolderPath }),
        );
      })
      .catch(() => historyInfo.setText(''));
    new Setting(containerEl)
      .setName(t('settings.notesFolder.name'))
      .setDesc(t('settings.notesFolder.desc'))
      .addText((text) =>
        text
          .setPlaceholder('My Board')
          .setValue(this.plugin.data.settings.notesFolder)
          .onChange(async (value) => {
            const cleaned = value
              .trim()
              .replace(/\\/g, '/')
              .replace(/^\/+|\/+$/g, '');
            this.plugin.data.settings.notesFolder = cleaned || 'My Board';
            await save({ kind: 'full' });
          }),
      );
    new Setting(containerEl)
      .setName(t('settings.verifyStorage.name'))
      .setDesc(t('settings.verifyStorage.desc'))
      .addButton((button) =>
        button.setButtonText(t('settings.verifyStorage.button')).onClick(async () => {
          await this.plugin.verifyStorage();
        }),
      );
  }
}

function parsePlainMarkdown(raw: string, path: string): { title: string; text: string } {
  let text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  let fmTitle: string | undefined;
  const fm = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n?/.exec(text);
  if (fm) {
    const tm = /^title:\s*["']?([^"'\n]+)["']?\s*$/m.exec(fm[1]);
    if (tm) fmTitle = tm[1].trim();
    text = text.slice(fm[0].length);
  }
  const heading = /^#\s+(.+)$/m.exec(text)?.[1]?.trim();
  const stem = path.split('/').pop()?.replace(/\.md$/i, '') ?? t('common.untitled');
  return { title: fmTitle || heading || stem, text: text.trim() };
}

function keepBlobExtension(blob: PulledBlobRef): string {
  const mime = blob.mimetype.toLocaleLowerCase();
  const byMime: Record<string, string> = {
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'image/gif': 'gif',
    'image/webp': 'webp',
    'audio/mpeg': 'mp3',
    'audio/mp4': 'm4a',
    'audio/ogg': 'ogg',
    'audio/webm': 'webm',
    'video/mp4': 'mp4',
  };
  if (byMime[mime]) return byMime[mime];
  if (blob.type === 'DRAWING') return 'png';
  if (blob.type === 'AUDIO') return 'm4a';
  if (mime.startsWith('image/')) return mime.slice(6).split('+')[0] || 'jpg';
  return 'jpg';
}

function exportStamp(): string {
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, '0');
  const datePart = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  const timePart = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `${datePart}-${timePart}`;
}
