import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { DEFAULT_SETTINGS, mergeBoardMeta, type BoardMetaSlim } from '../src/data';

function slim(overrides: Partial<BoardMetaSlim> = {}): BoardMetaSlim {
  return {
    version: 4,
    labels: [],
    settings: { ...DEFAULT_SETTINGS },
    storage: 'markdown',
    migratedAt: 1000,
    ...overrides,
  };
}

describe('three-way settings merge (cross-device data.json)', () => {
  test('local-only and remote-only changes both survive', () => {
    const base = slim();
    const local = slim({ settings: { ...DEFAULT_SETTINGS, defaultColor: 'mint' } });
    const remote = slim({ settings: { ...DEFAULT_SETTINGS, layout: 'list' } });
    const merged = mergeBoardMeta(base, local, remote);
    assert.equal(merged.settings.defaultColor, 'mint');
    assert.equal(merged.settings.layout, 'list');
  });

  test('when both sides changed the same key locally wins, others follow remote', () => {
    const base = slim();
    const local = slim({
      settings: { ...DEFAULT_SETTINGS, sortMode: 'created', defaultColor: 'coral' },
    });
    const remote = slim({
      settings: { ...DEFAULT_SETTINGS, sortMode: 'title', sortDescending: false },
    });
    const merged = mergeBoardMeta(base, local, remote);
    assert.equal(merged.settings.sortMode, 'created');
    assert.equal(merged.settings.sortDescending, false);
    assert.equal(merged.settings.defaultColor, 'coral');
  });

  test('labels union case-insensitively, local order first', () => {
    const base = slim({ labels: ['Bank'] });
    const local = slim({ labels: ['Bank', 'Food'] });
    const remote = slim({ labels: ['bank', 'Travel'] });
    const merged = mergeBoardMeta(base, local, remote);
    assert.deepEqual(merged.labels, ['Bank', 'Food', 'Travel']);
  });

  test('storage markers prefer local, version stays local', () => {
    const merged = mergeBoardMeta(slim(), slim({ storage: 'markdown' }), slim({ storage: 'json' }));
    assert.equal(merged.storage, 'markdown');
    assert.equal(merged.version, 4);
  });
});
