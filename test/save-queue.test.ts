import assert from 'node:assert/strict';
import test from 'node:test';

import { mergeSaveRequests, type SaveRequest } from '../src/save-queue';
import type { Note } from '../src/types';

const note = (id: string, title: string): Note => ({ id, title }) as Note;

test('full reconciliation dominates pending deltas and metadata saves', () => {
  const delta: SaveRequest = { kind: 'delta', upserts: [note('a', 'A')], deletedIds: [] };
  assert.deepEqual(mergeSaveRequests(delta, { kind: 'full' }), {
    kind: 'full',
    authorizedDeletionIds: [],
  });
  assert.deepEqual(mergeSaveRequests({ kind: 'metadata' }, delta), {
    kind: 'delta',
    upserts: [note('a', 'A')],
    deletedIds: [],
    authorizedDeletionIds: [],
  });
});

test('deletion authorization is scoped to exact ids across merges', () => {
  const authorized: SaveRequest = {
    kind: 'delta',
    upserts: [],
    deletedIds: ['gone-1', 'gone-2'],
    authorizedDeletionIds: ['gone-1', 'gone-2'],
  };
  const unrelated: SaveRequest = {
    kind: 'delta',
    upserts: [note('keep', 'Keep')],
    deletedIds: ['other-1'],
  };
  const merged = mergeSaveRequests(authorized, unrelated);
  assert.equal(merged.kind, 'delta');
  if (merged.kind !== 'delta') return;
  assert.deepEqual([...merged.deletedIds].sort(), ['gone-1', 'gone-2', 'other-1']);
  assert.deepEqual([...(merged.authorizedDeletionIds ?? [])].sort(), ['gone-1', 'gone-2']);

  // A later upsert cancels both the deletion and its authorization.
  const revived = mergeSaveRequests(authorized, {
    kind: 'delta',
    upserts: [note('gone-1', 'Back')],
    deletedIds: [],
  });
  assert.equal(revived.kind, 'delta');
  if (revived.kind !== 'delta') return;
  assert.deepEqual(revived.deletedIds, ['gone-2']);
  assert.deepEqual(revived.authorizedDeletionIds, ['gone-2']);
});

test('delta requests merge last-write-wins and cancel inverse operations', () => {
  const merged = mergeSaveRequests(
    {
      kind: 'delta',
      upserts: [note('a', 'old'), note('b', 'B')],
      deletedIds: ['c'],
    },
    {
      kind: 'delta',
      upserts: [note('a', 'new'), note('c', 'C')],
      deletedIds: ['b'],
    },
  );
  assert.equal(merged.kind, 'delta');
  if (merged.kind !== 'delta') return;
  assert.deepEqual(
    merged.upserts.map((item) => [item.id, item.title]),
    [
      ['a', 'new'],
      ['c', 'C'],
    ],
  );
  assert.deepEqual(merged.deletedIds, ['b']);
});

test('metadata requests do not erase pending delta requests', () => {
  const delta: SaveRequest = { kind: 'delta', upserts: [note('a', 'A')], deletedIds: [] };
  const merged = mergeSaveRequests(delta, { kind: 'metadata' });
  assert.equal(merged.kind, 'delta');
});
