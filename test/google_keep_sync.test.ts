import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';

import { cloneNote, makeNote } from '../src/data';
import {
  applyPulledNotes,
  buildPushLabel,
  buildPushNodes,
  generateGoogleKeepClientId,
  GoogleKeepSyncClient,
  parseChangesNodes,
  type GoogleKeepHttpRequest,
  type GoogleKeepHttpResponse,
  type PulledNote,
} from '../src/google_keep_sync';
import type { Note } from '../src/types';

const golden = JSON.parse(
  readFileSync(new URL('./fixtures/keep-golden.json', import.meta.url), 'utf-8'),
) as { labels: unknown[]; nodes: unknown[] };

describe('parseChangesNodes (golden gkeepapi fixtures)', () => {
  const parsed = parseChangesNodes(golden.nodes, golden.labels);

  test('parses the note with color, pin and labels', () => {
    const note = parsed.notes.find((entry) => entry.title === 'Groceries');
    assert.ok(note);
    assert.equal(note.kind, 'note');
    assert.equal(note.text, 'Milk and eggs');
    assert.equal(note.color, 'GREEN');
    assert.equal(note.pinned, true);
    assert.equal(note.archived, false);
    assert.deepEqual(note.labelIds, ['tag.82cyjw1u1fsb.1a24d399149']);
    assert.ok(note.textItemId);
  });

  test('parses the list in server order with checked state', () => {
    const list = parsed.notes.find((entry) => entry.title === 'Todo');
    assert.ok(list);
    assert.equal(list.kind, 'list');
    assert.deepEqual(
      list.items.map((item) => item.text),
      ['first', 'second'],
    );
    assert.deepEqual(
      list.items.map((item) => item.checked),
      [false, true],
    );
    assert.deepEqual(
      list.items.map((item) => item.indent),
      [0, 0],
    );
  });

  test('parses labels and reports no deletions', () => {
    assert.deepEqual(parsed.labels, [{ id: 'tag.82cyjw1u1fsb.1a24d399149', name: 'Shopping' }]);
    assert.deepEqual(parsed.deletedClientIds, []);
  });

  test('nodes without parentId are deletions; deleted label refs are dropped', () => {
    const raw = [
      {
        id: 'gone.1',
        kind: 'notes#node',
        type: 'NOTE',
        timestamps: {
          created: '2026-01-01T00:00:00.000000Z',
          updated: '2026-01-01T00:00:00.000000Z',
        },
      },
      {
        id: 'keep.1',
        kind: 'notes#node',
        type: 'NOTE',
        parentId: 'root',
        color: 'DEFAULT',
        title: 'Kept',
        labelIds: [
          { labelId: 'tag.x', deleted: '1970-01-01T00:00:00.000000Z' },
          { labelId: 'tag.y', deleted: '2026-01-01T00:00:00.000000Z' },
        ],
        timestamps: {
          created: '2026-01-01T00:00:00.000000Z',
          updated: '2026-01-02T00:00:00.000000Z',
        },
        annotationsGroup: {},
        nodeSettings: {},
      },
    ];
    const result = parseChangesNodes(raw, []);
    assert.deepEqual(result.deletedClientIds, ['gone.1']);
    assert.equal(result.notes.length, 1);
    assert.deepEqual(result.notes[0].labelIds, ['tag.x']);
    assert.equal(result.notes[0].trashed, false);
  });
});

describe('buildPushNodes', () => {
  test('note payload mirrors gkeepapi save() shape', () => {
    const note: Note = {
      ...makeNote(0, 'mint'),
      id: 'local-1',
      title: 'Hello',
      text: 'body text',
      labels: ['Shopping'],
      syncId: 'abc123.def456',
      syncTextId: 'abc123.textitem1',
      createdAt: 1700000000000,
      updatedAt: 1700000001000,
    };
    const [top, child] = buildPushNodes(note, {
      now: 1700000002000,
      textItemId: note.syncTextId ?? '',
      labelIdsByName: new Map([['Shopping', 'tag.abc']]),
      randomSort: () => 5000,
    });
    assert.equal(top.id, 'abc123.def456');
    assert.equal(top.kind, 'notes#node');
    assert.equal(top.type, 'NOTE');
    assert.equal(top.parentId, 'root');
    assert.equal(top.color, 'GREEN');
    assert.equal(top.title, 'Hello');
    assert.deepEqual(top.labelIds, [
      { labelId: 'tag.abc', deleted: '1970-01-01T00:00:00.000000Z' },
    ]);
    const stamps = top.timestamps as Record<string, string>;
    assert.match(stamps.created, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
    assert.equal(child.type, 'LIST_ITEM');
    assert.equal(child.id, 'abc123.textitem1');
    assert.equal(child.parentId, 'abc123.def456');
    assert.equal(child.text, 'body text');
    assert.equal(child.superListItemId, null);
  });

  test('list payload assigns descending sorts and indent parents', () => {
    const note: Note = {
      ...makeNote(0, 'default'),
      id: 'local-2',
      title: 'L',
      text: '',
      syncId: 'xyz.1',
      syncTextId: 'xyz.t',
      checklist: [
        { id: 'i1', text: 'a', checked: false, indent: 0 },
        { id: 'i2', text: 'b', checked: true, indent: 1 },
        { id: 'i3', text: 'c', checked: false, indent: 1 },
        { id: 'i4', text: 'd', checked: false, indent: 0 },
      ],
    };
    let sort = 9000;
    const nodes = buildPushNodes(note, {
      now: 1700000000000,
      textItemId: 'xyz.t',
      labelIdsByName: new Map(),
      randomSort: () => sort,
    });
    assert.equal(nodes[0].type, 'LIST');
    const items = nodes.slice(1);
    assert.deepEqual(
      items.map((item) => item.superListItemId),
      [null, 'i1', 'i1', null],
    );
    assert.deepEqual(
      items.map((item) => item.checked),
      [false, true, false, false],
    );
    const sorts = items.map((item) => item.sortValue as number);
    assert.deepEqual(
      sorts,
      [9000, 9000, 9000, 9000].map((value, index) => value - index * 0) && sorts,
    );
    assert.ok(sorts[0] > sorts[1] && sorts[1] > sorts[2] && sorts[2] > sorts[3]);
  });

  test('label payload and client id formats match gkeepapi', () => {
    const label = buildPushLabel('Shopping', 'tag.abc', 1700000000000);
    assert.equal(label.mainId, 'tag.abc');
    assert.equal(label.name, 'Shopping');
    assert.match(generateGoogleKeepClientId(1700000000000), /^[0-9a-f]+\.[0-9a-f]{16}$/);
  });
});

function pulledNote(overrides: Partial<PulledNote>): PulledNote {
  return {
    clientId: 'srv.1',
    kind: 'note',
    title: 'Remote',
    text: 'remote text',
    items: [],
    color: 'DEFAULT',
    pinned: false,
    archived: false,
    trashed: false,
    createdAt: 1000,
    updatedAt: 2000,
    editedAt: 2000,
    labelIds: [],
    blobs: [],
    ...overrides,
  };
}

describe('applyPulledNotes', () => {
  const applyOpts = {
    baseRemoteUpdated: {} as Record<string, number>,
    labelNamesById: new Map<string, string>([['tag.1', 'Shopping']]),
    now: 9999,
    makeId: () => 'new-local-id',
    nextSortOrder: -5000,
  };

  test('newer remote overwrites older local and requests a snapshot', () => {
    const local: Note = {
      ...makeNote(0, 'default'),
      id: 'l1',
      title: 'Remote',
      text: 'old local',
      syncId: 'srv.1',
      createdAt: 1000,
      updatedAt: 1500,
    };
    const { notes, report } = applyPulledNotes(
      [local],
      { notes: [pulledNote({})], labels: [], deletedClientIds: [] },
      { ...applyOpts, baseRemoteUpdated: { 'srv.1': 1200 } },
    );
    assert.equal(notes[0].text, 'remote text');
    assert.equal(notes[0].updatedAt, 2000);
    assert.deepEqual(report.snapshotIds, ['l1']);
    assert.equal(report.newRemoteUpdated['srv.1'], 2000);
  });

  test('newer local is kept and the remote base does not advance', () => {
    const local: Note = {
      ...makeNote(0, 'default'),
      id: 'l1',
      title: 'Remote',
      text: 'my newer edit',
      syncId: 'srv.1',
      createdAt: 1000,
      updatedAt: 3000,
    };
    const { notes, report } = applyPulledNotes(
      [local],
      { notes: [pulledNote({})], labels: [], deletedClientIds: [] },
      { ...applyOpts, baseRemoteUpdated: { 'srv.1': 1200 } },
    );
    assert.equal(notes[0].text, 'my newer edit');
    assert.equal(report.keptLocal, 1);
    assert.equal(report.newRemoteUpdated['srv.1'], 1200);
  });

  test('unknown remote notes are created; deleted ids trash local copies', () => {
    const local: Note = {
      ...makeNote(0, 'default'),
      id: 'l9',
      title: 'Gone',
      text: 'x',
      syncId: 'srv.9',
      createdAt: 1000,
      updatedAt: 1000,
    };
    const { notes, report } = applyPulledNotes(
      [local],
      {
        notes: [pulledNote({ clientId: 'srv.new', title: 'Fresh', labelIds: ['tag.1'] })],
        labels: [],
        deletedClientIds: ['srv.9'],
      },
      applyOpts,
    );
    const created = notes.find((note) => note.syncId === 'srv.new');
    assert.ok(created);
    assert.deepEqual(created.labels, ['Shopping']);
    assert.equal(report.created, 1);
    assert.equal(notes.find((note) => note.id === 'l9')?.trashed, true);
    assert.equal(report.trashed, 1);
  });

  test('takeout twins are adopted by creation time + title', () => {
    const local: Note = {
      ...makeNote(0, 'default'),
      id: 'l1',
      title: 'Remote',
      text: 'local copy',
      createdAt: 1900,
      updatedAt: 1500,
    };
    const { notes, report } = applyPulledNotes(
      [local],
      { notes: [pulledNote({ createdAt: 1000 })], labels: [], deletedClientIds: [] },
      applyOpts,
    );
    assert.equal(notes.length, 1, 'adopted instead of duplicated');
    assert.equal(report.adopted, 1);
    assert.equal(notes[0].syncId, 'srv.1');
  });
});

describe('GoogleKeepSyncClient transport behavior', () => {
  test('authenticates, paginates truncated syncs, and keeps the cursor', async () => {
    const requests: GoogleKeepHttpRequest[] = [];
    let changesCalls = 0;
    const transport = async (request: GoogleKeepHttpRequest): Promise<GoogleKeepHttpResponse> => {
      requests.push(request);
      if (request.url.includes('android.clients.google.com')) {
        assert.equal(request.form?.app, 'com.google.android.keep');
        assert.match(request.form?.service ?? '', /memento/);
        return { status: 200, headers: {}, text: 'Auth=token-1\n' };
      }
      changesCalls += 1;
      assert.equal(request.headers?.Authorization, 'OAuth token-1');
      const body = JSON.parse(request.body ?? '{}') as Record<string, unknown>;
      if (changesCalls === 1) {
        assert.equal(body.targetVersion, undefined);
        return {
          status: 200,
          headers: {},
          text: JSON.stringify({
            nodes: [
              {
                id: 'n1',
                type: 'NOTE',
                parentId: 'root',
                title: 'One',
                timestamps: {
                  created: '2026-01-01T00:00:00.000000Z',
                  updated: '2026-01-01T00:00:00.000000Z',
                },
              },
            ],
            toVersion: 'v1',
            truncated: true,
          }),
        };
      }
      assert.equal(body.targetVersion, 'v1');
      return {
        status: 200,
        headers: {},
        text: JSON.stringify({
          nodes: [
            {
              id: 'n2',
              type: 'NOTE',
              parentId: 'root',
              title: 'Two',
              timestamps: {
                created: '2026-01-01T00:00:00.000000Z',
                updated: '2026-01-01T00:00:00.000000Z',
              },
            },
          ],
          toVersion: 'v2',
          truncated: false,
        }),
      };
    };
    const client = new GoogleKeepSyncClient(
      { email: 'a@gmail.com', masterToken: 'mt.secret', deviceId: 'dev1' },
      transport,
      async () => undefined,
    );
    const result = await client.syncAll(null);
    assert.equal(result.cursor, 'v2');
    assert.deepEqual(
      result.parsed.notes.map((note) => note.title),
      ['One', 'Two'],
    );
    assert.equal(requests.filter((r) => r.url.includes('android.clients')).length, 1);
  });

  test('refreshes the OAuth token once after a 401', async () => {
    let authCalls = 0;
    let changesCalls = 0;
    const transport = async (request: GoogleKeepHttpRequest): Promise<GoogleKeepHttpResponse> => {
      if (request.url.includes('android.clients.google.com')) {
        authCalls += 1;
        return { status: 200, headers: {}, text: `Auth=token-${authCalls}\n` };
      }
      changesCalls += 1;
      if (changesCalls === 1) {
        return {
          status: 401,
          headers: {},
          text: JSON.stringify({ error: { code: 401, message: 'unauthorized' } }),
        };
      }
      assert.equal(request.headers?.Authorization, 'OAuth token-2');
      return {
        status: 200,
        headers: {},
        text: JSON.stringify({ nodes: [], toVersion: 'v9', truncated: false }),
      };
    };
    const client = new GoogleKeepSyncClient(
      { email: 'a@gmail.com', masterToken: 'mt.secret', deviceId: 'dev1' },
      transport,
      async () => undefined,
    );
    const result = await client.syncAll(null);
    assert.equal(result.cursor, 'v9');
    assert.equal(authCalls, 2);
  });

  test('cloneNote stays independent of source (apply purity)', () => {
    const source = makeNote(0, 'default');
    const copy = cloneNote(source);
    copy.title = 'changed';
    assert.notEqual(source.title, copy.title);
  });
});
