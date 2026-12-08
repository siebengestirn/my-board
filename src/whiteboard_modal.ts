/**
 * @fileoverview Full-screen whiteboard editor (Miro/FigJam-style infinite
 * canvas) for whiteboard notes. Elements persist to a JSON sidecar file
 * (see MyBoardPlugin); the note body carries a regenerated text mirror.
 */

import {
  Component,
  MarkdownRenderer,
  Modal,
  Notice,
  SuggestModal,
  TFile,
  setIcon,
  type App,
  type EventRef,
} from 'obsidian';

import { cloneNote } from './data';
import type MyBoardPlugin from './main';
import {
  INK_COLORS,
  STICKY_COLORS,
  WB_TEMPLATES,
  alignBoxIds,
  arrowControlPoint,
  arrowEndpoints,
  arrowHeadPoints,
  arrowPathD,
  arrowPointAt,
  boardBounds,
  buildSpatialIndex,
  canvasToElements,
  distanceToStroke,
  distributeBoxIds,
  elementBounds,
  elementOpacity,
  elementsToCanvas,
  isBox,
  isLocked,
  parseWhiteboardElements,
  querySpatialBounds,
  strokePathD,
  templateElements,
  whiteboardExportSvg,
  type SpatialIndex,
  type WbAlignMode,
  type WbArrow,
  type WbBox,
  type WbElement,
  type WbStroke,
  type WbTemplateKind,
} from './whiteboard';
import { makeId, safeFileName, splitFileName } from './util';
import { getLocale, t } from './i18n';

type Tool =
  | 'select'
  | 'hand'
  | 'sticky'
  | 'text'
  | 'rect'
  | 'ellipse'
  | 'frame'
  | 'arrow'
  | 'pen'
  | 'image'
  | 'embed'
  | 'eraser';

interface Viewport {
  x: number;
  y: number;
  k: number;
}

const ATTACHMENT_FOLDER = 'My Board Attachments';

/** Lowercase searchable text for one element (find-in-board). */
function elementSearchText(element: WbElement): string {
  switch (element.type) {
    case 'sticky':
    case 'text':
    case 'frame':
      return element.text.toLocaleLowerCase();
    case 'rect':
    case 'ellipse':
      return (element.text ?? '').toLocaleLowerCase();
    case 'arrow':
      return (element.label ?? '').toLocaleLowerCase();
    case 'image':
    case 'embed':
      return `${element.name} ${element.path}`.toLocaleLowerCase();
    case 'stroke':
      return '';
  }
}

/** Panel title label for a single element. */
function elementTypeLabel(element: WbElement): string {
  switch (element.type) {
    case 'sticky':
      return t('wb.typeSticky');
    case 'text':
      return t('wb.typeText');
    case 'rect':
      return t('wb.typeRect');
    case 'ellipse':
      return t('wb.typeEllipse');
    case 'arrow':
      return t('wb.typeConnector');
    case 'stroke':
      return t('wb.typeDrawing');
    case 'image':
      return t('wb.typeImage');
    case 'frame':
      return t('wb.typeFrame');
    case 'embed':
      return t('wb.typeEmbed');
  }
}

/** Icon name for an embed card, chosen by file extension. */
function embedIconName(path: string): string {
  if (/\.(png|jpe?g|gif|webp|svg|avif)$/i.test(path)) return 'image';
  if (/\.pdf$/i.test(path)) return 'file-text';
  if (/\.canvas$/i.test(path)) return 'waypoints';
  if (/\.(md|markdown|txt)$/i.test(path)) return 'file-text';
  if (/\.(mp3|wav|m4a)$/i.test(path)) return 'audio-lines';
  if (/\.(mp4|mov|webm)$/i.test(path)) return 'clapperboard';
  return 'file';
}

/** Full-screen infinite-canvas editor for one whiteboard note. */
export class WhiteboardModal extends Modal {
  private readonly plugin: MyBoardPlugin;
  private note: ReturnType<typeof cloneNote>;
  private elements: WbElement[] = [];
  private selected = new Set<string>();
  private tool: Tool = 'select';
  private viewport: Viewport = { x: 120, y: 80, k: 1 };
  private undoStack: string[] = [];
  private redoStack: string[] = [];
  private clipboard: WbElement[] = [];
  private lastInternalPasteAt = 0;
  private lastNudgePushAt = 0;

  private hostEl!: HTMLElement;
  private worldEl!: HTMLElement;
  private svgBelowEl!: SVGSVGElement;
  private svgAboveEl!: SVGSVGElement;
  private marqueeEl: HTMLElement | null = null;
  private titleInput!: HTMLInputElement;
  private zoomLabel!: HTMLElement;
  private hintEl!: HTMLElement;
  private stickySwatchesEl!: HTMLElement;
  private inkSwatchesEl!: HTMLElement;
  private nodeById = new Map<string, HTMLElement>();
  private arrowGroupById = new Map<string, SVGGElement>();
  private strokeNodeById = new Map<string, SVGPathElement>();
  private toolButtons = new Map<Tool, HTMLButtonElement>();

  private stickyColor = STICKY_COLORS[0];
  private inkColor = INK_COLORS[1];
  private panelEl!: HTMLElement;
  private panelBase: string | null = null;
  private panelKey = '';
  private panelDirty = true;
  private savedEl!: HTMLElement;
  private minimapEl: HTMLCanvasElement | null = null;
  private minimapFrame = 0;
  private minimapTf: { x: number; y: number; k: number } | null = null;
  private spatial: SpatialIndex | null = null;
  private readonly renderComponent = new Component();
  private findBarEl: HTMLElement | null = null;
  private findInput: HTMLInputElement | null = null;
  private findMatches: string[] = [];
  private findIndex = 0;
  /** Invoked when the modal finishes closing (plugin clears its reference). */
  onClosed: (() => void) | null = null;

  private saveTimer: number | null = null;
  private closing = false;
  private closedShell = false;
  private editingId: string | null = null;
  private editCommit: ((saveCurrent: boolean) => void) | null = null;
  private spaceDown = false;
  private sidecarRef: EventRef | null = null;
  private reloadTimer: number | null = null;

  private drag:
    | {
        kind: 'pan';
        startX: number;
        startY: number;
        vpX: number;
        vpY: number;
      }
    | {
        kind: 'move';
        startX: number;
        startY: number;
        starts: Map<string, { x: number; y: number }>;
        /** Flat start coordinates for arrows (x1,y1,x2,y2) and stroke points. */
        free: Map<string, number[]>;
        /** Arrows attached to moved boxes; their SVG updates surgically. */
        arrowIds: string[];
        moved: boolean;
      }
    | {
        kind: 'resize';
        id: string;
        startX: number;
        startY: number;
        w0: number;
        h0: number;
        arrowIds: string[];
      }
    | { kind: 'create-shape'; id: string; startX: number; startY: number }
    | { kind: 'create-arrow'; arrowId: string; endpoint: 'from' | 'to' }
    | { kind: 'pen'; id: string; lastX: number; lastY: number }
    | { kind: 'erase'; changed: boolean }
    | { kind: 'marquee'; startX: number; startY: number }
    | {
        kind: 'pinch';
        dist0: number;
        midWorldX: number;
        midWorldY: number;
        pointers: Map<number, [number, number]>;
      }
    | null = null;

  private readonly pointers = new Map<number, [number, number]>();

  constructor(app: App, plugin: MyBoardPlugin, note: ReturnType<typeof cloneNote>) {
    super(app);
    this.plugin = plugin;
    this.note = cloneNote(note);
  }

  override async onOpen(): Promise<void> {
    this.modalEl.addClass('mb-whiteboard-modal');
    this.contentEl.setAttr('lang', getLocale());
    this.contentEl.setAttr('dir', getLocale() === 'ar' ? 'rtl' : 'ltr');
    this.contentEl.empty();
    this.elements = await this.plugin.loadWhiteboardElements(this.note);
    this.renderShell();
    this.fitView();
    this.renderElements();
    this.setTool('select');
    this.watchSidecar();
  }

  private renderShell(): void {
    const top = this.contentEl.createDiv({ cls: 'mb-wb-topbar' });
    const back = top.createEl('button', {
      cls: 'mb-wb-icon-btn',
      attr: { type: 'button', 'aria-label': t('common.done'), title: t('common.done') },
    });
    setIcon(back, 'check');
    back.addEventListener('click', () => this.close());

    this.titleInput = top.createEl('input', {
      cls: 'mb-wb-title',
      attr: { type: 'text', placeholder: t('wb.untitledTitle'), 'aria-label': t('wb.titleLabel') },
    });
    this.titleInput.value = this.note.title;
    this.titleInput.addEventListener('input', () => {
      this.note.title = this.titleInput.value;
      this.scheduleSave();
    });

    const group = (parent: HTMLElement): HTMLElement => parent.createDiv({ cls: 'mb-wb-group' });
    const undoBtn = group(top).createEl('button', {
      cls: 'mb-wb-icon-btn',
      attr: { type: 'button', 'aria-label': t('common.undo'), title: t('wb.undoTitle') },
    });
    setIcon(undoBtn, 'undo-2');
    undoBtn.addEventListener('click', () => this.undo());
    const redoBtn = group(top).createEl('button', {
      cls: 'mb-wb-icon-btn',
      attr: { type: 'button', 'aria-label': t('wb.redo'), title: t('wb.redoTitle') },
    });
    setIcon(redoBtn, 'redo-2');
    redoBtn.addEventListener('click', () => this.redo());

    const zoomGroup = group(top);
    const zoomOut = zoomGroup.createEl('button', {
      cls: 'mb-wb-icon-btn',
      attr: { type: 'button', 'aria-label': t('wb.zoomOut'), title: t('wb.zoomOut') },
    });
    setIcon(zoomOut, 'minus');
    zoomOut.addEventListener('click', () => this.zoomBy(1 / 1.25));
    this.zoomLabel = zoomGroup.createEl('button', {
      cls: 'mb-wb-zoom-label',
      attr: { type: 'button', title: t('wb.resetZoom') },
      text: '100%',
    });
    this.zoomLabel.addEventListener('click', () => this.zoomTo(1));
    const zoomIn = zoomGroup.createEl('button', {
      cls: 'mb-wb-icon-btn',
      attr: { type: 'button', 'aria-label': t('wb.zoomIn'), title: t('wb.zoomIn') },
    });
    setIcon(zoomIn, 'plus');
    zoomIn.addEventListener('click', () => this.zoomBy(1.25));
    const fitBtn = group(top).createEl('button', {
      cls: 'mb-wb-icon-btn',
      attr: { type: 'button', 'aria-label': t('wb.fitBoard'), title: t('wb.fitBoard') },
    });
    setIcon(fitBtn, 'frame');
    fitBtn.addEventListener('click', () => this.fitView());

    this.stickySwatchesEl = group(top);
    this.stickySwatchesEl.addClass('mb-wb-swatches');
    for (const color of STICKY_COLORS) {
      const sw = this.stickySwatchesEl.createEl('button', {
        cls: `mb-wb-swatch${color === this.stickyColor ? ' is-active' : ''}`,
        attr: {
          type: 'button',
          'aria-label': t('wb.stickyColor', { color }),
          title: t('wb.stickyColorTitle'),
        },
      });
      sw.style.background = color;
      sw.addEventListener('click', () => this.applyStickyColor(color));
    }
    this.inkSwatchesEl = group(top);
    this.inkSwatchesEl.addClass('mb-wb-swatches');
    for (const color of INK_COLORS) {
      const sw = this.inkSwatchesEl.createEl('button', {
        cls: `mb-wb-swatch mb-wb-swatch-ink${color === this.inkColor ? ' is-active' : ''}`,
        attr: {
          type: 'button',
          'aria-label': t('wb.inkColor', { color }),
          title: t('wb.inkColorTitle'),
        },
      });
      sw.style.background = color;
      sw.addEventListener('click', () => {
        this.inkColor = color;
        this.refreshSwatches();
      });
    }

    const exportBtn = group(top).createEl('button', {
      cls: 'mb-wb-icon-btn',
      attr: { type: 'button', 'aria-label': t('wb.exportPng'), title: t('wb.exportPng') },
    });
    setIcon(exportBtn, 'download');
    exportBtn.addEventListener('click', () => void this.exportPng());

    const templateBtn = group(top).createEl('button', {
      cls: 'mb-wb-icon-btn',
      attr: { type: 'button', 'aria-label': t('wb.insertTemplate'), title: t('wb.insertTemplate') },
    });
    setIcon(templateBtn, 'layout-template');
    templateBtn.addEventListener('click', () => this.openTemplates());

    const importBtn = group(top).createEl('button', {
      cls: 'mb-wb-icon-btn',
      attr: { type: 'button', 'aria-label': t('wb.importCanvas'), title: t('wb.importCanvas') },
    });
    setIcon(importBtn, 'file-up');
    importBtn.addEventListener('click', () => this.openCanvasImport());

    const canvasBtn = group(top).createEl('button', {
      cls: 'mb-wb-icon-btn',
      attr: { type: 'button', 'aria-label': t('wb.exportCanvas'), title: t('wb.exportCanvas') },
    });
    setIcon(canvasBtn, 'file-down');
    canvasBtn.addEventListener('click', () => void this.exportCanvas());

    const svgBtn = group(top).createEl('button', {
      cls: 'mb-wb-icon-btn',
      attr: { type: 'button', 'aria-label': t('wb.exportSvg'), title: t('wb.exportSvg') },
    });
    setIcon(svgBtn, 'shapes');
    svgBtn.addEventListener('click', () => this.exportSvg());

    this.savedEl = top.createSpan({ cls: 'mb-wb-saved', text: t('wb.saved') });

    const body = this.contentEl.createDiv({ cls: 'mb-wb-body' });
    const tools = body.createDiv({ cls: 'mb-wb-tools' });
    const toolDefs: Array<{ tool: Tool; icon: string; label: string }> = [
      { tool: 'select', icon: 'mouse-pointer-2', label: t('wb.toolSelect') },
      { tool: 'hand', icon: 'hand', label: t('wb.toolHand') },
      { tool: 'sticky', icon: 'sticky-note', label: t('wb.toolSticky') },
      { tool: 'text', icon: 'type', label: t('wb.toolText') },
      { tool: 'rect', icon: 'square', label: t('wb.toolRect') },
      { tool: 'ellipse', icon: 'circle', label: t('wb.toolEllipse') },
      { tool: 'arrow', icon: 'move-right', label: t('wb.toolArrow') },
      { tool: 'frame', icon: 'frame', label: t('wb.toolFrame') },
      { tool: 'pen', icon: 'pencil', label: t('wb.toolPen') },
      { tool: 'image', icon: 'image', label: t('wb.toolImage') },
      { tool: 'embed', icon: 'link', label: t('wb.toolEmbed') },
      { tool: 'eraser', icon: 'eraser', label: t('wb.toolEraser') },
    ];
    for (const def of toolDefs) {
      const btn = tools.createEl('button', {
        cls: 'mb-wb-tool',
        attr: { type: 'button', 'aria-label': def.label, title: def.label },
      });
      setIcon(btn, def.icon);
      btn.addEventListener('click', () => this.setTool(def.tool));
      this.toolButtons.set(def.tool, btn);
    }

    this.hostEl = body.createDiv({ cls: 'mb-wb-canvas' });
    this.hostEl.setAttribute('tabindex', '0');
    this.hostEl.setAttribute('aria-label', 'Whiteboard canvas');
    this.worldEl = this.hostEl.createDiv({ cls: 'mb-wb-world' });
    this.svgBelowEl = createSvg('svg');
    this.svgBelowEl.classList.add('mb-wb-svg');
    this.worldEl.appendChild(this.svgBelowEl);
    this.svgAboveEl = createSvg('svg');
    this.svgAboveEl.classList.add('mb-wb-svg');
    this.worldEl.appendChild(this.svgAboveEl);

    this.hintEl = this.hostEl.createDiv({ cls: 'mb-wb-hint' });
    this.panelEl = this.hostEl.createDiv({ cls: 'mb-wb-panel is-hidden' });
    if (this.plugin.data.settings.whiteboardMinimap) {
      this.minimapEl = this.hostEl.createEl('canvas', {
        cls: 'mb-wb-minimap',
        attr: { width: '184', height: '124', 'aria-label': t('wb.minimap') },
      });
      this.minimapEl.addEventListener('pointerdown', (event) => this.onMinimapPointer(event));
    }
    this.buildFindBar();
    this.bindPointer();
    this.hostEl.addEventListener('dblclick', (event) => this.onDoubleClick(event));
    this.hostEl.addEventListener('dragover', (event) => {
      if (!event.dataTransfer?.types.includes('Files')) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
      this.hostEl.addClass('is-drag-over');
    });
    this.hostEl.addEventListener('dragleave', () => this.hostEl.removeClass('is-drag-over'));
    this.hostEl.addEventListener('drop', (event) => {
      this.hostEl.removeClass('is-drag-over');
      if (!event.dataTransfer?.types.includes('Files')) return;
      event.preventDefault();
      const files = [...(event.dataTransfer.files ?? [])];
      if (!files.length) return;
      const [wx, wy] = this.screenToWorld(event.clientX, event.clientY);
      void this.addDroppedFiles(files, wx, wy);
    });
    this.hostEl.addEventListener('paste', (event) => {
      if (this.editingId) return;
      void this.addPastedContent(event);
    });
    this.hostEl.addEventListener('wheel', (event) => this.onWheel(event), { passive: false });
    this.modalEl.addEventListener('keydown', (event) => this.onKeyDown(event));
    // Escape while editing cancels the edit, never the modal (capture phase
    // runs before Obsidian's own Escape-to-close handler).
    this.modalEl.addEventListener(
      'keydown',
      (event) => {
        if (event.key === 'Escape' && this.editingId) {
          event.stopPropagation();
          this.editCommit?.(false);
        }
      },
      true,
    );
    this.modalEl.addEventListener('keyup', (event) => {
      if (event.key === ' ') this.spaceDown = false;
    });
  }

  private setTool(tool: Tool): void {
    this.tool = tool;
    for (const [t, btn] of this.toolButtons) btn.toggleClass('is-active', t === tool);
    this.hostEl?.toggleClass('is-pan-tool', tool === 'hand');
    this.stickySwatchesEl?.toggleClass(
      'is-visible',
      tool === 'sticky' || this.hasStickySelection(),
    );
    this.inkSwatchesEl?.toggleClass(
      'is-visible',
      tool === 'rect' ||
        tool === 'ellipse' ||
        tool === 'frame' ||
        tool === 'arrow' ||
        tool === 'pen' ||
        tool === 'text',
    );
    const hints: Record<Tool, string> = {
      select: t('wb.hintSelect'),
      hand: t('wb.hintHand'),
      sticky: t('wb.hintSticky'),
      text: t('wb.hintText'),
      rect: t('wb.hintRect'),
      ellipse: t('wb.hintEllipse'),
      frame: t('wb.hintFrame'),
      arrow: t('wb.hintArrow'),
      pen: t('wb.hintPen'),
      image: t('wb.hintImage'),
      embed: t('wb.hintEmbed'),
      eraser: t('wb.hintEraser'),
    };
    this.hintEl?.setText(hints[tool]);
  }

  /** Builds the Ctrl+F find bar (hidden until toggled). */
  private buildFindBar(): void {
    const bar = this.hostEl.createDiv({ cls: 'mb-wb-find is-hidden' });
    this.findBarEl = bar;
    const icon = bar.createSpan({ cls: 'mb-wb-find-icon' });
    setIcon(icon, 'search');
    this.findInput = bar.createEl('input', {
      cls: 'mb-wb-find-input',
      attr: {
        type: 'search',
        placeholder: t('wb.findPlaceholder'),
        'aria-label': t('wb.findLabel'),
      },
    });
    bar.createSpan({ cls: 'mb-wb-find-count', text: '' });
    const prev = bar.createEl('button', {
      cls: 'mb-wb-find-btn',
      attr: { type: 'button', 'aria-label': t('wb.previousMatch'), title: t('wb.previousMatch') },
    });
    setIcon(prev, 'chevron-up');
    prev.addEventListener('click', () => this.cycleFind(-1));
    const next = bar.createEl('button', {
      cls: 'mb-wb-find-btn',
      attr: { type: 'button', 'aria-label': t('wb.nextMatch'), title: t('wb.nextMatch') },
    });
    setIcon(next, 'chevron-down');
    next.addEventListener('click', () => this.cycleFind(1));
    const close = bar.createEl('button', {
      cls: 'mb-wb-find-btn',
      attr: { type: 'button', 'aria-label': t('wb.closeFind'), title: t('wb.closeFindTitle') },
    });
    setIcon(close, 'x');
    close.addEventListener('click', () => this.closeFind());
    this.findInput.addEventListener('input', () => this.applyFind(this.findInput?.value ?? ''));
    this.findInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        event.stopPropagation();
        this.cycleFind(event.shiftKey ? -1 : 1);
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        this.closeFind();
      }
    });
  }

  /** Shows or hides the find bar, focusing its input when shown. */
  private toggleFind(open: boolean): void {
    if (!this.findBarEl || !this.findInput) return;
    this.findBarEl.toggleClass('is-hidden', !open);
    if (open) {
      this.findInput.focus();
      this.findInput.select();
    } else {
      this.closeFind();
    }
  }

  /** Recomputes find matches and dims non-matching elements. */
  private applyFind(queryRaw: string): void {
    const query = queryRaw.trim().toLocaleLowerCase();
    const matches = query
      ? this.elements.filter((e) => elementSearchText(e).includes(query)).map((e) => e.id)
      : [];
    this.findMatches = matches;
    this.findIndex = 0;
    const matchSet = new Set(matches);
    for (const [id, node] of this.nodeById) {
      node.toggleClass('is-dimmed', Boolean(query) && !matchSet.has(id));
      node.toggleClass('is-find-current', false);
    }
    for (const svg of [this.svgBelowEl, this.svgAboveEl]) {
      svg.querySelectorAll('[data-arrow-id], [data-stroke-id]').forEach((el) => {
        const id = el.getAttribute('data-arrow-id') ?? el.getAttribute('data-stroke-id');
        if (!id) return;
        if (!query) el.removeAttribute('opacity');
        else el.setAttribute('opacity', matchSet.has(id) ? '1' : '0.12');
      });
    }
    const count = this.findBarEl?.querySelector('.mb-wb-find-count');
    count?.setText(
      query
        ? matches.length
          ? t('wb.foundCount', { count: matches.length })
          : t('wb.noMatches')
        : '',
    );
    if (matches.length) this.focusFindMatch();
  }

  /** Centers the viewport on the current find match and highlights it. */
  private focusFindMatch(): void {
    const id = this.findMatches[this.findIndex];
    if (!id) return;
    for (const [nodeId, node] of this.nodeById) {
      node.toggleClass('is-find-current', nodeId === id);
    }
    const element = this.elements.find((e) => e.id === id);
    const b = element ? elementBounds(element) : null;
    if (b) this.centerViewOn(b.x + b.w / 2, b.y + b.h / 2);
  }

  /** Moves to the next or previous find match. */
  private cycleFind(direction: 1 | -1): void {
    if (!this.findMatches.length) return;
    const len = this.findMatches.length;
    this.findIndex = (this.findIndex + direction + len) % len;
    this.focusFindMatch();
  }

  /** Hides the find bar and clears all dimming. */
  private closeFind(): void {
    this.findBarEl?.addClass('is-hidden');
    if (this.findInput) this.findInput.value = '';
    this.applyFind('');
    this.hostEl.focus({ preventScroll: true });
  }

  private hasStickySelection(): boolean {
    return [...this.selected].some(
      (id) => this.elements.find((e) => e.id === id)?.type === 'sticky',
    );
  }

  private refreshSwatches(): void {
    this.stickySwatchesEl.querySelectorAll('.mb-wb-swatch').forEach((el, i) => {
      el.toggleClass('is-active', STICKY_COLORS[i] === this.stickyColor);
    });
    this.inkSwatchesEl.querySelectorAll('.mb-wb-swatch').forEach((el, i) => {
      el.toggleClass('is-active', INK_COLORS[i] === this.inkColor);
    });
    this.stickySwatchesEl.toggleClass(
      'is-visible',
      this.tool === 'sticky' || this.hasStickySelection(),
    );
  }

  private applyStickyColor(color: string): void {
    this.stickyColor = color;
    const stickies = this.elements.filter((e) => e.type === 'sticky' && this.selected.has(e.id));
    if (stickies.length) {
      this.pushHistory();
      for (const s of stickies) if (s.type === 'sticky') s.color = color;
      this.renderElements();
      this.scheduleSave();
    }
    this.refreshSwatches();
  }

  // ---------------------------------------------------------------------------
  // Rendering
  // ---------------------------------------------------------------------------

  /** Spatial index for hit testing, rebuilt lazily after structural changes. */
  private spatialIndex(): SpatialIndex {
    if (!this.spatial) this.spatial = buildSpatialIndex(this.elements);
    return this.spatial;
  }

  private renderElements(): void {
    this.spatial = null;
    this.worldEl.querySelectorAll('.mb-wb-el').forEach((el) => el.remove());
    this.nodeById.clear();
    for (const element of this.elements) {
      if (element.type === 'arrow' || element.type === 'stroke') continue;
      const node = this.createElementNode(element);
      this.worldEl.insertBefore(node, this.svgAboveEl);
      this.nodeById.set(element.id, node);
    }
    this.renderSvg(this.svgBelowEl, false);
    this.renderSvg(this.svgAboveEl, true);
    this.updateSelectionVisuals();
  }

  private createElementNode(element: WbElement): HTMLElement {
    if (element.type === 'arrow' || element.type === 'stroke') {
      return this.worldEl.createDiv({ cls: 'mb-wb-el' });
    }
    const node = this.worldEl.createDiv({
      cls: `mb-wb-el mb-wb-${element.type}`,
      attr: { 'data-element-id': element.id },
    });
    node.style.left = `${element.x}px`;
    node.style.top = `${element.y}px`;
    node.style.width = `${element.w}px`;
    node.style.height = `${element.h}px`;
    const opacity = elementOpacity(element);
    if (opacity < 1) node.style.opacity = String(opacity);
    if (isLocked(element)) {
      node.addClass('is-locked');
      const lock = node.createSpan({ cls: 'mb-wb-lock-badge' });
      setIcon(lock, 'lock');
    }
    if (element.type === 'sticky') {
      node.style.background = element.color;
      const body = node.createDiv({ cls: 'mb-wb-el-text' });
      this.renderElementText(element, body, node);
    } else if (element.type === 'text') {
      node.style.color = element.color;
      node.style.fontSize = `${element.size}px`;
      const body = node.createDiv({ cls: 'mb-wb-el-text' });
      this.renderElementText(element, body, node);
    } else if (element.type === 'frame') {
      node.style.borderColor = element.color;
      const label = node.createDiv({ cls: 'mb-wb-el-text mb-wb-frame-label' });
      label.style.color = element.color;
      this.renderElementText(element, label, node);
    } else if (element.type === 'rect' || element.type === 'ellipse') {
      node.style.border = `${element.strokeWidth}px solid ${element.stroke}`;
      if (element.fill) node.style.background = element.fill;
      if (element.type === 'ellipse') node.addClass('mb-wb-ellipse');
      const body = node.createDiv({ cls: 'mb-wb-el-text mb-wb-shape-text' });
      body.textContent = element.text ?? '';
    } else if (element.type === 'image') {
      const img = node.createEl('img', {
        cls: 'mb-wb-image',
        attr: { src: this.plugin.imageSrc(element.path), alt: element.name, draggable: 'false' },
      });
      img.draggable = false;
    } else if (element.type === 'embed') {
      const missing = !this.app.vault.getAbstractFileByPath(element.path);
      if (missing) node.addClass('is-missing');
      const icon = node.createSpan({ cls: 'mb-wb-embed-icon' });
      setIcon(icon, embedIconName(element.path));
      const text = node.createDiv({ cls: 'mb-wb-embed-text' });
      text.createDiv({ cls: 'mb-wb-embed-name', text: element.name });
      text.createDiv({
        cls: 'mb-wb-embed-path',
        text: missing ? t('wb.missingPath', { path: element.path }) : element.path,
      });
    }
    node.addEventListener('pointerdown', (event) => this.onElementPointerDown(event, element.id));
    node.addEventListener('click', (event) => {
      if (this.editingId || (!event.metaKey && !event.ctrlKey)) return;
      const anchor = (event.target as Element).closest?.('a');
      const href = anchor?.getAttribute('data-href') ?? anchor?.getAttribute('href');
      if (!href) return;
      event.preventDefault();
      event.stopPropagation();
      void this.app.workspace.openLinkText(href, '', true);
    });
    return node;
  }

  /**
   * Renders sticky/text/frame bodies as Markdown (live preview) so links,
   * lists, and emphasis work on the board; plain text returns while
   * editing (see startEdit). Empty bodies stay empty text nodes.
   */
  private renderElementText(element: WbBox, body: HTMLElement, node: HTMLElement): void {
    const text =
      element.type === 'frame' || element.type === 'sticky' || element.type === 'text'
        ? element.text
        : '';
    if (!text.trim()) {
      body.textContent = text;
      return;
    }
    body.textContent = text;
    void MarkdownRenderer.render(this.app, text, body, '', this.renderComponent).then(() => {
      // A rerender may have replaced this node while rendering finished.
      if (!node.isConnected) body.empty();
    });
  }

  /** Builds one arrow's SVG group (shaft, head, label, selection handles). */
  private buildArrowGroup(arrow: WbArrow, byId: Map<string, WbElement>): SVGGElement {
    const ns = 'http://www.w3.org/2000/svg';
    const group = document.createElementNS(ns, 'g');
    group.setAttribute('data-arrow-id', arrow.id);
    const add = (tag: string, attrs: Record<string, string>): SVGElement => {
      const el = document.createElementNS(ns, tag);
      for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
      group.appendChild(el);
      return el;
    };
    const [[x1, y1], [x2, y2]] = arrowEndpoints(arrow, byId);
    const [ccx, ccy] = arrowControlPoint(arrow, byId);
    add('path', {
      d: arrowPathD(arrow, byId),
      fill: 'none',
      stroke: arrow.color,
      'stroke-width': String(arrow.width),
      'stroke-linecap': 'round',
      'data-arrow-id': arrow.id,
    });
    add('polygon', {
      points: arrowHeadPoints(ccx, ccy, x2, y2, 16),
      fill: arrow.color,
      'data-arrow-id': arrow.id,
    });
    if (arrow.label) {
      const [lx, ly] = arrowPointAt(arrow, byId, 0.5);
      const textEl = add('text', {
        x: String(lx),
        y: String(ly - 8 / this.viewport.k),
        'text-anchor': 'middle',
        class: 'mb-wb-arrow-label',
        'data-arrow-id': arrow.id,
      });
      textEl.setAttribute('font-size', String(14 / this.viewport.k));
      textEl.textContent = arrow.label;
    }
    if (this.selected.has(arrow.id)) {
      for (const [hx, hy, endpoint] of [
        [x1, y1, 'from'],
        [x2, y2, 'to'],
      ] as Array<[number, number, string]>) {
        add('circle', {
          cx: String(hx),
          cy: String(hy),
          r: String(7 / this.viewport.k),
          fill: '#fff',
          stroke: 'var(--interactive-accent)',
          'stroke-width': String(2 / this.viewport.k),
          class: 'mb-wb-arrow-handle',
          'data-arrow-id': arrow.id,
          'data-endpoint': endpoint,
        });
      }
    }
    return group;
  }

  /** Builds one freehand stroke's SVG path. */
  private buildStrokePath(stroke: WbStroke): SVGPathElement {
    const path = createSvg('path');
    path.setAttribute('d', strokePathD(stroke.points));
    path.setAttribute('fill', 'none');
    path.setAttribute('stroke', stroke.color);
    path.setAttribute('stroke-width', String(stroke.width));
    path.setAttribute('stroke-linecap', 'round');
    path.setAttribute('stroke-linejoin', 'round');
    path.setAttribute('data-stroke-id', stroke.id);
    return path;
  }

  /** Rebuilds one arrow's SVG group in place (drag-rate updates). */
  private updateArrowSvg(id: string): void {
    const arrow = this.elements.find((e) => e.id === id);
    const old = this.arrowGroupById.get(id);
    if (!arrow || arrow.type !== 'arrow') {
      old?.remove();
      this.arrowGroupById.delete(id);
      return;
    }
    const group = this.buildArrowGroup(arrow, new Map(this.elements.map((e) => [e.id, e])));
    if (old) old.replaceWith(group);
    else this.svgBelowEl.appendChild(group);
    this.arrowGroupById.set(id, group);
  }

  /** Updates one stroke's path data in place (pen/frame drags). */
  private updateStrokeSvg(id: string): void {
    const stroke = this.elements.find((e) => e.id === id);
    const node = this.strokeNodeById.get(id);
    if (!stroke || stroke.type !== 'stroke') {
      node?.remove();
      this.strokeNodeById.delete(id);
      return;
    }
    if (node) node.setAttribute('d', strokePathD(stroke.points));
    else {
      const path = this.buildStrokePath(stroke);
      this.svgAboveEl.appendChild(path);
      this.strokeNodeById.set(id, path);
    }
  }

  /** Ids of arrows attached to a box (either endpoint). */
  private attachedArrowIds(boxId: string): string[] {
    return this.elements
      .filter((e) => e.type === 'arrow' && (e.fromId === boxId || e.toId === boxId))
      .map((e) => e.id);
  }

  private renderSvg(svg: SVGSVGElement, strokesOnly: boolean): void {
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    const byId = new Map(this.elements.map((e) => [e.id, e]));
    if (!strokesOnly) {
      this.arrowGroupById.clear();
      for (const element of this.elements) {
        if (element.type !== 'arrow') continue;
        const group = this.buildArrowGroup(element, byId);
        svg.appendChild(group);
        this.arrowGroupById.set(element.id, group);
      }
    } else {
      this.strokeNodeById.clear();
      for (const element of this.elements) {
        if (element.type !== 'stroke') continue;
        const path = this.buildStrokePath(element);
        svg.appendChild(path);
        this.strokeNodeById.set(element.id, path);
      }
    }
  }

  private updateSelectionVisuals(): void {
    for (const [id, node] of this.nodeById) {
      node.toggleClass('is-selected', this.selected.has(id));
    }
    this.worldEl.querySelector('.mb-wb-resize-handle')?.remove();
    if (this.selected.size === 1) {
      const id = [...this.selected][0];
      const element = this.elements.find((e) => e.id === id);
      if (element && isBox(element)) {
        const handle = this.worldEl.createDiv({ cls: 'mb-wb-resize-handle' });
        const size = 14 / this.viewport.k;
        handle.style.width = `${size}px`;
        handle.style.height = `${size}px`;
        handle.style.left = `${element.x + element.w - size / 2}px`;
        handle.style.top = `${element.y + element.h - size / 2}px`;
        handle.dataset.elementId = id;
        handle.addEventListener('pointerdown', (event) => {
          event.stopPropagation();
          event.preventDefault();
          const box = element;
          this.pushHistory();
          this.drag = {
            kind: 'resize',
            id,
            startX: event.clientX,
            startY: event.clientY,
            w0: box.w,
            h0: box.h,
            arrowIds: this.attachedArrowIds(id),
          };
          this.hostEl.setPointerCapture(event.pointerId);
        });
      }
    }
    this.renderSvg(this.svgBelowEl, false);
    this.updateSelectionPanel();
  }

  /**
   * Rebuilds the contextual selection panel when the selection changes.
   * Panel actions that mutate the board set panelDirty so labels refresh.
   */
  private updateSelectionPanel(): void {
    if (!this.panelEl) return;
    const key = [...this.selected].sort().join('|');
    const show = this.selected.size > 0 && !this.editingId;
    this.panelEl.toggleClass('is-hidden', !show);
    if (!show) {
      this.panelEl.empty();
      this.panelKey = '';
      this.panelBase = null;
      return;
    }
    if (!this.panelDirty && key === this.panelKey) return;
    this.panelDirty = false;
    this.panelKey = key;
    this.panelBase = this.snapshot();
    const panel = this.panelEl;
    panel.empty();
    const els = this.elements.filter((e) => this.selected.has(e.id));
    const boxes = els.filter(isBox);
    panel.createSpan({
      cls: 'mb-wb-panel-title',
      text:
        els.length === 1 ? elementTypeLabel(els[0]) : t('wb.elementsCount', { count: els.length }),
    });
    const button = (label: string, fn: () => void): HTMLButtonElement => {
      const btn = panel.createEl('button', {
        cls: 'mb-wb-panel-btn',
        attr: { type: 'button', title: label },
        text: label,
      });
      btn.addEventListener('click', fn);
      return btn;
    };
    button(t('common.duplicate'), () => this.duplicateSelection());
    button(t('common.delete'), () => this.deleteSelection());
    button(t('wb.bringToFront'), () => this.reorderSelection(true));
    button(t('wb.sendToBack'), () => this.reorderSelection(false));
    if (boxes.length) {
      const allLocked = boxes.every((b) => isLocked(b));
      button(allLocked ? t('wb.unlock') : t('wb.lock'), () => this.toggleLock());
    }
    if (els.length === 1) {
      const el = els[0];
      if (el.type === 'embed' || el.type === 'image') {
        button(t('wb.openFile'), () => this.openVaultFile(el.path));
      }
      if (el.type === 'frame') {
        button(t('wb.selectContents'), () => this.selectFrameContents(el.id));
      }
      if (isBox(el)) {
        const row = panel.createDiv({ cls: 'mb-wb-panel-row' });
        row.createSpan({ cls: 'mb-wb-panel-label', text: t('wb.opacity') });
        const slider = row.createEl('input', {
          cls: 'mb-wb-panel-range',
          attr: {
            type: 'range',
            min: '5',
            max: '100',
            step: '1',
            'aria-label': t('wb.elementOpacity'),
          },
        });
        slider.value = String(Math.round(elementOpacity(el) * 100));
        slider.addEventListener('input', () => {
          el.opacity = Number(slider.value) / 100;
          const node = this.nodeById.get(el.id);
          if (node) node.style.opacity = String(el.opacity);
        });
        slider.addEventListener('change', () => this.commitPanelEdit());
      }
      if (el.type === 'arrow') {
        const labelRow = panel.createDiv({ cls: 'mb-wb-panel-row' });
        labelRow.createSpan({ cls: 'mb-wb-panel-label', text: t('wb.label') });
        const input = labelRow.createEl('input', {
          cls: 'mb-wb-panel-input',
          attr: {
            type: 'text',
            placeholder: t('wb.connectorLabel'),
            'aria-label': t('wb.connectorLabel'),
          },
        });
        input.value = el.label ?? '';
        input.addEventListener('input', () => {
          const value = input.value.trim();
          if (value) el.label = value;
          else delete el.label;
          this.updateArrowSvg(el.id);
        });
        input.addEventListener('change', () => this.commitPanelEdit());
        const bendRow = panel.createDiv({ cls: 'mb-wb-panel-row' });
        bendRow.createSpan({ cls: 'mb-wb-panel-label', text: t('wb.curve') });
        const bend = bendRow.createEl('input', {
          cls: 'mb-wb-panel-range',
          attr: {
            type: 'range',
            min: '-45',
            max: '45',
            step: '1',
            'aria-label': t('wb.connectorCurve'),
          },
        });
        bend.value = String(Math.round((el.bend ?? 0) * 100));
        bend.addEventListener('input', () => {
          const value = Number(bend.value) / 100;
          if (value) el.bend = value;
          else delete el.bend;
          this.updateArrowSvg(el.id);
        });
        bend.addEventListener('change', () => this.commitPanelEdit());
      }
    }
    if (boxes.length >= 2) {
      const row = panel.createDiv({ cls: 'mb-wb-panel-row' });
      row.createSpan({ cls: 'mb-wb-panel-label', text: t('wb.align') });
      const modes: Array<[WbAlignMode, string]> = [
        ['left', t('wb.alignLeft')],
        ['center-x', t('wb.alignCenter')],
        ['right', t('wb.alignRight')],
        ['top', t('wb.alignTop')],
        ['middle-y', t('wb.alignMiddle')],
        ['bottom', t('wb.alignBottom')],
      ];
      for (const [mode, label] of modes) {
        const btn = row.createEl('button', {
          cls: 'mb-wb-panel-btn',
          attr: { type: 'button', title: `Align ${label.toLocaleLowerCase()}` },
          text: label,
        });
        btn.addEventListener('click', () => this.applyAlignment(mode));
      }
    }
    if (boxes.length >= 3) {
      const row = panel.createDiv({ cls: 'mb-wb-panel-row' });
      row.createSpan({ cls: 'mb-wb-panel-label', text: t('wb.distribute') });
      const spreadH = row.createEl('button', {
        cls: 'mb-wb-panel-btn',
        attr: { type: 'button', title: t('wb.distributeHorizontal') },
        text: t('wb.horizontal'),
      });
      spreadH.addEventListener('click', () => this.applyDistribution('x'));
      const spreadV = row.createEl('button', {
        cls: 'mb-wb-panel-btn',
        attr: { type: 'button', title: t('wb.distributeVertical') },
        text: t('wb.vertical'),
      });
      spreadV.addEventListener('click', () => this.applyDistribution('y'));
    }
  }

  /** Commits a panel slider/input edit to history using the panel base snapshot. */
  private commitPanelEdit(): void {
    if (this.panelBase !== null && this.panelBase !== this.snapshot()) {
      this.undoStack.push(this.panelBase);
      if (this.undoStack.length > 60) this.undoStack.shift();
      this.redoStack = [];
      this.scheduleSave();
    }
    this.panelBase = this.snapshot();
  }

  /** Moves selected elements to the front (end) or back (start) of the stack. */
  private reorderSelection(toFront: boolean): void {
    if (!this.selected.size) return;
    this.pushHistory();
    const chosen = this.elements.filter((e) => this.selected.has(e.id));
    const rest = this.elements.filter((e) => !this.selected.has(e.id));
    this.elements = toFront ? [...rest, ...chosen] : [...chosen, ...rest];
    this.panelDirty = true;
    this.renderElements();
    this.scheduleSave();
  }

  /** Locks or unlocks the selected boxes (locked when not all locked). */
  private toggleLock(): void {
    const boxes = this.elements.filter((e): e is WbBox => this.selected.has(e.id) && isBox(e));
    if (!boxes.length) return;
    const lock = !boxes.every((b) => isLocked(b));
    this.pushHistory();
    for (const box of boxes) {
      if (lock) box.locked = true;
      else delete box.locked;
    }
    this.panelDirty = true;
    this.renderElements();
    this.scheduleSave();
  }

  /** Applies an alignment to selected unlocked boxes. */
  private applyAlignment(mode: WbAlignMode): void {
    const positions = alignBoxIds(this.elements, this.selected, mode);
    if (!positions.size) return;
    this.pushHistory();
    for (const [id, pos] of positions) {
      const el = this.elements.find((e) => e.id === id);
      if (el && isBox(el) && !isLocked(el)) {
        el.x = pos.x;
        el.y = pos.y;
      }
    }
    this.renderElements();
    this.scheduleSave();
  }

  /** Applies even distribution to selected unlocked boxes. */
  private applyDistribution(axis: 'x' | 'y'): void {
    const positions = distributeBoxIds(this.elements, this.selected, axis);
    if (!positions.size) return;
    this.pushHistory();
    for (const [id, pos] of positions) {
      const el = this.elements.find((e) => e.id === id);
      if (el && isBox(el) && !isLocked(el)) {
        el.x = pos.x;
        el.y = pos.y;
      }
    }
    this.renderElements();
    this.scheduleSave();
  }

  /** Selects every element whose center lies inside the given frame. */
  private selectFrameContents(frameId: string): void {
    const frame = this.elements.find((e) => e.id === frameId);
    if (!frame || frame.type !== 'frame') return;
    this.selected = new Set(
      this.elements
        .filter((e) => {
          if (e.id === frame.id) return false;
          const b = elementBounds(e);
          if (!b) return false;
          const cx = b.x + b.w / 2;
          const cy = b.y + b.h / 2;
          return (
            cx >= frame.x && cx <= frame.x + frame.w && cy >= frame.y && cy <= frame.y + frame.h
          );
        })
        .map((e) => e.id),
    );
    this.panelDirty = true;
    this.updateSelectionVisuals();
  }

  // ---------------------------------------------------------------------------
  // Viewport
  // ---------------------------------------------------------------------------

  private applyViewport(): void {
    const { x, y, k } = this.viewport;
    this.worldEl.style.transform = `translate(${x}px, ${y}px) scale(${k})`;
    this.hostEl.style.backgroundSize = `${24 * k}px ${24 * k}px`;
    this.hostEl.style.backgroundPosition = `${x}px ${y}px`;
    this.zoomLabel.setText(`${Math.round(k * 100)}%`);
    this.drawMinimapSoon();
  }

  /** Centers the viewport on a world point (find cycling, minimap). */
  private centerViewOn(wx: number, wy: number): void {
    const r = this.hostEl.getBoundingClientRect();
    this.viewport.x = r.width / 2 - wx * this.viewport.k;
    this.viewport.y = r.height / 2 - wy * this.viewport.k;
    this.applyViewport();
  }

  /** Schedules a minimap redraw on the next animation frame. */
  private drawMinimapSoon(): void {
    if (!this.minimapEl || this.minimapFrame) return;
    this.minimapFrame = window.requestAnimationFrame(() => {
      this.minimapFrame = 0;
      this.drawMinimap();
    });
  }

  /** Draws the board overview: element rects plus the visible viewport. */
  private drawMinimap(): void {
    const canvas = this.minimapEl;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const cw = canvas.width;
    const ch = canvas.height;
    ctx.clearRect(0, 0, cw, ch);
    const host = this.hostEl.getBoundingClientRect();
    const [vx0, vy0] = this.screenToWorld(host.left, host.top);
    const [vx1, vy1] = this.screenToWorld(host.right, host.bottom);
    const bounds = boardBounds(this.elements);
    const bx = bounds ? Math.min(bounds.x, vx0) : vx0;
    const by = bounds ? Math.min(bounds.y, vy0) : vy0;
    const bx2 = bounds ? Math.max(bounds.x + bounds.w, vx1) : vx1;
    const by2 = bounds ? Math.max(bounds.y + bounds.h, vy1) : vy1;
    const bw = Math.max(1, bx2 - bx);
    const bh = Math.max(1, by2 - by);
    const k = Math.min((cw - 12) / bw, (ch - 12) / bh);
    const ox = (cw - bw * k) / 2 - bx * k;
    const oy = (ch - bh * k) / 2 - by * k;
    this.minimapTf = { x: ox, y: oy, k };
    for (const element of this.elements) {
      const b = elementBounds(element);
      if (!b) continue;
      const x = b.x * k + ox;
      const y = b.y * k + oy;
      const w = Math.max(2, b.w * k);
      const h = Math.max(2, b.h * k);
      ctx.fillStyle =
        element.type === 'sticky'
          ? element.color
          : element.type === 'frame'
            ? 'rgba(127,127,127,0.15)'
            : element.type === 'embed'
              ? '#7aa2f7'
              : element.type === 'image'
                ? '#9a9aa2'
                : element.type === 'arrow' || element.type === 'stroke'
                  ? 'rgba(200,200,200,0.7)'
                  : 'rgba(154,154,162,0.55)';
      ctx.fillRect(x, y, w, h);
    }
    ctx.strokeStyle = '#8ab4f8';
    ctx.lineWidth = 1.5;
    ctx.strokeRect(vx0 * k + ox, vy0 * k + oy, (vx1 - vx0) * k, (vy1 - vy0) * k);
  }

  /** Clicking or dragging the minimap pans the viewport to that spot. */
  private onMinimapPointer(event: PointerEvent): void {
    const canvas = this.minimapEl;
    if (!canvas || !this.minimapTf) return;
    const move = (moveEvent: PointerEvent): void => {
      const tf = this.minimapTf;
      if (!tf) return;
      const r = canvas.getBoundingClientRect();
      const mx = ((moveEvent.clientX - r.left) / r.width) * canvas.width;
      const my = ((moveEvent.clientY - r.top) / r.height) * canvas.height;
      this.centerViewOn((mx - tf.x) / tf.k, (my - tf.y) / tf.k);
    };
    move(event);
    canvas.setPointerCapture(event.pointerId);
    const up = (): void => {
      canvas.removeEventListener('pointermove', move);
      canvas.removeEventListener('pointerup', up);
    };
    canvas.addEventListener('pointermove', move);
    canvas.addEventListener('pointerup', up);
  }

  private screenToWorld(clientX: number, clientY: number): [number, number] {
    const r = this.hostEl.getBoundingClientRect();
    return [
      (clientX - r.left - this.viewport.x) / this.viewport.k,
      (clientY - r.top - this.viewport.y) / this.viewport.k,
    ];
  }

  private zoomAt(clientX: number, clientY: number, factor: number): void {
    const r = this.hostEl.getBoundingClientRect();
    const [wx, wy] = this.screenToWorld(clientX, clientY);
    this.viewport.k = Math.min(3, Math.max(0.08, this.viewport.k * factor));
    this.viewport.x = clientX - r.left - wx * this.viewport.k;
    this.viewport.y = clientY - r.top - wy * this.viewport.k;
    this.applyViewport();
    this.updateSelectionVisuals();
  }

  private zoomBy(factor: number): void {
    const r = this.hostEl.getBoundingClientRect();
    this.zoomAt(r.left + r.width / 2, r.top + r.height / 2, factor);
  }

  private zoomTo(k: number): void {
    const r = this.hostEl.getBoundingClientRect();
    this.zoomAt(r.left + r.width / 2, r.top + r.height / 2, k / this.viewport.k);
  }

  private fitView(): void {
    const bounds = boardBounds(this.elements);
    const r = this.hostEl?.getBoundingClientRect();
    if (!bounds || !r || r.width === 0) {
      this.viewport = { x: 120, y: 80, k: 1 };
      this.applyViewport();
      return;
    }
    const k = Math.min(
      1.5,
      Math.max(0.08, Math.min((r.width - 120) / bounds.w, (r.height - 120) / bounds.h)),
    );
    this.viewport.k = Number.isFinite(k) ? k : 1;
    this.viewport.x = (r.width - bounds.w * this.viewport.k) / 2 - bounds.x * this.viewport.k;
    this.viewport.y = (r.height - bounds.h * this.viewport.k) / 2 - bounds.y * this.viewport.k;
    this.applyViewport();
  }

  // ---------------------------------------------------------------------------
  // Pointer interaction
  // ---------------------------------------------------------------------------

  private bindPointer(): void {
    this.hostEl.addEventListener('pointerdown', (event) => this.onPointerDown(event));
    this.hostEl.addEventListener('pointermove', (event) => this.onPointerMove(event));
    this.hostEl.addEventListener('pointerup', (event) => this.onPointerUp(event));
    this.hostEl.addEventListener('pointercancel', (event) => this.onPointerUp(event));
  }

  private onWheel(event: WheelEvent): void {
    event.preventDefault();
    if (event.ctrlKey || event.metaKey) {
      const factor = Math.exp(-event.deltaY * 0.0015);
      this.zoomAt(event.clientX, event.clientY, factor);
    } else {
      const scale = event.deltaMode === 1 ? 24 : 1;
      this.viewport.x -= event.deltaX * scale;
      this.viewport.y -= event.deltaY * scale;
      this.applyViewport();
    }
  }

  private elementAtPoint(wx: number, wy: number): WbElement | undefined {
    const candidates = new Set(
      querySpatialBounds(this.spatialIndex(), { x: wx, y: wy, w: 0, h: 0 }),
    );
    for (let i = this.elements.length - 1; i >= 0; i--) {
      const element = this.elements[i];
      if (!isBox(element) || !candidates.has(element.id)) continue;
      if (
        wx >= element.x &&
        wx <= element.x + element.w &&
        wy >= element.y &&
        wy <= element.y + element.h
      ) {
        return element;
      }
    }
    return undefined;
  }

  /** Topmost element of any kind at a point (eraser hit testing). */
  private hitAnyElement(wx: number, wy: number): WbElement | undefined {
    const box = this.elementAtPoint(wx, wy);
    if (box) return box;
    for (let i = this.elements.length - 1; i >= 0; i--) {
      const element = this.elements[i];
      if (element.type === 'arrow' && this.pointNearArrow(element, wx, wy)) return element;
      if (element.type === 'stroke') {
        const threshold = Math.max(10 / this.viewport.k, element.width / 2);
        if (distanceToStroke(element.points, wx, wy) <= threshold) return element;
      }
    }
    return undefined;
  }

  /** Erases the topmost element at a point (locked boxes are immune). */
  private eraseAt(wx: number, wy: number): boolean {
    const hit = this.hitAnyElement(wx, wy);
    if (!hit || isLocked(hit)) return false;
    this.elements = this.elements.filter((e) => e.id !== hit.id);
    for (const el of this.elements) {
      if (el.type === 'arrow') {
        if (el.fromId === hit.id) delete el.fromId;
        if (el.toId === hit.id) delete el.toId;
      }
    }
    this.selected.delete(hit.id);
    return true;
  }

  private onElementPointerDown(event: PointerEvent, id: string): void {
    if (this.editingId || this.tool !== 'select') return;
    event.stopPropagation();
    this.hostEl.focus({ preventScroll: true });
    if (event.shiftKey) {
      if (this.selected.has(id)) this.selected.delete(id);
      else this.selected.add(id);
      this.updateSelectionVisuals();
      this.refreshSwatches();
      return;
    }
    if (!this.selected.has(id)) this.selected = new Set([id]);
    const starts = new Map<string, { x: number; y: number }>();
    const free = new Map<string, number[]>();
    for (const elementId of this.selected) {
      const el = this.elements.find((e) => e.id === elementId);
      if (el && isBox(el) && !isLocked(el)) starts.set(elementId, { x: el.x, y: el.y });
    }
    // Dragging a frame carries the elements centered inside it along.
    for (const elementId of this.selected) {
      const frame = this.elements.find((e) => e.id === elementId);
      if (!frame || frame.type !== 'frame' || isLocked(frame)) continue;
      for (const el of this.elements) {
        if (el.id === frame.id || starts.has(el.id) || free.has(el.id) || isLocked(el)) continue;
        const b = elementBounds(el);
        if (!b) continue;
        const cx = b.x + b.w / 2;
        const cy = b.y + b.h / 2;
        const inside =
          cx >= frame.x && cx <= frame.x + frame.w && cy >= frame.y && cy <= frame.y + frame.h;
        if (!inside) continue;
        if (isBox(el)) starts.set(el.id, { x: el.x, y: el.y });
        else if (el.type === 'arrow') free.set(el.id, [el.x1, el.y1, el.x2, el.y2]);
        else if (el.type === 'stroke')
          free.set(
            el.id,
            el.points.flatMap((pt) => [pt[0], pt[1]]),
          );
      }
    }
    if (!starts.size && !free.size) return;
    this.pushHistory();
    const arrowIds = new Set<string>();
    for (const boxId of starts.keys()) {
      for (const arrowId of this.attachedArrowIds(boxId)) arrowIds.add(arrowId);
    }
    for (const [freeId, flat] of free) {
      void flat;
      const el = this.elements.find((e) => e.id === freeId);
      if (el?.type === 'arrow') arrowIds.add(freeId);
    }
    this.drag = {
      kind: 'move',
      startX: event.clientX,
      startY: event.clientY,
      starts,
      free,
      arrowIds: [...arrowIds],
      moved: false,
    };
    this.hostEl.setPointerCapture(event.pointerId);
    this.updateSelectionVisuals();
    this.refreshSwatches();
  }

  private onPointerDown(event: PointerEvent): void {
    if (this.editingId) return;
    this.pointers.set(event.pointerId, [event.clientX, event.clientY]);
    this.hostEl.focus({ preventScroll: true });
    const [wx, wy] = this.screenToWorld(event.clientX, event.clientY);

    if (this.pointers.size === 2) {
      const pts = [...this.pointers.values()];
      const mid = [(pts[0][0] + pts[1][0]) / 2, (pts[0][1] + pts[1][1]) / 2] as const;
      const [mwx, mwy] = this.screenToWorld(mid[0], mid[1]);
      this.drag = {
        kind: 'pinch',
        dist0: Math.hypot(pts[0][0] - pts[1][0], pts[0][1] - pts[1][1]),
        midWorldX: mwx,
        midWorldY: mwy,
        pointers: new Map(this.pointers),
      };
      return;
    }
    if (this.pointers.size > 2) return;

    const isPan = this.tool === 'hand' || this.spaceDown || event.button === 1;
    if (isPan) {
      this.drag = {
        kind: 'pan',
        startX: event.clientX,
        startY: event.clientY,
        vpX: this.viewport.x,
        vpY: this.viewport.y,
      };
      this.hostEl.setPointerCapture(event.pointerId);
      return;
    }

    const arrowHandle = (event.target as Element).closest?.('[data-arrow-id]');
    if (arrowHandle && this.tool === 'select') {
      const arrowId = arrowHandle.getAttribute('data-arrow-id') ?? '';
      const arrow = this.elements.find((e) => e.id === arrowId);
      if (arrow?.type === 'arrow') {
        this.selected = new Set([arrowId]);
        this.pushHistory();
        this.drag = {
          kind: 'create-arrow',
          arrowId,
          endpoint: arrowHandle.getAttribute('data-endpoint') === 'from' ? 'from' : 'to',
        };
        this.hostEl.setPointerCapture(event.pointerId);
        this.updateSelectionVisuals();
        return;
      }
    }

    switch (this.tool) {
      case 'select': {
        const hit = this.elementAtPoint(wx, wy);
        if (hit && isBox(hit)) {
          // Element pointerdown handles box selection/drag.
          return;
        }
        const arrowHit = this.elements.find(
          (e) => e.type === 'arrow' && this.pointNearArrow(e, wx, wy),
        );
        if (arrowHit && !event.shiftKey) {
          this.selected = new Set([arrowHit.id]);
          this.updateSelectionVisuals();
          return;
        }
        this.selected.clear();
        this.updateSelectionVisuals();
        this.refreshSwatches();
        this.marqueeEl = this.hostEl.createDiv({ cls: 'mb-wb-marquee' });
        this.drag = { kind: 'marquee', startX: event.clientX, startY: event.clientY };
        this.hostEl.setPointerCapture(event.pointerId);
        break;
      }
      case 'sticky': {
        this.pushHistory();
        const id = makeId();
        this.elements.push({
          id,
          type: 'sticky',
          x: wx - 90,
          y: wy - 70,
          w: 180,
          h: 140,
          text: '',
          color: this.stickyColor,
        });
        this.selected = new Set([id]);
        this.renderElements();
        this.scheduleSave();
        this.startEdit(id);
        break;
      }
      case 'text': {
        this.pushHistory();
        const id = makeId();
        this.elements.push({
          id,
          type: 'text',
          x: wx,
          y: wy,
          w: 240,
          h: 32,
          text: '',
          size: 20,
          color: this.inkColor,
        });
        this.selected = new Set([id]);
        this.renderElements();
        this.scheduleSave();
        this.startEdit(id);
        break;
      }
      case 'rect':
      case 'ellipse': {
        this.pushHistory();
        const id = makeId();
        const el: WbElement = {
          id,
          type: this.tool,
          x: wx,
          y: wy,
          w: 2,
          h: 2,
          stroke: this.inkColor,
          fill: null,
          strokeWidth: 3,
          text: '',
        };
        this.elements.push(el);
        this.selected = new Set([id]);
        this.drag = { kind: 'create-shape', id, startX: wx, startY: wy };
        this.renderElements();
        this.hostEl.setPointerCapture(event.pointerId);
        break;
      }
      case 'frame': {
        this.pushHistory();
        const id = makeId();
        const el: WbElement = {
          id,
          type: 'frame',
          x: wx,
          y: wy,
          w: 2,
          h: 2,
          text: '',
          color: this.inkColor,
        };
        this.elements.push(el);
        this.selected = new Set([id]);
        this.drag = { kind: 'create-shape', id, startX: wx, startY: wy };
        this.renderElements();
        this.hostEl.setPointerCapture(event.pointerId);
        break;
      }
      case 'arrow': {
        this.pushHistory();
        const id = makeId();
        const from = this.elementAtPoint(wx, wy);
        const arrow: WbArrow = {
          id,
          type: 'arrow',
          x1: wx,
          y1: wy,
          x2: wx,
          y2: wy,
          color: this.inkColor,
          width: 3,
          ...(from && isBox(from) ? { fromId: from.id } : {}),
        };
        this.elements.push(arrow);
        this.selected = new Set([id]);
        this.drag = { kind: 'create-arrow', arrowId: id, endpoint: 'to' };
        this.renderElements();
        this.hostEl.setPointerCapture(event.pointerId);
        break;
      }
      case 'pen': {
        this.pushHistory();
        const id = makeId();
        const stroke: WbStroke = {
          id,
          type: 'stroke',
          points: [
            [wx, wy],
            [wx, wy],
          ],
          color: this.inkColor,
          width: 3.5,
        };
        this.elements.push(stroke);
        this.drag = { kind: 'pen', id, lastX: wx, lastY: wy };
        this.updateStrokeSvg(id);
        this.hostEl.setPointerCapture(event.pointerId);
        break;
      }
      case 'image': {
        void this.pickImage(wx, wy);
        break;
      }
      case 'embed': {
        this.openEmbedPicker(wx, wy);
        break;
      }
      case 'eraser': {
        this.pushHistory();
        this.drag = { kind: 'erase', changed: false };
        this.hostEl.setPointerCapture(event.pointerId);
        if (this.eraseAt(wx, wy)) {
          this.drag = { kind: 'erase', changed: true };
          this.renderElements();
        }
        break;
      }
      default:
        break;
    }
  }

  private pointNearArrow(arrow: WbArrow, wx: number, wy: number): boolean {
    const byId = new Map(this.elements.map((e) => [e.id, e]));
    const [[x1, y1], [x2, y2]] = arrowEndpoints(arrow, byId);
    const dx = x2 - x1;
    const dy = y2 - y1;
    const len2 = dx * dx + dy * dy;
    if (len2 === 0) return Math.hypot(wx - x1, wy - y1) < 14 / this.viewport.k;
    const t = Math.max(0, Math.min(1, ((wx - x1) * dx + (wy - y1) * dy) / len2));
    return Math.hypot(wx - (x1 + dx * t), wy - (y1 + dy * t)) < 14 / this.viewport.k;
  }

  private onPointerMove(event: PointerEvent): void {
    if (this.pointers.has(event.pointerId))
      this.pointers.set(event.pointerId, [event.clientX, event.clientY]);
    if (!this.drag) return;
    const drag = this.drag;
    if (drag.kind === 'pinch') {
      const pts = [...this.pointers.values()];
      if (pts.length < 2) return;
      const dist = Math.hypot(pts[0][0] - pts[1][0], pts[0][1] - pts[1][1]);
      const r = this.hostEl.getBoundingClientRect();
      const mid = [(pts[0][0] + pts[1][0]) / 2, (pts[0][1] + pts[1][1]) / 2] as const;
      const k = Math.min(3, Math.max(0.08, this.viewport.k * (dist / drag.dist0)));
      this.viewport.k = k;
      this.viewport.x = mid[0] - r.left - drag.midWorldX * k;
      this.viewport.y = mid[1] - r.top - drag.midWorldY * k;
      this.applyViewport();
      return;
    }
    const [wx, wy] = this.screenToWorld(event.clientX, event.clientY);
    switch (drag.kind) {
      case 'pan':
        this.viewport.x = drag.vpX + (event.clientX - drag.startX);
        this.viewport.y = drag.vpY + (event.clientY - drag.startY);
        this.applyViewport();
        break;
      case 'move': {
        const rawDx = (event.clientX - drag.startX) / this.viewport.k;
        const rawDy = (event.clientY - drag.startY) / this.viewport.k;
        if (Math.abs(rawDx) > 0.5 || Math.abs(rawDy) > 0.5) drag.moved = true;
        const snap = this.plugin.data.settings.whiteboardSnapToGrid ? 12 : 0;
        const place = (start: number, delta: number): number =>
          snap ? Math.round((start + delta) / snap) * snap : start + delta;
        for (const [id, start] of drag.starts) {
          const el = this.elements.find((e) => e.id === id);
          const node = this.nodeById.get(id);
          if (el && isBox(el)) {
            el.x = place(start.x, rawDx);
            el.y = place(start.y, rawDy);
            if (node) {
              node.style.left = `${el.x}px`;
              node.style.top = `${el.y}px`;
            }
          }
        }
        for (const [id, flat] of drag.free) {
          const el = this.elements.find((e) => e.id === id);
          if (!el) continue;
          if (el.type === 'arrow') {
            el.x1 = flat[0] + rawDx;
            el.y1 = flat[1] + rawDy;
            el.x2 = flat[2] + rawDx;
            el.y2 = flat[3] + rawDy;
          } else if (el.type === 'stroke') {
            el.points = el.points.map((_, i) => [flat[i * 2] + rawDx, flat[i * 2 + 1] + rawDy]);
          }
        }
        for (const arrowId of drag.arrowIds) this.updateArrowSvg(arrowId);
        for (const freeId of drag.free.keys()) this.updateStrokeSvg(freeId);
        break;
      }
      case 'erase': {
        if (this.eraseAt(wx, wy)) {
          drag.changed = true;
          this.renderElements();
        }
        break;
      }
      case 'resize': {
        const el = this.elements.find((e) => e.id === drag.id);
        if (el && isBox(el)) {
          el.w = Math.max(32, drag.w0 + (event.clientX - drag.startX) / this.viewport.k);
          el.h = Math.max(24, drag.h0 + (event.clientY - drag.startY) / this.viewport.k);
          const node = this.nodeById.get(drag.id);
          if (node) {
            node.style.width = `${el.w}px`;
            node.style.height = `${el.h}px`;
          }
          for (const arrowId of drag.arrowIds) this.updateArrowSvg(arrowId);
          const handle = this.worldEl.querySelector<HTMLElement>('.mb-wb-resize-handle');
          if (handle) {
            const size = 14 / this.viewport.k;
            handle.style.left = `${el.x + el.w - size / 2}px`;
            handle.style.top = `${el.y + el.h - size / 2}px`;
          }
        }
        break;
      }
      case 'create-shape': {
        const el = this.elements.find((e) => e.id === drag.id);
        if (el && isBox(el)) {
          el.x = Math.min(drag.startX, wx);
          el.y = Math.min(drag.startY, wy);
          el.w = Math.max(2, Math.abs(wx - drag.startX));
          el.h = Math.max(2, Math.abs(wy - drag.startY));
          const node = this.nodeById.get(drag.id);
          if (node) {
            node.style.left = `${el.x}px`;
            node.style.top = `${el.y}px`;
            node.style.width = `${el.w}px`;
            node.style.height = `${el.h}px`;
          }
        }
        break;
      }
      case 'create-arrow': {
        const arrow = this.elements.find((e) => e.id === drag.arrowId);
        const endpoint = drag.endpoint;
        if (arrow?.type === 'arrow') {
          if (endpoint === 'from') {
            arrow.x1 = wx;
            arrow.y1 = wy;
            delete arrow.fromId;
          } else {
            arrow.x2 = wx;
            arrow.y2 = wy;
            delete arrow.toId;
          }
          this.updateArrowSvg(arrow.id);
        }
        break;
      }
      case 'pen': {
        const stroke = this.elements.find((e) => e.id === drag.id);
        if (stroke?.type === 'stroke') {
          if (Math.hypot(wx - drag.lastX, wy - drag.lastY) > 2 / this.viewport.k) {
            stroke.points.push([wx, wy]);
            drag.lastX = wx;
            drag.lastY = wy;
            this.updateStrokeSvg(stroke.id);
          }
        }
        break;
      }
      case 'marquee': {
        const r = this.hostEl.getBoundingClientRect();
        const x0 = drag.startX - r.left;
        const y0 = drag.startY - r.top;
        const x1 = event.clientX - r.left;
        const y1 = event.clientY - r.top;
        if (this.marqueeEl) {
          this.marqueeEl.style.left = `${Math.min(x0, x1)}px`;
          this.marqueeEl.style.top = `${Math.min(y0, y1)}px`;
          this.marqueeEl.style.width = `${Math.abs(x1 - x0)}px`;
          this.marqueeEl.style.height = `${Math.abs(y1 - y0)}px`;
        }
        break;
      }
      default:
        break;
    }
  }

  private onPointerUp(event: PointerEvent): void {
    this.pointers.delete(event.pointerId);
    const drag = this.drag;
    this.drag = null;
    if (!drag) return;
    if (drag.kind === 'move') {
      if (drag.moved) this.scheduleSave();
      else this.undoStack.pop();
      this.spatial = null;
      this.updateSelectionVisuals();
      return;
    }
    if (drag.kind === 'erase') {
      if (!drag.changed) this.undoStack.pop();
      else {
        this.scheduleSave();
        this.renderElements();
      }
      return;
    }
    if (drag.kind === 'create-shape') {
      const el = this.elements.find((e) => e.id === drag.id);
      if (el && el.type === 'frame') {
        el.w = Math.max(60, el.w);
        el.h = Math.max(60, el.h);
      }
      if (el && isBox(el) && (el.w < 12 || el.h < 12)) {
        this.elements = this.elements.filter((e) => e.id !== drag.id);
        this.undoStack.pop();
        this.renderElements();
      } else {
        this.scheduleSave();
        this.spatial = null;
        this.updateSelectionVisuals();
      }
      return;
    }
    if (drag.kind === 'create-arrow') {
      const arrow = this.elements.find((e) => e.id === drag.arrowId);
      if (arrow?.type === 'arrow') {
        this.snapArrowEndpoint(arrow, 'to');
        this.snapArrowEndpoint(arrow, 'from');
        const [[x1, y1], [x2, y2]] = arrowEndpoints(
          arrow,
          new Map(this.elements.map((e) => [e.id, e])),
        );
        this.updateArrowSvg(arrow.id);
        if (Math.hypot(x2 - x1, y2 - y1) < 8) {
          this.elements = this.elements.filter((e) => e.id !== arrow.id);
          this.undoStack.pop();
          this.renderElements();
        } else {
          this.scheduleSave();
          this.updateSelectionVisuals();
        }
      }
      return;
    }
    if (drag.kind === 'pen') {
      const stroke = this.elements.find((e) => e.id === drag.id);
      if (stroke?.type === 'stroke' && stroke.points.length < 3) {
        this.elements = this.elements.filter((e) => e.id !== stroke.id);
        this.undoStack.pop();
        this.updateStrokeSvg(drag.id);
      } else {
        this.scheduleSave();
      }
      return;
    }
    if (drag.kind === 'marquee') {
      const rect = this.marqueeEl?.getBoundingClientRect();
      this.marqueeEl?.remove();
      this.marqueeEl = null;
      if (rect) {
        const [wx0, wy0] = this.screenToWorld(rect.left, rect.top);
        const [wx1, wy1] = this.screenToWorld(rect.right, rect.bottom);
        const hits = new Set(
          querySpatialBounds(this.spatialIndex(), {
            x: wx0,
            y: wy0,
            w: Math.max(0, wx1 - wx0),
            h: Math.max(0, wy1 - wy0),
          }),
        );
        this.selected = new Set(this.elements.filter((e) => hits.has(e.id)).map((e) => e.id));
        this.updateSelectionVisuals();
        this.refreshSwatches();
      }
      return;
    }
    if (drag.kind === 'resize') {
      this.scheduleSave();
      this.spatial = null;
      this.updateSelectionVisuals();
      return;
    }
  }

  private snapArrowEndpoint(arrow: WbArrow, end: 'from' | 'to'): void {
    const px = end === 'from' ? arrow.x1 : arrow.x2;
    const py = end === 'from' ? arrow.y1 : arrow.y2;
    const threshold = 16 / this.viewport.k;
    let best: WbBox | undefined;
    let bestDist = threshold;
    for (const el of this.elements) {
      if (el.id === arrow.id || !isBox(el)) continue;
      const cx = el.x + el.w / 2;
      const cy = el.y + el.h / 2;
      const d = Math.hypot(px - cx, py - cy);
      const inside =
        px >= el.x - threshold &&
        px <= el.x + el.w + threshold &&
        py >= el.y - threshold &&
        py <= el.y + el.h + threshold;
      if (inside) {
        best = el;
        break;
      }
      if (d < bestDist) {
        best = el;
        bestDist = d;
      }
    }
    if (best) {
      if (end === 'from') arrow.fromId = best.id;
      else arrow.toId = best.id;
    }
  }

  // ---------------------------------------------------------------------------
  // Text editing
  // ---------------------------------------------------------------------------

  private onDoubleClick(event: MouseEvent): void {
    if (this.editingId) return;
    const node = (event.target as Element).closest<HTMLElement>('[data-element-id]');
    const id = node?.dataset.elementId;
    if (!id) return;
    const element = this.elements.find((e) => e.id === id);
    if (element && (element.type === 'embed' || element.type === 'image')) {
      this.openVaultFile(element.path);
      return;
    }
    this.startEdit(id);
  }

  /** Opens a vault file in a workspace leaf (new leaf per the board setting). */
  private openVaultFile(path: string): void {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) {
      new Notice(t('notice.fileNotFound', { path }));
      return;
    }
    void this.app.workspace.getLeaf(this.plugin.data.settings.openInNewTabs).openFile(file);
  }

  private startEdit(id: string): void {
    const element = this.elements.find((e) => e.id === id);
    const node = this.nodeById.get(id);
    if (!element || !node || isLocked(element)) return;
    if (
      element.type !== 'sticky' &&
      element.type !== 'text' &&
      element.type !== 'frame' &&
      element.type !== 'rect' &&
      element.type !== 'ellipse'
    ) {
      return;
    }
    const body = node.querySelector<HTMLElement>('.mb-wb-el-text');
    if (!body) return;
    // Editing uses plain text; the rendered Markdown returns on commit.
    body.textContent = element.text ?? '';
    this.pushHistory();
    this.editingId = id;
    const startedAt = Date.now();
    // The mousedown that follows the creating pointerdown lands on the new
    // element's padding and would steal focus (blurring into an instant
    // delete of the empty element). Swallow it when it hits the node itself.
    const guardMouseDown = (event: MouseEvent): void => {
      if (event.target === node) event.preventDefault();
    };
    node.addEventListener('mousedown', guardMouseDown);
    body.contentEditable = 'true';
    node.addClass('is-editing');
    body.focus();
    const range = document.createRange();
    range.selectNodeContents(body);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
    const commit = (saveCurrent: boolean) => {
      if (this.editingId !== id) return;
      this.editingId = null;
      if (this.editCommit === commit) this.editCommit = null;
      node.removeEventListener('mousedown', guardMouseDown);
      body.contentEditable = 'false';
      node.removeClass('is-editing');
      if (saveCurrent) {
        const text = body.innerText.replace(/\u00a0/g, ' ').replace(/\s+$/, '');
        if ('text' in element) element.text = text;
        if (!text.trim() && (element.type === 'sticky' || element.type === 'text')) {
          this.elements = this.elements.filter((e) => e.id !== id);
          this.selected.delete(id);
        }
        this.scheduleSave();
      } else {
        body.textContent = 'text' in element ? (element.text ?? '') : '';
        this.undoStack.pop();
      }
      this.renderElements();
      this.hostEl.focus({ preventScroll: true });
    };
    this.editCommit = commit;
    body.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        commit(false);
      }
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        commit(true);
      }
      event.stopPropagation();
    });
    body.addEventListener('blur', () => {
      // Ignore focus bounces inside the creating gesture (see guard above).
      if (Date.now() - startedAt < 300) {
        body.focus();
        return;
      }
      commit(true);
    });
  }

  // ---------------------------------------------------------------------------
  // Keyboard
  // ---------------------------------------------------------------------------

  private onKeyDown(event: KeyboardEvent): void {
    const targetEl = event.target as HTMLElement | null;
    // Typing in the find bar, panel inputs, or the title must not trigger
    // canvas shortcuts (the find input handles its own Enter/Escape).
    if (targetEl?.closest?.('.mb-wb-find')) return;
    if (targetEl?.tagName === 'INPUT' || targetEl?.tagName === 'TEXTAREA') return;
    if (event.key === ' ') {
      this.spaceDown = true;
      this.hostEl.toggleClass('is-pan-tool', true);
      return;
    }
    if (this.editingId) return;
    const mod = event.metaKey || event.ctrlKey;
    const key = event.key.toLocaleLowerCase();
    if (mod && key === 'z' && !event.shiftKey) {
      event.preventDefault();
      this.undo();
      return;
    }
    if (mod && (key === 'y' || (key === 'z' && event.shiftKey))) {
      event.preventDefault();
      this.redo();
      return;
    }
    if (mod && key === 'f') {
      event.preventDefault();
      this.toggleFind(true);
      return;
    }
    if (mod && key === 'a') {
      event.preventDefault();
      this.selected = new Set(this.elements.map((e) => e.id));
      this.updateSelectionVisuals();
      this.refreshSwatches();
      return;
    }
    if (mod && key === 'c') {
      this.copySelection();
      return;
    }
    if (mod && key === 'x') {
      this.copySelection();
      this.deleteSelection();
      return;
    }
    if (mod && key === 'v') {
      event.preventDefault();
      this.lastInternalPasteAt = Date.now();
      this.pasteClipboard();
      return;
    }
    if (mod && key === 'd') {
      event.preventDefault();
      this.duplicateSelection();
      return;
    }
    if (event.key === 'Delete' || event.key === 'Backspace') {
      if (this.selected.size) {
        event.preventDefault();
        this.deleteSelection();
      }
      return;
    }
    if (event.key === 'Escape') {
      if (this.findBarEl && !this.findBarEl.classList.contains('is-hidden')) {
        this.closeFind();
        return;
      }
      this.selected.clear();
      this.updateSelectionVisuals();
      this.refreshSwatches();
      return;
    }
    if (event.key === 'Enter' && this.selected.size === 1) {
      const only = this.elements.find((e) => e.id === [...this.selected][0]);
      if (only && (only.type === 'embed' || only.type === 'image')) {
        this.openVaultFile(only.path);
        return;
      }
    }
    if (event.key.startsWith('Arrow') && this.selected.size) {
      event.preventDefault();
      const step = event.shiftKey ? 10 : 1;
      const dx = event.key === 'ArrowLeft' ? -step : event.key === 'ArrowRight' ? step : 0;
      const dy = event.key === 'ArrowUp' ? -step : event.key === 'ArrowDown' ? step : 0;
      // Holding an arrow key repeats keydown; snapshot once per burst so
      // a held key does not stringify the whole board per repeat.
      if (Date.now() - this.lastNudgePushAt > 600) {
        this.pushHistory();
        this.lastNudgePushAt = Date.now();
      }
      for (const id of this.selected) {
        const el = this.elements.find((e) => e.id === id);
        if (el && isBox(el) && !isLocked(el)) {
          el.x += dx;
          el.y += dy;
        } else if (el?.type === 'arrow') {
          el.x1 += dx;
          el.y1 += dy;
          el.x2 += dx;
          el.y2 += dy;
        } else if (el?.type === 'stroke') {
          for (const p of el.points) {
            p[0] += dx;
            p[1] += dy;
          }
        }
      }
      this.renderElements();
      this.scheduleSave();
      return;
    }
    if (!mod && !event.altKey) {
      const toolKeys: Record<string, Tool> = {
        v: 'select',
        h: 'hand',
        s: 'sticky',
        t: 'text',
        r: 'rect',
        o: 'ellipse',
        f: 'frame',
        a: 'arrow',
        p: 'pen',
        i: 'image',
        e: 'embed',
        x: 'eraser',
      };
      const tool = toolKeys[key];
      if (tool) this.setTool(tool);
    }
  }

  // ---------------------------------------------------------------------------
  // History, clipboard, persistence
  // ---------------------------------------------------------------------------

  private snapshot(): string {
    return JSON.stringify(this.elements);
  }

  private pushHistory(): void {
    this.undoStack.push(this.snapshot());
    if (this.undoStack.length > 60) this.undoStack.shift();
    this.redoStack = [];
  }

  private undo(): void {
    const prev = this.undoStack.pop();
    if (prev === undefined) return;
    this.redoStack.push(this.snapshot());
    this.elements = parseWhiteboardElements(JSON.parse(prev));
    this.selected.clear();
    this.renderElements();
    this.scheduleSave();
  }

  private redo(): void {
    const next = this.redoStack.pop();
    if (next === undefined) return;
    this.undoStack.push(this.snapshot());
    this.elements = parseWhiteboardElements(JSON.parse(next));
    this.selected.clear();
    this.renderElements();
    this.scheduleSave();
  }

  private copySelection(): void {
    this.clipboard = this.elements
      .filter((e) => this.selected.has(e.id))
      .map((e) => JSON.parse(JSON.stringify(e)) as WbElement);
  }

  private pasteClipboard(): void {
    if (!this.clipboard.length) return;
    this.pushHistory();
    const pasted: WbElement[] = [];
    for (const source of this.clipboard) {
      const copy = JSON.parse(JSON.stringify(source)) as WbElement;
      copy.id = makeId();
      if (isBox(copy)) delete copy.locked;
      if (isBox(copy)) {
        copy.x += 24;
        copy.y += 24;
      } else if (copy.type === 'arrow') {
        copy.x1 += 24;
        copy.y1 += 24;
        copy.x2 += 24;
        copy.y2 += 24;
        delete copy.fromId;
        delete copy.toId;
      } else if (copy.type === 'stroke') {
        copy.points = copy.points.map(([x, y]) => [x + 24, y + 24] as [number, number]);
      }
      pasted.push(copy);
      this.elements.push(copy);
    }
    this.selected = new Set(pasted.map((e) => e.id));
    this.renderElements();
    this.scheduleSave();
  }

  private duplicateSelection(): void {
    this.copySelection();
    this.pasteClipboard();
  }

  private deleteSelection(): void {
    if (!this.selected.size) return;
    const deletable = new Set(
      this.elements.filter((e) => this.selected.has(e.id) && !isLocked(e)).map((e) => e.id),
    );
    if (!deletable.size) return;
    this.pushHistory();
    this.elements = this.elements.filter((e) => !deletable.has(e.id));
    // Detach arrows that pointed at removed elements.
    for (const el of this.elements) {
      if (el.type === 'arrow') {
        if (el.fromId && !this.elements.some((e) => e.id === el.fromId)) delete el.fromId;
        if (el.toId && !this.elements.some((e) => e.id === el.toId)) delete el.toId;
      }
    }
    for (const id of deletable) this.selected.delete(id);
    this.panelDirty = true;
    this.renderElements();
    this.scheduleSave();
    this.refreshSwatches();
  }

  private scheduleSave(): void {
    this.savedEl?.setText(t('wb.saving'));
    if (this.saveTimer !== null) window.clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => {
      this.saveTimer = null;
      void this.flushSave();
    }, 400);
  }

  private async flushSave(): Promise<boolean> {
    try {
      await this.plugin.saveWhiteboardElements(this.note, this.elements);
      this.savedEl?.setText(t('wb.saved'));
      return true;
    } catch (error) {
      this.savedEl?.setText(t('wb.notSaved'));
      console.error('My Board: failed to save whiteboard', error);
      new Notice(t('wb.saveFailed'));
      return false;
    }
  }

  private watchSidecar(): void {
    const path = this.plugin.whiteboardPath(this.note);
    this.sidecarRef = this.app.vault.on('modify', (file) => {
      if (!(file instanceof TFile) || file.path !== path) return;
      if (this.reloadTimer !== null) window.clearTimeout(this.reloadTimer);
      this.reloadTimer = window.setTimeout(() => {
        this.reloadTimer = null;
        if (this.drag || this.editingId) return;
        void this.plugin.loadWhiteboardElements(this.note, true).then((elements) => {
          this.elements = elements;
          this.selected = new Set(
            [...this.selected].filter((id) => elements.some((e) => e.id === id)),
          );
          this.renderElements();
        });
      }, 350);
    });
  }

  // ---------------------------------------------------------------------------
  // Templates, embeds, Canvas interop, and exports
  // ---------------------------------------------------------------------------

  /** Opens the template picker and inserts the chosen layout at view center. */
  private openTemplates(): void {
    new TemplatePickerModal(this.app, (kind) => {
      const r = this.hostEl.getBoundingClientRect();
      const [cx, cy] = this.screenToWorld(r.left + r.width / 2, r.top + r.height / 2);
      const inserted = templateElements(kind, Math.round(cx), Math.round(cy));
      this.pushHistory();
      this.elements.push(...inserted);
      this.selected = new Set(inserted.map((e) => e.id));
      this.renderElements();
      this.scheduleSave();
    }).open();
  }

  /** Opens the vault-file picker for the embed tool at a canvas point. */
  private openEmbedPicker(wx: number, wy: number): void {
    const media = /\.(png|jpe?g|gif|webp|svg|avif|pdf|mp3|wav|m4a|mp4|mov|webm)$/i;
    const files = [
      ...this.app.vault.getMarkdownFiles(),
      ...this.app.vault.getFiles().filter((f) => media.test(f.path)),
    ];
    new FilePickSuggestModal(this.app, files, (file) => {
      this.addEmbed(
        file.path,
        file.basename + (file.extension ? `.${file.extension}` : ''),
        wx,
        wy,
      );
      this.setTool('select');
    }).open();
  }

  /** Adds an embed card for a vault file at a canvas point. */
  private addEmbed(path: string, name: string, wx: number, wy: number): void {
    this.pushHistory();
    const id = makeId();
    this.elements.push({
      id,
      type: 'embed',
      x: wx - 120,
      y: wy - 48,
      w: 240,
      h: 96,
      path,
      name: name || path.split('/').pop() || 'file',
    });
    this.selected = new Set([id]);
    this.renderElements();
    this.scheduleSave();
  }

  /** Opens the picker for importing a vault .canvas file onto the board. */
  private openCanvasImport(): void {
    const files = this.app.vault.getFiles().filter((f) => f.extension === 'canvas');
    if (!files.length) {
      new Notice(t('wb.noCanvasFiles'));
      return;
    }
    new FilePickSuggestModal(
      this.app,
      files,
      (file) => void this.importCanvas(file.path, file.basename),
    ).open();
  }

  /** Imports canvas elements, shifting them so their center meets the view center. */
  private async importCanvas(path: string, name: string): Promise<void> {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) return;
    try {
      const raw: unknown = JSON.parse(await this.app.vault.read(file));
      const imported = canvasToElements(raw);
      if (!imported.length) {
        new Notice(t('wb.canvasNoContent', { name }));
        return;
      }
      const bounds = boardBounds(imported);
      const r = this.hostEl.getBoundingClientRect();
      const [cx, cy] = this.screenToWorld(r.left + r.width / 2, r.top + r.height / 2);
      const dx = bounds ? cx - (bounds.x + bounds.w / 2) : 0;
      const dy = bounds ? cy - (bounds.y + bounds.h / 2) : 0;
      for (const el of imported) {
        if (isBox(el)) {
          el.x += dx;
          el.y += dy;
        } else if (el.type === 'arrow') {
          el.x1 += dx;
          el.y1 += dy;
          el.x2 += dx;
          el.y2 += dy;
        } else if (el.type === 'stroke') {
          el.points = el.points.map(([x, y]) => [x + dx, y + dy]);
        }
      }
      this.pushHistory();
      this.elements.push(...imported);
      this.selected = new Set(imported.map((e) => e.id));
      this.renderElements();
      this.scheduleSave();
      new Notice(t('wb.canvasImported', { count: imported.length, name }));
    } catch (error) {
      console.error('My Board: failed to import canvas', error);
      new Notice(t('wb.canvasImportFailed'));
    }
  }

  /** Writes the board as an Obsidian Canvas (.canvas) file in the vault root. */
  private async exportCanvas(): Promise<void> {
    if (!this.elements.length) {
      new Notice(t('wb.emptyExport'));
      return;
    }
    const base = safeFileName(this.note.title.trim() || 'whiteboard');
    let path = `${base}.canvas`;
    let n = 2;
    while (await this.app.vault.adapter.exists(path)) {
      path = `${base}-${n}.canvas`;
      n += 1;
    }
    const data = elementsToCanvas(this.elements);
    await this.app.vault.create(path, `${JSON.stringify(data, null, 2)}\n`);
    new Notice(t('wb.canvasExported', { path }));
  }

  /** Downloads the board as a standalone SVG file. */
  private exportSvg(): void {
    const svg = whiteboardExportSvg(this.elements);
    if (!svg) {
      new Notice(t('wb.emptyExport'));
      return;
    }
    const blob = new Blob([svg], { type: 'image/svg+xml' });
    const url = URL.createObjectURL(blob);
    const a = createEl('a');
    a.href = url;
    a.download = `${this.note.title.trim() || 'whiteboard'}.svg`;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 4000);
    new Notice(t('wb.exportedSvg'));
  }

  /** Exports the board as PNG (command-palette entry point). */
  exportPngNow(): void {
    void this.exportPng();
  }

  /** Fits the board to the screen (command-palette entry point). */
  fitNow(): void {
    this.fitView();
  }

  // ---------------------------------------------------------------------------
  // Image insert and PNG export
  // ---------------------------------------------------------------------------

  private async pickImage(wx: number, wy: number): Promise<void> {
    const input = createEl('input');
    input.type = 'file';
    input.accept = 'image/*';
    input.addEventListener('change', () => {
      const file = input.files?.[0];
      if (!file) return;
      void this.addImageFile(file, wx, wy);
    });
    input.click();
  }

  /** Copies a dropped/picked file into the attachments folder; returns its path. */
  private async copyToAttachments(file: File): Promise<string> {
    const folder = ATTACHMENT_FOLDER;
    if (!this.app.vault.getAbstractFileByPath(folder)) {
      await this.app.vault.createFolder(folder);
    }
    const { stem, ext } = splitFileName(safeFileName(file.name));
    let name = `${stem}-${Date.now().toString(36)}-${makeId().slice(0, 6)}${ext}`;
    let path = `${folder}/${name}`;
    let attempt = 2;
    while (this.app.vault.getAbstractFileByPath(path)) {
      name = `${stem}-${Date.now().toString(36)}-${makeId().slice(0, 6)}-${attempt}${ext}`;
      path = `${folder}/${name}`;
      attempt += 1;
    }
    const buffer = await file.arrayBuffer();
    await this.app.vault.createBinary(path, buffer);
    return path;
  }

  /** Handles canvas drops: images, text stickies, and embedded file cards. */
  private async addDroppedFiles(files: File[], wx: number, wy: number): Promise<void> {
    for (const [i, file] of files.entries()) {
      const at: [number, number] = [wx + i * 24, wy + i * 24];
      if (file.type.startsWith('image/')) {
        await this.addImageFile(file, at[0], at[1]);
      } else if (/\.(md|markdown|txt)$/i.test(file.name) || file.type.startsWith('text/')) {
        try {
          const text = (await file.text()).slice(0, 2000).replace(/\s+$/, '');
          this.pushHistory();
          const id = makeId();
          this.elements.push({
            id,
            type: 'sticky',
            x: at[0] - 90,
            y: at[1] - 70,
            w: 180,
            h: 140,
            text,
            color: this.stickyColor,
          });
          this.selected = new Set([id]);
          this.renderElements();
          this.scheduleSave();
        } catch {
          new Notice(t('wb.couldNotReadFile', { name: file.name }));
        }
      } else {
        try {
          const path = await this.copyToAttachments(file);
          this.addEmbed(path, file.name, at[0], at[1]);
        } catch {
          new Notice(t('wb.couldNotAddFile', { name: file.name }));
        }
      }
    }
  }

  /** Handles canvas pastes: image files, wikilink embeds, or plain-text stickies. */
  private async addPastedContent(event: ClipboardEvent): Promise<void> {
    const files = [...(event.clipboardData?.files ?? [])];
    // The keydown handler already pasted the internal clipboard for this
    // gesture; only file pastes should also run here.
    if (!files.length && Date.now() - this.lastInternalPasteAt < 120) return;
    const r = this.hostEl.getBoundingClientRect();
    const [cx, cy] = this.screenToWorld(r.left + r.width / 2, r.top + r.height / 2);
    if (files.length) {
      event.preventDefault();
      await this.addDroppedFiles(files, cx, cy);
      return;
    }
    const text = (event.clipboardData?.getData('text') ?? '').trim();
    if (!text) return;
    const wiki = /^\[\[([^\]]+)\]\]$/.exec(text);
    if (wiki) {
      const target = (wiki[1].split('|')[0] ?? '').trim().split('#')[0].trim();
      const file =
        this.app.vault.getFiles().find((f) => f.path === target) ??
        this.app.vault.getFiles().find((f) => f.basename === target);
      if (file) {
        event.preventDefault();
        this.addEmbed(file.path, file.name, cx, cy);
        return;
      }
    }
    event.preventDefault();
    this.pushHistory();
    const id = makeId();
    this.elements.push({
      id,
      type: 'sticky',
      x: cx - 90,
      y: cy - 70,
      w: 180,
      h: 140,
      text: text.slice(0, 2000),
      color: this.stickyColor,
    });
    this.selected = new Set([id]);
    this.renderElements();
    this.scheduleSave();
  }

  private async addImageFile(file: File, wx: number, wy: number): Promise<void> {
    try {
      const path = await this.copyToAttachments(file);
      const w = 260;
      let h = 180;
      try {
        const url = this.plugin.imageSrc(path);
        const dims = await new Promise<[number, number]>((resolve, reject) => {
          const img = new Image();
          img.onload = () => resolve([img.naturalWidth, img.naturalHeight]);
          img.onerror = () => reject(new Error('image load failed'));
          img.src = url;
        });
        if (dims[0] > 0) h = Math.round((w * dims[1]) / dims[0]);
      } catch {
        // Keep the default 4:3-ish box when dimensions are unavailable.
      }
      this.pushHistory();
      const id = makeId();
      this.elements.push({
        id,
        type: 'image',
        x: wx - w / 2,
        y: wy - h / 2,
        w,
        h,
        path,
        name: file.name,
      });
      this.selected = new Set([id]);
      this.renderElements();
      this.scheduleSave();
    } catch (error) {
      console.error('My Board: failed to add image to whiteboard', error);
      new Notice(t('wb.couldNotAddImage'));
    }
  }

  private async exportPng(): Promise<void> {
    const bounds = boardBounds(this.elements);
    if (!bounds) {
      new Notice(t('wb.emptyExport'));
      return;
    }
    const pad = 40;
    const scale = 2;
    const canvas = createEl('canvas');
    canvas.width = Math.ceil((bounds.w + pad * 2) * scale);
    canvas.height = Math.ceil((bounds.h + pad * 2) * scale);
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.fillStyle = '#202024';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.scale(scale, scale);
    ctx.translate(pad - bounds.x, pad - bounds.y);
    const byId = new Map(this.elements.map((e) => [e.id, e]));
    for (const element of this.elements) {
      ctx.save();
      ctx.globalAlpha = elementOpacity(element);
      if (element.type === 'arrow') {
        const [[x1, y1], [x2, y2]] = arrowEndpoints(element, byId);
        void x1;
        void y1;
        ctx.strokeStyle = element.color;
        ctx.lineWidth = element.width;
        ctx.lineCap = 'round';
        ctx.stroke(new Path2D(arrowPathD(element, byId)));
        const [ccx, ccy] = arrowControlPoint(element, byId);
        const headPts = arrowHeadPoints(ccx, ccy, x2, y2, 16)
          .split(' ')
          .map((pair) => pair.split(',').map(Number));
        ctx.fillStyle = element.color;
        ctx.beginPath();
        headPts.forEach(([hx, hy], i) => (i === 0 ? ctx.moveTo(hx, hy) : ctx.lineTo(hx, hy)));
        ctx.closePath();
        ctx.fill();
        if (element.label) {
          const [lx, ly] = arrowPointAt(element, byId, 0.5);
          ctx.fillStyle = element.color;
          ctx.font = '14px sans-serif';
          ctx.textAlign = 'center';
          ctx.fillText(element.label, lx, ly - 8);
          ctx.textAlign = 'left';
        }
      } else if (element.type === 'stroke') {
        ctx.strokeStyle = element.color;
        ctx.lineWidth = element.width;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.stroke(new Path2D(strokePathD(element.points)));
      } else if (element.type === 'frame') {
        ctx.strokeStyle = element.color;
        ctx.lineWidth = 2;
        ctx.setLineDash([10, 7]);
        ctx.beginPath();
        ctx.roundRect(element.x, element.y, element.w, element.h, 12);
        ctx.stroke();
        ctx.setLineDash([]);
        if (element.text) {
          ctx.fillStyle = element.color;
          ctx.font = '600 16px sans-serif';
          ctx.fillText(element.text, element.x + 12, element.y + 24);
        }
      } else if (element.type === 'rect' || element.type === 'ellipse') {
        ctx.strokeStyle = element.stroke;
        ctx.lineWidth = element.strokeWidth;
        ctx.fillStyle = element.fill ?? 'transparent';
        ctx.beginPath();
        if (element.type === 'rect') ctx.roundRect(element.x, element.y, element.w, element.h, 6);
        else
          ctx.ellipse(
            element.x + element.w / 2,
            element.y + element.h / 2,
            element.w / 2,
            element.h / 2,
            0,
            0,
            Math.PI * 2,
          );
        if (element.fill) ctx.fill();
        ctx.stroke();
        if (element.text) {
          ctx.fillStyle = '#e8e8e8';
          ctx.font = '16px sans-serif';
          ctx.textAlign = 'center';
          this.drawWrapped(
            ctx,
            element.text,
            element.x + element.w / 2,
            element.y + element.h / 2 - 4,
            Math.max(20, element.w - 24),
            20,
            3,
          );
          ctx.textAlign = 'left';
        }
      } else if (element.type === 'sticky') {
        ctx.fillStyle = element.color;
        ctx.beginPath();
        ctx.roundRect(element.x, element.y, element.w, element.h, 8);
        ctx.fill();
        ctx.fillStyle = '#3a3428';
        ctx.font = '15px sans-serif';
        this.drawWrapped(ctx, element.text, element.x + 12, element.y + 24, element.w - 24, 18, 5);
      } else if (element.type === 'text') {
        ctx.fillStyle = element.color;
        ctx.font = `${element.size}px sans-serif`;
        this.drawWrapped(
          ctx,
          element.text,
          element.x,
          element.y + element.size,
          element.w,
          element.size + 6,
          8,
        );
      } else if (element.type === 'image') {
        try {
          const img = new Image();
          await new Promise<void>((resolve, reject) => {
            img.onload = () => resolve();
            img.onerror = () => reject(new Error('image load failed'));
            img.src = this.plugin.imageSrc(element.path);
          });
          ctx.drawImage(img, element.x, element.y, element.w, element.h);
        } catch {
          ctx.strokeStyle = '#8a8a92';
          ctx.strokeRect(element.x, element.y, element.w, element.h);
        }
      } else if (element.type === 'embed') {
        ctx.fillStyle = '#26262c';
        ctx.beginPath();
        ctx.roundRect(element.x, element.y, element.w, element.h, 10);
        ctx.fill();
        ctx.strokeStyle = '#8a8a92';
        ctx.lineWidth = 2;
        ctx.stroke();
        if (/\.(png|jpe?g|gif|webp|svg|avif)$/i.test(element.path)) {
          try {
            const img = new Image();
            await new Promise<void>((resolve, reject) => {
              img.onload = () => resolve();
              img.onerror = () => reject(new Error('image load failed'));
              img.src = this.plugin.imageSrc(element.path);
            });
            ctx.drawImage(img, element.x, element.y, element.w, element.h);
          } catch {
            // Fall through to the label drawn below.
          }
        }
        ctx.fillStyle = '#e8e8e8';
        ctx.font = '16px sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText(element.name, element.x + element.w / 2, element.y + element.h / 2 - 2);
        ctx.font = '12px sans-serif';
        ctx.fillStyle = '#9a9aa2';
        ctx.fillText(element.path, element.x + element.w / 2, element.y + element.h / 2 + 20);
        ctx.textAlign = 'left';
      }
      ctx.restore();
    }
    canvas.toBlob((blob) => {
      if (!blob) {
        new Notice(t('wb.pngExportFailed'));
        return;
      }
      const url = URL.createObjectURL(blob);
      const a = createEl('a');
      a.href = url;
      a.download = `${this.note.title.trim() || 'whiteboard'}.png`;
      a.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 4000);
      new Notice(t('wb.exportedPng'));
    }, 'image/png');
  }

  private drawWrapped(
    ctx: CanvasRenderingContext2D,
    text: string,
    x: number,
    y: number,
    maxWidth: number,
    lineHeight: number,
    maxLines: number,
  ): void {
    const words = text.split(/\s+/).filter(Boolean);
    let line = '';
    let drawn = 0;
    for (const word of words) {
      const test = line ? `${line} ${word}` : word;
      if (ctx.measureText(test).width > maxWidth && line) {
        ctx.fillText(line, x, y);
        drawn += 1;
        line = word;
        y += lineHeight;
        if (drawn >= maxLines) return;
      } else {
        line = test;
      }
    }
    if (line && drawn < maxLines) ctx.fillText(line, x, y);
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  /** Route every close through the save queue; empty boards are discarded. */
  override close(): void {
    if (this.editingId && this.editCommit) {
      // Escape arrives here via Obsidian's modal handling: cancel the edit
      // instead of closing the whiteboard.
      this.editCommit(false);
      return;
    }
    if (this.closedShell) {
      super.close();
      return;
    }
    if (this.closing) return;
    this.closing = true;
    if (this.saveTimer !== null) window.clearTimeout(this.saveTimer);
    void this.flushSave().then(async (ok) => {
      if (!ok) {
        this.closing = false;
        return;
      }
      if (!this.elements.length && !this.note.title.trim()) {
        await this.plugin.moveToTrash([this.note.id]);
      }
      this.closedShell = true;
      super.close();
    });
  }

  override onClose(): void {
    this.onClosed?.();
    this.renderComponent.unload();
    if (this.sidecarRef) {
      this.app.vault.offref(this.sidecarRef);
      this.sidecarRef = null;
    }
    if (this.reloadTimer !== null) window.clearTimeout(this.reloadTimer);
    if (this.saveTimer !== null) window.clearTimeout(this.saveTimer);
    this.contentEl.empty();
  }
}

/** Vault-file picker used for embeds and Canvas imports. */
class FilePickSuggestModal extends SuggestModal<TFile> {
  private readonly files: TFile[];
  private readonly onPick: (file: TFile) => void;

  constructor(app: App, files: TFile[], onPick: (file: TFile) => void) {
    super(app);
    this.files = files;
    this.onPick = onPick;
    this.setPlaceholder(t('wb.searchVaultFiles'));
  }

  override getSuggestions(query: string): TFile[] {
    const q = query.trim().toLocaleLowerCase();
    if (!q) return this.files.slice(0, 60);
    return this.files.filter((f) => f.path.toLocaleLowerCase().includes(q)).slice(0, 60);
  }

  override renderSuggestion(file: TFile, el: HTMLElement): void {
    el.createSpan({ text: file.basename + (file.extension ? `.${file.extension}` : '') });
    el.createSpan({ cls: 'mb-wb-suggest-path', text: file.path });
  }

  override onChooseSuggestion(file: TFile): void {
    this.onPick(file);
  }
}

/** Template chooser for inserting starter layouts onto the board. */
class TemplatePickerModal extends Modal {
  private readonly onPick: (kind: WbTemplateKind) => void;

  constructor(app: App, onPick: (kind: WbTemplateKind) => void) {
    super(app);
    this.onPick = onPick;
  }

  override onOpen(): void {
    this.contentEl.createEl('h2', { text: t('wb.insertTemplateTitle') });
    const list = this.contentEl.createDiv({ cls: 'mb-wb-template-list' });
    for (const template of WB_TEMPLATES) {
      const btn = list.createEl('button', {
        cls: 'mb-wb-template-btn',
        attr: { type: 'button' },
      });
      btn.createDiv({ cls: 'mb-wb-template-name', text: t(`wb.template.${template.kind}.label`) });
      btn.createDiv({ cls: 'mb-wb-template-desc', text: t(`wb.template.${template.kind}.desc`) });
      btn.addEventListener('click', () => {
        const kind = template.kind;
        this.close();
        this.onPick(kind);
      });
    }
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}
