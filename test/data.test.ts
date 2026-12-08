import assert from 'node:assert/strict';
import test from 'node:test';
import { DOMParser, parseHTML } from 'linkedom';

import {
  DEFAULT_SETTINGS,
  makeNote,
  matchesQuery,
  normalizeData,
  parseQuery,
  sortNotes,
  trashDaysLeft,
} from '../src/data';
import { htmlToMarkdown } from '../src/google_keep_html';
import { parseGoogleKeepNote } from '../src/takeout_import';
import { displayUrl, nextOccurrenceAfter, nextReminderDate } from '../src/util';
import { prettifyRenderedLinks } from '../src/html';

// htmlToMarkdown uses the browser DOMParser; linkedom provides the same shape
// in Node without pulling a browser into the test run.
(globalThis as unknown as { DOMParser: typeof DOMParser }).DOMParser = DOMParser;

test('migrates v1 data and preserves note state', () => {
  const data = normalizeData({
    notes: [
      {
        id: 'n1',
        title: ' Old ',
        text: 'body',
        color: 'coral',
        pinned: true,
        archived: true,
        trashed: true,
        labels: ['Bank', 'bank', '  '],
        checklist: [{ text: 'milk', checked: true, indent: 99 }],
        reminder: '2026-01-01T10:00:00.000Z',
        createdAt: 1000,
        updatedAt: 2000,
      },
    ],
    labels: ['Bank'],
  });

  assert.equal(data.version, 4);
  assert.equal(data.notes.length, 1);
  const note = data.notes[0];
  assert.equal(note.trashed, true);
  assert.equal(note.archived, false, 'trashed notes are not also archived');
  assert.equal(note.reminderAt, '2026-01-01T10:00:00.000Z');
  assert.deepEqual(note.labels, ['Bank']);
  assert.equal(note.checklist[0].indent, 5);
  assert.equal(note.checklist[0].checked, true);
  assert.ok(note.trashedAt);
  assert.equal(data.settings.sortMode, DEFAULT_SETTINGS.sortMode);
});

test('ignores malformed fields instead of poisoning the board', () => {
  const data = normalizeData({
    notes: [
      null,
      { id: '' },
      { id: 'ok', color: 'neon', labels: 'not-an-array', checklist: 'nope', attachments: [{}] },
    ],
    labels: ['A', 'a', 'B', 'B'],
    settings: { sortMode: 'bogus', layout: 'grid', sortDescending: 'yes' },
  });
  assert.equal(data.notes.length, 2);
  assert.equal(data.notes[1].color, 'default');
  assert.deepEqual(data.notes[1].labels, []);
  assert.deepEqual(data.notes[1].checklist, []);
  assert.deepEqual(data.notes[1].attachments, []);
  assert.deepEqual(data.labels, ['A', 'B']);
  assert.equal(data.settings.sortMode, 'custom');
  assert.equal(data.settings.sortDescending, true);
});

test('search grammar supports labels, flags and colors', () => {
  const note = makeNote(0);
  note.title = 'Groceries';
  note.text = 'milk and eggs';
  note.color = 'blue';
  note.labels = ['Notes & Observations'];
  note.attachments.push({ path: 'a.png', name: 'a.png', mime: 'image/png' });
  note.checklist.push({ id: 'i', text: 'bread', checked: false, indent: 0 });

  assert.equal(matchesQuery(note, parseQuery('milk')), true);
  assert.equal(matchesQuery(note, parseQuery('milk bread')), true);
  assert.equal(matchesQuery(note, parseQuery('milk absent')), false);
  assert.equal(matchesQuery(note, parseQuery('#bank')), false);
  assert.equal(matchesQuery(note, parseQuery('#"notes & observations"')), true);
  assert.equal(matchesQuery(note, parseQuery('label:"notes & observations"')), true);
  assert.equal(matchesQuery(note, parseQuery('is:checklist is:image')), true);
  assert.equal(matchesQuery(note, parseQuery('is:audio')), false);
  assert.equal(matchesQuery(note, parseQuery('color:blue')), true);
  assert.equal(matchesQuery(note, parseQuery('color:mint')), false);
});

test('sorting is stable and pinned notes stay first', () => {
  const a = makeNote(0);
  a.title = 'Zebra';
  a.updatedAt = 10;
  const b = makeNote(0);
  b.title = 'Alpha';
  b.updatedAt = 20;
  b.pinned = true;

  const byTitle = sortNotes([a, b], 'title', false);
  assert.equal(byTitle[0], b, 'pinned group first');
  assert.equal(byTitle[1], a);

  const modified = sortNotes([a, b], 'modified', true);
  assert.equal(modified[0], b);
  assert.equal(modified[1], a);
});

test('monthly and yearly reminders keep their original calendar day', () => {
  const jan31 = new Date(2024, 0, 31, 9, 0, 0);
  const feb = nextReminderDate(jan31, 'monthly', 31, 0);
  assert.equal(feb.getMonth(), 1);
  assert.equal(feb.getDate(), 29, 'leap year February');
  const mar = nextReminderDate(feb, 'monthly', 31, 0);
  assert.equal(mar.getMonth(), 2);
  assert.equal(mar.getDate(), 31);

  const leapDay = new Date(2024, 1, 29, 9, 0, 0);
  const nextYear = nextReminderDate(leapDay, 'yearly', 29, 1);
  assert.equal(nextYear.getFullYear(), 2025);
  assert.equal(nextYear.getMonth(), 1);
  assert.equal(nextYear.getDate(), 28);
});

test('nextOccurrenceAfter skips missed repetitions', () => {
  const start = new Date(2026, 0, 1, 8, 0, 0).toISOString();
  const now = new Date(2026, 0, 10, 9, 0, 0).getTime();
  const next = nextOccurrenceAfter(start, 'daily', 1, 0, now);
  assert.ok(next);
  assert.equal(next!.getDate(), 11);
  assert.equal(next!.getHours(), 8);
});

test('trashDaysLeft never goes negative', () => {
  const note = makeNote(0);
  note.trashed = true;
  note.trashedAt = Date.now() - 30 * 24 * 60 * 60 * 1000;
  assert.equal(trashDaysLeft(note), 0);
});

test('Keep HTML becomes Markdown without losing structure', () => {
  const html = [
    '<p><span style="font-weight:700">bold</span> and ',
    '<span style="font-style:italic">italic</span> ',
    '<span style="text-decoration:underline">under</span></p>',
    '<h2>Heading</h2>',
    '<p><a href="https://example.com">link</a></p>',
    '<ul><li>one</li><li><span style="font-weight:700">two</span></li></ul>',
  ].join('');
  const markdown = htmlToMarkdown(html);
  assert.match(markdown, /\*\*bold\*\*/);
  assert.match(markdown, /\*italic\*/);
  assert.match(markdown, /<u>under<\/u>/);
  assert.match(markdown, /## Heading/);
  assert.match(markdown, /\[link\]\(https:\/\/example\.com\)/);
  assert.match(markdown, /- one/);
  assert.match(markdown, /- \*\*two\*\*/);
});

test('Takeout JSON converts notes, lists, links and attachments', () => {
  const raw = {
    color: 'TEAL',
    isArchived: true,
    isPinned: false,
    isTrashed: false,
    title: '  A note  ',
    textContent: 'hello world',
    textContentHtml: '<p>hello <span style="font-weight:700">world</span></p>',
    createdTimestampUsec: 1700000000000000,
    userEditedTimestampUsec: 1700000100000000,
    labels: [{ name: 'Bank' }, { name: 'bank' }, { name: 'Notes & Observations' }],
    annotations: [
      { title: 'Example', url: 'https://example.com', description: 'desc', source: 'WEBLINK' },
    ],
    attachments: [{ filePath: 'photo.jpg', mimetype: 'image/jpeg' }],
  };
  const parsed = parseGoogleKeepNote(raw, { order: 0, keepId: '1700000000000000' });
  assert.ok(parsed);
  const note = parsed!.note;
  assert.equal(note.title, 'A note');
  assert.equal(note.text.includes('hello **world**'), true);
  assert.equal(note.text.includes('[Example](https://example.com) — desc'), true);
  assert.equal(note.color, 'sage');
  assert.equal(note.archived, true);
  assert.equal(note.createdAt, 1700000000000);
  assert.equal(note.updatedAt, 1700000100000);
  assert.deepEqual(note.labels, ['Bank', 'Notes & Observations']);
  assert.equal(note.keepId, '1700000000000000');
  assert.deepEqual(parsed!.attachmentRefs, [{ filePath: 'photo.jpg', mimetype: 'image/jpeg' }]);
});

test('Takeout checklist entries keep checked state and formatting', () => {
  const parsed = parseGoogleKeepNote(
    {
      color: 'DEFAULT',
      isArchived: false,
      isPinned: true,
      isTrashed: false,
      title: 'List',
      listContent: [
        { text: 'one', textHtml: '<p>one</p>', isChecked: false },
        { text: 'two', textHtml: '<p><b>two</b></p>', isChecked: true },
      ],
      createdTimestampUsec: 1700000000000000,
      userEditedTimestampUsec: 1700000000000000,
      labels: [],
    },
    { order: 0, keepId: 'x' },
  );
  assert.ok(parsed);
  assert.equal(parsed!.note.checklist.length, 2);
  assert.equal(parsed!.note.checklist[1].checked, true);
  assert.equal(parsed!.note.checklist[1].text, '**two**');
  assert.equal(parsed!.note.pinned, true);
});

test('trashed Takeout notes get a fresh seven-day window', () => {
  const before = Date.now();
  const parsed = parseGoogleKeepNote(
    {
      color: 'DEFAULT',
      isArchived: true,
      isPinned: false,
      isTrashed: true,
      title: 'gone',
      textContent: 'x',
      createdTimestampUsec: 1500000000000000,
      userEditedTimestampUsec: 1500000000000000,
      labels: [],
    },
    { order: 0, keepId: 'old' },
  );
  assert.ok(parsed);
  assert.equal(parsed!.note.trashed, true);
  assert.equal(parsed!.note.archived, false);
  assert.ok((parsed!.note.trashedAt ?? 0) >= before);
  assert.equal(trashDaysLeft(parsed!.note), 7);
});

test('displayUrl shortens long paths and keeps short ones', () => {
  assert.equal(displayUrl('https://www.example.com/a/b'), 'example.com/a/b');
  assert.equal(
    displayUrl('https://example.com/very/long/path/segment?x=1'),
    'example.com/very/long/path/se…',
  );
  assert.equal(displayUrl('not a url'), 'not a url');
});

test('prettifyRenderedLinks hides full autolinks behind pills', () => {
  const { document } = parseHTML('<div id="c"></div>');
  const container = document.getElementById('c')!;
  container.innerHTML =
    '<p><a href="https://www.example.com/very/long/path/segment?x=1">https://www.example.com/very/long/path/segment?x=1</a>' +
    ' <a href="https://example.com/x">Example</a>' +
    ' <a class="internal-link" data-href="Some Note.md" href="Some Note.md">Some Note</a></p>';
  prettifyRenderedLinks(container as unknown as Element);
  const anchors = [...container.querySelectorAll('a')];
  assert.equal(anchors[0].textContent, 'example.com/very/long/path/se…');
  assert.equal(
    anchors[0].getAttribute('title'),
    'https://www.example.com/very/long/path/segment?x=1',
  );
  assert.equal(anchors[0].classList.contains('mb-live-link'), true);
  assert.equal(anchors[1].textContent, 'Example');
  assert.equal(anchors[1].classList.contains('mb-live-link'), false);
  assert.equal(anchors[2].textContent, 'Some Note');
  assert.equal(anchors[2].classList.contains('mb-live-link'), false);
});

test('prettifyRenderedLinks pills every link when asked (editor Live Preview)', () => {
  const { document } = parseHTML('<div id="c"></div>');
  const container = document.getElementById('c')!;
  container.innerHTML =
    '<a class="internal-link" data-href="Some Note.md" href="Some Note.md">Some Note</a>' +
    '<a href="https://example.com/x">Example</a>';
  prettifyRenderedLinks(container as unknown as Element, true);
  const anchors = [...container.querySelectorAll('a')];
  assert.equal(anchors[0].classList.contains('mb-live-link'), true);
  assert.equal(anchors[0].textContent, 'Some Note');
  assert.equal(anchors[1].classList.contains('mb-live-link'), true);
  assert.equal(anchors[1].textContent, 'Example');
});
