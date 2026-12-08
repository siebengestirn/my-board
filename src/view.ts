/**
 * @fileoverview The board view: sidebar shell, search wiring, masonry rendering, drag and menus.
 */

import {
  ItemView,
  MarkdownRenderer,
  Menu,
  Notice,
  Platform,
  TFile,
  setIcon,
  type WorkspaceLeaf,
} from 'obsidian';

import {
  cloneNote,
  isPrivateTagLabel,
  makeNote,
  matchesStructuralFilters,
  noteDisplayTitle,
  plainPreviewText,
  parseQuery,
  reminderDate,
  sortNotes,
  trashDaysLeft,
} from './data';
import type MyBoardPlugin from './main';
import {
  ConfirmModal,
  ImageViewerModal,
  LabelManagerModal,
  LabelPickerModal,
  LabelPromptModal,
  QuickViewModal,
  ShortcutsModal,
} from './modals';
import { VIEW_TYPE_MY_BOARD, NOTE_STATUSES, type Note, type NoteStatus } from './types';
import { buildInboundLinkCounts, countOutboundLinks } from './focus';
import { extractPhrases } from './search';
import { isSpreadsheetName } from './tables';
import { copyTextToClipboard, friendlyDate, isEditableTarget, makeId, relativeAge } from './util';
import { extractUrls, renderLinkPreviews } from './linkpreview';
import { getLocale, t } from './i18n';
import { whiteboardThumbnailSvg } from './whiteboard';
import { prettifyRenderedLinks } from './html';
import { batchEnd } from './performance';

const MASONRY_GAP = 14;
const MASONRY_TARGET_WIDTH = 236;

type BoardFilter = 'notes' | 'reminders' | 'archive' | 'trash' | 'private' | `label:${string}`;

interface NoteGroup {
  title: string;
  notes: Note[];
  className?: string;
}

interface GroupRenderState {
  notes: Note[];
  grid: HTMLElement;
  columns: HTMLElement[];
  heights: number[];
  columnWidth: number;
  cursor: number;
  batchTarget: number;
  sentinel: HTMLElement;
  listLayout: boolean;
}

const CARD_RENDER_BATCH_SIZE = 32;
const DATABASE_RENDER_BATCH_SIZE = 32;
const RENDER_FRAME_BUDGET_MS = 5;

/** The board ItemView: sidebar shell, search wiring, masonry rendering, drag and menus. */
export class MyBoardView extends ItemView {
  private readonly plugin: MyBoardPlugin;
  private filter: BoardFilter = 'notes';
  private searchText = '';
  private selected = new Set<string>();
  private notesHost: HTMLElement | null = null;
  private bulkToolbarEl: HTMLElement | null = null;
  private mainEl: HTMLElement | null = null;
  private searchInput: HTMLInputElement | null = null;
  private subtitleEl: HTMLElement | null = null;
  private focusedNoteId: string | null = null;
  private sidebarScrollTop = 0;
  private sidebarLeaveTimer: number | null = null;
  private railHovered = false;
  private boardDropAttached = false;
  private railExpandedAt = 0;
  private suppressClickUntil = 0;
  private longPressTimer: number | null = null;
  private richObserver: IntersectionObserver | null = null;
  private cardBatchObserver: IntersectionObserver | null = null;
  private activeRenderGroups = new Map<HTMLElement, GroupRenderState>();
  private databaseBatchObserver: IntersectionObserver | null = null;
  private databaseBatchSentinel: HTMLElement | null = null;
  private databaseBatchLoadMore: (() => void) | null = null;
  private databaseFallbackTimer: number | null = null;
  private databaseRowsCacheKey = '';
  private databaseRowsCache: Note[] | null = null;
  private inboundLinkCacheRevision = -1;
  private inboundLinkCache: Map<string, number> | null = null;
  private richQueue: string[] = [];
  private richQueued = new Set<string>();
  private richRaf = 0;
  private sortMenuCleanup: (() => void) | null = null;
  private quickViewTimer: number | null = null;
  private hoverCardId: string | null = null;
  private whiteboardThumbCache = new Map<string, { elements: unknown; svg: string }>();
  private plainCards = new Map<string, { note: Note; card: HTMLElement; textEl: HTMLElement }>();
  private groupNotes = new WeakMap<HTMLElement, Note[]>();
  private redealTimers = new Map<HTMLElement, number>();
  private masonryColumns = 4;
  private masonryWidth = 0;
  private masonryTimer: number | null = null;
  private tableSortKey: 'title' | 'status' | 'priority' | 'due' | 'updated' | 'progress' | null =
    null;
  private tableSortDir: 1 | -1 = 1;
  private visibleNotesCacheKey = '';
  private visibleNotesCache: Note[] | null = null;
  private clockTimer = 0;
  private clockHourEl: SVGGElement | null = null;
  private clockMinuteEl: SVGGElement | null = null;
  private clockSecondEl: SVGGElement | null = null;

  constructor(leaf: WorkspaceLeaf, plugin: MyBoardPlugin) {
    super(leaf);
    this.plugin = plugin;
  }

  override getViewType(): string {
    return VIEW_TYPE_MY_BOARD;
  }

  override getDisplayText(): string {
    return 'My Board';
  }

  override getIcon(): string {
    return 'my-board-logo';
  }

  override async onOpen(): Promise<void> {
    // Capture phase: Obsidian's own keymap runs ahead of bubble listeners
    // for bound commands (e.g. Cmd+G, Delete), so board shortcuts must
    // claim their keys first. handleKeyboard only preventDefaults keys it
    // handles, and only when this pane is active and the event
    // is not aimed at a text field or modal.
    this.registerDomEvent(window, 'keydown', (event) => this.handleKeyboard(event), {
      capture: true,
    });
    this.registerDomEvent(window, 'resize', () => this.scheduleMasonryRelayout());
    this.registerDomEvent(document, 'keydown', (event) => {
      if (event.key === 'Shift' && this.hoverCardId) {
        this.scheduleQuickView(this.hoverCardId);
      }
    });
    this.registerDomEvent(document, 'visibilitychange', () => {
      if (document.hidden) this.stopClock();
      else this.syncClock();
    });
    this.render();
  }

  override onResize(): void {
    this.scheduleMasonryRelayout();
  }

  /**
   * Effective board width for masonry: the pane width, capped by the
   * viewport so device emulation and real phones agree on one column.
   */
  private boardWidth(): number {
    let pane = this.notesHost?.clientWidth || 0;
    if (!pane) {
      // During a rebuild the notes host can momentarily measure 0; derive
      // the main width from the shell minus the sidebar instead.
      const shell = this.contentEl.clientWidth;
      const sidebar = this.contentEl.querySelector('.mb-sidebar');
      pane = shell - (sidebar ? sidebar.getBoundingClientRect().width : 0);
    }
    const viewport = window.innerWidth;
    if (pane > 0 && viewport > 0) return Math.min(pane, viewport);
    return pane || viewport || 0;
  }

  /**
   * Google Keep repacks its masonry whenever the pane resizes. The column
   * count is derived from the live board width; crossing a threshold
   * re-deals the cards into the shortest columns (scroll preserved).
   */
  private scheduleMasonryRelayout(): void {
    if (this.masonryTimer !== null) window.clearTimeout(this.masonryTimer);
    this.masonryTimer = window.setTimeout(() => {
      this.masonryTimer = null;
      const width = this.boardWidth();
      if (!width || this.plugin.data.settings.layout !== 'grid') return;
      const columns = masonryColumnCount(
        width,
        this.masonryColumns,
        densityTargetWidth(this.plugin.data.settings.boardDensity),
      );
      if (columns === this.masonryColumns && Math.abs(width - this.masonryWidth) < 48) return;
      this.masonryColumns = columns;
      this.masonryWidth = width;
      // Redistribute the existing card nodes instead of rebuilding the
      // board: a rebuild on every zoom/fullscreen transition reloads
      // images and flashes rich previews back to plain text. Moving
      // nodes keeps images, observers and scroll identity intact.
      const grids = this.notesHost
        ? [...this.notesHost.querySelectorAll<HTMLElement>('.mb-note-grid')]
        : [];
      if (!grids.length) {
        this.renderNotes();
        return;
      }
      const scroller = this.mainEl;
      const oldScrollTop = scroller?.scrollTop ?? 0;
      const oldScrollHeight = scroller?.scrollHeight ?? 0;
      for (const grid of grids) this.redealGroup(grid, columns, false);
      // Zoom changes every card height in CSS pixels; scale the scroll
      // offset by the height ratio so the same notes stay in view.
      if (scroller && oldScrollTop > 0 && oldScrollHeight > 0 && scroller.scrollHeight > 0) {
        scroller.scrollTop = oldScrollTop * (scroller.scrollHeight / oldScrollHeight);
      }
    }, 90);
  }

  /**
   * The decorative clock only needs second-level precision. Updating it once
   * per second avoids a permanent 60 Hz animation loop in every open board.
   * It is paused while the document is hidden and realigned on resume.
   */
  private syncClock(): void {
    this.stopClock();
    this.clockHourEl = this.contentEl.querySelector<SVGGElement>('.mb-brand-icon .mb-clock-hour');
    this.clockMinuteEl = this.contentEl.querySelector<SVGGElement>(
      '.mb-brand-icon .mb-clock-minute',
    );
    this.clockSecondEl = this.contentEl.querySelector<SVGGElement>(
      '.mb-brand-icon .mb-clock-second',
    );
    if (!this.plugin.data.settings.animateLogo) {
      this.updateClockHands(new Date(2000, 0, 1, 10, 10, 35));
      return;
    }

    const tick = (): void => {
      this.clockTimer = 0;
      if (!this.contentEl.isConnected || document.hidden) return;
      this.updateClockHands(new Date());
      const untilNextSecond = 1000 - (Date.now() % 1000) + 12;
      this.clockTimer = window.setTimeout(tick, untilNextSecond);
    };
    tick();
  }

  private stopClock(): void {
    if (this.clockTimer) {
      window.clearTimeout(this.clockTimer);
      this.clockTimer = 0;
    }
  }

  private updateClockHands(now: Date): void {
    const sec = now.getSeconds() + now.getMilliseconds() / 1000;
    const min = now.getMinutes() + sec / 60;
    const hr = (now.getHours() % 12) + min / 60;
    this.clockSecondEl?.setAttribute('transform', `rotate(${(sec * 6).toFixed(2)} 50 50)`);
    this.clockMinuteEl?.setAttribute('transform', `rotate(${(min * 6).toFixed(2)} 50 50)`);
    this.clockHourEl?.setAttribute('transform', `rotate(${(hr * 30).toFixed(2)} 50 50)`);
  }

  override async onClose(): Promise<void> {
    this.stopClock();
    this.cancelQuickView();
    this.richObserver?.disconnect();
    this.richObserver = null;
    this.cardBatchObserver?.disconnect();
    this.cardBatchObserver = null;
    this.activeRenderGroups.clear();
    this.clearDatabaseRendering();
    if (this.masonryTimer !== null) window.clearTimeout(this.masonryTimer);
    this.masonryTimer = null;
    if (this.richRaf) window.cancelAnimationFrame(this.richRaf);
    this.richRaf = 0;
    this.richQueue = [];
    this.richQueued.clear();
    this.closeSortMenu();
    for (const timer of this.redealTimers.values()) window.clearTimeout(timer);
    this.redealTimers.clear();
    this.clearLongPress();
    this.contentEl.empty();
  }

  // ---------------------------------------------------------------------------
  // Shell
  // ---------------------------------------------------------------------------

  render(): void {
    // Selection only covers notes visible in the current filter/search;
    // prune anything that left the view (archived, trashed, deleted) so
    // the bulk bar never lingers over notes that are no longer here.
    if (this.selected.size) {
      const visibleIds = new Set(this.getVisibleNotes().map((note) => note.id));
      for (const id of [...this.selected]) {
        if (!visibleIds.has(id)) this.selected.delete(id);
      }
    }
    const previousSidebar = this.contentEl.querySelector('.mb-sidebar');
    if (previousSidebar) this.sidebarScrollTop = previousSidebar.scrollTop;
    this.closeSortMenu();
    const previousScroll = this.mainEl?.scrollTop ?? 0;
    this.contentEl.empty();
    this.contentEl.addClass('my-board-view');

    const shell = this.contentEl.createDiv({ cls: 'mb-shell' });
    shell.setAttr('lang', getLocale());
    shell.setAttr('dir', getLocale() === 'ar' ? 'rtl' : 'ltr');
    const sidebarPos = this.plugin.data.settings.sidebarPosition;
    shell.addClass(`mb-pos-${sidebarPos}`);
    shell.toggleClass('mb-sidebar-collapsed', this.plugin.data.settings.sidebarCollapsed);
    const header = shell.createDiv({ cls: 'mb-topbar' });
    const brand = header.createDiv({
      cls: 'mb-brand',
      attr: {
        title: t('board.brandHomeTitle'),
        role: 'button',
        tabindex: '0',
        'aria-label': t('board.brandHomeLabel'),
      },
    });
    const brandIcon = brand.createSpan({ cls: 'mb-brand-icon' });
    setIcon(brandIcon, 'my-board-logo');
    brand.createSpan({ text: 'My Board', cls: 'mb-brand-name' });
    const goHome = () => {
      this.filter = 'notes';
      this.searchText = '';
      if (this.searchInput) this.searchInput.value = '';
      this.selected.clear();
      this.focusedNoteId = null;
      this.render();
      window.setTimeout(() => {
        if (this.mainEl) this.mainEl.scrollTop = 0;
      }, 60);
    };
    brand.addEventListener('click', goHome);
    brand.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        goHome();
      }
    });

    const searchWrap = header.createDiv({ cls: 'mb-search-wrap' });
    const searchIcon = searchWrap.createSpan({ cls: 'mb-search-icon' });
    setIcon(searchIcon, 'search');
    this.searchInput = searchWrap.createEl('input', {
      cls: 'mb-search',
      attr: {
        type: 'search',
        placeholder: t('board.searchPlaceholder'),
        'aria-label': t('board.searchLabel'),
      },
    });
    this.searchInput.value = this.searchText;
    this.searchInput.addEventListener('input', () => {
      this.searchText = this.searchInput?.value ?? '';
      this.renderNotes();
      this.updateSubtitle();
    });
    this.searchInput.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        this.searchInput!.value = '';
        this.searchText = '';
        this.renderNotes();
        this.updateSubtitle();
        this.searchInput!.blur();
      }
    });

    const actions = header.createDiv({ cls: 'mb-header-actions' });
    const layoutOrder: Array<'grid' | 'list' | 'table'> = ['grid', 'list', 'table'];
    iconButton(
      actions,
      this.plugin.data.settings.layout === 'grid'
        ? 'list'
        : this.plugin.data.settings.layout === 'list'
          ? 'table'
          : 'layout-grid',
      t('board.toggleLayout'),
      () => {
        const at = layoutOrder.indexOf(this.plugin.data.settings.layout);
        this.plugin.data.settings.layout = layoutOrder[(at + 1) % layoutOrder.length];
        void this.plugin.saveBoard();
        this.render();
      },
      'mb-layout-toggle',
    );
    iconButton(actions, 'presentation', t('board.newWhiteboard'), () =>
      this.plugin.createWhiteboardNote(),
    );
    iconButton(
      actions,
      'plus',
      t('board.createNoteTop'),
      () =>
        this.plugin.openEditor(
          makeNote(this.plugin.nextOrder(), this.plugin.data.settings.defaultColor),
        ),
      'mb-new-note',
    );

    const body = shell.createDiv({ cls: 'mb-body' });
    const sidebar = body.createDiv({ cls: 'mb-sidebar' });
    this.renderNavigation(sidebar);
    // Rail pop-out: hover/tap expands; scrolling inside pins it open so
    // the panel never collapses (and resets) mid-scroll.
    sidebar.addEventListener('pointerenter', () => {
      this.railHovered = true;
      this.expandRail();
    });
    sidebar.addEventListener('pointerleave', () => {
      this.railHovered = false;
      this.scheduleRailCollapse();
    });
    sidebar.addEventListener(
      'wheel',
      () => {
        this.expandRail();
        this.scheduleRailCollapse();
      },
      { passive: true },
    );
    sidebar.addEventListener(
      'scroll',
      () => {
        this.sidebarScrollTop = sidebar.scrollTop;
        if (this.railHovered) this.expandRail();
        this.scheduleRailCollapse();
      },
      { passive: true },
    );
    sidebar.addEventListener('pointerdown', (event) => {
      if (event.target !== sidebar) return;
      const shellEl = sidebar.closest<HTMLElement>('.mb-shell');
      if (!shellEl || !this.railish()) return;
      if (
        shellEl.classList.contains('is-sidebar-expanded') &&
        Date.now() - this.railExpandedAt > 400
      ) {
        shellEl.classList.remove('is-sidebar-expanded');
      } else {
        this.expandRail();
      }
    });
    this.attachBoardFileDrop(shell);
    if (
      this.plugin.data.settings.sidebarCollapsed &&
      (sidebarPos === 'top' || sidebarPos === 'bottom')
    ) {
      const reopen = shell.createEl('button', {
        cls: 'mb-sidebar-reopen',
        attr: { type: 'button', 'aria-label': t('sidebar.show'), title: t('sidebar.show') },
      });
      setIcon(reopen, sidebarPos === 'top' ? 'chevron-down' : 'chevron-up');
      reopen.addEventListener('click', () => {
        this.plugin.data.settings.sidebarCollapsed = false;
        void this.plugin.saveBoard();
        this.render();
      });
    }

    const main = body.createDiv({ cls: 'mb-main' });
    this.mainEl = main;
    const heading = main.createDiv({ cls: 'mb-heading-row' });
    const headingText = heading.createDiv({ cls: 'mb-heading-text' });
    headingText.createEl('h2', { text: this.getFilterTitle() });
    this.subtitleEl = headingText.createDiv({ cls: 'mb-subtitle' });
    this.updateSubtitle();

    const sort = heading.createDiv({ cls: 'mb-sort-controls' });
    const sortButton = sort.createEl('button', {
      cls: 'mb-sort-button',
      attr: { type: 'button', 'aria-label': t('board.sortNotes'), title: t('board.sortNotes') },
    });
    const sortButtonIcon = sortButton.createSpan({ cls: 'mb-sort-button-icon' });
    setIcon(sortButtonIcon, 'arrow-down-wide-narrow');
    sortButton.createSpan({
      cls: 'mb-sort-button-label',
      text: currentSortLabel(
        this.plugin.data.settings.sortMode,
        this.plugin.data.settings.sortDescending,
      ),
    });
    const sortChevron = sortButton.createSpan({ cls: 'mb-sort-button-chevron' });
    setIcon(sortChevron, 'chevron-down');
    sortButton.addEventListener('click', () => {
      const rect = sortButton.getBoundingClientRect();
      this.openSortMenu({ x: Math.max(8, rect.right - 264), y: rect.bottom + 6 });
    });
    iconButton(sort, 'download', t('board.exportImportSpreadsheet'), (event) => {
      const anchor = event.currentTarget as HTMLElement | null;
      const rect = anchor?.getBoundingClientRect();
      if (rect) this.openExportMenu({ x: Math.max(8, rect.right - 280), y: rect.bottom + 6 });
      else this.openExportMenu(event);
    });

    const bulk = main.createDiv({
      cls: `mb-bulk-toolbar ${this.selected.size ? 'is-visible' : ''}`,
    });
    this.bulkToolbarEl = bulk;
    this.renderBulkToolbar(bulk);

    if (this.filter === 'notes') this.renderComposer(main);

    if (this.filter === 'trash') this.renderTrashTools(main);

    this.notesHost = main.createDiv({ cls: 'mb-notes-host' });
    // Hover/focus upgrades cards immediately, alongside the IntersectionObserver:
    // cards the pointer touches become rich immediately.
    this.notesHost.addEventListener('pointerover', (event) => {
      const card = (event.target as Element)?.closest<HTMLElement>('.mb-note-card[data-note-id]');
      if (card?.dataset.noteId) {
        this.hoverCardId = card.dataset.noteId;
        this.upgradeCardToRich(card.dataset.noteId);
        if (event.shiftKey) this.scheduleQuickView(card.dataset.noteId);
      }
    });
    this.notesHost.addEventListener('pointerout', (event) => {
      const card = (event.target as Element)?.closest<HTMLElement>('.mb-note-card[data-note-id]');
      if (!card) return;
      const to = (event.relatedTarget as Element | null)?.closest?.('.mb-note-card');
      if (to !== card) {
        this.cancelQuickView();
        if (this.hoverCardId === card.dataset.noteId) this.hoverCardId = null;
      }
    });
    this.renderNotes();

    if (previousScroll > 0) {
      window.requestAnimationFrame(() => {
        if (this.mainEl) this.mainEl.scrollTop = previousScroll;
      });
    }
    // The first measure during a rebuild can be taken before layout settles;
    // re-check the column count once the pane has its true size.
    window.setTimeout(() => this.scheduleMasonryRelayout(), 250);
    this.syncClock();
  }

  private renderNavigation(sidebar: HTMLElement): void {
    const counts = this.counts();
    const mainNav: Array<{ id: BoardFilter; label: string; icon: string; count?: number }> = [
      { id: 'notes', label: t('sidebar.notes'), icon: 'sticky-note', count: counts.notes },
      { id: 'reminders', label: t('sidebar.reminders'), icon: 'bell', count: counts.reminders },
      {
        id: 'private',
        label: t('sidebar.privateVault'),
        icon: 'lock',
        count: this.plugin.isVaultUnlocked() ? counts.private : undefined,
      },
    ];
    for (const item of mainNav) {
      this.addNavButton(sidebar, item.id, item.label, item.icon, false, item.count);
    }

    const labelsHead = sidebar.createDiv({ cls: 'mb-labels-header' });
    labelsHead.createSpan({ text: t('sidebar.labels') });
    iconButton(
      labelsHead,
      'plus',
      t('sidebar.createLabel'),
      () => this.openCreateLabel(),
      'mb-add-label',
    );

    // The Private tag is reserved: the sidebar already has the Private
    // vault entry, so it never appears as an ordinary user label.
    const labels = [...this.plugin.data.labels]
      .filter((label) => !isPrivateTagLabel(label))
      .sort((a, b) => a.localeCompare(b, getLocale()));
    if (!labels.length) {
      sidebar.createDiv({ cls: 'mb-no-labels', text: t('sidebar.noLabels') });
    }
    for (const label of labels) {
      const row = sidebar.createDiv({ cls: 'mb-label-row' });
      this.addNavButton(
        row,
        `label:${label}`,
        label,
        'tag',
        true,
        this.plugin.data.notes.filter((note) => !note.trashed && note.labels.includes(label))
          .length,
      );
      iconButton(
        row,
        'more-horizontal',
        t('sidebar.manageLabel', { label }),
        () =>
          new LabelManagerModal(this.app, label, async (action, value) => {
            if (action === 'rename') {
              const renamed = await this.plugin.renameLabel(label, value);
              if (renamed && this.filter === `label:${label}`) this.filter = `label:${value}`;
            } else {
              await this.plugin.deleteLabel(label);
              if (this.filter === `label:${label}`) this.filter = 'notes';
            }
            this.render();
          }).open(),
        'mb-label-more',
      );
    }

    sidebar.createDiv({ cls: 'mb-nav-divider' });
    // Archive/Settings/Trash/footer stay pinned in view (sticky) while the
    // labels list scrolls above them.
    const pinned = sidebar.createDiv({ cls: 'mb-sidebar-pinned' });
    this.addNavButton(pinned, 'archive', t('sidebar.archive'), 'archive', false, counts.archive);
    const settingsButton = pinned.createEl('button', {
      cls: 'mb-nav-item',
      attr: { type: 'button', title: t('sidebar.settings'), 'aria-label': t('sidebar.settings') },
    });
    const settingsIcon = settingsButton.createSpan({ cls: 'mb-nav-icon' });
    setIcon(settingsIcon, 'settings');
    settingsButton.createSpan({ text: t('sidebar.settings'), cls: 'mb-nav-label' });
    settingsButton.addEventListener('click', () => this.plugin.openSettings());
    this.addNavButton(pinned, 'trash', t('sidebar.trash'), 'trash-2', false, counts.trash);

    const foot = pinned.createDiv({ cls: 'mb-sidebar-footer' });
    foot.createSpan({
      cls: 'mb-sidebar-footer-text',
      text: t('sidebar.notesOnBoard', { count: counts.notes }),
    });
    const pos = this.plugin.data.settings.sidebarPosition;
    const collapsed = this.plugin.data.settings.sidebarCollapsed;
    const collapseIcon = collapsed
      ? pos === 'right'
        ? 'chevrons-left'
        : pos === 'top'
          ? 'chevron-down'
          : pos === 'bottom'
            ? 'chevron-up'
            : 'chevrons-right'
      : pos === 'right'
        ? 'chevrons-right'
        : pos === 'top'
          ? 'chevron-up'
          : pos === 'bottom'
            ? 'chevron-down'
            : 'chevrons-left';
    iconButton(
      foot,
      collapseIcon,
      collapsed ? t('sidebar.expand') : t('sidebar.collapse'),
      () => {
        this.plugin.data.settings.sidebarCollapsed = !collapsed;
        void this.plugin.saveBoard();
        this.render();
      },
      'mb-sidebar-collapse',
    );
    if (this.sidebarScrollTop > 0) sidebar.scrollTop = this.sidebarScrollTop;
  }

  /** True when the sidebar is currently an icon rail/strip that pops out. */
  private railish(): boolean {
    const shellEl = this.contentEl.querySelector('.mb-shell');
    if (!shellEl) return false;
    const pos = this.plugin.data.settings.sidebarPosition;
    return (
      this.plugin.data.settings.sidebarCollapsed ||
      shellEl.clientWidth < 900 ||
      ((pos === 'top' || pos === 'bottom') && shellEl.clientWidth < 680)
    );
  }

  private expandRail(): void {
    const shellEl = this.contentEl.querySelector('.mb-shell');
    if (!shellEl || !this.railish()) return;
    if (this.sidebarLeaveTimer !== null) {
      window.clearTimeout(this.sidebarLeaveTimer);
      this.sidebarLeaveTimer = null;
    }
    if (!shellEl.classList.contains('is-sidebar-expanded')) {
      shellEl.classList.add('is-sidebar-expanded');
      this.railExpandedAt = Date.now();
    }
  }

  /** Collapses the pop-out shortly after the pointer/scroll activity ends. */
  private scheduleRailCollapse(): void {
    if (this.sidebarLeaveTimer !== null) window.clearTimeout(this.sidebarLeaveTimer);
    this.sidebarLeaveTimer = window.setTimeout(() => {
      this.sidebarLeaveTimer = null;
      const shellEl = this.contentEl.querySelector('.mb-shell');
      if (shellEl && !this.railHovered) {
        shellEl.classList.remove('is-sidebar-expanded');
      }
    }, 700);
  }

  private counts(): {
    notes: number;
    reminders: number;
    archive: number;
    trash: number;
    private: number;
  } {
    let notes = 0;
    let reminders = 0;
    let archive = 0;
    let trash = 0;
    let privateCount = 0;
    for (const note of this.plugin.data.notes) {
      if (note.privateNote) {
        if (!note.trashed) privateCount += 1;
        continue;
      }
      if (note.trashed) trash += 1;
      else if (note.archived) archive += 1;
      else {
        notes += 1;
        if (note.reminderAt || note.reminderFollowUpAt) reminders += 1;
      }
    }
    return { notes, reminders, archive, trash, private: privateCount };
  }

  private addNavButton(
    parent: HTMLElement,
    id: BoardFilter,
    label: string,
    icon: string,
    compact = false,
    count?: number,
  ): void {
    const button = parent.createEl('button', {
      cls: `mb-nav-item ${compact ? 'is-compact' : ''} ${this.filter === id ? 'is-active' : ''}`,
      attr: { type: 'button', title: label, 'aria-current': this.filter === id ? 'page' : 'false' },
    });
    const iconEl = button.createSpan({ cls: 'mb-nav-icon' });
    setIcon(iconEl, icon);
    button.createSpan({ text: label, cls: 'mb-nav-label' });
    if (count !== undefined) {
      button.createSpan({ text: String(count), cls: 'mb-nav-count' });
    }
    button.addEventListener('click', () => {
      if (id === 'private' && !this.plugin.isVaultUnlocked()) {
        void this.plugin.requirePrivateUnlock().then((ok) => {
          if (!ok) return;
          this.filter = 'private';
          this.selected.clear();
          this.render();
        });
        return;
      }
      this.filter = id;
      this.selected.clear();
      this.render();
    });
  }

  private getFilterTitle(): string {
    if (this.filter === 'notes') return t('sidebar.notes');
    if (this.filter === 'reminders') return t('sidebar.reminders');
    if (this.filter === 'archive') return t('sidebar.archive');
    if (this.filter === 'trash') return t('sidebar.trash');
    if (this.filter === 'private') return t('sidebar.privateVault');
    return this.filter.slice(6);
  }

  private getFilterSubtitle(): string {
    if (this.filter === 'private') return t('board.subtitlePrivate');
    if (this.filter === 'archive') return t('board.subtitleArchive');
    if (this.filter === 'trash') return t('board.subtitleTrash');
    if (this.filter === 'reminders') return t('board.subtitleReminders');
    if (this.filter.startsWith('label:')) return t('board.subtitleLabel');
    if (this.filter === 'notes' && this.searchText.trim()) return t('board.subtitleSearching');
    const counts = this.counts();
    if (counts.archive > counts.notes) {
      return t('board.subtitleArchiveCount', { count: counts.archive });
    }
    return '';
  }

  private updateSubtitle(): void {
    if (!this.subtitleEl) return;
    const text = this.getFilterSubtitle();
    this.subtitleEl.setText(text);
    this.subtitleEl.style.display = text ? '' : 'none';
  }

  // ---------------------------------------------------------------------------
  // Composer and toolbar
  // ---------------------------------------------------------------------------

  private renderComposer(parent: HTMLElement): void {
    const composer = parent.createDiv({ cls: 'mb-composer' });
    const prompt = composer.createDiv({ cls: 'mb-composer-prompt', text: t('board.takeNote') });
    prompt.setAttr('role', 'button');
    prompt.setAttr('tabindex', '0');
    const openNew = () =>
      this.plugin.openEditor(
        makeNote(this.plugin.nextOrder(), this.plugin.data.settings.defaultColor),
      );
    prompt.addEventListener('click', openNew);
    prompt.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        openNew();
      }
    });
    const actions = composer.createDiv({ cls: 'mb-composer-actions' });
    iconButton(actions, 'check-square', t('board.newChecklist'), () => {
      const note = makeNote(this.plugin.nextOrder(), this.plugin.data.settings.defaultColor);
      note.checklist.push({ id: makeId(), text: '', checked: false, indent: 0 });
      this.plugin.openEditor(note);
    });
    iconButton(actions, 'image', t('board.newImageNote'), () => void this.createImageNote());
    iconButton(actions, 'mic', t('board.newVoiceNote'), () => {
      const note = makeNote(this.plugin.nextOrder(), this.plugin.data.settings.defaultColor);
      this.plugin.openEditor(note);
    });
    iconButton(actions, 'zap', t('command.smart-capture'), () => this.plugin.openSmartCapture());
    iconButton(actions, 'plus', t('board.newNote'), openNew);
  }

  private async createImageNote(): Promise<void> {
    const note = makeNote(this.plugin.nextOrder(), this.plugin.data.settings.defaultColor);
    const input = createEl('input');
    input.type = 'file';
    input.accept = 'image/*';
    input.multiple = true;
    input.addEventListener('change', () => {
      const files = Array.from(input.files ?? []);
      this.plugin.openEditorWithFiles(note, files);
    });
    input.click();
  }

  private renderTrashTools(parent: HTMLElement): void {
    const trashTools = parent.createDiv({ cls: 'mb-trash-tools' });
    const info = this.plugin.data.settings.deleteTrashAfterSevenDays
      ? t('board.trashAutoDeleteInfo')
      : t('board.trashKeptInfo');
    trashTools.createSpan({ text: info });
    const empty = trashTools.createEl('button', {
      cls: 'mb-text-button',
      text: t('board.emptyTrash'),
    });
    empty.type = 'button';
    empty.addEventListener('click', () => void this.plugin.confirmEmptyTrash());
  }

  /** Selected ids excluding edit-locked notes (bulk edits skip those). */
  private unlockedSelectedIds(): string[] {
    return [...this.selected].filter((id) => {
      const note = this.plugin.noteById(id);
      return note && !note.locked;
    });
  }

  private renderBulkToolbar(parent: HTMLElement): void {
    parent.empty();
    if (!this.selected.size) return;
    parent.createSpan({
      text: t('board.selectedCount', { count: this.selected.size }),
      cls: 'mb-selected-count',
    });

    iconButton(parent, 'check-square', t('board.selectAllVisible'), () => {
      this.toggleSelectAllVisible();
    });

    if (this.filter === 'trash') {
      iconButton(parent, 'undo-2', t('board.restoreSelected'), () => {
        void this.plugin.restoreFromTrash(this.unlockedSelectedIds()).then(() => this.finishBulk());
      });
      iconButton(parent, 'trash-2', t('board.deleteSelectedPermanently'), () => {
        this.confirmPermanentDelete([...this.selected]);
      });
    } else if (this.filter === 'archive') {
      iconButton(parent, 'archive-restore', t('board.unarchiveSelected'), () => {
        void this.plugin
          .mutateNotes(
            this.unlockedSelectedIds(),
            (note) => {
              note.archived = false;
            },
            {
              message: t('board.notesUnarchived', { count: this.unlockedSelectedIds().length }),
              undoable: true,
            },
          )
          .then(() => this.finishBulk());
      });
      iconButton(parent, 'trash-2', t('board.moveSelectedToTrash'), () => {
        void this.plugin.moveToTrash(this.unlockedSelectedIds()).then(() => this.finishBulk());
      });
    } else {
      const selectedNotes = this.plugin.data.notes.filter((note) => this.selected.has(note.id));
      const allPinned = selectedNotes.length > 0 && selectedNotes.every((note) => note.pinned);
      iconButton(
        parent,
        allPinned ? 'pin-off' : 'pin',
        allPinned ? t('board.unpinSelected') : t('board.pinSelected'),
        () => {
          const ids = this.unlockedSelectedIds();
          void this.plugin
            .mutateNotes(
              ids,
              (note) => {
                note.pinned = !allPinned;
              },
              {
                message: allPinned
                  ? t('board.notesUnpinned', { count: ids.length })
                  : t('board.notesPinned', { count: ids.length }),
                undoable: true,
              },
            )
            .then(() => this.finishBulk());
        },
      );
      iconButton(parent, 'tag', t('board.applyLabels'), () => this.openBulkLabelPicker());
      {
        const allLocked = selectedNotes.length > 0 && selectedNotes.every((note) => note.locked);
        iconButton(
          parent,
          allLocked ? 'lock-open' : 'lock',
          allLocked ? t('board.unlockSelected') : t('board.lockSelected'),
          () => {
            void (async () => {
              if (!(await this.plugin.requirePrivateUnlock())) return;
              const ids = [...this.selected];
              await this.plugin.mutateNotes(
                ids,
                (note) => {
                  note.locked = !allLocked;
                },
                {
                  message: t(allLocked ? 'notice.notesUnlocked' : 'notice.notesLocked', {
                    count: ids.length,
                  }),
                  undoable: true,
                },
              );
              this.finishBulk();
            })();
          },
        );
      }
      iconButton(parent, 'archive', t('board.archiveSelected'), () => {
        void this.plugin
          .mutateNotes(
            this.unlockedSelectedIds(),
            (note) => {
              note.archived = true;
            },
            {
              message: t('board.notesArchived', { count: this.unlockedSelectedIds().length }),
              undoable: true,
            },
          )
          .then(() => this.finishBulk());
      });
      iconButton(parent, 'trash-2', t('board.moveSelectedToTrash'), () => {
        void this.plugin.moveToTrash(this.unlockedSelectedIds()).then(() => this.finishBulk());
      });
    }
    iconButton(parent, 'x', t('board.clearSelection'), () => {
      this.selected.clear();
      this.syncSelectionDom();
    });
  }

  private finishBulk(): void {
    this.selected.clear();
    this.render();
  }

  /**
   * Ends the selection after a card-level operation on a note that was
   * selected when the operation started, so the bulk bar dismisses
   * itself instead of lingering over done work. The was-selected flag
   * is captured at click time because the operation's own re-render
   * may already prune the note from the selection.
   */
  private finishSelectionFor(wasSelected: boolean): void {
    if (!wasSelected) return;
    this.selected.clear();
    this.render();
  }

  private confirmPermanentDelete(ids: string[]): void {
    const affectsSelection = ids.some((id) => this.selected.has(id));
    new ConfirmModal(
      this.app,
      ids.length === 1
        ? t('confirm.deleteNoteTitle')
        : t('confirm.deleteNotesTitle', { count: ids.length }),
      t('confirm.cannotBeUndone'),
      async () => {
        await this.plugin.permanentlyDelete(ids);
        if (affectsSelection) this.finishBulk();
      },
    ).open();
  }

  private openBulkLabelPicker(): void {
    const ids = this.unlockedSelectedIds();
    const selectedNotes = this.plugin.data.notes.filter((note) => ids.includes(note.id));
    const common = selectedNotes.length
      ? selectedNotes[0].labels.filter((label) =>
          selectedNotes.every((note) => note.labels.includes(label)),
        )
      : [];
    new LabelPickerModal(
      this.app,
      this.plugin.data.labels,
      common,
      async (labels) => {
        await this.plugin.mutateNotes(
          ids,
          (note) => {
            note.labels = labels;
          },
          { message: t('board.labelsUpdatedOn', { count: ids.length }), undoable: true },
        );
        this.finishBulk();
      },
      this.plugin,
    ).open();
  }

  // ---------------------------------------------------------------------------
  // Note filtering and rendering
  // ---------------------------------------------------------------------------

  private getVisibleNotes(): Note[] {
    const settings = this.plugin.data.settings;
    const cacheKey = JSON.stringify([
      this.plugin.noteDataRevision,
      this.filter,
      this.searchText,
      settings.sortMode,
      settings.sortDescending,
      this.plugin.isVaultUnlocked(),
    ]);
    if (this.visibleNotesCache && this.visibleNotesCacheKey === cacheKey) {
      return this.visibleNotesCache;
    }
    const parsed = parseQuery(this.searchText);
    let notes = this.plugin.data.notes.filter((note) => {
      // Private-vault notes are invisible outside the vault view.
      if (note.privateNote && this.filter !== 'private') return false;
      switch (this.filter) {
        case 'private':
          return note.privateNote && !note.trashed;
        case 'notes':
          // A search from the Notes view also covers archived notes, like
          // Keep. Without a query the board stays clean and shows active notes.
          return this.searchText.trim() ? !note.trashed : !note.archived && !note.trashed;
        case 'reminders':
          return !!note.reminderAt || (!!note.reminderFollowUpAt && !note.reminderFollowUpNotified);
        case 'archive':
          return note.archived && !note.trashed;
        case 'trash':
          return note.trashed;
        default:
          // Label views include archived notes so imported archives remain
          // browsable by category. Trash is still excluded.
          return !note.trashed && note.labels.includes(this.filter.slice(6));
      }
    });

    // Free-text search runs through the inverted index (relevance order);
    // label/color/is: filters narrow the candidate set first.
    let ranked: Note[] | null = null;
    if (this.searchText.trim()) {
      notes = notes.filter((note) => matchesStructuralFilters(note, parsed));
      const phrases = extractPhrases(this.searchText);
      if (parsed.tokens.length || phrases.length) {
        this.plugin.ensureSearchIndex();
        ranked = this.plugin.searchIndex.search(notes, { tokens: parsed.tokens, phrases }, (id) =>
          this.plugin.noteById(id),
        );
      }
    }

    if (this.filter === 'reminders') {
      if (ranked) {
        const ids = new Set(ranked.map((note) => note.id));
        notes = notes.filter((note) => ids.has(note.id));
      }
      notes.sort((a, b) => reminderDate(a) - reminderDate(b));
      this.visibleNotesCacheKey = cacheKey;
      this.visibleNotesCache = notes;
      return notes;
    }
    if (this.filter === 'trash') {
      if (ranked) {
        const ids = new Set(ranked.map((note) => note.id));
        notes = notes.filter((note) => ids.has(note.id));
      }
      notes.sort((a, b) => (b.trashedAt ?? 0) - (a.trashedAt ?? 0));
      this.visibleNotesCacheKey = cacheKey;
      this.visibleNotesCache = notes;
      return notes;
    }
    // Relevance order wins for free-text searches in custom sort mode.
    if (ranked && settings.sortMode === 'custom') {
      this.visibleNotesCacheKey = cacheKey;
      this.visibleNotesCache = ranked;
      return ranked;
    }
    const pool = ranked ?? notes;
    const result =
      this.filter === 'archive' && settings.sortMode === 'custom'
        ? sortNotes(pool, 'modified', true, false)
        : sortNotes(pool, settings.sortMode, settings.sortDescending, true);
    this.visibleNotesCacheKey = cacheKey;
    this.visibleNotesCache = result;
    return result;
  }

  private renderNotes(): void {
    if (!this.notesHost) return;
    this.richObserver?.disconnect();
    this.richObserver = null;
    this.cardBatchObserver?.disconnect();
    this.cardBatchObserver = null;
    this.activeRenderGroups.clear();
    this.clearDatabaseRendering();
    this.richQueue = [];
    this.richQueued.clear();
    this.closeSortMenu();
    this.plainCards.clear();
    this.notesHost.empty();
    this.notesHost.toggleClass('is-list-layout', this.plugin.data.settings.layout === 'list');
    this.notesHost.toggleClass('is-table-layout', this.plugin.data.settings.layout === 'table');
    this.notesHost.toggleClass('has-selection', this.selected.size > 0);
    if (!this.plugin.storageInitializationFinished) {
      this.renderBoardLoadingState();
      return;
    }
    if (this.filter === 'private' && !this.plugin.isVaultUnlocked()) {
      this.renderVaultLocked();
      return;
    }
    const notes = this.getVisibleNotes();
    if (!notes.length) {
      this.renderEmptyState();
      return;
    }

    if (this.filter === 'reminders') {
      this.renderReminderGroups(notes);
      this.observePlainCards();
      return;
    }

    if (this.plugin.data.settings.layout === 'table') {
      this.renderDatabase(notes);
      return;
    }

    const usePinnedGroups =
      (this.filter === 'notes' || this.filter.startsWith('label:')) &&
      !this.searchText.trim() &&
      this.plugin.data.settings.sortMode === 'custom';
    if (usePinnedGroups) {
      const pinned = notes.filter((note) => note.pinned);
      const other = notes.filter((note) => !note.pinned);
      this.renderGroups([
        { title: pinned.length ? t('board.groupPinned') : '', notes: pinned },
        { title: other.length && pinned.length ? t('board.groupOthers') : '', notes: other },
      ]);
    } else {
      this.renderGroups([{ title: '', notes }]);
    }
    this.observePlainCards();
  }

  /**
   * Database table view (Notion-style): live properties per note with
   * inline status/priority editing and computed progress/link columns.
   */
  private getInboundLinkCounts(): Map<string, number> {
    const revision = this.plugin.noteDataRevision;
    if (!this.inboundLinkCache || this.inboundLinkCacheRevision !== revision) {
      this.inboundLinkCache = buildInboundLinkCounts(this.plugin.data.notes);
      this.inboundLinkCacheRevision = revision;
    }
    return this.inboundLinkCache;
  }

  private getDatabaseRows(notes: Note[]): Note[] {
    const key = JSON.stringify([
      this.plugin.noteDataRevision,
      this.filter,
      this.searchText,
      this.tableSortKey,
      this.tableSortDir,
    ]);
    if (this.databaseRowsCache && this.databaseRowsCacheKey === key) {
      return this.databaseRowsCache;
    }

    const statusRank = (note: Note): number => {
      const at = (NOTE_STATUSES as readonly string[]).indexOf(note.status ?? 'inbox');
      return at === -1 ? 0 : at;
    };
    const progressOf = (note: Note): number =>
      note.checklist.length
        ? note.checklist.filter((i) => i.checked).length / note.checklist.length
        : 0;
    const rows = [...notes];
    if (this.tableSortKey) {
      const key = this.tableSortKey;
      const dir = this.tableSortDir;
      const value = (note: Note): number | string => {
        switch (key) {
          case 'status':
            return statusRank(note);
          case 'priority':
            return note.priority ?? 0;
          case 'due':
            return note.reminderAt ? reminderDate(note) : Number.POSITIVE_INFINITY;
          case 'updated':
            return note.updatedAt;
          case 'progress':
            return progressOf(note);
          default:
            return noteDisplayTitle(note).toLocaleLowerCase();
        }
      };
      rows.sort((a, b) => {
        const va = value(a);
        const vb = value(b);
        const cmp = typeof va === 'string' ? va.localeCompare(vb as string) : va - (vb as number);
        return cmp * dir;
      });
    }
    this.databaseRowsCacheKey = key;
    this.databaseRowsCache = rows;
    return rows;
  }

  private clearDatabaseRendering(): void {
    this.databaseBatchObserver?.disconnect();
    this.databaseBatchObserver = null;
    this.databaseBatchSentinel = null;
    this.databaseBatchLoadMore = null;
    if (this.databaseFallbackTimer !== null) {
      window.clearTimeout(this.databaseFallbackTimer);
      this.databaseFallbackTimer = null;
    }
  }

  private observeDatabaseSentinel(sentinel: HTMLElement, loadMore: () => void): void {
    this.databaseBatchSentinel = sentinel;
    this.databaseBatchLoadMore = loadMore;
    if (typeof IntersectionObserver === 'undefined') {
      if (this.databaseFallbackTimer !== null) window.clearTimeout(this.databaseFallbackTimer);
      this.databaseFallbackTimer = window.setTimeout(() => {
        this.databaseFallbackTimer = null;
        if (this.databaseBatchSentinel === sentinel && sentinel.isConnected) {
          const callback = this.databaseBatchLoadMore;
          this.databaseBatchLoadMore = null;
          callback?.();
        }
      }, 80);
      return;
    }
    if (!this.databaseBatchObserver) {
      this.databaseBatchObserver = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (!entry.isIntersecting || entry.target !== this.databaseBatchSentinel) continue;
            this.databaseBatchObserver?.unobserve(entry.target);
            const callback = this.databaseBatchLoadMore;
            this.databaseBatchLoadMore = null;
            callback?.();
          }
        },
        { root: this.mainEl, rootMargin: '800px 0px', threshold: 0 },
      );
    }
    this.databaseBatchObserver.observe(sentinel);
  }

  /**
   * Database table view (Notion-style). Only rows near the viewport are
   * materialized; this bounds DOM size instead of slowly building 10k rows
   * in the background regardless of whether the user scrolls there.
   */
  private renderDatabase(notes: Note[]): void {
    if (!this.notesHost) return;
    this.clearDatabaseRendering();
    const inbound = this.getInboundLinkCounts();
    const rows = this.getDatabaseRows(notes);

    const wrap = this.notesHost.createDiv({ cls: 'mb-db-wrap' });
    const table = wrap.createEl('table', { cls: 'mb-db-table' });
    const headRow = table.createEl('thead').createEl('tr');
    const columns: Array<{
      key: 'title' | 'status' | 'priority' | 'due' | 'updated' | 'progress' | null;
      label: string;
    }> = [
      { key: 'title', label: t('db.title') },
      { key: 'status', label: t('db.status') },
      { key: 'priority', label: t('db.priority') },
      { key: null, label: t('db.labels') },
      { key: 'due', label: t('db.due') },
      { key: 'progress', label: t('db.progress') },
      { key: null, label: t('db.links') },
      { key: 'updated', label: t('db.updated') },
    ];
    for (const column of columns) {
      const th = headRow.createEl('th');
      if (!column.key) {
        th.setText(column.label);
        continue;
      }
      const button = th.createEl('button', {
        cls: 'mb-db-sort',
        text: column.label,
        attr: { type: 'button' },
      });
      if (this.tableSortKey === column.key) {
        button.createSpan({
          cls: 'mb-db-sort-arrow',
          text: this.tableSortDir === 1 ? ' ↑' : ' ↓',
        });
      }
      const key = column.key;
      button.addEventListener('click', () => {
        if (this.tableSortKey === key) {
          this.tableSortDir = this.tableSortDir === 1 ? -1 : 1;
        } else {
          this.tableSortKey = key;
          this.tableSortDir = 1;
        }
        this.renderNotes();
      });
    }

    const body = table.createEl('tbody');
    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const priorityNames = ['none', 'low', 'medium', 'high'];
    const sentinel = wrap.createDiv({
      cls: 'mb-db-load-sentinel',
      attr: { 'aria-hidden': 'true' },
    });
    let rowIndex = 0;

    const renderRow = (note: Note): void => {
      const row = body.createEl('tr', { cls: 'mb-db-row', attr: { 'data-note-id': note.id } });
      row.addEventListener('click', (event) => {
        if ((event.target as Element).closest('select, button.mb-db-sort')) return;
        this.plugin.openEditor(cloneNote(note));
      });

      const titleCell = row.createEl('td', { cls: 'mb-db-title-cell' });
      if (note.pinned) {
        const pinIcon = titleCell.createSpan({ cls: 'mb-db-pin' });
        setIcon(pinIcon, 'pin');
      }
      titleCell.createSpan({
        cls: 'mb-db-title',
        text: note.title.trim() || t('focus.untitled'),
      });

      const statusCell = row.createEl('td');
      const statusSelect = statusCell.createEl('select', {
        cls: 'mb-db-select',
        attr: { 'aria-label': t('db.status'), ...(note.locked ? { disabled: '' } : {}) },
      });
      for (const status of NOTE_STATUSES) {
        statusSelect.createEl('option', { attr: { value: status }, text: t(`status.${status}`) });
      }
      statusSelect.value = note.status ?? 'inbox';
      statusSelect.addEventListener('change', () => {
        const value = statusSelect.value as NoteStatus;
        void this.plugin.mutateNotes(
          [note.id],
          (target) => {
            target.status = value === 'inbox' ? undefined : value;
          },
          { undoable: true },
        );
      });

      const priorityCell = row.createEl('td');
      const prioritySelect = priorityCell.createEl('select', {
        cls: 'mb-db-select',
        attr: { 'aria-label': t('db.priority'), ...(note.locked ? { disabled: '' } : {}) },
      });
      priorityNames.forEach((name, index) => {
        prioritySelect.createEl('option', {
          attr: { value: String(index) },
          text: t(`priority.${name}`),
        });
      });
      prioritySelect.value = String(note.priority ?? 0);
      prioritySelect.addEventListener('change', () => {
        const value = Number(prioritySelect.value);
        void this.plugin.mutateNotes(
          [note.id],
          (target) => {
            target.priority = value === 0 ? undefined : value;
          },
          { undoable: true },
        );
      });

      row.createEl('td', {
        cls: 'mb-db-labels',
        text: note.labels.length ? note.labels.join(', ') : '—',
      });

      const dueCell = row.createEl('td', { cls: 'mb-db-due' });
      if (note.reminderAt) {
        const overdue = reminderDate(note) < startOfToday && !note.trashed;
        dueCell.createSpan({
          cls: overdue ? 'is-overdue' : '',
          text: friendlyDate(note.reminderAt),
        });
      } else {
        dueCell.setText('—');
      }

      const progressCell = row.createEl('td', { cls: 'mb-db-progress-cell' });
      if (note.checklist.length) {
        const done = note.checklist.filter((i) => i.checked).length;
        const pct = Math.round((done / note.checklist.length) * 100);
        const bar = progressCell.createDiv({ cls: 'mb-db-progress' });
        bar.createDiv({ cls: 'mb-db-progress-fill', attr: { style: `width:${pct}%` } });
        progressCell.createSpan({
          cls: 'mb-db-progress-text',
          text: `${done}/${note.checklist.length}`,
        });
      } else {
        progressCell.setText('—');
      }

      row.createEl('td', {
        cls: 'mb-db-links',
        text: `${countOutboundLinks(note)} / ${inbound.get(note.id) ?? 0}`,
      });
      row.createEl('td', { cls: 'mb-db-updated', text: relativeAge(note.updatedAt) });
    };

    let batchTarget = 0;
    const appendRows = (): void => {
      if (batchTarget <= rowIndex) {
        batchTarget = batchEnd(rowIndex, rows.length, DATABASE_RENDER_BATCH_SIZE);
      }
      const batchLimit = batchTarget;
      const startedAt = performance.now();
      let rendered = 0;
      while (
        rowIndex < batchLimit &&
        (rendered === 0 || performance.now() - startedAt < RENDER_FRAME_BUDGET_MS)
      ) {
        renderRow(rows[rowIndex]);
        rowIndex += 1;
        rendered += 1;
      }
      if (rowIndex < batchLimit) {
        // Budget cut the batch short: finish it in follow-up tasks instead
        // of waiting for the sentinel to approach the viewport.
        window.setTimeout(() => {
          if (sentinel.isConnected) appendRows();
        }, 0);
      } else if (rowIndex < rows.length) {
        this.observeDatabaseSentinel(sentinel, appendRows);
      } else {
        sentinel.remove();
        this.databaseBatchSentinel = null;
        this.databaseBatchLoadMore = null;
      }
    };
    appendRows();
  }

  /** Small startup placeholder while the canonical Markdown index is loaded. */
  private renderBoardLoadingState(): void {
    if (!this.notesHost) return;
    const loading = this.notesHost.createDiv({
      cls: 'mb-loading-state',
      attr: { role: 'status', 'aria-live': 'polite' },
    });
    loading.createDiv({ cls: 'mb-loading-spinner', attr: { 'aria-hidden': 'true' } });
    loading.createEl('p', { text: t('board.loadingNotes') });
  }

  /** Locked-vault placeholder shown instead of private notes. */
  private renderVaultLocked(): void {
    if (!this.notesHost) return;
    const box = this.notesHost.createDiv({ cls: 'mb-vault-locked' });
    const icon = box.createDiv({ cls: 'mb-vault-locked-icon' });
    setIcon(icon, 'lock');
    box.createEl('h3', { text: t('private.lockedHeading') });
    box.createEl('p', { text: t('private.lockedDesc') });
    const unlock = box.createEl('button', {
      cls: 'mb-primary-button',
      text: t('private.unlockButton'),
      attr: { type: 'button' },
    });
    unlock.addEventListener('click', () => {
      void this.plugin.requirePrivateUnlock().then((ok) => {
        if (ok) this.render();
      });
    });
  }

  private renderReminderGroups(notes: Note[]): void {
    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const endOfToday = startOfToday + 24 * 60 * 60 * 1000;
    const week = endOfToday + 7 * 24 * 60 * 60 * 1000;
    const groups: NoteGroup[] = [
      { title: t('board.groupOverdue'), notes: [], className: 'is-overdue' },
      { title: t('date.today'), notes: [] },
      { title: t('board.groupNext7Days'), notes: [] },
      { title: t('board.groupLater'), notes: [] },
    ];
    for (const note of notes) {
      const due = reminderDate(note);
      if (due < startOfToday) groups[0].notes.push(note);
      else if (due < endOfToday) groups[1].notes.push(note);
      else if (due < week) groups[2].notes.push(note);
      else groups[3].notes.push(note);
    }
    this.renderGroups(groups.filter((group) => group.notes.length));
  }

  /** Render every note in scope — the whole collection, no pagination. */
  private renderGroups(groups: NoteGroup[]): void {
    for (const group of groups) {
      if (group.notes.length) this.renderGroup(group.title, group.notes, group.className);
    }
  }

  private renderEmptyState(): void {
    if (!this.notesHost) return;
    const empty = this.notesHost.createDiv({ cls: 'mb-empty-state' });
    const icon = empty.createDiv({ cls: 'mb-empty-icon' });
    setIcon(
      icon,
      this.filter === 'trash'
        ? 'trash-2'
        : this.filter === 'archive'
          ? 'archive'
          : this.filter === 'private'
            ? 'lock'
            : this.filter === 'reminders'
              ? 'bell'
              : 'my-board-logo',
    );
    const searching = !!this.searchText.trim();
    const title = searching
      ? t('board.emptySearchTitle')
      : this.filter === 'trash'
        ? t('board.emptyTrashTitle')
        : this.filter === 'archive'
          ? t('board.emptyArchiveTitle')
          : this.filter === 'reminders'
            ? t('board.emptyRemindersTitle')
            : this.filter === 'private'
              ? t('sidebar.privateVault')
              : t('board.emptyNotesTitle');
    empty.createEl('h3', { text: title });
    empty.createEl('p', {
      text: searching
        ? t('board.emptySearchBody')
        : this.filter === 'trash'
          ? t('board.emptyTrashBody')
          : this.filter === 'archive'
            ? t('board.emptyArchiveBody')
            : this.filter === 'reminders'
              ? t('board.emptyRemindersBody')
              : this.filter === 'private'
                ? t('board.vaultEmpty')
                : t('board.emptyNotesBody'),
    });
    if (!searching && (this.filter === 'notes' || this.filter.startsWith('label:'))) {
      const create = empty.createEl('button', {
        cls: 'mb-primary-button',
        text: t('board.createNote'),
        attr: { type: 'button' },
      });
      create.addEventListener('click', () =>
        this.plugin.openEditor(
          makeNote(this.plugin.nextOrder(), this.plugin.data.settings.defaultColor),
        ),
      );
    }
  }

  private renderGroup(title: string, notes: Note[], className = ''): void {
    if (!this.notesHost) return;
    if (title) {
      const heading = this.notesHost.createDiv({
        cls: `mb-group-title ${className}`.trim(),
        text: `${title} · ${notes.length}`,
      });
      heading.setAttr('role', 'heading');
    }

    const grid = this.notesHost.createDiv({ cls: 'mb-note-grid' });
    const listLayout = this.plugin.data.settings.layout === 'list';
    const columns: HTMLElement[] = [];
    const heights: number[] = [];
    let columnWidth = 0;

    if (!listLayout) {
      const hostWidth = this.boardWidth();
      const columnCount = masonryColumnCount(
        hostWidth,
        this.masonryColumns,
        densityTargetWidth(this.plugin.data.settings.boardDensity),
      );
      this.masonryColumns = columnCount;
      if (hostWidth) this.masonryWidth = hostWidth;
      for (let i = 0; i < columnCount; i += 1) {
        columns.push(grid.createDiv({ cls: 'mb-masonry-col' }));
        heights.push(0);
      }
      this.groupNotes.set(grid, notes);
      columnWidth =
        columnCount > 0
          ? Math.max(180, (hostWidth - (columnCount - 1) * MASONRY_GAP) / columnCount)
          : 250;
    }

    // Only materialize the first screenful plus a small scroll buffer. This
    // keeps DOM size, listeners, accessibility nodes and layout work bounded
    // instead of creating a node for every note in a large archive at once.
    const sentinel = this.notesHost.createDiv({
      cls: 'mb-note-load-sentinel',
      attr: { 'aria-hidden': 'true' },
    });
    const state: GroupRenderState = {
      notes,
      grid,
      columns,
      heights,
      columnWidth,
      cursor: 0,
      batchTarget: 0,
      sentinel,
      listLayout,
    };
    this.activeRenderGroups.set(sentinel, state);
    this.renderNextGroupBatch(state);
  }

  private observeGroupSentinel(sentinel: HTMLElement): void {
    if (typeof IntersectionObserver === 'undefined') {
      // Old webviews get a conservative timer fallback rather than losing
      // access to notes after the first batch.
      window.setTimeout(() => {
        const state = this.activeRenderGroups.get(sentinel);
        if (state && sentinel.isConnected) this.renderNextGroupBatch(state);
      }, 80);
      return;
    }
    if (!this.cardBatchObserver) {
      this.cardBatchObserver = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            const target = entry.target as HTMLElement;
            const state = this.activeRenderGroups.get(target);
            if (!state) continue;
            this.cardBatchObserver?.unobserve(target);
            this.renderNextGroupBatch(state);
          }
        },
        { root: this.mainEl, rootMargin: '800px 0px', threshold: 0 },
      );
    }
    this.cardBatchObserver.observe(sentinel);
  }

  private renderNextGroupBatch(state: GroupRenderState): void {
    if (!state.grid.isConnected || state.cursor >= state.notes.length) {
      state.sentinel.remove();
      this.activeRenderGroups.delete(state.sentinel);
      return;
    }
    if (state.batchTarget <= state.cursor) {
      state.batchTarget = batchEnd(state.cursor, state.notes.length, CARD_RENDER_BATCH_SIZE);
    }
    const end = state.batchTarget;
    const startedAt = performance.now();
    let rendered = 0;
    while (
      state.cursor < end &&
      (rendered === 0 || performance.now() - startedAt < RENDER_FRAME_BUDGET_MS)
    ) {
      const note = state.notes[state.cursor];
      if (state.listLayout) {
        void this.renderNoteCard(state.grid, note);
      } else {
        let shortest = 0;
        for (let i = 1; i < state.heights.length; i += 1) {
          if (state.heights[i] < state.heights[shortest]) shortest = i;
        }
        void this.renderNoteCard(state.columns[shortest], note);
        state.heights[shortest] += estimateCardHeight(note, state.columnWidth) + MASONRY_GAP;
      }
      state.cursor += 1;
      rendered += 1;
    }

    if (state.cursor < end) {
      // The frame budget cut this batch short. Finish the batch in follow-up
      // tasks; gating the remainder on sentinel proximity could strand a
      // nearly empty board when the first slice does not fill the viewport.
      window.setTimeout(() => {
        if (state.grid.isConnected) this.renderNextGroupBatch(state);
      }, 0);
    } else if (state.cursor < state.notes.length) {
      this.observeGroupSentinel(state.sentinel);
    } else {
      state.sentinel.remove();
      this.activeRenderGroups.delete(state.sentinel);
    }
  }

  private scheduleGroupRedeal(grid: HTMLElement, delay: number): void {
    const existing = this.redealTimers.get(grid);
    if (existing !== undefined) window.clearTimeout(existing);
    const timer = window.setTimeout(() => {
      this.redealTimers.delete(grid);
      if (grid.isConnected) this.redealGroup(grid);
    }, delay);
    this.redealTimers.set(grid, timer);
  }

  /**
   * Move a group's existing card nodes into the shortest columns by their
   * true heights. All heights are read first (one layout), then written
   * (moves only), so this stays cheap even for ~2,000 cards.
   */
  private redealGroup(grid: HTMLElement, columnCount?: number, restoreScroll = true): void {
    const notes = this.groupNotes.get(grid);
    if (!notes) return;
    let columns = [...grid.querySelectorAll<HTMLElement>(':scope > .mb-masonry-col')];
    if (!columns.length) return;
    if (columnCount && columnCount > 0) {
      while (columns.length < columnCount) {
        columns.push(grid.createDiv({ cls: 'mb-masonry-col' }));
      }
    }
    const activeColumns = columnCount && columnCount > 0 ? columns.slice(0, columnCount) : columns;
    const byId = new Map<string, HTMLElement>();
    grid
      .querySelectorAll<HTMLElement>('.mb-note-card[data-note-id]')
      .forEach((node) => byId.set(node.dataset.noteId ?? '', node));
    const measured = new Map<string, number>();
    for (const [id, node] of byId) measured.set(id, node.offsetHeight);

    const scrollTop = this.mainEl?.scrollTop ?? 0;
    const heights = activeColumns.map(() => 0);
    for (const note of notes) {
      const card = byId.get(note.id);
      if (!card) continue;
      let shortest = 0;
      for (let i = 1; i < heights.length; i += 1) {
        if (heights[i] < heights[shortest]) shortest = i;
      }
      activeColumns[shortest].appendChild(card);
      heights[shortest] += (measured.get(note.id) ?? 200) + MASONRY_GAP;
    }
    // Drop surplus column containers emptied by the move (shrink case).
    if (activeColumns.length < columns.length) {
      for (const extra of columns.slice(activeColumns.length)) extra.remove();
    }
    if (restoreScroll && scrollTop > 0) {
      window.requestAnimationFrame(() => {
        if (this.mainEl) this.mainEl.scrollTop = scrollTop;
      });
    }
  }

  private maybeRedealAfterUpgrade(card: HTMLElement): void {
    const grid = card.closest<HTMLElement>('.mb-note-grid');
    if (!grid || !this.groupNotes.has(grid)) return;
    // A Markdown upgrade can change card height. Coalesce any cluster of
    // upgrades into one measurement/redeal after scrolling settles; measuring
    // every column for every card turns a long archive into repeated O(N) work.
    this.scheduleGroupRedeal(grid, 350);
  }

  /**
   * Cards start as cheap plain-text previews; the ones near the viewport
   * are upgraded to fully rich Markdown rendering as they approach. This
   * is what makes rendering the whole collection affordable.
   */
  private observePlainCards(): void {
    if (!this.plainCards.size) return;
    this.richQueue = [];
    this.richQueued.clear();
    this.richObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const id = (entry.target as HTMLElement).dataset.noteId;
          if (id && !this.richQueued.has(id)) {
            this.richQueued.add(id);
            this.richQueue.push(id);
          }
        }
        this.scheduleRichDrain();
      },
      { root: this.mainEl, rootMargin: '900px 0px 900px 0px', threshold: 0 },
    );
    for (const { card } of this.plainCards.values()) this.richObserver.observe(card);
  }

  /**
   * Drains the rich-upgrade queue a few cards per animation frame. A fast
   * scroll can intersect hundreds of cards at once; upgrading them all in
   * one task blocks scrolling (measured 65-125ms longtasks over a
   * 1,962-card Archive). Hover/focus upgrades bypass the queue entirely.
   */
  private scheduleRichDrain(): void {
    if (this.richRaf) return;
    this.richRaf = window.requestAnimationFrame(() => {
      this.richRaf = 0;
      const startedAt = performance.now();
      let upgraded = 0;
      while (
        this.richQueue.length &&
        (upgraded === 0 || performance.now() - startedAt < RENDER_FRAME_BUDGET_MS)
      ) {
        const id = this.richQueue.shift() ?? '';
        this.richQueued.delete(id);
        if (id) {
          this.upgradeCardToRich(id);
          upgraded += 1;
        }
      }
      if (this.richQueue.length) this.scheduleRichDrain();
    });
  }

  private upgradeCardToRich(noteId: string): void {
    const entry = this.plainCards.get(noteId);
    if (!entry) return;
    this.plainCards.delete(noteId);
    this.richObserver?.unobserve(entry.card);
    const before = entry.card.offsetHeight;
    entry.textEl.empty();
    entry.textEl.addClass('markdown-rendered');
    void MarkdownRenderer.render(this.app, entry.note.text, entry.textEl, '', this)
      .then(() => {
        if (!entry.card.isConnected) return;
        prettifyRenderedLinks(entry.textEl);
        const previewHost = entry.card.querySelector<HTMLElement>('.mb-link-previews');
        if (previewHost) {
          renderLinkPreviews(previewHost, extractUrls(entry.note.text), {
            fetchMeta: this.plugin.data.settings.linkPreviewFetch,
          });
        }
        if (Math.abs(entry.card.offsetHeight - before) > 48) {
          this.maybeRedealAfterUpgrade(entry.card);
        }
      })
      .catch(() => {
        entry.textEl.setText(plainPreviewText(entry.note.text));
      });
  }

  private renderNoteCard(parent: HTMLElement, note: Note): Promise<void> {
    const selected = this.selected.has(note.id);
    const card = parent.createDiv({
      cls:
        `mb-note-card mb-color-${note.color} ` +
        `${note.cardSize ? `mb-card-size-${note.cardSize}` : ''} ${selected ? 'is-selected' : ''} ${note.locked ? 'is-locked' : ''}`,
      attr: {
        tabindex: '0',
        role: 'button',
        'aria-label': t('card.openNote', { title: noteDisplayTitle(note) }),
        'data-note-id': note.id,
      },
    });
    card.dataset.noteId = note.id;
    card.addEventListener('focus', () => {
      this.focusedNoteId = note.id;
      this.upgradeCardToRich(note.id);
    });
    card.addEventListener('click', (event) => {
      if (
        event.target instanceof Element &&
        event.target.closest(
          'button, input, a, audio, video, .mb-check-row, .mb-label-chip, .mb-attachment-image',
        )
      ) {
        return;
      }
      if (Date.now() < this.suppressClickUntil) {
        event.preventDefault();
        return;
      }
      if (this.selected.size || event.shiftKey || event.metaKey || event.ctrlKey) {
        this.toggleSelected(note.id);
        return;
      }
      this.plugin.openEditor(cloneNote(note));
    });
    card.addEventListener('keydown', (event) => {
      if (event.target !== card) return;
      if (event.key === 'Enter' && event.shiftKey) {
        event.preventDefault();
        new QuickViewModal(this.app, this.plugin, note.id).open();
        return;
      }
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        this.plugin.openEditor(cloneNote(note));
      }
      if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
        const reorderable =
          this.plugin.data.settings.sortMode === 'custom' &&
          (this.filter === 'notes' || this.filter.startsWith('label:')) &&
          !note.archived &&
          !note.pinned &&
          !note.locked &&
          !note.trashed;
        if (!reorderable) return;
        event.preventDefault();
        const visible = this.getVisibleNotes();
        const at = visible.findIndex((item) => item.id === note.id);
        const other = visible[at + (event.key === 'ArrowUp' ? -1 : 1)];
        if (other) void this.plugin.moveNote(note.id, other.id, event.key === 'ArrowUp');
      }
      if (event.key.toLowerCase() === 'x') {
        event.preventDefault();
        this.toggleSelected(note.id);
      }
    });
    this.attachLongPress(card, note);

    const select = card.createEl('button', {
      cls: `mb-select-note ${selected ? 'is-selected' : ''}`,
      attr: {
        type: 'button',
        'aria-label': selected ? t('card.deselectNote') : t('card.selectNote'),
        title: selected ? 'Deselect' : 'Select',
      },
    });
    if (selected) setIcon(select, 'check');
    select.addEventListener('click', (event) => {
      event.stopPropagation();
      this.toggleSelected(note.id);
    });

    if (
      !note.archived &&
      !note.pinned &&
      !note.locked &&
      !note.trashed &&
      (this.filter === 'notes' || this.filter.startsWith('label:')) &&
      this.plugin.data.settings.sortMode === 'custom'
    ) {
      // Google Keep drags from the card body itself; no grip handle
      // competing for the title's first words.
      this.attachPointerReorder(card, card, note.id, true);
    }

    if (note.pinned && !note.trashed) {
      const pin = card.createDiv({
        cls: 'mb-card-pin',
        attr: { 'aria-label': t('board.groupPinned') },
      });
      setIcon(pin, 'pin');
    }

    // Google Keep opens a note with its first image at the top, full-bleed.
    const heroPaths = this.renderCardHero(card, note);

    if (note.title.trim()) {
      card.createEl('h3', { cls: 'mb-note-title', text: note.title });
    }

    const rendered: Promise<void> = Promise.resolve();
    if (note.text.trim()) {
      const textEl = card.createDiv({ cls: 'mb-note-text' });
      textEl.setText(plainPreviewText(note.text));
      this.plainCards.set(note.id, { note, card, textEl });
    }

    if (note.checklist.length) {
      this.renderCardChecklist(card, note);
    }

    this.renderAttachments(card, note, heroPaths);

    const linkUrls = extractUrls(note.text);
    if (linkUrls.length) {
      const previews = card.createDiv({ cls: 'mb-link-previews' });
      // Render stable URL/domain placeholders immediately. OpenGraph network
      // fetches are started only when this card is upgraded near the viewport.
      renderLinkPreviews(previews, linkUrls, { fetchMeta: false });
    }

    if ((note.reminderAt || note.reminderFollowUpAt) && !note.trashed) {
      const reminder = card.createDiv({ cls: 'mb-reminder-chip' });
      if (reminderDate(note) < Date.now()) reminder.addClass('is-overdue');
      const icon = reminder.createSpan();
      setIcon(icon, 'bell');
      const date = note.reminderAt ?? note.reminderFollowUpAt;
      const repeatLabel =
        note.reminderRepeat !== 'none' && note.reminderAt
          ? ` · ${t(`reminder.repeat.${note.reminderRepeat}`)}`
          : note.reminderFollowUpAt
            ? t('card.followUpSuffix')
            : '';
      reminder.createSpan({ text: `${friendlyDate(date)}${repeatLabel}` });
    }

    if (note.labels.length) {
      const labels = card.createDiv({ cls: 'mb-card-labels' });
      for (const label of note.labels) {
        const chip = labels.createEl('button', {
          cls: 'mb-label-chip',
          text: label,
          attr: { type: 'button', 'aria-label': t('card.filterByLabel', { label }) },
        });
        chip.addEventListener('click', (event) => {
          event.stopPropagation();
          this.filter = `label:${label}`;
          this.selected.clear();
          this.render();
        });
      }
    }

    const footer = card.createDiv({ cls: 'mb-card-footer' });
    const meta = footer.createDiv({ cls: 'mb-card-meta' });
    if (note.locked) {
      const lockIcon = meta.createSpan({ cls: 'mb-card-lock-icon' });
      setIcon(lockIcon, 'lock');
    }
    if (note.trashed && note.trashedAt) {
      meta.createSpan({
        text: this.plugin.data.settings.deleteTrashAfterSevenDays
          ? t('card.trashDaysLeft', { count: trashDaysLeft(note) })
          : t('card.inTrash'),
      });
    } else if (note.reminderAt) {
      meta.createSpan({ text: friendlyDate(note.reminderAt) });
    } else {
      meta.createSpan({ text: relativeAge(note.updatedAt) });
    }
    if (note.archived && !note.trashed && this.filter !== 'archive') {
      meta.createSpan({ cls: 'mb-archived-chip', text: t('card.archivedChip') });
    }

    const actions = footer.createDiv({ cls: 'mb-card-actions' });
    if (this.filter === 'trash') {
      iconButton(actions, 'undo-2', t('card.restoreNote'), () => {
        const wasSelected = this.selected.has(note.id);
        void this.plugin
          .restoreFromTrash([note.id])
          .then(() => this.finishSelectionFor(wasSelected));
      });
      iconButton(actions, 'trash-2', t('card.deletePermanently'), () => {
        this.confirmPermanentDelete([note.id]);
      });
      iconButton(actions, 'more-horizontal', t('card.moreActions'), (event) =>
        this.openNoteMenu(note, event),
      );
    } else if (this.filter === 'archive') {
      iconButton(actions, 'archive-restore', t('card.unarchiveNote'), () => {
        const wasSelected = this.selected.has(note.id);
        void this.plugin
          .mutateNotes(
            [note.id],
            (target) => {
              target.archived = false;
            },
            { message: t('card.noteUnarchived'), undoable: true },
          )
          .then(() => this.finishSelectionFor(wasSelected));
      });
      iconButton(actions, 'trash-2', t('card.moveToTrash'), () => {
        const wasSelected = this.selected.has(note.id);
        void this.plugin.moveToTrash([note.id]).then(() => this.finishSelectionFor(wasSelected));
      });
      iconButton(actions, 'more-horizontal', t('card.moreActions'), (event) =>
        this.openNoteMenu(note, event),
      );
    } else {
      iconButton(
        actions,
        note.pinned ? 'pin-off' : 'pin',
        note.pinned ? t('card.unpinNote') : t('card.pinNote'),
        () => {
          const wasSelected = this.selected.has(note.id);
          void this.plugin
            .mutateNotes(
              [note.id],
              (target) => {
                target.pinned = !target.pinned;
              },
              { message: targetPinnedLabel(note), undoable: true },
            )
            .then(() => this.finishSelectionFor(wasSelected));
        },
      );
      iconButton(actions, 'tag', t('card.editLabels'), () => {
        const wasSelected = this.selected.has(note.id);
        new LabelPickerModal(
          this.app,
          this.plugin.data.labels,
          note.labels,
          async (labels) => {
            await this.plugin.mutateNotes(
              [note.id],
              (target) => {
                target.labels = labels;
              },
              { message: t('card.labelsUpdated'), undoable: true },
            );
            this.finishSelectionFor(wasSelected);
          },
          this.plugin,
        ).open();
      });
      iconButton(
        actions,
        note.archived ? 'archive-restore' : 'archive',
        note.archived ? t('card.unarchiveNote') : t('card.archiveNote'),
        () => {
          const wasSelected = this.selected.has(note.id);
          void this.plugin
            .mutateNotes(
              [note.id],
              (target) => {
                target.archived = !target.archived;
              },
              {
                message: note.archived ? t('card.noteUnarchived') : t('card.noteArchived'),
                undoable: true,
              },
            )
            .then(() => this.finishSelectionFor(wasSelected));
        },
      );
      iconButton(actions, 'more-horizontal', t('card.moreActions'), (event) =>
        this.openNoteMenu(note, event),
      );
    }
    if (note.locked) {
      // Locked notes keep only the overflow menu (unlock lives there);
      // every direct edit action on the card is disabled.
      const buttons = actions.querySelectorAll<HTMLButtonElement>('button');
      buttons.forEach((button, index) => {
        if (index < buttons.length - 1) button.disabled = true;
      });
    }
    if (this.plainCards.has(note.id)) this.richObserver?.observe(card);
    return rendered;
  }

  private renderCardChecklist(card: HTMLElement, note: Note): void {
    const list = card.createDiv({ cls: 'mb-card-checklist' });
    const visibleItems = note.checklist.filter(
      (item) => this.plugin.data.settings.showCompletedChecklistItems || !item.checked,
    );
    const done = note.checklist.filter((item) => item.checked).length;
    const progress = list.createDiv({ cls: 'mb-checklist-progress' });
    progress.createSpan({ text: `${done}/${note.checklist.length}` });
    for (const item of visibleItems.slice(0, 8)) {
      const row = list.createDiv({
        cls: `mb-check-row ${item.checked ? 'is-checked' : ''}`,
      });
      row.style.paddingLeft = `${item.indent * 15}px`;
      const checkbox = row.createEl('input', {
        attr: {
          type: 'checkbox',
          'aria-label': t('card.markComplete', { text: item.text || t('card.item') }),
        },
      });
      checkbox.checked = item.checked;
      checkbox.disabled = note.locked;
      checkbox.addEventListener('click', (event) => event.stopPropagation());
      checkbox.addEventListener('change', (event) => {
        event.stopPropagation();
        void this.plugin.toggleChecklistItem(note.id, item.id, checkbox.checked, false).then(() => {
          row.toggleClass('is-checked', checkbox.checked);
          const nextDone = note.checklist.filter((entry) => entry.checked).length;
          progress.setText(`${nextDone}/${note.checklist.length}`);
          if (checkbox.checked && this.plugin.data.settings.moveCheckedToBottom) {
            this.renderNotes();
          }
          this.updateFocusedCard(note.id);
        });
      });
      row.createSpan({ text: item.text || ' ', cls: 'mb-check-text' });
    }
    const hidden = note.checklist.length - visibleItems.slice(0, 8).length;
    if (hidden > 0) {
      list.createDiv({ cls: 'mb-more-items', text: t('card.moreItems', { count: hidden }) });
    }
  }

  private updateFocusedCard(noteId: string): void {
    const card = this.notesHost?.querySelector<HTMLElement>(
      `[data-note-id="${CSS.escape(noteId)}"]`,
    );
    if (!card) return;
    const note = this.plugin.noteById(noteId);
    if (!note) return;
    const done = note.checklist.filter((item) => item.checked).length;
    const progress = card.querySelector('.mb-checklist-progress');
    if (progress) progress.setText(`${done}/${note.checklist.length}`);
  }

  /** First image attachment, shown full-bleed at the top of the card. */
  /**
   * Images lead the card like Google Keep: a single image is the
   * full-bleed hero; several sit side-by-side in a horizontally
   * scrollable strip (next image peeks in to invite scrolling).
   * Returns the attachment paths consumed by the hero area.
   */
  private renderCardHero(card: HTMLElement, note: Note): string[] {
    if (note.whiteboard) {
      const hero = card.createDiv({ cls: 'mb-card-hero-whiteboard' });
      void this.plugin.loadWhiteboardElements(note).then((elements) => {
        if (!hero.isConnected) return;
        // Thumbnail SVG generation is O(elements); cache by the cached
        // elements array identity so board re-renders stay cheap.
        const cached = this.whiteboardThumbCache.get(note.id);
        let svg: string;
        if (cached && cached.elements === elements) {
          svg = cached.svg;
        } else {
          svg = whiteboardThumbnailSvg(elements);
          if (this.whiteboardThumbCache.size > 100) this.whiteboardThumbCache.clear();
          this.whiteboardThumbCache.set(note.id, { elements, svg });
        }
        if (svg) {
          const parsed = new DOMParser().parseFromString(svg, 'image/svg+xml');
          hero.replaceChildren(hero.ownerDocument.importNode(parsed.documentElement, true));
        } else {
          hero.replaceChildren();
          hero.createDiv({
            cls: 'mb-card-hero-whiteboard-empty',
            text: t('card.blankWhiteboard'),
          });
        }
      });
      return [];
    }
    const images = note.attachments.filter((attachment) => {
      if (!attachment.mime.startsWith('image/')) return false;
      return this.app.vault.getAbstractFileByPath(attachment.path) instanceof TFile;
    });
    if (!images.length) return [];

    const viewerImages = images.map((attachment) => ({
      src: this.app.vault.getResourcePath(
        this.app.vault.getAbstractFileByPath(attachment.path) as TFile,
      ),
      name: attachment.name,
    }));
    const openImage = (viewerIndex: number) => (event: MouseEvent) => {
      event.stopPropagation();
      new ImageViewerModal(this.app, viewerImages, viewerIndex).open();
    };

    if (images.length === 1) {
      const attachment = images[0];
      const file = this.app.vault.getAbstractFileByPath(attachment.path) as TFile;
      const image = card.createEl('img', {
        cls: 'mb-card-hero-image',
        attr: {
          src: this.app.vault.getResourcePath(file),
          alt: attachment.name,
          loading: 'lazy',
        },
      });
      image.addEventListener('click', openImage(0));
      return [attachment.path];
    }

    const strip = card.createDiv({
      cls: 'mb-card-hero-strip',
      attr: { 'aria-label': t('card.imagesScrollLabel') },
    });
    images.forEach((attachment, viewerIndex) => {
      const file = this.app.vault.getAbstractFileByPath(attachment.path) as TFile;
      const image = strip.createEl('img', {
        cls: 'mb-card-hero-slide',
        attr: {
          src: this.app.vault.getResourcePath(file),
          alt: attachment.name,
          loading: 'lazy',
        },
      });
      image.addEventListener('click', openImage(viewerIndex));
    });
    return images.map((attachment) => attachment.path);
  }

  private renderAttachments(card: HTMLElement, note: Note, heroPaths: string[] = []): void {
    if (!note.attachments.length) return;
    if (!note.attachments.some((attachment) => !heroPaths.includes(attachment.path))) return;
    const host = card.createDiv({ cls: 'mb-attachments' });
    let rendered = heroPaths.length;
    for (const attachment of note.attachments) {
      if (heroPaths.includes(attachment.path)) continue;
      if (rendered >= 3) break;
      const file = this.app.vault.getAbstractFileByPath(attachment.path);
      if (!(file instanceof TFile)) continue;
      const resource = this.app.vault.getResourcePath(file);
      if (attachment.mime.startsWith('image/')) {
        rendered += 1;
        const image = host.createEl('img', {
          cls: 'mb-attachment-image',
          attr: { src: resource, alt: attachment.name, loading: 'lazy' },
        });
        image.addEventListener('click', (event) => {
          event.stopPropagation();
          const noteImages = note.attachments.filter(
            (item) =>
              item.mime.startsWith('image/') &&
              this.app.vault.getAbstractFileByPath(item.path) instanceof TFile,
          );
          const viewerImages = noteImages.map((item) => ({
            src: this.app.vault.getResourcePath(
              this.app.vault.getAbstractFileByPath(item.path) as TFile,
            ),
            name: item.name,
          }));
          const at = Math.max(
            0,
            noteImages.findIndex((item) => item.path === attachment.path),
          );
          new ImageViewerModal(this.app, viewerImages, at).open();
        });
      } else if (attachment.mime.startsWith('audio/')) {
        rendered += 1;
        const audio = host.createEl('audio', {
          cls: 'mb-attachment-audio',
          attr: { src: resource, controls: 'true', preload: 'metadata' },
        });
        audio.addEventListener('click', (event) => event.stopPropagation());
      } else if (isSpreadsheetName(attachment.name, attachment.mime)) {
        rendered += 1;
        const chip = host.createEl('button', {
          cls: 'mb-sheet-chip',
          attr: {
            type: 'button',
            'aria-label': t('card.viewSpreadsheet', { name: attachment.name }),
            title: t('card.viewSpreadsheetTitle'),
          },
        });
        const icon = chip.createSpan({ cls: 'mb-sheet-chip-icon' });
        setIcon(icon, 'table');
        chip.createSpan({ cls: 'mb-sheet-chip-name', text: attachment.name });
        chip.createSpan({ cls: 'mb-sheet-chip-action', text: t('card.view') });
        chip.addEventListener('click', (event) => {
          event.stopPropagation();
          void this.plugin.openSpreadsheetViewer(attachment.path, attachment.name);
        });
      } else {
        rendered += 1;
        const link = host.createEl('a', {
          cls: 'mb-attachment-link',
          text: attachment.name,
          attr: { href: resource, target: '_blank', rel: 'noopener' },
        });
        link.addEventListener('click', (event) => event.stopPropagation());
      }
    }
    if (note.attachments.length > rendered) {
      host.createDiv({
        cls: 'mb-attachment-more',
        text: t('card.moreFiles', { count: note.attachments.length - rendered }),
      });
    }
  }

  /**
   * Reflects the current selection set in the live DOM in place: card
   * classes/check buttons, the host's has-selection styling, and the bulk
   * toolbar. Selection toggles must never rebuild the board — a full
   * render flickers every card, reloads images, and jumps scroll/focus.
   */
  private syncSelectionDom(): void {
    if (this.notesHost) {
      this.notesHost.toggleClass('has-selection', this.selected.size > 0);
      for (const card of this.notesHost.querySelectorAll<HTMLElement>(
        '.mb-note-card[data-note-id]',
      )) {
        const noteId = card.dataset.noteId ?? '';
        const selected = this.selected.has(noteId);
        card.toggleClass('is-selected', selected);
        const button = card.querySelector<HTMLElement>('.mb-select-note');
        if (button) {
          button.toggleClass('is-selected', selected);
          button.setAttribute(
            'aria-label',
            selected ? t('card.deselectNote') : t('card.selectNote'),
          );
          if (selected) {
            if (!button.querySelector('svg')) setIcon(button, 'check');
          } else {
            button.empty();
          }
        }
      }
    }
    if (this.notesHost) {
      for (const row of this.notesHost.querySelectorAll<HTMLElement>('.mb-db-row[data-note-id]')) {
        const selected = this.selected.has(row.dataset.noteId ?? '');
        row.toggleClass('is-selected', selected);
        row.setAttribute('aria-selected', String(selected));
      }
    }
    if (this.bulkToolbarEl) {
      this.bulkToolbarEl.toggleClass('is-visible', this.selected.size > 0);
      this.renderBulkToolbar(this.bulkToolbarEl);
    }
  }

  private toggleSelected(id: string): void {
    if (this.selected.has(id)) this.selected.delete(id);
    else this.selected.add(id);
    this.syncSelectionDom();
  }

  // ---------------------------------------------------------------------------
  // Menus
  // ---------------------------------------------------------------------------

  /**
   * Sort picker as a self-contained popover (same system as the editor
   * popovers): it opens reliably from any click, unlike the native menu
   * which depends on window focus state.
   */
  /** Shift+hover (or Shift+Enter) previews the full note without editing. */
  private scheduleQuickView(noteId: string): void {
    this.cancelQuickView();
    this.quickViewTimer = window.setTimeout(() => {
      this.quickViewTimer = null;
      if (this.selected.size) return;
      const note = this.plugin.noteById(noteId);
      if (note && !note.trashed) {
        new QuickViewModal(this.app, this.plugin, noteId).open();
      }
    }, 320);
  }

  private cancelQuickView(): void {
    if (this.quickViewTimer !== null) {
      window.clearTimeout(this.quickViewTimer);
      this.quickViewTimer = null;
    }
  }

  private openSortMenu(position: { x: number; y: number }): void {
    this.closeSortMenu();
    const settings = this.plugin.data.settings;
    const pop = document.body.createDiv({ cls: 'mb-popover mb-sort-menu' });
    const add = (title: string, icon: string, active: boolean, apply: () => void): void => {
      const row = pop.createEl('button', {
        cls: `mb-sort-menu-item ${active ? 'is-active' : ''}`,
        attr: { type: 'button' },
      });
      const iconHost = row.createSpan({ cls: 'mb-sort-menu-icon' });
      setIcon(iconHost, icon);
      row.createSpan({ text: title });
      const checkHost = row.createSpan({ cls: 'mb-sort-menu-check' });
      setIcon(checkHost, 'check');
      row.addEventListener('click', () => {
        this.closeSortMenu();
        apply();
        void this.plugin.saveBoard();
        this.render();
      });
    };
    const separator = (): void => {
      pop.createDiv({ cls: 'mb-sort-menu-sep' });
    };
    add('Custom order', 'list-ordered', settings.sortMode === 'custom', () => {
      settings.sortMode = 'custom';
    });
    separator();
    add(
      'Newest created first',
      'calendar',
      settings.sortMode === 'created' && settings.sortDescending,
      () => {
        settings.sortMode = 'created';
        settings.sortDescending = true;
      },
    );
    add(
      'Oldest created first',
      'calendar',
      settings.sortMode === 'created' && !settings.sortDescending,
      () => {
        settings.sortMode = 'created';
        settings.sortDescending = false;
      },
    );
    add(
      'Recently modified first',
      'history',
      settings.sortMode === 'modified' && settings.sortDescending,
      () => {
        settings.sortMode = 'modified';
        settings.sortDescending = true;
      },
    );
    add(
      'Least recently modified first',
      'history',
      settings.sortMode === 'modified' && !settings.sortDescending,
      () => {
        settings.sortMode = 'modified';
        settings.sortDescending = false;
      },
    );
    separator();
    add(
      'Title A–Z',
      'arrow-down-wide-narrow',
      settings.sortMode === 'title' && !settings.sortDescending,
      () => {
        settings.sortMode = 'title';
        settings.sortDescending = false;
      },
    );
    add(
      'Title Z–A',
      'arrow-up-wide-narrow',
      settings.sortMode === 'title' && settings.sortDescending,
      () => {
        settings.sortMode = 'title';
        settings.sortDescending = true;
      },
    );

    const rect = pop.getBoundingClientRect();
    pop.style.left = `${Math.max(8, Math.min(position.x, window.innerWidth - rect.width - 8))}px`;
    pop.style.top = `${Math.max(8, Math.min(position.y, window.innerHeight - rect.height - 8))}px`;

    const onPointerDown = (event: PointerEvent): void => {
      if (!pop.contains(event.target as Node)) this.closeSortMenu();
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') this.closeSortMenu();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    this.sortMenuCleanup = () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
      pop.remove();
    };
  }

  private closeSortMenu(): void {
    this.sortMenuCleanup?.();
    this.sortMenuCleanup = null;
  }

  private openExportMenu(positionOrEvent: { x: number; y: number } | MouseEvent): void {
    const menu = new Menu();
    menu.addItem((item) =>
      item
        .setTitle(t('command.focus-queue'))
        .setIcon('crosshair')
        .onClick(() => this.plugin.openFocusQueue()),
    );
    menu.addItem((item) =>
      item
        .setTitle(t('command.create-briefing'))
        .setIcon('calendar-days')
        .onClick(() => void this.plugin.createDailyBriefing()),
    );
    menu.addItem((item) =>
      item
        .setTitle(t('command.new-from-template'))
        .setIcon('layout-template')
        .onClick(() => void this.plugin.openTemplatePicker()),
    );
    menu.addSeparator();
    menu.addItem((item) =>
      item
        .setTitle(t('menu.exportCsv'))
        .setIcon('file-text')
        .onClick(() => void this.plugin.exportNotes(this.getVisibleNotes(), 'csv')),
    );
    menu.addItem((item) =>
      item
        .setTitle(t('menu.exportWord'))
        .setIcon('file-text')
        .onClick(() => void this.plugin.exportNotesAsDocx(this.getVisibleNotes())),
    );
    menu.addItem((item) =>
      item
        .setTitle(t('menu.exportExcel'))
        .setIcon('file-spreadsheet')
        .onClick(() => void this.plugin.exportNotes(this.getVisibleNotes(), 'xlsx')),
    );
    menu.addItem((item) =>
      item
        .setTitle(t('menu.exportPdf'))
        .setIcon('file-text')
        .onClick(() => void this.plugin.exportNotesByFormat(this.getVisibleNotes(), 'pdf')),
    );
    menu.addItem((item) =>
      item
        .setTitle(t('menu.exportHtml'))
        .setIcon('file-code')
        .onClick(() => void this.plugin.exportNotesByFormat(this.getVisibleNotes(), 'html')),
    );
    menu.addItem((item) =>
      item
        .setTitle(t('menu.exportJson'))
        .setIcon('braces')
        .onClick(() => void this.plugin.exportNotesByFormat(this.getVisibleNotes(), 'json')),
    );
    menu.addItem((item) =>
      item
        .setTitle(t('menu.exportTxt'))
        .setIcon('file-text')
        .onClick(() => void this.plugin.exportNotesByFormat(this.getVisibleNotes(), 'txt')),
    );
    menu.addItem((item) =>
      item
        .setTitle(t('menu.exportMdzip'))
        .setIcon('folder-archive')
        .onClick(() => void this.plugin.exportNotesByFormat(this.getVisibleNotes(), 'mdzip')),
    );
    menu.addItem((item) =>
      item
        .setTitle(t('menu.exportOds'))
        .setIcon('file-spreadsheet')
        .onClick(() => void this.plugin.exportNotesByFormat(this.getVisibleNotes(), 'ods')),
    );
    menu.addItem((item) =>
      item
        .setTitle(t('menu.exportXls'))
        .setIcon('file-spreadsheet')
        .onClick(() => void this.plugin.exportNotesByFormat(this.getVisibleNotes(), 'xls')),
    );
    menu.addItem((item) =>
      item
        .setTitle(t('menu.exportEnex'))
        .setIcon('file-text')
        .onClick(() => void this.plugin.exportNotesByFormat(this.getVisibleNotes(), 'enex')),
    );
    menu.addItem((item) =>
      item
        .setTitle(t('menu.exportTex'))
        .setIcon('sigma')
        .onClick(() => void this.plugin.exportNotesByFormat(this.getVisibleNotes(), 'tex')),
    );
    menu.addItem((item) =>
      item
        .setTitle(t('menu.exportBib'))
        .setIcon('book-marked')
        .onClick(() => void this.plugin.exportNotesByFormat(this.getVisibleNotes(), 'bib')),
    );
    menu.addSeparator();
    menu.addItem((item) =>
      item
        .setTitle(t('menu.importNotesFile'))
        .setIcon('upload')
        .onClick(() => this.plugin.pickNotesFile()),
    );
    menu.addItem((item) =>
      item
        .setTitle(t('menu.importSpreadsheet'))
        .setIcon('upload')
        .onClick(() => this.plugin.pickSpreadsheetFile()),
    );
    menu.addItem((item) =>
      item
        .setTitle(t('menu.importUrl'))
        .setIcon('globe')
        .onClick(() => this.plugin.openUrlImport()),
    );
    menu.addItem((item) =>
      item
        .setTitle(t('menu.importFolder'))
        .setIcon('folder-open')
        .onClick(() => this.plugin.openFolderImport()),
    );
    menu.addItem((item) =>
      item
        .setTitle(t('menu.newTableNote'))
        .setIcon('table')
        .onClick(() => this.plugin.openTableNote()),
    );
    if ('clientX' in positionOrEvent) menu.showAtMouseEvent(positionOrEvent);
    else menu.showAtPosition(positionOrEvent);
  }

  private openNoteMenu(note: Note, event: MouseEvent): void {
    const menu = new Menu();
    if (note.trashed) {
      menu.addItem((item) =>
        item
          .setTitle(t('card.restoreNote'))
          .setIcon('undo-2')
          .onClick(() => {
            const wasSelected = this.selected.has(note.id);
            void this.plugin
              .restoreFromTrash([note.id])
              .then(() => this.finishSelectionFor(wasSelected));
          }),
      );
      menu.addItem((item) =>
        item
          .setTitle(t('card.deletePermanently'))
          .setIcon('trash-2')
          .onClick(() => {
            const wasSelected = this.selected.has(note.id);
            new ConfirmModal(
              this.app,
              t('confirm.deleteNoteTitle'),
              t('confirm.cannotBeUndone'),
              () =>
                void this.plugin
                  .permanentlyDelete([note.id])
                  .then(() => this.finishSelectionFor(wasSelected)),
            ).open();
          }),
      );
    } else {
      if (!note.locked) {
        menu.addItem((item) =>
          item
            .setTitle(note.pinned ? t('card.unpin') : t('card.pin'))
            .setIcon(note.pinned ? 'pin-off' : 'pin')
            .onClick(() => {
              const wasSelected = this.selected.has(note.id);
              void this.plugin
                .mutateNotes(
                  [note.id],
                  (target) => {
                    target.pinned = !target.pinned;
                  },
                  { message: targetPinnedLabel(note), undoable: true },
                )
                .then(() => this.finishSelectionFor(wasSelected));
            }),
        );
        menu.addItem((item) =>
          item
            .setTitle(t('card.labelsMenu'))
            .setIcon('tag')
            .onClick(() => {
              const wasSelected = this.selected.has(note.id);
              new LabelPickerModal(
                this.app,
                this.plugin.data.labels,
                note.labels,
                async (labels) => {
                  await this.plugin.mutateNotes(
                    [note.id],
                    (target) => {
                      target.labels = labels;
                    },
                    { message: t('card.labelsUpdated'), undoable: true },
                  );
                  this.finishSelectionFor(wasSelected);
                },
                this.plugin,
              ).open();
            }),
        );
        menu.addItem((item) =>
          item
            .setTitle(note.archived ? t('card.unarchive') : t('card.archiveAction'))
            .setIcon(note.archived ? 'archive-restore' : 'archive')
            .onClick(() => {
              const wasSelected = this.selected.has(note.id);
              void this.plugin
                .mutateNotes(
                  [note.id],
                  (target) => {
                    target.archived = !target.archived;
                  },
                  {
                    message: note.archived ? t('card.noteUnarchived') : t('card.noteArchived'),
                    undoable: true,
                  },
                )
                .then(() => this.finishSelectionFor(wasSelected));
            }),
        );
      }
      menu.addItem((item) =>
        item
          .setTitle(note.locked ? t('card.unlockNote') : t('card.lockNote'))
          .setIcon(note.locked ? 'lock-open' : 'lock')
          .onClick(() => void this.plugin.setNoteLocked(note.id, !note.locked)),
      );
      menu.addItem((item) =>
        item
          .setTitle(note.privateNote ? t('card.removeFromPrivate') : t('card.moveToPrivate'))
          .setIcon(note.privateNote ? 'lock-open' : 'lock')
          .onClick(() => {
            void (async () => {
              if (note.privateNote) {
                if (!(await this.plugin.requirePrivateUnlock())) return;
                await this.plugin.mutateNotes(
                  [note.id],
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
                  [note.id],
                  (target) => {
                    target.privateNote = true;
                    if (
                      !target.labels.some((l) => l.toLocaleLowerCase() === tag.toLocaleLowerCase())
                    ) {
                      target.labels.push(tag);
                    }
                  },
                  { message: t('notice.movedToPrivate'), undoable: true },
                );
              }
            })();
          }),
      );
      menu.addSeparator();
      menu.addItem((item) =>
        item
          .setTitle(t('card.duplicate'))
          .setIcon('copy')
          .onClick(() => void this.plugin.duplicateNote(note.id)),
      );
      menu.addItem((item) =>
        item
          .setTitle(t('card.copyAsText'))
          .setIcon('clipboard')
          .onClick(() => void copyNoteAsText(note)),
      );
      menu.addItem((item) =>
        item
          .setTitle(t('card.copyAsRichText'))
          .setIcon('clipboard')
          .onClick(() => void this.plugin.copyNoteAsRichText(note)),
      );
      menu.addItem((item) =>
        item
          .setTitle(t('card.shareNote'))
          .setIcon('share-2')
          .onClick(() => void this.plugin.shareNote(note)),
      );
      menu.addItem((item) =>
        item
          .setTitle(t('card.downloadWord'))
          .setIcon('file-text')
          .onClick(() => void this.plugin.exportNotesAsDocx([note])),
      );
      menu.addItem((item) =>
        item
          .setTitle(t('card.downloadPdf'))
          .setIcon('file-text')
          .onClick(() => void this.plugin.exportNotesByFormat([note], 'pdf')),
      );
      if (!note.locked) {
        menu.addItem((item) =>
          item
            .setTitle(t('card.cardSizeMenu', { size: note.cardSize ?? t('card.cardSizeAuto') }))
            .setIcon('expand')
            .onClick(() => void this.plugin.cycleNoteCardSize(note.id)),
        );
      }
      menu.addItem((item) =>
        item
          .setTitle(t('card.versionHistoryMenu'))
          .setIcon('history')
          .onClick(() => this.plugin.openVersionHistory(note.id)),
      );
      menu.addItem((item) =>
        item
          .setTitle(t('card.select'))
          .setIcon('check-square')
          .onClick(() => this.toggleSelected(note.id)),
      );
      if (!note.locked) {
        menu.addSeparator();
        menu.addItem((item) =>
          item
            .setTitle(t('card.moveToTrash'))
            .setIcon('trash-2')
            .onClick(() => {
              const wasSelected = this.selected.has(note.id);
              void this.plugin
                .moveToTrash([note.id])
                .then(() => this.finishSelectionFor(wasSelected));
            }),
        );
      }
    }
    menu.showAtMouseEvent(event);
  }

  private openCreateLabel(): void {
    new LabelPromptModal(this.app, async (label) => {
      if (await this.plugin.createLabel(label)) this.render();
    }).open();
  }

  // ---------------------------------------------------------------------------
  // Gestures
  // ---------------------------------------------------------------------------

  private attachLongPress(card: HTMLElement, note: Note): void {
    const noteId = note.id;
    if (!this.plugin.data.settings.longPressSelect) return;
    // When a card can be dragged by its body, long-press means "drag"
    // (Google Keep behavior) — don't let it also become a selection.
    const reorderable =
      this.plugin.data.settings.sortMode === 'custom' &&
      (this.filter === 'notes' || this.filter.startsWith('label:')) &&
      !note.archived &&
      !note.pinned &&
      !note.locked &&
      !note.trashed;
    if (reorderable) return;
    let startX = 0;
    let startY = 0;
    card.addEventListener('pointerdown', (event) => {
      if (event.pointerType !== 'touch') return;
      if (!Platform.isMobile) return;
      if (event.target instanceof Element && event.target.closest('button, input, a, audio'))
        return;
      this.clearLongPress();
      startX = event.clientX;
      startY = event.clientY;
      this.longPressTimer = window.setTimeout(() => {
        this.longPressTimer = null;
        this.suppressClickUntil = Date.now() + 600;
        this.selected.add(noteId);
        navigator.vibrate?.(10);
        this.render();
      }, 450);
    });
    const cancel = () => this.clearLongPress();
    card.addEventListener('pointerup', cancel);
    card.addEventListener('pointercancel', cancel);
    card.addEventListener('pointerleave', cancel);
    card.addEventListener('pointermove', (event) => {
      if (this.longPressTimer === null) return;
      if (Math.abs(event.clientX - startX) + Math.abs(event.clientY - startY) > 12) {
        this.clearLongPress();
      }
    });
  }

  private clearLongPress(): void {
    if (this.longPressTimer !== null) {
      window.clearTimeout(this.longPressTimer);
      this.longPressTimer = null;
    }
  }

  private attachPointerReorder(
    handle: HTMLElement,
    card: HTMLElement,
    noteId: string,
    fromBody = false,
  ): void {
    let active = false;
    let started = false;
    let consumed = false;
    let pointerId = -1;
    let targetId: string | null = null;
    let before = true;
    let dropAction:
      { kind: 'label'; label: string } | { kind: 'archive' } | { kind: 'trash' } | null = null;
    let longPress: number | null = null;
    let originX = 0;
    let originY = 0;
    const clearTargets = () => {
      this.contentEl
        .querySelectorAll(
          '.mb-drop-before,.mb-drop-after,.mb-drop-left,.mb-drop-right,.mb-drop-target',
        )
        .forEach((node) =>
          node.classList.remove(
            'mb-drop-before',
            'mb-drop-after',
            'mb-drop-left',
            'mb-drop-right',
            'mb-drop-target',
          ),
        );
    };
    // The dragged card follows the pointer as a ghost clone so its landing
    // spot is always visible; the original stays dimmed in its slot.
    let ghost: HTMLElement | null = null;
    let ghostOffsetX = 0;
    let ghostOffsetY = 0;
    const moveGhost = (clientX: number, clientY: number): void => {
      if (ghost) {
        ghost.style.transform =
          `translate(${clientX - ghostOffsetX}px, ` +
          `${clientY - ghostOffsetY}px) ` +
          `scale(1.02)`;
      }
    };
    const startDrag = (clientX: number, clientY: number): void => {
      active = true;
      card.addClass('is-dragging');
      const rect = card.getBoundingClientRect();
      ghostOffsetX = Math.min(Math.max(clientX - rect.left, 0), rect.width);
      ghostOffsetY = Math.min(Math.max(clientY - rect.top, 0), rect.height);
      const clone = card.cloneNode(true) as HTMLElement;
      clone.removeAttribute('id');
      clone.classList.remove(
        'is-dragging',
        'is-selected',
        'mb-drop-before',
        'mb-drop-after',
        'mb-drop-left',
        'mb-drop-right',
      );
      clone.classList.add('mb-drag-ghost');
      clone.setAttribute('aria-hidden', 'true');
      clone.querySelectorAll('[tabindex]').forEach((node) => node.removeAttribute('tabindex'));
      clone.style.width = `${rect.width}px`;
      document.body.appendChild(clone);
      ghost = clone;
      moveGhost(clientX, clientY);
    };
    const stopGhost = (): void => {
      ghost?.remove();
      ghost = null;
    };
    handle.addEventListener('pointerdown', (event) => {
      started = false;
      if (this.filter !== 'notes' && !this.filter.startsWith('label:')) return;
      if (event.button !== 0) return;
      if (
        fromBody &&
        event.target instanceof Element &&
        event.target.closest(
          'button, input, a, audio, video, .mb-check-row, .mb-label-chip, .mb-sheet-chip, ' +
            '.mb-card-hero-image, .mb-card-hero-strip, .mb-attachment-image',
        )
      ) {
        return;
      }
      pointerId = event.pointerId;
      started = true;
      consumed = false;
      originX = event.clientX;
      originY = event.clientY;
      try {
        handle.setPointerCapture(pointerId);
      } catch {
        // setPointerCapture is unsupported in older Android WebViews.
      }
      if (event.pointerType === 'touch') {
        longPress = window.setTimeout(() => {
          startDrag(originX, originY);
          navigator.vibrate?.(5);
        }, 250);
      } else if (!fromBody) {
        startDrag(event.clientX, event.clientY);
      }
      // Body drags with a mouse activate after a few pixels of movement,
      // so ordinary clicks (open note) and text selection still work.
      window.addEventListener('pointermove', onPointerMove);
      window.addEventListener('pointerup', finish);
      window.addEventListener('pointercancel', finish);
    });
    const onPointerMove = (event: PointerEvent): void => {
      if (event.pointerId !== pointerId) return;
      if (active) {
        event.preventDefault();
        moveGhost(event.clientX, event.clientY);
        const underPointer = document.elementFromPoint(event.clientX, event.clientY);
        clearTargets();
        targetId = null;
        dropAction = null;
        // Sidebar drop targets (labels, Archive, Trash) win over card reorder.
        const navHit = underPointer?.closest<HTMLElement>('.mb-nav-item');
        const sidebarEl = this.contentEl.querySelector('.mb-sidebar');
        if (navHit && sidebarEl?.contains(navHit)) {
          const labelRow = navHit.closest('.mb-label-row');
          const labelName = labelRow
            ? navHit.querySelector('.mb-nav-label')?.textContent?.trim()
            : undefined;
          const directName = navHit.querySelector('.mb-nav-label')?.textContent?.trim();
          if (labelName) dropAction = { kind: 'label', label: labelName };
          else if (directName === t('sidebar.archive')) dropAction = { kind: 'archive' };
          else if (directName === t('sidebar.trash')) dropAction = { kind: 'trash' };
          if (dropAction) navHit.addClass('mb-drop-target');
        }
        const hovered = dropAction ? null : underPointer?.closest<HTMLElement>('.mb-note-card');
        if (
          hovered &&
          hovered !== card &&
          !hovered.classList.contains('mb-drag-ghost') &&
          hovered.dataset.noteId
        ) {
          const rect = hovered.getBoundingClientRect();
          const sourceRect = card.getBoundingClientRect();
          const horizontalOverlap =
            Math.min(sourceRect.right, rect.right) - Math.max(sourceRect.left, rect.left);
          const sameColumn = horizontalOverlap > Math.min(sourceRect.width, rect.width) * 0.5;
          // Pinned notes are fixed: never an insertion target, so no
          // indicator is shown where a drop would silently do nothing.
          const hoveredPinned = this.plugin.noteById(hovered.dataset.noteId)?.pinned === true;
          if (!hoveredPinned) {
            if (sameColumn) {
              before = event.clientY < rect.top + rect.height / 2;
              hovered.addClass(before ? 'mb-drop-before' : 'mb-drop-after');
            } else {
              before = event.clientX < rect.left + rect.width / 2;
              hovered.addClass(before ? 'mb-drop-left' : 'mb-drop-right');
            }
            targetId = hovered.dataset.noteId;
          }
        }
      } else if (
        event.pointerType === 'touch' &&
        Math.abs(event.clientX - originX) + Math.abs(event.clientY - originY) > 10
      ) {
        if (longPress !== null) window.clearTimeout(longPress);
        longPress = null;
      } else if (
        fromBody &&
        started &&
        event.pointerType !== 'touch' &&
        Math.abs(event.clientX - originX) + Math.abs(event.clientY - originY) > 6
      ) {
        startDrag(event.clientX, event.clientY);
        try {
          handle.setPointerCapture(pointerId);
        } catch {
          // setPointerCapture is unsupported in older Android WebViews.
        }
      }
    };
    const finish = () => {
      if (consumed) return;
      consumed = true;
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      if (longPress !== null) window.clearTimeout(longPress);
      longPress = null;
      stopGhost();
      if (active) {
        // A completed drag must not also trigger the card click (open note).
        this.suppressClickUntil = Date.now() + 600;
        if (dropAction) this.applyDropAction(dropAction, noteId);
        else if (targetId) void this.plugin.moveNote(noteId, targetId, before);
      }
      active = false;
      pointerId = -1;
      targetId = null;
      card.removeClass('is-dragging');
      clearTargets();
    };
    handle.addEventListener('lostpointercapture', finish);
  }

  /** Applies a sidebar drop (label/archive/trash) to the dragged selection. */
  private applyDropAction(
    action: { kind: 'label'; label: string } | { kind: 'archive' } | { kind: 'trash' },
    noteId: string,
  ): void {
    const ids = (this.selected.has(noteId) ? [...this.selected] : [noteId]).filter((id) => {
      const note = this.plugin.noteById(id);
      return note && !note.locked;
    });
    if (action.kind === 'label') {
      const label =
        this.plugin.data.labels.find(
          (l) => l.toLocaleLowerCase() === action.label.toLocaleLowerCase(),
        ) ?? action.label;
      void this.plugin.mutateNotes(
        ids,
        (note) => {
          if (!note.labels.some((l) => l.toLocaleLowerCase() === label.toLocaleLowerCase())) {
            note.labels.push(label);
          }
        },
        { message: t('board.labelAdded', { label }), undoable: true },
      );
    } else if (action.kind === 'archive') {
      const eligible = ids.filter((id) => {
        const note = this.plugin.noteById(id);
        return note && !note.trashed && !note.archived;
      });
      if (eligible.length) {
        void this.plugin.mutateNotes(
          eligible,
          (note) => {
            note.archived = true;
          },
          { message: t('card.archiveAction'), undoable: true },
        );
      }
    } else {
      void this.plugin.moveToTrash(ids);
    }
    this.selected.clear();
  }

  /** Lets users drop files anywhere on the board to create notes from them. */
  private attachBoardFileDrop(shell: HTMLElement): void {
    shell.createDiv({ cls: 'mb-drop-files-overlay', text: t('board.dropFilesOverlay') });
    if (this.boardDropAttached) return;
    this.boardDropAttached = true;
    let depth = 0;
    const overlay = (): HTMLElement | null =>
      this.contentEl.querySelector('.mb-drop-files-overlay');
    this.contentEl.addEventListener('dragenter', (event) => {
      if (!event.dataTransfer?.types.includes('Files')) return;
      depth += 1;
      overlay()?.addClass('is-visible');
    });
    this.contentEl.addEventListener('dragover', (event) => {
      if (!event.dataTransfer?.types.includes('Files')) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    });
    this.contentEl.addEventListener('dragleave', () => {
      depth = Math.max(0, depth - 1);
      if (depth === 0) overlay()?.removeClass('is-visible');
    });
    this.contentEl.addEventListener('drop', (event) => {
      if (!event.dataTransfer?.types.includes('Files')) return;
      event.preventDefault();
      depth = 0;
      overlay()?.removeClass('is-visible');
      const files = [...(event.dataTransfer.files ?? [])];
      if (files.length) void this.plugin.createNotesFromFiles(files);
    });
  }

  // ---------------------------------------------------------------------------
  // Keyboard
  // ---------------------------------------------------------------------------

  /**
   * Toggles select-all for the current view: first press selects every
   * visible note, pressing again clears exactly those notes (undo).
   */
  private toggleSelectAllVisible(): void {
    const visibleIds = this.getVisibleNotes().map((note) => note.id);
    const allSelected = visibleIds.length > 0 && visibleIds.every((id) => this.selected.has(id));
    if (allSelected) {
      for (const id of visibleIds) this.selected.delete(id);
    } else {
      for (const id of visibleIds) this.selected.add(id);
    }
    const firstId = visibleIds[0];
    this.syncSelectionDom();
    // Keep keyboard context inside the view (Escape clears, J/K moves);
    // card DOM is preserved, so focus can land immediately.
    if (firstId) {
      this.contentEl
        .querySelector<HTMLElement>(`[data-note-id="${CSS.escape(firstId)}"]`)
        ?.focus({ preventScroll: true });
    }
  }

  /** Restores keyboard focus to a card after a re-render (deferred past the settle rebuild). */
  private focusCardSoon(noteId?: string): void {
    window.setTimeout(() => {
      const byId = noteId
        ? this.contentEl.querySelector<HTMLElement>(`[data-note-id="${CSS.escape(noteId)}"]`)
        : null;
      (byId ?? this.contentEl.querySelector<HTMLElement>('.mb-note-card'))?.focus({
        preventScroll: true,
      });
    }, 400);
  }

  private handleKeyboard(event: KeyboardEvent): void {
    if (isEditableTarget(event.target)) return;
    const inView = event.target instanceof Node && this.contentEl.contains(event.target);
    if (!inView) {
      // Page-level shortcuts (focus on the pane body) only while this
      // board is the active pane and no modal owns the keyboard.
      if (this.leaf !== this.app.workspace.activeLeaf) return;
      if (document.querySelector('.modal-container .modal')) return;
    }
    const command = event.metaKey || event.ctrlKey;
    const key = event.key.toLowerCase();

    // Cmd/Ctrl+G normally belongs to the toggle-layout *command* (with a
    // registered hotkey, remappable in Obsidian settings). This manual
    // branch is only a fallback for when that hotkey is unbound.
    if (command && key === 'g') {
      const commands = (
        this.app as unknown as {
          commands?: {
            commands?: Record<
              string,
              { hotkeys?: Array<{ key: string; modifiers: string[] }> } | undefined
            >;
          };
        }
      ).commands?.commands;
      const bound = commands?.['my-board:toggle-layout']?.hotkeys?.some(
        (hotkey) => hotkey.key === 'g' && hotkey.modifiers.includes('Mod'),
      );
      if (bound) return;
      event.preventDefault();
      event.stopPropagation();
      const order: Array<'grid' | 'list' | 'table'> = ['grid', 'list', 'table'];
      const at = order.indexOf(this.plugin.data.settings.layout);
      this.plugin.data.settings.layout = order[(at + 1) % order.length];
      void this.plugin.saveBoard();
      this.render();
      return;
    }
    if (command && key === 'a') {
      // Select every note on the current page (filter/search respected).
      // Inside a text field this never runs — the guard above leaves
      // native select-all-text behavior untouched there.
      event.preventDefault();
      event.stopPropagation();
      if (this.filter === 'private' && !this.plugin.isVaultUnlocked()) {
        void this.plugin.requirePrivateUnlock().then((ok) => {
          if (ok) this.toggleSelectAllVisible();
        });
        return;
      }
      this.toggleSelectAllVisible();
      return;
    }
    if (!command && event.key === '/') {
      event.preventDefault();
      this.searchInput?.focus();
      return;
    }
    if (!command && key === 'c') {
      event.preventDefault();
      this.plugin.openEditor(
        makeNote(this.plugin.nextOrder(), this.plugin.data.settings.defaultColor),
      );
      return;
    }
    if (!command && key === 'l') {
      event.preventDefault();
      const note = makeNote(this.plugin.nextOrder(), this.plugin.data.settings.defaultColor);
      note.checklist.push({ id: makeId(), text: '', checked: false, indent: 0 });
      this.plugin.openEditor(note);
      return;
    }
    if (event.key === 'Escape') {
      if (this.selected.size) {
        this.selected.clear();
        this.syncSelectionDom();
      }
      return;
    }
    if (!command && event.key === '?') {
      event.preventDefault();
      new ShortcutsModal(this.app).open();
      return;
    }
    if (!command && event.key === 'Delete' && this.selected.size) {
      event.preventDefault();
      event.stopPropagation();
      const ids = this.unlockedSelectedIds();
      if (ids.length) {
        void this.plugin.moveToTrash(ids).then(() => this.finishBulk());
      }
      return;
    }
    if (!command && (key === 'j' || key === 'k')) {
      const visible = this.getVisibleNotes();
      const at = visible.findIndex((note) => note.id === this.focusedNoteId);
      const direction = key === 'j' ? 1 : -1;
      if (
        event.shiftKey &&
        (this.filter === 'notes' || this.filter.startsWith('label:')) &&
        this.plugin.data.settings.sortMode === 'custom'
      ) {
        const focused = visible[at];
        const target = visible[at + direction];
        if (focused && target) {
          event.preventDefault();
          void this.plugin.moveNote(focused.id, target.id, direction < 0).then(() => {
            window.setTimeout(() => {
              this.contentEl
                .querySelector<HTMLElement>(`[data-note-id="${CSS.escape(focused.id)}"]`)
                ?.focus();
            }, 0);
          });
        }
        return;
      }
      const next = visible[Math.max(0, Math.min(visible.length - 1, at + direction))];
      if (next) {
        event.preventDefault();
        this.contentEl
          .querySelector<HTMLElement>(`[data-note-id="${CSS.escape(next.id)}"]`)
          ?.focus();
      }
      return;
    }

    const focused = this.focusedNoteId ? this.plugin.noteById(this.focusedNoteId) : undefined;
    if (!focused) return;
    if (!command && key === 'o') {
      event.preventDefault();
      this.plugin.openEditor(cloneNote(focused));
      return;
    }
    if (!command && key === 'e' && !focused.trashed) {
      event.preventDefault();
      const targetArchived = !focused.archived;
      void this.plugin
        .mutateNotes(
          [focused.id],
          (note) => {
            note.archived = targetArchived;
          },
          {
            message: t(targetArchived ? 'card.noteArchived' : 'card.noteUnarchived'),
            undoable: true,
          },
        )
        .then(() => this.focusCardSoon(focused.id));
    }
    if (!command && key === 'f' && !focused.trashed) {
      event.preventDefault();
      void this.plugin
        .mutateNotes(
          [focused.id],
          (note) => {
            note.pinned = !note.pinned;
          },
          { message: targetPinnedLabel(focused), undoable: true },
        )
        .then(() => this.focusCardSoon(focused.id));
    }
    if (!command && event.key === '#' && !focused.trashed) {
      event.preventDefault();
      void this.plugin.moveToTrash([focused.id]).then(() => this.focusCardSoon());
    }
  }
}

// -----------------------------------------------------------------------------
// Small utilities
// -----------------------------------------------------------------------------

/**
 * Rough card height for the first masonry deal, so thousands of cards can
 * be placed without a synchronous layout read per card. A single measured
 * re-deal follows immediately after.
 */
function estimateCardHeight(note: Note, columnWidth: number): number {
  const charsPerLine = Math.max(12, Math.floor(columnWidth / 7.4));
  const linesOf = (text: string): number =>
    text
      .split(/\n+/)
      .reduce(
        (total, part) => total + Math.max(1, Math.ceil(part.trim().length / charsPerLine)),
        0,
      );
  let height = 54; // padding + footer
  let hero = 0;
  const images = note.attachments.filter((item) => item.mime.startsWith('image/')).length;
  if (images > 0) {
    const ratio = note.cardSize === 's' ? 9 / 21 : note.cardSize === 'l' ? 3 / 4 : 10 / 16;
    hero = Math.min(340, Math.round(columnWidth * ratio)) + 13 + Math.min(2, images - 1) * 120;
    height += hero;
  }
  if (note.attachments.some((item) => item.mime.startsWith('audio/'))) height += 36;
  if (note.title.trim()) height += Math.min(6, linesOf(note.title)) * 21 + 8;
  if (note.text.trim()) height += Math.min(312, linesOf(plainPreviewText(note.text)) * 20 + 4);
  if (note.checklist.length) height += 22 + Math.min(8, note.checklist.length) * 23;
  if (note.reminderAt || note.reminderFollowUpAt) height += 26;
  if (note.labels.length) height += Math.ceil(note.labels.length / 2) * 27;
  if (note.cardSize === 's') height = hero + Math.round((height - hero) * 0.72);
  else if (note.cardSize === 'l') height = hero + Math.round((height - hero) * 1.3);
  return height;
}

/** Human label for the active sort, shown on the sort button. */
function currentSortLabel(mode: string, descending: boolean): string {
  switch (mode) {
    case 'created':
      return descending ? t('settings.sort.newest') : t('settings.sort.oldest');
    case 'modified':
      return descending ? t('settings.sort.recentlyModified') : t('settings.sort.leastRecent');
    case 'title':
      return descending ? t('settings.sort.titleDesc') : t('settings.sort.title');
    default:
      return t('settings.sort.custom');
  }
}

/** Columns that fit a board width at Google Keep's ~248px card width. */
function masonryColumnCount(width: number, fallback: number, targetWidth: number): number {
  if (!width || width <= 0) return Math.max(1, fallback);
  const columns = Math.floor((width + MASONRY_GAP) / (targetWidth + MASONRY_GAP));
  return Math.max(1, Math.min(8, columns));
}

function densityTargetWidth(density: string): number {
  return density === 'compact' ? 196 : density === 'large' ? 300 : MASONRY_TARGET_WIDTH;
}

function iconButton(
  parent: HTMLElement,
  icon: string,
  label: string,
  callback: (event: MouseEvent) => void,
  extraClass = '',
): HTMLButtonElement {
  const button = parent.createEl('button', {
    cls: `mb-icon-button ${extraClass}`.trim(),
    attr: { type: 'button', 'aria-label': label, title: label },
  });
  setIcon(button, icon);
  button.addEventListener('click', (event) => {
    event.stopPropagation();
    callback(event);
  });
  return button;
}

function targetPinnedLabel(note: Note): string {
  return note.pinned ? t('card.noteUnpinned') : t('card.notePinned');
}

async function copyNoteAsText(note: Note): Promise<void> {
  const lines: string[] = [];
  if (note.title) lines.push(note.title);
  if (note.text) lines.push('', note.text);
  if (note.checklist.length) {
    lines.push('');
    for (const item of note.checklist) {
      lines.push(`${item.checked ? '[x]' : '[ ]'} ${'  '.repeat(item.indent)}${item.text}`);
    }
  }
  if (await copyTextToClipboard(lines.join('\n'))) {
    new Notice(t('notice.noteCopiedClipboard'));
  } else {
    new Notice(t('notice.clipboardUnavailable'));
  }
}
