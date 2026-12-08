/**
 * @fileoverview Modal dialogs: drawing, labels, import flows, spreadsheet viewer, version history,
 * image viewer and quick view.
 */

import {
  Component,
  MarkdownRenderer,
  Modal,
  Notice,
  SuggestModal,
  TFile,
  TFolder,
  setIcon,
  type App,
} from 'obsidian';

import { cloneNote } from './data';
import type MyBoardPlugin from './main';
import {
  compareCells,
  emptyMarkdownTable,
  formatCell,
  numericCellValue,
  splitHeader,
  type SheetTable,
} from './tables';
import type { FocusScore } from './focus';
import type { NoteVersionInfo } from './storage';
import {
  AUTOMATION_ACTIONS,
  AUTOMATION_CONDITIONS,
  type AutomationRule,
  type TakeoutImportSummary,
} from './types';
import { friendlyDate, fullDate, makeId, relativeAge } from './util';
import { getLocale, t } from './i18n';
import { prettifyRenderedLinks } from './html';

/** Prompt for a web page URL to clip into a new note. */
export class UrlImportModal extends Modal {
  private readonly onSubmit: (url: string) => void;

  constructor(app: App, onSubmit: (url: string) => void) {
    super(app);
    this.onSubmit = onSubmit;
  }

  override onOpen(): void {
    this.modalEl.addClass('mb-small-modal');
    this.contentEl.empty();
    this.contentEl.setAttr('lang', getLocale());
    this.contentEl.setAttr('dir', getLocale() === 'ar' ? 'rtl' : 'ltr');
    this.contentEl.createEl('h3', { text: t('modal.importUrl.title') });
    const input = this.contentEl.createEl('input', {
      attr: {
        type: 'url',
        placeholder: 'https://example.com/article',
        'aria-label': t('modal.importUrl.label'),
      },
    });
    const actions = this.contentEl.createDiv({ cls: 'mb-modal-actions' });
    const cancel = actions.createEl('button', {
      cls: 'mb-secondary-button',
      text: t('common.cancel'),
    });
    cancel.type = 'button';
    cancel.addEventListener('click', () => this.close());
    const create = actions.createEl('button', {
      cls: 'mb-primary-button',
      text: t('modal.importUrl.button'),
    });
    create.type = 'button';
    const submit = () => {
      const value = input.value.trim();
      if (!value) return;
      this.close();
      this.onSubmit(value);
    };
    create.addEventListener('click', submit);
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        submit();
      }
    });
    window.setTimeout(() => input.focus(), 50);
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}

/** Vault folder picker for folder import. */
export class FolderPickSuggestModal extends SuggestModal<TFolder> {
  private readonly onPick: (folder: TFolder) => void;

  constructor(app: App, onPick: (folder: TFolder) => void) {
    super(app);
    this.onPick = onPick;
    this.setPlaceholder(t('modal.importFolder.placeholder'));
  }

  override getSuggestions(query: string): TFolder[] {
    const q = query.trim().toLocaleLowerCase();
    return this.app.vault
      .getAllFolders()
      .filter((folder) => {
        const path = folder.path;
        if (path.startsWith('.')) return false;
        return !q || path.toLocaleLowerCase().includes(q);
      })
      .slice(0, 60);
  }

  override renderSuggestion(folder: TFolder, el: HTMLElement): void {
    el.createSpan({ text: folder.path || t('modal.importFolder.root') });
  }

  override onChooseSuggestion(folder: TFolder): void {
    this.onPick(folder);
  }
}

// -----------------------------------------------------------------------------
// Drawing
// -----------------------------------------------------------------------------

type DrawTool = 'pen' | 'marker' | 'highlighter' | 'eraser';

/** Modal hosting the freehand drawing canvas. */
export class DrawingModal extends Modal {
  private readonly onSave: (file: File) => void;
  private canvas!: HTMLCanvasElement;
  private context!: CanvasRenderingContext2D;
  private drawing = false;
  private lastPoint: { x: number; y: number } | null = null;
  private tool: DrawTool = 'pen';
  private color = '#202124';
  private size = 5;
  private history: string[] = [];
  private toolButtons = new Map<DrawTool, HTMLButtonElement>();

  constructor(app: App, onSave: (file: File) => void) {
    super(app);
    this.onSave = onSave;
  }

  override onOpen(): void {
    this.modalEl.addClass('mb-drawing-modal');
    this.contentEl.empty();
    this.contentEl.setAttr('lang', getLocale());
    this.contentEl.setAttr('dir', getLocale() === 'ar' ? 'rtl' : 'ltr');
    this.contentEl.createEl('h3', { text: t('drawing.title') });

    const toolbar = this.contentEl.createDiv({ cls: 'mb-drawing-toolbar' });
    this.addToolButton(toolbar, 'pen', 'pen-tool', 'Pen');
    this.addToolButton(toolbar, 'marker', 'highlighter', 'Marker');
    this.addToolButton(toolbar, 'highlighter', 'highlighter', 'Highlighter');
    this.addToolButton(toolbar, 'eraser', 'eraser', 'Eraser');

    toolbar.createDiv({ cls: 'mb-format-divider' });
    for (const color of ['#202124', '#d93025', '#1a73e8', '#188038', '#f9ab00', '#9334e6']) {
      const swatch = toolbar.createEl('button', {
        cls: `mb-draw-color ${this.color === color ? 'is-active' : ''}`,
        attr: { type: 'button', 'aria-label': `Color ${color}` },
      });
      swatch.style.background = color;
      swatch.addEventListener('click', () => {
        this.color = color;
        this.tool = 'pen';
        this.updateToolButtons();
        toolbar
          .querySelectorAll('.mb-draw-color')
          .forEach((node) => node.classList.remove('is-active'));
        swatch.addClass('is-active');
      });
    }

    toolbar.createDiv({ cls: 'mb-format-divider' });
    const sizeSelect = toolbar.createEl('select', {
      cls: 'mb-draw-size',
      attr: { 'aria-label': t('drawing.brushSize') },
    });
    for (const [value, label] of [
      ['3', 'Thin'],
      ['5', 'Medium'],
      ['10', 'Thick'],
      ['20', 'Marker'],
    ] as Array<[string, string]>) {
      sizeSelect.createEl('option', { attr: { value }, text: label });
    }
    sizeSelect.value = String(this.size);
    sizeSelect.addEventListener('change', () => {
      this.size = Number(sizeSelect.value);
    });

    iconButton(toolbar, 'undo-2', 'Undo stroke', () => this.undo());

    this.canvas = this.contentEl.createEl('canvas', { cls: 'mb-drawing-canvas' });
    this.canvas.width = 1400;
    this.canvas.height = 900;
    this.context = this.canvas.getContext('2d')!;
    this.resetCanvas();

    this.canvas.addEventListener('pointerdown', (event) => {
      this.drawing = true;
      this.lastPoint = this.point(event);
      this.pushHistory();
      try {
        this.canvas.setPointerCapture(event.pointerId);
      } catch {
        // setPointerCapture is unsupported in older Android WebViews.
      }
      this.stroke(this.lastPoint, this.lastPoint);
    });
    this.canvas.addEventListener('pointermove', (event) => {
      if (!this.drawing || !this.lastPoint) return;
      event.preventDefault();
      const next = this.point(event);
      this.stroke(this.lastPoint, next);
      this.lastPoint = next;
    });
    const stop = () => {
      this.drawing = false;
      this.lastPoint = null;
    };
    this.canvas.addEventListener('pointerup', stop);
    this.canvas.addEventListener('pointercancel', stop);
    this.canvas.addEventListener('pointerleave', stop);

    const actions = this.contentEl.createDiv({ cls: 'mb-drawing-actions' });
    const clear = actions.createEl('button', {
      cls: 'mb-secondary-button',
      text: t('drawing.clear'),
    });
    clear.type = 'button';
    clear.addEventListener('click', () => {
      this.pushHistory();
      this.resetCanvas();
    });
    const cancel = actions.createEl('button', {
      cls: 'mb-secondary-button',
      text: t('common.cancel'),
    });
    cancel.type = 'button';
    cancel.addEventListener('click', () => this.close());
    const save = actions.createEl('button', {
      cls: 'mb-primary-button',
      text: t('drawing.addDrawing'),
    });
    save.type = 'button';
    save.addEventListener('click', () => {
      this.canvas.toBlob((blob) => {
        if (!blob) {
          new Notice(t('drawing.exportFailed'));
          return;
        }
        this.onSave(new File([blob], `drawing-${Date.now()}.png`, { type: 'image/png' }));
        this.close();
      }, 'image/png');
    });
  }

  override onClose(): void {
    this.contentEl.empty();
    this.contentEl.setAttr('lang', getLocale());
    this.contentEl.setAttr('dir', getLocale() === 'ar' ? 'rtl' : 'ltr');
  }

  private addToolButton(parent: HTMLElement, tool: DrawTool, icon: string, label: string): void {
    const button = iconButton(parent, icon, label, () => {
      this.tool = tool;
      this.updateToolButtons();
    });
    this.toolButtons.set(tool, button);
    if (tool === this.tool) button.addClass('is-active');
  }

  private updateToolButtons(): void {
    for (const [tool, button] of this.toolButtons) {
      button.toggleClass('is-active', tool === this.tool);
    }
  }

  private resetCanvas(): void {
    this.context.globalCompositeOperation = 'source-over';
    this.context.fillStyle = '#ffffff';
    this.context.fillRect(0, 0, this.canvas.width, this.canvas.height);
    this.history = [];
  }

  private pushHistory(): void {
    try {
      this.history.push(this.canvas.toDataURL('image/png'));
      if (this.history.length > 15) this.history.shift();
    } catch {
      // Ignore a canvas snapshot failure; drawing still works.
    }
  }

  private undo(): void {
    const snapshot = this.history.pop();
    if (!snapshot) return;
    const image = new Image();
    image.onload = () => {
      this.context.globalCompositeOperation = 'source-over';
      this.context.clearRect(0, 0, this.canvas.width, this.canvas.height);
      this.context.drawImage(image, 0, 0);
    };
    image.src = snapshot;
  }

  private stroke(from: { x: number; y: number }, to: { x: number; y: number }): void {
    const ctx = this.context;
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    if (this.tool === 'eraser') {
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = this.size * 3;
      ctx.globalAlpha = 1;
    } else if (this.tool === 'marker') {
      ctx.strokeStyle = this.color;
      ctx.lineWidth = this.size * 2;
      ctx.globalAlpha = 0.45;
    } else if (this.tool === 'highlighter') {
      ctx.strokeStyle = '#ffe066';
      ctx.lineWidth = this.size * 3;
      ctx.globalAlpha = 0.35;
    } else {
      ctx.strokeStyle = this.color;
      ctx.lineWidth = this.size;
      ctx.globalAlpha = 1;
    }
    ctx.beginPath();
    ctx.moveTo(from.x, from.y);
    ctx.lineTo(to.x, to.y);
    ctx.stroke();
    ctx.restore();
  }

  private point(event: PointerEvent): { x: number; y: number } {
    const rect = this.canvas.getBoundingClientRect();
    return {
      x: ((event.clientX - rect.left) * this.canvas.width) / rect.width,
      y: ((event.clientY - rect.top) * this.canvas.height) / rect.height,
    };
  }
}

// -----------------------------------------------------------------------------
// Labels
// -----------------------------------------------------------------------------

/** Modal for selecting and creating labels for a note. */
export class LabelPickerModal extends Modal {
  private readonly plugin: MyBoardPlugin;
  private labels: string[];
  private selected: Set<string>;
  private readonly onSave: (labels: string[]) => void | Promise<void>;
  private list!: HTMLElement;
  private filterInput: HTMLInputElement | null = null;
  private filterQuery = '';

  constructor(
    app: App,
    labels: string[],
    selected: string[],
    onSave: (labels: string[]) => void | Promise<void>,
    plugin: MyBoardPlugin,
  ) {
    super(app);
    this.plugin = plugin;
    this.labels = [...labels];
    this.selected = new Set(selected);
    this.onSave = onSave;
  }

  override onOpen(): void {
    this.modalEl.addClass('mb-label-picker-modal');
    this.contentEl.empty();
    this.contentEl.setAttr('lang', getLocale());
    this.contentEl.setAttr('dir', getLocale() === 'ar' ? 'rtl' : 'ltr');
    this.contentEl.createEl('h3', { text: t('sidebar.labels') });
    const filter = this.contentEl.createEl('input', {
      cls: 'mb-label-filter',
      attr: {
        type: 'text',
        placeholder: t('labels.filterPlaceholder'),
        'aria-label': t('labels.filterLabel'),
      },
    });
    this.filterInput = filter;
    filter.addEventListener('input', () => {
      this.filterQuery = filter.value.trim().toLocaleLowerCase();
      this.renderLabels();
    });
    this.list = this.contentEl.createDiv({ cls: 'mb-label-picker-list' });
    this.renderLabels();

    const createRow = this.contentEl.createDiv({ cls: 'mb-label-create-row' });
    const input = createRow.createEl('input', {
      attr: {
        type: 'text',
        placeholder: t('labels.createPlaceholder'),
        'aria-label': t('labels.newLabel'),
      },
    });
    const add = createRow.createEl('button', {
      cls: 'mb-secondary-button',
      text: t('common.create'),
    });
    add.type = 'button';
    const create = () => void this.createLabel(input.value);
    add.addEventListener('click', create);
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        create();
      }
    });

    const actions = this.contentEl.createDiv({ cls: 'mb-modal-actions' });
    const cancel = actions.createEl('button', {
      cls: 'mb-secondary-button',
      text: t('common.cancel'),
    });
    cancel.type = 'button';
    cancel.addEventListener('click', () => this.close());
    const save = actions.createEl('button', { cls: 'mb-primary-button', text: t('common.apply') });
    save.type = 'button';
    save.addEventListener('click', () => {
      void Promise.resolve(this.onSave([...this.selected])).then(() => this.close());
    });
  }

  override onClose(): void {
    this.contentEl.empty();
    this.contentEl.setAttr('lang', getLocale());
    this.contentEl.setAttr('dir', getLocale() === 'ar' ? 'rtl' : 'ltr');
  }

  private renderLabels(): void {
    this.list.empty();
    const visible = [...this.labels]
      .sort((a, b) => a.localeCompare(b))
      .filter((label) => !this.filterQuery || label.toLocaleLowerCase().includes(this.filterQuery));
    if (!this.labels.length) {
      this.list.createDiv({ cls: 'mb-muted-help', text: t('labels.noneCreated') });
    } else if (!visible.length) {
      const message = `No labels match “${this.filterQuery}”.`;
      this.list.createDiv({ cls: 'mb-muted-help', text: message });
    }
    for (const label of visible) {
      const row = this.list.createEl('label', { cls: 'mb-label-option' });
      const check = row.createEl('input', { attr: { type: 'checkbox' } });
      check.checked = this.selected.has(label);
      check.addEventListener('change', () => {
        if (check.checked) this.selected.add(label);
        else this.selected.delete(label);
      });
      row.createSpan({ text: label });
    }
  }

  private async createLabel(value: string): Promise<void> {
    const label = value.trim();
    if (!label) return;
    if (await this.plugin.createLabel(label)) {
      this.labels = [...this.plugin.data.labels];
      this.selected.add(label);
      this.filterQuery = '';
      if (this.filterInput) this.filterInput.value = '';
      this.renderLabels();
    }
  }
}

/** Modal prompting for a single new label name. */
export class LabelPromptModal extends Modal {
  private readonly onSubmit: (label: string) => void | Promise<void>;

  constructor(app: App, onSubmit: (label: string) => void | Promise<void>) {
    super(app);
    this.onSubmit = onSubmit;
  }

  override onOpen(): void {
    this.modalEl.addClass('mb-small-modal');
    this.contentEl.empty();
    this.contentEl.setAttr('lang', getLocale());
    this.contentEl.setAttr('dir', getLocale() === 'ar' ? 'rtl' : 'ltr');
    this.contentEl.createEl('h3', { text: t('sidebar.createLabel') });
    const input = this.contentEl.createEl('input', {
      attr: {
        type: 'text',
        placeholder: t('labels.namePlaceholder'),
        'aria-label': t('labels.nameLabel'),
      },
    });
    const actions = this.contentEl.createDiv({ cls: 'mb-modal-actions' });
    const cancel = actions.createEl('button', {
      cls: 'mb-secondary-button',
      text: t('common.cancel'),
    });
    cancel.type = 'button';
    cancel.addEventListener('click', () => this.close());
    const create = actions.createEl('button', {
      cls: 'mb-primary-button',
      text: t('common.create'),
    });
    create.type = 'button';
    const submit = () => {
      const value = input.value.trim();
      if (!value) return;
      void Promise.resolve(this.onSubmit(value)).then(() => this.close());
    };
    create.addEventListener('click', submit);
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        submit();
      }
    });
    window.setTimeout(() => input.focus(), 30);
  }

  override onClose(): void {
    this.contentEl.empty();
    this.contentEl.setAttr('lang', getLocale());
    this.contentEl.setAttr('dir', getLocale() === 'ar' ? 'rtl' : 'ltr');
  }
}

/** Modal for renaming and deleting labels. */
export class LabelManagerModal extends Modal {
  private readonly label: string;
  private readonly onAction: (action: 'rename' | 'delete', value: string) => void | Promise<void>;

  constructor(
    app: App,
    label: string,
    onAction: (action: 'rename' | 'delete', value: string) => void | Promise<void>,
  ) {
    super(app);
    this.label = label;
    this.onAction = onAction;
  }

  override onOpen(): void {
    this.modalEl.addClass('mb-small-modal');
    this.contentEl.empty();
    this.contentEl.setAttr('lang', getLocale());
    this.contentEl.setAttr('dir', getLocale() === 'ar' ? 'rtl' : 'ltr');
    this.contentEl.createEl('h3', { text: t('labels.manageTitle', { label: this.label }) });
    const input = this.contentEl.createEl('input', {
      attr: { type: 'text', value: this.label, 'aria-label': t('labels.nameLabel') },
    });
    const actions = this.contentEl.createDiv({ cls: 'mb-modal-actions mb-modal-actions-split' });
    const remove = actions.createEl('button', {
      cls: 'mb-danger-button',
      text: t('labels.deleteLabel'),
    });
    remove.type = 'button';
    remove.addEventListener('click', () => {
      new ConfirmModal(
        this.app,
        `Delete label “${this.label}”?`,
        'Notes will remain; this label will be removed from them.',
        async () => {
          await this.onAction('delete', '');
          this.close();
        },
      ).open();
    });
    const save = actions.createEl('button', { cls: 'mb-primary-button', text: t('labels.rename') });
    save.type = 'button';
    save.addEventListener('click', () => {
      const value = input.value.trim();
      if (!value) return;
      void Promise.resolve(this.onAction('rename', value)).then(() => this.close());
    });
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        save.click();
      }
    });
    window.setTimeout(() => input.focus(), 30);
  }

  override onClose(): void {
    this.contentEl.empty();
    this.contentEl.setAttr('lang', getLocale());
    this.contentEl.setAttr('dir', getLocale() === 'ar' ? 'rtl' : 'ltr');
  }
}

// -----------------------------------------------------------------------------
// Confirm
// -----------------------------------------------------------------------------

/** Modal asking for confirmation of a destructive action. */
export class ConfirmModal extends Modal {
  private readonly title: string;
  private readonly message: string;
  private readonly onConfirm: () => void | Promise<void>;
  private readonly confirmText: string;

  constructor(
    app: App,
    title: string,
    message: string,
    onConfirm: () => void | Promise<void>,
    confirmText = t('common.delete'),
  ) {
    super(app);
    this.title = title;
    this.message = message;
    this.onConfirm = onConfirm;
    this.confirmText = confirmText;
  }

  override onOpen(): void {
    this.modalEl.addClass('mb-small-modal');
    this.contentEl.empty();
    this.contentEl.setAttr('lang', getLocale());
    this.contentEl.setAttr('dir', getLocale() === 'ar' ? 'rtl' : 'ltr');
    this.contentEl.createEl('h3', { text: this.title });
    this.contentEl.createEl('p', { text: this.message });
    const actions = this.contentEl.createDiv({ cls: 'mb-modal-actions' });
    const cancel = actions.createEl('button', {
      cls: 'mb-secondary-button',
      text: t('common.cancel'),
    });
    cancel.type = 'button';
    cancel.addEventListener('click', () => this.close());
    const confirm = actions.createEl('button', {
      cls: 'mb-danger-button',
      text: this.confirmText,
    });
    confirm.type = 'button';
    confirm.addEventListener('click', () => {
      void Promise.resolve(this.onConfirm()).then(() => this.close());
    });
    window.setTimeout(() => cancel.focus(), 30);
  }

  override onClose(): void {
    this.contentEl.empty();
    this.contentEl.setAttr('lang', getLocale());
    this.contentEl.setAttr('dir', getLocale() === 'ar' ? 'rtl' : 'ltr');
  }
}

// -----------------------------------------------------------------------------
// Google Keep Takeout import
// -----------------------------------------------------------------------------

/** Modal for importing a Google Takeout export. */
export class TakeoutImportModal extends Modal {
  private readonly plugin: MyBoardPlugin;
  private rootSelect!: HTMLSelectElement;
  private customPath!: HTMLInputElement;
  private statusEl!: HTMLElement;
  private importButton!: HTMLButtonElement;
  private skipTrashed = true;
  private includeArchived = true;

  constructor(app: App, plugin: MyBoardPlugin) {
    super(app);
    this.plugin = plugin;
  }

  override onOpen(): void {
    this.modalEl.addClass('mb-import-modal');
    this.contentEl.empty();
    this.contentEl.setAttr('lang', getLocale());
    this.contentEl.setAttr('dir', getLocale() === 'ar' ? 'rtl' : 'ltr');
    this.contentEl.createEl('h3', { text: t('takeout.title') });
    this.contentEl.createEl('p', {
      text:
        'Copy the Takeout/Keep folder into this vault, then import here. Notes are matched ' +
        'by ' +
        "Keep's creation timestamp, so running the import again will not create duplicates.",
    });

    const detectRow = this.contentEl.createDiv({ cls: 'mb-import-row' });
    const detect = detectRow.createEl('button', {
      cls: 'mb-secondary-button',
      text: t('takeout.scanButton'),
    });
    detect.type = 'button';
    detect.addEventListener('click', () => void this.scan());

    this.rootSelect = this.contentEl.createEl('select', {
      cls: 'mb-import-select',
      attr: { 'aria-label': t('takeout.folderLabel') },
    });
    this.rootSelect.createEl('option', {
      attr: { value: '' },
      text: t('takeout.noFolderSelected'),
    });

    const pathLabel = this.contentEl.createEl('label', {
      cls: 'mb-import-label',
      text: t('takeout.orTypePath'),
    });
    pathLabel.setAttr('for', 'mb-import-path');
    this.customPath = this.contentEl.createEl('input', {
      cls: 'mb-import-path',
      attr: { id: 'mb-import-path', type: 'text', placeholder: 'Keep Takeout/Takeout/Keep' },
    });

    const options = this.contentEl.createDiv({ cls: 'mb-import-options' });
    const archiveLabel = options.createEl('label', { cls: 'mb-import-checkbox' });
    const archiveCheck = archiveLabel.createEl('input', { attr: { type: 'checkbox' } });
    archiveCheck.checked = this.includeArchived;
    archiveCheck.addEventListener('change', () => {
      this.includeArchived = archiveCheck.checked;
    });
    archiveLabel.createSpan({ text: t('takeout.importArchived') });

    const trashLabel = options.createEl('label', { cls: 'mb-import-checkbox' });
    const trashCheck = trashLabel.createEl('input', { attr: { type: 'checkbox' } });
    trashCheck.checked = this.skipTrashed;
    trashCheck.addEventListener('change', () => {
      this.skipTrashed = trashCheck.checked;
    });
    trashLabel.createSpan({ text: t('takeout.skipTrashed') });

    this.statusEl = this.contentEl.createDiv({ cls: 'mb-import-status' });
    const actions = this.contentEl.createDiv({ cls: 'mb-modal-actions' });
    const cancel = actions.createEl('button', {
      cls: 'mb-secondary-button',
      text: t('common.close'),
    });
    cancel.type = 'button';
    cancel.addEventListener('click', () => this.close());
    this.importButton = actions.createEl('button', {
      cls: 'mb-primary-button',
      text: t('takeout.importNotes'),
    });
    this.importButton.type = 'button';
    this.importButton.addEventListener('click', () => void this.runImport());

    void this.scan();
  }

  override onClose(): void {
    this.contentEl.empty();
    this.contentEl.setAttr('lang', getLocale());
    this.contentEl.setAttr('dir', getLocale() === 'ar' ? 'rtl' : 'ltr');
  }

  private async scan(): Promise<void> {
    this.statusEl.setText('Scanning the vault…');
    try {
      const roots = await this.plugin.findTakeoutRoots();
      this.rootSelect.empty();
      this.rootSelect.createEl('option', {
        attr: { value: '' },
        text: t('takeout.noFolderSelected'),
      });
      for (const root of roots) {
        this.rootSelect.createEl('option', { attr: { value: root }, text: root });
      }
      if (roots.length) {
        this.rootSelect.value = roots[0];
        this.statusEl.setText(t('takeout.foundFolders', { count: roots.length }));
      } else {
        this.statusEl.setText(t('takeout.noneFound'));
      }
    } catch (error) {
      this.statusEl.setText(t('takeout.scanFailed'));
      console.error('My Board: Takeout scan failed', error);
    }
  }

  private async runImport(): Promise<void> {
    const root = (this.customPath.value.trim() || this.rootSelect.value).replace(/^\/+|\/+$/g, '');
    if (!root) {
      new Notice(t('takeout.chooseFolderFirst'));
      return;
    }
    if (this.plugin.isTakeoutImporting()) {
      new Notice(t('takeout.alreadyRunning'));
      return;
    }
    this.importButton.disabled = true;
    this.importButton.setText(t('takeout.importing'));
    this.statusEl.setText(t('takeout.starting'));
    try {
      const summary: TakeoutImportSummary = await this.plugin.importTakeout(
        root,
        { skipTrashed: this.skipTrashed, includeArchived: this.includeArchived },
        (done, total, label) => {
          this.statusEl.setText(t('takeout.progress', { done, total, label }));
        },
      );
      const lines = [
        t('takeout.summaryImported', { count: summary.imported }),
        summary.skipped ? t('takeout.summarySkipped', { count: summary.skipped }) : '',
        summary.attachments ? t('takeout.summaryAttachments', { count: summary.attachments }) : '',
        summary.errors.length
          ? t('takeout.summaryErrors', {
              count: summary.errors.length,
              errors: summary.errors.slice(0, 3).join(' · '),
            })
          : '',
      ].filter(Boolean);
      this.statusEl.setText(lines.join('\n'));
      this.statusEl.addClass('is-success');
      new Notice(t('takeout.complete', { count: summary.imported }));
      this.importButton.setText(t('takeout.importAgain'));
      this.importButton.disabled = false;
    } catch (error) {
      console.error('My Board: Takeout import failed', error);
      this.statusEl.removeClass('is-success');
      this.statusEl.setText(
        t('takeout.importFailed', {
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      this.importButton.setText(t('common.retry'));
      this.importButton.disabled = false;
    }
  }
}

// -----------------------------------------------------------------------------
// Spreadsheets & tables
// -----------------------------------------------------------------------------

/** How an imported spreadsheet becomes notes: one table note, row notes, or appended to a note. */
export type SpreadsheetImportMode = 'table-note' | 'row-notes' | 'append-table';

/** The user's choice in the spreadsheet import modal. */
export interface SpreadsheetImportChoice {
  sheet: SheetTable;
  hasHeader: boolean;
  mode: SpreadsheetImportMode;
}

/** Modal choosing how a spreadsheet file is imported. */
export class SpreadsheetImportModal extends Modal {
  private readonly fileName: string;
  private readonly sheets: SheetTable[];
  private readonly onConfirm: (choice: SpreadsheetImportChoice) => void;
  private readonly allowAppend: boolean;
  private sheetIndex = 0;
  private hasHeader = true;
  private mode: SpreadsheetImportMode = 'table-note';
  private previewHost!: HTMLElement;
  private countsEl!: HTMLElement;
  private sheetSelect: HTMLSelectElement | null = null;
  private importButton!: HTMLButtonElement;

  constructor(
    app: App,
    fileName: string,
    sheets: SheetTable[],
    onConfirm: (choice: SpreadsheetImportChoice) => void,
    options: { allowAppend?: boolean; defaultMode?: SpreadsheetImportMode } = {},
  ) {
    super(app);
    this.fileName = fileName;
    this.sheets = sheets;
    this.onConfirm = onConfirm;
    this.allowAppend = options.allowAppend ?? false;
    this.mode = options.defaultMode ?? 'table-note';
    if (this.mode === 'append-table' && !this.allowAppend) this.mode = 'table-note';
  }

  override onOpen(): void {
    this.modalEl.addClass('mb-sheet-import-modal');
    this.contentEl.empty();
    this.contentEl.setAttr('lang', getLocale());
    this.contentEl.setAttr('dir', getLocale() === 'ar' ? 'rtl' : 'ltr');
    this.contentEl.createEl('h3', { text: t('sheet.importTitle') });
    const sub = this.contentEl.createDiv({ cls: 'mb-sheet-import-sub' });
    sub.createSpan({ text: this.fileName, cls: 'mb-sheet-import-name' });

    if (this.sheets.length > 1) {
      const row = this.contentEl.createDiv({ cls: 'mb-sheet-controls' });
      row.createSpan({ cls: 'mb-sheet-control-label', text: t('sheet.sheet') });
      this.sheetSelect = row.createEl('select', { cls: 'mb-sheet-select' });
      this.sheets.forEach((sheet, index) => {
        this.sheetSelect!.createEl('option', { attr: { value: String(index) }, text: sheet.name });
      });
      this.sheetSelect.value = '0';
      this.sheetSelect.addEventListener('change', () => {
        this.sheetIndex = Number(this.sheetSelect!.value);
        this.renderPreview();
      });
    }

    const headerRow = this.contentEl.createDiv({ cls: 'mb-sheet-controls' });
    const headerToggle = headerRow.createEl('label', { cls: 'mb-sheet-toggle' });
    const checkbox = headerToggle.createEl('input', {
      attr: { type: 'checkbox', 'aria-label': t('sheet.firstRowHeader') },
    });
    checkbox.checked = this.hasHeader;
    headerToggle.createSpan({ text: t('sheet.firstRowHeader') });
    checkbox.addEventListener('change', () => {
      this.hasHeader = checkbox.checked;
      this.renderPreview();
    });
    this.countsEl = headerRow.createSpan({ cls: 'mb-sheet-counts' });

    this.previewHost = this.contentEl.createDiv({ cls: 'mb-sheet-preview' });

    const modes = this.contentEl.createDiv({ cls: 'mb-sheet-modes' });
    const addMode = (mode: SpreadsheetImportMode, title: string, detail: string) => {
      const label = modes.createEl('label', {
        cls: `mb-sheet-mode ${this.mode === mode ? 'is-active' : ''}`,
      });
      const radio = label.createEl('input', {
        attr: { type: 'radio', name: `mb-sheet-mode-${this.modalEl.id ?? 'x'}` },
      });
      radio.checked = this.mode === mode;
      const text = label.createSpan({ cls: 'mb-sheet-mode-text' });
      text.createSpan({ cls: 'mb-sheet-mode-title', text: title });
      text.createSpan({ cls: 'mb-sheet-mode-detail', text: detail });
      radio.addEventListener('change', () => {
        this.mode = mode;
        modes.querySelectorAll('.mb-sheet-mode').forEach((node) => node.removeClass('is-active'));
        label.addClass('is-active');
      });
    };
    addMode(
      'table-note',
      'Table note',
      'One note with a Markdown table and the original file attached.',
    );
    addMode(
      'row-notes',
      'One note per row',
      'Each row becomes a note titled from its first columns.',
    );
    if (this.allowAppend) {
      addMode(
        'append-table',
        'Append to this note',
        'Inserts the table into the note you are editing.',
      );
    }

    const actions = this.contentEl.createDiv({ cls: 'mb-modal-actions' });
    const cancel = actions.createEl('button', {
      cls: 'mb-text-button',
      text: t('common.cancel'),
      attr: { type: 'button' },
    });
    cancel.addEventListener('click', () => this.close());
    this.importButton = actions.createEl('button', {
      cls: 'mb-primary-button',
      text: t('sheet.import'),
      attr: { type: 'button' },
    });
    this.importButton.addEventListener('click', () => {
      const sheet = this.sheets[this.sheetIndex];
      if (!sheet) return;
      this.close();
      this.onConfirm({ sheet, hasHeader: this.hasHeader, mode: this.mode });
    });

    this.renderPreview();
  }

  private renderPreview(): void {
    const sheet = this.sheets[this.sheetIndex];
    if (!sheet) return;
    const { headers, body, width } = splitHeader(sheet.rows, this.hasHeader);
    this.countsEl.setText(t('sheet.rowsByColumns', { rows: body.length, columns: width }));
    this.importButton.disabled = width === 0;
    this.previewHost.empty();
    if (!width) {
      this.previewHost.createDiv({ cls: 'mb-muted-help', text: t('sheet.empty') });
      return;
    }
    const scroll = this.previewHost.createDiv({ cls: 'mb-sheet-scroll is-import-preview' });
    const table = scroll.createEl('table', { cls: 'mb-sheet-table' });
    const thead = table.createEl('thead');
    const headRow = thead.createEl('tr');
    for (const header of headers) headRow.createEl('th', { text: header });
    const tbody = table.createEl('tbody');
    for (const row of body.slice(0, 8)) {
      const tr = tbody.createEl('tr');
      for (const cell of row) {
        const td = tr.createEl('td', { text: formatCell(cell) });
        if (numericCellValue(cell) !== null) td.addClass('is-numeric');
      }
    }
    if (body.length > 8) {
      const foot = this.previewHost.createDiv({
        cls: 'mb-sheet-preview-note',
        text: `Previewing the first 8 of ${body.length.toLocaleString()} rows.`,
      });
      void foot;
    }
  }
}

/** Modal viewing a spreadsheet sheet with sort, filter and export. */
export class SpreadsheetViewerModal extends Modal {
  private readonly title: string;
  private readonly sheets: SheetTable[];
  private readonly onExport: (sheet: SheetTable, format: 'csv' | 'ods' | 'xls' | 'xlsx') => void;
  private sheetIndex = 0;
  private query = '';
  private sortColumn = -1;
  private sortDirection: 1 | -1 = 1;
  private tableHost!: HTMLElement;
  private countsEl!: HTMLElement;

  constructor(
    app: App,
    title: string,
    sheets: SheetTable[],
    onExport: (sheet: SheetTable, format: 'csv' | 'ods' | 'xls' | 'xlsx') => void,
  ) {
    super(app);
    this.title = title;
    this.sheets = sheets;
    this.onExport = onExport;
  }

  override onOpen(): void {
    this.modalEl.addClass('mb-sheet-viewer-modal');
    this.contentEl.empty();
    this.contentEl.setAttr('lang', getLocale());
    this.contentEl.setAttr('dir', getLocale() === 'ar' ? 'rtl' : 'ltr');
    const head = this.contentEl.createDiv({ cls: 'mb-sheet-viewer-head' });
    const titles = head.createDiv({ cls: 'mb-sheet-viewer-titles' });
    titles.createEl('h3', { text: this.title });
    this.countsEl = titles.createDiv({ cls: 'mb-sheet-counts' });

    const actions = head.createDiv({ cls: 'mb-sheet-viewer-actions' });
    const csvButton = actions.createEl('button', {
      cls: 'mb-text-button',
      text: t('sheet.exportCsv'),
      attr: { type: 'button' },
    });
    csvButton.addEventListener('click', () => this.exportCurrent('csv'));
    const xlsxButton = actions.createEl('button', {
      cls: 'mb-text-button',
      text: t('sheet.exportExcel'),
      attr: { type: 'button' },
    });
    xlsxButton.addEventListener('click', () => this.exportCurrent('xlsx'));
    const odsButton = actions.createEl('button', {
      cls: 'mb-text-button',
      text: t('sheet.exportOds'),
      attr: { type: 'button' },
    });
    odsButton.addEventListener('click', () => this.exportCurrent('ods'));
    const xlsButton = actions.createEl('button', {
      cls: 'mb-text-button',
      text: t('sheet.exportXls'),
      attr: { type: 'button' },
    });
    xlsButton.addEventListener('click', () => this.exportCurrent('xls'));

    const toolbar = this.contentEl.createDiv({ cls: 'mb-sheet-viewer-toolbar' });
    const searchWrap = toolbar.createDiv({ cls: 'mb-sheet-search' });
    const searchIcon = searchWrap.createSpan({ cls: 'mb-sheet-search-icon' });
    setIcon(searchIcon, 'search');
    const search = searchWrap.createEl('input', {
      cls: 'mb-sheet-search-input',
      attr: {
        type: 'search',
        placeholder: t('sheet.filterRows'),
        'aria-label': t('sheet.filterRows'),
      },
    });
    search.addEventListener('input', () => {
      this.query = search.value.trim().toLocaleLowerCase();
      this.renderTable();
    });
    if (this.sheets.length > 1) {
      const select = toolbar.createEl('select', {
        cls: 'mb-sheet-select',
        attr: { 'aria-label': t('sheet.sheet') },
      });
      this.sheets.forEach((sheet, index) => {
        select.createEl('option', { attr: { value: String(index) }, text: sheet.name });
      });
      select.addEventListener('change', () => {
        this.sheetIndex = Number(select.value);
        this.sortColumn = -1;
        this.renderTable();
      });
    }

    this.tableHost = this.contentEl.createDiv({ cls: 'mb-sheet-viewer-body' });
    this.renderTable();
    window.setTimeout(() => search.focus(), 60);
  }

  private exportCurrent(format: 'csv' | 'ods' | 'xls' | 'xlsx'): void {
    const sheet = this.sheets[this.sheetIndex];
    if (!sheet) return;
    this.onExport(sheet, format);
  }

  private renderTable(): void {
    const sheet = this.sheets[this.sheetIndex];
    this.tableHost.empty();
    if (!sheet) return;
    const { headers, body, width } = splitHeader(sheet.rows, true);
    let rows = body;
    if (this.query) {
      rows = rows.filter((row) =>
        row.some((cell) => formatCell(cell).toLocaleLowerCase().includes(this.query)),
      );
    }
    if (this.sortColumn >= 0) {
      const column = this.sortColumn;
      const direction = this.sortDirection;
      rows = [...rows].sort((a, b) => compareCells(a[column], b[column]) * direction);
    }
    this.countsEl.setText(
      t('sheet.visibleRows', { visible: rows.length, total: body.length, columns: width }),
    );
    if (!width) {
      this.tableHost.createDiv({ cls: 'mb-muted-help', text: t('sheet.empty') });
      return;
    }
    const scroll = this.tableHost.createDiv({ cls: 'mb-sheet-scroll is-viewer' });
    const table = scroll.createEl('table', { cls: 'mb-sheet-table' });
    const thead = table.createEl('thead');
    const headRow = thead.createEl('tr');
    headers.forEach((header, index) => {
      const th = headRow.createEl('th', {
        attr: {
          tabindex: '0',
          role: 'button',
          'aria-label': `Sort by ${header}`,
          title: `Sort by ${header}`,
        },
      });
      th.createSpan({ text: header });
      if (this.sortColumn === index) {
        th.createSpan({
          cls: 'mb-sheet-sort-indicator',
          text: this.sortDirection === 1 ? '↑' : '↓',
        });
        th.addClass('is-sorted');
      }
      const toggleSort = () => {
        if (this.sortColumn === index) this.sortDirection = this.sortDirection === 1 ? -1 : 1;
        else {
          this.sortColumn = index;
          this.sortDirection = 1;
        }
        this.renderTable();
      };
      th.addEventListener('click', toggleSort);
      th.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          toggleSort();
        }
      });
    });
    const tbody = table.createEl('tbody');
    const RENDER_LIMIT = 400;
    for (const row of rows.slice(0, RENDER_LIMIT)) {
      const tr = tbody.createEl('tr');
      row.forEach((cell) => {
        const td = tr.createEl('td', { text: formatCell(cell) });
        if (numericCellValue(cell) !== null) td.addClass('is-numeric');
      });
    }
    if (rows.length > RENDER_LIMIT) {
      this.tableHost.createDiv({
        cls: 'mb-sheet-preview-note',
        text:
          `Showing the first ${RENDER_LIMIT} rows. Filter the rows to narrow the list — ` +
          `exports ` +
          `always include everything.`,
      });
    }
    if (!rows.length && this.query) {
      this.tableHost.createDiv({ cls: 'mb-muted-help', text: t('sheet.noRowsMatch') });
    }
  }
}

/** Modal choosing dimensions for an inserted Markdown table. */
export class InsertTableModal extends Modal {
  private readonly onInsert: (cols: number, rows: number, hasHeader: boolean) => void;
  private colsInput!: HTMLInputElement;
  private rowsInput!: HTMLInputElement;
  private headerInput!: HTMLInputElement;
  private previewHost!: HTMLElement;

  constructor(app: App, onInsert: (cols: number, rows: number, hasHeader: boolean) => void) {
    super(app);
    this.onInsert = onInsert;
  }

  override onOpen(): void {
    this.modalEl.addClass('mb-insert-table-modal');
    this.contentEl.empty();
    this.contentEl.setAttr('lang', getLocale());
    this.contentEl.setAttr('dir', getLocale() === 'ar' ? 'rtl' : 'ltr');
    this.contentEl.createEl('h3', { text: t('sheet.insertTable') });

    const grid = this.contentEl.createDiv({ cls: 'mb-insert-table-grid' });
    const field = (label: string, build: (host: HTMLElement) => void) => {
      const wrap = grid.createDiv({ cls: 'mb-insert-table-field' });
      wrap.createSpan({ cls: 'mb-sheet-control-label', text: label });
      build(wrap);
    };
    field('Columns', (host) => {
      this.colsInput = host.createEl('input', {
        attr: { type: 'number', min: '1', max: '20', step: '1', 'aria-label': t('sheet.columns') },
      });
      this.colsInput.value = '3';
    });
    field('Rows', (host) => {
      this.rowsInput = host.createEl('input', {
        attr: { type: 'number', min: '0', max: '50', step: '1', 'aria-label': t('sheet.rows') },
      });
      this.rowsInput.value = '3';
    });

    const headerRow = this.contentEl.createDiv({ cls: 'mb-sheet-controls' });
    const toggle = headerRow.createEl('label', { cls: 'mb-sheet-toggle' });
    this.headerInput = toggle.createEl('input', {
      attr: { type: 'checkbox', 'aria-label': t('sheet.includeHeader') },
    });
    this.headerInput.checked = true;
    toggle.createSpan({ text: t('sheet.headerRow') });

    this.previewHost = this.contentEl.createDiv({ cls: 'mb-sheet-preview' });
    const refresh = () => this.renderPreview();
    for (const input of [this.colsInput, this.rowsInput]) {
      input.addEventListener('input', refresh);
      input.addEventListener('change', refresh);
    }
    this.headerInput.addEventListener('change', refresh);
    this.renderPreview();

    const actions = this.contentEl.createDiv({ cls: 'mb-modal-actions' });
    const cancel = actions.createEl('button', {
      cls: 'mb-text-button',
      text: t('common.cancel'),
      attr: { type: 'button' },
    });
    cancel.addEventListener('click', () => this.close());
    const insert = actions.createEl('button', {
      cls: 'mb-primary-button',
      text: t('sheet.insertTable'),
      attr: { type: 'button' },
    });
    insert.addEventListener('click', () => {
      const cols = clampInt(this.colsInput.value, 1, 20, 3);
      const rows = clampInt(this.rowsInput.value, 0, 50, 3);
      this.close();
      this.onInsert(cols, rows, this.headerInput.checked);
    });
  }

  private renderPreview(): void {
    const cols = clampInt(this.colsInput.value, 1, 20, 3);
    const rows = clampInt(this.rowsInput.value, 0, 50, 3);
    const markdown = emptyMarkdownTable(cols, Math.min(rows, 3), this.headerInput.checked);
    this.previewHost.empty();
    const table = this.previewHost.createEl('table', { cls: 'mb-sheet-table is-mini' });
    const lines = markdown.split('\n');
    lines.forEach((line, index) => {
      if (index === 1) return;
      const cells = line
        .split('|')
        .slice(1, -1)
        .map((cell) => cell.trim());
      const tr =
        index === 0
          ? table.createEl('thead').createEl('tr')
          : table.createEl('tbody').createEl('tr');
      for (const cell of cells) tr.createEl(index === 0 ? 'th' : 'td', { text: cell });
    });
  }
}

function clampInt(raw: string, min: number, max: number, fallback: number): number {
  const value = Math.floor(Number(raw));
  if (!Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, value));
}

// -----------------------------------------------------------------------------
// Version history
// -----------------------------------------------------------------------------

const HISTORY_COLOR_DOTS: Record<string, string> = {
  default: 'rgba(127,127,127,.45)',
  coral: '#f2c8c1',
  peach: '#f3ddc4',
  sand: '#f1e5b8',
  mint: '#cce8d6',
  sage: '#d6e3c5',
  blue: '#c9dfef',
  lavender: '#dfd4ef',
  pink: '#efd2df',
  gray: '#dfe2e5',
};

/**
 * Browse and restore a note's previous versions. The current contents sit
 * at the top of the list; every earlier snapshot below can be previewed
 * (rendered as it looked), downloaded as Markdown, or restored — restoring
 * keeps the outgoing contents as a version too, so it is reversible.
 */
export class NoteHistoryModal extends Modal {
  /** Invoked at the end of onClose so the plugin can drop its tracking reference. */
  onClosed: (() => void) | null = null;
  private readonly plugin: MyBoardPlugin;
  private readonly noteId: string;
  private readonly component = new Component();
  private versions: NoteVersionInfo[] = [];
  private selectedIndex = -1; // -1 = current version
  private listHost!: HTMLElement;
  private previewHost!: HTMLElement;
  private restoreButton!: HTMLButtonElement;
  private downloadButton!: HTMLButtonElement;

  constructor(app: App, plugin: MyBoardPlugin, noteId: string) {
    super(app);
    this.plugin = plugin;
    this.noteId = noteId;
  }

  private get currentNote() {
    return this.plugin.data.notes.find((note) => note.id === this.noteId) ?? null;
  }

  private selectedNote() {
    return this.selectedIndex < 0
      ? this.currentNote
      : (this.versions[this.selectedIndex]?.note ?? null);
  }

  override onOpen(): void {
    this.modalEl.addClass('mb-history-modal');
    this.component.load();
    this.contentEl.empty();
    this.contentEl.setAttr('lang', getLocale());
    this.contentEl.setAttr('dir', getLocale() === 'ar' ? 'rtl' : 'ltr');
    const heading = this.contentEl.createDiv({ cls: 'mb-history-head' });
    heading.createEl('h3', { text: t('history.title') });
    const note = this.currentNote;
    heading.createDiv({
      cls: 'mb-history-sub',
      text: note?.title ? `“${note.title}”` : 'Previous contents of this note, newest first.',
    });

    const body = this.contentEl.createDiv({ cls: 'mb-history-body' });
    this.listHost = body.createDiv({ cls: 'mb-history-list' });
    this.previewHost = body.createDiv({ cls: 'mb-history-preview' });
    this.listHost.createDiv({ cls: 'mb-muted-help', text: t('history.loading') });

    const actions = this.contentEl.createDiv({ cls: 'mb-modal-actions mb-history-actions' });
    this.downloadButton = actions.createEl('button', {
      cls: 'mb-text-button',
      text: t('history.downloadMd'),
      attr: { type: 'button' },
    });
    this.downloadButton.addEventListener('click', () => void this.downloadSelected());
    this.restoreButton = actions.createEl('button', {
      cls: 'mb-primary-button',
      text: t('history.restoreThis'),
      attr: { type: 'button' },
    });
    this.restoreButton.addEventListener('click', () => this.confirmRestore());

    void this.load();
  }

  override onClose(): void {
    this.component.unload();
    this.contentEl.empty();
    this.contentEl.setAttr('lang', getLocale());
    this.contentEl.setAttr('dir', getLocale() === 'ar' ? 'rtl' : 'ltr');
    this.onClosed?.();
  }

  private async load(): Promise<void> {
    this.versions = await this.plugin.listNoteVersions(this.noteId);
    this.renderList();
    this.select(-1);
  }

  private snippet(note: { title: string; text: string }): string {
    const line = note.text.split('\n').find((entry) => entry.trim());
    return (line ?? note.title ?? 'Empty note').trim().slice(0, 90) || 'Empty note';
  }

  private renderList(): void {
    this.listHost.empty();
    const current = this.currentNote;
    const addEntry = (
      label: string,
      time: number,
      note: { title: string; text: string },
      active: boolean,
      onClick: () => void,
      onDelete?: () => void,
    ) => {
      const row = this.listHost.createDiv({
        cls: `mb-history-entry ${active ? 'is-active' : ''}`,
      });
      const main = row.createEl('button', {
        cls: 'mb-history-entry-main',
        attr: { type: 'button' },
      });
      const top = main.createSpan({ cls: 'mb-history-entry-top' });
      top.createSpan({ cls: 'mb-history-entry-label', text: label });
      top.createSpan({
        cls: 'mb-history-entry-time',
        text: time ? friendlyDate(new Date(time).toISOString()) : '',
      });
      main.createSpan({ cls: 'mb-history-entry-snippet', text: this.snippet(note) });
      main.addEventListener('click', onClick);
      if (onDelete) {
        const del = row.createEl('button', {
          cls: 'mb-history-entry-delete',
          attr: {
            type: 'button',
            'aria-label': t('history.deleteThis'),
            title: 'Delete this version',
          },
        });
        setIcon(del, 'trash-2');
        del.addEventListener('click', (event) => {
          event.stopPropagation();
          onDelete();
        });
      }
    };

    if (current) {
      addEntry('Current version', current.updatedAt, current, this.selectedIndex === -1, () =>
        this.select(-1),
      );
    }
    this.versions.forEach((version, index) => {
      addEntry(
        'Version',
        version.savedAt,
        version.note,
        this.selectedIndex === index,
        () => this.select(index),
        () => this.confirmDeleteVersion(index),
      );
    });
    if (this.versions.length) {
      const clear = this.listHost.createEl('button', {
        cls: 'mb-history-clear',
        text: `Delete all ${this.versions.length} version${this.versions.length === 1 ? '' : 's'}`,
        attr: { type: 'button' },
      });
      clear.addEventListener('click', () => this.confirmClearVersions());
    }
    if (!current && !this.versions.length) {
      this.listHost.createDiv({
        cls: 'mb-muted-help',
        text: t('history.noneSaved'),
      });
    } else if (!this.versions.length) {
      this.listHost.createDiv({
        cls: 'mb-muted-help',
        text: t('history.nonePrevious'),
      });
    }
  }

  private select(index: number): void {
    this.selectedIndex = index;
    this.renderList();
    void this.renderPreview();
  }

  private async renderPreview(): Promise<void> {
    const note = this.selectedNote();
    this.previewHost.empty();
    this.restoreButton.disabled = this.selectedIndex < 0 || !note;
    this.downloadButton.disabled = !note;
    if (!note) {
      this.previewHost.createDiv({
        cls: 'mb-muted-help',
        text: t('history.nothingToPreview'),
      });
      return;
    }

    const meta = this.previewHost.createDiv({ cls: 'mb-history-meta' });
    const dot = meta.createSpan({ cls: 'mb-history-color-dot' });
    dot.style.background = HISTORY_COLOR_DOTS[note.color] ?? HISTORY_COLOR_DOTS.default;
    meta.createSpan({
      cls: 'mb-history-meta-item',
      text: this.selectedIndex < 0 ? 'Current' : fullDate(new Date(note.updatedAt).toISOString()),
    });
    if (note.pinned) meta.createSpan({ cls: 'mb-history-meta-item', text: t('board.groupPinned') });
    if (note.archived)
      meta.createSpan({ cls: 'mb-history-meta-item', text: t('card.archivedChip') });
    if (note.checklist.length) {
      const done = note.checklist.filter((item) => item.checked).length;
      meta.createSpan({
        cls: 'mb-history-meta-item',
        text: `${done}/${note.checklist.length} checklist items done`,
      });
    }
    for (const label of note.labels) {
      meta.createSpan({ cls: 'mb-history-label-chip', text: label });
    }

    if (note.title.trim()) {
      this.previewHost.createEl('h4', { cls: 'mb-history-title', text: note.title });
    }
    const rendered = this.previewHost.createDiv({ cls: 'mb-history-rendered markdown-rendered' });
    if (note.text.trim()) {
      await MarkdownRenderer.render(this.app, note.text, rendered, '', this.component);
      prettifyRenderedLinks(rendered);
    } else {
      rendered.createDiv({ cls: 'mb-muted-help', text: t('history.noTextInVersion') });
    }
    if (note.checklist.length) {
      const list = this.previewHost.createDiv({ cls: 'mb-history-checklist' });
      for (const item of note.checklist) {
        const row = list.createDiv({
          cls: `mb-history-check-row ${item.checked ? 'is-checked' : ''}`,
        });
        const box = row.createEl('input', { attr: { type: 'checkbox', disabled: 'true' } });
        box.checked = item.checked;
        row.createSpan({ text: item.text || ' ', cls: 'mb-history-check-text' });
      }
    }
    if (note.attachments.length) {
      this.previewHost.createDiv({
        cls: 'mb-history-attachments',
        text: `Attachments: ${note.attachments.map((item) => item.name).join(', ')}`,
      });
    }
  }

  private confirmDeleteVersion(index: number): void {
    const version = this.versions[index];
    if (!version) return;
    new ConfirmModal(
      this.app,
      'Delete this version?',
      `The snapshot from ${fullDate(new Date(version.savedAt).toISOString())} will be ` +
        `permanently ` +
        `deleted. The current note is not affected.`,
      async () => {
        await this.plugin.deleteNoteVersion(this.noteId, version.path);
        await this.load();
      },
    ).open();
  }

  private confirmClearVersions(): void {
    new ConfirmModal(
      this.app,
      'Delete all versions?',
      `All ${this.versions.length} saved snapshots of this note will be permanently deleted. The ` +
        `current note is not affected.`,
      async () => {
        await this.plugin.clearNoteVersions(this.noteId);
        await this.load();
      },
      'Delete all',
    ).open();
  }

  private confirmRestore(): void {
    const note = this.selectedNote();
    const version = this.versions[this.selectedIndex];
    if (!note || !version || this.selectedIndex < 0) return;
    new ConfirmModal(
      this.app,
      'Restore this version?',
      `The note will return to how it looked on ` +
        `${fullDate(new Date(version.savedAt).toISOString())}. The current contents will be kept ` +
        `as ` +
        `a version too, so this can be undone.`,
      async () => {
        const ok = await this.plugin.restoreNoteVersion(this.noteId, version.path);
        if (ok) this.close();
      },
      'Restore',
    ).open();
  }

  private async downloadSelected(): Promise<void> {
    const note = this.selectedNote();
    if (!note) return;
    const stem = (note.title.trim() || 'note').replace(/[\\/:*?"<>|]/g, '-').slice(0, 60);
    const stamp = new Date(note.updatedAt).toISOString().slice(0, 19).replace(/[:T]/g, '-');
    await this.plugin.exportTextFile(
      `${stem}-version-${stamp}.md`,
      this.plugin.store.serialize(note),
    );
  }
}

// -----------------------------------------------------------------------------
// Full-screen image viewer
// -----------------------------------------------------------------------------

/** One image shown by the full-screen image viewer. */
export interface ViewerImage {
  src: string;
  name: string;
}

/**
 * Immersive image viewer: opens full-viewport, click the image to zoom
 * (drag to pan while zoomed, wheel to zoom), arrow keys/buttons step
 * through the note's other images, and Esc / the close button returns
 * to wherever you were.
 */
export class ImageViewerModal extends Modal {
  private readonly images: ViewerImage[];
  private index: number;
  private scale = 1;
  private panX = 0;
  private panY = 0;
  private dragStart: { x: number; y: number; panX: number; panY: number } | null = null;
  private suppressClick = false;
  private stageEl!: HTMLElement;
  private imageEl!: HTMLImageElement;
  private counterEl!: HTMLElement;
  private nameEl!: HTMLElement;
  private keyHandler: ((event: KeyboardEvent) => void) | null = null;

  constructor(app: App, images: ViewerImage[], startIndex = 0) {
    super(app);
    this.images = images;
    this.index = Math.max(0, Math.min(images.length - 1, startIndex || 0));
  }

  override onOpen(): void {
    this.modalEl.addClass('mb-image-viewer-modal');
    this.contentEl.empty();
    this.contentEl.setAttr('lang', getLocale());
    this.contentEl.setAttr('dir', getLocale() === 'ar' ? 'rtl' : 'ltr');
    const root = this.contentEl.createDiv({ cls: 'mb-image-viewer is-zoomed-off' });

    const stage = root.createDiv({ cls: 'mb-image-viewer-stage' });
    this.stageEl = stage;
    this.imageEl = stage.createEl('img', {
      cls: 'mb-image-viewer-img',
      attr: { alt: this.images[this.index]?.name ?? 'Image', draggable: 'false' },
    });

    const top = root.createDiv({ cls: 'mb-image-viewer-top' });
    const meta = top.createDiv({ cls: 'mb-image-viewer-meta' });
    this.counterEl = meta.createSpan({ cls: 'mb-image-viewer-counter' });
    this.nameEl = meta.createSpan({ cls: 'mb-image-viewer-name' });
    const close = top.createEl('button', {
      cls: 'mb-image-viewer-close',
      attr: { type: 'button', 'aria-label': t('viewer.close'), title: t('viewer.closeTitle') },
    });
    setIcon(close, 'x');
    close.addEventListener('click', () => this.close());

    if (this.images.length > 1) {
      const prev = root.createEl('button', {
        cls: 'mb-image-viewer-nav is-prev',
        attr: {
          type: 'button',
          'aria-label': t('viewer.previousImage'),
          title: t('viewer.previousImage'),
        },
      });
      setIcon(prev, 'chevron-left');
      prev.addEventListener('click', () => this.navigate(-1));
      const next = root.createEl('button', {
        cls: 'mb-image-viewer-nav is-next',
        attr: { type: 'button', 'aria-label': t('viewer.nextImage'), title: t('viewer.nextImage') },
      });
      setIcon(next, 'chevron-right');
      next.addEventListener('click', () => this.navigate(1));
    }

    stage.addEventListener('pointerdown', (event) => {
      if (this.scale <= 1) return;
      this.dragStart = { x: event.clientX, y: event.clientY, panX: this.panX, panY: this.panY };
      stage.addClass('is-panning');
      stage.setPointerCapture?.(event.pointerId);
    });
    stage.addEventListener('pointermove', (event) => {
      if (!this.dragStart) return;
      const dx = event.clientX - this.dragStart.x;
      const dy = event.clientY - this.dragStart.y;
      if (Math.abs(dx) + Math.abs(dy) > 4) this.suppressClick = true;
      this.panX = this.dragStart.panX + dx;
      this.panY = this.dragStart.panY + dy;
      this.applyTransform();
    });
    const endDrag = () => {
      if (!this.dragStart) return;
      this.dragStart = null;
      this.stageEl.removeClass('is-panning');
    };
    stage.addEventListener('pointerup', endDrag);
    stage.addEventListener('pointercancel', endDrag);
    stage.addEventListener('click', () => {
      if (this.suppressClick) {
        this.suppressClick = false;
        return;
      }
      this.toggleZoom();
    });
    stage.addEventListener(
      'wheel',
      (event) => {
        event.preventDefault();
        const factor = event.deltaY < 0 ? 1.18 : 0.85;
        this.setScale(this.scale * factor);
      },
      { passive: false },
    );

    this.keyHandler = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        this.close();
      } else if (event.key === 'ArrowLeft') {
        this.navigate(-1);
      } else if (event.key === 'ArrowRight') {
        this.navigate(1);
      }
    };
    document.addEventListener('keydown', this.keyHandler, true);

    this.update();
  }

  override onClose(): void {
    if (this.keyHandler) {
      document.removeEventListener('keydown', this.keyHandler, true);
      this.keyHandler = null;
    }
    this.contentEl.empty();
    this.contentEl.setAttr('lang', getLocale());
    this.contentEl.setAttr('dir', getLocale() === 'ar' ? 'rtl' : 'ltr');
  }

  private navigate(direction: number): void {
    if (this.images.length < 2) return;
    this.index = (this.index + direction + this.images.length) % this.images.length;
    this.resetTransform();
    this.update();
  }

  private resetTransform(): void {
    this.scale = 1;
    this.panX = 0;
    this.panY = 0;
  }

  private setScale(value: number): void {
    this.scale = Math.max(1, Math.min(4, value));
    if (this.scale === 1) {
      this.panX = 0;
      this.panY = 0;
    }
    this.applyTransform();
  }

  private toggleZoom(): void {
    this.setScale(this.scale > 1 ? 1 : 2.5);
  }

  private applyTransform(): void {
    if (!this.imageEl) return;
    this.imageEl.style.transform = `translate(${this.panX}px, ${this.panY}px) scale(${this.scale})`;
    this.stageEl.parentElement?.toggleClass('is-zoomed', this.scale > 1);
    this.stageEl.toggleClass('is-zoomed', this.scale > 1);
  }

  private update(): void {
    const image = this.images[this.index];
    if (!image) return;
    this.imageEl.src = image.src;
    this.imageEl.alt = image.name;
    this.applyTransform();
    this.counterEl.setText(
      this.images.length > 1 ? `${this.index + 1} / ${this.images.length}` : '',
    );
    this.nameEl.setText(image.name);
  }
}

// -----------------------------------------------------------------------------
// Quick view (Shift+hover / Shift+Enter) — read-only full-content preview
// -----------------------------------------------------------------------------

/** Read-only modal previewing a note's full rendered content. */
export class QuickViewModal extends Modal {
  private readonly plugin: MyBoardPlugin;
  private readonly noteId: string;
  private readonly component = new Component();
  private renderedEl: HTMLElement | null = null;
  private sourceEl: HTMLElement | null = null;
  private rawVisible = false;

  constructor(app: App, plugin: MyBoardPlugin, noteId: string) {
    super(app);
    this.plugin = plugin;
    this.noteId = noteId;
  }

  override onOpen(): void {
    this.modalEl.addClass('mb-quickview-modal');
    this.component.load();
    this.contentEl.empty();
    this.contentEl.setAttr('lang', getLocale());
    this.contentEl.setAttr('dir', getLocale() === 'ar' ? 'rtl' : 'ltr');
    const note = this.plugin.noteById(this.noteId);
    const scroll = this.contentEl.createDiv({ cls: 'mb-quickview-scroll' });
    if (!note) {
      scroll.createDiv({ cls: 'mb-muted-help', text: t('quickview.noLongerExists') });
    } else {
      this.renderNote(scroll, note);
    }
    const actions = this.contentEl.createDiv({ cls: 'mb-quickview-actions' });
    if (note) {
      const toggle = actions.createEl('button', {
        cls: 'mb-text-button',
        text: t('quickview.rawSource'),
        attr: { type: 'button', 'aria-pressed': 'false' },
      });
      toggle.addEventListener('click', () => {
        this.setRawVisible(!this.rawVisible);
        toggle.textContent = this.rawVisible ? 'Live preview' : 'Raw source';
        toggle.setAttribute('aria-pressed', String(this.rawVisible));
      });
    }
    const close = actions.createEl('button', {
      cls: 'mb-text-button',
      text: t('common.close'),
      attr: { type: 'button' },
    });
    close.addEventListener('click', () => this.close());
    if (note) {
      const edit = actions.createEl('button', {
        cls: 'mb-primary-button',
        text: t('quickview.openInEditor'),
        attr: { type: 'button' },
      });
      edit.addEventListener('click', () => {
        const current = this.plugin.noteById(this.noteId);
        this.close();
        if (current) this.plugin.openEditor(cloneNote(current));
      });
    }
  }

  override onClose(): void {
    this.component.unload();
    this.contentEl.empty();
    this.contentEl.setAttr('lang', getLocale());
    this.contentEl.setAttr('dir', getLocale() === 'ar' ? 'rtl' : 'ltr');
  }

  private renderNote(
    scroll: HTMLElement,
    note: NonNullable<ReturnType<typeof this.getNote>>,
  ): void {
    const resolvedImages = note.attachments.flatMap((item) => {
      if (!item.mime.startsWith('image/')) return [];
      const file = this.app.vault.getAbstractFileByPath(item.path);
      return file instanceof TFile ? [{ item, file }] : [];
    });
    if (resolvedImages.length) {
      const strip = scroll.createDiv({
        cls: resolvedImages.length === 1 ? 'mb-quickview-images is-single' : 'mb-quickview-images',
      });
      const viewerImages = resolvedImages.map(({ item, file }) => ({
        src: this.app.vault.getResourcePath(file),
        name: item.name,
      }));
      resolvedImages.forEach(({ item }, index) => {
        const img = strip.createEl('img', {
          cls: 'mb-quickview-img',
          attr: { src: viewerImages[index].src, alt: item.name, loading: 'lazy' },
        });
        img.addEventListener('click', () => {
          new ImageViewerModal(this.app, viewerImages, index).open();
        });
      });
    }

    scroll.createEl('h2', {
      cls: 'mb-quickview-title',
      text: note.title || t('common.untitled'),
    });

    const meta = scroll.createDiv({ cls: 'mb-history-meta' });
    const dot = meta.createSpan({ cls: 'mb-history-color-dot' });
    dot.style.background = HISTORY_COLOR_DOTS[note.color] ?? HISTORY_COLOR_DOTS.default;
    meta.createSpan({
      cls: 'mb-history-meta-item',
      text: t('quickview.updated', { when: friendlyDate(new Date(note.updatedAt).toISOString()) }),
    });
    if (note.pinned) meta.createSpan({ cls: 'mb-history-meta-item', text: t('board.groupPinned') });
    if (note.archived)
      meta.createSpan({ cls: 'mb-history-meta-item', text: t('card.archivedChip') });
    if (note.reminderAt) {
      meta.createSpan({
        cls: 'mb-history-meta-item',
        text: t('quickview.reminderAt', { when: friendlyDate(note.reminderAt) }),
      });
    }
    for (const label of note.labels) {
      meta.createSpan({ cls: 'mb-history-label-chip', text: label });
    }

    void (async () => {
      const rendered = scroll.createDiv({ cls: 'mb-quickview-rendered markdown-rendered' });
      if (note.text.trim()) {
        await MarkdownRenderer.render(this.app, note.text, rendered, '', this.component);
        prettifyRenderedLinks(rendered);
      } else {
        rendered.createDiv({ cls: 'mb-muted-help', text: t('quickview.noText') });
      }
      const source = scroll.createDiv({ cls: 'mb-quickview-source', text: note.text });
      this.renderedEl = rendered;
      this.sourceEl = source;
      this.setRawVisible(this.rawVisible);
      if (note.checklist.length) {
        const list = scroll.createDiv({ cls: 'mb-history-checklist' });
        for (const item of note.checklist) {
          const row = list.createDiv({
            cls: `mb-history-check-row ${item.checked ? 'is-checked' : ''}`,
          });
          const box = row.createEl('input', { attr: { type: 'checkbox', disabled: 'true' } });
          box.checked = item.checked;
          row.createSpan({ text: item.text || ' ', cls: 'mb-history-check-text' });
        }
      }
      const otherAttachments = note.attachments.filter(
        (item) => !resolvedImages.some((entry) => entry.item === item),
      );
      if (otherAttachments.length) {
        scroll.createDiv({
          cls: 'mb-history-attachments',
          text: `Attachments: ${otherAttachments.map((item) => item.name).join(', ')}`,
        });
      }
    })();
  }

  private getNote() {
    return this.plugin.noteById(this.noteId) ?? null;
  }

  private setRawVisible(raw: boolean): void {
    this.rawVisible = raw;
    this.renderedEl?.toggleClass('is-hidden', raw);
    this.sourceEl?.toggleClass('is-hidden', !raw);
  }
}

// -----------------------------------------------------------------------------
// Focus queue, smart capture, templates, automation rules
// -----------------------------------------------------------------------------

/** Ranked next-actions list with the reason each note earned its place. */
export class FocusQueueModal extends Modal {
  private readonly scores: FocusScore[];
  private readonly onOpenNote: (noteId: string) => void;

  constructor(app: App, scores: FocusScore[], onOpenNote: (noteId: string) => void) {
    super(app);
    this.scores = scores;
    this.onOpenNote = onOpenNote;
  }

  override onOpen(): void {
    this.modalEl.addClass('mb-small-modal');
    this.contentEl.empty();
    this.contentEl.setAttr('lang', getLocale());
    this.contentEl.setAttr('dir', getLocale() === 'ar' ? 'rtl' : 'ltr');
    const heading = this.contentEl.createEl('h3', { cls: 'mb-focus-heading' });
    setIcon(heading.createSpan({ cls: 'mb-focus-heading-icon' }), 'crosshair');
    heading.createSpan({ text: t('focus.title') });
    if (!this.scores.length) {
      this.contentEl.createDiv({ cls: 'mb-muted-help', text: t('focus.empty') });
      return;
    }
    const list = this.contentEl.createDiv({ cls: 'mb-focus-list' });
    for (const entry of this.scores) {
      const row = list.createDiv({ cls: 'mb-focus-row' });
      const main = row.createDiv({ cls: 'mb-focus-main' });
      const open = main.createEl('button', {
        cls: 'mb-focus-open',
        text: entry.note.title.trim() || t('focus.untitled'),
        attr: { type: 'button' },
      });
      open.addEventListener('click', () => {
        const id = entry.note.id;
        this.close();
        this.onOpenNote(id);
      });
      const meta = main.createDiv({ cls: 'mb-focus-meta' });
      if (entry.note.reminderAt) {
        meta.createSpan({ text: friendlyDate(entry.note.reminderAt), cls: 'mb-focus-due' });
      }
      meta.createSpan({ text: relativeAge(entry.note.updatedAt), cls: 'mb-focus-age' });
      const chips = main.createDiv({ cls: 'mb-focus-chips' });
      for (const reason of entry.reasons) {
        chips.createSpan({ cls: 'mb-focus-chip', text: t(`focus.reason.${reason}`) });
      }
      row.createSpan({ cls: 'mb-focus-score', text: String(entry.score) });
    }
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}

/** One-line natural capture parsed into a structured note on submit. */
export class SmartCaptureModal extends Modal {
  private readonly onSubmit: (raw: string) => void;

  constructor(app: App, onSubmit: (raw: string) => void) {
    super(app);
    this.onSubmit = onSubmit;
  }

  override onOpen(): void {
    this.modalEl.addClass('mb-small-modal');
    this.contentEl.empty();
    this.contentEl.setAttr('lang', getLocale());
    this.contentEl.setAttr('dir', getLocale() === 'ar' ? 'rtl' : 'ltr');
    this.contentEl.createEl('h3', { text: t('capture.title') });
    const input = this.contentEl.createEl('textarea', {
      cls: 'mb-capture-input',
      attr: {
        rows: '4',
        placeholder: t('capture.placeholder'),
        'aria-label': t('capture.title'),
      },
    });
    this.contentEl.createDiv({ cls: 'mb-muted-help', text: t('capture.hint') });
    const actions = this.contentEl.createDiv({ cls: 'mb-modal-actions' });
    const cancel = actions.createEl('button', {
      cls: 'mb-secondary-button',
      text: t('common.cancel'),
    });
    cancel.type = 'button';
    cancel.addEventListener('click', () => this.close());
    const create = actions.createEl('button', {
      cls: 'mb-primary-button',
      text: t('capture.create'),
    });
    create.type = 'button';
    const submit = () => {
      const value = input.value.trim();
      if (!value) return;
      this.close();
      this.onSubmit(value);
    };
    create.addEventListener('click', submit);
    input.addEventListener('keydown', (event) => {
      if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
        event.preventDefault();
        submit();
      }
    });
    window.setTimeout(() => input.focus(), 50);
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}

/** One template choice written as a small button row per vault template. */
export interface TemplateChoice {
  path: string;
  title: string;
}

/** Picks a vault template to create a note from. */
export class TemplatePickerModal extends Modal {
  private readonly templates: TemplateChoice[];
  private readonly onPick: (path: string) => void;

  constructor(app: App, templates: TemplateChoice[], onPick: (path: string) => void) {
    super(app);
    this.templates = templates;
    this.onPick = onPick;
  }

  override onOpen(): void {
    this.modalEl.addClass('mb-small-modal');
    this.contentEl.empty();
    this.contentEl.setAttr('lang', getLocale());
    this.contentEl.setAttr('dir', getLocale() === 'ar' ? 'rtl' : 'ltr');
    this.contentEl.createEl('h3', { text: t('template.title') });
    this.contentEl.createDiv({ cls: 'mb-muted-help', text: t('template.desc') });
    if (!this.templates.length) {
      this.contentEl.createDiv({ cls: 'mb-muted-help', text: t('template.empty') });
      return;
    }
    const list = this.contentEl.createDiv({ cls: 'mb-template-list' });
    for (const template of this.templates) {
      const row = list.createEl('button', {
        cls: 'mb-template-row',
        attr: { type: 'button' },
      });
      row.createSpan({ text: template.title, cls: 'mb-template-name' });
      row.createSpan({ text: template.path, cls: 'mb-template-path' });
      row.addEventListener('click', () => {
        const path = template.path;
        this.close();
        this.onPick(path);
      });
    }
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}

/** Creates or edits one automation rule (condition → action). */
export class AutomationRuleModal extends Modal {
  private readonly existing: AutomationRule | null;
  private readonly onSave: (rule: AutomationRule) => void;

  constructor(app: App, existing: AutomationRule | null, onSave: (rule: AutomationRule) => void) {
    super(app);
    this.existing = existing;
    this.onSave = onSave;
  }

  override onOpen(): void {
    this.modalEl.addClass('mb-small-modal');
    this.contentEl.empty();
    this.contentEl.setAttr('lang', getLocale());
    this.contentEl.setAttr('dir', getLocale() === 'ar' ? 'rtl' : 'ltr');
    this.contentEl.createEl('h3', { text: t('automation.title') });

    const field = (labelKey: string): HTMLInputElement => {
      this.contentEl.createDiv({ cls: 'mb-form-label', text: t(labelKey) });
      return this.contentEl.createEl('input', { cls: 'mb-form-input', attr: { type: 'text' } });
    };

    const nameInput = field('automation.name');
    nameInput.value = this.existing?.name ?? '';

    this.contentEl.createDiv({ cls: 'mb-form-label', text: t('automation.condition') });
    const conditionSelect = this.contentEl.createEl('select', { cls: 'mb-form-input' });
    for (const kind of AUTOMATION_CONDITIONS) {
      const option = conditionSelect.createEl('option', {
        attr: { value: kind },
        text: t(`automation.condition.${kind}`),
      });
      if (kind === this.existing?.conditionType) option.selected = true;
    }
    const conditionValue = field('automation.value');
    conditionValue.value = this.existing?.conditionValue ?? '';

    this.contentEl.createDiv({ cls: 'mb-form-label', text: t('automation.action') });
    const actionSelect = this.contentEl.createEl('select', { cls: 'mb-form-input' });
    for (const kind of AUTOMATION_ACTIONS) {
      const option = actionSelect.createEl('option', {
        attr: { value: kind },
        text: t(`automation.action.${kind}`),
      });
      if (kind === this.existing?.actionType) option.selected = true;
    }
    const actionValue = field('automation.actionValue');
    actionValue.value = this.existing?.actionValue ?? '';

    const enabledRow = this.contentEl.createEl('label', { cls: 'mb-form-check' });
    const enabled = enabledRow.createEl('input', { attr: { type: 'checkbox' } });
    enabled.checked = this.existing?.enabled ?? true;
    enabledRow.createSpan({ text: t('automation.enabled') });

    const actions = this.contentEl.createDiv({ cls: 'mb-modal-actions' });
    const cancel = actions.createEl('button', {
      cls: 'mb-secondary-button',
      text: t('common.cancel'),
    });
    cancel.type = 'button';
    cancel.addEventListener('click', () => this.close());
    const save = actions.createEl('button', {
      cls: 'mb-primary-button',
      text: t('automation.save'),
    });
    save.type = 'button';
    save.addEventListener('click', () => {
      const rule: AutomationRule = {
        id: this.existing?.id ?? makeId(),
        name: nameInput.value.trim() || t('automation.untitled'),
        enabled: enabled.checked,
        conditionType: conditionSelect.value as AutomationRule['conditionType'],
        conditionValue: conditionValue.value.trim(),
        actionType: actionSelect.value as AutomationRule['actionType'],
        actionValue: actionValue.value.trim(),
      };
      this.close();
      this.onSave(rule);
    });
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}

// -----------------------------------------------------------------------------
// Private-area PIN gate
// -----------------------------------------------------------------------------

/**
 * PIN prompt for the private vault. In setup mode the entered PIN (after
 * confirmation) resolves the run; in unlock mode the entered PIN is
 * verified through the hook and resolves only on success.
 */
export class PrivatePinModal extends Modal {
  private readonly mode: 'setup' | 'unlock';
  private readonly verifyHook?: (pin: string) => Promise<boolean>;
  private resolver: ((pin: string | null) => void) | null = null;
  private settled = false;

  constructor(
    app: App,
    mode: 'setup' | 'unlock',
    hooks?: {
      verify?: (pin: string) => Promise<boolean>;
    },
  ) {
    super(app);
    this.mode = mode;
    this.verifyHook = hooks?.verify;
  }

  /** Opens the modal and resolves with the accepted PIN, or null on cancel. */
  run(): Promise<string | null> {
    return new Promise((resolve) => {
      this.resolver = resolve;
      this.open();
    });
  }

  private finish(pin: string | null): void {
    if (this.settled) return;
    this.settled = true;
    const resolve = this.resolver;
    this.resolver = null;
    resolve?.(pin);
  }

  override onOpen(): void {
    this.modalEl.addClass('mb-small-modal');
    this.contentEl.empty();
    this.contentEl.setAttr('lang', getLocale());
    this.contentEl.setAttr('dir', getLocale() === 'ar' ? 'rtl' : 'ltr');
    const heading = this.contentEl.createEl('h3', { cls: 'mb-focus-heading' });
    setIcon(heading.createSpan({ cls: 'mb-focus-heading-icon' }), 'lock');
    heading.createSpan({
      text: this.mode === 'setup' ? t('private.setupTitle') : t('private.unlockTitle'),
    });
    const securityDescription = this.contentEl.createDiv({
      cls: 'mb-muted-help mb-security-notice',
      text: t('private.lockedDesc'),
    });
    securityDescription.id = 'mb-private-pin-security-description';
    const error = this.contentEl.createDiv({ cls: 'mb-pin-error is-hidden' });
    error.id = 'mb-private-pin-error';
    error.setAttribute('role', 'alert');
    error.setAttribute('aria-live', 'assertive');
    const showError = (key: string): void => {
      error.setText(t(key));
      error.classList.remove('is-hidden');
    };

    const pinInput = this.contentEl.createEl('input', {
      cls: 'mb-form-input',
      attr: {
        type: 'password',
        autocomplete: this.mode === 'setup' ? 'new-password' : 'current-password',
        minlength: '8',
        'aria-label': t('private.pinLabel'),
        'aria-describedby': 'mb-private-pin-security-description mb-private-pin-error',
        placeholder: t('private.pinLabel'),
      },
    });
    let confirmInput: HTMLInputElement | null = null;
    if (this.mode === 'setup') {
      this.contentEl.createDiv({ cls: 'mb-form-label', text: t('private.confirmLabel') });
      confirmInput = this.contentEl.createEl('input', {
        cls: 'mb-form-input',
        attr: {
          type: 'password',
          autocomplete: 'new-password',
          minlength: '8',
          'aria-label': t('private.confirmLabel'),
          placeholder: t('private.confirmLabel'),
        },
      });
    }

    const actions = this.contentEl.createDiv({ cls: 'mb-modal-actions' });
    const cancel = actions.createEl('button', {
      cls: 'mb-secondary-button',
      text: t('common.cancel'),
    });
    cancel.type = 'button';
    cancel.addEventListener('click', () => this.close());
    const submitButton = actions.createEl('button', {
      cls: 'mb-primary-button',
      text: this.mode === 'setup' ? t('private.pinSet') : t('private.unlock'),
    });
    submitButton.type = 'button';
    const submit = (): void => {
      void (async () => {
        const pin = pinInput.value;
        if (this.mode === 'setup') {
          if (pin.length < 8) {
            showError('private.pinTooShort');
            return;
          }
          if (confirmInput && pin !== confirmInput.value) {
            showError('private.pinMismatch');
            return;
          }
          this.finish(pin);
          this.close();
          return;
        }
        const ok = this.verifyHook ? await this.verifyHook(pin) : false;
        if (ok) {
          this.finish(pin);
          this.close();
        } else {
          showError('private.wrongPin');
          pinInput.value = '';
          pinInput.focus();
        }
      })();
    };
    submitButton.addEventListener('click', submit);
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Enter') {
        event.preventDefault();
        submit();
      }
    };
    pinInput.addEventListener('keydown', onKey);
    confirmInput?.addEventListener('keydown', onKey);
    window.setTimeout(() => pinInput.focus(), 50);
  }

  override onClose(): void {
    this.finish(null);
    this.contentEl.empty();
  }
}

// -----------------------------------------------------------------------------
// Keyboard shortcuts help
// -----------------------------------------------------------------------------

/** Lists the board's keyboard shortcuts (opened with "?"). */
export class ShortcutsModal extends Modal {
  override onOpen(): void {
    this.modalEl.addClass('mb-small-modal');
    this.contentEl.empty();
    this.contentEl.setAttr('lang', getLocale());
    const heading = this.contentEl.createEl('h3', { cls: 'mb-focus-heading' });
    setIcon(heading.createSpan({ cls: 'mb-focus-heading-icon' }), 'keyboard');
    heading.createSpan({ text: t('board.shortcuts.title') });
    this.contentEl.createDiv({ cls: 'mb-muted-help', text: t('board.shortcuts.hint') });
    const rows: Array<[string, string]> = [
      ['board.shortcuts.rowSelectAll', ''],
      ['board.shortcuts.rowSearch', ''],
      ['board.shortcuts.rowNewNote', ''],
      ['board.shortcuts.rowNewChecklist', ''],
      ['board.shortcuts.rowOpen', ''],
      ['board.shortcuts.rowNavigate', ''],
      ['board.shortcuts.rowReorder', ''],
      ['board.shortcuts.rowPin', ''],
      ['board.shortcuts.rowArchive', ''],
      ['board.shortcuts.rowTrashFocused', ''],
      ['board.shortcuts.rowTrashSelected', ''],
      ['board.shortcuts.rowClear', ''],
      ['board.shortcuts.rowLayout', ''],
      ['board.shortcuts.rowHelp', ''],
    ];
    const list = this.contentEl.createDiv({ cls: 'mb-shortcuts-list' });
    for (const [key] of rows) {
      const value = t(key);
      const pipe = value.indexOf('|');
      const row = list.createDiv({ cls: 'mb-shortcut-row' });
      row.createSpan({
        cls: 'mb-shortcut-keys',
        text: pipe === -1 ? value : value.slice(0, pipe),
      });
      row.createSpan({
        cls: 'mb-shortcut-desc',
        text: pipe === -1 ? '' : value.slice(pipe + 1),
      });
    }
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}

// -----------------------------------------------------------------------------
// Shared helper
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
