import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';

import { createZipBytes } from '../src/tables';

const require = createRequire(import.meta.url);

async function waitForStorageInitialization(plugin: {
  storageInitializationFinished: boolean;
}): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!plugin.storageInitializationFinished && Date.now() < deadline) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  assert.equal(plugin.storageInitializationFinished, true, 'deferred Markdown scan should settle');
}

/** Loads the real bundle plugin against a fresh mock vault with seeded JSON notes. */
async function loadPluginWithNotes(notes: Array<Record<string, unknown>>) {
  const { obsidian, makeVault, registry } = installObsidianMock();
  const Module = require('node:module');
  const originalLoad = Module._load;
  Module._load = function (request: string, parent: any, isMain: boolean) {
    if (request === 'obsidian') return obsidian;
    return originalLoad.call(this, request, parent, isMain);
  };
  (globalThis as any).window = {
    setTimeout: (callback: () => void, delay = 0) =>
      delay > 0 ? 0 : (globalThis.setTimeout(callback, delay) as any as number),
    clearTimeout: (timer: number) => globalThis.clearTimeout(timer),
    setInterval: () => 1,
    clearInterval: () => undefined,
    requestAnimationFrame: () => 0,
  };
  (globalThis as any).HTMLElement = class HTMLElement {};
  const module = require('../main.js');
  const PluginClass = module.default ?? module;
  const vault = makeVault();
  const app = {
    workspace: {
      getLeavesOfType: () => [],
      detachLeavesOfType: () => undefined,
      revealLeaf: async () => undefined,
      getLeaf: () => ({ setViewState: async () => undefined }),
      onLayoutReady: (callback: () => void) => callback(),
      on: () => ({ unsubscribe: () => undefined }),
      activeLeaf: null,
      getMostRecentLeaf: () => null,
    },
    vault,
  };
  const plugin = new PluginClass(app, { id: 'my-board', version: '0.0.10' });
  (plugin as any).stored = { notes, labels: [] };
  await plugin.onload();
  await waitForStorageInitialization(plugin);
  const cleanup = (): void => {
    Module._load = originalLoad;
    delete (globalThis as any).window;
    delete (globalThis as any).HTMLElement;
  };
  return { plugin, vault, registry, app, cleanup };
}

function markdownNoteFile(id: string, title: string, updatedAt = 1700000001000): Uint8Array {
  const text = [
    '---',
    'my-board: 1',
    `id: "${id}"`,
    `title: "${title}"`,
    'created: 1700000000000',
    `updated: ${updatedAt}`,
    'color: default',
    'pinned: false',
    'archived: false',
    'trashed: false',
    'labels:',
    'checklist:',
    'attachments:',
    'reminderRepeat: "none"',
    'sortOrder: -1700000001000',
    '---',
    '',
    `${title} body.`,
    '',
  ].join('\n');
  return new TextEncoder().encode(text);
}

/**
 * This smoke test mirrors the small slice of the Obsidian runtime that
 * onload() touches. It catches import-time crashes and registration mistakes
 * without pretending to replace a real app launch.
 */
function installObsidianMock() {
  class Component {
    load() {}
    unload() {}
    addChild(child: any) {
      return child;
    }
    register() {}
    registerEvent() {}
    registerDomEvent() {}
    registerInterval(id: number) {
      return id;
    }
  }

  class Plugin extends Component {
    app: any;
    manifest: any;
    private stored: any = null;

    constructor(app: any, manifest: any) {
      super();
      this.app = app;
      this.manifest = manifest;
    }

    async loadData() {
      return this.stored;
    }

    async saveData(data: any) {
      this.stored = data;
    }

    addRibbonIcon(_icon: string, _title: string, callback: () => void) {
      const el = fakeEl();
      el.addEventListener('click', callback);
      return el;
    }

    addCommand(command: { id: string; callback: () => void }) {
      registry.commands.set(command.id, command);
      return command;
    }

    addSettingTab(tab: any) {
      registry.settingTab = tab;
    }

    registerView(type: string, factory: any) {
      registry.views.set(type, factory);
    }
  }

  class PluginSettingTab {
    app: any;
    plugin: any;
    containerEl = fakeEl();
    constructor(app: any, plugin: any) {
      this.app = app;
      this.plugin = plugin;
    }
  }

  class ItemView extends Component {
    leaf: any;
    app: any;
    contentEl = fakeEl();
    constructor(leaf: any) {
      super();
      this.leaf = leaf;
      this.app = leaf?.app;
    }
  }

  class Modal extends Component {
    app: any;
    contentEl = fakeEl();
    modalEl = fakeEl();
    constructor(app: any) {
      super();
      this.app = app;
    }
    open() {}
    close() {}
  }

  class SuggestModal extends Modal {
    setPlaceholder() {}
    getSuggestions() {
      return [];
    }
    renderSuggestion() {}
    onChooseSuggestion() {}
  }

  class Notice {
    noticeEl = fakeEl();
    messageEl = this.noticeEl;
    constructor(
      public message: string,
      public duration?: number,
    ) {}
    hide() {}
    setMessage(message: string) {
      this.message = message;
    }
  }

  class Setting {
    constructor(_el: any) {}
    setName() {
      return this;
    }
    setDesc() {
      return this;
    }
    addDropdown() {
      return this;
    }
    addToggle() {
      return this;
    }
    addButton() {
      return this;
    }
  }

  class Menu {
    addItem(_cb: any) {
      return this;
    }
    addSeparator() {}
    showAtMouseEvent() {}
    showAtPosition() {}
  }

  class TFile {
    path: string;
    name: string;
    extension: string;
    parent: { path: string } | null = null;
    stat = { ctime: Date.now(), mtime: Date.now(), size: 0 };
    constructor(path: string) {
      this.path = path;
      this.name = path.split('/').pop() ?? path;
      this.extension = this.name.includes('.') ? this.name.split('.').pop()! : '';
    }
  }

  class TFolder {
    path: string;
    constructor(path: string) {
      this.path = path;
    }
  }

  function makeVault() {
    const files = new Map<string, { file: TFile; content: string }>();
    const folders = new Set<string>();
    return {
      files,
      folders,
      getAbstractFileByPath(path: string) {
        const entry = files.get(path);
        if (entry) return entry.file;
        if (folders.has(path)) return new TFolder(path);
        return null;
      },
      getMarkdownFiles() {
        return [...files.values()]
          .map((entry) => entry.file)
          .filter((file) => file.extension === 'md');
      },
      getFiles() {
        return [...files.values()].map((entry) => entry.file);
      },
      getAllLoadedFiles() {
        return [...files.values()].map((entry) => entry.file);
      },
      async createFolder(path: string) {
        folders.add(path);
      },
      async create(path: string, content: string) {
        const file = new TFile(path);
        file.stat.mtime = Date.now();
        files.set(path, { file, content });
        return file;
      },
      async modify(file: TFile, content: string) {
        const entry = files.get(file.path);
        if (entry) {
          entry.content = content;
          entry.file.stat.mtime = Date.now();
        }
      },
      async cachedRead(file: TFile) {
        return files.get(file.path)?.content ?? '';
      },
      async read(file: TFile) {
        return files.get(file.path)?.content ?? '';
      },
      async delete(file: TFile) {
        files.delete(file.path);
      },
      async rename(file: TFile, next: string) {
        const entry = files.get(file.path);
        if (!entry) return;
        files.delete(file.path);
        file.path = next;
        files.set(next, entry);
      },
      async createBinary(path: string, data: ArrayBuffer) {
        const file = new TFile(path);
        files.set(path, {
          file,
          content: new TextDecoder().decode(new Uint8Array(data)),
        });
        return file;
      },
      adapter: {
        async list(path: string) {
          const prefix = path ? `${path}/` : '';
          const directFiles: string[] = [];
          const childFolders = new Set<string>();
          for (const filePath of files.keys()) {
            if (!filePath.startsWith(prefix)) continue;
            const remainder = filePath.slice(prefix.length);
            const slash = remainder.indexOf('/');
            if (slash < 0) directFiles.push(filePath);
            else childFolders.add(`${prefix}${remainder.slice(0, slash)}`);
          }
          for (const folderPath of folders) {
            if (!folderPath.startsWith(prefix)) continue;
            const remainder = folderPath.slice(prefix.length);
            if (remainder && !remainder.includes('/')) childFolders.add(folderPath);
          }
          return { files: directFiles, folders: [...childFolders] };
        },
        async exists(path: string) {
          return files.has(path) || folders.has(path);
        },
        async read(path: string) {
          return files.get(path)?.content ?? '';
        },
        async write(path: string, content: string) {
          const file = new TFile(path);
          files.set(path, { file, content });
        },
        async rename(oldPath: string, newPath: string) {
          const entry = files.get(oldPath);
          if (!entry) throw new Error(`missing ${oldPath}`);
          files.delete(oldPath);
          files.set(newPath, { file: new TFile(newPath), content: entry.content });
        },
        async remove(path: string) {
          files.delete(path);
        },
        async rmdir(path: string, recursive: boolean) {
          void recursive;
          for (const key of [...files.keys()]) {
            if (key === path || key.startsWith(`${path}/`)) files.delete(key);
          }
          for (const folder of [...folders]) {
            if (folder === path || folder.startsWith(`${path}/`)) folders.delete(folder);
          }
        },
        async stat(path: string) {
          const entry = files.get(path);
          return entry ? { mtime: entry.file.stat.mtime, size: entry.content.length } : null;
        },
      },
      on: () => ({ unsubscribe: () => undefined }),
    };
  }

  const registry = {
    commands: new Map<string, unknown>(),
    views: new Map<string, unknown>(),
    settingTab: null as any,
  };

  return {
    registry,
    makeVault,
    obsidian: {
      Plugin,
      PluginSettingTab,
      ItemView,
      Modal,
      SuggestModal,
      Component,
      Notice,
      Setting,
      Menu,
      TFile,
      TFolder,
      Platform: { isMobile: false },
      MarkdownRenderer: { render: async () => undefined },
      setIcon: () => undefined,
      addIcon: () => undefined,
      normalizePath: (path: string) =>
        path
          .replace(/\\/g, '/')
          .replace(/\/+/g, '/')
          .replace(/^\/|\/$/g, ''),
      requestUrl: async () => ({ status: 200, json: {} }),
      // Real YAML parser: the bundle must load notes written as ordinary
      // Obsidian YAML frontmatter, not only JSON-shaped text.
      parseYaml: (yaml: string) => require('yaml').parse(yaml),
      stringifyYaml: (value: any) => require('yaml').stringify(value),
    },
  };
}

function fakeEl(): any {
  const el: any = {
    children: [] as any[],
    classList: {
      add() {},
      remove() {},
      toggle() {},
      contains() {
        return false;
      },
    },
    dataset: {},
    style: {},
    setText() {},
    getText() {
      return '';
    },
    empty() {},
    createDiv() {
      return fakeEl();
    },
    createEl() {
      return fakeEl();
    },
    createSpan() {
      return fakeEl();
    },
    addClass() {},
    removeClass() {},
    toggleClass() {},
    setAttr() {},
    setAttribute() {},
    appendChild(child: any) {
      this.children.push(child);
      return child;
    },
    addEventListener() {},
    removeEventListener() {},
    querySelector() {
      return null;
    },
    querySelectorAll() {
      return [];
    },
    focus() {},
    blur() {},
    click() {},
  };
  return el;
}

test('built plugin loads, normalizes v1 data and registers its surfaces', async () => {
  const { registry, obsidian, makeVault } = installObsidianMock();
  const Module = require('node:module');
  const originalLoad = Module._load;
  Module._load = function (request: string, parent: any, isMain: boolean) {
    if (request === 'obsidian') return obsidian;
    return originalLoad.call(this, request, parent, isMain);
  };

  (globalThis as any).window = {
    setTimeout: (callback: () => void, delay = 0) =>
      delay > 0 ? 0 : (globalThis.setTimeout(callback, delay) as any as number),
    clearTimeout: (timer: number) => globalThis.clearTimeout(timer),
    setInterval: () => 1,
    clearInterval: () => undefined,
    requestAnimationFrame: () => 0,
  };
  (globalThis as any).HTMLElement = class HTMLElement {};

  try {
    const module = require('../main.js');
    const PluginClass = module.default ?? module;
    const app = {
      workspace: {
        getLeavesOfType: () => [],
        detachLeavesOfType: () => undefined,
        revealLeaf: async () => undefined,
        getLeaf: () => ({ setViewState: async () => undefined }),
        onLayoutReady: (callback: () => void) => callback(),
        on: () => ({ unsubscribe: () => undefined }),
        activeLeaf: null,
        getMostRecentLeaf: () => null,
      },
      vault: makeVault(),
    };
    const plugin = new PluginClass(app, { id: 'my-board', version: '3.0.0' });
    // Seed v1 data before onload so migration is exercised end to end.
    (plugin as any).stored = {
      notes: [
        {
          id: 'n1',
          title: 'Migrate me',
          text: 'body',
          color: 'mint',
          labels: ['Bank'],
          createdAt: 10,
          updatedAt: 20,
        },
      ],
      labels: ['Bank'],
    };
    await plugin.onload();
    await waitForStorageInitialization(plugin);

    assert.equal(registry.views.has('my-board-view'), true);
    assert.ok(registry.settingTab);
    assert.equal(plugin.data.version, 4);
    assert.equal(plugin.data.storage, 'markdown');
    assert.equal(plugin.data.notes.length, 1);
    assert.equal(plugin.data.notes[0].title, 'Migrate me');
    const written = app.vault.getFiles().filter((file) => file.extension === 'md');
    assert.equal(written.length, 1, 'one Markdown file per note');
    assert.ok(written[0].path.startsWith('My Board/'));
    assert.match(await app.vault.cachedRead(written[0]), /Migrate me/);
    for (const command of [
      'open-my-board',
      'create-note',
      'create-checklist',
      'toggle-layout',
      'empty-trash',
      'check-reminders',
      'import-takeout',
    ]) {
      assert.equal(registry.commands.has(command), true, `missing command ${command}`);
    }
  } finally {
    Module._load = originalLoad;
    delete (globalThis as any).window;
    delete (globalThis as any).HTMLElement;
  }
});

test('Markdown wins equal-timestamp migration conflicts with stale JSON metadata', async () => {
  const { obsidian, makeVault } = installObsidianMock();
  const Module = require('node:module');
  const originalLoad = Module._load;
  Module._load = function (request: string, parent: any, isMain: boolean) {
    if (request === 'obsidian') return obsidian;
    return originalLoad.call(this, request, parent, isMain);
  };

  (globalThis as any).window = {
    setTimeout: (callback: () => void, delay = 0) =>
      delay > 0 ? 0 : (globalThis.setTimeout(callback, delay) as any as number),
    clearTimeout: (timer: number) => globalThis.clearTimeout(timer),
    setInterval: () => 1,
    clearInterval: () => undefined,
    requestAnimationFrame: () => 0,
  };
  (globalThis as any).HTMLElement = class HTMLElement {};

  try {
    const module = require('../main.js');
    const PluginClass = module.default ?? module;
    const vault = makeVault();
    const markdown = {
      'my-board': 1,
      id: 'same-id',
      title: 'Archived note',
      created: 10,
      updated: 20,
      color: 'default',
      pinned: false,
      archived: true,
      trashed: false,
      labels: [],
      checklist: [],
      attachments: [],
      reminderRepeat: 'none',
      reminderNotified: false,
      reminderFollowUpNotified: false,
      sortOrder: 0,
    };
    await vault.create(
      'My Board/Archived note (sameid01).md',
      `---\n${JSON.stringify(markdown, null, 2)}\n---\n\nMarkdown is canonical.\n`,
    );
    const app = {
      workspace: {
        getLeavesOfType: () => [],
        detachLeavesOfType: () => undefined,
        revealLeaf: async () => undefined,
        getLeaf: () => ({ setViewState: async () => undefined }),
        onLayoutReady: (callback: () => void) => callback(),
        on: () => ({ unsubscribe: () => undefined }),
        activeLeaf: null,
        getMostRecentLeaf: () => null,
      },
      vault,
    };
    const plugin = new PluginClass(app, { id: 'my-board', version: '0.0.2' });
    (plugin as any).stored = {
      notes: [
        {
          id: 'same-id',
          title: 'Archived note',
          text: 'stale JSON body',
          color: 'default',
          pinned: false,
          archived: false,
          trashed: false,
          labels: [],
          checklist: [],
          attachments: [],
          reminderRepeat: 'none',
          reminderNotified: false,
          reminderFollowUpNotified: false,
          createdAt: 10,
          updatedAt: 20,
          sortOrder: 0,
        },
      ],
      labels: [],
    };

    await plugin.onload();
    await waitForStorageInitialization(plugin);

    assert.equal(plugin.data.notes[0].archived, true);
    assert.equal(plugin.data.notes[0].text, 'Markdown is canonical.');
    const saved = await vault.cachedRead(vault.getMarkdownFiles()[0]);
    assert.match(saved, /^archived: true$/m);
    assert.match(saved, /Markdown is canonical\./);
  } finally {
    Module._load = originalLoad;
    delete (globalThis as any).window;
    delete (globalThis as any).HTMLElement;
  }
});

test('note index, fractional moves and incremental search index', async () => {
  const { obsidian, makeVault } = installObsidianMock();
  const Module = require('node:module');
  const originalLoad = Module._load;
  Module._load = function (request: string, parent: any, isMain: boolean) {
    if (request === 'obsidian') return obsidian;
    return originalLoad.call(this, request, parent, isMain);
  };

  (globalThis as any).window = {
    setTimeout: (callback: () => void, delay = 0) =>
      delay > 0 ? 0 : (globalThis.setTimeout(callback, delay) as any as number),
    clearTimeout: (timer: number) => globalThis.clearTimeout(timer),
    setInterval: () => 1,
    clearInterval: () => undefined,
    requestAnimationFrame: () => 0,
  };
  (globalThis as any).HTMLElement = class HTMLElement {};

  try {
    const module = require('../main.js');
    const PluginClass = module.default ?? module;
    const app = {
      workspace: {
        getLeavesOfType: () => [],
        detachLeavesOfType: () => undefined,
        revealLeaf: async () => undefined,
        getLeaf: () => ({ setViewState: async () => undefined }),
        onLayoutReady: (callback: () => void) => callback(),
        on: () => ({ unsubscribe: () => undefined }),
        activeLeaf: null,
        getMostRecentLeaf: () => null,
      },
      vault: makeVault(),
    };
    const plugin = new PluginClass(app, { id: 'my-board', version: '0.0.1' });
    await plugin.onload();

    const mk = (id: string, title: string, sortOrder: number) => ({
      id,
      title,
      text: `${title} body`,
      color: 'default',
      pinned: false,
      archived: false,
      trashed: false,
      labels: [],
      checklist: [],
      attachments: [],
      reminderRepeat: 'none',
      reminderNotified: false,
      reminderFollowUpNotified: false,
      createdAt: 1,
      updatedAt: 1,
      sortOrder,
    });
    plugin.data.notes.push(
      mk('a', 'Alpha budget', 0),
      mk('b', 'Beta', 1000),
      mk('c', 'Gamma', 2000),
      mk('d', 'Delta', 3000),
    );

    assert.equal(plugin.noteById('c').title, 'Gamma');
    assert.equal(plugin.noteById('missing'), undefined);

    await plugin.moveNote('a', 'b', false);
    assert.equal(plugin.noteById('a').sortOrder, 1500);
    assert.equal(plugin.noteById('b').sortOrder, 1000);
    assert.equal(plugin.noteById('c').sortOrder, 2000);

    await plugin.moveNote('a', 'b', true);
    assert.equal(plugin.noteById('a').sortOrder, 0);

    // Repeating the same drop position is a no-op (no renumbering churn).
    await plugin.moveNote('a', 'b', true);
    assert.equal(plugin.noteById('a').sortOrder, 0);

    // Pinned notes cannot be repositioned, and cannot be drop targets.
    plugin.noteById('d').pinned = true;
    await plugin.moveNote('d', 'c', true);
    assert.equal(plugin.noteById('d').sortOrder, 3000);
    await plugin.moveNote('c', 'd', true);
    assert.equal(plugin.noteById('c').sortOrder, 2000);
    plugin.noteById('d').pinned = false;

    plugin.ensureSearchIndex();
    let hits = plugin.searchIndex.search(plugin.data.notes, { tokens: ['budget'], phrases: [] });
    assert.equal(hits.length, 1);

    const a = plugin.noteById('a');
    a.title = 'Alpha zebra';
    a.text = 'Alpha zebra body';
    a.updatedAt = 999;
    await plugin.saveBoard();
    plugin.ensureSearchIndex();
    hits = plugin.searchIndex.search(plugin.data.notes, { tokens: ['budget'], phrases: [] });
    assert.equal(hits.length, 0);
    hits = plugin.searchIndex.search(plugin.data.notes, { tokens: ['zebra'], phrases: [] });
    assert.equal(hits.length, 1);

    plugin.data.notes.splice(plugin.data.notes.indexOf(a), 1);
    await plugin.saveBoard();
    plugin.ensureSearchIndex();
    hits = plugin.searchIndex.search(plugin.data.notes, { tokens: ['zebra'], phrases: [] });
    assert.equal(hits.length, 0);
  } finally {
    Module._load = originalLoad;
    delete (globalThis as any).window;
    delete (globalThis as any).HTMLElement;
  }
});

test('private PIN verification, tag-driven vaulting and edit lock', async () => {
  const { obsidian, makeVault } = installObsidianMock();
  const Module = require('node:module');
  const originalLoad = Module._load;
  Module._load = function (request: string, parent: any, isMain: boolean) {
    if (request === 'obsidian') return obsidian;
    return originalLoad.call(this, request, parent, isMain);
  };

  (globalThis as any).window = {
    setTimeout: (callback: () => void, delay = 0) =>
      delay > 0 ? 0 : (globalThis.setTimeout(callback, delay) as any as number),
    clearTimeout: (timer: number) => globalThis.clearTimeout(timer),
    setInterval: () => 1,
    clearInterval: () => undefined,
    requestAnimationFrame: () => 0,
  };
  (globalThis as any).HTMLElement = class HTMLElement {};

  try {
    const module = require('../main.js');
    const PluginClass = module.default ?? module;
    const app = {
      workspace: {
        getLeavesOfType: () => [],
        detachLeavesOfType: () => undefined,
        revealLeaf: async () => undefined,
        getLeaf: () => ({ setViewState: async () => undefined }),
        onLayoutReady: (callback: () => void) => callback(),
        on: () => ({ unsubscribe: () => undefined }),
        activeLeaf: null,
        getMostRecentLeaf: () => null,
      },
      vault: makeVault(),
    };
    const plugin = new PluginClass(app, { id: 'my-board', version: '0.0.1' });
    await plugin.onload();

    await plugin.setPrivatePin('25801357');
    assert.equal(await plugin.verifyPrivatePin('25801357'), true);
    assert.equal(await plugin.verifyPrivatePin('00000000'), false);
    assert.ok(plugin.data.settings.privatePinHash);
    assert.ok(!plugin.data.settings.privatePinHash.includes('25801357'));

    plugin.data.notes.push({
      id: 'vault-n1',
      title: 'Secret plans',
      text: 'body',
      color: 'default',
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
      createdAt: 1000,
      updatedAt: 1000,
      sortOrder: 0,
    } as never);
    await plugin.saveBoard();

    await plugin.mutateNotes(['vault-n1'], (note: { labels: string[] }) => {
      note.labels = ['Private'];
    });
    assert.equal(plugin.noteById('vault-n1').privateNote, true);

    plugin.vaultUnlockedUntil = Date.now() + 60_000;
    await plugin.mutateNotes(['vault-n1'], (note: { labels: string[] }) => {
      note.labels = [];
    });
    assert.equal(plugin.noteById('vault-n1').privateNote, false);

    assert.equal(await plugin.setNoteLocked('vault-n1', true, { skipAuth: true }), true);
    assert.equal(plugin.noteById('vault-n1').locked, true);
    assert.equal(await plugin.setNoteLocked('vault-n1', false, { skipAuth: true }), true);
    assert.equal(plugin.noteById('vault-n1').locked, false);
  } finally {
    Module._load = originalLoad;
    delete (globalThis as any).window;
    delete (globalThis as any).HTMLElement;
  }
});

test('vault indexing and event subscriptions wait for layout readiness', async () => {
  const { obsidian, makeVault } = installObsidianMock();
  const Module = require('node:module');
  const originalLoad = Module._load;
  Module._load = function (request: string, parent: any, isMain: boolean) {
    if (request === 'obsidian') return obsidian;
    return originalLoad.call(this, request, parent, isMain);
  };

  (globalThis as any).window = {
    setTimeout: (callback: () => void, delay = 0) =>
      delay > 0 ? 0 : (globalThis.setTimeout(callback, delay) as any as number),
    clearTimeout: (timer: number) => globalThis.clearTimeout(timer),
    setInterval: () => 1,
    clearInterval: () => undefined,
    requestAnimationFrame: () => 0,
  };
  (globalThis as any).HTMLElement = class HTMLElement {};

  try {
    const module = require('../main.js');
    const PluginClass = module.default ?? module;
    const layoutCallbacks: Array<() => void> = [];
    const vault = makeVault();
    let vaultSubscriptions = 0;
    const originalVaultOn = vault.on;
    vault.on = ((...args: any[]) => {
      vaultSubscriptions += 1;
      return originalVaultOn();
    }) as typeof vault.on;
    const app = {
      workspace: {
        getLeavesOfType: () => [],
        detachLeavesOfType: () => undefined,
        revealLeaf: async () => undefined,
        getLeaf: () => ({ setViewState: async () => undefined }),
        onLayoutReady: (callback: () => void) => layoutCallbacks.push(callback),
        on: () => ({ unsubscribe: () => undefined }),
        activeLeaf: null,
        getMostRecentLeaf: () => null,
      },
      vault,
    };
    const plugin = new PluginClass(app, { id: 'my-board', version: '0.0.2' });
    await plugin.onload();

    assert.equal(plugin.storageInitializationFinished, false);
    assert.equal(vaultSubscriptions, 0, 'do not subscribe during vault file indexing');
    assert.ok(layoutCallbacks.length >= 2, 'both startup paths should await layout readiness');

    for (const callback of layoutCallbacks) callback();
    await waitForStorageInitialization(plugin);
    assert.ok(vaultSubscriptions > 0, 'register vault listeners after layout readiness');
  } finally {
    Module._load = originalLoad;
    delete (globalThis as any).window;
    delete (globalThis as any).HTMLElement;
  }
});

test('vault changes made during the initial scan are replayed after it', async () => {
  const { obsidian, makeVault } = installObsidianMock();
  const Module = require('node:module');
  const originalLoad = Module._load;
  Module._load = function (request: string, parent: any, isMain: boolean) {
    if (request === 'obsidian') return obsidian;
    return originalLoad.call(this, request, parent, isMain);
  };

  // Real timers in this harness: the buffered-event replay is scheduled
  // with a 180 ms debounce and must fire.
  (globalThis as any).window = {
    setTimeout: (callback: () => void, delay = 0) =>
      globalThis.setTimeout(callback, delay) as any as number,
    clearTimeout: (timer: number) => globalThis.clearTimeout(timer),
    setInterval: () => 1,
    clearInterval: () => undefined,
    requestAnimationFrame: () => 0,
  };
  (globalThis as any).HTMLElement = class HTMLElement {};

  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

  try {
    // Re-evaluate the bundle under this test's Obsidian mock so its captured
    // TFile class matches the files this vault creates (handler instanceof
    // checks depend on it). The cache is cleared again in finally.
    delete require.cache[require.resolve('../main.js')];
    const module = require('../main.js');
    const PluginClass = module.default ?? module;
    const layoutCallbacks: Array<() => void> = [];
    const vault = makeVault();
    const handlers: Array<[string, (...args: any[]) => void]> = [];
    vault.on = ((event: string, callback: (...args: any[]) => void) => {
      handlers.push([event, callback]);
      return { unsubscribe: () => undefined };
    }) as any;
    const app = {
      workspace: {
        getLeavesOfType: () => [],
        detachLeavesOfType: () => undefined,
        revealLeaf: async () => undefined,
        getLeaf: () => ({ setViewState: async () => undefined }),
        onLayoutReady: (callback: () => void) => layoutCallbacks.push(callback),
        on: () => ({ unsubscribe: () => undefined }),
        activeLeaf: null,
        getMostRecentLeaf: () => null,
      },
      vault,
    };

    const notePath = 'My Board/Midscan (midscan1).md';
    const frontmatter = (updated: number, body: string) =>
      [
        '---',
        'my-board: 1',
        'id: midscan-1',
        'title: Midscan',
        'created: 1700000000000',
        `updated: ${updated}`,
        'color: default',
        'pinned: false',
        'archived: false',
        'trashed: false',
        'labels: []',
        'checklist: []',
        'attachments: []',
        'reminderRepeat: none',
        'reminderNotified: false',
        'reminderFollowUpNotified: false',
        'sortOrder: -1700000001000',
        '---',
        '',
        body,
        '',
      ].join('\n');
    const oldContent = frontmatter(1700000001000, 'old body');
    const newContent = frontmatter(1700000009000, 'edited mid-scan');
    await vault.adapter.write(notePath, oldContent);

    // Hold the scan's first read of the note open so the edit below lands
    // while initialization is still in flight.
    let releaseRead: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    let readStarted = false;
    const originalRead = vault.adapter.read.bind(vault.adapter);
    vault.adapter.read = async (path: string) => {
      if (path === notePath && !readStarted) {
        readStarted = true;
        await gate;
        return oldContent;
      }
      return originalRead(path);
    };

    const plugin = new PluginClass(app, { id: 'my-board', version: '0.0.3' });
    await plugin.onload();
    for (const callback of layoutCallbacks) callback();

    for (let i = 0; i < 200 && !readStarted; i += 1) await sleep(10);
    assert.ok(readStarted, 'initial scan reached the held read');

    // External edit + vault modify event while the scan is paused.
    const entry = vault.files.get(notePath);
    assert.ok(entry);
    entry.content = newContent;
    entry.file.stat.mtime = Date.now();
    const modifyHandlers = handlers.filter(([event]) => event === 'modify');
    assert.ok(modifyHandlers.length > 0, 'modify handler registered before the scan read');
    for (const [, callback] of modifyHandlers) callback(entry.file);

    releaseRead();
    await waitForStorageInitialization(plugin);

    const deadline = Date.now() + 5000;
    while (plugin.data.notes[0]?.text !== 'edited mid-scan' && Date.now() < deadline) {
      await sleep(50);
    }
    assert.equal(plugin.data.notes.length, 1);
    assert.equal(
      plugin.data.notes[0].text,
      'edited mid-scan',
      'mid-scan edit replayed from the buffered vault event',
    );
  } finally {
    Module._load = originalLoad;
    delete require.cache[require.resolve('../main.js')];
    delete (globalThis as any).window;
    delete (globalThis as any).HTMLElement;
  }
});

test('private view behavioral filtering through the real view', async () => {
  const { plugin, registry, app, cleanup } = await loadPluginWithNotes([
    {
      id: 'pub-1',
      title: 'Public',
      text: 'public body',
      createdAt: 1700000000000,
      updatedAt: 1700000001000,
      sortOrder: 1,
    },
    {
      id: 'priv-1',
      title: 'Private active',
      text: 'secret body',
      privateNote: true,
      createdAt: 1700000000000,
      updatedAt: 1700000002000,
      sortOrder: 2,
    },
    {
      id: 'priv-arch',
      title: 'Private archived',
      text: 'archived secret',
      privateNote: true,
      archived: true,
      createdAt: 1700000000000,
      updatedAt: 1700000003000,
      sortOrder: 3,
    },
    {
      id: 'priv-trash',
      title: 'Private trashed',
      text: 'trashed secret',
      privateNote: true,
      trashed: true,
      createdAt: 1700000000000,
      updatedAt: 1700000004000,
      sortOrder: 4,
    },
  ]);
  try {
    const factory = registry.views.get('my-board-view') as any;
    assert.ok(factory, 'view factory registered');
    const view = factory({ app });
    const idsFor = (filter: string): string[] => {
      (view as any).filter = filter;
      (view as any).searchText = '';
      return (view as any)
        .getVisibleNotes()
        .map((note: any) => note.id)
        .sort();
    };
    assert.deepEqual(idsFor('private'), ['priv-1', 'priv-arch']);
    assert.deepEqual(idsFor('notes'), ['pub-1']);
    assert.deepEqual(idsFor('archive'), []);
    assert.deepEqual(idsFor('trash'), [], 'private notes stay out of the ordinary Trash view');

    // Command-palette exports exclude private notes even while locked.
    const exportCsv = registry.commands.get('export-csv');
    assert.ok(exportCsv, 'export-csv command registered');
    (exportCsv as any).callback();
    let csvContent = '';
    for (let i = 0; i < 50 && !csvContent; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      for (const file of (plugin as any).app.vault.getFiles()) {
        if (file.path.endsWith('.csv')) {
          csvContent = await (plugin as any).app.vault.adapter.read(file.path);
        }
      }
    }
    assert.ok(csvContent.includes('Public'), 'export includes the ordinary note');
    assert.ok(!csvContent.includes('Private active'), 'export excludes the locked private note');
  } finally {
    cleanup();
  }
});

test('markdown ZIP import never overwrites and rolls back on failure', async () => {
  // Collision behavior: existing file preserved, imported names uniquified,
  // duplicate basenames in distinct folders both survive.
  const first = await loadPluginWithNotes([]);
  try {
    await first.vault.adapter.write('My Board/Overview.md', 'ORIGINAL CONTENT');
    const zip = await createZipBytes([
      { name: 'Overview.md', data: markdownNoteFile('imp-1', 'Imported overview') },
      { name: 'sub/Overview.md', data: markdownNoteFile('imp-2', 'Sub overview') },
    ]);
    await (first.plugin as any).importZipNotes(zip, 'test.zip');
    assert.equal(
      await first.vault.adapter.read('My Board/Overview.md'),
      'ORIGINAL CONTENT',
      'existing note file untouched',
    );
    assert.equal(await first.vault.adapter.exists('My Board/Overview (imported).md'), true);
    assert.equal(await first.vault.adapter.exists('My Board/sub/Overview.md'), true);
  } finally {
    first.cleanup();
  }

  // Rollback: a failure on the second create removes the first file this
  // import created and leaves pre-existing files intact.
  const second = await loadPluginWithNotes([]);
  try {
    await second.vault.adapter.write('My Board/Keep.md', 'KEEP ME');
    const zip = await createZipBytes([
      { name: 'a-first.md', data: markdownNoteFile('rb-1', 'First') },
      { name: 'b-second.md', data: markdownNoteFile('rb-2', 'Second') },
      { name: 'c-third.md', data: markdownNoteFile('rb-3', 'Third') },
    ]);
    const originalCreate = second.vault.create.bind(second.vault);
    let creates = 0;
    second.vault.create = async (...args: any[]) => {
      creates += 1;
      if (creates === 2) throw new Error('simulated create failure');
      return (originalCreate as any)(...args);
    };
    await assert.rejects(
      () => (second.plugin as any).importZipNotes(zip, 'rollback.zip'),
      /simulated create failure/,
    );
    assert.equal(
      await second.vault.adapter.exists('My Board/a-first.md'),
      false,
      'first imported file rolled back',
    );
    assert.equal(
      await second.vault.adapter.exists('My Board/Keep.md'),
      true,
      'pre-existing file intact',
    );
    assert.equal(await second.vault.adapter.read('My Board/Keep.md'), 'KEEP ME');
  } finally {
    second.cleanup();
  }
});

test('automatic locking preserves an editor whose final flush fails', async () => {
  const { plugin, vault, cleanup } = await loadPluginWithNotes([
    {
      id: 'priv-1',
      title: 'Private draft',
      text: 'original body',
      privateNote: true,
      createdAt: 1700000000000,
      updatedAt: 1700000001000,
      sortOrder: 1,
    },
  ]);
  try {
    const note = plugin.data.notes[0];
    assert.ok(note?.privateNote);
    let closed = false;
    let flushResult = false;
    const fakeEditor: any = {
      flushPendingSave: async () => flushResult,
      getDraftForRecovery: () => ({ ...note, text: 'unsaved edits' }),
      close: () => {
        closed = true;
      },
    };
    (plugin as any).activeEditor = fakeEditor;
    (plugin as any).activeEditorNoteId = note.id;
    (plugin as any).vaultUnlockedUntil = Date.now() + 60_000;

    await plugin.lockVaultSession();
    assert.equal(closed, false, 'editor stays open when its flush fails');
    assert.equal(plugin.isVaultUnlocked(), false, 'session still locks');
    assert.equal(
      await vault.adapter.exists('.obsidian/plugins/my-board/editor-recovery-priv-1.json'),
      true,
      'recovery stash written',
    );

    // Unlocking retries the preserved save and closes on success.
    flushResult = true;
    await (plugin as any).resumePreservedEditor();
    assert.equal(closed, true, 'editor closes after the retry lands');
  } finally {
    cleanup();
  }
});

test('private boundaries: reminders, editor gate, restore gate, label reservation', async () => {
  const { plugin, cleanup } = await loadPluginWithNotes([
    {
      id: 'priv-1',
      title: 'Private due',
      text: 'secret reminder',
      privateNote: true,
      reminderAt: '2020-01-01T00:00:00.000Z',
      createdAt: 1700000000000,
      updatedAt: 1700000001000,
      sortOrder: 1,
    },
    {
      id: 'pub-1',
      title: 'Public due',
      text: 'public reminder',
      reminderAt: '2020-01-01T00:00:00.000Z',
      createdAt: 1700000000000,
      updatedAt: 1700000001000,
      sortOrder: 2,
    },
  ]);
  try {
    const [priv, pub] = plugin.data.notes;
    assert.ok(priv && pub);

    // Reminders: private notes stay silent even when due.
    plugin.checkReminders(Date.now());
    assert.equal(pub.reminderNotified, true, 'ordinary due reminder fires');
    assert.equal(priv.reminderNotified, false, 'private due reminder stays silent');

    // Editor gate: locked vault refuses to open a private note.
    (plugin as any).requirePrivateUnlock = async () => false;
    plugin.openEditor({ ...(priv as any) });
    assert.equal((plugin as any).activeEditor, null, 'editor not opened while locked');

    // Restore gate: a private snapshot cannot be restored while locked.
    const versionPath = await plugin.store.saveVersion(priv, 5);
    assert.ok(versionPath);
    const restored = await plugin.restoreNoteVersion(priv.id, versionPath);
    assert.equal(restored, false, 'private restore refused while locked');
    assert.equal(plugin.noteById(priv.id)?.text, 'secret reminder');

    // Label reservation: Private cannot be renamed or deleted away.
    assert.equal(await plugin.renameLabel('Private', 'Secret'), false);
    await plugin.deleteLabel('Private');
    const after = plugin.noteById(priv.id);
    assert.equal(after?.privateNote, true, 'private flag survives label operations');
  } finally {
    cleanup();
  }
});

test('pre-upgrade backup failures abort initialization without advancing the version marker', async () => {
  const { obsidian, makeVault } = installObsidianMock();
  const Module = require('node:module');
  const originalLoad = Module._load;
  Module._load = function (request: string, parent: any, isMain: boolean) {
    if (request === 'obsidian') return obsidian;
    return originalLoad.call(this, request, parent, isMain);
  };
  (globalThis as any).window = {
    setTimeout: (callback: () => void, delay = 0) =>
      delay > 0 ? 0 : (globalThis.setTimeout(callback, delay) as any as number),
    clearTimeout: (timer: number) => globalThis.clearTimeout(timer),
    setInterval: () => 1,
    clearInterval: () => undefined,
    requestAnimationFrame: () => 0,
  };
  (globalThis as any).HTMLElement = class HTMLElement {};

  const runScenario = async (sabotage: (vault: any) => void) => {
    delete require.cache[require.resolve('../main.js')];
    const module = require('../main.js');
    const PluginClass = module.default ?? module;
    const vault = makeVault();
    await vault.createFolder('My Board');
    await vault.adapter.write('My Board/Seed (seed1234).md', 'seed body');
    sabotage(vault);
    const app = {
      workspace: {
        getLeavesOfType: () => [],
        detachLeavesOfType: () => undefined,
        revealLeaf: async () => undefined,
        getLeaf: () => ({ setViewState: async () => undefined }),
        onLayoutReady: (callback: () => void) => callback(),
        on: () => ({ unsubscribe: () => undefined }),
        activeLeaf: null,
        getMostRecentLeaf: () => null,
      },
      vault,
    };
    const plugin = new PluginClass(app, {
      id: 'my-board',
      version: '0.0.10',
      dir: '.obsidian/plugins/my-board',
    });
    await plugin.onload();
    await waitForStorageInitialization(plugin);
    return { plugin, vault };
  };

  try {
    // Enumeration failure on an existing managed folder aborts the backup.
    const enumFailure = await runScenario((vault) => {
      const originalList = vault.adapter.list;
      vault.adapter.list = async (path: string) => {
        if (path === 'My Board') throw new Error('simulated enumeration failure');
        return originalList(path);
      };
    });
    assert.equal(
      enumFailure.plugin.storageReady,
      false,
      'enumeration failure stops initialization',
    );
    assert.equal(
      await enumFailure.vault.adapter.exists('.obsidian/plugins/my-board/last-version.txt'),
      false,
      'version marker unchanged after enumeration failure',
    );

    // A missing file stat (metadata unavailable) also aborts fail-closed.
    const statFailure = await runScenario((vault) => {
      vault.adapter.stat = async () => null;
    });
    assert.equal(statFailure.plugin.storageReady, false, 'missing stat stops initialization');
    assert.equal(
      await statFailure.vault.adapter.exists('.obsidian/plugins/my-board/last-version.txt'),
      false,
      'version marker unchanged after stat failure',
    );
  } finally {
    Module._load = originalLoad;
    delete require.cache[require.resolve('../main.js')];
    delete (globalThis as any).window;
    delete (globalThis as any).HTMLElement;
  }
});

test('permanent deletion removes history only after the file deletion persists', async () => {
  const { obsidian, makeVault } = installObsidianMock();
  const Module = require('node:module');
  const originalLoad = Module._load;
  Module._load = function (request: string, parent: any, isMain: boolean) {
    if (request === 'obsidian') return obsidian;
    return originalLoad.call(this, request, parent, isMain);
  };
  (globalThis as any).window = {
    setTimeout: (callback: () => void, delay = 0) =>
      delay > 0 ? 0 : (globalThis.setTimeout(callback, delay) as any as number),
    clearTimeout: (timer: number) => globalThis.clearTimeout(timer),
    setInterval: () => 1,
    clearInterval: () => undefined,
    requestAnimationFrame: () => 0,
  };
  (globalThis as any).HTMLElement = class HTMLElement {};

  try {
    const module = require('../main.js');
    const PluginClass = module.default ?? module;
    const app = {
      workspace: {
        getLeavesOfType: () => [],
        detachLeavesOfType: () => undefined,
        revealLeaf: async () => undefined,
        getLeaf: () => ({ setViewState: async () => undefined }),
        onLayoutReady: (callback: () => void) => callback(),
        on: () => ({ unsubscribe: () => undefined }),
        activeLeaf: null,
        getMostRecentLeaf: () => null,
      },
      vault: makeVault(),
    };
    const plugin = new PluginClass(app, { id: 'my-board', version: '0.0.8' });
    (plugin as any).stored = {
      notes: [
        {
          id: 'del-1',
          title: 'Delete me',
          text: 'body',
          color: 'mint',
          labels: [],
          createdAt: 10,
          updatedAt: 20,
        },
      ],
      labels: [],
    };
    await plugin.onload();
    await waitForStorageInitialization(plugin);
    assert.equal(plugin.data.notes.length, 1);

    const note = plugin.data.notes[0];
    const notePath = plugin.store.pathFor(note);
    assert.ok(notePath);
    await plugin.store.saveVersion(note, 5);
    assert.equal((await plugin.store.listVersions('del-1')).length, 1);

    // Failure path: the Markdown deletion throws, so history must survive
    // and the note must be restored in memory.
    const originalSyncDelta = plugin.store.syncDelta.bind(plugin.store);
    plugin.store.syncDelta = async () => {
      throw new Error('simulated persistence failure');
    };
    const failed = await plugin.permanentlyDelete(['del-1']);
    assert.equal(failed, false);
    assert.equal(plugin.data.notes.length, 1, 'note restored after failed deletion');
    assert.equal(
      (await plugin.store.listVersions('del-1')).length,
      1,
      'history preserved when deletion fails',
    );

    // Success path: file deletion persists first, then history is removed.
    plugin.store.syncDelta = originalSyncDelta;
    const deleted = await plugin.permanentlyDelete(['del-1']);
    assert.equal(deleted, true);
    assert.equal(plugin.data.notes.length, 0);
    assert.equal((await plugin.store.listVersions('del-1')).length, 0);
    assert.equal(await app.vault.adapter.exists(notePath), false, 'note file permanently removed');
  } finally {
    Module._load = originalLoad;
    delete (globalThis as any).window;
    delete (globalThis as any).HTMLElement;
  }
});

test('save receipts are operation-specific across queued failures', async () => {
  const { obsidian, makeVault } = installObsidianMock();
  const Module = require('node:module');
  const originalLoad = Module._load;
  Module._load = function (request: string, parent: any, isMain: boolean) {
    if (request === 'obsidian') return obsidian;
    return originalLoad.call(this, request, parent, isMain);
  };
  (globalThis as any).window = {
    setTimeout: (callback: () => void, delay = 0) =>
      delay > 0 ? 0 : (globalThis.setTimeout(callback, delay) as any as number),
    clearTimeout: (timer: number) => globalThis.clearTimeout(timer),
    setInterval: () => 1,
    clearInterval: () => undefined,
    requestAnimationFrame: () => 0,
  };
  (globalThis as any).HTMLElement = class HTMLElement {};

  try {
    const module = require('../main.js');
    const PluginClass = module.default ?? module;
    const app = {
      workspace: {
        getLeavesOfType: () => [],
        detachLeavesOfType: () => undefined,
        revealLeaf: async () => undefined,
        getLeaf: () => ({ setViewState: async () => undefined }),
        onLayoutReady: (callback: () => void) => callback(),
        on: () => ({ unsubscribe: () => undefined }),
        activeLeaf: null,
        getMostRecentLeaf: () => null,
      },
      vault: makeVault(),
    };
    const plugin = new PluginClass(app, { id: 'my-board', version: '0.0.10' });
    (plugin as any).stored = {
      notes: [
        {
          id: 'rcpt-1',
          title: 'First',
          text: 'one',
          color: 'mint',
          labels: [],
          createdAt: 10,
          updatedAt: 20,
        },
        {
          id: 'rcpt-2',
          title: 'Second',
          text: 'two',
          color: 'mint',
          labels: [],
          createdAt: 11,
          updatedAt: 21,
        },
      ],
      labels: [],
    };
    await plugin.onload();
    await waitForStorageInitialization(plugin);
    const [first, second] = plugin.data.notes;
    assert.ok(first && second);
    const firstPath = plugin.store.pathFor(first);
    const secondPath = plugin.store.pathFor(second);
    assert.ok(firstPath && secondPath);
    await plugin.store.saveVersion(first, 5);
    await plugin.store.saveVersion(second, 5);

    // Scenario A: an unrelated in-flight save fails; the queued permanent
    // deletion still succeeds and is reported as succeeding.
    let releaseFirst: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const originalSyncDelta = plugin.store.syncDelta.bind(plugin.store);
    let calls = 0;
    plugin.store.syncDelta = async (...args: any[]) => {
      calls += 1;
      if (calls === 1) {
        await gate;
        throw new Error('simulated unrelated save failure');
      }
      return originalSyncDelta(...(args as any));
    };
    const firstReceipt = plugin.saveBoard({
      kind: 'delta',
      upserts: [second],
      deletedIds: [],
    });
    const deletion = plugin.permanentlyDelete([first.id]);
    releaseFirst();
    const [firstResult, deleted] = await Promise.all([firstReceipt, deletion]);
    assert.equal(firstResult.noteDataPersisted, false, 'the failed save reports its own failure');
    assert.equal(deleted, true, 'the deletion reports its own success despite the earlier failure');
    assert.equal(await app.vault.adapter.exists(firstPath), false, 'deleted note file is gone');
    assert.equal(
      (await plugin.store.listVersions(first.id)).length,
      0,
      'history removed after the successful deletion',
    );

    // Scenario B: Markdown deletion succeeds but metadata writing fails.
    // The deletion still counts as committed (files are gone), so history
    // removal proceeds instead of resurrecting the note in memory.
    plugin.store.syncDelta = originalSyncDelta;
    plugin.writeMetaMerged = async () => {
      throw new Error('simulated metadata failure');
    };
    const deletedSecond = await plugin.permanentlyDelete([second.id]);
    assert.equal(deletedSecond, true, 'metadata failure does not resurrect a committed deletion');
    assert.equal(await app.vault.adapter.exists(secondPath), false);
    assert.equal((await plugin.store.listVersions(second.id)).length, 0);
  } finally {
    Module._load = originalLoad;
    delete (globalThis as any).window;
    delete (globalThis as any).HTMLElement;
  }
});

test('delta and metadata saves avoid full-board Markdown reconciliation', async () => {
  const { obsidian, makeVault } = installObsidianMock();
  const Module = require('node:module');
  const originalLoad = Module._load;
  Module._load = function (request: string, parent: any, isMain: boolean) {
    if (request === 'obsidian') return obsidian;
    return originalLoad.call(this, request, parent, isMain);
  };
  (globalThis as any).window = {
    setTimeout: (callback: () => void, delay = 0) =>
      delay > 0 ? 0 : (globalThis.setTimeout(callback, delay) as any as number),
    clearTimeout: (timer: number) => globalThis.clearTimeout(timer),
    setInterval: () => 1,
    clearInterval: () => undefined,
    requestAnimationFrame: () => 0,
  };
  (globalThis as any).HTMLElement = class HTMLElement {};

  try {
    const module = require('../main.js');
    const PluginClass = module.default ?? module;
    const app = {
      workspace: {
        getLeavesOfType: () => [],
        detachLeavesOfType: () => undefined,
        revealLeaf: async () => undefined,
        getLeaf: () => ({ setViewState: async () => undefined }),
        onLayoutReady: (callback: () => void) => callback(),
        on: () => ({ unsubscribe: () => undefined }),
        activeLeaf: null,
        getMostRecentLeaf: () => null,
      },
      vault: makeVault(),
    };
    const plugin = new PluginClass(app, { id: 'my-board', version: '0.0.2' });
    await plugin.onload();
    await waitForStorageInitialization(plugin);
    const existing = {
      id: 'delta-save-test',
      title: 'Delta save',
      text: 'only one note',
      color: 'default',
      pinned: false,
      archived: false,
      trashed: false,
      labels: [],
      checklist: [],
      attachments: [],
      reminderRepeat: 'none',
      reminderNotified: false,
      reminderFollowUpNotified: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      sortOrder: 0,
    };
    plugin.data.notes.push(existing as never);

    let fullCalls = 0;
    const deltas: Array<{ upserts: string[]; deleted: string[] }> = [];
    plugin.store.sync = async () => {
      fullCalls += 1;
      return { written: 0, deleted: 0 };
    };
    plugin.store.syncDelta = async (upserts: Array<{ id: string }>, deletedIds: string[]) => {
      deltas.push({
        upserts: upserts.map((item) => item.id),
        deleted: [...deletedIds],
      });
      return { written: upserts.length, deleted: deletedIds.length };
    };

    await plugin.saveBoard({ kind: 'delta', upserts: [existing], deletedIds: [] });
    assert.equal(fullCalls, 0);
    assert.deepEqual(deltas, [{ upserts: [existing.id], deleted: [] }]);

    await plugin.saveBoard({ kind: 'metadata' });
    assert.equal(fullCalls, 0, 'metadata-only settings saves must not scan note files');
    assert.equal(deltas.length, 1, 'metadata-only saves must not write note files');
  } finally {
    Module._load = originalLoad;
    delete (globalThis as any).window;
    delete (globalThis as any).HTMLElement;
  }
});
