# Changelog

## 0.0.13 — Obsidian compatibility and provenance

No new features. Addresses the official review's compatibility and supply-chain findings.

- **Release provenance:** the Release workflow now generates GitHub artifact attestations (Sigstore/in-toto) for `main.js`, `manifest.json`, and `styles.css` on every tagged release; verify with `gh attestation verify <file> --repo siebengestirn/my-board`.
- **Files and timers:** all `as TFile` casts replaced with resolve-once `instanceof` guards; indexed-file removal checks the FileManager trash result and aborts loudly on refusal (no trace-free `Vault.delete` fallback — unresolvable files are staged recoverably); global timers route through `window` where available; the XLS parser's global scratch state is now a local variable; `activeLeaf` replaced with `getActiveViewOfType`.
- **Hotkey:** the default global `Mod+G` binding is removed (it collided with user and other-plugin hotkeys); the layout shortcut still works inside the active board pane, and the command remains bindable in Obsidian settings.
- **Sync metadata isolation:** Google Keep localStorage metadata is now keyed per vault, so two vaults synced to different accounts cannot mix cursors or mappings (legacy shared key migrates on first load).
- README gains a screenshot gallery (captured in a throwaway demo vault with sample data) and explicit capability disclosures for vault enumeration and clipboard use.

## 0.0.12 — Private Vault reliability

No new features. Automatic locking can no longer discard unsaved private work.

- **Failed flush on lock preserves the editor:** session expiry first flushes a private editor while still unlocked; if that flush fails, the editor stays open with the draft intact (the session still locks everywhere else), a recovery stash (`editor-recovery-<noteId>.json`) is written to the plugin folder, and the user is notified explicitly. The next successful unlock retries the save and closes the editor only when it lands.
- **Behavioral private-boundary tests:** locking with a failing flush (and retry-on-unlock), reminder silence for private notes, editor/restore gates while locked, and Private-label reservation are now covered end-to-end in the load suite, beyond source-pattern assertions.

## 0.0.11 — Private Vault integrity

No new features. The private visibility gate is now enforced consistently across the whole app, with a real session lifecycle.

- **Central access authority:** one `canAccessNote`/`requireNoteAccess` gate now covers editor opening, whiteboards, version history and restoration, clipboard copy, sharing, exports, automations, and the focus queue. Command-palette exports and Google Keep pushes exclude private (and, for push, edit-locked) notes entirely; reminders never surface private titles/previews in notifications; automations and focus ranking skip private notes while the vault is locked.
- **Real five-minute session expiry:** unlocking starts a lock timer (and backgrounding the app locks immediately). Expiry flushes a private editor's pending save while still unlocked, then closes private editor/whiteboard/history surfaces, clears the session, and re-renders every view behind the lock screen. Unlocking is single-flight, and an explicit **Lock private vault** command ends the session on demand. PIN changes now verify persistence before reporting success.
- **Canonical private state:** normalization derives `privateNote` from the flag OR the Private tag (any locale spelling), so an externally edited file carrying only the tag loads vaulted. The Private label is reserved: it cannot be renamed or deleted, is never added to the ordinary label registry, and no longer appears as an ordinary sidebar label (the vault has its own entry).
- **Database selection sync:** select-all and toggles now highlight `.mb-db-row` rows (with `aria-selected`) in table layout, matching card behavior.
- Repository-wide comment audit completed (18 violations corrected, one tautology removed, re-audit clean aside from false positives).

## 0.0.10 — Transaction and import integrity

Closes the integration residuals from the independent 0.0.8 review. No new features.

- **Operation-specific save receipts:** `saveBoard()` now resolves a structured `SaveResult` (`noteDataPersisted` / `metadataPersisted`) for the exact merged batch that persisted the caller's request, instead of one aggregate drain result. An unrelated earlier failure can no longer make a successful permanent deletion look failed (which restored notes whose files were already gone), and a metadata-only failure no longer misreports a committed Markdown deletion. Permanent deletion and Trash purging decide from `noteDataPersisted`.
- **Markdown ZIP import can no longer overwrite:** destinations are planned before any write — archive structure is preserved, collisions with existing vault files (or earlier planned entries, case-insensitively) get `(imported)`/`(imported N)` names, and entries whose My Board id already exists (in the vault or earlier in the archive) are skipped and counted. Basename flattening is gone.
- **Small-vault wipe protection:** the circuit breaker now trips on any complete-board deletion regardless of board size (including 1–19 notes), plus the existing ≥1,000 and >10% triggers.
- **Linear authorization lookup:** the authorized-id set is built once per save instead of per candidate (no quadratic behavior on 10k-note Empty Trash).
- **Backup completeness:** the pre-upgrade backup now includes the `<notes> Removed` staging folder, and enumeration/stat/size anomalies all abort fail-closed.
- **Strict ZIP validation:** exact declared entry counts, per-entry CRC32 verification, duplicate normalized-path rejection, and compressed-size checks before reading picked files (with a lower cap on low-core-count/mobile devices); archive reading now happens inside the import error handler so oversized files surface as proper import errors.
- **MCP:** recursive note discovery (nested notes visible and writable), a second stale-content check immediately before writing, and accurate optimistic-detection wording.

## 0.0.9 — Quick-view image alignment fix

- Shift+hover quick view: a note with a single image now spans the full bleed width of the preview instead of sitting at 82% width with dead space on the right (the 82% peek is kept for multi-image carousels, where it signals swipeability).

## 0.0.8 — Recovery and deletion integrity

Closes the two P1 integration defects from the independent 0.0.7 review. No new features.

- **Permanent-deletion authorization is scoped and survives the save queue:** the previous boolean flag was dropped when `saveBoard()` cloned delta requests, so large Empty Trash operations were refused by the circuit breaker after their history had already been deleted — notes would resurrect on reload with no versions. Authorization is now the exact set of ids a deliberate operation named, cloned into the stable request, unioned (per-id) across coalesced saves, and enforced per-id in storage: unrelated deletions in the same save keep the breaker armed. `permanentlyDelete()` and the expired-Trash purge now delete version history only *after* the Markdown deletion persists, and restore the notes in memory if it fails.
- **Pre-upgrade backups fail closed:** directory-enumeration failures, stat failures, oversized files, and actual-size mismatches abort initialization instead of being recorded as an “incomplete” backup that still authorized proceeding. The verified manifest must declare completeness (and matching file count) before the version marker may advance.
- **Unindexed files are never hard-deleted:** when the vault index cannot resolve a previously indexed note path, removal stages the file in a sibling `<notes> Removed` folder (recoverable by hand) instead of `adapter.remove()`.
- **Strict ZIP validation:** archives must contain exactly the declared number of central-directory entries, every entry's CRC32 is verified, duplicate normalized paths are rejected, and picked archive files are size-checked (`file.size`) before being read into memory.
- **Stronger deletion thresholds:** also trips at ≥1,000 deletions or at ≥10 deletions covering at least half the indexed board.
- **MCP:** recursive note discovery (nested notes are visible and writable), a second stale-content check immediately before writing, and accurate “optimistic stale-write detection” wording (no atomic CAS is claimed across independent writers).

## 0.0.7 — Trust hardening

No new features. This milestone makes destructive and bulk behavior fail closed.

- **Storage deletion circuit breaker:** reconciliation saves (`sync`/`syncDelta`) refuse anomalously large deletion sets (more than 25 notes and more than 10% of the indexed board) before touching any file. Only deliberate permanent deletion (confirmed Empty Trash, retention purge) may pass, via an explicit flag threaded through the save queue. Indexed note files are now removed through Obsidian's FileManager trash (recoverable from the system trash) instead of a trace-free delete.
- **Verified pre-upgrade backup:** the first run of a new version writes `My Board Backups/pre-<old>-to-<new>-<timestamp>.zip` with a SHA-256 hash manifest over notes, attachments, whiteboards, and history (plaintext, like the notes themselves), re-reads and re-hashes it, and only then allows storage mutations. If the backup cannot be created or verified, initialization stops with all files untouched.
- **Bounded archive handling:** ZIP import enforces entry-count, per-entry, cumulative-size, and compression-ratio budgets with streaming decompression that aborts past the budget; declared sizes, local offsets, and actual inflated lengths are validated. Unsafe entry paths (absolute, drive-qualified, `..` segments) are rejected, closing the Takeout extraction escape.
- **Persistent snapshots for central mutations:** every `mutateNotes()` operation (bulk archive/label/pin/status/trash, automations, card actions) snapshots the previous contents to version history before applying changes, in bounded batches; a failed snapshot refuses the mutation untouched. The snapshot signature now covers status, priority, card size, lock, and private flags.
- **MCP safety:** read-only by default (`MY_BOARD_MCP_ALLOW_WRITES=1` enables create/update/trash; write tools are unlisted and refused otherwise), compare-and-swap checks refuse to overwrite files changed since they were read, ambiguous duplicate ids refuse mutation, and the server is documented as a standalone artifact for directory installs.
- **Recovery artifact:** a failed Markdown save now writes a dedicated verified `recovery-<timestamp>.json` (merged back on next startup, Markdown winning ties) instead of silently turning the slim `data.json` settings file into a second full board store.
- **Bounded preview parsing:** OpenGraph extraction is a linear single-pass meta-tag scanner (comments skipped, quote-aware tag ends, 500-tag cap, stops when found) replacing a quadratic backtracking regex, with hostile-input regression timing.
- **Consistency fixes:** nested notes under the notes folder now load recursively (matching the event path), and the mtime-based updated-date rule applies identically on load (after duplicate resolution) and on vault events.

## 0.0.6 — Network policy completion and release evidence

Closes the residuals from the independent 0.0.5 review. No new features.

- **Special-purpose destination classification is now table-driven:** automatic preview fetching uses longest-prefix matching over the IANA special-purpose registries for IPv4 and IPv6, including the deprecated 6to4 relay range (`192.88.99.0/24`), the `2001::/23` protocol-assignments aggregate (ORCHID, benchmarking, Teredo, …) with its globally reachable exceptions (`2001:1::1/128`, `2001:1::2/128`, `2001:3::/32`, `2001:4:112::/48`, `192.0.0.9/32`, `192.0.0.10/32`), and 6to4 (`2002::/16`) judged by its embedded IPv4 address. Fetching remains off by default.
- The YAML flow-collection regression now verifies every managed-field callback (status, priority, title, labels) against real-YAML-parsed post-update frontmatter.

## 0.0.5 — Lossless YAML and network boundary completion

Closes the two residuals from the independent 0.0.4 review. No new features.

- **Multiline flow collections in MCP are now boundary-safe:** frontmatter segmentation and parsing track YAML lexical state across lines — flow-collection depth (`{}`/`[]`), quoted-string state with escapes, comments, and block-scalar (`|`/`>`) regions. A nested `status:`/`title:`/`updated:` inside a user's multiline flow mapping, flow sequence, quoted scalar, or block scalar is no longer mistaken for a top-level managed property, so MCP updates can no longer corrupt custom metadata or drop commas. Regression-verified against the reviewer's exact fixture shape plus a real-YAML parse check.
- **Preview-fetch destination policy completed:** the IANA documentation ranges `3fff::/20` and SRv6 `5f00::/16` are rejected, `home.arpa` (RFC 8375 residential naming) is rejected, and unqualified dotless hostnames (which resolve through local search domains) are rejected for automatic fetching. Fetching remains off by default.

## 0.0.4 — MCP and boundary hardening

Closes the residual findings from the independent 0.0.3 review. No new features.

- **Lossless YAML keys in MCP:** frontmatter segment recognition now handles every valid block-mapping key form — dotted (`custom.key`), spaced (`my custom key`), quoted, Unicode, slash- and colon-containing plain keys, and explicit `? key` entries. Regression coverage updates seven different managed properties against such a file and proves every custom line survives verbatim.
- **History snapshots are fail-closed:** if an MCP update/trash cannot create and verify its History snapshot, the operation is refused and the note file is left byte-identical (previously the error was only logged and the overwrite proceeded).
- **MCP Trash matches the plugin lifecycle:** trashing records `trashedFromArchived`, and clears the private flag and Private tag — so a trashed private note is visible in ordinary Trash and restores to its archived state, exactly as in-app trashing behaves.
- **URL policy edge cases:** protocol-relative destinations (`//host`, `\\host`, `/\host`) are rejected in generated HTML instead of being treated as relative; out-of-range numeric HTML entities fail closed without throwing; documentation (TEST-NET), benchmarking, Teredo, discard-only, documentation-IPv6, and NAT64 ranges are excluded from automatic preview fetches.
- **Empty-note rule enforced in MCP:** `create_note`/`update_note` refuse results with no title, no body text, and no checklist item (checklist-only notes remain allowed).
- The MCP server now reports the shipped `manifest.json` version instead of a stale hardcoded string; storage duplicate resolution is deterministic (sorted enumeration) across devices.

## 0.0.3 — Data integrity, security and release hardening

No new features; this milestone closes the P1 findings from the external 0.0.2 review.

- **MCP server is now lossless:** updating or trashing a note through MCP rewrites only the managed frontmatter keys it changes and carries every other key (custom/user properties, `privateNote`, `locked`, `status`, `priority`, sync and reminder metadata) through verbatim. Previously those fields were silently dropped.
- **MCP access policy is explicit:** private-vault notes are excluded from all MCP tools unless the server starts with `MY_BOARD_MCP_ALLOW_PRIVATE=1`; locked notes refuse updates/trash unless `MY_BOARD_MCP_ALLOW_LOCKED=1`. Every MCP update first snapshots the previous contents into the note's History folder, and writes are atomic (temp file + rename).
- **Vault initialization race closed:** note-file events are subscribed and buffered before the initial Markdown scan and replayed immediately after it, so files created, modified, renamed, or deleted by vault sync during startup are reconciled instead of missed.
- **Conflict resolution is symmetric:** when a sync conflict copy wins, the paired original is also preserved in version history and removed (and the winner renamed to the canonical filename). A stale original can no longer resurrect a permanently deleted note on a later load. Covered by a regression test exercising edit → permanent delete → reload.
- **Generated HTML validates URL schemes:** `javascript:`, `data:text/html`, `vbscript:`, `file:`, and other non-allowlisted schemes (including mixed-case, whitespace/control-obfuscated, and entity-encoded forms) never become links or images in HTML/rich-text export; they degrade to plain label text.
- **Link-preview fetching is private by default:** new setting “Fetch link preview details online” (off by default) controls OpenGraph network requests; preview cards otherwise show only the domain. Automatic fetches reject loopback, private, link-local (including cloud-metadata addresses), and reserved destinations, URLs with embedded credentials, and non-http(s) schemes; preview thumbnails are held to the same public-destination rule.
- **Test evidence strengthened:** storage tests now run against a real YAML parser (hand-written Obsidian YAML fixtures included), test code is typechecked (`tsconfig` includes `test/` and `scripts/`), and `npm run lint` covers `src`, `test`, and `scripts` with 0 errors.

## 0.0.2 — Release hardening

- Preserve user and third-party YAML frontmatter across note import, edit and save; adopt ordinary Markdown notes with frontmatter instead of silently ignoring them.
- Report malformed frontmatter files without changing or deleting the source files.
- Restrict conflict-copy cleanup to recognizable sync-client suffixes; ordinary notes titled “Conflict” are never classified as disposable.
- Store Google Keep master tokens in Obsidian SecretStorage, migrate legacy plaintext localStorage tokens, and keep tokens out of the plugin sync metadata record; document SecretStorage limits without implying at-rest encryption.
- Replace the single-round PIN hash with a versioned PBKDF2-HMAC-SHA-256 verifier (600,000 iterations), add progressive in-session throttling, and migrate old PIN hashes after successful unlock.
- Remove the unverified client-only WebAuthn unlock path; it did not perform relying-party assertion verification.
- Flush pending editor saves when the app is backgrounded or the page is hidden; preserve workspace pane placement on plugin reload.
- Fix the legacy migration merge so the canonical Markdown copy wins equal-timestamp conflicts instead of a stale `data.json` snapshot overwriting current note state (including archived/trash flags); covered by an integration regression test.
- Performance: defer the vault scan until the workspace is ready, materialize cards and database rows in bounded viewport-driven batches, cache filtered/search results, coalesce vault-sync bursts, persist note deltas instead of full-board saves, and run the decorative clock once per second instead of every animation frame.
- Fix one-line and same-line-closing LaTeX environments and remove the regex lookbehind that prevented parsing on older iOS WebViews.
- Add right-to-left direction metadata for Arabic, logical spacing/borders, reduced-motion support and forced-colors styling.
- Raise the minimum Obsidian version to 1.11.4 for the SecretStorage API and update install/security documentation.

> Security boundary: the Private vault remains a UI visibility gate, not encrypted storage. Private note files are plaintext Markdown in the vault. Do not rely on it for confidentiality at rest.

All notable changes to My Board are documented here.

## 0.0.1 — Initial public release

Welcome to My Board: a local-first Google Keep-style note board for Obsidian, where every note is a Markdown file in your vault (`My Board/…`), synced by whatever syncs your vault — no account, no cloud, no telemetry.

Highlights of this first release:

- Google Keep interaction model: masonry board, checklists, labels, reminders, archive and Trash, with Things-level polish and a proportionate layout on desktop, phone, foldables and split-screen panes. The sidebar sits on any edge, collapses to a rail, and pops out on hover or tap.
- Every note renders on the board (no pagination) with an incremental rank search index (field-weighted, prefix and typo tolerant, phrase bonuses, structural filters), drag reordering with fractional indexing, and rich link previews at the bottom of notes.
- Editor as an autosaving sheet with Live Preview, slash `/` commands, per-note colors, backlinks/outgoing links, and version history with restorable snapshots.
- Database table layout with editable Status and Priority properties (also in the editor, persisted in frontmatter), checklist progress and link counts, with click-to-sort columns.
- Local automations (Settings → Automations): condition → action rules over labels, pinning, archiving, status, priority and checklists, evaluated on save and on demand — entirely on-device.
- Private vault and note locks: tagging a note “Private” automatically tucks it into a PIN/system-unlock-protected vault (hidden from board, search and counts; untagging while unlocked returns it), and any note can be edit-locked — read-only editor with a quiet banner and in-place unlock, a subtle in-card lock glyph, and card/bulk/drag/automation edits skipping locked notes.
- Full keyboard support anywhere on the board page: Cmd/Ctrl+A selects all notes in the current view (any filter, label/tag, Archive, Trash, Reminders, search results, or the vault), Cmd/Ctrl+G cycles grid/list/table, Delete trashes the selection, O opens the focused note, and ? shows the shortcuts help.
- Focus queue with explainable reasons per note, a generated daily briefing note, one-line smart capture (`#label`, `!priority`, `~status`, `@dates`, checklist lines), and vault templates in `My Board Templates/` with frontmatter defaults and `{{date}}`/`{{time}}`/`{{title}}` tokens.
- Full whiteboard canvas (“Jam”): frames, embed cards, curved labeled connectors, Markdown stickies, templates, minimap, find-in-board, Obsidian Canvas interop and SVG/PNG export, persisted as synced JSON sidecars.
- First-class import/export: Google Keep Takeout, Evernote (.enex), Word (.docx, images included), LaTeX/BibTeX, CSV/TSV/XLSX/XLS/ODS, JSON (attachments embedded), HTML, PDF, plain text, Markdown ZIP, web-page clipping by URL, and whole-vault-folder import. Optional Google Keep sync via the unofficial protocol (token stays in device-local storage only).
- Nine shipped locales (English complete; Español, Français, Deutsch, हिन्दी, 日本語， 简体中文， Português (Brasil), العربية） with system-language detection and an explicit override in Settings.
- A minimal live analog-clock logo in the sidebar brand tile, synced to your local time.

Author: Kartik Jangid.
