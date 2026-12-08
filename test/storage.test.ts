import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { parse as parseYamlReal, stringify as stringifyYamlReal } from 'yaml';

const require = createRequire(import.meta.url);

/**
 * Storage-level tests for the Markdown note files. They use a tiny in-memory
 * vault, so the real serialize/parse/load/sync code is exercised without
 * booting Obsidian.
 */
class TFile {
  path: string;
  name: string;
  extension: string;
  stat = { ctime: Date.now(), mtime: Date.now(), size: 0 };
  get basename(): string {
    return this.name.replace(/\.[^.]+$/, '');
  }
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

function fakeVault() {
  const files = new Map<string, { file: TFile; content: string }>();
  const folders = new Set<string>();
  return {
    files,
    folders,
    fileManager: {
      async trashFile(file: TFile): Promise<boolean> {
        return files.delete(file.path);
      },
    },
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
    async createFolder(path: string) {
      folders.add(path);
    },
    async create(path: string, content: string) {
      const file = new TFile(path);
      files.set(path, { file, content });
      return file;
    },
    async modify(file: TFile, content: string) {
      const entry = files.get(file.path);
      if (!entry) return;
      entry.content = content;
      entry.file.stat.mtime = Date.now();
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
    adapter: {
      async exists(path: string) {
        return files.has(path) || folders.has(path);
      },
      async list(path: string) {
        return {
          files: [...files.keys()].filter((file) => file.startsWith(`${path}/`)),
          folders: [...folders].filter((folder) => folder.startsWith(`${path}/`)),
        };
      },
      async read(path: string) {
        return files.get(path)?.content ?? '';
      },
      async write(path: string, content: string) {
        const file = new TFile(path);
        files.set(path, { file, content });
      },
      async stat(path: string) {
        const entry = files.get(path);
        return entry ? { ctime: 1, mtime: 1, size: entry.content.length } : null;
      },
      async remove(path: string) {
        files.delete(path);
      },
      async rename(oldPath: string, newPath: string) {
        const entry = files.get(oldPath);
        if (!entry) throw new Error(`missing ${oldPath}`);
        files.delete(oldPath);
        files.set(newPath, { file: new TFile(newPath), content: entry.content });
      },
      async rmdir(path: string, recursive: boolean) {
        void recursive;
        for (const key of [...files.keys()]) {
          if (key.startsWith(`${path}/`)) files.delete(key);
        }
        for (const folder of [...folders]) {
          if (folder === path || folder.startsWith(`${path}/`)) folders.delete(folder);
        }
      },
    },
  };
}

function installObsidianMock(vault: ReturnType<typeof fakeVault>) {
  const Module = require('node:module');
  const originalLoad = Module._load;
  Module._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === 'obsidian') {
      return {
        TFile,
        TFolder,
        normalizePath: (path: string) =>
          path
            .replace(/\\/g, '/')
            .replace(/\/+/g, '/')
            .replace(/^\/|\/$/g, ''),
        // Real YAML (not a JSON stand-in): storage must survive the YAML
        // shapes Obsidian accepts — block sequences, nested maps, quoted
        // scalars, flow collections, comments, and date-like scalars.
        parseYaml: (yaml: string) => parseYamlReal(yaml),
        stringifyYaml: (value: unknown) => stringifyYamlReal(value),
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  return () => {
    Module._load = originalLoad;
  };
}

const note = (overrides: Record<string, unknown> = {}) => ({
  id: 'n1',
  title: 'Groceries',
  text: 'Milk\nEggs',
  color: 'default',
  pinned: false,
  archived: false,
  trashed: false,
  labels: ['Home'],
  checklist: [],
  attachments: [],
  reminderRepeat: 'none',
  reminderNotified: false,
  reminderFollowUpNotified: false,
  createdAt: 1000,
  updatedAt: 2000,
  sortOrder: -2000,
  ...overrides,
});

test('Markdown note files round-trip the complete note', async () => {
  const vault = fakeVault();
  const restore = installObsidianMock(vault);
  try {
    const { NoteFileStore } = await import('../src/storage');
    const { normalizeNote } = await import('../src/data');
    const store = new NoteFileStore({ vault, fileManager: vault.fileManager } as never, 'My Board');
    const original = normalizeNote(
      note({
        checklist: [{ text: 'Milk', checked: true, indent: 1 }],
        attachments: [{ path: 'My Board Attachments/a.png', name: 'a.png', mime: 'image/png' }],
        reminderAt: '2026-02-03T09:00:00.000Z',
        reminderAnchorDay: 3,
        reminderAnchorMonth: 1,
        trashed: true,
        trashedFromArchived: true,
        trashedAt: 2500,
      }),
    );
    assert.ok(original);

    const content = store.serialize(original);
    assert.match(content, /^---\n/);
    assert.match(content, /\n---\n\nMilk\nEggs\n$/);

    const parsed = store.parse(content, 'My Board/Groceries (n1).md');
    assert.ok(parsed);
    assert.equal(parsed.id, 'n1');
    assert.equal(parsed.title, 'Groceries');
    assert.equal(parsed.text, 'Milk\nEggs');
    assert.equal(parsed.checklist[0].checked, true);
    assert.equal(parsed.checklist[0].indent, 1);
    assert.equal(parsed.attachments[0].path, 'My Board Attachments/a.png');
    assert.equal(parsed.reminderAt, '2026-02-03T09:00:00.000Z');
    assert.equal(parsed.reminderAnchorDay, 3);
    assert.equal(parsed.trashed, true);
    assert.equal(parsed.archived, false);
    assert.equal(parsed.trashedFromArchived, true);
  } finally {
    restore();
  }
});

test('loading keeps the newest duplicate and adopts plain Markdown files', async () => {
  const vault = fakeVault();
  const restore = installObsidianMock(vault);
  try {
    const { NoteFileStore } = await import('../src/storage');
    await vault.createFolder('My Board');
    // Two files share n1, the older one has the stale title.
    await vault.create(
      'My Board/Old title (n1).md',
      '---\n' +
        JSON.stringify({ 'my-board': 1, id: 'n1', title: 'Old', created: 1, updated: 10 }) +
        '\n---\n\nold body\n',
    );
    await vault.create(
      'My Board/New title (n1).md',
      '---\n' +
        JSON.stringify({ 'my-board': 1, id: 'n1', title: 'New', created: 1, updated: 30 }) +
        '\n---\n\nnew body\n',
    );
    await vault.create('My Board/Hand written.md', 'Just some text');

    const store = new NoteFileStore({ vault, fileManager: vault.fileManager } as never, 'My Board');
    const loaded = await store.load();
    assert.equal(loaded.conflicts, 1);
    assert.equal(loaded.adopted, 1);
    const first = loaded.notes.find((entry) => entry.id === 'n1');
    assert.equal(first?.title, 'New');
    const adopted = loaded.notes.find((entry) => entry.title === 'Hand written');
    assert.ok(adopted);
    assert.equal(adopted?.text, 'Just some text');
    // Adoption adds frontmatter so the note keeps its identity next time.
    const adoptedFile = vault.getMarkdownFiles().find((file) => file.path.includes('Hand written'));
    assert.ok(adoptedFile);
    const adoptedContent = await vault.cachedRead(adoptedFile);
    assert.match(adoptedContent, /^---\n/);
    assert.match(adoptedContent, new RegExp(`^id: ${adopted?.id}$`, 'm'));
  } finally {
    restore();
  }
});

test('sync writes only changed notes and deletes removed ones', async () => {
  const vault = fakeVault();
  const restore = installObsidianMock(vault);
  try {
    const { NoteFileStore } = await import('../src/storage');
    const { normalizeNote } = await import('../src/data');
    const store = new NoteFileStore({ vault, fileManager: vault.fileManager } as never, 'My Board');
    const a = normalizeNote(note({ id: 'a', title: 'A', updatedAt: 100 }));
    const b = normalizeNote(note({ id: 'b', title: 'B', updatedAt: 100 }));
    assert.ok(a && b);

    const first = await store.sync([a, b]);
    assert.equal(first.written, 2);

    const second = await store.sync([a, b]);
    assert.equal(second.written, 0, 'unchanged notes are not rewritten');

    const changed = normalizeNote({ ...a, title: 'A2', updatedAt: 200 });
    assert.ok(changed);
    const third = await store.sync([changed]);
    assert.equal(third.written, 1);
    assert.equal(third.deleted, 1);
    assert.equal(vault.getMarkdownFiles().length, 1);
    const remaining = await vault.cachedRead(vault.getMarkdownFiles()[0]);
    assert.match(remaining, /^title: A2$/m);
  } finally {
    restore();
  }
});

test('syncDelta updates one note without scanning or deleting other notes', async () => {
  const vault = fakeVault();
  const restore = installObsidianMock(vault);
  try {
    const { NoteFileStore } = await import('../src/storage');
    const { normalizeNote } = await import('../src/data');
    const store = new NoteFileStore({ vault, fileManager: vault.fileManager } as never, 'My Board');
    const a = normalizeNote(note({ id: 'delta-a', title: 'A', text: 'before', updatedAt: 100 }));
    const b = normalizeNote(note({ id: 'delta-b', title: 'B', text: 'untouched', updatedAt: 100 }));
    assert.ok(a && b);
    await store.sync([a, b]);

    // Retain the timestamp: content is still authoritative.
    a.text = 'after';
    const result = await store.syncDelta([a]);
    assert.deepEqual(result, { written: 1, deleted: 0 });
    assert.equal(vault.getMarkdownFiles().length, 2);
    const aPath = store.pathFor(a);
    const bPath = store.pathFor(b);
    assert.ok(aPath && bPath);
    assert.match(vault.files.get(aPath)!.content, /after/);
    assert.match(vault.files.get(bPath)!.content, /untouched/);
  } finally {
    restore();
  }
});

test('syncDelta deletes only explicitly requested ids', async () => {
  const vault = fakeVault();
  const restore = installObsidianMock(vault);
  try {
    const { NoteFileStore } = await import('../src/storage');
    const { normalizeNote } = await import('../src/data');
    const store = new NoteFileStore({ vault, fileManager: vault.fileManager } as never, 'My Board');
    const a = normalizeNote(note({ id: 'delta-delete-a', title: 'A' }));
    const b = normalizeNote(note({ id: 'delta-delete-b', title: 'B' }));
    assert.ok(a && b);
    await store.sync([a, b]);
    const result = await store.syncDelta([], [b.id]);
    assert.deepEqual(result, { written: 0, deleted: 1 });
    assert.equal(vault.getMarkdownFiles().length, 1);
    assert.ok(store.pathFor(a));
    assert.equal(store.pathFor(b), undefined);
  } finally {
    restore();
  }
});

test('deletion circuit breaker refuses anomalous mass deletion until explicitly allowed', async () => {
  const vault = fakeVault();
  const restore = installObsidianMock(vault);
  try {
    const { NoteFileStore, isAnomalousDeletionCount } = await import('../src/storage');
    const { normalizeNote } = await import('../src/data');
    assert.equal(isAnomalousDeletionCount(1, 1985), false);
    assert.equal(isAnomalousDeletionCount(26, 100), true);
    assert.equal(isAnomalousDeletionCount(26, 100000), false);
    assert.equal(isAnomalousDeletionCount(0, 30), false);
    assert.equal(isAnomalousDeletionCount(20, 20), true, 'wiping a small board trips the breaker');
    assert.equal(isAnomalousDeletionCount(19, 19), true, 'complete wipe of a 19-note vault trips');
    assert.equal(isAnomalousDeletionCount(5, 5), true, 'complete wipe of a 5-note vault trips');
    assert.equal(isAnomalousDeletionCount(1, 1), true, 'complete wipe of a 1-note vault trips');
    assert.equal(isAnomalousDeletionCount(1, 2), false);
    assert.equal(isAnomalousDeletionCount(25, 25), true);
    assert.equal(isAnomalousDeletionCount(1500, 100000), true, 'four-figure losses always trip');

    const store = new NoteFileStore({ vault, fileManager: vault.fileManager } as never, 'My Board');
    const notes = Array.from({ length: 30 }, (_, i) =>
      normalizeNote(note({ id: `bulk-${i}`, title: `Bulk ${i}`, updatedAt: 1000 + i })),
    ).filter((entry) => entry !== null);
    await store.sync(notes);
    assert.equal(vault.getMarkdownFiles().length, 30);

    // Reconciliation with an (accidentally) empty board must abort untouched.
    await assert.rejects(() => store.sync([]), /refusing to delete 30 unauthorized notes/);
    assert.equal(vault.getMarkdownFiles().length, 30, 'no files deleted by the refused sync');

    await assert.rejects(
      () =>
        store.syncDelta(
          [],
          notes.map((entry) => entry.id),
        ),
      /refusing to delete 30 unauthorized notes/,
    );
    assert.equal(vault.getMarkdownFiles().length, 30, 'no files deleted by the refused delta');

    // Authorization is scoped to exact ids: authorizing only 10 of 30 still
    // leaves 20 unauthorized deletions — anomalous — and deletes nothing.
    await assert.rejects(
      () =>
        store.syncDelta(
          [],
          notes.map((entry) => entry.id),
          { authorizedDeletionIds: notes.slice(0, 10).map((entry) => entry.id) },
        ),
      /refusing to delete 20 unauthorized notes/,
    );
    assert.equal(vault.getMarkdownFiles().length, 30, 'partial authorization deletes nothing');

    // Deliberate permanent deletion of exactly the authorized ids passes.
    const result = await store.syncDelta(
      [],
      notes.map((entry) => entry.id),
      {
        authorizedDeletionIds: notes.map((entry) => entry.id),
      },
    );
    assert.equal(result.deleted, 30);
    assert.equal(vault.getMarkdownFiles().length, 0);
  } finally {
    restore();
  }
});

test('unindexed indexed-file removal stages instead of hard-deleting', async () => {
  const vault = fakeVault();
  const restore = installObsidianMock(vault);
  try {
    const { NoteFileStore } = await import('../src/storage');
    const { normalizeNote } = await import('../src/data');
    const store = new NoteFileStore({ vault, fileManager: vault.fileManager } as never, 'My Board');
    const only = normalizeNote(note({ id: 'solo', title: 'Solo', text: 'keep me recoverable' }));
    assert.ok(only);
    await store.sync([only]);
    const notePath = store.pathFor(only);
    assert.ok(notePath);

    // Simulate vault-index lag: the adapter sees the file, the index does not.
    const originalLookup = vault.getAbstractFileByPath.bind(vault);
    vault.getAbstractFileByPath = ((path: string) =>
      path === notePath ? null : originalLookup(path)) as typeof vault.getAbstractFileByPath;

    const result = await store.sync([], { authorizedDeletionIds: [only.id] });
    assert.equal(result.deleted, 1);
    assert.equal(await vault.adapter.exists(notePath), false, 'original path vacated');
    const staged = (await vault.adapter.list('My Board Removed')).files;
    assert.equal(staged.length, 1, 'file staged in the sibling Removed folder');
    assert.match(await vault.adapter.read(staged[0]), /keep me recoverable/);
  } finally {
    restore();
  }
});

test('a refused FileManager trash move aborts instead of reporting deletion', async () => {
  const vault = fakeVault();
  const restore = installObsidianMock(vault);
  try {
    const { NoteFileStore } = await import('../src/storage');
    const { normalizeNote } = await import('../src/data');
    const app = {
      vault,
      fileManager: { trashFile: async () => false },
    } as never;
    const store = new NoteFileStore(app, 'My Board');
    const only = normalizeNote(note({ id: 'trashfail', title: 'Trash fail' }));
    assert.ok(only);
    await store.sync([only]);
    const notePath = store.pathFor(only);
    assert.ok(notePath);
    await assert.rejects(
      () => store.sync([], { authorizedDeletionIds: [only.id] }),
      /could not move .* to the trash/,
    );
    assert.equal(await vault.adapter.exists(notePath), true, 'file remains when trash refuses');
    assert.ok(store.pathFor(only), 'path stays indexed after the refused removal');
  } finally {
    restore();
  }
});

test('version snapshots dedupe, order newest-first, prune, and read back', async () => {
  const vault = fakeVault();
  const restore = installObsidianMock(vault);
  try {
    const { NoteFileStore } = await import('../src/storage');
    const { normalizeNote } = await import('../src/data');
    const store = new NoteFileStore({ vault, fileManager: vault.fileManager } as never, 'My Board');
    assert.equal(store.historyFolderPath, 'My Board History');

    const v1 = normalizeNote(
      note({ id: 'hist', title: 'Draft one', text: 'first', updatedAt: 1000 }),
    );
    assert.ok(v1);
    await store.saveVersion(v1, 2);
    // Identical content (same updatedAt) dedupes instead of duplicating.
    await store.saveVersion(v1, 2);
    let versions = await store.listVersions('hist');
    assert.equal(versions.length, 1);
    assert.equal(versions[0].note.text, 'first');

    const v2 = normalizeNote({ ...v1, title: 'Draft two', text: 'second', updatedAt: 2000 });
    const v3 = normalizeNote({ ...v1, title: 'Draft three', text: 'third', updatedAt: 3000 });
    assert.ok(v2 && v3);
    await store.saveVersion(v2, 2);
    await store.saveVersion(v3, 2);

    versions = await store.listVersions('hist');
    // Cap of 2 pruned the oldest snapshot; newest comes first.
    assert.equal(versions.length, 2);
    assert.deepEqual(
      versions.map((entry) => entry.note.text),
      ['third', 'second'],
    );

    const restored = await store.readVersion(versions[1].path);
    assert.equal(restored?.text, 'second');
    assert.equal(restored?.id, 'hist');

    await store.deleteVersions('hist');
    assert.deepEqual(await store.listVersions('hist'), []);
  } finally {
    restore();
  }
});

test('sync conflict copies resolve losslessly into version history', async () => {
  const vault = fakeVault();
  const restore = installObsidianMock(vault);
  try {
    const { NoteFileStore } = await import('../src/storage');
    const { normalizeNote } = await import('../src/data');
    const store = new NoteFileStore({ vault, fileManager: vault.fileManager } as never, 'My Board');

    const main = normalizeNote(
      note({ id: 'cf', title: 'Real', text: 'newer text', updatedAt: 3000 }),
    );
    assert.ok(main);
    await store.sync([main]);

    const loser = normalizeNote({ ...main, text: 'older text', updatedAt: 1000 });
    assert.ok(loser);
    const conflictPath = 'My Board/Real (conflicted copy).md';
    await vault.adapter.write(conflictPath, store.serialize(loser));

    const loaded = await store.load();
    assert.equal(loaded.notes.length, 1);
    assert.equal(loaded.notes[0].text, 'newer text');
    assert.equal(loaded.resolvedConflicts, 1);
    assert.equal(
      await vault.adapter.exists(conflictPath),
      false,
      'conflict copy removed from notes folder',
    );

    const versions = await store.listVersions('cf');
    assert.equal(versions.length, 1);
    assert.equal(
      versions[0].note.text,
      'older text',
      'losing copy preserved as a version snapshot',
    );

    // An ordinary manual copy (no conflict naming) is reported but left alone.
    const manualPath = 'My Board/copy of Real.md';
    await vault.adapter.write(manualPath, store.serialize(loser));
    const reloaded = await store.load();
    assert.equal(reloaded.resolvedConflicts, 0);
    assert.equal(reloaded.conflicts, 1);
    assert.equal(await vault.adapter.exists(manualPath), true);
  } finally {
    restore();
  }
});

test('a winning conflict copy resolves the paired original too (no resurrection)', async () => {
  const vault = fakeVault();
  const restore = installObsidianMock(vault);
  try {
    const { NoteFileStore } = await import('../src/storage');
    const { normalizeNote } = await import('../src/data');
    const store = new NoteFileStore({ vault, fileManager: vault.fileManager } as never, 'My Board');

    const original = normalizeNote(
      note({ id: 'cf2', title: 'Real', text: 'older original', updatedAt: 1000 }),
    );
    assert.ok(original);
    await store.sync([original]);
    const originalPath = store.pathFor(original);
    assert.ok(originalPath);

    const winner = normalizeNote({ ...original, text: 'newer conflict text', updatedAt: 3000 });
    assert.ok(winner);
    const conflictPath = 'My Board/Real (conflicted copy).md';
    await vault.adapter.write(conflictPath, store.serialize(winner));

    const loaded = await store.load();
    assert.equal(loaded.notes.length, 1);
    assert.equal(loaded.notes[0].text, 'newer conflict text');
    assert.equal(loaded.resolvedConflicts, 1);
    const winnerPath = store.pathFor(loaded.notes[0]);
    assert.ok(winnerPath);
    assert.notEqual(winnerPath, conflictPath, 'winner moved to a canonical filename');
    // Exactly one file remains for the note, holding the WINNING content:
    // the loser is gone (or, when the canonical name is reused for the
    // winner, overwritten by the rename — never left as a stale copy).
    const folderFiles = (await vault.adapter.list('My Board')).files;
    assert.equal(folderFiles.length, 1, 'no paired stale file remains in the notes folder');
    const surviving = store.parse(await vault.adapter.read(folderFiles[0]), folderFiles[0]);
    assert.equal(surviving?.text, 'newer conflict text');

    const versions = await store.listVersions('cf2');
    assert.ok(
      versions.some((entry) => entry.note.text === 'older original'),
      'losing original preserved in version history',
    );

    // Edit the surviving note, then permanently delete it. Neither the
    // edited file nor the stale original may come back on the next load.
    const edited = normalizeNote({
      ...loaded.notes[0],
      text: 'edited after merge',
      updatedAt: 4000,
    });
    assert.ok(edited);
    await store.sync([edited]);
    await store.sync([], { authorizedDeletionIds: [edited.id] });
    assert.equal(await vault.adapter.exists(winnerPath), false);

    const store2 = new NoteFileStore(
      { vault, fileManager: vault.fileManager } as never,
      'My Board',
    );
    const reloaded = await store2.load();
    assert.equal(reloaded.notes.length, 0, 'deleted note does not resurrect from a stale file');
  } finally {
    restore();
  }
});

test('equal-timestamp duplicate groups resolve deterministically', async () => {
  const vault = fakeVault();
  const restore = installObsidianMock(vault);
  try {
    const { NoteFileStore } = await import('../src/storage');
    const { normalizeNote } = await import('../src/data');
    const store = new NoteFileStore({ vault, fileManager: vault.fileManager } as never, 'My Board');

    // Three copies of one note, all with the same updatedAt: the canonical
    // file (lexicographically first, and preferred over conflict-named
    // siblings) wins regardless of insertion or listing order.
    const canonical = normalizeNote(
      note({ id: 'multi', title: 'Real', text: 'canonical text', updatedAt: 5000 }),
    );
    assert.ok(canonical);
    await vault.createFolder('My Board');
    await vault.adapter.write(
      'My Board/Real (conflicted copy).md',
      store.serialize({ ...canonical, text: 'conflicted copy text' }),
    );
    await vault.adapter.write(
      'My Board/Real (conflict copy).md',
      store.serialize({ ...canonical, text: 'conflict copy text' }),
    );
    await store.sync([canonical]);

    const loaded = await store.load();
    assert.equal(loaded.notes.length, 1);
    assert.equal(loaded.notes[0].text, 'canonical text');
    assert.equal(loaded.resolvedConflicts, 2);
    assert.equal((await vault.adapter.list('My Board')).files.length, 1);

    // Repeat the load: the outcome is stable, nothing resurrects.
    const reloaded = await store.load();
    assert.equal(reloaded.notes.length, 1);
    assert.equal(reloaded.notes[0].text, 'canonical text');
    assert.equal(reloaded.conflicts, 0);
  } finally {
    restore();
  }
});

test('verify reports missing, orphaned and duplicate files', async () => {
  const vault = fakeVault();
  const restore = installObsidianMock(vault);
  try {
    const { NoteFileStore } = await import('../src/storage');
    const { normalizeNote } = await import('../src/data');
    const store = new NoteFileStore({ vault, fileManager: vault.fileManager } as never, 'My Board');
    const a = normalizeNote(note({ id: 'v1', title: 'V', updatedAt: 100 }));
    assert.ok(a);
    await store.sync([a]);
    await store.saveVersion(a, 5);

    let report = await store.verify();
    assert.equal(report.indexedNotes, 1);
    assert.equal(report.filesOnDisk, 1);
    assert.equal(report.missingFiles.length, 0);
    assert.equal(report.orphanFiles.length, 0);
    assert.equal(report.duplicateIds.length, 0);
    assert.equal(report.historySnapshots, 1);

    await vault.adapter.write('My Board/stray (abcd1234).md', 'plain stray text');
    report = await store.verify();
    assert.equal(report.orphanFiles.length, 1);
    assert.match(report.orphanFiles[0], /stray/);

    const mainPath = store.pathFor(a);
    assert.ok(mainPath);
    await vault.adapter.remove(mainPath);
    report = await store.verify();
    assert.deepEqual(report.missingFiles, [mainPath]);
  } finally {
    restore();
  }
});

test('deleteVersion removes one snapshot and refuses foreign paths', async () => {
  const vault = fakeVault();
  const restore = installObsidianMock(vault);
  try {
    const { NoteFileStore } = await import('../src/storage');
    const { normalizeNote } = await import('../src/data');
    const store = new NoteFileStore({ vault, fileManager: vault.fileManager } as never, 'My Board');
    const v1 = normalizeNote(note({ id: 'del', title: 'One', text: 'first', updatedAt: 1000 }));
    const v2 = normalizeNote(note({ id: 'del', title: 'Two', text: 'second', updatedAt: 2000 }));
    assert.ok(v1 && v2);
    await store.saveVersion(v1, 10);
    await store.saveVersion(v2, 10);
    let versions = await store.listVersions('del');
    assert.equal(versions.length, 2);

    // Foreign paths are refused and nothing is deleted.
    assert.equal(await store.deleteVersion('del', 'My Board/notes.md'), false);
    assert.equal(await store.deleteVersion('other-note', versions[0].path), false);
    assert.equal((await store.listVersions('del')).length, 2);

    // Deleting a real snapshot removes exactly that file.
    assert.equal(await store.deleteVersion('del', versions[0].path), true);
    versions = await store.listVersions('del');
    assert.equal(versions.length, 1);
    assert.equal(versions[0].note.text, 'first');
  } finally {
    restore();
  }
});

test('parse tolerates CRLF and UTF-8 BOM from Windows editors', async () => {
  const vault = fakeVault();
  const restore = installObsidianMock(vault);
  try {
    const { NoteFileStore } = await import('../src/storage');
    const { normalizeNote } = await import('../src/data');
    const store = new NoteFileStore({ vault, fileManager: vault.fileManager } as never, 'My Board');
    const original = normalizeNote(note({ id: 'win', title: 'Windows note', text: 'body text' }));
    assert.ok(original);
    const serialized = store.serialize(original);
    const lf = store.parse(serialized, 'My Board/win.md');
    assert.equal(lf?.title, 'Windows note');
    assert.equal(lf?.text, 'body text');
    const crlf = store.parse(serialized.replace(/\n/g, '\r\n'), 'My Board/win.md');
    assert.equal(crlf?.title, 'Windows note');
    assert.equal(crlf?.text, 'body text');
    const bom = store.parse(`\uFEFF${serialized}`, 'My Board/win.md');
    assert.equal(bom?.title, 'Windows note');
    const bomCrlf = store.parse(`\uFEFF${serialized.replace(/\n/g, '\r\n')}`, 'My Board/win.md');
    assert.equal(bomCrlf?.id, 'win');
    assert.equal(bomCrlf?.text, 'body text');
  } finally {
    restore();
  }
});

test('conflict-copy detection is restricted to known sync-client suffixes', async () => {
  const restore = installObsidianMock(fakeVault());
  try {
    const { isConflictCopyPath } = await import('../src/storage');
    assert.equal(isConflictCopyPath('My Board/A.sync-conflict-20261207-120000-ABCDEFG.md'), true);
    assert.equal(isConflictCopyPath("My Board/A (Bob's conflicted copy 2026-12-07).md"), true);
    assert.equal(
      isConflictCopyPath('My Board/A (SFConflict user@example.com 2026-12-07-12-00-00).md'),
      true,
    );
    assert.equal(isConflictCopyPath('My Board/A (conflict copy 2).md'), true);
    assert.equal(isConflictCopyPath('My Board/Conflict resolution.md'), false);
    assert.equal(isConflictCopyPath('My Board/Conflicted feelings.md'), false);
    assert.equal(isConflictCopyPath('My Board/Conflict.md'), false);
  } finally {
    restore();
  }
});

test('hand-written Obsidian YAML frontmatter survives load, edit and reload', async () => {
  const vault = fakeVault();
  const restore = installObsidianMock(vault);
  try {
    const { NoteFileStore } = await import('../src/storage');
    const store = new NoteFileStore({ vault, fileManager: vault.fileManager } as never, 'My Board');
    await vault.createFolder('My Board');
    const path = 'My Board/Handwritten (hand1234).md';
    await vault.adapter.write(
      path,
      [
        '---',
        '# a user comment Obsidian keeps',
        'my-board: 1',
        'id: handwritten-1',
        'title: "Quoted: with colon"',
        'created: 1700000000000',
        'updated: 1700000002000',
        'color: blue',
        'pinned: false',
        'archived: false',
        'trashed: false',
        'labels: [Work, travel]',
        'checklist: []',
        'attachments: []',
        'reminderRepeat: none',
        'sortOrder: -1700000002000',
        'publishDate: 2026-01-05',
        'rating: 4.5',
        'counter: 7',
        'quoted: "a: b # not a comment"',
        "singleQuoted: 'it''s fine'",
        'customList: [one, 2, true]',
        'nested:',
        '  inner: { deep: [1, 2] }',
        '  note: |',
        '    line one',
        '    line two',
        '---',
        '',
        'Body text.',
        '',
      ].join('\n'),
    );

    const loaded = await store.load();
    assert.equal(loaded.notes.length, 1);
    const parsed = loaded.notes[0];
    assert.equal(parsed.title, 'Quoted: with colon');
    assert.deepEqual(parsed.labels, ['Work', 'travel']);
    assert.equal(parsed.extraFrontmatter?.rating, 4.5);
    assert.equal(parsed.extraFrontmatter?.counter, 7);
    assert.equal(parsed.extraFrontmatter?.quoted, 'a: b # not a comment');
    assert.equal(parsed.extraFrontmatter?.singleQuoted, "it's fine");
    assert.deepEqual(parsed.extraFrontmatter?.customList, ['one', 2, true]);
    assert.deepEqual(parsed.extraFrontmatter?.nested, {
      inner: { deep: [1, 2] },
      note: 'line one\nline two\n',
    });
    assert.ok(parsed.extraFrontmatter?.publishDate !== undefined);

    // Edit + save through the store, then reload from disk: custom values
    // must survive semantically (exact YAML styling may be normalized).
    const edited = { ...parsed, text: 'Edited body.', updatedAt: 1700000009000 };
    await store.sync([edited]);
    const store2 = new NoteFileStore(
      { vault, fileManager: vault.fileManager } as never,
      'My Board',
    );
    const reloaded = await store2.load();
    assert.equal(reloaded.notes.length, 1);
    assert.equal(reloaded.notes[0].text, 'Edited body.');
    assert.deepEqual(reloaded.notes[0].extraFrontmatter?.nested, {
      inner: { deep: [1, 2] },
      note: 'line one\nline two\n',
    });
    assert.deepEqual(reloaded.notes[0].extraFrontmatter?.customList, ['one', 2, true]);
    assert.equal(reloaded.notes[0].extraFrontmatter?.quoted, 'a: b # not a comment');
  } finally {
    restore();
  }
});

test('the Private label alone reconstructs private status on load', async () => {
  const vault = fakeVault();
  const restore = installObsidianMock(vault);
  try {
    const { NoteFileStore } = await import('../src/storage');
    const store = new NoteFileStore({ vault, fileManager: vault.fileManager } as never, 'My Board');
    await vault.createFolder('My Board');
    // Externally edited file: Private tag present, privateNote flag absent.
    await vault.adapter.write(
      'My Board/Tagged (tagged12).md',
      [
        '---',
        'my-board: 1',
        'id: tagged-1',
        'title: Tagged only',
        'created: 1700000000000',
        'updated: 1700000001000',
        'color: default',
        'pinned: false',
        'archived: false',
        'trashed: false',
        'labels:',
        '  - Private',
        'checklist:',
        'attachments:',
        'reminderRepeat: none',
        'sortOrder: -1700000001000',
        '---',
        '',
        'Tagged body.',
        '',
      ].join('\n'),
    );
    const loaded = await store.load();
    assert.equal(loaded.notes.length, 1);
    assert.equal(loaded.notes[0].privateNote, true, 'Private tag alone vaults the note');
  } finally {
    restore();
  }
});

test('foreign Obsidian frontmatter survives adoption, edits and a reload', async () => {
  const vault = fakeVault();
  const restore = installObsidianMock(vault);
  try {
    const { NoteFileStore } = await import('../src/storage');
    const store = new NoteFileStore({ vault, fileManager: vault.fileManager } as never, 'My Board');
    await vault.createFolder('My Board');
    const source = {
      tags: ['travel', 2026],
      aliases: ['Holiday'],
      cssclasses: 'wide',
      custom: { nested: { a: 1 } },
      status: 'In progress',
      priority: 'high',
      created: '2026-01-05',
      id: 'external-id',
      'my-board': 'third-party-property',
    };
    await vault.adapter.write(
      'My Board/Trip.md',
      `---\n${JSON.stringify(source)}\n---\n\nPack bags\n`,
    );
    const loaded = await store.load();
    assert.equal(loaded.errors, 0);
    assert.equal(loaded.adopted, 1);
    const adopted = loaded.notes[0];
    assert.equal(adopted.title, 'Trip');
    assert.equal(adopted.text, 'Pack bags');
    assert.deepEqual(adopted.extraFrontmatter?.tags, ['travel', 2026]);
    assert.deepEqual(adopted.extraFrontmatter?.aliases, ['Holiday']);
    assert.equal(adopted.extraFrontmatter?.cssclasses, 'wide');
    assert.deepEqual(adopted.extraFrontmatter?.custom, { nested: { a: 1 } });
    assert.equal(adopted.extraFrontmatter?.mb_original_status, 'In progress');
    assert.equal(adopted.extraFrontmatter?.mb_original_priority, 'high');
    assert.equal(adopted.extraFrontmatter?.mb_original_created, '2026-01-05');
    assert.equal(adopted.extraFrontmatter?.mb_original_id, 'external-id');
    assert.equal(adopted.extraFrontmatter?.['mb_original_my-board'], 'third-party-property');

    adopted.text = 'Pack bags and passport';
    adopted.updatedAt += 1;
    await store.sync([adopted]);
    const written = vault.files.get('My Board/Trip.md')!.content;
    assert.match(written, /^tags:/m);
    assert.match(written, /Holiday/);
    assert.match(written, /^custom:/m);
    assert.match(written, /nested:/);
    assert.match(written, /mb_original_status/);
    assert.match(written, /Pack bags and passport/);

    const secondStore = new NoteFileStore(
      { vault, fileManager: vault.fileManager } as never,
      'My Board',
    );
    const reloaded = await secondStore.load();
    assert.deepEqual(reloaded.notes[0].extraFrontmatter, adopted.extraFrontmatter);
  } finally {
    restore();
  }
});

test('malformed frontmatter is reported and the original file is not modified or deleted', async () => {
  const vault = fakeVault();
  const restore = installObsidianMock(vault);
  try {
    const { NoteFileStore } = await import('../src/storage');
    const store = new NoteFileStore({ vault, fileManager: vault.fileManager } as never, 'My Board');
    await vault.createFolder('My Board');
    const path = 'My Board/Broken.md';
    const original = '---\nmy-board: 1\ntitle: "unterminated\n---\n\nDo not lose this\n';
    await vault.adapter.write(path, original);
    const loaded = await store.load();
    assert.equal(loaded.notes.length, 0);
    assert.equal(loaded.errors, 1);
    assert.deepEqual(loaded.unreadable, [path]);
    await store.sync(loaded.notes);
    assert.equal(vault.files.get(path)?.content, original);
  } finally {
    restore();
  }
});

test('a leading Markdown thematic break is not mistaken for YAML frontmatter', async () => {
  const vault = fakeVault();
  const restore = installObsidianMock(vault);
  try {
    const { NoteFileStore } = await import('../src/storage');
    const store = new NoteFileStore({ vault, fileManager: vault.fileManager } as never, 'My Board');
    await vault.createFolder('My Board');
    await vault.adapter.write('My Board/Rule.md', '---\n\nHeading\n\n---\nafter the rule\n');
    const loaded = await store.load();
    assert.equal(loaded.errors, 0);
    assert.equal(loaded.notes.length, 1);
    assert.match(loaded.notes[0].text, /Heading/);
    assert.match(loaded.notes[0].text, /after the rule/);
  } finally {
    restore();
  }
});

test('a YAML comment before the first key does not prevent frontmatter detection', async () => {
  const vault = fakeVault();
  const restore = installObsidianMock(vault);
  try {
    const { NoteFileStore } = await import('../src/storage');
    const store = new NoteFileStore({ vault, fileManager: vault.fileManager } as never, 'My Board');
    await vault.createFolder('My Board');
    await vault.adapter.write(
      'My Board/Commented.md',
      '---\n# note metadata\n{\n"tags": ["kept"]\n}\n---\n\nBody\n',
    );
    const loaded = await store.load();
    assert.equal(loaded.notes.length, 1);
    assert.deepEqual(loaded.notes[0].extraFrontmatter?.tags, ['kept']);
    assert.equal(loaded.notes[0].text, 'Body');
  } finally {
    restore();
  }
});

test('extra frontmatter cannot override plugin-owned fields', async () => {
  const vault = fakeVault();
  const restore = installObsidianMock(vault);
  try {
    const { NoteFileStore } = await import('../src/storage');
    const { normalizeNote } = await import('../src/data');
    const store = new NoteFileStore({ vault, fileManager: vault.fileManager } as never, 'My Board');
    const original = normalizeNote(
      note({ extraFrontmatter: { id: 'forged', title: 'Forged', 'my-board': 99, tags: ['work'] } }),
    );
    assert.ok(original);
    const serialized = store.serialize(original);
    assert.match(serialized, /^id: n1$/m);
    assert.match(serialized, /^title: Groceries$/m);
    assert.doesNotMatch(serialized, /forged|Forged|99/);
    assert.match(serialized, /^tags:/m);
  } finally {
    restore();
  }
});

test('sync writes changed content even when the updatedAt timestamp is unchanged', async () => {
  const vault = fakeVault();
  const restore = installObsidianMock(vault);
  try {
    const { NoteFileStore } = await import('../src/storage');
    const { normalizeNote } = await import('../src/data');
    const store = new NoteFileStore({ vault, fileManager: vault.fileManager } as never, 'My Board');
    const original = normalizeNote(note({ id: 'same-time', title: 'Same timestamp' }));
    assert.ok(original);
    await store.migrate([original]);
    original.text = 'Changed while timestamp stayed fixed';
    const result = await store.sync([original]);
    assert.equal(result.written, 1);
    const path = store.pathFor(original);
    assert.ok(path);
    assert.match(vault.files.get(path)!.content, /Changed while timestamp stayed fixed/);
  } finally {
    restore();
  }
});

test('a future My Board file format is reported and left untouched', async () => {
  const vault = fakeVault();
  const restore = installObsidianMock(vault);
  try {
    const { NoteFileStore } = await import('../src/storage');
    const store = new NoteFileStore({ vault, fileManager: vault.fileManager } as never, 'My Board');
    await vault.createFolder('My Board');
    const path = 'My Board/Future.md';
    const original =
      '---\n{\n  "my-board": 2,\n  "title": "Future schema"\n}\n---\n\nKeep untouched\n';
    await vault.adapter.write(path, original);
    const loaded = await store.load();
    assert.equal(loaded.notes.length, 0);
    assert.deepEqual(loaded.unreadable, [path]);
    await store.sync(loaded.notes);
    assert.equal(vault.files.get(path)?.content, original);
  } finally {
    restore();
  }
});
