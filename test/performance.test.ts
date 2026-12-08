import assert from 'node:assert/strict';
import test from 'node:test';

import { batchEnd, shouldYield } from '../src/performance';

test('batchEnd creates fixed-size batches without crossing the collection bound', () => {
  assert.equal(batchEnd(0, 100, 40), 40);
  assert.equal(batchEnd(40, 100, 40), 80);
  assert.equal(batchEnd(80, 100, 40), 100);
  assert.equal(batchEnd(100, 100, 40), 100);
});

test('batchEnd normalizes negative and fractional cursors safely', () => {
  assert.equal(batchEnd(-4, 20, 5), 5);
  assert.equal(batchEnd(3.9, 20.8, 4.8), 7);
  assert.equal(batchEnd(25, 20, 4), 20);
  assert.equal(batchEnd(0, -20, 4), 0);
});

test('batchEnd rejects non-finite bounds instead of creating an unbounded loop', () => {
  assert.throws(() => batchEnd(Number.NaN, 10, 4), TypeError);
  assert.throws(() => batchEnd(0, Number.POSITIVE_INFINITY, 4), TypeError);
  assert.throws(() => batchEnd(0, 10, Number.NaN), TypeError);
});

test('shouldYield yields at exact work boundaries, not for no-op counts', () => {
  assert.equal(shouldYield(0, 12), false);
  assert.equal(shouldYield(11, 12), false);
  assert.equal(shouldYield(12, 12), true);
  assert.equal(shouldYield(24, 12), true);
  assert.equal(shouldYield(25, 12), false);
});

test('shouldYield tolerates invalid intervals without dividing by zero', () => {
  assert.equal(shouldYield(12, 0), false);
  assert.equal(shouldYield(12, Number.NaN), false);
  assert.equal(shouldYield(-12, 12), false);
});

test('source uses progressive card and table rendering and does not create eager link fetches', async () => {
  const { readFile } = await import('node:fs/promises');
  const view = await readFile(new URL('../src/view.ts', import.meta.url), 'utf8');
  assert.match(view, /CARD_RENDER_BATCH_SIZE\s*=\s*32/);
  assert.match(view, /DATABASE_RENDER_BATCH_SIZE\s*=\s*32/);
  assert.match(view, /new IntersectionObserver/);
  assert.match(view, /fetchMeta:\s*false/);
  // Rich upgrades fetch preview metadata only under the explicit
  // linkPreviewFetch setting (default off); placeholders never fetch.
  assert.match(
    view,
    /renderLinkPreviews\(previewHost, extractUrls\(entry\.note\.text\), \{\s*fetchMeta: this\.plugin\.data\.settings\.linkPreviewFetch,?\s*\}\)/,
  );
  assert.doesNotMatch(view, /fetchMeta:\s*true/);
  assert.match(view, /visibleNotesCacheKey/);
  assert.match(view, /observeDatabaseSentinel\(sentinel, appendRows\)/);
  assert.match(view, /getInboundLinkCounts/);
  assert.match(view, /RENDER_FRAME_BUDGET_MS\s*=\s*5/);
});

test('source defers the Markdown scan until after plugin startup returns', async () => {
  const { readFile } = await import('node:fs/promises');
  const main = await readFile(new URL('../src/main.ts', import.meta.url), 'utf8');
  assert.match(main, /this\.app\.workspace\.onLayoutReady\(\(\) =>/);
  assert.match(main, /finishStorageInitialization\(raw\)/);
  assert.doesNotMatch(main, /storageStartupTimer/);
  assert.match(main, /shouldYield\(processed, 12\)/);
  assert.match(main, /this\.data\.notes\s*=\s*this\.data\.notes\.filter/);
  // Vault events are subscribed (buffered) BEFORE the initial scan and
  // replayed after it, so mid-scan sync changes are never missed.
  const subscribeAt = main.indexOf(
    'this.registerStorageEvents()',
    main.indexOf('initializeStorage'),
  );
  const scanAt = main.indexOf('await this.store.load()');
  assert.ok(subscribeAt > 0 && scanAt > subscribeAt, 'storage events registered before the scan');
  assert.match(main, /storageInitializing = false;\s*if \([\s\S]*?pendingStorageFiles\.size/);
});

test('selection toggles update the DOM in place instead of re-rendering the board', async () => {
  const { readFile } = await import('node:fs/promises');
  const view = await readFile(new URL('../src/view.ts', import.meta.url), 'utf8');
  const toggleAt = view.indexOf('private toggleSelected');
  assert.ok(toggleAt > 0);
  const toggleBody = view.slice(toggleAt, toggleAt + 300);
  assert.match(toggleBody, /syncSelectionDom\(\)/);
  assert.doesNotMatch(toggleBody, /this\.render\(\)/);
  assert.match(view, /private syncSelectionDom\(\)/);
});

test('private vault view only includes private notes', async () => {
  const { readFile } = await import('node:fs/promises');
  const view = await readFile(new URL('../src/view.ts', import.meta.url), 'utf8');
  assert.match(view, /case 'private':\s*return note\.privateNote && !note\.trashed;/);
});

test('quick view single image spans the full bleed width', async () => {
  const { readFile } = await import('node:fs/promises');
  const modals = await readFile(new URL('../src/modals.ts', import.meta.url), 'utf8');
  const styles = await readFile(new URL('../styles.css', import.meta.url), 'utf8');
  assert.match(modals, /mb-quickview-images is-single/);
  assert.match(
    styles,
    /\.mb-quickview-images\.is-single \.mb-quickview-img\s*\{[^}]*width:\s*100%/,
  );
});
