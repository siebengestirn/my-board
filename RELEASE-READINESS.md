# My Board 0.0.13 — release-readiness assessment

**Assessment: public controlled beta (GitHub releases published; Community Plugins listing live with automated review pending); not yet approved for unrestricted public release.**
0.0.12 was published 2026-12-08 (commit `de35ef9`, tag `0.0.12`; CI and
Release workflows passed) and is the version in Community Plugins review.
0.0.13 (“Obsidian Compatibility and Provenance”) addresses the official
review's findings: signed release attestations, resolve-once `TFile`
guards, checked FileManager trash results, popout-safe timers, local XLS
parser state, `getActiveViewOfType`, removal of the default global hotkey,
vault-scoped sync metadata keys, and README capability disclosures plus a
screenshot gallery captured in a throwaway demo vault. No new features. The
remaining blockers are platform/evidence validation (see “Outstanding”), not
known code defects.

This document is the single authoritative status report. Historical detail
lives in `CHANGELOG.md` and in the incident note at the bottom of this file.

## Identity

| Field | Value |
| --- | --- |
| Version | 0.0.13 (manifest.json, package.json, versions.json, bundle banner all synchronized) |
| Published | 0.0.12 on GitHub (`siebengestirn/my-board`, commit `de35ef9`); Community Plugins listing live (0.0.12 in automated review, pending is not approval); 0.0.13 pending tag |
| Plugin id | `my-board` |
| minAppVersion | 1.11.4 |
| Author | Kartik Jangid |

## Findings disposition

### 0.0.2 review P1 findings (closed in 0.0.3, verified again here)

| # | Finding | Fix |
| --- | --- | --- |
| 1 | MCP destroyed note metadata | Segment-preserving serialization (only dirty managed keys regenerated) |
| 2 | Vault-sync initialization race | Events subscribed + buffered before the scan, replayed after (path-buffered deletes) — now also covered by a deterministic mid-scan injection test |
| 3 | Uncontrolled link-preview network surface | Off-by-default setting; public-destination validation (see residual notes) |
| 4 | MCP ignored private/locked/history semantics | Explicit private/locked policy + history snapshots (hardened in 0.0.4 below) |
| 5 | Conflict resolution left a resurrectable stale original | Symmetric paired resolution + canonical rename; deterministic (sorted) enumeration for multi-copy groups |
| 6 | Unsafe URL schemes in generated HTML | Central allowlist validator shared by HTML generation and preview fetching |

### 0.0.3 independent-review residuals (closed in 0.0.4)

| Finding | Fix | Evidence |
| --- | --- | --- |
| F1 residual: dotted/other valid YAML keys (`custom.key`) were attached to the preceding segment and dropped on update | Full block-key scanner (plain multi-word/dotted/slash/colon/Unicode keys, quoted keys, explicit `? key`) used by both the parser and the segment splitter | `test/mcp.test.ts`: seven managed-property updates against dotted/spaced/quoted/Unicode keys — all lines survive verbatim; parser exposes them in `extraFrontmatter` |
| F4 residual: history-snapshot failure was logged and the overwrite proceeded anyway | **Fail-closed:** snapshot creation + read-back verification are prerequisites; failure refuses the operation and leaves the file byte-identical | `test/mcp.test.ts`: History path blocked by a regular file → update and trash both refused, file unchanged |
| F4 residual: MCP Trash skipped `trashedFromArchived`, Private-tag removal, and private-flag clearing (note invisible in Trash and Private view; restore lost archived state) | Trash now mirrors `moveToTrash()` exactly | `test/mcp.test.ts`: archived+private note trashes with `trashedFromArchived: true`, flag/tag cleared; active note records no archived origin |
| F6 edge: protocol-relative image/link URLs (`//127.0.0.1/…`) passed as “relative” | Protocol-relative forms (`//`, `\\`, `/\`, `\/`) rejected in generated HTML | `test/url-safety.test.ts`, `test/interop.test.ts` |
| F6 edge: out-of-range numeric entities (`&#x110000;`) threw `RangeError` | Malformed entities fail closed (validator returns unsafe) without throwing | `test/url-safety.test.ts` |
| F3 residual ranges: TEST-NET, documentation IPv6, benchmarking, Teredo, discard-only, NAT64 | Added to the non-public ranges for automatic fetching | `test/url-safety.test.ts` |
| MCP reported stale version `0.0.2` | Server version derived from the shipped `manifest.json` at startup | Test asserts equality with the manifest |
| MCP could create/update empty notes | Empty result (no title, body, or checklist item) refused on create and update | `test/mcp.test.ts` |
| F2 test strength (reviewer recommendation) | Deterministic mid-scan injection test: scan read is held open while an external edit + modify event lands; buffered replay must surface the edit | `test/load.test.ts` |

### 0.0.4 review residuals (closed in 0.0.5)

| Finding | Fix | Evidence |
| --- | --- | --- |
| F1 residual: a multiline flow mapping (`customFlow: {` …) at column 0 was segmented line-by-line, so a nested `status:` was rewritten as a top-level managed property, dropping its comma and invalidating the YAML | Stateful YAML lexical scanner (flow depth, quote state/escapes, comments, block scalars) shared by the MCP parser and segment splitter; only true top-level entries are segmentation boundaries | `test/mcp.test.ts`: reviewer-shaped fixture (nested status/priority/title/updated + flow sequence + block scalar + quoted braces) — updates to each managed field preserve the custom block byte-for-byte, and an indented variant re-parses with a real YAML parser with nested values intact |
| F3 residual: `3fff::/20` documentation and `5f00::/16` SRv6 ranges accepted; `home.arpa` and dotless hostnames accepted | Ranges added to the IPv6 special-purpose blocklist; `home.arpa` suffix and unqualified hostnames rejected for automatic fetching | `test/url-safety.test.ts` |

### 0.0.5 review residuals (closed in 0.0.6)

| Finding | Fix | Evidence |
| --- | --- | --- |
| F3 residual: `192.88.99.0/24` (deprecated 6to4 relay) and the `2001::/23` aggregate remainder (incl. `2001:10::/28` ORCHID) were accepted | Destination classification is now table-driven longest-prefix matching over both IANA special-purpose registries, with globally reachable exceptions (`192.0.0.9/10`, `2001:1::1/2`, `2001:3::/32`, `2001:4:112::/48`) and 6to4 judged by its embedded IPv4 | `test/url-safety.test.ts` (new blocked/allowed matrix incl. exceptions and embedded-IPv4 6to4) |
| Test quality: YAML regression defined managed-field callbacks but never executed them (`void check`) | Every callback (status, priority, title, labels) now runs against real-YAML-parsed post-update frontmatter for the indented fixture variant; the column-0 variant asserts byte-for-byte preservation per update | `test/mcp.test.ts` |
| Documentation: live-verification row still described the 0.0.3/0.0.4 runs | Row updated with the 0.0.5 result (below) and re-verified for 0.0.6 | Verification table |

### 0.0.6 review Stage-1 gates (implemented in 0.0.7)

| Gate | Implementation | Evidence |
| --- | --- | --- |
| No unexplained mass deletion | `isAnomalousDeletionCount` (>25 and >10% of indexed) checked before any write in `sync()`/`syncDelta()`; only deliberate permanent deletion (confirmed Empty Trash, retention purge) passes via `allowMassDeletion` threaded through the save queue; indexed files are removed via FileManager trash | Storage circuit-breaker test (refused sync and delta leave all 30 files; explicit allowance deletes) |
| No destructive operation without recoverable state | Verified pre-upgrade ZIP backup (SHA-256 manifest, re-read + re-hash) gates first post-upgrade mutations; `mutateNotes()` snapshots previous contents to persistent history before applying, aborting untouched on snapshot failure | Backup code path exercised live (below); snapshot-before-mutation in `main.ts` |
| No unbounded archive decompression | Entry/per-entry/cumulative/ratio budgets, streaming inflate with abort, declared-vs-actual size validation, local-offset bounds, entry-path traversal rejection | `test/tables.test.ts` (traversal, inflated declared size, entry-count tampering) |
| No silent MCP overwrite | Read-only default (`MY_BOARD_MCP_ALLOW_WRITES`), pre-write content comparison (CAS), duplicate-id refusal | `test/mcp.test.ts` (read-only listing/refusal, duplicate refusal) |
| No multi-second preview stalls | Linear single-pass meta scanner (500-tag cap, comment skipping, early exit) replacing the quadratic regex | `test/linkpreview.test.ts` (correctness matrix + hostile-input timing bound) |
| Recovery without a second board store | Failed Markdown saves write a verified timestamped `recovery-*.json` artifact, merged on next startup (Markdown wins ties) and removed after successful write-back; legacy `data.json` fallback only if even that fails | `main.ts` `writeRecoveryArtifact`/`readRecoveryArtifact` |
| Nested notes + stale dates | Recursive folder walk on load (matching the event path); mtime updated-date rule applied on load after duplicate resolution, identically to `readFile` | Storage load tests |

Product decisions recorded but not changed in this milestone: the Private
feature remains a plaintext visibility gate (rename to “Hidden notes” and a
separate encrypted-notes design are 0.1.0-track decisions, not silent
renames here); Google Keep live sync remains experimental/opt-in pending the
round-trip gate below; MCP keeps its source-preserving serializer (now
lexically stateful) rather than sharing the app YAML stack, with its
limitations covered by the flow/quote/block regression fixtures.

### 0.0.7 review residuals (closed in 0.0.8)

| Finding | Fix | Evidence |
| --- | --- | --- |
| F1: `allowMassDeletion` was dropped when `saveBoard()` cloned delta requests, so large Empty Trash runs were breaker-refused *after* their history was deleted — notes resurrecting on reload with no versions | Authorization is now the exact authorized-id set: cloned into stable requests, unioned per-id across coalesced saves (minus ids cancelled by later upserts), enforced per-id in storage; `permanentlyDelete()`/purge delete history only after a confirmed save and restore notes in memory on failure (`saveBoard()` now resolves success) | Save-queue scoping tests; storage breaker tests (30-of-30 authorized passes, 10-of-30 partial authorization refuses everything); end-to-end load test (forced persistence failure preserves history and restores the note; success then deletes both) |
| F2: incomplete pre-upgrade backups (size-capped skips, swallowed enumeration failures, zero-size stat defaults) still authorized initialization | Fail closed: existing folders that cannot be enumerated abort; missing stat or oversized/actual-size-mismatched files abort; the re-read manifest must declare `complete: true` with matching file count before the version marker advances | `main.ts` backup path (live-verified complete on this vault) |
| P2: unindexed indexed-files fell back to `adapter.remove()` | Fallback stages files in the sibling `<notes> Removed` folder instead of hard-deleting | Storage staging test (index-hidden file preserved recoverably) |
| P2 ZIP: partial central-directory imports, no CRC, duplicates, compressed input read before limits | Exactly-declared entry count enforced; CRC32 verified per entry; duplicate normalized paths rejected; `file.size` checked before `arrayBuffer()` at every archive import site | `test/tables.test.ts` (CRC corruption, duplicates, truncated directory) |
| P2 thresholds: small-board wipes and four-figure losses under the relative trigger | Predicate also trips at ≥1,000 deletions or ≥10 deletions covering ≥50% of the indexed board | Predicate assertions in the breaker test |
| P2 MCP: nested notes invisible; CAS window | Recursive discovery preserving vault-relative paths; second stale-content check immediately before writing (documented as optimistic detection, not atomic CAS) | MCP nested-note test |

### 0.0.8 review residuals (closed in 0.0.10)

| Finding | Fix | Evidence |
| --- | --- | --- |
| Save-queue aggregate success misrepresented individual operations (unrelated failure poisoned a later deletion; metadata failure resurrect­ed committed deletions) | Structured per-batch `SaveResult` receipts (`noteDataPersisted`/`metadataPersisted`); permanent deletion and purge decide from `noteDataPersisted` | Load tests: unrelated gated failure + queued deletion both report correctly; metadata-failure deletion still commits and removes history |
| Markdown ZIP import overwrote existing notes and flattened duplicate basenames | Plan-then-write import: structure preserved, collisions renamed `(imported)`, duplicate My Board ids skipped and counted, directories created as needed | `importZipNotes` planning path |
| Complete wipes of <20-note vaults bypassed the breaker | Any complete-board unauthorized deletion trips, at every size; ≥1,000 and >10% triggers retained | Predicate assertions (19/19, 5/5, 1/1 trip; 1/2 does not) |
| Quadratic authorization-set reconstruction | Authorization set built once per save in both sync paths | Storage code (linear filter) |
| Removed-staging files outside backup roots; no backup failure tests | `<notes> Removed` included in backup folders; failure-injection tests (enumeration failure, missing stat) assert init abort + unchanged marker | `test/load.test.ts` backup scenarios |
| Oversized ZIP read escaped the import error handler | Archive reading moved inside the try block; compressed cap is device-adaptive (quarter cap on ≤4-core devices) | `importNotesFile`, `readArchiveFileBytes` |
| User-reported: selecting a note glitched (full board rebuilt on every toggle) | Selection toggles, select-all, clear-selection, and Escape now sync card classes/check buttons and the bulk toolbar in place; card DOM, scroll, images, and focus are preserved | Source regression in `test/performance.test.ts`; live node-identity probe |

### 0.0.10 review residuals (closed in 0.0.11)

| Finding | Fix | Evidence |
| --- | --- | --- |
| Private notes escaped via command exports, Google Keep push, reminder notifications, version history/restore, whiteboards, automations, focus queue, clipboard/share | Central `canAccessNote`/`requireNoteAccess` authority wired into every path; exports and Keep push exclude private notes outright (push also excludes edit-locked); reminders skip private notes silently; editor/history/whiteboard/restore gate on the unlocked session | Behavioral load test (real view filtering + export-csv exclusion through the real command) |
| Five-minute unlock was a timestamp check with no active expiry | Actual session lifecycle: lock timer on unlock, immediate lock on app backgrounding, explicit **Lock private vault** command, single-flight unlock prompts; expiry flushes a private editor while still unlocked, then closes private editor/whiteboard/history and re-renders all views behind the lock screen | Session code paths + live command registration probe |
| Private label could be renamed/deleted, breaking the flag/tag agreement | Reserved system label: rename/delete refused, never entered into the ordinary label registry, hidden from the ordinary sidebar list (the vault entry remains) | `renameLabel`/`deleteLabel` guards, registry + sidebar filtering |
| Private status not reconstructed from Markdown (tag-only files loaded visible) | Canonical normalization: flag OR Private tag (any locale) vaults the note | Storage load test (tag-only file loads `privateNote: true`) |
| PIN setup could appear to succeed without persisting | `setPrivatePin` returns persistence success; setup refuses to unlock when the verifier did not save | `requirePrivateUnlock` setup path |
| Markdown ZIP import TOCTOU overwrite + partial-import leftovers | Exclusive creation via the Vault API (serialized, fails instead of overwriting if a destination appeared since preflight) with rollback of only this import's created files on any failure | Load test: collision preservation + mid-import failure rollback |
| Table-layout selection invisible | `syncSelectionDom` also syncs `.mb-db-row` selected state (`aria-selected` + accent bar) | View sync code + CSS rule |
| Duplicate stale JSDoc above `toggleSelectAllVisible` | Removed | Source |

### 0.0.11 review residual (closed in 0.0.12)

| Finding | Fix | Evidence |
| --- | --- | --- |
| Automatic locking closed a private editor even when its final flush failed, silently discarding unsaved work | Lock now checks the flush result: failure preserves the open editor and its draft, writes an `editor-recovery-<noteId>.json` stash, notifies the user, and retries the save on the next successful unlock (closing only when it lands); the session still locks everywhere else | Behavioral load test (failed flush preserves + stashes; successful retry closes) |

### Official review findings (addressed in 0.0.13)

| Finding | Disposition |
| --- | --- |
| Missing GitHub artifact attestations | Release workflow now runs `actions/attest@v4` over all three assets with the required OIDC/attestation permissions (future releases only; 0.0.12 assets predate it) |
| Unsafe `TFile` casts (7) | All replaced with resolve-once `instanceof` guards reusing the checked reference |
| `Vault.delete` fallback + unchecked trash result | FileManager trash result is checked and aborts loudly on refusal; no trace-free fallback (unresolvable files stage recoverably). The ZIP-import rollback keeps a best-effort delete only for files it created seconds earlier, preferring FileManager trash |
| Global timers / `globalThis` | `window.setTimeout` where available (Node fallback retained for tests); XLS scratch state is now a local; i18n reads `window` |
| Deprecated `activeLeaf` | Replaced with `getActiveViewOfType(MyBoardView)` |
| Default `Mod+G` hotkey | Removed from the command (no global conflicts); in-pane shortcut retained, user-bindable in settings |
| Command id `open-my-board` | **Kept deliberately:** renaming breaks existing user hotkeys and CLI integrations (`obsidian command id=my-board:open-my-board`) for a warning-level style rule |
| Declarative settings API (`getSettingDefinitions`) | **Deferred deliberately:** supporting 1.11.4 requires keeping `display()` anyway, and dual-path settings need testing on both 1.11.4 and 1.13+; recorded as backlog, not silently dropped |
| `document.createElement` | Replaced with Obsidian `createEl` helpers at both sites; `execCommand('copy')` retained only as the legacy clipboard fallback |
| Vault enumeration / clipboard disclosures | README capability notes added (scoped managed-folder reads; write-only clipboard plus explicit paste handling) |
| CSS warnings | Duplicate `background` declarations are intentional progressive-enhancement fallbacks (kept); scoped `:has()` selectors retained pending profiling; wholesale `!important` removal rejected as higher-risk than the warning |
| Google Keep localStorage sharing | Sync metadata key is now vault-path-derived (legacy key migrates on first load); unit-tested deterministic isolation |

## Verification (this environment, clean build)

| Check | Result |
| --- | --- |
| `npm run check` (typecheck incl. `test/`+`scripts/`, production build, tests) | **223/223 tests pass** |
| `npm run lint` (`eslint src test scripts`) | **0 errors** (182 advisory warnings; disposition below) |
| `npm run validate` | Passes (0.0.10 synchronization) |
| Stress suites (`stress-all.mjs`, `whiteboard-stress.mjs`) | Pass |
| Storage YAML fidelity | Real YAML parser in the test harness; hand-written Obsidian YAML fixtures |
| Live vault reload (Obsidian 1.15.1, hash-snapshot compared) | 0.0.5: 1,986 files, **0 added/missing/changed**; 0.0.10: 1,987 files, 0 changed, private-view filter and selection node-identity probes pass; 0.0.11: 1,990 files, 0 changed, pre-upgrade backup created and verified; 0.0.12: 1,990 files, 0 changed, private-count consistency and lock-command probes pass; 0.0.13 re-verified identically (numeric probes only — no real-vault screenshots) |

**Lint warning disposition (182 warnings, 0 errors):** production-source
warnings are advisory Obsidian popout-window compatibility notices
(`prefer-active-doc` ×32, `no-global-this`, window timers, vault-delete
preference on permanent deletion) plus two deprecation notices — migrating
globals to the active window is a behavior change that needs popout-window
testing, so it is deliberately deferred out of stabilization milestones
rather than churned in. The remaining warnings are `no-explicit-any` in
test doubles (83), where `any` is the point of the fake DOM/vault surface;
test code is still fully typechecked by `tsc --noEmit`. None of the warnings
are suppressed; the gate is zero errors with the list visible.

## Security boundaries (do not overstate)

- **Private vault is a visibility gate, not encryption.** Private notes are
  plaintext Markdown readable by anything with vault file access.
- **Google Keep token** lives in Obsidian SecretStorage (vault-scoped local
  storage, not proven encryption at rest). Google Keep sync remains
  experimental/unofficial, opt-in, manual-push.
- **Link previews:** fetching is off by default. When enabled, the *initial*
  URL is validated as a public destination, but a public hostname can still
  resolve (DNS) to a private address and a public server can redirect to one;
  the platform fetcher does not expose either for re-validation. Enabling
  fetching is therefore an opt-in trust choice, not an absolute guarantee.

## Outstanding before public submission

1. **Historical migration replay:** replay a real pre-Markdown `data.json`
   backup (equal timestamps, conflicting flags) and assert byte-level
   stability. The reproducible rollback path is fixed and regression-tested;
   the original incident's full trigger set was never isolated (see below).
2. **Platform validation:** Obsidian 1.11.4 (minimum) and current stable on
   Windows/macOS/Linux; Android/iOS hardware (touch, virtual keyboards,
   background saves, screen readers, RTL, reduced motion/forced colors,
   low-end PBKDF2 unlock latency).
3. **Scale validation:** 10k-note live benchmarks on representative devices.
4. **Google Keep round-trip:** real account-owner pull/push with attachments,
   conflicts, disconnect, and token revocation; decide whether Keep ships in
   the first public release.
5. **Localization:** non-English locales cover 349/856 keys (~40.8%) with
   per-key English fallback; present as partial until completed and reviewed.

## Release procedure

1. `npm ci && npm run check && npm run lint && npm run validate` — all clean.
2. Commit to `main` in the upstream repo (`files/my-board`), push, then tag
   exactly the manifest version (e.g. `0.0.13`) and push the tag: the
   Release workflow verifies the tag, builds, and attaches `main.js`,
   `manifest.json`, and `styles.css` to the GitHub release.
3. Submit to the Obsidian Community Plugin Directory only after the
   outstanding validation items above are dispositioned.

Published: 0.0.12 on GitHub (commit `de35ef9`, workflows green; Community
Plugins listing live with 0.0.12 in automated review — pending is not
approval). This 0.0.13 tree is committed locally in the upstream repo
pending its tag.
