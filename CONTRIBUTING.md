# My Board

A local-first, mobile-ready Google Keep alternative for Obsidian — with
Markdown-file storage that syncs through your vault (Obsidian Sync,
Syncthing, iCloud or git), version history, ranked search, spreadsheet and
Word interop, and an experimental Google Keep account sync.

## Developer setup

Requires Node.js 20+ (see `.nvmrc`).

```bash
npm install
npm run check        # typecheck + production build + full test suite
npm run validate     # release validation (manifest, versions, assets)
npm run dev          # esbuild watch into main.js
```

For live development, symlink or copy this folder into a test vault at
`<vault>/.obsidian/plugins/my-board/`, enable the plugin under
**Settings → Community plugins**, and reload Obsidian after each build
(`npm run build` writes `main.js`).

## Source map

| File | Responsibility |
| --- | --- |
| `src/main.ts` | Plugin lifecycle, commands, settings tab, save queue, mutations, Google Keep sync orchestration |
| `src/storage.ts` | Per-note Markdown files (frontmatter serialize/parse), vault watching, version snapshots, atomic writes, storage verification |
| `src/view.ts` | The board: masonry layout, cards, drag reorder, sort menu, bulk selection, keyboard |
| `src/editor.ts` | Keep-style note editor sheet (autosave, checklists, slash commands, attachments, rich formatting) |
| `src/search.ts` | Inverted-index search (field-weighted, prefix + fuzzy matching) |
| `src/tables.ts` | CSV/TSV parsing, Markdown tables, dependency-free XLSX reader/writer (ZIP + XML) |
| `src/docx.ts` | Word (.docx) import/export via the same ZIP/XML core |
| `src/html.ts` | Markdown → HTML for rich-text clipboard copy |
| `src/google_keep_sync.ts` | Google Keep protocol client (master-token OAuth + `notes/v1/changes` sync), pull-apply merge logic |
| `src/data.ts` | Note/settings normalization, query grammar, three-way settings merge |
| `src/modals.ts` | Drawing canvas, label pickers, spreadsheet import/viewer, version history, image viewer |
| `src/import.ts`, `src/google_keep_html.ts` | Google Keep Takeout import pipeline |
| `test/` | Node test suite (`node --import tsx --test`), incl. golden gkeepapi fixtures in `test/fixtures/` |

## Testing

- `npm test` runs the full suite in Node — no Obsidian instance needed.
  Storage tests run against an in-memory vault mock that implements the
  adapter surface (`list/read/write/rename/remove/rmdir/...`); keep the
  mock in sync when you use new adapter APIs.
- Behavior that needs a live Obsidian (layout, gestures, modals) is
  verified manually or via CDP against a desktop instance; note the
  reproduction steps in your PR.

## Releasing

1. Bump `version` in `package.json`.
2. `npm run version` — syncs `manifest.json` + `versions.json`.
3. `npm run check && npm run validate`
4. Update `CHANGELOG.md` and the README feature list if needed.
5. Commit, then tag exactly the version (e.g. `3.7.0`) and push the tag.
   The Release workflow builds and attaches `main.js`, `manifest.json`
   and `styles.css` to a GitHub release.
6. To publish in the community directory, open a PR to
   [obsidian-releases](https://github.com/obsidianmd/obsidian-releases)
   adding the plugin to `community-plugins.json` per its submission guide.

Never commit `data.json`, `data.backup.json`, `data.pre-*.json`,
`node_modules/` or built `main.js` — `.gitignore` covers these and
`npm run validate` fails if they are tracked.

## Conventions

- TypeScript strict mode; no new runtime dependencies unless justified
  (the plugin must run identically in desktop Electron and Android
  WebViews — pure-TS implementations preferred).
- Notes are Markdown files with YAML frontmatter (`my-board: 1` marker);
  bump the format marker + `DATA_VERSION` together when the on-disk shape
  changes, and keep old files readable.
- Everything user-visible should work offline and with vault sync;
  destructive operations snapshot first (version history) rather than
  deleting silently.
