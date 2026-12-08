# My Board for Obsidian

My Board is a local-first note board for Obsidian, built around the interaction model people know from Google Keep: quick notes, checklists, pinning, labels, drag ordering, reminders, archive, Trash, drawings, audio and photo attachments.

It is a native Obsidian plugin, not a theme or a mock-up. Core note content lives as Markdown and attachments in your vault. There is no My Board-operated cloud backend or telemetry. An optional experimental Google Keep integration requires a Google account and communicates with Google's services using an undocumented protocol; it is separate from core local-first storage.

## Screenshots

Screenshots use a throwaway demo vault with sample notes — no real user data.

| Board                                                         | Editor                                                 |
| ------------------------------------------------------------- | ------------------------------------------------------ |
| ![My Board masonry board](docs/screenshots/board-masonry.png) | ![Keep-style note editor](docs/screenshots/editor.png) |

![Bulk selection with toolbar](docs/screenshots/selection.png)

## Highlights

### Board and notes

- Original minimal analog-clock logo (tapered hands, red second hand) that shows your local time with smoothly sweeping hands in the sidebar brand tile. Notes live as Markdown files in `My Board/…` folders in your vault.
- The sidebar can sit on any edge (left, right, top, bottom), collapses to an icon rail or strip, and pops back out on hover or tap. Layout is driven by the pane (container queries), so docks, split-screen and foldables adapt automatically.
- Per-note card sizes (auto/compact/medium/large) and board density settings. `Shift`+hover (or `Shift`+Enter) opens a read-only quick view with the full note.
- Existing notes open in **Live Preview** (clean rendered links with compact URL pills, headings and embeds); one click or any keypress drops into raw editing, with an Edit pill to switch back.
- Popovers and modals follow one proportion system (40–46px rows, 34–38px controls) on desktop and phone alike.
- Performance: O(1) note lookup by id, fractional-index drag ordering (one file write per move, no renumbering), and an incremental search index that re-indexes only changed notes — the board stays responsive at archive scale.
- Google Keep-style masonry: cards are dealt into the shortest column and repack automatically whenever the pane is resized — no row gaps, full use of the pane. A classic single-column list layout is one tap away (`Ctrl/Cmd+G`). Clicking the My Board logo returns Home (Notes, scroll to top), and new tabs open on the board by default (toggle in Settings → General).
- The note editor is a single scrolling sheet like Keep's: the title stays reachable, the body grows with its content (one scroller, no hidden inner editor), and everything autosaves. Empty notes are discarded to Trash on close, and the editor foot shows **Links to / Linked from** backlinks (wikilinks resolve by title even though filenames carry a stable short-id suffix).
- Pinned notes grouped above the rest in custom order.
- Text notes with a Markdown editor, formatting toolbar, live preview, word count, and `/` slash commands (table, checklist, headings, lists, divider, date, attachments, imports, reminder, color) with keyboard navigation.
- Clicking any image opens a full-screen viewer (click/wheel zoom, drag to pan, arrows/Esc navigation).
- Checklists with checked state, indentation, mouse/touch drag reordering, keyboard/button reordering, configurable new-item placement and optional "move checked to bottom".
- Markdown bodies render natively inside cards: headings, bold, italic, underline, highlights, lists, quotes, code and links.
- Note colors, pinning, labels and per-note metadata.
- Every note in scope renders on the board — no pagination, no "show more". Cards start as lightweight plain-text previews and upgrade to rich Markdown as they approach the viewport; `content-visibility` reduces off-screen layout work. Large-vault performance still depends on device, WebView, embeds and workload, so profile representative vaults before relying on a scale claim.
- Instant ranked search over an inverted index of titles, bodies, checklists, labels and attachment names: title hits outrank body hits, results are relevance-ordered, prefixes match as you type (`shop` finds shopping), small typos are forgiven (`shoppng` still finds shopping), and `"quoted phrases"` get a bonus. Searching from Notes also covers archived notes (Trash is excluded) and marks archived results.
- Search grammar: `#label`, `label:"Notes & Observations"`, `is:checklist`, `is:image`, `is:audio`, `is:attachment`, `color:blue`, and `is:pinned`, `is:archived`, `is:trashed`.

### Organize and act

- Custom drag ordering three ways: the grip handle, dragging the card body itself (like Google Keep), and keyboard (`Shift+J/K` / arrow keys on the grip).
- A proper sort menu (button at the top-right of the board): Custom order, Newest/Oldest created, Recently/Least recently modified, and Title A–Z / Z–A.
- `Shift + J` / `Shift + K` moves a focused card in custom order.
- Long-press a card on mobile to start multi-select; click the selection dot on desktop.
- Bulk pin, unpin, label, archive, restore, trash and permanent delete.
- Undo toasts for pin, archive, label, bulk and trash actions.
- Create, rename and delete labels; a label can be applied to many notes.
- Label views include active and archived notes (Trash excluded), so an imported archive stays browsable by category.
- Archive/unarchive without deleting data.
- Trash with per-note restore, permanent delete, Empty Trash, and optional automatic deletion after seven days.

### Reminders

- One-time and recurring reminders (daily, weekly, monthly, yearly).
- Quick presets: +1 hour, tonight 8pm, tomorrow 8am, next week.
- A one-time reminder gets a second 24-hour follow-up alert.
- Monthly and yearly repeats keep their original calendar day across short months and leap years.
- Reminder notices include Open, 10 min, 1 hour and Dismiss actions.
- Reminder checks run while Obsidian is open.

### Attachments and creation

- Attach photos, audio, video, PDFs and other files; they are stored as normal vault files in `My Board Attachments/`.
- Paste an image, drop files onto the editor, or use the file picker.
- Drawing canvas with pen, marker, highlighter, eraser, six colors, four thicknesses and undo.
- Audio recording through `MediaRecorder` where the platform grants microphone access.
- Attachments appear as thumbnails, audio players or file links on cards; the first image sits full-bleed at the top of the card and leads the note in the editor, exactly like Google Keep. Notes with several images show them side-by-side in a horizontally scrollable strip (next image peeking in) on both the card and in the editor. Clicking any image opens a full-screen viewer: click/wheel to zoom (drag to pan), arrow keys or buttons step through the note's images, and **Esc** returns.

### Spreadsheets and tables

- Import **CSV, TSV, Excel (.xlsx and legacy .xls) and LibreOffice (.ods)** files three ways: as one polished table note (Markdown table plus the original file attached), as one note per row, or appended into the note you are editing. Delimiters are sniffed automatically; quoted fields, embedded commas/newlines and multi-sheet workbooks are handled.
- Insert a Markdown table into any note from the editor's **+ → Table** (choose columns/rows, live preview), with numeric columns right-aligned in the preview.
- Spreadsheet attachments open in a built-in viewer: sticky header, click-to-sort columns (numeric-aware), live row filtering, sheet tabs for multi-sheet files, and one-tap Export CSV / Excel of the sheet.
- Export the visible notes (or the whole board via commands) to **CSV, Excel (.xlsx/.xls), LibreOffice (.ods), PDF, HTML, JSON (attachments embedded), Evernote (.enex), LaTeX (.tex), BibTeX (.bib), plain text or a Markdown ZIP** from the board's download menu. Exports are saved into `My Board Exports/` in your vault — so they sync to Android — and also download where the platform supports it.
- Excel files are written and read natively by the plugin (no external library): numbers, booleans and real Excel dates round-trip.

### Databases, automations and focus (Notion-inspired, local-first)

- **Database view**: switch the board to the table layout (header toggle or Settings → Layout) for a Notion-style database over your notes — Title, editable **Status** (Inbox/Next/Doing/Waiting/Done) and **Priority** (None/Low/Medium/High) selects, Labels, Due, checklist Progress, outbound/inbound link counts, and Updated, with click-to-sort columns. Status and priority also live in the editor under the title and persist in each note's Markdown frontmatter, so other tools and sync see them.
- **Local automations**: rules in Settings → Automations (no cloud, no account) evaluate on every editor save and on demand: when a note has a label / its title or text contains something / its status or priority matches / its checklist completes / a reminder falls within N days / it has no labels — then add or remove a label, pin or unpin, archive, set status or priority, or append a checklist item. Cascades are bounded (each rule fires at most once per save), changes are undoable via the normal mutate path when run manually over the board, and every rule can be enabled/disabled, edited, or deleted.
- **Focus queue**: an explainable attention ranking (crosshair in the header or the command) that scores every note from due/overdue reminders, priority, status, pinned age, open tasks, recency and inbound wikilinks — each entry shows its score and the named reasons it earned its place. No black box, no model, no network.
- **Daily briefing**: generates (or reopens) today’s briefing note — overdue, due today, top focus items with reasons, recently edited, and stale label-less notes that may deserve triage — as a normal Markdown note you can edit, archive, or link into.
- **Smart capture**: one line in, structured note out — `#label`, `!1`–`!3` priority, `~next`/`~doing`/`~waiting`/`~done` status, `@today`/`@tomorrow`/`@next-week`/`@in-3-days`/`@YYYY-MM-DD` reminders, `|` separates title from body, and `- [ ]` lines become checklist items.
- **Templates**: Markdown files in `My Board Templates/` become one-click scaffolds (a localized starter is seeded on first use) via the header command/menu — frontmatter sets labels, color, pinned, status and priority; `{{date}}`, `{{time}}`, `{{datetime}}`, `{{weekday}}`, `{{title}}` and checklist lines expand at creation.

### Private area and note locks

- **Private tag vault**: tag any note **Private** (label picker, bulk labels, drag onto the sidebar Private label, or “Move to private vault” in the card/editor menu) and it automatically leaves the board, search and counts, living in the session-gated private area in the sidebar. Entering the vault requires the private PIN you set on first use (PBKDF2-HMAC-SHA-256 verifier (600,000 iterations) stored in plugin settings; legacy PIN hashes and older work factors are upgraded after a successful unlock). **This is an interface privacy feature, not encryption**: private note files remain ordinary readable Markdown in your vault and can be read by file access, vault sync, backups, or other plugins. To take a note back out, unlock the vault first, then remove the Private tag (or use “Remove from private vault”) — it returns to the board as a normal note. An unlock lasts five minutes per session. Do not use this feature to protect confidential or regulated information; true at-rest encryption is not implemented.
- **Edit lock**: “Lock note” (card menu, editor menu, or bulk toolbar) freezes a note against edits — opening it shows a quiet locked banner with an Unlock button, title/body/checklists/actions are inert, and bulk/drag/automation edits skip it. The only sign on the card is a small lock glyph in the footer meta row. Unlocking uses the private PIN gate.

### Whiteboards

- Create a whiteboard from the top-bar presentation button or the **Create a whiteboard note** command. It is a full infinite canvas (Miro/FigJam-style): Markdown-rendered sticky notes with a color palette, text boxes, labeled rectangles and ellipses, curved and labeled connectors that attach to elements and follow them when moved, smoothed freehand drawing, images, section frames (dragging a frame carries its contents), and embed cards for any vault file (notes, images, PDFs) — picked from a searchable vault picker, pasted as a wikilink, or dropped onto the canvas; text files dropped or pasted become stickies. Tools include pan/zoom/pinch, marquee and multi-select, resize, duplicate, an eraser, starter templates (brainstorm, flowchart, kanban, meeting), a contextual selection panel (lock, opacity, z-order, align/distribute), `Ctrl+F` find-in-board, and an overview minimap, with undo/redo throughout. Boards export to PNG and SVG and interoperate with Obsidian Canvas files (`.canvas`) in both directions. Layouts persist as JSON sidecars in `My Board Whiteboards/` and sync with the vault (Obsidian Sync, Syncthing, iCloud, git); the note body keeps a readable Markdown text mirror — including embed wikilinks, so backlinks and the graph see board connections — and board cards show a live thumbnail of the canvas.

### Works with Word, Docs and OneNote

- Import **Word documents (.docx)** as Markdown notes (headings, emphasis, lists, tables, links, and embedded images extracted as attachments) from the editor's + menu or the **Import Word document** command — the original file stays attached. Export any note (or the visible board) back to genuine **.docx** that Word, Google Docs and LibreOffice open.
- Import and export **Evernote (.enex)** notebooks: tags become labels, resources travel as attachments (MD5-image references rewritten to saved files), and exports carry note HTML and attachments back out.
- **Clip any web page** with the **Import from URL** command or board menu: the page title and readable body become a draft note for review. **Import folder** pulls every Markdown file under a vault folder in as notes, with subfolders becoming labels and local image embeds copied in as attachments.
- **LaTeX first-class**: import `.tex`/`.latex`/`.ltx` documents as Markdown notes — sections, emphasis, lists, `tabular` tables, footnotes and citations convert cleanly, math (`$…$`, `$$…$$`, equation/align environments) is preserved verbatim for Obsidian to render, `\input`/`\include` files resolve from the vault, simple `\newcommand`/`\def` macros expand, and embedded images found in the vault attach automatically. Export notes to professional **.tex** (article class, geometry, hyperref, booktabs `tabularx` tables, listings code blocks, checklist boxes) and **BibTeX (.bib)** references (DOIs/URLs/years recovered from note text). Import `.bib` files as reference notes with keywords as labels. Dragging a `.tex` or `.bib` file onto the board imports it the same way.
- Import and export **portable note formats**: JSON, standalone HTML, plain text, Markdown and ZIP archives move in both directions, and every format has a command (`obsidian command id=my-board:…`) for CLI/MCP automation. Notes can also be shared via the platform share sheet (or copied) from the editor and card menus.
- **Copy as rich text** puts formatted HTML on the clipboard: paste a note into Google Docs, Word, OneNote or email with headings, emphasis, tables and checklists intact (plain-text fallback where rich clipboard is unavailable).
- Combined with the CSV/Excel engine, a .docx, .xlsx or .csv can live inside a note, be previewed, edited as Markdown, and exported again — all inside your Obsidian vault.

### Android, foldables and dynamic layout

- The board layout is driven by **container queries on the pane itself**, not the window alone, and is designed to adapt to narrow docks, split-screen, phone cover screens and unfolded foldables. Masonry repacks on resize. Real-device validation across Android manufacturers, iOS WebViews and foldable postures remains a release requirement.
- Touch targets are ≥40px where it matters, safe-area insets are respected, and nothing in the layout depends on a fixed screen size.

### Version history

- Every edit automatically snapshots the note's previous contents into a `My Board History/` folder in your vault (deduplicated, capped per note, and synced like everything else).
- Open **Version history…** from a note's menu (editor or card) to browse snapshots newest-first, preview any version rendered as it looked, download it as Markdown, or restore it — restoring keeps the current contents as a version too, so it is always reversible. Individual snapshots can be deleted with the trash button on their row, or all of them at once with **Delete all versions** (the current note is never affected).
- Tune it in settings: turn snapshots off, or keep 10–200 versions per note. Permanently deleting a note also removes its history.

### Import and data safety

- Import a Google Keep Takeout export from inside Obsidian (**Import Google Keep Takeout** command).
- Import is idempotent: notes are matched by Keep's creation timestamp and by a content fingerprint, so a second run skips existing notes.
- Keep HTML formatting is converted to Markdown, including bold/italic/underline, headings, lists, links, quotes and line breaks.
- Keep colors, labels, pin/archive/Trash state, checklist contents, annotations and image attachments are preserved.
- Existing v1/v2 My Board data is normalized and upgraded on load; malformed fields are ignored instead of breaking the board.
- An offline importer is included for seeding a vault before Obsidian starts (see below).

## Install on desktop (macOS/Windows/Linux)

1. Install Obsidian 1.11.4 or newer.
2. Copy the `my-board` folder into `<Vault>/.obsidian/plugins/my-board/` (use your active config folder if it is not `.obsidian`).
3. The folder must contain `manifest.json`, `main.js` and `styles.css` directly.
4. In Obsidian, open **Settings → Community plugins**.
5. If Restricted Mode is on, turn it off. Then enable **My Board**.
6. Open it from the lightbulb ribbon icon or the command **Open My Board**.

## Install on Android

1. Copy the same `my-board` folder into the vault on the phone. Obsidian Sync, Syncthing, a USB transfer or a file manager all work.
2. Open Obsidian on the phone and go to **Settings → Community plugins**.
3. Turn off Restricted Mode if needed and enable **My Board**.
4. If the file picker or microphone does not appear, check Android app permissions for Obsidian (Files/media and Microphone).
5. Long-press a note to multi-select. Drag from the grip handle to reorder.

The manifest is not desktop-only, and the layout is designed for narrow screens: the navigation becomes a horizontal strip, the board switches to one or two columns, toolbars scroll horizontally, the editor footer stays visible above the keyboard, and buttons meet touch-target sizes.

## Import a Google Keep Takeout

### Inside Obsidian

1. Unzip the Takeout export.
2. Copy its `Takeout/Keep` folder into the vault, for example `Keep Takeout/Takeout/Keep`.
3. Run **Import Google Keep Takeout** from the command palette.
4. Press **Scan vault for Takeout folders**, choose the folder (or type its vault-relative path), then **Import notes**.
5. Previously imported notes are skipped. Imported Trash notes receive a fresh seven-day window.

### Offline (before Obsidian starts)

The included script uses the plugin's own parser and is useful for a large first import:

```bash
cd <Vault>/.obsidian/plugins/my-board
npm install
npx tsx scripts/import-takeout.ts \
  --source "/path/to/Takeout/Keep" \
  --vault "/path/to/Vault"
```

It writes `data.json` for the plugin, copies attachments into `My Board Attachments/`, and backs up an existing `data.json` first. Run it with Obsidian closed.

## Storage, sync and portability

My Board is local-first and portable by design — no database, no server, no lock-in:

- **Notes are individual Markdown files** in `<Vault>/My Board/` (one per note, YAML frontmatter for metadata, Markdown body). They are the source of truth and behave exactly like any other Obsidian notes: readable, editable and searchable in plain Obsidian, and they sync with Obsidian Sync, Syncthing, iCloud or git unchanged.
- **Attachments** are ordinary vault files in `<Vault>/My Board Attachments/`; **version snapshots** live in `<Vault>/My Board History/<note id>/` as full note files; **exports** go to `<Vault>/My Board Exports/`.
- **`data.json`** (in the plugin folder) holds only settings + the label registry, plus a rolling `data.backup.json` mirror. Saves write it only when something changed, and merge it three-way against the last state both devices agreed on — a setting changed on your phone survives a save from your Mac and vice versa, and labels union instead of clobbering.
- **Crash-safe writes**: note files are staged to a temp file and renamed over the original, so a crash mid-save can never truncate a note.
- **Sync conflicts** resolve losslessly in both directions: if Obsidian Sync (or Syncthing) leaves a conflicted copy of a note, the newest version loads, the losing file (whichever name it has) is preserved in version history and removed, and a winning conflict copy is renamed to the canonical filename — so a stale file can never resurrect a deleted note. Manual copies with no conflict sibling are reported but left untouched.
- **Network privacy:** link previews show only domains by default. The optional “Fetch link preview details online” setting (Settings → General, off by default) enables OpenGraph title/thumbnail fetches; loopback, private-network and local addresses appearing in a URL are not fetched automatically. (A public hostname that resolves or redirects to a private address is a known residual limitation of the platform fetcher.)
- **Settings → Verify storage** compares the index with what's on disk (missing files, orphans, duplicate ids, snapshot count) — run it any time after a big sync to confirm everything is consistent.
- Deleting a note file in Obsidian deletes the note everywhere once synced; permanently deleting a note also removes its version history. Deleting Trash-aged notes follows the same seven-day rule as Google Keep.
- Filenames are title-derived with a stable short-id suffix, sanitized for Windows/macOS/Android filesystems; renaming a note never renames its file, so sync never sees phantom renames.

For multi-device use, enable Obsidian Sync (or your vault sync of choice) and confirm the `My Board/`, attachment and history folders sync. Core board storage and features are local-first; the optional Google Keep integration makes network requests when enabled.

**Capability notes:** board operation reads only the managed note folders (recursively). Broader vault enumeration happens only inside features you invoke — folder/document import, attachment resolution, whiteboard file selection. The clipboard is write-only (copy-as-rich-text / share fallbacks); paste handling occurs only on explicit paste events. Google Keep sync _metadata_ (cursors and mappings, never the token) lives in `localStorage` under a vault-specific key so different vaults never share sync state; the master token itself lives in Obsidian SecretStorage.

## Google Keep sync (experimental)

Google offers **no public Keep API for personal accounts** (the official Keep API is Workspace-only), so My Board syncs with Google Keep using the same unofficial protocol as the established [gkeepapi](https://github.com/kiwiz/gkeepapi) client: a master token is exchanged for a short-lived OAuth token, then notes sync via the `notes/v1/changes` endpoint — on desktop and in the Android app alike.

**Connecting (per device):**

1. On your Android device signed into Google Keep, obtain your account's master token (the token-extractor method documented by gkeepapi) — it's a long string starting with `mt.` (or similar). You only need to do this once per Google account.
2. In Obsidian: **Settings → My Board → Google Keep sync** — enter your email and master token, then **Pull now**. The master token is stored using Obsidian's per-vault SecretStorage API, separately from note files and the plugin's synced `data.json`. Obsidian documents SecretStorage values as local-storage data keyed to the vault; this is better isolation than a shared plugin key, not a claim of hardware-backed or encrypted-at-rest protection. Non-secret cursors and mapping metadata remain device-local. Older plaintext localStorage tokens are migrated on first load and removed from the legacy record. Treat the token like a password: it can grant broad access to your Google account. Revoke it from your Google Account's third-party access page at any time, or use **Disconnect** here.

**How sync behaves:**

- **Pull** (manual button, or automatically on startup at most hourly): new/changed Google Keep notes land in your vault (attachments download too). If you edited the same note locally since the last pull, your version is kept and reported — nothing is overwritten blindly, and every overwritten note is snapshotted to version history first. Notes deleted in Google Keep are trashed here, never permanently deleted by a pull.
- **Push** is always manual (**Push…** in settings, or the `Google Keep: push local changes` command): notes created/changed since your last pull are uploaded (text, lists, colors, labels, pin/archive/trash). Notes you deleted locally are _not_ deleted on Google, and **attachments are not uploaded** (the Keep API client doesn't support media upload upstream either). Reminders live in a separate Google system and aren't synced yet.
- Takeout-imported notes are recognized by creation time + title and adopted instead of duplicated.

This is experimental and depends on an unofficial protocol Google can change or block at any time. Your vault notes are always the safe copy — sync never deletes local data irreversibly. If Google behaves unexpectedly, Disconnect and fall back to Takeout import, which this plugin also supports fully offline.

## CLI & MCP

My Board is built to be driven from outside Obsidian, on desktop and Android alike:

**Obsidian CLI** (Obsidian 1.12+; enable under _Settings → General → Command line interface_). Every plugin action is a registered command, so the full surface is scriptable:

```shell
obsidian commands                                   # list every command id
obsidian command id=my-board:open-my-board      # open the board
obsidian command id=my-board:create-note     # new note
obsidian command id=my-board:export-csv
obsidian command id=my-board:google-pull
obsidian search query="meeting notes"               # vault-wide search (core)
```

**MCP server** (`scripts/mcp-server.mjs`, zero dependencies): a stdio Model Context Protocol server that reads/writes the same Markdown note files, so agents (Claude, Cursor, …) can list, read, search, create, update and trash My Board notes without Obsidian running. Point it at your vault:

```json
{
  "mcpServers": {
    "my-board": {
      "command": "node",
      "args": ["/absolute/path/to/my-board/scripts/mcp-server.mjs"],
      "env": { "MY_BOARD_VAULT": "/absolute/path/to/your/vault" }
    }
  }
}
```

Tools: `list_notes`, `read_note`, `create_note`, `update_note`, `trash_note`, `search_notes`, `list_labels`. Edits made through MCP appear in Obsidian immediately (vault watcher), and vice versa. Optional env: `MY_BOARD_NOTES_FOLDER` (default `My Board`).

MCP access policy: the server is **read-only by default** — write tools are neither listed nor callable until it is started with `MY_BOARD_MCP_ALLOW_WRITES=1`. Private-vault notes are excluded from every tool unless `MY_BOARD_MCP_ALLOW_PRIVATE=1`, and locked notes refuse updates/trash unless `MY_BOARD_MCP_ALLOW_LOCKED=1`. Updates preserve all other frontmatter (including custom properties) verbatim, refuse stale or duplicate-id targets instead of overwriting newer work, snapshot the previous version into the note's History folder first (aborting if that fails), and write atomically. The MCP server is a standalone zero-dependency script: for a Community Plugin install, download the source archive, extract it, and point your MCP client at its `scripts/mcp-server.mjs`.

## Build from source

Requires Node.js 20+ (see `.nvmrc`).

```bash
npm install
npm run check      # typecheck + production build + tests
```

Other scripts:

```bash
npm run dev        # esbuild watch
npm run build      # production main.js
npm run typecheck
npm test
```

The installable folder is `manifest.json`, `main.js` and `styles.css`. `main.js` is generated from `src/` and bundled for Obsidian's CommonJS plugin loader.

## Keyboard shortcuts

| Key                                  | Action                                                                                                                                                                                         |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `C`                                  | New note                                                                                                                                                                                       |
| `L`                                  | New checklist                                                                                                                                                                                  |
| `/`                                  | Focus search                                                                                                                                                                                   |
| `E`                                  | Archive/unarchive focused note                                                                                                                                                                 |
| `F`                                  | Pin/unpin focused note                                                                                                                                                                         |
| `#`                                  | Move focused note to Trash                                                                                                                                                                     |
| `Shift + J` / `Shift + K`            | Move focused note down/up in custom order                                                                                                                                                      |
| `Ctrl/Cmd + G`                       | Cycle layout (grid / list / table)                                                                                                                                                             |
| `Ctrl/Cmd + A`                       | Select all notes in the current view — Notes, any label/tag, Archive, Trash, Reminders, search results, or the private vault (press again to clear; inside a text field it still selects text) |
| `O`                                  | Open the focused note                                                                                                                                                                          |
| `Del`                                | Move selected notes to Trash                                                                                                                                                                   |
| `?`                                  | Show the keyboard shortcuts help                                                                                                                                                               |
| `Ctrl/Cmd + Enter` or `Ctrl/Cmd + S` | Save the open editor                                                                                                                                                                           |
| `Escape`                             | Clear selection or close the search field                                                                                                                                                      |

Shortcuts run anywhere on the board page while the board pane is active (including label/tag and vault views); inside an input, textarea, select or modal they keep their native meaning.

## Language and localization

The interface uses locale dictionaries (`src/locales/`) with English as the complete source dictionary (856 keys); untranslated strings fall back to English. Settings → General → **Language** offers _Auto (system language)_ plus nine shipped locales — English, Español, Français, Deutsch, हिन्दी, 日本語, 简体中文, Português (Brasil), and العربية — detected in the order: your explicit choice → Obsidian's app language → your OS/system languages → English. Switching applies immediately to the board, editor, settings, whiteboards, and notices. Dates, times, relative ages ("3m ago"), numbers, and plural forms are formatted with `Intl` in the active locale. The eight non-English locales currently contain 349 translated keys each (about 40.8% of the English dictionary); substantial feature areas still fall back to English. This is a known localization gap, not full translation coverage.

## Honest platform boundaries

My Board is a local app, so a few Google Keep behaviors are intentionally different:

- No Google account sync, sharing, collaborators, comments, Keep API or Gemini integration.
- No OS-level alarm guarantee. Reminders are checked while Obsidian is running and shown as notices, not as Android alarms when Obsidian is closed or suspended.
- No OCR or search inside image content.
- Audio recording depends on the WebView, microphone permission and `MediaRecorder` support. Some Android builds use `.m4a`; desktop may use `.webm`.
- Drag gestures, drawing pressure and microphone permissions need real-device validation. They are implemented for touch but cannot be fully exercised by automated desktop tests.
- Home-screen widgets, Wear OS/Apple Watch apps and system share-sheet targets are outside the Obsidian plugin API.
- Markdown is the native body format, so Google Keep's formatted text becomes Markdown rather than a byte-for-byte copy of its editor state.

## Verification

See `RELEASE-READINESS.md` for the change summary, verification limits, and the remaining work required before public-directory submission. This source package has not been smoke-tested inside Obsidian on desktop or mobile in this environment.

## License and attribution

My Board is an independent local work-alike. Google Keep is a trademark of Google LLC. This project does not include Google branding, assets, SDKs or account services.

Author: Kartik Jangid (22kartikjangid@gmail.com). Released under the MIT License.
