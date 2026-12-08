/**
 * @fileoverview Google Keep sync client — a faithful TypeScript port of the wire
 * protocol used by the established unofficial Python client (gkeepapi):
 *
 *  1. Exchange a Google "master token" for a short-lived OAuth access
 *     token via gpsoauth's endpoint (`android.clients.google.com/auth`),
 *     impersonating the Android Keep app (app id + client signature are
 *     gkeepapi's published values).
 *  2. Sync notes/labels via `POST https://www.googleapis.com/notes/v1/changes`
 *     with `Authorization: OAuth <token>`, looping while the response says
 *     `truncated`. Nodes carry their own `baseVersion` for optimistic
 *     concurrency; deletes arrive as nodes without a `parentId`.
 *
 * There is **no official Google Keep API for personal accounts** (the
 * official Keep API is Workspace/Enterprise-only), which is why this
 * unofficial protocol exists. Design consequences:
 * - The master token grants full account access. It is stored only in
 *   device-local storage (never in the synced vault) and only when the
 *   user explicitly connects an account. Sync is off by default.
 * - Pull always snapshots local contents before overwriting, so a bad
 *   pull can never destroy local work.
 * - Push is manual-only and does not upload attachments (upstream
 *   gkeepapi leaves media upload unimplemented as well).
 *
 * The transport is injected so the whole client is unit-testable with
 * scripted responses; in the plugin it is Obsidian's `requestUrl`
 * (works on desktop Electron and Android/Capacitor HTTP alike).
 */

import { cloneNote } from './data';
import type { Note, NoteColor } from './types';

// ---------------------------------------------------------------------------
// Transport abstraction
// ---------------------------------------------------------------------------

/** One HTTP request issued by the sync client through its transport. */
export interface GoogleKeepHttpRequest {
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: string;
  form?: Record<string, string>;
  followRedirects?: boolean;
}

/** One HTTP response returned by the sync transport. */
export interface GoogleKeepHttpResponse {
  status: number;
  headers: Record<string, string>;
  text: string;
  bodyBytes?: ArrayBuffer;
}

/** Transport function that executes one sync HTTP request. */
export type GoogleKeepTransport = (
  request: GoogleKeepHttpRequest,
) => Promise<GoogleKeepHttpResponse>;

/** Signals that the server requires a full resync from cursor zero. */
export class GoogleKeepResyncRequiredError extends Error {
  constructor() {
    super('Google Keep requested a full resync.');
    this.name = 'GoogleKeepResyncRequiredError';
  }
}

// ---------------------------------------------------------------------------
// Timestamps & colors
// ---------------------------------------------------------------------------

const EPOCH_STAMP = '1970-01-01T00:00:00.000000Z';

/** Parses a Keep timestamp (RFC 3339 string or epoch value) to epoch milliseconds. */
export function parseKeepTimestamp(value: unknown): number {
  if (typeof value !== 'string' || !value) return 0;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : 0;
}

/** Formats epoch milliseconds as a Keep RFC 3339 timestamp string. */
export function formatKeepTimestamp(ms: number): string {
  const iso = new Date(ms || 0).toISOString();
  return iso.replace(/(\.\d{3})Z$/, '$1000Z');
}

const KEEP_TO_OURS: Record<string, NoteColor> = {
  DEFAULT: 'default',
  RED: 'coral',
  ORANGE: 'peach',
  YELLOW: 'sand',
  GREEN: 'mint',
  TEAL: 'sage',
  BLUE: 'blue',
  CERULEAN: 'blue',
  PURPLE: 'lavender',
  PINK: 'pink',
  BROWN: 'sand',
  GRAY: 'gray',
};

const OURS_TO_KEEP: Record<NoteColor, string> = {
  default: 'DEFAULT',
  coral: 'RED',
  peach: 'ORANGE',
  sand: 'YELLOW',
  mint: 'GREEN',
  sage: 'TEAL',
  blue: 'BLUE',
  lavender: 'PURPLE',
  pink: 'PINK',
  gray: 'GRAY',
};

/** Maps a Keep color value to the local color name. */
export function keepColorToOurs(color: unknown): NoteColor {
  return typeof color === 'string' ? (KEEP_TO_OURS[color.toUpperCase()] ?? 'default') : 'default';
}

/** Maps a local color name to the Keep color value. */
export function ourColorToKeep(color: NoteColor): string {
  return OURS_TO_KEEP[color] ?? 'DEFAULT';
}

// ---------------------------------------------------------------------------
// ID generation (gkeepapi formats)
// ---------------------------------------------------------------------------

function randomHex(length: number): string {
  let out = '';
  const chars = '0123456789abcdef';
  for (let i = 0; i < length; i += 1) out += chars[Math.floor(Math.random() * 16)];
  return out;
}

/** Generates a client node id in gkeepapi format. */
export function generateGoogleKeepClientId(nowMs = Date.now()): string {
  return `${nowMs.toString(16)}.${randomHex(16)}`;
}

/** Generates a label node id in gkeepapi format. */
export function generateGoogleKeepLabelId(nowMs = Date.now()): string {
  let suffix = '';
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  for (let i = 0; i < 12; i += 1) suffix += chars[Math.floor(Math.random() * 36)];
  return `tag.${suffix}.${nowMs.toString(16)}`;
}

// ---------------------------------------------------------------------------
// Parsing server nodes
// ---------------------------------------------------------------------------

/** A pulled binary attachment reference (image, drawing or file). */
export interface PulledBlobRef {
  blobNodeId: string;
  serverId?: string;
  parentServerId?: string;
  type: string;
  mimetype: string;
  drawingId?: string;
}

/** One pulled checklist item with its server sort key. */
export interface PulledListItem {
  id: string;
  text: string;
  checked: boolean;
  indent: number;
  sort: number;
}

/** A note or list pulled from the server, before local merging. */
export interface PulledNote {
  clientId: string;
  serverId?: string;
  kind: 'note' | 'list';
  title: string;
  text: string;
  textItemId?: string;
  items: PulledListItem[];
  color: string;
  pinned: boolean;
  archived: boolean;
  trashed: boolean;
  createdAt: number;
  updatedAt: number;
  editedAt: number;
  labelIds: string[];
  blobs: PulledBlobRef[];
  baseVersion?: number;
}

/** A label pulled from the server. */
export interface PulledLabel {
  id: string;
  name: string;
}

/** The parsed result of one changes response: notes, labels and truncation state. */
export interface ParsedChanges {
  notes: PulledNote[];
  labels: PulledLabel[];
  deletedClientIds: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function nodeTimestamps(node: Record<string, unknown>): Record<string, unknown> {
  const raw = node.timestamps;
  return isRecord(raw) ? raw : {};
}

/** Parses raw changes-response nodes into notes and labels. */
export function parseChangesNodes(rawNodes: unknown[], rawLabels?: unknown[]): ParsedChanges {
  const labels: PulledLabel[] = [];
  if (Array.isArray(rawLabels)) {
    for (const entry of rawLabels) {
      if (!isRecord(entry)) continue;
      const id = asString(entry.mainId);
      const name = asString(entry.name);
      if (id && name) labels.push({ id, name });
    }
  }

  const nodes = rawNodes.filter(isRecord);
  const byId = new Map<string, Record<string, unknown>>();
  for (const node of nodes) {
    const id = asString(node.id);
    if (id) byId.set(id, node);
  }
  const childrenOf = new Map<string, Record<string, unknown>[]>();
  for (const node of nodes) {
    const parentId = asString(node.parentId);
    if (!parentId) continue;
    const list = childrenOf.get(parentId);
    if (list) list.push(node);
    else childrenOf.set(parentId, [node]);
  }

  const deletedClientIds: string[] = [];
  const notes: PulledNote[] = [];

  for (const node of nodes) {
    const clientId = asString(node.id);
    const type = asString(node.type);
    if (!clientId || (type !== 'NOTE' && type !== 'LIST')) continue;
    // gkeepapi semantics: a node without parentId has been deleted.
    const hasParent = 'parentId' in node;
    const stamps = nodeTimestamps(node);
    const deletedAt = parseKeepTimestamp(stamps.deleted);
    if (!hasParent || deletedAt > 0) {
      deletedClientIds.push(clientId);
      continue;
    }

    const children = childrenOf.get(clientId) ?? [];
    const listItems = children.filter((child) => asString(child.type) === 'LIST_ITEM');
    const blobs: PulledBlobRef[] = [];
    for (const child of children) {
      if (asString(child.type) !== 'BLOB') continue;
      const blobObj = isRecord(child.blob) ? child.blob : {};
      const drawingInfo = isRecord(blobObj.drawingInfo) ? blobObj.drawingInfo : {};
      blobs.push({
        blobNodeId: asString(child.id),
        serverId: asString(child.serverId) || undefined,
        parentServerId: asString(node.serverId) || undefined,
        type: asString(blobObj.type) || 'IMAGE',
        mimetype: asString(blobObj.mimetype),
        drawingId: asString(drawingInfo.drawingId) || undefined,
      });
    }

    const labelIds: string[] = [];
    if (Array.isArray(node.labelIds)) {
      for (const entry of node.labelIds) {
        if (!isRecord(entry)) continue; // trailing dirty bool in save format
        if (parseKeepTimestamp(entry.deleted) > 0) continue;
        const labelId = asString(entry.labelId);
        if (labelId) labelIds.push(labelId);
      }
    }

    const baseVersion = typeof node.baseVersion === 'number' ? node.baseVersion : undefined;

    if (type === 'NOTE') {
      const textItem = listItems[0];
      notes.push({
        clientId,
        serverId: asString(node.serverId) || undefined,
        kind: 'note',
        title: asString(node.title),
        text: textItem ? asString(textItem.text) : asString(node.text),
        textItemId: textItem ? asString(textItem.id) : undefined,
        items: [],
        color: asString(node.color) || 'DEFAULT',
        pinned: node.isPinned === true,
        archived: node.isArchived === true,
        trashed: parseKeepTimestamp(stamps.trashed) > 0,
        createdAt: parseKeepTimestamp(stamps.created),
        updatedAt: parseKeepTimestamp(stamps.updated),
        editedAt: parseKeepTimestamp(stamps.userEdited),
        labelIds,
        blobs,
        baseVersion,
      });
    } else {
      // LIST: indent = depth of the superListItemId chain.
      const itemById = new Map(listItems.map((item) => [asString(item.id), item]));
      const depthOf = (item: Record<string, unknown>): number => {
        let depth = 0;
        let current: string | undefined = asString(item.superListItemId) || undefined;
        const seen = new Set<string>();
        while (current && itemById.has(current) && !seen.has(current) && depth < 10) {
          seen.add(current);
          depth += 1;
          current = asString(itemById.get(current)?.superListItemId) || undefined;
        }
        return depth;
      };
      const sortOf = (item: Record<string, unknown>): number => {
        const value = item.sortValue;
        return typeof value === 'number' ? value : 0;
      };
      const decorated = listItems.map((item) => {
        const superId = asString(item.superListItemId) || undefined;
        const parent = superId ? itemById.get(superId) : undefined;
        const key = parent ? [sortOf(parent), sortOf(item)] : [sortOf(item)];
        return {
          parsed: {
            id: asString(item.id),
            text: asString(item.text),
            checked: item.checked === true,
            indent: depthOf(item),
            sort: sortOf(item),
          },
          key,
        };
      });
      decorated.sort((a, b) => {
        const len = Math.max(a.key.length, b.key.length);
        for (let i = 0; i < len; i += 1) {
          const av = a.key[i] ?? Number.NEGATIVE_INFINITY;
          const bv = b.key[i] ?? Number.NEGATIVE_INFINITY;
          if (av !== bv) return bv - av; // gkeepapi sorts descending
        }
        return 0;
      });
      notes.push({
        clientId,
        serverId: asString(node.serverId) || undefined,
        kind: 'list',
        title: asString(node.title),
        text: '',
        items: decorated.map((entry) => entry.parsed),
        color: asString(node.color) || 'DEFAULT',
        pinned: node.isPinned === true,
        archived: node.isArchived === true,
        trashed: parseKeepTimestamp(stamps.trashed) > 0,
        createdAt: parseKeepTimestamp(stamps.created),
        updatedAt: parseKeepTimestamp(stamps.updated),
        editedAt: parseKeepTimestamp(stamps.userEdited),
        labelIds,
        blobs,
        baseVersion,
      });
    }
  }

  return { notes, labels, deletedClientIds };
}

// ---------------------------------------------------------------------------
// Applying pulled notes (pure — plugin persists + snapshots around it)
// ---------------------------------------------------------------------------

/** Counts and side effects produced by applying pulled changes locally. */
export interface ApplyReport {
  created: number;
  updated: number;
  trashed: number;
  adopted: number;
  keptLocal: number;
  skipped: number;
  /** Existing local notes whose outgoing contents must be snapshotted first. */
  snapshotIds: string[];
  /** syncId → remote updatedAt after this apply (notes converged by the apply). */
  newRemoteUpdated: Record<string, number>;
}

/** Inputs for merging pulled changes into the local note collection. */
export interface ApplyOptions {
  baseRemoteUpdated: Record<string, number>;
  labelNamesById: Map<string, string>;
  now: number;
  makeId: () => string;
  nextSortOrder: number;
  attachmentsByBlobServerId?: Map<string, { path: string; name: string; mime: string }>;
}

function contentDiffers(local: Note, pulled: PulledNote, labelNames: string[]): boolean {
  const remoteText = pulled.kind === 'note' ? pulled.text : '';
  const remoteItems = pulled.kind === 'list' ? pulled.items : null;
  if (local.title !== pulled.title || local.text !== remoteText) return true;
  if (local.color !== keepColorToOurs(pulled.color)) return true;
  if (local.pinned !== pulled.pinned || local.archived !== pulled.archived) return true;
  if (remoteItems) {
    if (local.checklist.length !== remoteItems.length) return true;
    for (let i = 0; i < remoteItems.length; i += 1) {
      const mine = local.checklist[i];
      const theirs = remoteItems[i];
      if (
        !mine ||
        mine.text !== theirs.text ||
        mine.checked !== theirs.checked ||
        mine.indent !== theirs.indent
      ) {
        return true;
      }
    }
  }
  const mine = [...local.labels].sort().join('\u0001');
  const theirs = [...labelNames].sort().join('\u0001');
  return mine !== theirs;
}

/** Merges pulled notes into the local collection and reports what changed. */
export function applyPulledNotes(
  localNotes: Note[],
  pulled: ParsedChanges,
  options: ApplyOptions,
): { notes: Note[]; report: ApplyReport } {
  const notes = localNotes.map((note) => cloneNote(note));
  const report: ApplyReport = {
    created: 0,
    updated: 0,
    trashed: 0,
    adopted: 0,
    keptLocal: 0,
    skipped: 0,
    snapshotIds: [],
    newRemoteUpdated: { ...options.baseRemoteUpdated },
  };
  const bySyncId = new Map<string, Note>();
  const byServerId = new Map<string, Note>();
  for (const note of notes) {
    if (note.syncId) bySyncId.set(note.syncId, note);
    if (note.syncServerId) byServerId.set(note.syncServerId, note);
  }
  let nextOrder = options.nextSortOrder;

  const findLocal = (pulledNote: PulledNote): Note | undefined => {
    const direct =
      bySyncId.get(pulledNote.clientId) ??
      (pulledNote.serverId ? byServerId.get(pulledNote.serverId) : undefined);
    if (direct) return direct;
    // Adopt a Takeout-imported twin: same creation time (±2s) and title.
    return notes.find(
      (note) =>
        !note.syncId &&
        note.title === pulledNote.title &&
        Math.abs(note.createdAt - pulledNote.createdAt) <= 2000,
    );
  };

  const attachBlobs = (note: Note, pulledNote: PulledNote): void => {
    const byServer = options.attachmentsByBlobServerId;
    if (!byServer) return;
    for (const blob of pulledNote.blobs) {
      if (!blob.serverId) continue;
      const attachment = byServer.get(blob.serverId);
      if (!attachment) continue;
      if (!note.attachments.some((item) => item.path === attachment.path)) {
        note.attachments.push({ ...attachment });
      }
    }
  };

  for (const deletedId of pulled.deletedClientIds) {
    const local = bySyncId.get(deletedId);
    if (!local || local.trashed) continue;
    report.snapshotIds.push(local.id);
    local.trashed = true;
    local.trashedAt = options.now;
    local.archived = false;
    report.trashed += 1;
  }

  for (const remote of pulled.notes) {
    const labelNames = remote.labelIds
      .map((id) => options.labelNamesById.get(id))
      .filter((name): name is string => Boolean(name));
    const base = options.baseRemoteUpdated[remote.clientId] ?? 0;
    let local = findLocal(remote);

    if (!local) {
      if (remote.trashed) {
        report.skipped += 1;
        continue;
      }
      const created: Note = {
        id: options.makeId(),
        title: remote.title,
        text: remote.kind === 'note' ? remote.text : '',
        color: keepColorToOurs(remote.color),
        pinned: remote.pinned,
        archived: remote.archived,
        trashed: false,
        labels: labelNames,
        checklist:
          remote.kind === 'list'
            ? remote.items.map((item) => ({
                id: item.id || options.makeId(),
                text: item.text,
                checked: item.checked,
                indent: item.indent,
              }))
            : [],
        attachments: [],
        reminderRepeat: 'none',
        createdAt: remote.createdAt,
        updatedAt: remote.updatedAt,
        sortOrder: nextOrder,
        syncId: remote.clientId,
        syncServerId: remote.serverId,
        syncTextId: remote.textItemId,
        reminderNotified: false,
        reminderFollowUpNotified: false,
        locked: false,
        privateNote: false,
      };
      nextOrder -= 1000;
      attachBlobs(created, remote);
      notes.push(created);
      bySyncId.set(remote.clientId, created);
      if (remote.serverId) byServerId.set(remote.serverId, created);
      report.newRemoteUpdated[remote.clientId] = remote.updatedAt;
      report.created += 1;
      continue;
    }

    if (!local.syncId) {
      local.syncId = remote.clientId;
      report.adopted += 1;
    }
    if (remote.serverId) local.syncServerId = remote.serverId;
    if (remote.textItemId) local.syncTextId = remote.textItemId;
    bySyncId.set(remote.clientId, local);

    if (remote.trashed) {
      if (!local.trashed) {
        report.snapshotIds.push(local.id);
        local.trashed = true;
        local.trashedAt = options.now;
        local.archived = false;
        report.trashed += 1;
      }
      report.newRemoteUpdated[remote.clientId] = remote.updatedAt;
      continue;
    }

    const alreadySynced = remote.updatedAt <= base;
    if (alreadySynced) {
      report.skipped += 1;
      continue;
    }
    if (local.updatedAt > remote.updatedAt) {
      // Local edits are newer (or both sides changed): keep local work;
      // the base stays put so a later manual push can reconcile.
      report.keptLocal += 1;
      continue;
    }

    if (contentDiffers(local, remote, labelNames)) report.snapshotIds.push(local.id);
    local.title = remote.title;
    local.color = keepColorToOurs(remote.color);
    local.pinned = remote.pinned;
    local.archived = remote.archived;
    local.labels = labelNames;
    if (remote.kind === 'note') {
      local.text = remote.text;
    } else {
      local.text = '';
      local.checklist = remote.items.map((item) => ({
        id: item.id || options.makeId(),
        text: item.text,
        checked: item.checked,
        indent: item.indent,
      }));
    }
    local.createdAt = Math.min(
      local.createdAt || remote.createdAt,
      remote.createdAt || local.createdAt,
    );
    local.updatedAt = remote.updatedAt;
    attachBlobs(local, remote);
    report.newRemoteUpdated[remote.clientId] = remote.updatedAt;
    report.updated += 1;
  }

  return { notes, report };
}

// ---------------------------------------------------------------------------
// Building push payloads (clean save() format, mirroring gkeepapi)
// ---------------------------------------------------------------------------

const NODE_SETTINGS = {
  newListItemPlacement: 'BOTTOM',
  graveyardState: 'COLLAPSED',
  checkedListItemsPolicy: 'GRAVEYARD',
} as const;

function timestampsPayload(createdAt: number, updatedAt: number, trashedAt?: number) {
  return {
    kind: 'notes#timestamps',
    created: formatKeepTimestamp(createdAt),
    trashed: formatKeepTimestamp(trashedAt ?? 0),
    updated: formatKeepTimestamp(updatedAt),
    userEdited: formatKeepTimestamp(updatedAt),
  };
}

/** Inputs for building push nodes for one note. */
export interface PushBuildOptions {
  now: number;
  textItemId: string;
  labelIdsByName: Map<string, string>;
  baseVersion?: number;
  randomSort?: () => number;
}

/** Builds the server node payloads that push one note. */
export function buildPushNodes(
  note: Note,
  options: PushBuildOptions,
): Array<Record<string, unknown>> {
  if (!note.syncId) throw new Error('Note has no syncId');
  const randomSort =
    options.randomSort ?? (() => 1_000_000_000 + Math.floor(Math.random() * 8_999_999_999));
  const isList = note.checklist.length > 0 && !note.text.trim();
  const labelIds = note.labels
    .map((name) => options.labelIdsByName.get(name))
    .filter((id): id is string => Boolean(id))
    .map((labelId) => ({ labelId, deleted: EPOCH_STAMP }));

  const top: Record<string, unknown> = {
    id: note.syncId,
    kind: 'notes#node',
    type: isList ? 'LIST' : 'NOTE',
    parentId: 'root',
    sortValue: randomSort(),
    text: '',
    timestamps: timestampsPayload(
      note.createdAt,
      options.now,
      note.trashed ? (note.trashedAt ?? options.now) : 0,
    ),
    nodeSettings: { ...NODE_SETTINGS },
    annotationsGroup: { kind: 'notes#annotationsGroup' },
    color: ourColorToKeep(note.color),
    isArchived: note.archived,
    isPinned: note.pinned,
    title: note.title,
    collaborators: [],
  };
  if (note.syncServerId) top.serverId = note.syncServerId;
  if (options.baseVersion !== undefined) top.baseVersion = options.baseVersion;
  if (labelIds.length) top.labelIds = labelIds;

  const children: Array<Record<string, unknown>> = [];
  const childBase = (id: string, sort: number) => ({
    id,
    kind: 'notes#node',
    type: 'LIST_ITEM',
    parentId: note.syncId,
    sortValue: sort,
    text: '',
    timestamps: timestampsPayload(note.createdAt, options.now),
    nodeSettings: { ...NODE_SETTINGS },
    annotationsGroup: { kind: 'notes#annotationsGroup' },
    parentServerId: note.syncServerId ?? null,
  });

  if (!isList) {
    children.push({
      ...childBase(options.textItemId, randomSort()),
      text: note.text,
      superListItemId: null,
      checked: false,
    });
  } else {
    let sort = randomSort();
    const stack: Array<{ indent: number; id: string }> = [];
    for (const item of note.checklist) {
      while (stack.length && stack[stack.length - 1].indent >= item.indent) stack.pop();
      const superId = item.indent > 0 && stack.length ? stack[stack.length - 1].id : null;
      children.push({
        ...childBase(item.id, sort),
        text: item.text,
        superListItemId: superId,
        checked: item.checked,
      });
      stack.push({ indent: item.indent, id: item.id });
      sort -= 10000;
    }
  }

  return [top, ...children];
}

/** Builds the server node payload for one label. */
export function buildPushLabel(
  name: string,
  labelId: string,
  now: number,
): Record<string, unknown> {
  return {
    mainId: labelId,
    name,
    timestamps: timestampsPayload(now, now),
    lastMerged: EPOCH_STAMP,
  };
}

// ---------------------------------------------------------------------------
// OAuth + sync client
// ---------------------------------------------------------------------------

const OAUTH_SCOPES =
  'oauth2:https://www.googleapis.com/auth/memento https://www.googleapis.com/auth/reminders';
const AUTH_URL = 'https://android.clients.google.com/auth';
const CHANGES_URL = 'https://www.googleapis.com/notes/v1/changes';
const MEDIA_URL = 'https://keep.google.com/media/v2/';

/** Device-local Google account credentials for sync (never stored in the vault). */
export interface GoogleKeepCredentials {
  email: string;
  masterToken: string;
  deviceId: string;
}

/** The result of one sync pass: parsed changes, new cursor and echoed versions. */
export interface SyncResult {
  parsed: ParsedChanges;
  cursor: string;
  /** clientId → { updatedAt, baseVersion } as echoed by the server after push. */
  echoed: Map<string, { updatedAt: number; baseVersion?: number; serverId?: string }>;
}

/** Google Keep sync client speaking the unofficial gkeepapi wire protocol over an injected
 * transport.
 */
export class GoogleKeepSyncClient {
  private accessToken: string | null = null;

  constructor(
    private readonly credentials: GoogleKeepCredentials,
    private readonly transport: GoogleKeepTransport,
    private readonly sleep: (ms: number) => Promise<void> = (ms) =>
      new Promise((resolve) => {
        if (typeof window !== 'undefined') window.setTimeout(resolve, ms);
        else setTimeout(resolve, ms);
      }),
  ) {}

  async performOAuth(): Promise<string> {
    const response = await this.transport({
      method: 'POST',
      url: AUTH_URL,
      form: {
        accountType: 'HOSTED_OR_GOOGLE',
        Email: this.credentials.email,
        has_permission: '1',
        app: 'com.google.android.keep',
        client_sig: '38918a453d07199354f8b19af05ec6562ced5788',
        device_country: 'us',
        lang: 'en',
        sdk_version: '26',
        service: OAUTH_SCOPES,
        source: 'android',
        Token: this.credentials.masterToken,
        androidId: this.credentials.deviceId,
      },
    });
    const fields = new Map<string, string>();
    for (const line of response.text.split('\n')) {
      const eq = line.indexOf('=');
      if (eq > 0) fields.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim());
    }
    const auth = fields.get('Auth') || fields.get('Token');
    if (!auth) {
      const error = fields.get('Error') || `HTTP ${response.status}`;
      if (error === 'NeedsBrowser')
        throw new Error(
          'Google requires browser sign-in for this account; master-token login cannot proceed.',
        );
      throw new Error(`Google token exchange failed (${error}). Check the email and master token.`);
    }
    this.accessToken = auth;
    return auth;
  }

  private async token(forceRefresh = false): Promise<string> {
    if (!this.accessToken || forceRefresh) return this.performOAuth();
    return this.accessToken;
  }

  private async authedJson(
    url: string,
    payload: Record<string, unknown>,
    allowRetry = true,
  ): Promise<Record<string, unknown>> {
    const token = await this.token();
    const response = await this.transport({
      method: 'POST',
      url,
      headers: { Authorization: `OAuth ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    let json: Record<string, unknown>;
    try {
      json = JSON.parse(response.text) as Record<string, unknown>;
    } catch {
      json = {};
    }
    const error = isRecord(json.error) ? json.error : null;
    if (!error && response.status < 400) return json;
    const code = typeof error?.code === 'number' ? error.code : response.status;
    if (code === 429) {
      await this.sleep(2000);
      if (allowRetry) return this.authedJson(url, payload, false);
    }
    if (code === 401 && allowRetry) {
      await this.token(true);
      return this.authedJson(url, payload, false);
    }
    const message = error && typeof error.message === 'string' ? error.message : `HTTP ${code}`;
    throw new Error(`Google Keep API ${code}: ${message}`);
  }

  /**
   * One full sync pass: pull everything since `cursor` (looping while the
   * server reports truncation) and optionally push nodes/labels on the
   * first page.
   */
  async syncAll(
    cursor: string | null,
    pushNodes: Array<Record<string, unknown>> = [],
    pushLabels: Array<Record<string, unknown>> = [],
  ): Promise<SyncResult> {
    const randomPart = Math.floor(Math.random() * 9_000_000_000) + 1_000_000_000;
    const sessionId = `s--${Date.now()}--${randomPart}`;
    const accumulated = new Map<string, Record<string, unknown>>();
    let labels: unknown[] = [];
    let version: string | null = cursor;
    let first = true;
    let pages = 0;

    for (;;) {
      pages += 1;
      if (pages > 200) throw new Error('Google Keep sync did not converge (too many pages).');
      const params: Record<string, unknown> = {
        nodes: first ? pushNodes : [],
        clientTimestamp: formatKeepTimestamp(Date.now()),
        requestHeader: {
          clientSessionId: sessionId,
          clientPlatform: 'ANDROID',
          clientVersion: { major: '9', minor: '9', build: '9', revision: '9' },
          capabilities: [
            { type: 'NC' },
            { type: 'PI' },
            { type: 'LB' },
            { type: 'AN' },
            { type: 'SH' },
            { type: 'DR' },
            { type: 'TR' },
            { type: 'IN' },
            { type: 'SNB' },
            { type: 'MI' },
            { type: 'CO' },
          ],
        },
      };
      if (version) params.targetVersion = version;
      if (first && pushLabels.length) params.userInfo = { labels: pushLabels };

      const page = await this.authedJson(CHANGES_URL, params);
      if (page.forceFullResync === true) throw new GoogleKeepResyncRequiredError();

      if (Array.isArray(page.nodes)) {
        for (const entry of page.nodes) {
          if (isRecord(entry) && typeof entry.id === 'string') accumulated.set(entry.id, entry);
        }
      }
      if (isRecord(page.userInfo) && Array.isArray(page.userInfo.labels)) {
        labels = page.userInfo.labels;
      }
      version = typeof page.toVersion === 'string' ? page.toVersion : version;
      first = false;
      if (page.truncated !== true) break;
    }

    const parsed = parseChangesNodes([...accumulated.values()], labels);
    const echoed = new Map<
      string,
      { updatedAt: number; baseVersion?: number; serverId?: string }
    >();
    for (const note of parsed.notes) {
      echoed.set(note.clientId, {
        updatedAt: note.updatedAt,
        baseVersion: note.baseVersion,
        serverId: note.serverId,
      });
    }
    return { parsed, cursor: version ?? cursor ?? '', echoed };
  }

  /** Resolve a media blob to its bytes (redirect may or may not be followed). */
  async downloadBlob(blob: PulledBlobRef): Promise<ArrayBuffer> {
    if (!blob.serverId || !blob.parentServerId) {
      throw new Error('Blob is missing server ids');
    }
    let url = `${MEDIA_URL}${blob.parentServerId}/${blob.serverId}`;
    if (blob.drawingId) url += `/${blob.drawingId}`;
    const token = await this.token();
    const first = await this.transport({
      method: 'GET',
      url,
      headers: { Authorization: `OAuth ${token}` },
      followRedirects: false,
    });
    const location = first.headers.location || first.headers.Location || '';
    if ([301, 302, 303, 307, 308].includes(first.status) && location) {
      const response = await this.transport({
        method: 'GET',
        url: location,
        followRedirects: true,
      });
      if (response.status >= 400)
        throw new Error(`Media download failed (HTTP ${response.status})`);
      if (response.bodyBytes) return response.bodyBytes;
      return new TextEncoder().encode(response.text).buffer;
    }
    if (first.status >= 400) throw new Error(`Media download failed (HTTP ${first.status})`);
    if (first.bodyBytes) return first.bodyBytes;
    return new TextEncoder().encode(first.text).buffer;
  }
}
