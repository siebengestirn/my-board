#!/usr/bin/env node
/**
 * My Board MCP server (zero dependencies, Node >= 18 stdio JSON-RPC).
 *
 * Exposes My Board notes to MCP clients (Claude, Cursor, …) by
 * reading and writing the same per-note Markdown files the plugin uses —
 * no Obsidian instance needs to be running, and edits made here are
 * picked up by the plugin through its vault watcher.
 *
 * Configuration (environment):
 *   MY_BOARD_VAULT               absolute path to the Obsidian vault (required)
 *   MY_BOARD_NOTES_FOLDER        notes folder inside the vault (default "My Board")
 *   MY_BOARD_MCP_ALLOW_PRIVATE   "1" to let MCP see/update private-vault notes (default off)
 *   MY_BOARD_MCP_ALLOW_LOCKED    "1" to let MCP modify locked notes (default off)
 *   MY_BOARD_MCP_ALLOW_WRITES    "1" to enable create/update/trash tools (default off: read-only)
 *
 * Access policy (deliberate, matching the plugin's intent):
 * - Private-vault notes (`privateNote: true` or the Private tag) are excluded
 *   from every tool unless MY_BOARD_MCP_ALLOW_PRIVATE=1. Private notes are
 *   plaintext Markdown, so this is an interface policy, not encryption.
 * - Locked notes stay readable but update_note/trash_note refuse them unless
 *   MY_BOARD_MCP_ALLOW_LOCKED=1.
 * - Updates and trashes snapshot the previous file contents into
 *   "<notes folder> History/<note id>/" before writing, like the plugin;
 *   if the snapshot cannot be created and verified, the operation aborts
 *   and the note file is left byte-identical.
 * - Trash mirrors the plugin lifecycle: it records `trashedFromArchived`
 *   and leaves the private vault (flag and Private tag), so restoring
 *   returns the note to its pre-trash archived state.
 * - Frontmatter preservation is lossless: updating a note rewrites only the
 *   managed keys it changes and carries every other frontmatter
 *   block (user/third-party properties, locked/private/status/priority,
 *   reminder and sync metadata) through byte-for-byte.
 *
 * Tools: list_notes, read_note, create_note, update_note, trash_note,
 *        search_notes, list_labels.
 *
 * For driving a *running* Obsidian instead, use the Obsidian CLI:
 *   obsidian command id=my-board:open-my-board
 * (every plugin command is CLI-callable; see README → CLI & MCP).
 */
import { createInterface } from 'node:readline';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';

const VAULT = process.env.MY_BOARD_VAULT || '';
const NOTES_FOLDER = process.env.MY_BOARD_NOTES_FOLDER || 'My Board';
const NOTES_DIR = join(VAULT, NOTES_FOLDER);
/** Reported server version always matches the shipped plugin manifest. */
function pluginManifestVersion() {
  try {
    const manifest = JSON.parse(
      readFileSync(new URL('../manifest.json', import.meta.url), 'utf-8'),
    );
    return typeof manifest.version === 'string' && manifest.version ? manifest.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}
const SERVER_VERSION = pluginManifestVersion();
const ALLOW_PRIVATE = /^(1|true|yes)$/i.test(process.env.MY_BOARD_MCP_ALLOW_PRIVATE || '');
const ALLOW_LOCKED = /^(1|true|yes)$/i.test(process.env.MY_BOARD_MCP_ALLOW_LOCKED || '');
const ALLOW_WRITES = /^(1|true|yes)$/i.test(process.env.MY_BOARD_MCP_ALLOW_WRITES || '');
const STATUSES = ['inbox', 'next', 'doing', 'waiting', 'done'];

/**
 * Frontmatter keys managed by My Board (mirrors MANAGED_FRONTMATTER_KEYS in
 * src/storage.ts — keep the two lists in sync). Everything else found in a
 * note file is user/third-party metadata and must survive MCP writes.
 */
const MANAGED_FRONTMATTER_KEYS = new Set([
  'my-board',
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

// ---------------------------------------------------------------------------
// Frontmatter subset parser (best-effort model for reads; WRITES preserve the
// original frontmatter blocks verbatim — see serializeExistingNote — so this
// parser never has to round-trip exotic YAML losslessly)
// ---------------------------------------------------------------------------

/** Splits a flow collection body on top-level commas, respecting quotes. */
function splitFlow(inner) {
  const parts = [];
  let depth = 0;
  let quote = null;
  let current = '';
  for (let i = 0; i < inner.length; i += 1) {
    const char = inner[i];
    if (quote) {
      current += char;
      if (char === '\\' && quote === '"' && i + 1 < inner.length) {
        current += inner[(i += 1)];
      } else if (char === quote) {
        if (quote === "'" && inner[i + 1] === "'") current += inner[(i += 1)];
        else quote = null;
      }
      continue;
    }
    if (char === '"' || char === "'") quote = char;
    else if (char === '[' || char === '{') depth += 1;
    else if (char === ']' || char === '}') depth -= 1;
    if (char === ',' && depth === 0 && !quote) {
      parts.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  if (current.trim() !== '' || parts.length) parts.push(current);
  return parts;
}

function parseScalar(raw) {
  const value = String(raw).trim();
  if (value.startsWith('"')) {
    try {
      return JSON.parse(value);
    } catch {
      return value.replace(/^"|"$/g, '');
    }
  }
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    return value.slice(1, -1).replace(/''/g, "'");
  }
  if (value.startsWith('[') && value.endsWith(']')) {
    const inner = value.slice(1, -1).trim();
    return inner ? splitFlow(inner).map((part) => parseScalar(part)) : [];
  }
  if (value.startsWith('{') && value.endsWith('}')) {
    const inner = value.slice(1, -1).trim();
    const record = {};
    if (inner) {
      for (const part of splitFlow(inner)) {
        const kv = /^([^:]+):\s*(.*)$/.exec(part.trim());
        if (kv) record[String(parseScalar(kv[1]))] = parseScalar(kv[2]);
      }
    }
    return record;
  }
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (value === 'null' || value === '~') return null;
  if (/^-?\d+$/.test(value)) return Number(value);
  if (/^-?(?:\d+\.\d*|\.\d+|\d+)(?:[eE][+-]?\d+)?$/.test(value) && /[.eE]/.test(value)) {
    return Number(value);
  }
  return value;
}

function unquoteKey(raw) {
  const key = raw.trim();
  if ((key.startsWith('"') && key.endsWith('"')) || (key.startsWith("'") && key.endsWith("'"))) {
    return String(parseScalar(key));
  }
  return key;
}

/** Index one past the closing quote of a quoted key starting at 0, or -1. */
function quotedKeyEnd(rest, quote) {
  for (let i = 1; i < rest.length; i += 1) {
    const char = rest[i];
    if (quote === '"' && char === '\\') {
      i += 1;
      continue;
    }
    if (char === quote) {
      if (quote === "'" && rest[i + 1] === "'") {
        i += 1;
        continue;
      }
      return i + 1;
    }
  }
  return -1;
}

/**
 * Recognizes a YAML block-mapping entry at the start of `rest` and returns
 * { key, value } (value untrimmed after the colon). Handles every valid
 * block key form: plain scalars (dots, spaces, slashes, colons without a
 * following space, Unicode, leading digits…) and single/double-quoted
 * scalars. Returns null for sequence items, scalar continuations, and
 * indicator-led lines that cannot start a plain key.
 */
function scanMappingKey(rest) {
  if (!rest) return null;
  const first = rest[0];
  if (first === '"' || first === "'") {
    const end = quotedKeyEnd(rest, first);
    if (end < 0) return null;
    const after = rest.slice(end);
    if (!/^\s*:(?=\s|$)/.test(after)) return null;
    const colonAt = after.indexOf(':');
    return {
      key: String(parseScalar(rest.slice(0, end))),
      value: after.slice(colonAt + 1).trimStart(),
    };
  }
  if ('!&*[]{},#|>@`%'.includes(first)) return null;
  if ((first === '-' || first === '?' || first === ':') && (rest.length === 1 || rest[1] === ' ')) {
    return null;
  }
  if (rest === '---' || rest === '...') return null;
  for (let i = 0; i < rest.length; i += 1) {
    if (rest[i] !== ':') continue;
    if (i + 1 < rest.length && rest[i + 1] !== ' ' && rest[i + 1] !== '\t') continue;
    const key = rest.slice(0, i).trimEnd();
    if (!key || key.includes(' #')) return null;
    return { key, value: rest.slice(i + 1).trimStart() };
  }
  return null;
}

/** Fresh lexical state for YAML structure tracking across lines. */
function createYamlScanState() {
  return { flowDepth: 0, quote: null, blockScalarIndent: null };
}

function leadingSpaceCount(line) {
  return /^[ ]*/.exec(line)?.[0].length ?? 0;
}

/**
 * Advances the lexical state over one frontmatter line: flow-collection
 * depth (`{}`/`[]`), quoted-string state (with escapes), comments, and
 * block-scalar (`|`/`>`) literal regions. Callers snapshot the state
 * BEFORE advancing a line to decide whether that line can be a top-level
 * mapping entry — lines inside a multiline flow collection, a multiline
 * quoted scalar, or a block scalar are continuations, never new keys,
 * even when their text looks like `status: …`.
 */
function advanceYamlState(state, line) {
  if (state.blockScalarIndent !== null) {
    if (line.trim() === '' || leadingSpaceCount(line) > state.blockScalarIndent) return;
    state.blockScalarIndent = null;
  }
  if (
    state.flowDepth === 0 &&
    !state.quote &&
    (/^\s*-\s+[|>](?:[+-]?\d*|\d*[+-]?)?\s*(?:#.*)?$/.test(line) ||
      /^.*:\s+[|>](?:[+-]?\d*|\d*[+-]?)?\s*(?:#.*)?$/.test(line))
  ) {
    state.blockScalarIndent = leadingSpaceCount(line);
    return;
  }
  let atScalarStart = true;
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i];
    if (state.quote) {
      if (state.quote === '"' && char === '\\') {
        i += 1;
        continue;
      }
      if (char === state.quote) {
        if (state.quote === "'" && line[i + 1] === "'") {
          i += 1;
          continue;
        }
        state.quote = null;
        atScalarStart = false;
      }
      continue;
    }
    if (char === '#' && (i === 0 || line[i - 1] === ' ' || line[i - 1] === '\t')) break;
    if (char === ' ' || char === '\t') continue;
    if ((char === '{' || char === '[') && atScalarStart) {
      state.flowDepth += 1;
      atScalarStart = true;
      continue;
    }
    if ((char === '}' || char === ']') && state.flowDepth > 0) {
      state.flowDepth -= 1;
      atScalarStart = false;
      continue;
    }
    if (char === ',' && state.flowDepth > 0) {
      atScalarStart = true;
      continue;
    }
    if (
      char === ':' &&
      (state.flowDepth > 0 || i + 1 >= line.length || line[i + 1] === ' ' || line[i + 1] === '\t')
    ) {
      atScalarStart = true;
      continue;
    }
    if ((char === '"' || char === "'") && atScalarStart) {
      state.quote = char;
      atScalarStart = false;
      continue;
    }
    if (
      (char === '-' || char === '?') &&
      atScalarStart &&
      (i + 1 >= line.length || line[i + 1] === ' ' || line[i + 1] === '\t')
    ) {
      atScalarStart = true;
      continue;
    }
    atScalarStart = false;
  }
}

function parseFrontmatter(text) {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!match) return null;
  const data = {};
  let listKey = null;
  let listItem = null;
  let pendingKey = null;
  let nestedObject = null;
  let explicitKey = null;
  const scan = createYamlScanState();
  for (const rawLine of match[1].split(/\r?\n/)) {
    const inBlockScalar =
      scan.blockScalarIndent !== null &&
      (rawLine.trim() === '' || leadingSpaceCount(rawLine) > scan.blockScalarIndent);
    const continuation = inBlockScalar || scan.flowDepth > 0 || scan.quote !== null;
    advanceYamlState(scan, rawLine);
    if (continuation) continue;
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const isItem = /^\s*-\s/.test(rawLine);
    if (isItem) {
      if (pendingKey) {
        data[pendingKey] = [];
        listKey = pendingKey;
        pendingKey = null;
        nestedObject = null;
      }
      if (!listKey) continue;
      const rest = rawLine.replace(/^\s*-\s*/, '');
      const itemKey = scanMappingKey(rest);
      if (itemKey) {
        listItem = { [itemKey.key]: parseScalar(itemKey.value) };
        data[listKey].push(listItem);
      } else {
        listItem = null;
        data[listKey].push(parseScalar(rest));
      }
      continue;
    }
    const indent = /^[ ]*/.exec(rawLine)?.[0].length ?? 0;
    if (indent === 0 && trimmed.startsWith('? ')) {
      explicitKey = unquoteKey(trimmed.slice(2));
      continue;
    }
    let mapped = scanMappingKey(rawLine.slice(indent));
    if (!mapped && explicitKey && indent === 0 && trimmed.startsWith(':')) {
      mapped = { key: explicitKey, value: trimmed.slice(1).trimStart() };
    }
    explicitKey = null;
    if (!mapped) continue;
    const key = mapped.key;
    const value = mapped.value;
    if (indent > 0 && listItem) {
      listItem[key] = parseScalar(value);
      continue;
    }
    if (indent > 0 && pendingKey) {
      // Indented mapping under a bare key: a nested custom object.
      if (!nestedObject || typeof nestedObject !== 'object') {
        nestedObject = {};
        data[pendingKey] = nestedObject;
      }
      nestedObject[key] = parseScalar(value);
      continue;
    }
    if (indent > 0) continue;
    listKey = null;
    listItem = null;
    nestedObject = null;
    pendingKey = null;
    if (value === '') {
      data[key] = undefined;
      pendingKey = key;
    } else {
      data[key] = parseScalar(value);
    }
  }
  for (const key of Object.keys(data)) {
    if (data[key] === undefined) data[key] = [];
  }
  const body = text
    .slice(match[0].length)
    .replace(/^\s*\r?\n/, '')
    .replace(/\s+$/, '');
  return { data, body, frontmatterText: match[1], rawContent: text };
}

// ---------------------------------------------------------------------------
// YAML emission for the managed keys MCP changes (and for new notes)
// ---------------------------------------------------------------------------

function isRecord(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function yamlKey(key) {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key);
}

function yamlScalar(value) {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '0';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (value === null) return 'null';
  return JSON.stringify(String(value));
}

/** Emits one key at the given indent as block YAML lines. */
function yamlLines(key, value, indent = '') {
  if (value === undefined) return [];
  const name = yamlKey(key);
  if (Array.isArray(value)) {
    if (!value.length) return [`${indent}${name}: []`];
    const lines = [`${indent}${name}:`];
    for (const item of value) {
      if (isRecord(item)) {
        const entries = Object.entries(item).filter(([, entry]) => entry !== undefined);
        if (!entries.length) {
          lines.push(`${indent}  - {}`);
          continue;
        }
        const sub = entries.flatMap(([subKey, subValue]) =>
          yamlLines(subKey, subValue, `${indent}    `),
        );
        sub[0] = sub[0].replace(`${indent}    `, `${indent}  - `);
        lines.push(...sub);
      } else if (Array.isArray(item)) {
        lines.push(`${indent}  - ${JSON.stringify(item)}`);
      } else {
        lines.push(`${indent}  - ${yamlScalar(item)}`);
      }
    }
    return lines;
  }
  if (isRecord(value)) {
    const entries = Object.entries(value).filter(([, entry]) => entry !== undefined);
    if (!entries.length) return [`${indent}${name}: {}`];
    return [
      `${indent}${name}:`,
      ...entries.flatMap(([subKey, subValue]) => yamlLines(subKey, subValue, `${indent}  `)),
    ];
  }
  return [`${indent}${name}: ${yamlScalar(value)}`];
}

/** Managed frontmatter field values for a dirty-key rewrite. */
function frontmatterValue(note, key) {
  switch (key) {
    case 'my-board':
      return 1;
    case 'id':
      return note.id;
    case 'title':
      return note.title;
    case 'created':
      return note.createdAt;
    case 'updated':
      return note.updatedAt;
    case 'color':
      return note.color || 'default';
    case 'pinned':
      return note.pinned === true;
    case 'archived':
      return note.archived === true;
    case 'trashed':
      return note.trashed === true;
    case 'labels':
      return note.labels ?? [];
    case 'checklist':
      return note.checklist ?? [];
    case 'attachments':
      return note.attachments ?? [];
    case 'reminderRepeat':
      return note.reminderRepeat || 'none';
    case 'reminderNotified':
      return note.reminderNotified === true;
    case 'reminderFollowUpNotified':
      return note.reminderFollowUpNotified === true;
    case 'sortOrder':
      return note.sortOrder;
    case 'keepId':
      return note.keepId;
    case 'syncId':
      return note.syncId;
    case 'syncServerId':
      return note.syncServerId;
    case 'syncTextId':
      return note.syncTextId;
    case 'cardSize':
      return note.cardSize;
    case 'whiteboard':
      return note.whiteboard === true ? true : undefined;
    case 'status':
      return note.status;
    case 'priority':
      return note.priority;
    case 'locked':
      return note.locked === true ? true : undefined;
    case 'privateNote':
      return note.privateNote === true ? true : undefined;
    case 'reminderAt':
      return note.reminderAt;
    case 'reminderAnchorDay':
      return note.reminderAnchorDay;
    case 'reminderAnchorMonth':
      return note.reminderAnchorMonth;
    case 'reminderFollowUpAt':
      return note.reminderFollowUpAt;
    case 'reminderLastFiredAt':
      return note.reminderLastFiredAt;
    case 'trashedAt':
      return note.trashedAt;
    case 'trashedFromArchived':
      return note.trashedFromArchived === true ? true : undefined;
    default:
      return undefined;
  }
}

const MANAGED_ORDER = [
  'my-board',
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
];

/**
 * Splits raw frontmatter into per-top-level-key segments (plus any preamble
 * comments). Indented continuation lines stay attached to their key, so
 * untouched segments — including block scalars and nested custom objects —
 * can be re-emitted byte-for-byte.
 */
function splitFrontmatterSegments(frontmatterText) {
  const segments = [];
  const scan = createYamlScanState();
  for (const line of frontmatterText.split(/\r?\n/)) {
    const inBlockScalar =
      scan.blockScalarIndent !== null &&
      (line.trim() === '' || leadingSpaceCount(line) > scan.blockScalarIndent);
    const continuation = inBlockScalar || scan.flowDepth > 0 || scan.quote !== null;
    advanceYamlState(scan, line);
    let segmentKey = null;
    if (!continuation && !line.startsWith(' ') && !line.startsWith('\t')) {
      if (line.startsWith('? ')) {
        segmentKey = unquoteKey(line.slice(2));
      } else {
        const mapped = scanMappingKey(line);
        if (mapped) segmentKey = mapped.key;
      }
    }
    if (segmentKey !== null) {
      segments.push({ key: segmentKey, lines: [line] });
    } else if (segments.length) {
      segments[segments.length - 1].lines.push(line);
    } else {
      segments.push({ key: null, lines: [line] });
    }
  }
  return segments;
}

/**
 * Serializes an EXISTING note: only dirty managed keys are regenerated;
 * every other frontmatter segment is preserved verbatim. This is what makes
 * MCP updates lossless for custom properties and untouched managed fields
 * (privateNote, locked, status, priority, sync ids, reminders, …).
 */
function serializeExistingNote(note, dirtyKeys) {
  const lines = [];
  const done = new Set();
  for (const segment of splitFrontmatterSegments(note._frontmatterText || '')) {
    if (segment.key && dirtyKeys.has(segment.key)) {
      lines.push(...yamlLines(segment.key, frontmatterValue(note, segment.key)));
      done.add(segment.key);
    } else {
      lines.push(...segment.lines);
    }
  }
  for (const key of dirtyKeys) {
    if (!done.has(key)) lines.push(...yamlLines(key, frontmatterValue(note, key)));
  }
  return `---\n${lines.join('\n')}\n---\n\n${note.text ?? ''}${note.text ? '\n' : ''}`;
}

/** Serializes a NEW note from the full managed contract plus any extras. */
function serializeNote(note) {
  const lines = [];
  for (const key of MANAGED_ORDER) {
    lines.push(...yamlLines(key, frontmatterValue(note, key)));
  }
  for (const [key, value] of Object.entries(note.extraFrontmatter ?? {})) {
    if (MANAGED_FRONTMATTER_KEYS.has(key)) continue;
    lines.push(...yamlLines(key, value));
  }
  return `---\n${lines.join('\n')}\n---\n\n${note.text ?? ''}${note.text ? '\n' : ''}`;
}

function safeStem(title) {
  const cleaned = String(title || '')
    .replace(/[\\/:*?"<>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  return cleaned || 'Untitled';
}

/** Crash-safe write: stage beside the target, then rename over it. */
function writeFileAtomic(path, content) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${randomUUID().slice(0, 8)}`;
  writeFileSync(tmp, content, 'utf-8');
  try {
    renameSync(tmp, path);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      // Temp cleanup is best-effort.
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Vault access
// ---------------------------------------------------------------------------

function hasPrivateLabel(labels) {
  return (labels ?? []).some((label) => String(label).trim().toLocaleLowerCase() === 'private');
}

/** Recursively collects Markdown files under the notes folder (sorted). */
function collectMarkdownFiles(dir, relativeBase, out) {
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    const relative = relativeBase ? `${relativeBase}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      collectMarkdownFiles(join(dir, entry.name), relative, out);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
      out.push({ fullPath: join(dir, entry.name), relativePath: relative });
    }
  }
}

function readAllNotes() {
  if (!VAULT) throw new Error('MY_BOARD_VAULT is not set. Point it at your Obsidian vault folder.');
  if (!existsSync(NOTES_DIR)) return [];
  const notes = [];
  const collected = [];
  collectMarkdownFiles(NOTES_DIR, '', collected);
  for (const { fullPath: path, relativePath } of collected) {
    let parsed;
    try {
      parsed = parseFrontmatter(readFileSync(path, 'utf-8'));
    } catch {
      continue;
    }
    if (!parsed || !parsed.data.id) continue;
    const d = parsed.data;
    const labels = Array.isArray(d.labels) ? d.labels.map(String) : [];
    const extraFrontmatter = {};
    for (const [key, value] of Object.entries(d)) {
      if (!MANAGED_FRONTMATTER_KEYS.has(key)) extraFrontmatter[key] = value;
    }
    notes.push({
      id: String(d.id),
      title: typeof d.title === 'string' || typeof d.title === 'number' ? String(d.title) : '',
      text: parsed.body,
      color: typeof d.color === 'string' ? d.color : 'default',
      pinned: d.pinned === true,
      archived: d.archived === true,
      trashed: d.trashed === true,
      labels,
      checklist: Array.isArray(d.checklist)
        ? d.checklist.map((item) => ({
            id: isRecord(item) ? String(item.id ?? randomUUID()) : randomUUID(),
            text: isRecord(item) ? String(item.text ?? '') : String(item ?? ''),
            checked: isRecord(item) ? item.checked === true : false,
            indent: isRecord(item) ? Number(item.indent) || 0 : 0,
          }))
        : [],
      attachments: Array.isArray(d.attachments) ? d.attachments : [],
      reminderAt: typeof d.reminderAt === 'string' ? d.reminderAt : undefined,
      reminderRepeat: typeof d.reminderRepeat === 'string' ? d.reminderRepeat : 'none',
      reminderNotified: d.reminderNotified === true,
      reminderFollowUpNotified: d.reminderFollowUpNotified === true,
      reminderAnchorDay: typeof d.reminderAnchorDay === 'number' ? d.reminderAnchorDay : undefined,
      reminderAnchorMonth:
        typeof d.reminderAnchorMonth === 'number' ? d.reminderAnchorMonth : undefined,
      reminderFollowUpAt:
        typeof d.reminderFollowUpAt === 'string' ? d.reminderFollowUpAt : undefined,
      reminderLastFiredAt:
        typeof d.reminderLastFiredAt === 'number' ? d.reminderLastFiredAt : undefined,
      keepId: typeof d.keepId === 'string' ? d.keepId : undefined,
      syncId: typeof d.syncId === 'string' ? d.syncId : undefined,
      syncServerId: typeof d.syncServerId === 'string' ? d.syncServerId : undefined,
      syncTextId: typeof d.syncTextId === 'string' ? d.syncTextId : undefined,
      cardSize: typeof d.cardSize === 'string' ? d.cardSize : undefined,
      whiteboard: d.whiteboard === true ? true : undefined,
      status: typeof d.status === 'string' ? d.status : undefined,
      priority: typeof d.priority === 'number' ? d.priority : undefined,
      locked: d.locked === true,
      privateNote: d.privateNote === true || hasPrivateLabel(labels),
      trashedAt: typeof d.trashedAt === 'number' ? d.trashedAt : undefined,
      trashedFromArchived: d.trashedFromArchived === true,
      createdAt: Number(d.created) || 0,
      updatedAt: Number(d.updated) || 0,
      sortOrder: Number(d.sortOrder) || 0,
      extraFrontmatter,
      path: `${NOTES_FOLDER}/${relativePath}`,
      _frontmatterText: parsed.frontmatterText,
      _rawContent: parsed.rawContent,
    });
  }
  // Access policy: private-vault notes are invisible to MCP unless the
  // operator explicitly opted in for this server process.
  return ALLOW_PRIVATE ? notes : notes.filter((note) => !note.privateNote);
}

function findNote(notes, args) {
  if (args.id) return notes.find((note) => note.id === args.id);
  if (args.path) return notes.find((note) => note.path === args.path);
  if (args.title) return notes.find((note) => note.title === args.title);
  return undefined;
}

function historyDirFor(noteId) {
  const safe = noteId.replace(/[^a-zA-Z0-9-]/g, '').slice(0, 64) || 'note';
  return join(dirname(NOTES_DIR), `${basename(NOTES_DIR)} History`, safe);
}

/**
 * Snapshots a note's previous file contents before an MCP overwrite.
 * Fail-closed: any failure (unwritable History folder, verification
 * mismatch) throws, and callers must not touch the note file — a destructive
 * write without its recovery snapshot would silently lose the prior version.
 */
function snapshotPrevious(note) {
  const previous = note._rawContent;
  if (typeof previous !== 'string') {
    throw new Error(
      `Refusing to modify note ${note.id}: its current contents could not be read for a history snapshot.`,
    );
  }
  const dir = historyDirFor(note.id);
  mkdirSync(dir, { recursive: true });
  const stamp = String(note.updatedAt).padStart(13, '0');
  let name = `${stamp}-${previous.length}.md`;
  let suffix = 2;
  while (existsSync(join(dir, name))) {
    if (readFileSync(join(dir, name), 'utf-8') === previous) return; // already snapshotted
    name = `${stamp}-${previous.length}-${suffix}.md`;
    suffix += 1;
  }
  const target = join(dir, name);
  writeFileSync(target, previous, 'utf-8');
  if (readFileSync(target, 'utf-8') !== previous) {
    throw new Error(`Refusing to modify note ${note.id}: history snapshot verification failed.`);
  }
}

function writeNote(note) {
  const shortId = note.id.replace(/[^a-z0-9]/gi, '').slice(0, 8) || 'note';
  const fileName = `${safeStem(note.title)} (${shortId}).md`;
  writeFileAtomic(join(NOTES_DIR, fileName), serializeNote(note));
  return `${NOTES_FOLDER}/${fileName}`;
}

function publicNote(note) {
  // Keep the vault-relative path: MCP clients need it to reference the file.
  // Internal preservation fields (prefixed "_") never leave the server.
  const out = {};
  for (const [key, value] of Object.entries(note)) {
    if (!key.startsWith('_')) out[key] = value;
  }
  return out;
}

const WRITE_TOOLS = new Set(['create_note', 'update_note', 'trash_note']);

function assertWritesAllowed(toolName) {
  if (!ALLOW_WRITES) {
    throw new Error(
      `MCP writes are disabled (read-only mode). Restart the server with MY_BOARD_MCP_ALLOW_WRITES=1 to enable ${toolName}.`,
    );
  }
}

/**
 * Refuses mutations on ambiguous or stale targets: duplicate note ids
 * (unresolved sync conflict copies) must be reconciled by My Board first,
 * and the file must still contain exactly the contents this operation
 * read — otherwise a newer external edit would be silently overwritten.
 */
function assertUnambiguousAndCurrent(note, notes) {
  const copies = notes.filter((candidate) => candidate.id === note.id);
  if (copies.length > 1) {
    throw new Error(
      `Refusing to modify note ${note.id}: ${copies.length} files share this id (unresolved conflict copies). Open My Board to reconcile them first.`,
    );
  }
  const current = readFileSync(join(VAULT, note.path), 'utf-8');
  if (current !== note._rawContent) {
    throw new Error(
      `Refusing to modify note ${note.id}: the file changed on disk since it was read. Re-read the note and retry.`,
    );
  }
}

function assertMutable(note) {
  if (note.locked && !ALLOW_LOCKED) {
    throw new Error(
      'Note is locked and cannot be modified through MCP. Unlock it in My Board, or restart the MCP server with MY_BOARD_MCP_ALLOW_LOCKED=1 to override.',
    );
  }
}

/** Mirrors the plugin rule: a note needs a title, body text, or a checklist item. */
function assertNotEmptyNote(note) {
  const hasText = note.title?.trim() || note.text?.trim();
  const hasItem = (note.checklist ?? []).some((item) => item.text?.trim());
  if (!hasText && !hasItem) {
    throw new Error(
      'Refusing to save an empty note: give it a title, body text, or a checklist item.',
    );
  }
}

function assertStatus(value) {
  if (!STATUSES.includes(value)) {
    throw new Error(`Invalid status "${value}". Allowed: ${STATUSES.join(', ')}.`);
  }
  return value;
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

const PRIVATE_POLICY_TEXT =
  'The server is read-only unless started with MY_BOARD_MCP_ALLOW_WRITES=1. ' +
  'Private-vault notes are excluded unless the server runs with MY_BOARD_MCP_ALLOW_PRIVATE=1. ' +
  'Locked notes refuse modifications unless MY_BOARD_MCP_ALLOW_LOCKED=1. ' +
  'Every update/trash first snapshots the previous version into History; if that snapshot fails, the operation is refused and the note is left unchanged.';

const TOOLS = [
  {
    name: 'list_notes',
    description: `List My Board notes in the vault (newest first). Filters: archived, trashed, label, query substring. ${PRIVATE_POLICY_TEXT}`,
    inputSchema: {
      type: 'object',
      properties: {
        archived: { type: 'boolean' },
        trashed: { type: 'boolean', description: 'When true, list trashed notes instead.' },
        label: { type: 'string' },
        query: { type: 'string' },
        limit: { type: 'number', description: 'Max results (default 100).' },
      },
    },
  },
  {
    name: 'read_note',
    description: `Read one note by id, exact title, or vault-relative path. ${PRIVATE_POLICY_TEXT}`,
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        title: { type: 'string' },
        path: { type: 'string' },
      },
    },
  },
  {
    name: 'create_note',
    description: `Create a new My Board note (Markdown file in the vault). ${PRIVATE_POLICY_TEXT}`,
    inputSchema: {
      type: 'object',
      required: ['title'],
      properties: {
        title: { type: 'string' },
        text: { type: 'string' },
        labels: { type: 'array', items: { type: 'string' } },
        color: {
          type: 'string',
          description: 'default|coral|peach|sand|mint|sage|blue|lavender|pink|gray',
        },
        pinned: { type: 'boolean' },
        archived: { type: 'boolean' },
        status: { type: 'string', description: 'inbox|next|doing|waiting|done' },
        priority: { type: 'number', description: '1..3 (3 highest)' },
        locked: { type: 'boolean' },
        privateNote: { type: 'boolean', description: 'Requires MY_BOARD_MCP_ALLOW_PRIVATE=1.' },
        extraFrontmatter: {
          type: 'object',
          description:
            'Custom frontmatter properties to store verbatim (managed keys are ignored).',
          additionalProperties: true,
        },
        checklist: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              text: { type: 'string' },
              checked: { type: 'boolean' },
              indent: { type: 'number' },
            },
          },
        },
      },
    },
  },
  {
    name: 'update_note',
    description: `Update fields of an existing note (by id). Only provided fields change; all other metadata and custom frontmatter are preserved. ${PRIVATE_POLICY_TEXT}`,
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string' },
        title: { type: 'string' },
        text: { type: 'string' },
        labels: { type: 'array', items: { type: 'string' } },
        color: { type: 'string' },
        pinned: { type: 'boolean' },
        archived: { type: 'boolean' },
        status: { type: 'string', description: 'inbox|next|doing|waiting|done' },
        priority: { type: 'number', description: '1..3 (3 highest); 0 clears' },
        checklist: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              text: { type: 'string' },
              checked: { type: 'boolean' },
              indent: { type: 'number' },
            },
          },
        },
      },
    },
  },
  {
    name: 'trash_note',
    description: `Move a note to Trash (recoverable in My Board for seven days). ${PRIVATE_POLICY_TEXT}`,
    inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
  },
  {
    name: 'search_notes',
    description: `Full-text search over titles, bodies, checklist items and labels, ranked by relevance. ${PRIVATE_POLICY_TEXT}`,
    inputSchema: {
      type: 'object',
      required: ['query'],
      properties: {
        query: { type: 'string' },
        limit: { type: 'number' },
      },
    },
  },
  {
    name: 'list_labels',
    description: 'List all labels with their note counts.',
    inputSchema: { type: 'object', properties: {} },
  },
];

/** Read-only by default: write tools are neither listed nor callable. */
const VISIBLE_TOOLS = ALLOW_WRITES ? TOOLS : TOOLS.filter((tool) => !WRITE_TOOLS.has(tool.name));

function callTool(name, args) {
  if (WRITE_TOOLS.has(name)) assertWritesAllowed(name);
  const notes = readAllNotes();
  switch (name) {
    case 'list_notes': {
      let result = notes;
      if (args.trashed === true) result = result.filter((n) => n.trashed);
      else result = result.filter((n) => !n.trashed);
      if (typeof args.archived === 'boolean')
        result = result.filter((n) => n.archived === args.archived);
      if (args.label) result = result.filter((n) => n.labels.includes(args.label));
      if (args.query) {
        const q = String(args.query).toLocaleLowerCase();
        result = result.filter((n) =>
          `${n.title} ${n.text} ${n.labels.join(' ')}`.toLocaleLowerCase().includes(q),
        );
      }
      result.sort((a, b) => b.updatedAt - a.updatedAt);
      const limit = Math.max(1, Math.min(1000, Number(args.limit) || 100));
      return result.slice(0, limit).map(publicNote);
    }
    case 'read_note': {
      const note = findNote(notes, args);
      if (!note) throw new Error('Note not found (try list_notes or search_notes).');
      return publicNote(note);
    }
    case 'create_note': {
      const labels = Array.isArray(args.labels) ? args.labels.map(String) : [];
      const wantsPrivate = args.privateNote === true || hasPrivateLabel(labels);
      if (wantsPrivate && !ALLOW_PRIVATE) {
        throw new Error(
          'Refusing to create a private-vault note through MCP: restart the server with MY_BOARD_MCP_ALLOW_PRIVATE=1 to allow private access.',
        );
      }
      const now = Date.now();
      const note = {
        id: randomUUID(),
        title: String(args.title ?? ''),
        text: String(args.text ?? ''),
        color: typeof args.color === 'string' ? args.color : 'default',
        pinned: args.pinned === true,
        archived: args.archived === true,
        trashed: false,
        labels,
        checklist: Array.isArray(args.checklist)
          ? args.checklist.map((item) => ({
              id: String(item.id ?? randomUUID()),
              text: String(item.text ?? ''),
              checked: item.checked === true,
              indent: Number(item.indent) || 0,
            }))
          : [],
        attachments: [],
        reminderRepeat: 'none',
        reminderNotified: false,
        reminderFollowUpNotified: false,
        status: typeof args.status === 'string' ? assertStatus(args.status) : undefined,
        priority:
          typeof args.priority === 'number' && args.priority > 0
            ? Math.min(3, Math.round(args.priority))
            : undefined,
        locked: args.locked === true,
        privateNote: wantsPrivate,
        extraFrontmatter: isRecord(args.extraFrontmatter) ? args.extraFrontmatter : {},
        createdAt: now,
        updatedAt: now,
        sortOrder: -now,
      };
      assertNotEmptyNote(note);
      const path = writeNote(note);
      return { ...publicNote(note), path };
    }
    case 'update_note': {
      const note = findNote(notes, args);
      if (!note) throw new Error('Note not found.');
      assertMutable(note);
      assertUnambiguousAndCurrent(note, notes);
      const dirty = new Set(['updated']);
      if (typeof args.title === 'string') {
        note.title = args.title;
        dirty.add('title');
      }
      if (typeof args.text === 'string') note.text = args.text;
      if (Array.isArray(args.labels)) {
        note.labels = args.labels.map(String);
        dirty.add('labels');
        // Mirror the plugin: the Private tag and the private flag agree.
        note.privateNote = hasPrivateLabel(note.labels);
        dirty.add('privateNote');
      }
      if (typeof args.color === 'string') {
        note.color = args.color;
        dirty.add('color');
      }
      if (typeof args.pinned === 'boolean') {
        note.pinned = args.pinned;
        dirty.add('pinned');
      }
      if (typeof args.archived === 'boolean') {
        note.archived = args.archived;
        dirty.add('archived');
      }
      if (typeof args.status === 'string') {
        note.status = assertStatus(args.status);
        dirty.add('status');
      }
      if (typeof args.priority === 'number') {
        if (args.priority > 0) note.priority = Math.min(3, Math.round(args.priority));
        else delete note.priority;
        dirty.add('priority');
      }
      if (Array.isArray(args.checklist)) {
        note.checklist = args.checklist.map((item) => ({
          id: String(item.id ?? randomUUID()),
          text: String(item.text ?? ''),
          checked: item.checked === true,
          indent: Number(item.indent) || 0,
        }));
        dirty.add('checklist');
      }
      assertNotEmptyNote(note);
      note.updatedAt = Date.now();
      snapshotPrevious(note);
      // Second stale check immediately before replacing the file: narrows
      // (but cannot atomically eliminate) the check-to-write race window.
      assertUnambiguousAndCurrent(note, notes);
      writeFileAtomic(join(VAULT, note.path), serializeExistingNote(note, dirty));
      return publicNote(note);
    }
    case 'trash_note': {
      const note = findNote(notes, args);
      if (!note) throw new Error('Note not found.');
      assertMutable(note);
      assertUnambiguousAndCurrent(note, notes);
      // Identical lifecycle to the plugin's moveToTrash(): remember the
      // archived origin for restore, and leave the private vault (flag and
      // tag) so the note is visible in ordinary Trash afterwards.
      const dirty = new Set([
        'updated',
        'trashed',
        'trashedAt',
        'archived',
        'trashedFromArchived',
        'privateNote',
        'labels',
      ]);
      note.trashedFromArchived = note.archived === true;
      note.trashed = true;
      note.trashedAt = Date.now();
      note.archived = false;
      note.privateNote = false;
      note.labels = note.labels.filter(
        (label) => String(label).trim().toLocaleLowerCase() !== 'private',
      );
      note.updatedAt = Date.now();
      snapshotPrevious(note);
      // Second stale check immediately before replacing the file: narrows
      // (but cannot atomically eliminate) the check-to-write race window.
      assertUnambiguousAndCurrent(note, notes);
      writeFileAtomic(join(VAULT, note.path), serializeExistingNote(note, dirty));
      return publicNote(note);
    }
    case 'search_notes': {
      const terms = String(args.query ?? '')
        .toLocaleLowerCase()
        .split(/\s+/)
        .filter(Boolean);
      if (!terms.length) return [];
      const scored = notes
        .filter((n) => !n.trashed)
        .map((note) => {
          const title = note.title.toLocaleLowerCase();
          const body =
            `${note.text} ${note.checklist.map((i) => i.text).join(' ')}`.toLocaleLowerCase();
          const labels = note.labels.join(' ').toLocaleLowerCase();
          let score = 0;
          for (const term of terms) {
            if (title.includes(term)) score += 10;
            if (labels.includes(term)) score += 6;
            if (body.includes(term)) score += 2;
          }
          return { note, score };
        })
        .filter((entry) => entry.score > 0)
        .sort((a, b) => b.score - a.score || b.note.updatedAt - a.note.updatedAt);
      const limit = Math.max(1, Math.min(1000, Number(args.limit) || 50));
      return scored
        .slice(0, limit)
        .map((entry) => ({ score: entry.score, ...publicNote(entry.note) }));
    }
    case 'list_labels': {
      const counts = new Map();
      for (const note of notes) {
        if (note.trashed) continue;
        for (const label of note.labels) counts.set(label, (counts.get(label) ?? 0) + 1);
      }
      return [...counts.entries()]
        .map(([name, count]) => ({ name, count }))
        .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

// ---------------------------------------------------------------------------
// JSON-RPC stdio loop
// ---------------------------------------------------------------------------

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

const rl = createInterface({ input: process.stdin, terminal: false });
for await (const line of rl) {
  const trimmed = line.trim();
  if (!trimmed) continue;
  let request;
  try {
    request = JSON.parse(trimmed);
  } catch {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    continue;
  }
  const id = request.id ?? null;
  const method = request.method ?? '';
  try {
    if (method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: request.params?.protocolVersion || '2024-11-05',
          capabilities: { tools: {} },
          instructions:
            'My Board notes are per-note Markdown files in the vault. ' +
            PRIVATE_POLICY_TEXT +
            ' Frontmatter beyond the managed keys is user metadata: updates preserve it.',
          serverInfo: { name: 'my-board-mcp', version: SERVER_VERSION },
        },
      });
    } else if (method === 'ping') {
      send({ jsonrpc: '2.0', id, result: {} });
    } else if (method === 'tools/list') {
      send({ jsonrpc: '2.0', id, result: { tools: VISIBLE_TOOLS } });
    } else if (method === 'tools/call') {
      const name = request.params?.name ?? '';
      const args = request.params?.arguments ?? {};
      try {
        const result = callTool(name, args);
        send({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] },
        });
      } catch (error) {
        send({
          jsonrpc: '2.0',
          id,
          result: {
            content: [
              {
                type: 'text',
                text: `Error: ${error instanceof Error ? error.message : String(error)}`,
              },
            ],
            isError: true,
          },
        });
      }
    } else if (method.startsWith('notifications/')) {
      // Notifications have no response.
      continue;
    } else {
      send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
    }
  } catch (error) {
    send({
      jsonrpc: '2.0',
      id,
      error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
    });
  }
}
