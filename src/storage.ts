/**
 * @fileoverview Markdown-file note storage: serialization, loading, atomic writes, conflict
 * resolution and version snapshots.
 */

import { normalizePath, parseYaml, stringifyYaml, TFile, type App } from 'obsidian';

import { normalizeNote } from './data';
import { DATA_VERSION, type Note } from './types';
import { mimeFromName, safeFileName } from './util';
import { shouldYield, yieldToEventLoop } from './performance';

const FILE_MARKER = 'my-board';
const FILE_FORMAT = 1;
// Adapt vault I/O concurrency to the device: enough parallel reads for desktop
// SSDs without flooding mobile webviews with dozens of simultaneous requests.
const READ_CONCURRENCY =
  typeof navigator === 'undefined'
    ? 16
    : Math.max(6, Math.min(24, (navigator.hardwareConcurrency || 4) * 2));

/** The result of loading every note file from the vault folder. */
export interface LoadedVaultNotes {
  notes: Note[];
  /** Duplicate-id files seen (sync conflict copies and manual copies). */
  conflicts: number;
  /** Conflict copies resolved losslessly into version history. */
  resolvedConflicts: number;
  adopted: number;
  errors: number;
  /** Paths whose YAML/frontmatter could not be read; the original files are left untouched. */
  unreadable: string[];
}

/** Diagnostics comparing the in-memory index with the files on disk. */
export interface StorageVerification {
  indexedNotes: number;
  filesOnDisk: number;
  missingFiles: string[];
  orphanFiles: string[];
  duplicateIds: string[];
  historySnapshots: number;
  notesFolder: string;
  historyFolder: string;
}

/** Filenames produced by Obsidian Sync / Syncthing when a file changed on two devices. */
export function isConflictCopyPath(path: string): boolean {
  const base = (path.split('/').pop() ?? path).replace(/\.md$/i, '');
  // Match concrete sync-client suffixes only. A note named `Conflict`,
  // `Conflict resolution`, or `conflicted` must never be treated as disposable.
  return (
    /\.sync-conflict-\d{8}-\d{6}-[a-z0-9]+$/i.test(base) ||
    /\s+\([^)]*\bconflicted copy\b[^)]*\)$/i.test(base) ||
    /\s+\(sfconflict\b[^)]*\)$/i.test(base) ||
    /\s+\(conflict copy(?: \d+)?\)$/i.test(base)
  );
}

const MANAGED_FRONTMATTER_KEYS = new Set([
  FILE_MARKER,
  'id',
  'title',
  'created',
  'updated',
  'color',
  'pinned',
  'archived',
  'trashed',
  'labels',
  'checklist',
  'attachments',
  'reminderRepeat',
  'reminderNotified',
  'reminderFollowUpNotified',
  'sortOrder',
  'keepId',
  'syncId',
  'syncServerId',
  'syncTextId',
  'cardSize',
  'whiteboard',
  'status',
  'priority',
  'locked',
  'privateNote',
  'reminderAt',
  'reminderAnchorDay',
  'reminderAnchorMonth',
  'reminderFollowUpAt',
  'reminderLastFiredAt',
  'trashedAt',
  'trashedFromArchived',
]);

function hasFrontmatterCandidate(content: string): boolean {
  const text = content.startsWith('\uFEFF') ? content.slice(1) : content;
  const lines = text.split(/\r?\n/);
  if (lines[0]?.trim() !== '---') return false;
  const closing = lines.findIndex((line, index) => index > 0 && line.trim() === '---');
  if (closing < 0) return false;
  // Skip YAML comments and blank lines, but accept a key after either. This
  // still distinguishes a normal Markdown rule (`---` + blank/body) from a
  // delimited frontmatter block, including one whose first line is a comment.
  return lines.slice(1, closing).some((line) => {
    const candidate = line.trim();
    if (!candidate || candidate.startsWith('#')) return false;
    // YAML block mappings and valid JSON-style flow mappings are both common
    // Obsidian frontmatter forms.
    return /^[{[]/.test(candidate) || /^[\w"'][^:\r\n]*\s*:/.test(candidate);
  });
}

function preserveForeignFrontmatter(record: Record<string, unknown>): Record<string, unknown> {
  const extras: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (key === 'title') continue;
    let target = key;
    if (MANAGED_FRONTMATTER_KEYS.has(key)) {
      target = `mb_original_${key}`;
      let suffix = 2;
      while (
        Object.prototype.hasOwnProperty.call(record, target) ||
        Object.prototype.hasOwnProperty.call(extras, target)
      ) {
        target = `mb_original_${key}_${suffix}`;
        suffix += 1;
      }
    }
    extras[target] = value;
  }
  return extras;
}

/** Options for note-file loading and migration progress callbacks. */
export interface NoteFileStoreOptions {
  onProgress?: (done: number, total: number) => void;
  /**
   * Exact note ids the caller has explicitly confirmed for permanent
   * deletion (Empty Trash after confirmation, retention purge). Only these
   * ids may pass the circuit breaker; unrelated deletions in the same save
   * stay unauthorized and keep the breaker armed.
   */
  authorizedDeletionIds?: readonly string[];
}

/**
 * Deletion circuit breaker predicate: a reconciliation that would delete
 * many previously indexed notes at once reflects a broken
 * in-memory state (the class of failure behind the 2026-12-07 archived-flag
 * incident), never ordinary use. Small vaults and ordinary single-note
 * deletions are unaffected.
 */
export function isAnomalousDeletionCount(deleteCount: number, indexedCount: number): boolean {
  if (deleteCount <= 0 || indexedCount <= 0) return false;
  // A complete wipe is anomalous at every board size, small vaults included.
  if (deleteCount >= indexedCount) return true;
  if (indexedCount < 20) return false;
  return (
    deleteCount >= 1000 ||
    (deleteCount > 25 && deleteCount > indexedCount * 0.1) ||
    (deleteCount >= 10 && deleteCount >= indexedCount * 0.5)
  );
}

/** Metadata and parsed content of one version-history snapshot. */
export interface NoteVersionInfo {
  /** Vault path of the snapshot file. */
  path: string;
  /** When this content was the note's live state (its updatedAt then). */
  savedAt: number;
  /** The parsed snapshot note. */
  note: Note;
}

/**
 * One Markdown file per note. Markdown is the source of truth, so any vault
 * sync (Obsidian Sync, Syncthing, iCloud, a git checkout) moves notes in both
 * directions without a custom server. data.json only holds settings/labels.
 */
export class NoteFileStore {
  readonly app: App;
  folder: string;
  private paths = new Map<string, string>();
  private lastUpdated = new Map<string, number>();
  private lastContent = new Map<string, string>();
  private migrating = false;

  constructor(app: App, folder: string) {
    this.app = app;
    this.folder = this.normalizeFolder(folder);
  }

  get noteCount(): number {
    return this.paths.size;
  }

  get folderPath(): string {
    return this.folder;
  }

  pathFor(note: Note): string | undefined {
    return this.paths.get(note.id);
  }

  private normalizeFolder(folder: string): string {
    const cleaned = (folder || 'My Board')
      .replace(/\\/g, '/')
      .split('/')
      .map((part) => part.trim())
      .filter((part) => part && part !== '.' && part !== '..')
      .join('/');
    return normalizePath(cleaned || 'My Board');
  }

  isMarkdownFile(file: TFile): boolean {
    return file.extension === 'md' && file.path.startsWith(`${this.folder}/`);
  }

  private async ensureFolder(): Promise<void> {
    const existing = this.app.vault.getAbstractFileByPath(this.folder);
    if (existing instanceof TFile) {
      // A file is occupying the configured folder name. Use a safe sibling.
      this.folder = this.normalizeFolder(`${this.folder} Notes`);
    }
    await this.ensureDirectory(this.folder);
  }

  private async ensureDirectory(path: string): Promise<void> {
    const parts = path.split('/');
    let current = '';
    for (const part of parts) {
      current = current ? `${current}/${part}` : part;
      if (this.app.vault.getAbstractFileByPath(current)) continue;
      // At startup the vault index can lag behind the adapter, so trust the
      // adapter before attempting a create; "Folder already exists" is success.
      if (await this.app.vault.adapter.exists(current)) continue;
      try {
        await this.app.vault.createFolder(current);
      } catch (error) {
        if (await this.app.vault.adapter.exists(current)) continue;
        if (/already exists/i.test(error instanceof Error ? error.message : String(error))) {
          continue;
        }
        throw error;
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Version history snapshots
  //
  // Each snapshot is a full note file (same frontmatter format) stored under
  // "<notes folder> History/<note id>/<updatedAt>-<length>.md", so history
  // syncs with the vault like everything else and can be browsed as plain
  // Markdown in Obsidian itself.
  // ---------------------------------------------------------------------------

  get historyFolderPath(): string {
    const slash = this.folder.lastIndexOf('/');
    const parent = slash >= 0 ? this.folder.slice(0, slash + 1) : '';
    const base = this.folder.slice(parent.length);
    return normalizePath(`${parent}${base} History`);
  }

  private historyDirFor(noteId: string): string {
    const safe = noteId.replace(/[^a-zA-Z0-9-]/g, '').slice(0, 64) || 'note';
    return normalizePath(`${this.historyFolderPath}/${safe}`);
  }

  /**
   * Snapshot a note's current contents. Identical consecutive content is
   * deduped; the oldest snapshots are pruned beyond `limit`.
   */
  async saveVersion(note: Note, limit = 50): Promise<string | null> {
    const adapter = this.app.vault.adapter;
    const dir = this.historyDirFor(note.id);
    await this.ensureDirectory(dir);
    const content = this.serialize(note);

    let existing: string[];
    try {
      existing = (await adapter.list(dir)).files.sort();
    } catch {
      existing = [];
    }
    if (existing.length) {
      const newest = existing[existing.length - 1];
      try {
        if ((await adapter.read(newest)) === content) return newest;
      } catch {
        // Unreadable newest snapshot: fall through and write a fresh one.
      }
    }

    const stamp = String(note.updatedAt).padStart(13, '0');
    let path = normalizePath(`${dir}/${stamp}-${content.length}.md`);
    let suffix = 2;
    while (await adapter.exists(path)) {
      path = normalizePath(`${dir}/${stamp}-${content.length}-${suffix}.md`);
      suffix += 1;
    }
    await adapter.write(path, content);

    try {
      const all = (await adapter.list(dir)).files.sort();
      const excess = all.length - Math.max(1, Math.floor(limit) || 1);
      for (let i = 0; i < excess; i += 1) await adapter.remove(all[i]);
    } catch {
      // Pruning is best-effort; a failed prune never blocks the snapshot.
    }
    return path;
  }

  /** All snapshots for a note, newest first. */
  async listVersions(noteId: string): Promise<NoteVersionInfo[]> {
    const adapter = this.app.vault.adapter;
    const dir = this.historyDirFor(noteId);
    let files: string[];
    try {
      files = (await adapter.list(dir)).files.sort().reverse();
    } catch {
      return [];
    }
    const loaded = await mapLimit(files, READ_CONCURRENCY, async (path) => {
      try {
        const note = this.parse(await adapter.read(path), path);
        return note ? { path, savedAt: note.updatedAt, note } : null;
      } catch {
        return null;
      }
    });
    return loaded.filter((entry): entry is NoteVersionInfo => entry !== null);
  }

  async readVersion(path: string): Promise<Note | null> {
    try {
      return this.parse(await this.app.vault.adapter.read(path), path);
    } catch {
      return null;
    }
  }

  /**
   * Delete one snapshot. The path must live inside this note's history
   * folder — anything else is refused, so a stray or crafted path can
   * never delete unrelated vault files.
   */
  async deleteVersion(noteId: string, path: string): Promise<boolean> {
    const dir = this.historyDirFor(noteId);
    const normalized = normalizePath(path);
    if (!normalized.startsWith(`${dir}/`)) return false;
    try {
      await this.app.vault.adapter.remove(normalized);
      return true;
    } catch {
      return false;
    }
  }

  async deleteVersions(noteId: string): Promise<void> {
    const dir = this.historyDirFor(noteId);
    try {
      await this.app.vault.adapter.rmdir(dir, true);
    } catch {
      try {
        await this.app.vault.adapter.remove(dir);
      } catch {
        // Already gone (or never existed) — nothing to clean up.
      }
    }
  }

  async countHistorySnapshots(): Promise<number> {
    const adapter = this.app.vault.adapter;
    try {
      const folders = (await adapter.list(this.historyFolderPath)).folders;
      let total = 0;
      for (const folder of folders) {
        total += (await adapter.list(folder)).files.length;
      }
      return total;
    } catch {
      return 0;
    }
  }

  /**
   * Compare the in-memory index against what is on disk: missing
   * files (indexed but gone), orphans (on disk but not indexed, e.g.
   * leftover conflict copies), and duplicate note ids.
   */
  async verify(): Promise<StorageVerification> {
    const adapter = this.app.vault.adapter;
    let diskFiles: string[];
    try {
      diskFiles = (await adapter.list(this.folder)).files.filter((path) => /\.md$/i.test(path));
    } catch {
      diskFiles = [];
    }
    const diskSet = new Set(diskFiles);
    const indexedPaths = new Set(this.paths.values());
    const missingFiles = [...indexedPaths].filter((path) => !diskSet.has(path));
    const orphanFiles = diskFiles.filter((path) => !indexedPaths.has(path));

    const idCounts = new Map<string, number>();
    await mapLimit(diskFiles, READ_CONCURRENCY, async (path) => {
      try {
        const note = this.parse(await adapter.read(path), path);
        if (note) idCounts.set(note.id, (idCounts.get(note.id) ?? 0) + 1);
      } catch {
        // Unreadable files surface as orphans above.
      }
    });

    return {
      indexedNotes: this.paths.size,
      filesOnDisk: diskFiles.length,
      missingFiles,
      orphanFiles,
      duplicateIds: [...idCounts.entries()].filter(([, count]) => count > 1).map(([id]) => id),
      historySnapshots: await this.countHistorySnapshots(),
      notesFolder: this.folder,
      historyFolder: this.historyFolderPath,
    };
  }

  // ---------------------------------------------------------------------------
  // Serialization
  // ---------------------------------------------------------------------------

  serialize(note: Note): string {
    const frontmatter: Record<string, unknown> = {
      ...(note.extraFrontmatter ?? {}),
      [FILE_MARKER]: FILE_FORMAT,
      id: note.id,
      title: note.title,
      created: note.createdAt,
      updated: note.updatedAt,
      color: note.color,
      pinned: note.pinned,
      archived: note.archived,
      trashed: note.trashed,
      labels: note.labels,
      checklist: note.checklist.map((item) => ({
        id: item.id,
        text: item.text,
        checked: item.checked,
        indent: item.indent,
      })),
      attachments: note.attachments.map((item) => ({
        path: item.path,
        name: item.name,
        mime: item.mime,
      })),
      reminderRepeat: note.reminderRepeat,
      reminderNotified: note.reminderNotified,
      reminderFollowUpNotified: note.reminderFollowUpNotified,
      sortOrder: note.sortOrder,
    };
    if (note.keepId) frontmatter.keepId = note.keepId;
    if (note.syncId) frontmatter.syncId = note.syncId;
    if (note.syncServerId) frontmatter.syncServerId = note.syncServerId;
    if (note.syncTextId) frontmatter.syncTextId = note.syncTextId;
    if (note.cardSize) frontmatter.cardSize = note.cardSize;
    if (note.whiteboard) frontmatter.whiteboard = true;
    if (note.status) frontmatter.status = note.status;
    if (note.priority) frontmatter.priority = note.priority;
    if (note.locked) frontmatter.locked = true;
    if (note.privateNote) frontmatter.privateNote = true;
    if (note.reminderAt) frontmatter.reminderAt = note.reminderAt;
    if (note.reminderAnchorDay !== undefined) {
      frontmatter.reminderAnchorDay = note.reminderAnchorDay;
    }
    if (note.reminderAnchorMonth !== undefined) {
      frontmatter.reminderAnchorMonth = note.reminderAnchorMonth;
    }
    if (note.reminderFollowUpAt) {
      frontmatter.reminderFollowUpAt = note.reminderFollowUpAt;
    }
    if (note.reminderLastFiredAt !== undefined) {
      frontmatter.reminderLastFiredAt = note.reminderLastFiredAt;
    }
    if (note.trashedAt !== undefined) frontmatter.trashedAt = note.trashedAt;
    if (note.trashedFromArchived) frontmatter.trashedFromArchived = true;

    const yaml = stringifyYaml(frontmatter).trimEnd();
    const body = note.text.replace(/\s+$/, '');
    return `---\n${yaml}\n---\n\n${body}${body ? '\n' : ''}`;
  }

  private parseWithMetadata(
    content: string,
    path: string,
  ): { note: Note; adopted: boolean } | null {
    // Files edited with Windows tools often carry a UTF-8 BOM and CRLF.
    const text = content.startsWith('\uFEFF') ? content.slice(1) : content;
    const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
    if (!match) return null;
    let data: unknown;
    try {
      data = parseYaml(match[1]);
    } catch {
      return null;
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    const record = data as Record<string, unknown>;
    const marker = record[FILE_MARKER];
    const owned = marker === FILE_FORMAT;
    // A future My Board file format must be left untouched rather than
    // accidentally reinterpreted and rewritten by an older plugin release.
    if (typeof marker === 'number' && Number.isInteger(marker) && marker > FILE_FORMAT) {
      return null;
    }
    const body = text
      .slice(match[0].length)
      .replace(/^[ \t]*\r?\n/, '')
      .replace(/\s+$/, '');
    const titleValue = record.title;
    const foreignTitle =
      typeof titleValue === 'string' || typeof titleValue === 'number'
        ? String(titleValue)
        : (path.split('/').pop()?.replace(/\.md$/i, '').trim() ?? '');
    const extraFrontmatter = owned
      ? Object.fromEntries(
          Object.entries(record).filter(([key]) => !MANAGED_FRONTMATTER_KEYS.has(key)),
        )
      : preserveForeignFrontmatter(record);
    const rawNote: Record<string, unknown> = owned
      ? {
          id: record.id,
          keepId: record.keepId,
          syncId: record.syncId,
          syncServerId: record.syncServerId,
          syncTextId: record.syncTextId,
          cardSize: record.cardSize,
          whiteboard: record.whiteboard === true ? true : undefined,
          title: foreignTitle,
          text: body,
          color: record.color,
          pinned: record.pinned,
          archived: record.archived,
          trashed: record.trashed,
          labels: record.labels,
          checklist: record.checklist,
          attachments: record.attachments,
          reminderAt: record.reminderAt,
          reminderRepeat: record.reminderRepeat,
          reminderAnchorDay: record.reminderAnchorDay,
          reminderAnchorMonth: record.reminderAnchorMonth,
          reminderNotified: record.reminderNotified,
          reminderFollowUpAt: record.reminderFollowUpAt,
          reminderFollowUpNotified: record.reminderFollowUpNotified,
          reminderLastFiredAt: record.reminderLastFiredAt,
          createdAt: record.created,
          updatedAt: record.updated,
          sortOrder: record.sortOrder,
          trashedAt: record.trashedAt,
          trashedFromArchived: record.trashedFromArchived,
          locked: record.locked,
          privateNote: record.privateNote,
          status: record.status,
          priority: record.priority,
          extraFrontmatter,
        }
      : {
          // Foreign Obsidian notes get a fresh My Board id. Reserved keys are
          // kept under mb_original_* so conversion cannot overwrite user data.
          title: foreignTitle,
          text: body,
          extraFrontmatter,
        };
    const note = normalizeNote(rawNote, this.paths.size);
    return note ? { note, adopted: !owned } : null;
  }

  /** Parse a Markdown note while preserving foreign frontmatter. */
  parse(content: string, path: string): Note | null {
    return this.parseWithMetadata(content, path)?.note ?? null;
  }

  // ---------------------------------------------------------------------------
  // Load
  // ---------------------------------------------------------------------------

  async load(): Promise<LoadedVaultNotes> {
    await this.ensureFolder();
    const adapter = this.app.vault.adapter;
    // Reading through the adapter (not the vault index) makes startup and
    // external sync writes reliable: the index can lag behind the disk.
    let filePaths: string[];
    try {
      // Recursive walk: notes may live in subfolders of the managed folder
      // (the event path already accepts them; loading must agree, or a
      // nested note would vanish from the board on reload).
      filePaths = [];
      const seenFolders = new Set<string>([this.folder]);
      const queue = [this.folder];
      while (queue.length) {
        const folder = queue.shift() as string;
        const listing = await adapter.list(folder);
        for (const file of listing.files) {
          if (/\.md$/i.test(file)) filePaths.push(file);
        }
        for (const subfolder of listing.folders) {
          if (!seenFolders.has(subfolder)) {
            seenFolders.add(subfolder);
            queue.push(subfolder);
          }
        }
      }
    } catch (error) {
      console.warn('My Board: could not list the notes folder', error);
      filePaths = this.app.vault
        .getMarkdownFiles()
        .filter((file) => file.path.startsWith(`${this.folder}/`))
        .map((file) => file.path);
    }
    // Deterministic enumeration order: duplicate-id resolution (including
    // equal-timestamp ties) must not depend on adapter listing order, which
    // can differ across devices and filesystems.
    filePaths.sort();

    const byId = new Map<
      string,
      { note: Note; path: string; adopted: boolean; content: string; mtime: number }
    >();
    const losers: Array<{ note: Note; path: string }> = [];
    let conflicts = 0;
    let resolvedConflicts = 0;
    let adopted = 0;
    let errors = 0;
    const unreadable: string[] = [];

    const loaded = await mapLimit(filePaths, READ_CONCURRENCY, async (path) => {
      try {
        const content = await adapter.read(path);
        const indexed = this.app.vault.getAbstractFileByPath(path);
        const stat =
          indexed instanceof TFile ? indexed.stat : await adapter.stat(path).catch(() => null);
        const ctime = stat?.ctime ?? Date.now();
        const mtime = stat?.mtime ?? ctime;
        const hasFrontmatter = hasFrontmatterCandidate(content);
        if (hasFrontmatter) {
          const parsed = this.parseWithMetadata(content, path);
          if (!parsed) {
            errors += 1;
            unreadable.push(path);
            return null;
          }
          return { note: parsed.note, path, adopted: parsed.adopted, content, mtime };
        }
        // A plain Markdown file placed in the folder becomes a note. This is
        // what makes the folder two-way for hand-created Obsidian notes.
        const stem = path.split('/').pop()?.replace(/\.md$/i, '') ?? path;
        const title = stem.replace(/\s+\([a-z0-9-]{8,}\)$/i, '').trim();
        const note = normalizeNote(
          {
            title,
            text: content.replace(/\s+$/, ''),
            createdAt: ctime,
            updatedAt: mtime,
            sortOrder: -mtime,
          },
          0,
        );
        if (!note) return null;
        return { note, path, adopted: true, content, mtime };
      } catch (error) {
        console.warn(`My Board: could not read ${path}`, error);
        errors += 1;
        unreadable.push(path);
        return null;
      }
    });

    for (const entry of loaded) {
      if (!entry) continue;
      const previous = byId.get(entry.note.id);
      if (previous) {
        conflicts += 1;
        const entryWins =
          entry.note.updatedAt > previous.note.updatedAt ||
          (entry.note.updatedAt === previous.note.updatedAt &&
            isConflictCopyPath(previous.path) &&
            !isConflictCopyPath(entry.path));
        if (entryWins) {
          byId.set(entry.note.id, entry);
          losers.push({ note: previous.note, path: previous.path });
        } else {
          losers.push({ note: entry.note, path: entry.path });
        }
        continue;
      }
      byId.set(entry.note.id, entry);
    }

    // Lossless sync-conflict resolution, in BOTH directions: when a
    // duplicate-id group contains a sync conflict copy, every losing file in
    // that group is preserved as a version snapshot and removed from the
    // notes folder. Removing only files whose own names look like conflict
    // copies would leave the older original behind whenever the conflict
    // copy wins — an unindexed stale file that a later load (e.g. after the
    // surviving note is permanently deleted) would resurrect as a ghost note.
    // (Manual copies with ordinary names and no conflict sibling are left
    // untouched and reported, since they may be intentional.)
    for (const loser of losers) {
      const winner = byId.get(loser.note.id);
      const pairedWithConflict =
        isConflictCopyPath(loser.path) || (winner !== undefined && isConflictCopyPath(winner.path));
      if (!pairedWithConflict) continue;
      try {
        await this.saveVersion(loser.note, 50);
        await adapter.remove(loser.path);
        resolvedConflicts += 1;
      } catch (error) {
        console.warn(`My Board: could not resolve conflict copy ${loser.path}`, error);
      }
    }

    // A winning conflict copy keeps an ugly sync-client filename forever if
    // left alone; move it to the canonical note filename now that the losing
    // original is gone. Failure keeps the conflict path, which still loads
    // and saves correctly.
    for (const entry of byId.values()) {
      if (!isConflictCopyPath(entry.path)) continue;
      const shortId = entry.note.id.replace(/[^a-z0-9]/gi, '').slice(0, 8) || 'note';
      let candidate = normalizePath(`${this.folder}/${safeNoteStem(entry.note)} (${shortId}).md`);
      let guard = 2;
      while (candidate !== entry.path && (await adapter.exists(candidate).catch(() => false))) {
        candidate = normalizePath(
          `${this.folder}/${safeNoteStem(entry.note)} (${shortId}-${guard}).md`,
        );
        guard += 1;
      }
      if (candidate === entry.path) continue;
      try {
        await adapter.rename(entry.path, candidate);
        entry.path = candidate;
      } catch (error) {
        console.warn(`My Board: could not rename resolved conflict copy ${entry.path}`, error);
      }
    }

    const notes: Note[] = [];
    this.paths.clear();
    this.lastUpdated.clear();
    this.lastContent.clear();
    for (const [id, entry] of byId) {
      // Canonical updated-date rule (same as readFile), applied only to the
      // surviving copy AFTER duplicate resolution: an external body edit
      // does not change the frontmatter timestamp, so a newer file mtime
      // wins for display — but mtime must never override the frontmatter
      // timestamps that decide which duplicate copy wins.
      if (!entry.adopted && entry.mtime > entry.note.updatedAt) {
        entry.note.updatedAt = entry.mtime;
      }
      notes.push(entry.note);
      this.paths.set(id, entry.path);
      this.lastUpdated.set(id, entry.note.updatedAt);
      this.lastContent.set(id, entry.content);
      if (entry.adopted) {
        adopted += 1;
        // Add frontmatter now so metadata survives the next load.
        await this.writeNote(entry.note, entry.path);
      }
    }
    return { notes, conflicts, resolvedConflicts, adopted, errors, unreadable };
  }

  /**
   * First run after the JSON board: write every note once, keeping the data.json
   * notes in memory. Idempotent, so an interrupted migration can be retried.
   */
  async migrate(notes: Note[], options: NoteFileStoreOptions = {}): Promise<void> {
    await this.ensureFolder();
    this.migrating = true;
    let done = 0;
    try {
      for (const note of notes) {
        const path = this.pathFor(note) ?? this.choosePath(note);
        await this.writeNote(note, path);
        this.paths.set(note.id, path);
        this.lastUpdated.set(note.id, note.updatedAt);
        done += 1;
        if (options.onProgress && (done % 25 === 0 || done === notes.length)) {
          options.onProgress(done, notes.length);
        }
        if (shouldYield(done, 24)) await yieldToEventLoop();
      }
    } finally {
      this.migrating = false;
    }
  }

  private choosePath(note: Note): string {
    const existing = this.paths.get(note.id);
    if (existing) return existing;
    const stem = safeNoteStem(note);
    const shortId = note.id.replace(/[^a-z0-9]/gi, '').slice(0, 8) || Date.now().toString(36);
    let candidate = normalizePath(`${this.folder}/${stem} (${shortId}).md`);
    let guard = 2;
    while (this.app.vault.getAbstractFileByPath(candidate)) {
      candidate = normalizePath(`${this.folder}/${stem} (${shortId}-${guard}).md`);
      guard += 1;
    }
    return candidate;
  }

  /**
   * Crash-safe write: stage the new content in a sibling temp file, then
   * rename over the target. A crash mid-write can orphan a `.tmp-*` file
   * but can never truncate the live note. Falls back to a direct write
   * where rename-over-existing is unavailable.
   */
  private async writeViaTemp(path: string, content: string): Promise<boolean> {
    const adapter = this.app.vault.adapter;
    const tmp = normalizePath(`${path}.tmp-${Math.random().toString(36).slice(2, 9)}`);
    try {
      await adapter.write(tmp, content);
      await adapter.rename(tmp, path);
      return true;
    } catch {
      try {
        await adapter.remove(tmp);
      } catch {
        // Temp cleanup is best-effort.
      }
      return false;
    }
  }

  private async writeNote(note: Note, path: string, serializedContent?: string): Promise<void> {
    const content = serializedContent ?? this.serialize(note);
    const adapter = this.app.vault.adapter;
    const existing = this.app.vault.getAbstractFileByPath(path);
    if (existing instanceof TFile) {
      if ((await this.app.vault.cachedRead(existing)) !== content) {
        if (!(await this.writeViaTemp(path, content))) {
          await this.app.vault.modify(existing, content);
        }
      }
    } else if (await adapter.exists(path)) {
      // Early in startup the file can be on disk before the vault index knows
      // about it. Writing through the adapter avoids a duplicate-create error.
      if ((await adapter.read(path)) !== content) {
        if (!(await this.writeViaTemp(path, content))) await adapter.write(path, content);
      }
    } else {
      try {
        await this.app.vault.create(path, content);
      } catch (error) {
        if (!/already exists/i.test(error instanceof Error ? error.message : String(error))) {
          throw error;
        }
        if ((await adapter.read(path)) !== content) await adapter.write(path, content);
      }
    }
    this.paths.set(note.id, path);
    this.lastContent.set(note.id, content);
  }

  // ---------------------------------------------------------------------------
  // Save
  // ---------------------------------------------------------------------------

  /**
   * Removes one indexed note file. Indexed files go through Obsidian's
   * FileManager trash (the user's configured trash destination) rather than
   * a trace-free vault delete, so an erroneous removal stays recoverable
   * from the system trash; a refused trash move aborts loudly. Files the
   * vault index cannot resolve are staged in the Removed sibling folder.
   */
  private async removeIndexedFile(path: string): Promise<boolean> {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (file instanceof TFile && typeof this.app.fileManager?.trashFile === 'function') {
      const moved = await this.app.fileManager.trashFile(file);
      if (!moved) {
        throw new Error(`My Board: could not move ${path} to the trash`);
      }
      return true;
    }
    if (await this.app.vault.adapter.exists(path)) {
      // The vault index cannot resolve this previously indexed path (index
      // lag): never adapter.remove() it outright. Stage it in the sibling
      // "<notes> Removed" folder instead — outside the managed folder (so
      // it cannot resurrect as a note) but recoverable by hand.
      const stagingFolder = normalizePath(`${this.folder} Removed`);
      await this.ensureDirectory(stagingFolder);
      const stamp = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      const target = normalizePath(
        `${stagingFolder}/${stamp}-${path.split('/').pop() ?? 'note.md'}`,
      );
      await this.app.vault.adapter.rename(path, target);
      return true;
    }
    return false;
  }

  /** Write only notes whose updatedAt changed, plus delete removed notes. */
  async sync(
    notes: Note[],
    options: NoteFileStoreOptions = {},
  ): Promise<{ written: number; deleted: number }> {
    if (this.migrating) return { written: 0, deleted: 0 };
    await this.ensureFolder();
    const current = new Set(notes.map((note) => note.id));
    // Circuit breaker, checked before anything is written or deleted: an
    // anomalously large deletion set means the in-memory board is broken,
    // not that the user deleted half their vault in one save.
    const deletionCandidates = [...this.paths.keys()].filter((id) => !current.has(id));
    const authorizedIds = new Set(options.authorizedDeletionIds ?? []);
    const unauthorized = deletionCandidates.filter((id) => !authorizedIds.has(id));
    if (isAnomalousDeletionCount(unauthorized.length, this.paths.size)) {
      throw new Error(
        `My Board: refusing to delete ${unauthorized.length} unauthorized notes (${deletionCandidates.length} candidates) of ${this.paths.size} indexed notes in one save. ` +
          'The in-memory board looks incomplete; no files were changed.',
      );
    }
    let written = 0;
    let deleted = 0;
    let processed = 0;
    const adapter = this.app.vault.adapter;

    for (const note of notes) {
      const path = this.paths.get(note.id);
      const exists =
        !!path &&
        (this.app.vault.getAbstractFileByPath(path) instanceof TFile ||
          (await adapter.exists(path)));
      // Serialize even when updatedAt is unchanged: external frontmatter or
      // editor changes may legitimately retain a timestamp, so content remains
      // the authoritative no-op check.
      const content = this.serialize(note);
      if (path && exists && this.lastContent.get(note.id) === content) {
        this.lastUpdated.set(note.id, note.updatedAt);
        continue;
      }
      const target = path ?? this.choosePath(note);
      await this.writeNote(note, target, content);
      this.paths.set(note.id, target);
      this.lastUpdated.set(note.id, note.updatedAt);
      written += 1;
      if (options.onProgress && (written % 25 === 0 || written === notes.length)) {
        options.onProgress(written, notes.length);
      }
      processed += 1;
      if (shouldYield(processed, 48)) await yieldToEventLoop();
    }

    let deletedProcessed = 0;
    for (const [id, path] of [...this.paths]) {
      if (current.has(id)) continue;
      if (await this.removeIndexedFile(path)) deleted += 1;
      this.paths.delete(id);
      this.lastUpdated.delete(id);
      this.lastContent.delete(id);
      deletedProcessed += 1;
      if (shouldYield(deletedProcessed, 48)) await yieldToEventLoop();
    }
    return { written, deleted };
  }

  /**
   * Persist an explicit note delta without scanning or serializing the entire
   * board. Callers must supply every changed note and every deleted note id.
   * The full `sync()` path remains the safe reconciliation fallback.
   */
  async syncDelta(
    upserts: Note[],
    deletedIds: string[] = [],
    options: NoteFileStoreOptions = {},
  ): Promise<{ written: number; deleted: number }> {
    if (this.migrating) return { written: 0, deleted: 0 };
    await this.ensureFolder();
    // Same circuit breaker as sync(), checked before any write: an explicit
    // deletedIds list this large needs the caller's deliberate confirmation
    // (Empty Trash / retention purge), not a routine delta save.
    const existingDeletions = [...new Set(deletedIds)].filter((id) => this.paths.has(id));
    const authorizedIds = new Set(options.authorizedDeletionIds ?? []);
    const unauthorizedDeletions = existingDeletions.filter((id) => !authorizedIds.has(id));
    if (isAnomalousDeletionCount(unauthorizedDeletions.length, this.paths.size)) {
      throw new Error(
        `My Board: refusing to delete ${unauthorizedDeletions.length} unauthorized notes (${existingDeletions.length} candidates) of ${this.paths.size} indexed notes in one delta. ` +
          'No files were changed.',
      );
    }
    const adapter = this.app.vault.adapter;
    let written = 0;
    let deleted = 0;
    let processed = 0;

    // De-duplicate by id while preserving last-write-wins semantics.
    const uniqueUpserts = new Map(upserts.map((note) => [note.id, note]));
    for (const note of uniqueUpserts.values()) {
      const path = this.paths.get(note.id);
      const exists =
        !!path &&
        (this.app.vault.getAbstractFileByPath(path) instanceof TFile ||
          (await adapter.exists(path)));
      const content = this.serialize(note);
      if (path && exists && this.lastContent.get(note.id) === content) {
        this.lastUpdated.set(note.id, note.updatedAt);
      } else {
        const target = path ?? this.choosePath(note);
        await this.writeNote(note, target, content);
        this.paths.set(note.id, target);
        this.lastUpdated.set(note.id, note.updatedAt);
        written += 1;
      }
      processed += 1;
      if (shouldYield(processed, 24)) await yieldToEventLoop();
    }

    for (const id of new Set(deletedIds)) {
      const path = this.paths.get(id);
      if (!path) continue;
      if (await this.removeIndexedFile(path)) deleted += 1;
      this.paths.delete(id);
      this.lastUpdated.delete(id);
      this.lastContent.delete(id);
      processed += 1;
      if (shouldYield(processed, 24)) await yieldToEventLoop();
    }
    return { written, deleted };
  }

  forgetPath(path: string): string | undefined {
    for (const [id, current] of this.paths) {
      if (current !== path) continue;
      this.paths.delete(id);
      this.lastUpdated.delete(id);
      return id;
    }
    return undefined;
  }

  renamePath(oldPath: string, newPath: string): void {
    for (const [id, current] of this.paths) {
      if (current === oldPath) this.paths.set(id, newPath);
    }
  }

  async readFile(file: TFile): Promise<Note | null> {
    const adapter = this.app.vault.adapter;
    let content: string;
    try {
      content = await adapter.read(file.path);
    } catch {
      content = await this.app.vault.cachedRead(file);
    }
    const stat = (await adapter.stat(file.path)) ?? file.stat;
    const hasFrontmatter = hasFrontmatterCandidate(content);
    let note: Note | null;
    let adopted = !hasFrontmatter;
    if (hasFrontmatter) {
      const parsed = this.parseWithMetadata(content, file.path);
      note = parsed?.note ?? null;
      adopted = parsed?.adopted ?? false;
    } else {
      const title = fileStem(file)
        .replace(/\s+\([a-z0-9-]{8,}\)$/i, '')
        .trim();
      note = normalizeNote(
        {
          title,
          text: content.replace(/\s+$/, ''),
          createdAt: stat?.ctime ?? Date.now(),
          updatedAt: stat?.mtime ?? Date.now(),
          sortOrder: -(stat?.mtime ?? Date.now()),
        },
        0,
      );
    }
    if (!note) return null;

    const unchanged = this.lastContent.get(note.id) === content;
    if (!unchanged && (stat?.mtime ?? 0) > note.updatedAt) {
      // A body edit from Obsidian does not change the frontmatter timestamp.
      note.updatedAt = stat?.mtime ?? note.updatedAt;
    }
    if (adopted) {
      // Adopt a hand-created Markdown note (with or without frontmatter) by
      // adding My Board's marker while retaining all original user metadata.
      await this.writeNote(note, file.path);
    } else {
      this.lastContent.set(note.id, content);
    }
    this.paths.set(note.id, file.path);
    this.lastUpdated.set(note.id, note.updatedAt);
    return note;
  }

  markSaved(note: Note): void {
    this.paths.set(note.id, this.paths.get(note.id) ?? this.choosePath(note));
    this.lastUpdated.set(note.id, note.updatedAt);
  }

  isManaged(path: string): boolean {
    return path.startsWith(`${this.folder}/`);
  }
}

function fileStem(file: TFile): string {
  if (typeof file.basename === 'string' && file.basename) return file.basename;
  const name = file.name || file.path.split('/').pop() || '';
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
}

function safeNoteStem(note: Note): string {
  const candidate =
    note.title.trim() ||
    note.text.trim().split(/\r?\n/)[0] ||
    note.checklist.find((item) => item.text.trim())?.text.trim() ||
    note.attachments[0]?.name ||
    'Untitled note';
  const cleaned = safeFileName(candidate)
    .replace(/[#^[\]|]/g, ' ')
    .replace(/[. ]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 64);
  if (!cleaned) return `Untitled note ${note.id.slice(0, 8)}`;
  // Windows reserved device names must also be rejected.
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(cleaned)) return `${cleaned} note`;
  return cleaned;
}

/** Builds the YAML frontmatter record identifying a note file. */
export function noteFileHeader(note: Note): Record<string, unknown> {
  return {
    [FILE_MARKER]: FILE_FORMAT,
    format: DATA_VERSION,
    id: note.id,
  };
}

async function mapLimit<T, R>(
  items: T[],
  limit: number,
  mapper: (item: T) => Promise<R>,
): Promise<R[]> {
  const output = new Array<R>(items.length);
  let next = 0;
  let completed = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      output[index] = await mapper(items[index]);
      completed += 1;
      if (shouldYield(completed, 64)) await yieldToEventLoop();
    }
  });
  await Promise.all(workers);
  return output;
}

/** Returns the MIME type for an attachment file name. */
export function attachmentMime(name: string): string {
  return mimeFromName(name);
}
