#!/usr/bin/env node
/**
 * Offline Takeout importer used to seed a vault before Obsidian is running.
 *
 * It reuses the plugin's own parser (src/takeout_import.ts) so the result is identical
 * to the in-app command. Images are copied into the vault's attachment folder.
 *
 * Usage:
 *   npx tsx scripts/import-takeout.ts --source "/path/to/Takeout/Keep" --vault "/path/to/Vault"
 */

import fs from 'node:fs';
import path from 'node:path';
import { DOMParser } from 'linkedom';

import { DEFAULT_SETTINGS, normalizeData } from '../src/data';
import { parseGoogleKeepNote } from '../src/takeout_import';
import type { Note } from '../src/types';
import { mimeFromName, safeFileName, splitFileName } from '../src/util';

(globalThis as unknown as { DOMParser: typeof DOMParser }).DOMParser = DOMParser;

function arg(name: string, fallback?: string): string {
  const index = process.argv.indexOf(`--${name}`);
  if (index >= 0 && process.argv[index + 1]) return process.argv[index + 1];
  if (fallback !== undefined) return fallback;
  throw new Error(`Missing --${name}`);
}

const source = path.resolve(arg('source'));
const vault = path.resolve(arg('vault'));
const limit = Number(arg('limit', '0')) || 0;

if (!fs.existsSync(source) || !fs.statSync(source).isDirectory()) {
  throw new Error(`Source folder does not exist: ${source}`);
}

const pluginDir = path.join(vault, '.obsidian', 'plugins', 'my-board');
if (!fs.existsSync(pluginDir)) {
  throw new Error(`My Board is not installed in this vault: ${pluginDir}`);
}

const attachmentFolder = path.join(vault, 'My Board Attachments');
fs.mkdirSync(attachmentFolder, { recursive: true });

const files = fs
  .readdirSync(source)
  .filter((name) => name.toLowerCase().endsWith('.json') && !name.startsWith('.'))
  .sort();

const notes: Note[] = [];
const seenKeepIds = new Set<string>();
const seenFingerprints = new Set<string>();
const copied = new Set<string>();
let skipped = 0;
let attachmentCount = 0;
let errors = 0;

for (const name of files) {
  if (limit && notes.length >= limit) break;
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(path.join(source, name), 'utf8'));
  } catch {
    skipped += 1;
    continue;
  }
  const keepId =
    raw && typeof raw === 'object' && 'createdTimestampUsec' in raw
      ? String((raw as Record<string, unknown>).createdTimestampUsec)
      : name;
  if (seenKeepIds.has(keepId)) {
    skipped += 1;
    continue;
  }
  const parsed = parseGoogleKeepNote(raw, { order: 0, keepId });
  if (!parsed) {
    skipped += 1;
    continue;
  }
  const fingerprint = `${parsed.note.createdAt}|${parsed.note.title}|${parsed.note.text.length}`;
  if (seenFingerprints.has(fingerprint)) {
    skipped += 1;
    continue;
  }
  const note = parsed.note;

  for (const ref of parsed.attachmentRefs) {
    const candidate = path.join(source, ref.filePath);
    if (!fs.existsSync(candidate)) {
      errors += 1;
      continue;
    }
    if (copied.has(candidate)) continue;
    const { stem, ext } = splitFileName(safeFileName(path.basename(candidate)));
    let target = path.join(
      attachmentFolder,
      `keep-${keepId.replace(/[^a-z0-9]/gi, '').slice(0, 18)}-${stem.slice(0, 40)}${ext}`,
    );
    if (fs.existsSync(target)) {
      target = path.join(
        attachmentFolder,
        `keep-${keepId}-${Date.now().toString(36)}-${stem.slice(0, 40)}${ext}`,
      );
    }
    fs.copyFileSync(candidate, target);
    copied.add(candidate);
    attachmentCount += 1;
    note.attachments.push({
      path: `My Board Attachments/${path.basename(target)}`,
      name: path.basename(candidate),
      mime: ref.mimetype || mimeFromName(candidate),
    });
  }

  notes.push(note);
  seenKeepIds.add(keepId);
  seenFingerprints.add(fingerprint);
  if (notes.length % 200 === 0) {
    process.stdout.write(`\rparsed ${notes.length} notes…`);
  }
}

if (notes.length) process.stdout.write('\n');

const labels = new Set<string>();
const labelsFile = path.join(source, 'Labels.txt');
if (fs.existsSync(labelsFile)) {
  for (const line of fs.readFileSync(labelsFile, 'utf8').split(/\r?\n/)) {
    if (line.trim()) labels.add(line.trim());
  }
}
for (const note of notes) for (const label of note.labels) labels.add(label);

const data = normalizeData({
  version: 3,
  notes,
  labels: [...labels],
  settings: { ...DEFAULT_SETTINGS },
});

const output = path.join(pluginDir, 'data.json');
if (fs.existsSync(output)) {
  const backup = `${output}.backup-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  fs.copyFileSync(output, backup);
  console.log(`Backed up existing data.json -> ${path.basename(backup)}`);
}
fs.writeFileSync(output, JSON.stringify(data));

const active = data.notes.filter((note) => !note.archived && !note.trashed).length;
const archived = data.notes.filter((note) => note.archived && !note.trashed).length;
const trashed = data.notes.filter((note) => note.trashed).length;
const bytes = fs.statSync(output).size;

console.log(
  `Imported ${data.notes.length} notes (${active} active, ${archived} archived, ${trashed} trash).`,
);
console.log(`Copied ${attachmentCount} attachments; ${errors} missing files; ${skipped} skipped.`);
console.log(`Wrote ${path.relative(vault, output)} (${(bytes / 1024 / 1024).toFixed(2)} MB).`);
