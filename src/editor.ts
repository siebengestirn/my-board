/**
 * @fileoverview The Keep-style note editor sheet: autosaving drafts, Live Preview, slash commands,
 * formatting popovers and external-change handling.
 */

import {
  Component,
  MarkdownRenderer,
  Menu,
  Modal,
  Notice,
  Platform,
  TFile,
  setIcon,
  type App,
  type EventRef,
} from 'obsidian';

import { cloneNote } from './data';
import type MyBoardPlugin from './main';
import { DrawingModal, ImageViewerModal, InsertTableModal, LabelPickerModal } from './modals';
import { parseDocx } from './docx';
import {
  emptyMarkdownTable,
  isSpreadsheetName,
  readArchiveFileBytes,
  sheetToNoteMarkdown,
} from './tables';
import {
  COLORS,
  NOTE_STATUSES,
  REPEATS,
  type ChecklistItem,
  type Note,
  type NoteStatus,
} from './types';
import { copyTextToClipboard, friendlyDate, localDateTimeValue, makeId } from './util';
import { extractUrls, renderLinkPreviews } from './linkpreview';
import { formatDate, getLocale, t } from './i18n';
import { prettifyRenderedLinks } from './html';

const MAX_CHECKLIST_INDENT = 5;

interface SlashCommand {
  id: string;
  title: string;
  hint: string;
  icon: string;
  run: () => void;
}
const AUTOSAVE_DELAY = 600;

/**
 * Keep-style note sheet.
 *
 * The layout follows Google Keep's note surface: one column, metadata as
 * chips, tools along the bottom edge. Autosave replaces an explicit Save
 * action.
 */
export class MyBoardNoteModal extends Modal {
  /** Invoked at the end of onClose so the plugin can drop its active-editor tracking. */
  onClosed: (() => void) | null = null;
  private readonly plugin: MyBoardPlugin;
  private draft: Note;
  private selectedLabels: string[];
  private pendingFiles: File[];
  private removedPaths: string[] = [];
  private readonly existedBeforeOpen: boolean;
  private closedShell = false;
  private closing = false;

  private editorEl!: HTMLElement;
  private titleInput!: HTMLTextAreaElement;
  private textInput!: HTMLTextAreaElement;
  private previewEl!: HTMLElement;
  private previewVisible = false;
  private checklistSection!: HTMLElement;
  private checklistHost!: HTMLElement;
  private attachmentHost!: HTMLElement;
  private scrollEl!: HTMLElement;
  private chipHost!: HTMLElement;
  private linksHost!: HTMLElement;
  private linkPreviewHost!: HTMLElement;
  private linkPreviewTimer: number | null = null;
  private liveBarEl!: HTMLElement;
  private lastRawCaret = 0;
  private metadataRef: EventRef | null = null;
  private statusEl!: HTMLElement;
  private pinButton!: HTMLButtonElement;
  private readOnly = false;
  private lockedBannerEl: HTMLElement | null = null;
  private archiveButton!: HTMLButtonElement;
  private formatButton!: HTMLButtonElement;
  private reminderChip: HTMLElement | null = null;

  private saveTimer: number | null = null;
  private bannerEl: HTMLElement | null = null;
  private storedSignature = '';
  private externalConflict = false;
  private externalDeleted = false;
  private discardedExternally = false;
  private editorOpen = false;
  private externalRefs: EventRef[] = [];
  private registerResizeCleanup: (() => void) | null = null;
  private registerLifecycleCleanup: (() => void) | null = null;
  private saveQueue: Promise<boolean> = Promise.resolve(true);
  private lastSignature = '';
  private colorClass = '';

  private popover: HTMLElement | null = null;
  private popoverCleanup: (() => void) | null = null;
  private slashMenuEl: HTMLElement | null = null;
  private slashCleanup: (() => void) | null = null;
  private slashItems: SlashCommand[] = [];
  private slashActiveIndex = 0;
  private slashRange: { start: number; end: number } = { start: 0, end: 0 };

  private recordButton: HTMLButtonElement | null = null;
  private recordTimer: number | null = null;
  private recordStartedAt = 0;
  private mediaRecorder: MediaRecorder | null = null;
  private recordingStream: MediaStream | null = null;
  private audioChunks: Blob[] = [];

  private readonly markdownComponent = new Component();

  constructor(app: App, plugin: MyBoardPlugin, note: Note, initialFiles: File[] = []) {
    super(app);
    this.plugin = plugin;
    this.draft = cloneNote(note);
    this.selectedLabels = [...note.labels];
    this.pendingFiles = [...initialFiles];
    this.existedBeforeOpen = plugin.data.notes.some((entry) => entry.id === note.id);
  }

  // ---------------------------------------------------------------------------
  // Shell
  // ---------------------------------------------------------------------------

  override onOpen(): void {
    this.editorOpen = true;
    this.modalEl.addClass('mb-editor-modal');
    this.modalEl.parentElement?.addClass('mb-editor-container');
    this.markdownComponent.load();

    this.contentEl.empty();
    this.contentEl.setAttr('lang', getLocale());
    this.contentEl.setAttr('dir', getLocale() === 'ar' ? 'rtl' : 'ltr');
    this.contentEl.addClass('mb-editor-content-host');

    this.editorEl = this.contentEl.createDiv({ cls: 'mb-editor' });
    this.readOnly = this.draft.locked;
    this.applyColor();
    this.renderTopBar();
    this.renderBody();
    this.renderToolbar();

    this.contentEl.addEventListener('keydown', (event) => {
      if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
        event.preventDefault();
        this.close();
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        void this.flushSave();
      }
    });
    this.contentEl.addEventListener('dragover', (event) => {
      if (event.dataTransfer?.types.includes('Files')) event.preventDefault();
    });
    this.contentEl.addEventListener('drop', (event) => {
      if (!event.dataTransfer?.files.length) return;
      event.preventDefault();
      this.addFiles(Array.from(event.dataTransfer.files));
    });
    this.contentEl.addEventListener('paste', (event) => {
      const files = Array.from(event.clipboardData?.files ?? []);
      if (files.length) {
        event.preventDefault();
        this.addFiles(files);
      }
    });

    this.lastSignature = this.signature();
    const storedAtOpen = this.plugin.noteById(this.draft.id);
    this.storedSignature = storedAtOpen ? this.noteSignature(storedAtOpen) : '';
    this.registerExternalChangeWatch();
    const flushPendingSave = (): void => {
      // Queue a final consistency check even when a previous save is already
      // in flight; the serialized save queue ensures it runs after that write.
      if (!this.readOnly) void this.flushSave();
    };
    const onVisibilityChange = (): void => {
      if (document.visibilityState === 'hidden') flushPendingSave();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pagehide', flushPendingSave);
    this.registerLifecycleCleanup = () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('pagehide', flushPendingSave);
    };
    if (this.draft.reminderAt) this.setStatus(friendlyDate(this.draft.reminderAt));
    else this.setStatus(this.existedBeforeOpen ? '' : t('editor.newNoteStatus'));

    const handleResize = () => {
      const scrollTop = this.scrollEl?.scrollTop ?? 0;
      const scrollHeight = this.scrollEl?.scrollHeight ?? 0;
      this.resizeTextarea();
      // Keep the same relative position across zoom/resize: card heights
      // change in CSS pixels, so a raw pixel restore lands elsewhere.
      if (this.scrollEl && scrollTop > 0 && scrollHeight > 0 && this.scrollEl.scrollHeight > 0) {
        this.scrollEl.scrollTop = scrollTop * (this.scrollEl.scrollHeight / scrollHeight);
      }
    };
    window.addEventListener('resize', handleResize);
    this.registerResizeCleanup = () => window.removeEventListener('resize', handleResize);

    window.setTimeout(() => {
      this.resizeTextarea();
      // Always open at the top of the note. Autofocusing the body of an
      // existing note made the sheet jump to the caret (the end of the
      // text) on mobile, hiding the title and the start of the note.
      if (this.scrollEl) this.scrollEl.scrollTop = 0;
      const startsLive = this.existedBeforeOpen && this.draft.text.trim().length > 0;
      if (startsLive) {
        // Existing notes open in Live preview (clean rendered links,
        // headings, embeds); any click or keypress drops into raw editing.
        this.setLivePreview(true);
      } else if (Platform.isMobile && !this.existedBeforeOpen) {
        this.titleInput.focus({ preventScroll: true });
      } else if (!this.existedBeforeOpen) {
        this.titleInput.focus({ preventScroll: true });
      }
      if (this.scrollEl) this.scrollEl.scrollTop = 0;
    }, 50);
    if (this.readOnly) this.applyLockedState();
  }

  override onClose(): void {
    this.editorOpen = false;
    for (const ref of this.externalRefs) this.app.vault.offref(ref);
    this.externalRefs = [];
    if (this.metadataRef) {
      this.app.metadataCache.offref(this.metadataRef);
      this.metadataRef = null;
    }
    if (this.linkPreviewTimer !== null) window.clearTimeout(this.linkPreviewTimer);
    this.closeSlashMenu();
    this.registerResizeCleanup?.();
    this.registerResizeCleanup = null;
    this.registerLifecycleCleanup?.();
    this.registerLifecycleCleanup = null;
    this.closePopover();
    this.clearSaveTimer();
    this.stopRecordingTimer();
    this.cleanupRecording();
    this.modalEl.parentElement?.removeClass('mb-editor-container');
    this.contentEl.empty();
    this.markdownComponent.unload();
    this.onClosed?.();
  }

  /** Flushes any pending autosave (used by vault-session expiry before closing). */
  flushPendingSave(): Promise<boolean> {
    return this.flushSave();
  }

  /** Copy of the current draft (used to stash unsaved work when a lock cannot flush it). */
  getDraftForRecovery(): Note {
    return cloneNote(this.draft);
  }

  /** Route every close path (Esc, backdrop, Done) through the save queue. */
  override close(): void {
    if (this.closedShell) {
      super.close();
      return;
    }
    if (this.closing) return;
    this.closing = true;
    this.clearSaveTimer();
    void this.flushSave().then((ok) => {
      if (!ok) {
        this.closing = false;
        return;
      }
      this.closedShell = true;
      super.close();
    });
  }

  private applyColor(): void {
    if (this.colorClass) this.editorEl.removeClass(this.colorClass);
    this.colorClass = `mb-editor-color-${this.draft.color}`;
    this.editorEl.addClass(this.colorClass);
  }

  /** Read-only presentation for edit-locked notes, with in-place unlock. */
  private applyLockedState(): void {
    this.modalEl.addClass('mb-editor-locked');
    this.titleInput.readOnly = true;
    this.textInput.readOnly = true;
    this.setLivePreview(true);
    const banner = this.scrollEl.createDiv({ cls: 'mb-locked-banner' });
    setIcon(banner.createSpan({ cls: 'mb-locked-banner-icon' }), 'lock');
    banner.createSpan({ text: t('editor.lockedBanner') });
    const unlock = banner.createEl('button', {
      cls: 'mb-locked-unlock',
      text: t('editor.unlockNote'),
      attr: { type: 'button' },
    });
    unlock.addEventListener('click', () => void this.unlockFromEditor());
    this.scrollEl.prepend(banner);
    this.lockedBannerEl = banner;
    this.scrollEl
      .querySelectorAll<HTMLButtonElement>(
        '.mb-check-tools button, .mb-editor-section-tools button, .mb-chip-close',
      )
      .forEach((button) => {
        button.disabled = true;
      });
    this.scrollEl
      .querySelectorAll<HTMLSelectElement>('.mb-editor-prop-select')
      .forEach((select) => {
        select.disabled = true;
      });
  }

  private async unlockFromEditor(): Promise<void> {
    if (!(await this.plugin.requirePrivateUnlock())) return;
    if (!(await this.plugin.setNoteLocked(this.draft.id, false, { skipAuth: true }))) return;
    this.draft.locked = false;
    this.readOnly = false;
    this.modalEl.removeClass('mb-editor-locked');
    this.titleInput.readOnly = false;
    this.textInput.readOnly = false;
    this.lockedBannerEl?.remove();
    this.lockedBannerEl = null;
    this.scrollEl
      .querySelectorAll<HTMLSelectElement>('.mb-editor-prop-select')
      .forEach((select) => {
        select.disabled = false;
      });
    this.renderChecklist();
    this.renderChips();
    this.setLivePreview(false, this.lastRawCaret);
  }

  // ---------------------------------------------------------------------------
  // Top bar
  // ---------------------------------------------------------------------------

  private renderTopBar(): void {
    const top = this.editorEl.createDiv({ cls: 'mb-editor-top' });

    const back = top.createEl('button', {
      cls: 'mb-editor-icon mb-editor-back',
      attr: {
        type: 'button',
        'aria-label': t('editor.closeNote'),
        title: t('editor.closeNote'),
      },
    });
    setIcon(back, Platform.isMobile ? 'chevron-left' : 'x');
    back.addEventListener('click', () => this.close());

    const middle = top.createDiv({ cls: 'mb-editor-top-middle' });
    this.statusEl = middle.createSpan({ cls: 'mb-editor-status' });
    this.statusEl.setAttr('aria-live', 'polite');

    const actions = top.createDiv({ cls: 'mb-editor-top-actions' });

    this.pinButton = this.topIcon(actions, this.draft.pinned ? 'pin-off' : 'pin', () => {
      this.draft.pinned = !this.draft.pinned;
      this.updatePinButton();
      this.scheduleSave();
    });
    this.updatePinButton();

    this.archiveButton = this.topIcon(
      actions,
      this.draft.archived ? 'archive-restore' : 'archive',
      () => {
        void this.toggleArchive();
      },
    );
    this.updateArchiveButton();

    this.topIcon(actions, 'more-horizontal', (button) => this.openNoteMenu(button));
  }

  private topIcon(
    parent: HTMLElement,
    icon: string,
    callback: (button: HTMLButtonElement) => void,
  ): HTMLButtonElement {
    const button = parent.createEl('button', {
      cls: 'mb-editor-icon',
      attr: { type: 'button' },
    });
    setIcon(button, icon);
    button.addEventListener('click', () => callback(button));
    return button;
  }

  private updatePinButton(): void {
    setIcon(this.pinButton, this.draft.pinned ? 'pin-off' : 'pin');
    this.pinButton.setAttr(
      'aria-label',
      this.draft.pinned ? t('card.unpinNote') : t('card.pinNote'),
    );
    this.pinButton.setAttr('title', this.draft.pinned ? t('card.unpinNote') : t('card.pinNote'));
    this.pinButton.toggleClass('is-active', this.draft.pinned);
  }

  private updateArchiveButton(): void {
    setIcon(this.archiveButton, this.draft.archived ? 'archive-restore' : 'archive');
    const label = this.draft.archived ? t('card.unarchiveNote') : t('card.archiveNote');
    this.archiveButton.setAttr('aria-label', label);
    this.archiveButton.setAttr('title', label);
    this.archiveButton.toggleClass('is-active', this.draft.archived);
  }

  private openNoteMenu(anchor: HTMLElement): void {
    const menu = new Menu();
    menu.addItem((item) =>
      item
        .setTitle(this.previewVisible ? t('editor.showRawSource') : t('editor.livePreview'))
        .setIcon('eye')
        .onClick(() => this.togglePreview()),
    );
    menu.addItem((item) =>
      item
        .setTitle(t('editor.copyNoteText'))
        .setIcon('copy')
        .onClick(() => void this.copyText()),
    );
    menu.addItem((item) =>
      item
        .setTitle(t('card.copyAsRichText'))
        .setIcon('clipboard')
        .onClick(() => {
          this.collect();
          void this.plugin.copyNoteAsRichText(cloneNote(this.draft));
        }),
    );
    menu.addItem((item) =>
      item
        .setTitle(t('card.shareNote'))
        .setIcon('share-2')
        .onClick(() => void this.shareNote()),
    );
    menu.addItem((item) =>
      item
        .setTitle(this.draft.locked ? t('card.unlockNote') : t('card.lockNote'))
        .setIcon(this.draft.locked ? 'lock-open' : 'lock')
        .onClick(async () => {
          const target = !this.draft.locked;
          if (await this.plugin.setNoteLocked(this.draft.id, target)) {
            this.draft.locked = target;
            if (target) this.applyLockedState();
          }
        }),
    );
    menu.addItem((item) =>
      item
        .setTitle(this.draft.privateNote ? t('card.removeFromPrivate') : t('card.moveToPrivate'))
        .setIcon(this.draft.privateNote ? 'lock-open' : 'lock')
        .onClick(async () => {
          if (this.draft.privateNote) {
            if (!(await this.plugin.requirePrivateUnlock())) return;
            await this.plugin.mutateNotes(
              [this.draft.id],
              (target) => {
                target.privateNote = false;
                target.labels = target.labels.filter(
                  (l) =>
                    l.toLocaleLowerCase() !== 'private' &&
                    l.toLocaleLowerCase() !== t('private.tag').toLocaleLowerCase(),
                );
              },
              { message: t('notice.removedFromPrivate'), undoable: true },
            );
          } else {
            const tag = t('private.tag');
            await this.plugin.mutateNotes(
              [this.draft.id],
              (target) => {
                target.privateNote = true;
                if (!target.labels.some((l) => l.toLocaleLowerCase() === tag.toLocaleLowerCase())) {
                  target.labels.push(tag);
                }
              },
              { message: t('notice.movedToPrivate'), undoable: true },
            );
          }
          const stored = this.plugin.noteById(this.draft.id);
          if (stored) {
            this.draft.privateNote = stored.privateNote;
            this.draft.labels = [...stored.labels];
            this.renderChips();
          }
        }),
    );
    menu.addItem((item) =>
      item
        .setTitle(t('card.downloadWord'))
        .setIcon('file-text')
        .onClick(async () => {
          if (await this.flushSave()) {
            const stored = this.plugin.noteById(this.draft.id) ?? this.draft;
            await this.plugin.exportNotesAsDocx([cloneNote(stored)]);
          }
        }),
    );
    menu.addItem((item) =>
      item
        .setTitle(t('card.downloadPdf'))
        .setIcon('file-text')
        .onClick(async () => {
          if (await this.flushSave()) {
            const stored = this.plugin.noteById(this.draft.id) ?? this.draft;
            await this.plugin.exportNotesByFormat([cloneNote(stored)], 'pdf');
          }
        }),
    );
    menu.addItem((item) =>
      item
        .setTitle(t('editor.downloadHtml'))
        .setIcon('file-code')
        .onClick(async () => {
          if (await this.flushSave()) {
            const stored = this.plugin.noteById(this.draft.id) ?? this.draft;
            await this.plugin.exportNotesByFormat([cloneNote(stored)], 'html');
          }
        }),
    );
    menu.addItem((item) =>
      item
        .setTitle(t('card.cardSizeMenu', { size: this.draft.cardSize ?? t('card.cardSizeAuto') }))
        .setIcon('expand')
        .onClick(() => {
          const order: Array<Note['cardSize'] | undefined> = [undefined, 's', 'm', 'l'];
          const next = order[(order.indexOf(this.draft.cardSize) + 1) % order.length];
          if (next) this.draft.cardSize = next;
          else delete this.draft.cardSize;
          this.scheduleSave(80);
          new Notice(t('editor.cardSizeNotice', { size: next ?? t('card.cardSizeAuto') }));
        }),
    );
    menu.addItem((item) =>
      item
        .setTitle(t('card.versionHistoryMenu'))
        .setIcon('history')
        .onClick(async () => {
          if (await this.flushSave()) {
            this.plugin.openVersionHistory(this.draft.id);
          }
        }),
    );
    if (
      this.existedBeforeOpen ||
      this.plugin.data.notes.some((note) => note.id === this.draft.id)
    ) {
      menu.addItem((item) =>
        item
          .setTitle(t('editor.makeCopy'))
          .setIcon('copy-plus')
          .onClick(() => void this.duplicateNote()),
      );
      menu.addSeparator();
      menu.addItem((item) =>
        item
          .setTitle(t('card.moveToTrash'))
          .setIcon('trash-2')
          .onClick(() => void this.trashNote()),
      );
    }
    const rect = anchor.getBoundingClientRect();
    menu.showAtPosition({ x: rect.right - 8, y: rect.bottom + 6 });
  }

  private async shareNote(): Promise<void> {
    this.collect();
    await this.plugin.shareNote(cloneNote(this.draft));
  }

  private async copyText(): Promise<void> {
    this.collect();
    const text = [this.draft.title, this.draft.text].filter(Boolean).join('\n\n');
    if (await copyTextToClipboard(text)) {
      new Notice(t('notice.noteCopied'));
    } else {
      new Notice(t('notice.copyFailed'));
    }
  }

  private async duplicateNote(): Promise<void> {
    if (!(await this.flushSave())) return;
    const id = this.draft.id;
    this.closedShell = true;
    super.close();
    await this.plugin.duplicateNote(id);
  }

  private async trashNote(): Promise<void> {
    if (!(await this.flushSave())) return;
    const id = this.draft.id;
    this.closedShell = true;
    super.close();
    await this.plugin.moveToTrash([id]);
  }

  private async toggleArchive(): Promise<void> {
    if (!(await this.flushSave())) return;
    const target = !this.draft.archived;
    this.draft.archived = target;
    this.updateArchiveButton();
    const stored = this.plugin.noteById(this.draft.id);
    if (stored) {
      await this.plugin.mutateNotes([stored.id], (note) => {
        note.archived = target;
      });
    }
    new Notice(target ? t('card.noteArchived') : t('card.noteUnarchived'));
    this.closedShell = true;
    super.close();
  }

  // ---------------------------------------------------------------------------
  // Body
  // ---------------------------------------------------------------------------

  private renderBody(): void {
    const scroll = this.editorEl.createDiv({ cls: 'mb-editor-scroll' });
    this.scrollEl = scroll;
    scroll.addEventListener(
      'scroll',
      () => {
        this.editorEl.toggleClass('is-scrolled', scroll.scrollTop > 8);
      },
      { passive: true },
    );

    // Like Google Keep, images lead the note: attachments live above the
    // title, with the first image shown large.
    this.attachmentHost = scroll.createDiv({ cls: 'mb-editor-attachments' });

    this.titleInput = scroll.createEl('textarea', {
      cls: 'mb-editor-title',
      attr: {
        rows: '1',
        placeholder: t('editor.titlePlaceholder'),
        'aria-label': t('editor.titleLabel'),
        autocomplete: 'off',
        spellcheck: 'true',
      },
    });
    this.titleInput.value = this.draft.title;
    this.autosizeTitle();
    this.titleInput.addEventListener('input', () => {
      this.autosizeTitle();
      this.scheduleSave();
    });
    this.titleInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        this.textInput.focus();
      }
    });

    // Workflow properties (Notion-style status/priority) under the title.
    const props = scroll.createDiv({ cls: 'mb-editor-properties' });
    props.createSpan({ cls: 'mb-editor-prop-label', text: t('db.status') });
    const statusSelect = props.createEl('select', {
      cls: 'mb-editor-prop-select mb-editor-prop-status',
      attr: { 'aria-label': t('db.status') },
    });
    for (const status of NOTE_STATUSES) {
      statusSelect.createEl('option', { attr: { value: status }, text: t(`status.${status}`) });
    }
    statusSelect.value = this.draft.status ?? 'inbox';
    statusSelect.addEventListener('change', () => {
      const value = statusSelect.value as NoteStatus;
      this.draft.status = value === 'inbox' ? undefined : value;
      this.scheduleSave();
    });
    props.createSpan({ cls: 'mb-editor-prop-label', text: t('db.priority') });
    const prioritySelect = props.createEl('select', {
      cls: 'mb-editor-prop-select mb-editor-prop-priority',
      attr: { 'aria-label': t('db.priority') },
    });
    ['none', 'low', 'medium', 'high'].forEach((name, index) => {
      prioritySelect.createEl('option', {
        attr: { value: String(index) },
        text: t(`priority.${name}`),
      });
    });
    prioritySelect.value = String(this.draft.priority ?? 0);
    prioritySelect.addEventListener('change', () => {
      const value = Number(prioritySelect.value);
      this.draft.priority = value === 0 ? undefined : value;
      this.scheduleSave();
    });

    this.textInput = scroll.createEl('textarea', {
      cls: 'mb-editor-text',
      attr: {
        rows: '1',
        placeholder: t('board.takeNote'),
        'aria-label': t('editor.textLabel'),
      },
    });
    this.textInput.value = this.draft.text;
    this.textInput.addEventListener('click', () => {
      this.lastRawCaret = this.textInput.selectionStart ?? 0;
    });
    this.textInput.addEventListener('keyup', () => {
      this.lastRawCaret = this.textInput.selectionStart ?? this.lastRawCaret;
    });
    this.textInput.addEventListener('input', () => {
      this.lastRawCaret = this.textInput.selectionStart ?? this.lastRawCaret;
      this.resizeTextarea();
      if (this.previewVisible) void this.renderPreview();
      this.scheduleSave();
      this.scheduleLinkPreviews();
      this.updateSlashMenu();
    });

    this.previewEl = scroll.createDiv({
      cls: 'mb-editor-preview markdown-rendered',
      attr: { tabindex: '-1', 'aria-label': t('editor.previewLabel') },
    });
    this.previewEl.addEventListener('click', (event) => {
      // Links keep their native behavior; everything else enters raw edit
      // near where the user clicked.
      if ((event.target as Element).closest('a')) return;
      const block = (event.target as Element).closest<HTMLElement>(
        'p, li, h1, h2, h3, h4, h5, h6, blockquote, pre, td, th',
      );
      let offset = this.lastRawCaret;
      const needle = block?.textContent?.trim().slice(0, 24);
      if (needle) {
        const at = this.textInput.value.indexOf(needle);
        if (at >= 0) offset = at;
      }
      this.setLivePreview(false, offset);
    });
    this.previewEl.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key.length === 1 || event.key === 'Backspace') {
        this.setLivePreview(false, this.lastRawCaret);
      }
    });

    this.liveBarEl = scroll.createDiv({ cls: 'mb-editor-livebar' });
    const liveEdit = this.liveBarEl.createEl('button', {
      cls: 'mb-editor-live-edit',
      attr: { type: 'button', title: t('editor.editNote') },
    });
    setIcon(liveEdit.createSpan({ cls: 'mb-editor-live-edit-icon' }), 'pencil');
    liveEdit.createSpan({ text: t('common.edit') });
    liveEdit.addEventListener('click', () => this.setLivePreview(false, this.lastRawCaret));

    this.checklistSection = scroll.createDiv({ cls: 'mb-editor-checklist-section' });
    const checklistHeading = this.checklistSection.createDiv({ cls: 'mb-editor-section-label' });
    checklistHeading.createSpan({ text: t('editor.checklist') });
    const checklistTools = checklistHeading.createDiv({ cls: 'mb-editor-section-tools' });
    iconButton(
      checklistTools,
      'plus',
      t('editor.addChecklistItem'),
      () => this.addChecklistItem(),
      'mb-mini-action',
    );
    this.checklistHost = this.checklistSection.createDiv({ cls: 'mb-editor-checklist' });

    this.chipHost = scroll.createDiv({ cls: 'mb-editor-chips' });
    this.linkPreviewHost = scroll.createDiv({
      cls: 'mb-link-previews mb-editor-link-previews is-empty',
    });
    this.linksHost = scroll.createDiv({ cls: 'mb-editor-links is-empty' });

    this.renderChecklist();
    this.renderAttachments();
    this.renderChips();
    this.renderLinkPreviewsFromDraft();
    this.renderLinks();
    this.metadataRef = this.app.metadataCache.on('changed', () => this.renderLinks());
    this.resizeTextarea();
  }

  /** Re-extracts external links (debounced) into bottom preview cards. */
  private scheduleLinkPreviews(): void {
    if (this.linkPreviewTimer !== null) window.clearTimeout(this.linkPreviewTimer);
    this.linkPreviewTimer = window.setTimeout(() => {
      this.linkPreviewTimer = null;
      this.renderLinkPreviewsFromDraft();
    }, 700);
  }

  /** Renders external-link previews below the checklist and chips. */
  private renderLinkPreviewsFromDraft(): void {
    if (!this.linkPreviewHost) return;
    const urls = extractUrls(this.textInput?.value ?? this.draft.text);
    renderLinkPreviews(this.linkPreviewHost, urls, {
      fetchMeta: this.plugin.data.settings.linkPreviewFetch,
    });
  }

  private resizeTextarea(): void {
    if (!this.textInput) return;
    // The sheet is the only scroller (Google Keep behavior). The textarea
    // grows to fit its full content — capping it created a second, hidden
    // inner scroller that trapped wheel/touch scrolling mid-note.
    this.textInput.style.removeProperty('height');
    const height = Math.max(this.textInput.scrollHeight, Platform.isMobile ? 132 : 108);
    this.textInput.setCssProps({ height: `${height}px` });
  }

  // ---------------------------------------------------------------------------
  // Slash commands: "/" at the start of a line opens this menu.
  // ---------------------------------------------------------------------------

  private slashCommands(): SlashCommand[] {
    return [
      {
        id: 'checklist',
        title: t('slash.checklist.title'),
        hint: t('slash.checklist.hint'),
        icon: 'list-checks',
        run: () => this.addChecklistItem(),
      },
      {
        id: 'table',
        title: t('slash.table.title'),
        hint: t('slash.table.hint'),
        icon: 'table',
        run: () => this.openInsertTable(),
      },
      {
        id: 'heading1',
        title: t('slash.heading1.title'),
        hint: t('slash.heading1.hint'),
        icon: 'heading-1',
        run: () => this.prefixLines('# '),
      },
      {
        id: 'heading2',
        title: t('slash.heading2.title'),
        hint: t('slash.heading2.hint'),
        icon: 'heading-2',
        run: () => this.prefixLines('## '),
      },
      {
        id: 'bullet',
        title: t('slash.bullet.title'),
        hint: t('slash.bullet.hint'),
        icon: 'list',
        run: () => this.prefixLines('- '),
      },
      {
        id: 'numbered',
        title: t('slash.numbered.title'),
        hint: t('slash.numbered.hint'),
        icon: 'list-ordered',
        run: () => this.prefixLines('1. '),
      },
      {
        id: 'quote',
        title: t('slash.quote.title'),
        hint: t('slash.quote.hint'),
        icon: 'quote',
        run: () => this.prefixLines('> '),
      },
      {
        id: 'divider',
        title: t('slash.divider.title'),
        hint: t('slash.divider.hint'),
        icon: 'minus',
        run: () => this.insertTextAtCursor('---'),
      },
      {
        id: 'date',
        title: t('slash.date.title'),
        hint: t('slash.date.hint'),
        icon: 'calendar',
        run: () =>
          this.insertTextAtCursor(
            formatDate(new Date(), {
              weekday: 'long',
              day: 'numeric',
              month: 'long',
              year: 'numeric',
            }),
          ),
      },
      {
        id: 'image',
        title: t('slash.image.title'),
        hint: t('slash.image.hint'),
        icon: 'image',
        run: () => this.chooseFiles('image/*'),
      },
      {
        id: 'file',
        title: t('slash.file.title'),
        hint: t('slash.file.hint'),
        icon: 'paperclip',
        run: () => this.chooseFiles(),
      },
      {
        id: 'drawing',
        title: t('slash.drawing.title'),
        hint: t('slash.drawing.hint'),
        icon: 'pencil',
        run: () => this.openDrawing(),
      },
      {
        id: 'audio',
        title: t('slash.audio.title'),
        hint: t('slash.audio.hint'),
        icon: 'mic',
        run: () => void this.toggleRecording(),
      },
      {
        id: 'spreadsheet',
        title: t('slash.spreadsheet.title'),
        hint: t('slash.spreadsheet.hint'),
        icon: 'file-spreadsheet',
        run: () => this.chooseSpreadsheet(),
      },
      {
        id: 'word',
        title: t('slash.word.title'),
        hint: t('slash.word.hint'),
        icon: 'file-text',
        run: () => this.chooseWordDocument(),
      },
      {
        id: 'reminder',
        title: t('slash.reminder.title'),
        hint: t('slash.reminder.hint'),
        icon: 'bell',
        run: () => this.openReminderPopover(this.formatButton),
      },
      {
        id: 'color',
        title: t('slash.color.title'),
        hint: t('slash.color.hint'),
        icon: 'palette',
        run: () => this.openColorPopover(this.formatButton),
      },
    ];
  }

  private updateSlashMenu(): void {
    const input = this.textInput;
    if (!input || this.previewVisible) {
      this.closeSlashMenu();
      return;
    }
    const caret = input.selectionStart ?? 0;
    if (input.selectionStart !== input.selectionEnd) {
      this.closeSlashMenu();
      return;
    }
    const before = input.value.slice(0, caret);
    const lineStart = before.lastIndexOf('\n') + 1;
    const match = /^\s*\/(\w*)$/.exec(before.slice(lineStart));
    if (!match) {
      this.closeSlashMenu();
      return;
    }
    const query = match[1].toLocaleLowerCase();
    const items = this.slashCommands().filter(
      (command) => command.title.toLocaleLowerCase().includes(query) || command.id.includes(query),
    );
    if (!items.length) {
      this.closeSlashMenu();
      return;
    }
    this.slashItems = items;
    this.slashRange = { start: lineStart, end: caret };
    this.slashActiveIndex = Math.min(this.slashActiveIndex, items.length - 1);
    this.renderSlashMenu();
  }

  private renderSlashMenu(): void {
    if (!this.slashMenuEl) {
      const pop = document.body.createDiv({ cls: 'mb-popover mb-slash-menu' });
      this.slashMenuEl = pop;
      const editorRect = this.editorEl.getBoundingClientRect();
      const barRect = this.editorEl.querySelector('.mb-editor-bar')?.getBoundingClientRect();
      pop.style.left = `${Math.max(8, editorRect.left + 16)}px`;
      const bottomOffset = Math.max(
        8,
        window.innerHeight - (barRect?.top ?? editorRect.bottom) + 8,
      );
      pop.style.bottom = `${bottomOffset}px`;
      const onPointerDown = (event: PointerEvent): void => {
        if (!pop.contains(event.target as Node) && event.target !== this.textInput) {
          this.closeSlashMenu();
        }
      };
      const onKeyDown = (event: KeyboardEvent): void => {
        if (document.activeElement !== this.textInput || !this.slashMenuEl) return;
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          event.stopImmediatePropagation();
          const delta = event.key === 'ArrowDown' ? 1 : -1;
          this.slashActiveIndex =
            (this.slashActiveIndex + delta + this.slashItems.length) % this.slashItems.length;
          this.renderSlashMenu();
        } else if (event.key === 'Enter') {
          event.preventDefault();
          event.stopImmediatePropagation();
          const command = this.slashItems[this.slashActiveIndex];
          if (command) this.applySlashCommand(command);
        } else if (event.key === 'Escape') {
          event.preventDefault();
          event.stopImmediatePropagation();
          this.closeSlashMenu();
        }
      };
      document.addEventListener('pointerdown', onPointerDown, true);
      document.addEventListener('keydown', onKeyDown, true);
      this.slashCleanup = () => {
        document.removeEventListener('pointerdown', onPointerDown, true);
        document.removeEventListener('keydown', onKeyDown, true);
        pop.remove();
      };
    }
    const pop = this.slashMenuEl;
    pop.empty();
    this.slashItems.forEach((command, index) => {
      const row = pop.createEl('button', {
        cls: `mb-slash-item ${index === this.slashActiveIndex ? 'is-active' : ''}`,
        attr: { type: 'button' },
      });
      const iconHost = row.createSpan({ cls: 'mb-slash-item-icon' });
      setIcon(iconHost, command.icon);
      const text = row.createSpan({ cls: 'mb-slash-item-text' });
      text.createSpan({ cls: 'mb-slash-item-title', text: command.title });
      text.createSpan({ cls: 'mb-slash-item-hint', text: command.hint });
      row.addEventListener('mousedown', (event) => {
        event.preventDefault();
        this.applySlashCommand(command);
      });
    });
    pop.querySelector('.mb-slash-item.is-active')?.scrollIntoView({ block: 'nearest' });
  }

  private applySlashCommand(command: SlashCommand): void {
    const { start, end } = this.slashRange;
    const input = this.textInput;
    this.closeSlashMenu();
    input.value = input.value.slice(0, start) + input.value.slice(end);
    input.focus({ preventScroll: true });
    try {
      input.setSelectionRange(start, start);
    } catch {
      // Some WebViews reject selection ranges while hidden; caret position is a nicety.
    }
    command.run();
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }

  private closeSlashMenu(): void {
    this.slashCleanup?.();
    this.slashCleanup = null;
    this.slashMenuEl = null;
    this.slashItems = [];
    this.slashActiveIndex = 0;
  }

  private togglePreview(): void {
    this.setLivePreview(!this.previewVisible, this.previewVisible ? this.lastRawCaret : undefined);
  }

  private setLivePreview(live: boolean, caretOffset?: number): void {
    if (this.readOnly && !live) return;
    this.previewVisible = live;
    this.textInput.toggleClass('is-hidden', live);
    this.previewEl.toggleClass('is-visible', live);
    this.liveBarEl?.toggleClass('is-visible', live);
    if (live) {
      void this.renderPreview();
      this.previewEl.focus({ preventScroll: true });
    } else {
      this.textInput.focus({ preventScroll: true });
      if (caretOffset !== undefined) {
        try {
          this.textInput.setSelectionRange(caretOffset, caretOffset);
        } catch {
          // Caret placement is best-effort in some WebViews; focus alone is fine.
        }
        const lines = this.textInput.value.slice(0, caretOffset).split('\n').length - 1;
        if (this.scrollEl) {
          this.scrollEl.scrollTop = Math.max(0, lines * 25 - 140);
        }
      }
    }
  }

  private async renderPreview(): Promise<void> {
    this.previewEl.empty();
    if (!this.textInput.value.trim()) {
      this.previewEl.createDiv({ cls: 'mb-muted-help', text: t('editor.nothingToPreview') });
      return;
    }
    await MarkdownRenderer.render(
      this.app,
      this.textInput.value,
      this.previewEl,
      '',
      this.markdownComponent,
    );
    // Live preview never shows raw URLs (see prettifyRenderedLinks).
    prettifyRenderedLinks(this.previewEl, true);
  }

  // ---------------------------------------------------------------------------
  // Links & backlinks (via Obsidian's metadata cache)
  // ---------------------------------------------------------------------------

  private renderLinks(): void {
    if (!this.linksHost) return;
    const host = this.linksHost;
    host.empty();
    const filePath = this.plugin.store.pathFor(this.draft);
    if (!filePath) {
      host.addClass('is-empty');
      return;
    }
    // Keep filenames carry a stable "(shortid)" suffix, so a wikilink
    // written by title — [[My note]] — does not resolve by path alone.
    // Resolve unresolved linkpaths through a title/stem index of notes.
    const pathByName = new Map<string, string>();
    for (const candidate of this.plugin.data.notes) {
      const candidatePath = this.plugin.store.pathFor(candidate);
      if (!candidatePath) continue;
      const stem = candidatePath.split('/').pop()?.replace(/\.md$/i, '') ?? candidatePath;
      const bare = stem.replace(/\s+\([a-z0-9-]{4,}\)$/i, '');
      pathByName.set(candidatePath, candidatePath);
      pathByName.set(stem, candidatePath);
      pathByName.set(bare, candidatePath);
      if (candidate.title) pathByName.set(candidate.title, candidatePath);
    }
    const resolveName = (linkpath: string): string | undefined =>
      pathByName.get(linkpath) ?? pathByName.get(linkpath.replace(/\.md$/i, ''));

    const outgoing = new Set<string>();
    const resolved = this.app.metadataCache.resolvedLinks[filePath] ?? {};
    for (const target of Object.keys(resolved)) {
      if (target !== filePath) outgoing.add(target);
    }
    const unresolved = this.app.metadataCache.unresolvedLinks;
    for (const target of Object.keys(unresolved[filePath] ?? {})) {
      const resolvedPath = resolveName(target);
      if (resolvedPath && resolvedPath !== filePath) outgoing.add(resolvedPath);
    }

    const backlinks = new Set<string>();
    for (const [source, targets] of Object.entries(this.app.metadataCache.resolvedLinks)) {
      if (source !== filePath && Object.prototype.hasOwnProperty.call(targets, filePath)) {
        backlinks.add(source);
      }
    }
    for (const [source, targets] of Object.entries(unresolved)) {
      if (source === filePath) continue;
      for (const target of Object.keys(targets)) {
        if (resolveName(target) === filePath) {
          backlinks.add(source);
          break;
        }
      }
    }

    const renderRow = (label: string, paths: Set<string>): void => {
      if (!paths.size) return;
      const row = host.createDiv({ cls: 'mb-editor-links-row' });
      row.createSpan({ cls: 'mb-editor-links-label', text: label });
      for (const path of [...paths].slice(0, 12)) {
        const name = (path.split('/').pop()?.replace(/\.md$/i, '') ?? path).replace(
          /\s+\([a-z0-9-]{4,}\)$/i,
          '',
        );
        const chip = row.createEl('button', {
          cls: 'mb-chip mb-link-chip',
          attr: { type: 'button', title: path },
        });
        setIcon(chip.createSpan({ cls: 'mb-chip-icon' }), 'link-2');
        chip.createSpan({ text: name, cls: 'mb-chip-text' });
        chip.addEventListener('click', (event) => {
          event.stopPropagation();
          this.openLinkedPath(path);
        });
      }
      if (paths.size > 12) {
        row.createSpan({ cls: 'mb-editor-links-more', text: `+${paths.size - 12} more` });
      }
    };
    renderRow('Links to', outgoing);
    renderRow('Linked from', backlinks);
    host.toggleClass('is-empty', !outgoing.size && !backlinks.size);
  }

  private openLinkedPath(path: string): void {
    const target = this.plugin.data.notes.find((note) => this.plugin.store.pathFor(note) === path);
    if (target) this.plugin.openEditor(cloneNote(target));
    else void this.app.workspace.openLinkText(path, '', true);
  }

  // ---------------------------------------------------------------------------
  // Chips
  // ---------------------------------------------------------------------------

  private renderChips(): void {
    if (!this.chipHost) return;
    this.chipHost.empty();
    this.reminderChip = null;

    for (const label of this.selectedLabels) {
      const chip = this.chipHost.createEl('button', {
        cls: 'mb-chip',
        attr: {
          type: 'button',
          'aria-label': `Remove label ${label}`,
          title: `Remove label ${label}`,
        },
      });
      setIcon(chip.createSpan({ cls: 'mb-chip-icon' }), 'tag');
      chip.createSpan({ text: label, cls: 'mb-chip-text' });
      setIcon(chip.createSpan({ cls: 'mb-chip-icon mb-chip-close' }), 'x');
      chip.addEventListener('click', () => {
        this.selectedLabels = this.selectedLabels.filter((entry) => entry !== label);
        this.renderChips();
        this.scheduleSave();
      });
    }

    if (this.draft.reminderAt || this.draft.reminderFollowUpAt) {
      const when = this.draft.reminderAt
        ? friendlyDate(this.draft.reminderAt)
        : friendlyDate(this.draft.reminderFollowUpAt);
      const chip = this.chipHost.createEl('button', {
        cls: 'mb-chip mb-chip-reminder',
        attr: {
          type: 'button',
          'aria-label': t('editor.reminderChipLabel', { when }),
          title: t('editor.editReminder'),
        },
      });
      setIcon(chip.createSpan({ cls: 'mb-chip-icon' }), 'bell');
      chip.createSpan({ text: when, cls: 'mb-chip-text' });
      chip.addEventListener('click', (event) => {
        event.stopPropagation();
        this.openReminderPopover(chip);
      });
      this.reminderChip = chip;
    }

    if (this.chipHost.childElementCount === 0) {
      this.chipHost.addClass('is-empty');
    } else {
      this.chipHost.removeClass('is-empty');
    }
  }

  // ---------------------------------------------------------------------------
  // Bottom toolbar
  // ---------------------------------------------------------------------------

  private renderToolbar(): void {
    const bar = this.editorEl.createDiv({ cls: 'mb-editor-bar' });
    const left = bar.createDiv({ cls: 'mb-editor-bar-group' });

    const add = iconButton(left, 'plus', t('editor.addToNote'), () => undefined, 'mb-editor-tool');
    add.addEventListener('click', () => this.openAddPopover(add));

    const color = iconButton(
      left,
      'palette',
      t('editor.backgroundColor'),
      () => undefined,
      'mb-editor-tool',
    );
    color.addEventListener('click', () => this.openColorPopover(color));

    const reminder = iconButton(
      left,
      'bell',
      t('editor.addReminder'),
      () => undefined,
      'mb-editor-tool',
    );
    reminder.addEventListener('click', () => this.openReminderPopover(reminder));
    reminder.toggleClass('is-active', !!this.draft.reminderAt);

    const labels = iconButton(
      left,
      'tag',
      t('editor.addLabels'),
      () => undefined,
      'mb-editor-tool',
    );
    labels.addEventListener('click', () => this.openLabels());

    this.formatButton = iconButton(
      left,
      'type',
      t('editor.textFormatting'),
      () => undefined,
      'mb-editor-tool',
    );
    this.formatButton.addEventListener('click', () => this.openFormatPopover(this.formatButton));

    const right = bar.createDiv({ cls: 'mb-editor-bar-group mb-editor-bar-end' });
    const done = right.createEl('button', {
      cls: 'mb-editor-done',
      text: t('common.done'),
      attr: { type: 'button' },
    });
    done.addEventListener('click', () => this.close());
  }

  private openAddPopover(anchor: HTMLElement): void {
    this.openPopover(anchor, (pop) => {
      pop.addClass('mb-popover-add');
      const item = (icon: string, title: string, detail: string, callback: () => void): void => {
        const row = pop.createEl('button', {
          cls: 'mb-popover-row',
          attr: { type: 'button' },
        });
        const iconHost = row.createSpan({ cls: 'mb-popover-row-icon' });
        setIcon(iconHost, icon);
        const text = row.createSpan({ cls: 'mb-popover-row-text' });
        text.createSpan({ cls: 'mb-popover-row-title', text: title });
        text.createSpan({ cls: 'mb-popover-row-detail', text: detail });
        row.addEventListener('click', () => {
          this.closePopover();
          callback();
        });
      };
      item('list-checks', 'Checklist', 'Add tickable items', () => this.addChecklistItem());
      item('image', 'Image', 'Upload photos', () => this.chooseFiles('image/*'));
      item('paperclip', t('slash.file.title'), t('slash.file.hint'), () => this.chooseFiles());
      item('table', t('slash.table.title'), t('slash.table.hint'), () => this.openInsertTable());
      item('file-spreadsheet', t('slash.spreadsheet.title'), t('slash.spreadsheet.hint'), () =>
        this.chooseSpreadsheet(),
      );
      item('file-text', t('slash.word.title'), t('slash.word.hint'), () =>
        this.chooseWordDocument(),
      );
      item('pencil', t('slash.drawing.title'), t('slash.drawing.hint'), () => this.openDrawing());
      this.recordButton = null;
      item('mic', t('slash.audio.title'), t('slash.audio.hint'), () => {
        const button = anchor.createEl('button');
        this.recordButton = button;
        void this.toggleRecording();
      });
    });
  }

  private openColorPopover(anchor: HTMLElement): void {
    this.openPopover(anchor, (pop) => {
      pop.addClass('mb-popover-color');
      pop.createDiv({ cls: 'mb-popover-title', text: t('editor.background') });
      const grid = pop.createDiv({ cls: 'mb-color-grid' });
      for (const color of COLORS) {
        const swatch = grid.createEl('button', {
          cls: `mb-color-swatch mb-color-${color} ${this.draft.color === color ? 'is-active' : ''}`,
          attr: {
            type: 'button',
            'aria-label': color === 'default' ? 'Default color' : `${color} color`,
            title: color === 'default' ? 'Default' : color,
          },
        });
        swatch.addEventListener('click', () => {
          this.draft.color = color;
          this.applyColor();
          this.closePopover();
          this.scheduleSave();
        });
      }
    });
  }

  private openReminderPopover(anchor: HTMLElement): void {
    this.openPopover(anchor, (pop) => {
      pop.addClass('mb-popover-reminder');
      pop.createDiv({ cls: 'mb-popover-title', text: t('editor.remindMe') });

      const quick = pop.createDiv({ cls: 'mb-reminder-quick' });
      const options: Array<[string, Date]> = [
        [t('editor.reminderLaterToday'), tonightAt(20)],
        [t('date.tomorrow'), tomorrowAt(8)],
        [t('editor.reminderNextWeek'), new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)],
      ];
      for (const [label, date] of options) {
        const chip = quick.createEl('button', {
          cls: 'mb-quick-chip',
          text: label,
          attr: { type: 'button' },
        });
        chip.addEventListener('click', () => {
          this.applyReminder(date.toISOString(), this.repeatValue(pop));
          this.closePopover();
        });
      }

      const row = pop.createDiv({ cls: 'mb-reminder-fields' });
      const dateInput = row.createEl('input', {
        attr: { type: 'datetime-local', 'aria-label': t('editor.reminderDateTime') },
      });
      dateInput.value = localDateTimeValue(this.draft.reminderAt);

      const repeat = row.createEl('select', {
        cls: 'mb-repeat-select',
        attr: { 'aria-label': t('editor.repeatReminder') },
      });
      const repeatLabels: Record<string, string> = {
        none: t('editor.repeatNone'),
        daily: t('reminder.repeat.daily'),
        weekly: t('reminder.repeat.weekly'),
        monthly: t('reminder.repeat.monthly'),
        yearly: t('reminder.repeat.yearly'),
      };
      for (const value of REPEATS) {
        repeat.createEl('option', { attr: { value }, text: repeatLabels[value] });
      }
      repeat.value = this.draft.reminderAt ? this.draft.reminderRepeat : 'none';
      repeat.dataset.value = repeat.value;

      dateInput.addEventListener('change', () => {
        if (!dateInput.value) return;
        this.applyReminder(
          new Date(dateInput.value).toISOString(),
          repeat.value as Note['reminderRepeat'],
        );
      });
      repeat.addEventListener('change', () => {
        repeat.dataset.value = repeat.value;
        if (dateInput.value) {
          this.applyReminder(
            new Date(dateInput.value).toISOString(),
            repeat.value as Note['reminderRepeat'],
          );
        }
      });

      const actions = pop.createDiv({ cls: 'mb-popover-actions' });
      const clear = actions.createEl('button', {
        cls: 'mb-text-button',
        text: t('editor.removeReminder'),
        attr: { type: 'button' },
      });
      clear.addEventListener('click', () => {
        this.applyReminder(undefined, 'none');
        this.closePopover();
      });
      const save = actions.createEl('button', {
        cls: 'mb-popover-done',
        text: t('common.done'),
        attr: { type: 'button' },
      });
      save.addEventListener('click', () => {
        if (dateInput.value) {
          this.applyReminder(
            new Date(dateInput.value).toISOString(),
            repeat.value as Note['reminderRepeat'],
          );
        }
        this.closePopover();
      });
    });
  }

  private repeatValue(pop: HTMLElement): Note['reminderRepeat'] {
    const select = pop.querySelector<HTMLSelectElement>('select.mb-repeat-select');
    const value = (select?.dataset.value ?? select?.value ?? 'none') as Note['reminderRepeat'];
    return REPEATS.includes(value) ? value : 'none';
  }

  private applyReminder(at: string | undefined, repeat: Note['reminderRepeat']): void {
    this.draft.reminderAt = at;
    this.draft.reminderRepeat = at ? repeat : 'none';
    const anchor = at ? new Date(at) : undefined;
    const valid = anchor && Number.isFinite(anchor.getTime()) ? anchor : undefined;
    this.draft.reminderAnchorDay = valid?.getDate();
    this.draft.reminderAnchorMonth = valid?.getMonth();
    this.draft.reminderNotified = false;
    this.draft.reminderFollowUpAt = undefined;
    this.draft.reminderFollowUpNotified = false;
    this.renderChips();
    this.scheduleSave();
  }

  private openLabels(): void {
    new LabelPickerModal(
      this.app,
      this.plugin.data.labels,
      this.selectedLabels,
      (chosen) => {
        this.selectedLabels = chosen;
        this.renderChips();
        this.scheduleSave();
      },
      this.plugin,
    ).open();
  }

  private openFormatPopover(anchor: HTMLElement): void {
    this.openPopover(anchor, (pop) => {
      pop.addClass('mb-popover-format');
      if (this.previewVisible) this.togglePreview();
      const row = pop.createDiv({ cls: 'mb-format-row' });
      const format = (icon: string, label: string, callback: () => void): void => {
        const button = iconButton(row, icon, label, () => {
          callback();
          this.closePopover();
        });
        button.addClass('mb-format-button');
      };
      format('bold', t('format.bold'), () => this.wrapSelection('**', '**', t('format.boldText')));
      format('italic', t('format.italic'), () =>
        this.wrapSelection('*', '*', t('format.italicText')),
      );
      format('underline', t('format.underline'), () =>
        this.wrapSelection('<u>', '</u>', t('format.genericText')),
      );
      format('strikethrough', t('format.strikethrough'), () =>
        this.wrapSelection('~~', '~~', t('format.genericText')),
      );
      format('highlighter', t('format.highlight'), () =>
        this.wrapSelection('==', '==', t('format.highlightText')),
      );
      format('remove-formatting', t('format.removeFormatting'), () => this.clearFormatting());
      const more = iconButton(row, 'ellipsis', t('format.allTools'), () => {
        this.closePopover();
        this.openFullToolbar(this.formatButton);
      });
      more.addClass('mb-format-button');
      if (!more.querySelector('svg')) more.createSpan({ text: '•••' });

      const row2 = pop.createDiv({ cls: 'mb-format-row' });
      const format2 = (icon: string, label: string, callback: () => void): void => {
        const button = iconButton(row2, icon, label, () => {
          callback();
          this.closePopover();
        });
        button.addClass('mb-format-button');
      };
      format2('heading-1', t('slash.heading1.title'), () => this.prefixLines('# '));
      format2('heading-2', t('slash.heading2.title'), () => this.prefixLines('## '));
      format2('list', t('slash.bullet.title'), () => this.prefixLines('- '));
      format2('list-ordered', t('slash.numbered.title'), () => this.prefixLines('1. '));
      format2('quote', t('slash.quote.title'), () => this.prefixLines('> '));
      format2('code', t('format.inlineCode'), () =>
        this.wrapSelection('`', '`', t('format.codeText')),
      );
      format2('link', t('format.link'), () => this.insertLink());
    });
  }

  /** Strips inline formatting from the selection (or the current line). */
  private clearFormatting(): void {
    const input = this.textInput;
    let start = input.selectionStart ?? 0;
    let end = input.selectionEnd ?? start;
    if (start === end) {
      start = input.value.lastIndexOf('\n', start - 1) + 1;
      const nl = input.value.indexOf('\n', end);
      end = nl < 0 ? input.value.length : nl;
    }
    const original = input.value.slice(start, end);
    const cleaned = original
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/<u>([\s\S]*?)<\/u>/gi, '$1')
      .replace(/(\*\*|__)([\s\S]*?)\1/g, '$2')
      .replace(/~~([\s\S]*?)~~/g, '$1')
      .replace(/==([\s\S]*?)==/g, '$1')
      .replace(/\*([^\s*][^*]*)\*/g, '$1')
      .replace(/`+([^`]*)`+/g, '$1');
    if (cleaned === original) return;
    input.value = input.value.slice(0, start) + cleaned + input.value.slice(end);
    input.setSelectionRange(start, start + cleaned.length);
    input.focus();
    input.dispatchEvent(new Event('input'));
  }

  /** Wraps the selected lines (or the current line) in a fenced code block. */
  private insertCodeBlock(): void {
    const input = this.textInput;
    const start = input.selectionStart ?? 0;
    const end = input.selectionEnd ?? start;
    const from = input.value.lastIndexOf('\n', start - 1) + 1;
    const nl = input.value.indexOf('\n', end);
    const to = nl < 0 ? input.value.length : nl;
    const block = input.value.slice(from, to);
    const fenced = '```\n' + block + '\n```';
    input.value = input.value.slice(0, from) + fenced + input.value.slice(to);
    input.setSelectionRange(from + 4, from + 4 + block.length);
    input.focus();
    input.dispatchEvent(new Event('input'));
  }

  /** Full toolbar popover: every text, block, insert and note action, labeled. */
  private openFullToolbar(anchor: HTMLElement): void {
    this.openPopover(anchor, (pop) => {
      pop.addClass('mb-full-toolbar');
      const section = (title: string): void => {
        pop.createDiv({ cls: 'mb-popover-section', text: title });
      };
      const item = (icon: string, title: string, detail: string, callback: () => void): void => {
        const row = pop.createEl('button', { cls: 'mb-popover-row', attr: { type: 'button' } });
        const iconHost = row.createSpan({ cls: 'mb-popover-row-icon' });
        setIcon(iconHost, icon);
        const text = row.createSpan({ cls: 'mb-popover-row-text' });
        text.createSpan({ cls: 'mb-popover-row-title', text: title });
        text.createSpan({ cls: 'mb-popover-row-detail', text: detail });
        row.addEventListener('click', () => {
          this.closePopover();
          callback();
        });
      };
      section(t('toolbar.sectionTextStyle'));
      item('bold', t('format.bold'), t('toolbar.strongText'), () =>
        this.wrapSelection('**', '**', 'bold text'),
      );
      item('italic', t('format.italic'), t('toolbar.emphasizedText'), () =>
        this.wrapSelection('*', '*', 'italic text'),
      );
      item('underline', t('format.underline'), t('toolbar.underlinedText'), () =>
        this.wrapSelection('<u>', '</u>', 'text'),
      );
      item('strikethrough', t('format.strikethrough'), t('toolbar.crossedOutText'), () =>
        this.wrapSelection('~~', '~~', 'text'),
      );
      item('highlighter', t('format.highlight'), t('toolbar.markedText'), () =>
        this.wrapSelection('==', '==', 'highlight'),
      );
      item('code', t('format.inlineCode'), t('toolbar.codeSpan'), () =>
        this.wrapSelection('`', '`', 'code'),
      );
      item('file-code', t('toolbar.codeBlock'), t('toolbar.fencedCodeBlock'), () =>
        this.insertCodeBlock(),
      );
      item(
        'remove-formatting',
        t('format.removeFormatting'),
        t('toolbar.clearInlineFormatting'),
        () => this.clearFormatting(),
      );
      section(t('toolbar.sectionBlocks'));
      item('heading-1', t('slash.heading1.title'), t('slash.heading1.hint'), () =>
        this.prefixLines('# '),
      );
      item('heading-2', t('slash.heading2.title'), t('slash.heading2.hint'), () =>
        this.prefixLines('## '),
      );
      item('list-checks', t('slash.checklist.title'), t('slash.checklist.hint'), () =>
        this.addChecklistItem(),
      );
      item('list', t('slash.bullet.title'), t('slash.bullet.hint'), () => this.prefixLines('- '));
      item('list-ordered', t('slash.numbered.title'), t('slash.numbered.hint'), () =>
        this.prefixLines('1. '),
      );
      item('quote', t('slash.quote.title'), t('slash.quote.hint'), () => this.prefixLines('> '));
      item('minus', t('slash.divider.title'), t('slash.divider.hint'), () =>
        this.insertTextAtCursor('---'),
      );
      item('calendar', t('slash.date.title'), t('slash.date.hint'), () =>
        this.insertTextAtCursor(
          new Date().toLocaleDateString(undefined, {
            weekday: 'long',
            day: 'numeric',
            month: 'long',
            year: 'numeric',
          }),
        ),
      );
      section(t('toolbar.sectionInsert'));
      item('link', t('format.link'), t('toolbar.insertWebLink'), () => this.insertLink());
      item('table', t('slash.table.title'), t('slash.table.hint'), () => this.openInsertTable());
      item('image', t('slash.image.title'), t('slash.image.hint'), () =>
        this.chooseFiles('image/*'),
      );
      item('paperclip', t('slash.file.title'), t('slash.file.hint'), () => this.chooseFiles());
      item('pencil', t('slash.drawing.title'), t('slash.drawing.hint'), () => this.openDrawing());
      item('mic', t('slash.audio.title'), t('slash.audio.hint'), () => {
        this.recordButton = document.body.createEl('button');
        void this.toggleRecording();
      });
      item('file-spreadsheet', t('slash.spreadsheet.title'), t('slash.spreadsheet.hint'), () =>
        this.chooseSpreadsheet(),
      );
      item('file-text', t('slash.word.title'), t('slash.word.hint'), () =>
        this.chooseWordDocument(),
      );
      section(t('toolbar.sectionNote'));
      item('bell', t('slash.reminder.title'), t('slash.reminder.hint'), () =>
        this.openReminderPopover(this.formatButton),
      );
      item('palette', t('editor.backgroundColor'), t('toolbar.changeNoteColor'), () =>
        this.openColorPopover(this.formatButton),
      );
      item('tag', t('toolbar.labels'), t('toolbar.addRemoveLabels'), () => this.openLabels());
    });
  }

  // ---------------------------------------------------------------------------
  // Popover plumbing
  // ---------------------------------------------------------------------------

  private openPopover(anchor: HTMLElement, build: (pop: HTMLElement) => void): void {
    if (this.popover) {
      this.closePopover();
      return;
    }
    const pop = document.body.createDiv({ cls: 'mb-popover' });
    build(pop);
    this.popover = pop;

    const mobile = window.innerWidth < 640;
    if (mobile) {
      pop.addClass('is-sheet');
    } else {
      window.requestAnimationFrame(() => {
        if (!this.popover) return;
        const rect = anchor.getBoundingClientRect();
        const size = pop.getBoundingClientRect();
        let left = rect.left + rect.width / 2 - size.width / 2;
        left = Math.max(12, Math.min(window.innerWidth - size.width - 12, left));
        let top = rect.top - size.height - 10;
        if (top < 12) top = rect.bottom + 10;
        pop.style.left = `${left}px`;
        pop.style.top = `${Math.min(top, window.innerHeight - size.height - 12)}px`;
      });
    }

    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as Node;
      if (pop.contains(target) || anchor.contains(target)) return;
      this.closePopover();
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        this.closePopover();
      }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    this.popoverCleanup = () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }

  private closePopover(): void {
    this.popoverCleanup?.();
    this.popoverCleanup = null;
    this.popover?.remove();
    this.popover = null;
  }

  // ---------------------------------------------------------------------------
  // Tables & spreadsheets
  // ---------------------------------------------------------------------------

  private openInsertTable(): void {
    new InsertTableModal(this.app, (cols, rows, hasHeader) => {
      this.insertTextAtCursor(emptyMarkdownTable(cols, rows, hasHeader));
    }).open();
  }

  private chooseSpreadsheet(): void {
    const input = createEl('input');
    input.type = 'file';
    input.accept = '.csv,.tsv,.xlsx,.xls';
    input.addEventListener('change', () => {
      const file = input.files?.[0];
      if (!file) return;
      void this.plugin.openSpreadsheetImport(file, {
        allowAppend: true,
        onChoice: async (chosenFile, choice) => {
          if (choice.mode === 'append-table') {
            const markdown = sheetToNoteMarkdown(choice.sheet, {
              hasHeader: choice.hasHeader,
              sourceName: chosenFile.name,
            }).markdown;
            this.insertTextAtCursor(markdown);
            this.pendingFiles.push(chosenFile);
            this.renderAttachments();
            this.scheduleSave(80);
            return;
          }
          // Creating fresh notes: save and close this editor first.
          if (!(await this.flushSave())) return;
          this.closedShell = true;
          super.close();
          await this.plugin.applySpreadsheetChoice(chosenFile, choice);
        },
      });
    });
    input.click();
  }

  private chooseWordDocument(): void {
    const input = createEl('input');
    input.type = 'file';
    input.accept = '.docx';
    input.addEventListener('change', () => {
      const file = input.files?.[0];
      if (!file) return;
      void (async () => {
        try {
          const parsed = await parseDocx(await readArchiveFileBytes(file));
          this.insertTextAtCursor(parsed.markdown);
          this.pendingFiles.push(file);
          this.renderAttachments();
          this.scheduleSave(80);
        } catch (error) {
          console.error('My Board could not read that Word document', error);
          new Notice(
            t('notice.wordReadFailed', {
              error: error instanceof Error ? error.message : String(error),
            }),
          );
        }
      })();
    });
    input.click();
  }

  private insertTextAtCursor(text: string): void {
    if (this.previewVisible) this.togglePreview();
    const input = this.textInput;
    const start = input.selectionStart ?? input.value.length;
    const end = input.selectionEnd ?? start;
    const before = input.value.slice(0, start);
    const after = input.value.slice(end);
    const prefix =
      before && !before.endsWith('\n') ? '\n\n' : before && !before.endsWith('\n\n') ? '\n' : '';
    const suffix =
      after && !after.startsWith('\n')
        ? '\n\n'
        : after && !after.startsWith('\n\n') && after
          ? '\n'
          : '';
    const inserted = `${prefix}${text.trim()}${suffix}`;
    input.value = `${before}${inserted}${after}`;
    const caret = before.length + prefix.length + text.trim().length;
    input.focus({ preventScroll: true });
    try {
      input.setSelectionRange(caret, caret);
    } catch {
      // Some WebViews reject selection ranges on hidden inputs; focus alone is fine.
    }
    input.dispatchEvent(new Event('input', { bubbles: true }));
    // Keep the insertion visible in the sheet's own scroller.
    window.setTimeout(() => {
      this.scrollEl?.querySelector('.mb-editor-text')?.scrollIntoView({ block: 'nearest' });
    }, 30);
  }

  // ---------------------------------------------------------------------------
  // Checklist
  // ---------------------------------------------------------------------------

  private addChecklistItem(afterId?: string): void {
    const item: ChecklistItem = { id: makeId(), text: '', checked: false, indent: 0 };
    if (afterId) {
      const index = this.draft.checklist.findIndex((entry) => entry.id === afterId);
      this.draft.checklist.splice(index + 1, 0, item);
    } else if (this.plugin.data.settings.newChecklistItemsAtBottom) {
      this.draft.checklist.push(item);
    } else {
      this.draft.checklist.unshift(item);
    }
    this.renderChecklist();
    this.scheduleSave();
    this.focusChecklistItem(item.id);
  }

  private renderChecklist(): void {
    if (!this.checklistHost) return;
    this.checklistHost.empty();
    const hasItems = this.draft.checklist.length > 0;
    this.checklistSection.toggleClass('is-empty', !hasItems);
    if (!hasItems) return;

    this.draft.checklist.forEach((item, index) => {
      const row = this.checklistHost.createDiv({
        cls: `mb-editor-check-row ${item.checked ? 'is-checked' : ''}`,
        attr: { 'data-item-id': item.id, 'aria-posinset': String(index + 1) },
      });

      const drag = row.createEl('button', {
        cls: 'mb-check-drag',
        attr: {
          type: 'button',
          'aria-label': t('editor.reorderItem'),
          title: t('editor.dragToReorder'),
        },
      });
      setIcon(drag, 'grip-vertical');
      this.attachChecklistReorder(drag, row, item.id);

      const check = row.createEl('input', {
        attr: { type: 'checkbox', 'aria-label': t('editor.checklistItemComplete') },
      });
      check.checked = item.checked;
      check.disabled = this.readOnly;
      check.addEventListener('change', () => {
        item.checked = check.checked;
        if (item.checked && this.plugin.data.settings.moveCheckedToBottom) {
          this.draft.checklist = this.draft.checklist.filter((entry) => entry.id !== item.id);
          this.draft.checklist.push(item);
          this.renderChecklist();
          this.focusChecklistItem(item.id);
        } else {
          row.toggleClass('is-checked', item.checked);
        }
        this.scheduleSave();
      });

      const input = row.createEl('input', {
        cls: 'mb-check-input',
        attr: {
          type: 'text',
          placeholder: t('editor.listItemPlaceholder'),
          'aria-label': t('editor.checklistItem'),
        },
      });
      input.value = item.text;
      input.disabled = this.readOnly;
      input.style.paddingLeft = `${4 + item.indent * 14}px`;
      input.addEventListener('input', () => this.scheduleSave());
      input.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          item.text = input.value;
          this.addChecklistItem(item.id);
        } else if (event.key === 'Backspace' && !input.value && this.draft.checklist.length > 1) {
          event.preventDefault();
          const at = this.draft.checklist.findIndex((entry) => entry.id === item.id);
          this.draft.checklist = this.draft.checklist.filter((entry) => entry.id !== item.id);
          this.renderChecklist();
          this.scheduleSave();
          const previous = this.draft.checklist[Math.max(0, at - 1)];
          if (previous) this.focusChecklistItem(previous.id);
        } else if (event.key === 'Tab') {
          event.preventDefault();
          item.indent = Math.max(
            0,
            Math.min(MAX_CHECKLIST_INDENT, item.indent + (event.shiftKey ? -1 : 1)),
          );
          input.style.paddingLeft = `${4 + item.indent * 14}px`;
          this.scheduleSave();
        }
      });
      input.addEventListener('blur', () => {
        item.text = input.value;
      });

      const tools = row.createDiv({ cls: 'mb-check-tools' });
      iconButton(
        tools,
        'indent-decrease',
        'Outdent item',
        () => {
          if (item.indent <= 0) return;
          item.indent -= 1;
          this.renderChecklist();
          this.scheduleSave();
          this.focusChecklistItem(item.id);
        },
        'mb-mini-action',
      );
      iconButton(
        tools,
        'indent-increase',
        'Indent item',
        () => {
          if (index === 0) return;
          item.indent = Math.min(MAX_CHECKLIST_INDENT, item.indent + 1);
          this.renderChecklist();
          this.scheduleSave();
          this.focusChecklistItem(item.id);
        },
        'mb-mini-action',
      );
      iconButton(
        tools,
        'x',
        'Remove item',
        () => {
          this.draft.checklist = this.draft.checklist.filter((entry) => entry.id !== item.id);
          this.renderChecklist();
          this.scheduleSave();
        },
        'mb-mini-action',
      );
    });
  }

  private focusChecklistItem(itemId: string): void {
    window.setTimeout(() => {
      this.checklistHost
        .querySelector<HTMLInputElement>(
          `[data-item-id="${CSS.escape(itemId)}"] input.mb-check-input`,
        )
        ?.focus();
    }, 0);
  }

  private moveDraftItemTo(itemId: string, targetId: string, before: boolean): void {
    if (itemId === targetId) return;
    const sourceIndex = this.draft.checklist.findIndex((item) => item.id === itemId);
    const targetIndex = this.draft.checklist.findIndex((item) => item.id === targetId);
    if (sourceIndex < 0 || targetIndex < 0) return;
    const [item] = this.draft.checklist.splice(sourceIndex, 1);
    const adjustedTarget = this.draft.checklist.findIndex((entry) => entry.id === targetId);
    this.draft.checklist.splice(adjustedTarget + (before ? 0 : 1), 0, item);
    this.renderChecklist();
    this.scheduleSave();
    this.focusChecklistItem(itemId);
  }

  private attachChecklistReorder(handle: HTMLElement, row: HTMLElement, itemId: string): void {
    let active = false;
    let pointerId = -1;
    let targetId: string | null = null;
    let before = true;
    let longPress: number | null = null;
    let originX = 0;
    let originY = 0;
    const clear = () => {
      this.checklistHost
        .querySelectorAll('.mb-check-drop-before,.mb-check-drop-after')
        .forEach((node) => node.classList.remove('mb-check-drop-before', 'mb-check-drop-after'));
    };
    handle.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      pointerId = event.pointerId;
      originX = event.clientX;
      originY = event.clientY;
      try {
        handle.setPointerCapture(pointerId);
      } catch {
        // setPointerCapture is unsupported in older Android WebViews.
      }
      if (event.pointerType === 'touch') {
        longPress = window.setTimeout(() => {
          active = true;
          row.addClass('is-check-dragging');
        }, 220);
      } else {
        active = true;
        row.addClass('is-check-dragging');
      }
    });
    handle.addEventListener('pointermove', (event) => {
      if (event.pointerId !== pointerId) return;
      if (active) {
        event.preventDefault();
        const hovered = document
          .elementFromPoint(event.clientX, event.clientY)
          ?.closest<HTMLElement>('.mb-editor-check-row');
        clear();
        targetId = null;
        if (hovered && hovered !== row && hovered.dataset.itemId) {
          const rect = hovered.getBoundingClientRect();
          before = event.clientY < rect.top + rect.height / 2;
          hovered.addClass(before ? 'mb-check-drop-before' : 'mb-check-drop-after');
          targetId = hovered.dataset.itemId;
        }
      } else if (
        event.pointerType === 'touch' &&
        Math.abs(event.clientX - originX) + Math.abs(event.clientY - originY) > 10
      ) {
        if (longPress !== null) window.clearTimeout(longPress);
        longPress = null;
      }
    });
    const finish = () => {
      if (longPress !== null) window.clearTimeout(longPress);
      longPress = null;
      if (active && targetId) this.moveDraftItemTo(itemId, targetId, before);
      active = false;
      pointerId = -1;
      targetId = null;
      row.removeClass('is-check-dragging');
      clear();
    };
    handle.addEventListener('pointerup', finish);
    handle.addEventListener('pointercancel', finish);
    handle.addEventListener('lostpointercapture', finish);
  }

  // ---------------------------------------------------------------------------
  // Attachments
  // ---------------------------------------------------------------------------

  private chooseFiles(accept = 'image/*,audio/*,video/*,.pdf,.txt,.md,.csv,.tsv,.xlsx,.xls'): void {
    const input = createEl('input');
    input.type = 'file';
    input.multiple = true;
    input.accept = accept;
    input.addEventListener('change', () => this.addFiles(Array.from(input.files ?? [])));
    input.click();
  }

  private addFiles(files: File[]): void {
    if (!files.length) return;
    this.pendingFiles.push(...files);
    this.renderAttachments();
    this.scheduleSave(80);
  }

  private openDrawing(): void {
    new DrawingModal(this.app, (file) => {
      this.pendingFiles.push(file);
      this.renderAttachments();
      this.scheduleSave(80);
    }).open();
  }

  private renderAttachments(): void {
    if (!this.attachmentHost) return;
    this.attachmentHost.empty();
    const existing = this.draft.attachments.filter(
      (item) => !this.removedPaths.includes(item.path),
    );
    const total = existing.length + this.pendingFiles.length;
    this.attachmentHost.toggleClass('is-empty', total === 0);

    // Several images sit side-by-side in a horizontally scrollable strip
    // at the top of the note (Google Keep behavior); one image stays a
    // single full-width tile.
    const imageAttachments = existing.filter(
      (item) =>
        item.mime.startsWith('image/') &&
        this.app.vault.getAbstractFileByPath(item.path) instanceof TFile,
    );
    const imageCount = imageAttachments.length;
    let imageIndex = -1;
    const imageStrip =
      imageCount > 1 ? this.attachmentHost.createDiv({ cls: 'mb-editor-image-strip' }) : null;

    for (const item of existing) {
      const file = this.app.vault.getAbstractFileByPath(item.path);
      if (item.mime.startsWith('image/') && file instanceof TFile) {
        const tile = (imageStrip ?? this.attachmentHost).createDiv({ cls: 'mb-attachment-tile' });
        const img = tile.createEl('img', {
          attr: {
            src: this.app.vault.getResourcePath(file),
            alt: item.name,
            loading: 'lazy',
          },
        });
        imageIndex += 1;
        const viewerIndex = imageIndex;
        img.addEventListener('click', () => {
          const viewerImages = imageAttachments.map((imageItem) => ({
            src: this.app.vault.getResourcePath(
              this.app.vault.getAbstractFileByPath(imageItem.path) as TFile,
            ),
            name: imageItem.name,
          }));
          new ImageViewerModal(this.app, viewerImages, viewerIndex).open();
        });
        const remove = tile.createEl('button', {
          cls: 'mb-attachment-remove',
          attr: {
            type: 'button',
            'aria-label': `Remove ${item.name}`,
            title: `Remove ${item.name}`,
          },
        });
        setIcon(remove, 'x');
        remove.addEventListener('click', () => {
          this.removedPaths.push(item.path);
          this.renderAttachments();
          this.scheduleSave(80);
        });
      } else {
        const isSheet = isSpreadsheetName(item.name, item.mime);
        this.renderAttachmentRow(
          item.name,
          item.mime,
          () => {
            this.removedPaths.push(item.path);
            this.renderAttachments();
            this.scheduleSave(80);
          },
          undefined,
          isSheet ? () => void this.plugin.openSpreadsheetViewer(item.path, item.name) : undefined,
        );
      }
    }

    for (const file of this.pendingFiles) {
      this.renderAttachmentRow(
        file.name || 'Attachment',
        file.type || '',
        () => {
          this.pendingFiles = this.pendingFiles.filter((entry) => entry !== file);
          this.renderAttachments();
          this.scheduleSave(80);
        },
        formatBytes(file.size),
        isSpreadsheetName(file.name, file.type)
          ? () => void this.plugin.openSpreadsheetFileViewer(file)
          : undefined,
      );
    }
  }

  private renderAttachmentRow(
    name: string,
    mime: string,
    remove: () => void,
    detail?: string,
    open?: () => void,
  ): void {
    const row = this.attachmentHost.createDiv({ cls: 'mb-attachment-row' });
    const icon = row.createSpan({ cls: 'mb-attachment-row-icon' });
    setIcon(
      icon,
      mime.startsWith('image/')
        ? 'image'
        : mime.startsWith('audio/')
          ? 'audio-lines'
          : isSpreadsheetName(name, mime)
            ? 'table'
            : 'file',
    );
    const text = row.createSpan({ cls: 'mb-attachment-row-text' });
    text.createSpan({ cls: 'mb-attachment-name', text: name });
    if (detail) text.createSpan({ cls: 'mb-attachment-detail', text: detail });
    if (open) {
      const view = row.createEl('button', {
        cls: 'mb-mini-action',
        attr: {
          type: 'button',
          'aria-label': t('card.viewSpreadsheet', { name }),
          title: t('card.viewSpreadsheetTitle'),
        },
      });
      setIcon(view, 'eye');
      view.addEventListener('click', open);
    }
    const button = row.createEl('button', {
      cls: 'mb-mini-action',
      attr: { type: 'button', 'aria-label': `Remove ${name}`, title: `Remove ${name}` },
    });
    setIcon(button, 'x');
    button.addEventListener('click', remove);
  }

  private async toggleRecording(): Promise<void> {
    if (this.mediaRecorder?.state === 'recording') {
      this.mediaRecorder.stop();
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      new Notice(t('editor.audioUnavailable'));
      return;
    }
    try {
      this.recordingStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mime = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm'].find((type) =>
        MediaRecorder.isTypeSupported?.(type),
      );
      this.mediaRecorder = new MediaRecorder(
        this.recordingStream,
        mime ? { mimeType: mime } : undefined,
      );
      this.audioChunks = [];
      this.mediaRecorder.addEventListener('dataavailable', (event) => {
        if (event.data.size) this.audioChunks.push(event.data);
      });
      this.mediaRecorder.addEventListener('stop', () => {
        const type = this.mediaRecorder?.mimeType || 'audio/webm';
        const extension = type.includes('mp4') ? 'm4a' : type.includes('ogg') ? 'ogg' : 'webm';
        if (this.audioChunks.length) {
          const file = new File(this.audioChunks, `voice-note-${Date.now()}.${extension}`, {
            type,
          });
          this.pendingFiles.push(file);
          this.renderAttachments();
          this.scheduleSave(80);
        }
        this.cleanupRecording();
        this.stopRecordingTimer();
      });
      this.mediaRecorder.start();
      this.recordStartedAt = Date.now();
      this.startRecordingTimer();
      new Notice(t('editor.recordingAudio'));
    } catch (error) {
      console.error('My Board audio recording failed', error);
      this.cleanupRecording();
      new Notice(t('editor.micDenied'));
    }
  }

  private startRecordingTimer(): void {
    this.stopRecordingTimer();
    this.recordTimer = window.setInterval(() => {
      const seconds = Math.floor((Date.now() - this.recordStartedAt) / 1000);
      this.setStatus(t('editor.recordingStatus', { time: formatDuration(seconds) }));
    }, 500);
  }

  private stopRecordingTimer(): void {
    if (this.recordTimer !== null) {
      window.clearInterval(this.recordTimer);
      this.recordTimer = null;
    }
  }

  private cleanupRecording(): void {
    this.recordingStream?.getTracks().forEach((track) => track.stop());
    this.recordingStream = null;
    if (this.mediaRecorder?.state === 'recording') this.mediaRecorder.stop();
    this.mediaRecorder = null;
  }

  // ---------------------------------------------------------------------------
  // Markdown formatting
  // ---------------------------------------------------------------------------

  private wrapSelection(prefix: string, suffix: string, placeholder: string): void {
    const input = this.textInput;
    const start = input.selectionStart;
    const end = input.selectionEnd;
    const selected = input.value.slice(start, end) || placeholder;
    const next =
      `${input.value.slice(0, start)}${prefix}${selected}` + `${suffix}${input.value.slice(end)}`;
    input.value = next;
    const cursorStart = start + prefix.length;
    input.setSelectionRange(cursorStart, cursorStart + selected.length);
    input.focus();
    input.dispatchEvent(new Event('input'));
  }

  private prefixLines(prefix: string): void {
    const input = this.textInput;
    const start = input.selectionStart;
    const end = input.selectionEnd;
    const value = input.value;
    const lineStart = value.lastIndexOf('\n', start - 1) + 1;
    const lineEndRaw = value.indexOf('\n', end);
    const lineEnd = lineEndRaw < 0 ? value.length : lineEndRaw;
    const block = value.slice(lineStart, lineEnd);
    const lines = block.split('\n');
    const already = lines.every((line) => line.startsWith(prefix));
    const nextBlock = lines
      .map((line) => (already ? line.slice(prefix.length) : `${prefix}${line}`))
      .join('\n');
    input.value = `${value.slice(0, lineStart)}${nextBlock}${value.slice(lineEnd)}`;
    input.setSelectionRange(lineStart, lineStart + nextBlock.length);
    input.focus();
    input.dispatchEvent(new Event('input'));
  }

  private insertLink(): void {
    const input = this.textInput;
    const start = input.selectionStart;
    const end = input.selectionEnd;
    const selected = input.value.slice(start, end);
    if (selected) {
      this.wrapSelection('[', '](https://)', '');
      const value = input.value;
      const urlStart = value.indexOf('https://', start) + 'https://'.length;
      input.setSelectionRange(urlStart, urlStart + 'https://'.length);
    } else {
      this.wrapSelection('[', '](https://)', t('format.linkText'));
    }
  }

  // ---------------------------------------------------------------------------
  // Saving
  // ---------------------------------------------------------------------------

  /** Grows the multi-line title field to fit its wrapped content. */
  private autosizeTitle(): void {
    const el = this.titleInput;
    if (!el) return;
    el.style.removeProperty('height');
    el.setCssProps({ height: `${el.scrollHeight}px` });
  }

  private setStatus(text: string): void {
    if (!this.statusEl) return;
    this.statusEl.setText(text);
    this.statusEl.toggleClass('is-empty', !text);
  }

  private clearSaveTimer(): void {
    if (this.saveTimer !== null) {
      window.clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
  }

  private scheduleSave(delay = AUTOSAVE_DELAY): void {
    this.clearSaveTimer();
    this.setStatus(t('editor.editingStatus'));
    this.saveTimer = window.setTimeout(() => {
      this.saveTimer = null;
      void this.flushSave();
    }, delay);
  }

  private collect(): void {
    this.draft.title = this.titleInput.value.trim();
    this.draft.text = this.textInput.value.replace(/\s+$/, '');
    this.draft.labels = [...this.selectedLabels];
  }

  private noteSignature(note: Note): string {
    return JSON.stringify({
      id: note.id,
      title: note.title,
      text: note.text,
      color: note.color,
      pinned: note.pinned,
      archived: note.archived,
      labels: note.labels,
      checklist: note.checklist,
      attachments: note.attachments,
      reminderAt: note.reminderAt,
      reminderRepeat: note.reminderRepeat,
      reminderNotified: note.reminderNotified,
      reminderFollowUpAt: note.reminderFollowUpAt,
      locked: note.locked,
      privateNote: note.privateNote,
    });
  }

  private signature(): string {
    return `${this.noteSignature(this.draft)}|${JSON.stringify({
      removed: this.removedPaths,
      pending: this.pendingFiles.map((file) => `${file.name}:${file.size}:${file.lastModified}`),
    })}`;
  }

  private hasContent(): boolean {
    const attachments =
      this.draft.attachments.some((item) => !this.removedPaths.includes(item.path)) ||
      this.pendingFiles.length > 0;
    return (
      !!this.draft.title ||
      !!this.draft.text ||
      this.draft.checklist.some((item) => item.text.trim().length > 0) ||
      attachments ||
      !!this.draft.reminderAt ||
      !!this.draft.reminderFollowUpAt
    );
  }

  /** Debounced saves funnel through one queue so writes never interleave. */
  private flushSave(): Promise<boolean> {
    const run = async (): Promise<boolean> => {
      this.clearSaveTimer();
      if (this.readOnly) return true;
      this.collect();
      if (this.discardedExternally) return true;
      if (this.conflictUnresolved()) {
        const storedNow = this.plugin.noteById(this.draft.id);
        if (storedNow && this.signature() === this.lastSignature) {
          this.adoptStoredNote(storedNow);
          return true;
        }
        this.externalConflict = true;
        this.externalDeleted = !storedNow;
        this.showExternalBanner(!storedNow);
        this.setStatus(t('editor.changedElsewhereStatus'));
        return false;
      }
      if (!this.hasContent()) {
        const stored = this.plugin.noteById(this.draft.id);
        if (stored && !stored.trashed) {
          // An emptied note must not linger: Google Keep discards it.
          // Ours goes to Trash (undoable, recoverable for seven days).
          await this.plugin.moveToTrash([stored.id]);
          this.setStatus('');
        } else {
          this.setStatus(this.existedBeforeOpen ? '' : 'New note');
        }
        return true;
      }
      const signature = this.signature();
      const alreadyStored = this.plugin.data.notes.some((note) => note.id === this.draft.id);
      if (signature === this.lastSignature && alreadyStored) {
        this.setStatus(t('editor.savedStatus'));
        return true;
      }
      this.setStatus('Saving…');
      try {
        const saved = await this.plugin.saveEditorNote(
          this.draft,
          [...this.pendingFiles],
          [...this.removedPaths],
        );
        if (!saved) {
          this.setStatus(t('editor.saveFailed'));
          return false;
        }
        this.pendingFiles = [];
        this.removedPaths = [];
        const stored = this.plugin.noteById(this.draft.id);
        if (stored) {
          // Detach the draft from the stored note object: continuing to
          // edit this same object would silently mutate the saved note
          // (and corrupt version snapshots) between saves.
          this.draft = cloneNote(stored);
        }
        this.renderLinks();
        this.lastSignature = this.signature();
        this.storedSignature = this.noteSignature(this.draft);
        this.setStatus('Saved');
        return true;
      } catch (error) {
        console.error('My Board failed to save note', error);
        this.setStatus('Couldn’t save');
        new Notice(t('editor.saveFailed'));
        return false;
      }
    };
    this.saveQueue = this.saveQueue.then(run, run);
    return this.saveQueue;
  }

  // ---------------------------------------------------------------------------
  // External changes (another window, Sync, git, a file manager)
  // ---------------------------------------------------------------------------

  private conflictUnresolved(): boolean {
    const stored = this.plugin.noteById(this.draft.id);
    const current = stored ? this.noteSignature(stored) : '';
    return current !== this.storedSignature;
  }

  private registerExternalChangeWatch(): void {
    const shortId = this.draft.id.replace(/[^a-z0-9]/gi, '').slice(0, 8);
    const matches = (path: string, name: string): boolean => {
      const known = this.plugin.store.pathFor(this.draft);
      return known ? path === known : name.includes(`(${shortId}`);
    };
    this.externalRefs.push(
      this.app.vault.on('modify', (file) => {
        if (!(file instanceof TFile) || !matches(file.path, file.name)) return;
        window.setTimeout(() => this.checkExternalChange(), 300);
        window.setTimeout(() => this.checkExternalChange(), 700);
        window.setTimeout(() => this.checkExternalChange(), 1200);
      }),
    );
    this.externalRefs.push(
      this.app.vault.on('delete', (file) => {
        if (!(file instanceof TFile) || !matches(file.path, file.name)) return;
        window.setTimeout(() => this.checkExternalChange(), 450);
      }),
    );
  }

  private checkExternalChange(): void {
    if (!this.editorOpen || this.discardedExternally) return;
    const stored = this.plugin.noteById(this.draft.id);
    if (!stored) {
      if (this.existedBeforeOpen && !this.externalDeleted) {
        this.externalDeleted = true;
        this.externalConflict = true;
        this.showExternalBanner(true);
      }
      return;
    }
    const storedSig = this.noteSignature(stored);
    if (storedSig === this.storedSignature) return;
    this.collect();
    if (storedSig === this.noteSignature(this.draft)) {
      this.storedSignature = storedSig;
      return;
    }
    if (this.signature() === this.lastSignature) {
      this.adoptStoredNote(stored);
      return;
    }
    this.externalConflict = true;
    this.showExternalBanner(false);
  }

  private adoptStoredNote(stored: Note): void {
    this.draft = cloneNote(stored);
    this.selectedLabels = [...stored.labels];
    this.pendingFiles = [];
    this.removedPaths = [];
    this.titleInput.value = stored.title;
    this.autosizeTitle();
    this.textInput.value = stored.text;
    this.externalConflict = false;
    this.externalDeleted = false;
    this.storedSignature = this.noteSignature(stored);
    this.lastSignature = this.signature();
    this.applyColor();
    const adoptedStatus = this.scrollEl?.querySelector<HTMLSelectElement>('.mb-editor-prop-status');
    if (adoptedStatus) adoptedStatus.value = stored.status ?? 'inbox';
    const adoptedPriority = this.scrollEl?.querySelector<HTMLSelectElement>(
      '.mb-editor-prop-priority',
    );
    if (adoptedPriority) adoptedPriority.value = String(stored.priority ?? 0);
    this.readOnly = stored.locked;
    this.titleInput.readOnly = this.readOnly;
    this.textInput.readOnly = this.readOnly;
    if (this.readOnly && !this.lockedBannerEl) this.applyLockedState();
    this.renderChecklist();
    this.renderAttachments();
    this.renderChips();
    this.renderLinks();
    this.resizeTextarea();
    if (this.previewVisible) void this.renderPreview();
    this.hideBanner();
    this.setStatus('Loaded the other version');
  }

  private showExternalBanner(deleted: boolean): void {
    if (!this.bannerEl) {
      this.bannerEl = this.editorEl.createDiv({ cls: 'mb-editor-conflict' });
      this.editorEl.querySelector('.mb-editor-top')?.after(this.bannerEl);
    }
    const banner = this.bannerEl;
    banner.empty();
    banner.createDiv({
      cls: 'mb-editor-conflict-text',
      text: deleted ? t('editor.deletedElsewhere') : t('editor.changedElsewhere'),
    });
    const actions = banner.createDiv({ cls: 'mb-editor-conflict-actions' });
    if (!deleted) {
      const load = actions.createEl('button', {
        cls: 'mb-editor-conflict-primary',
        attr: { type: 'button' },
        text: t('editor.loadOtherVersion'),
      });
      load.addEventListener('click', () => {
        const current = this.plugin.noteById(this.draft.id);
        if (current) this.adoptStoredNote(current);
      });
    }
    const keep = actions.createEl('button', {
      cls: deleted ? 'mb-editor-conflict-primary' : '',
      attr: { type: 'button' },
      text: t('editor.keepMyVersion'),
    });
    keep.addEventListener('click', () => {
      const current = this.plugin.noteById(this.draft.id);
      this.storedSignature = current ? this.noteSignature(current) : '';
      this.externalConflict = false;
      this.externalDeleted = false;
      this.hideBanner();
      void this.flushSave();
    });
    if (deleted) {
      const discard = actions.createEl('button', {
        attr: { type: 'button' },
        text: t('editor.discardAndClose'),
      });
      discard.addEventListener('click', () => {
        this.discardedExternally = true;
        this.externalConflict = false;
        this.closedShell = true;
        super.close();
      });
    }
  }

  private hideBanner(): void {
    this.bannerEl?.remove();
    this.bannerEl = null;
  }
}

// -----------------------------------------------------------------------------
// Helpers
// -----------------------------------------------------------------------------

function iconButton(
  parent: HTMLElement,
  icon: string,
  label: string,
  callback: () => void,
  extraClass = '',
): HTMLButtonElement {
  const button = parent.createEl('button', {
    cls: `mb-icon-button ${extraClass}`.trim(),
    attr: { type: 'button', 'aria-label': label, title: label },
  });
  setIcon(button, icon);
  button.addEventListener('click', (event) => {
    event.stopPropagation();
    callback();
  });
  return button;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDuration(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${String(seconds % 60).padStart(2, '0')}`;
}

function tonightAt(hour: number): Date {
  const date = new Date();
  date.setHours(hour, 0, 0, 0);
  if (date.getTime() <= Date.now()) date.setDate(date.getDate() + 1);
  return date;
}

function tomorrowAt(hour: number): Date {
  const date = new Date();
  date.setDate(date.getDate() + 1);
  date.setHours(hour, 0, 0, 0);
  return date;
}
