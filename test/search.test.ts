import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { makeNote, matchesStructuralFilters, parseQuery, plainPreviewText } from '../src/data';
import { SearchIndex, editDistanceWithin, extractPhrases, tokenizeWords } from '../src/search';
import type { Note } from '../src/types';

function note(partial: Partial<Note>): Note {
  const base = makeNote(0, 'default');
  return { ...base, id: partial.id ?? base.id, ...partial };
}

describe('tokenizer', () => {
  test('splits words across scripts and keeps apostrophes', () => {
    assert.deepEqual(tokenizeWords("Don't stop श्रीगुरु 42!"), ["don't", 'stop', 'श्रीगुरु', '42']);
  });

  test('edit distance respects its cap', () => {
    assert.equal(editDistanceWithin('groceries', 'groceriez', 2), 1);
    assert.ok(editDistanceWithin('groceries', 'somethingelse', 2) > 2);
    assert.equal(editDistanceWithin('abc', 'abd', 1), 1);
  });

  test('extracts double-quoted phrases only', () => {
    assert.deepEqual(extractPhrases('buy "oat milk" don\'t'), ['oat milk']);
  });
});

describe('ranked search', () => {
  const titleHit = note({ id: 'a', title: 'Shopping list', text: 'misc', updatedAt: 100 });
  const bodyHit = note({
    id: 'b',
    title: 'Errands',
    text: 'shopping shopping shopping everywhere',
    updatedAt: 300,
  });
  const labelHit = note({
    id: 'c',
    title: 'Weekend',
    text: 'misc',
    labels: ['Shopping'],
    updatedAt: 200,
  });
  const notes = [bodyHit, labelHit, titleHit];

  test('title beats labels beats body, recency breaks ties', () => {
    const index = new SearchIndex();
    index.rebuild(notes);
    const ranked = index.search(notes, { tokens: ['shopping'], phrases: [] });
    assert.deepEqual(
      ranked.map((n) => n.id),
      ['a', 'c', 'b'],
    );
  });

  test('prefix matching finds longer tokens', () => {
    const index = new SearchIndex();
    index.rebuild(notes);
    const ranked = index.search(notes, { tokens: ['shop'], phrases: [] });
    assert.equal(ranked.length, 3);
  });

  test('typos match within edit distance', () => {
    const index = new SearchIndex();
    index.rebuild(notes);
    const ranked = index.search(notes, { tokens: ['shoppng'], phrases: [] });
    assert.ok(ranked.some((n) => n.id === 'a'));
  });

  test('multiple terms use AND semantics', () => {
    const both = note({ id: 'd', title: 'shopping', text: 'oat milk', updatedAt: 400 });
    const index = new SearchIndex();
    const all = [...notes, both];
    index.rebuild(all);
    const ranked = index.search(all, { tokens: ['shopping', 'milk'], phrases: [] });
    assert.deepEqual(
      ranked.map((n) => n.id),
      ['d'],
    );
  });

  test('quoted phrases boost exact phrase matches', () => {
    const phrase = note({ id: 'p', title: 'Drinks', text: 'get oat milk today', updatedAt: 50 });
    const scattered = note({
      id: 's',
      title: 'Drinks',
      text: 'milk and oat are words',
      updatedAt: 999,
    });
    const index = new SearchIndex();
    index.rebuild([phrase, scattered]);
    const ranked = index.search([phrase, scattered], {
      tokens: ['oat', 'milk'],
      phrases: ['oat milk'],
    });
    assert.equal(ranked[0].id, 'p');
  });

  test('unknown terms yield no results instead of everything', () => {
    const index = new SearchIndex();
    index.rebuild(notes);
    assert.deepEqual(index.search(notes, { tokens: ['zzqqx'], phrases: [] }), []);
  });

  test('indexes a vault-sized collection quickly', () => {
    const many: Note[] = [];
    const words = [
      'alpha',
      'beta',
      'gamma',
      'delta',
      'epsilon',
      'zeta',
      'shopping',
      'travel',
      'recipe',
      'budget',
    ];
    for (let i = 0; i < 2000; i += 1) {
      many.push(
        note({
          id: `n${i}`,
          title: `${words[i % 10]} note ${i}`,
          text: Array.from({ length: 30 }, (_, j) => words[(i + j) % 10]).join(' '),
          updatedAt: i,
        }),
      );
    }
    const index = new SearchIndex();
    const start = Date.now();
    index.rebuild(many);
    const ranked = index.search(many, { tokens: ['shopping', 'budget'], phrases: [] });
    const elapsed = Date.now() - start;
    assert.ok(ranked.length > 0, 'expected matches');
    assert.ok(elapsed < 1500, `index+search took ${elapsed}ms`);
  });
});

describe('structural filters and previews', () => {
  test('matchesStructuralFilters ignores free text but honours labels/flags', () => {
    const target = note({ id: 'x', title: 'hello', labels: ['Food'], color: 'mint' });
    target.checklist.push({ id: 'c', text: 'eggs', checked: false, indent: 0 });
    assert.equal(
      matchesStructuralFilters(target, parseQuery('#food is:checklist color:mint anything')),
      true,
    );
    assert.equal(matchesStructuralFilters(target, parseQuery('#travel')), false);
    assert.equal(matchesStructuralFilters(target, parseQuery('color:blue')), false);
  });

  test('plainPreviewText strips markdown syntax but keeps words', () => {
    const md =
      '# Title\n\nSome **bold** and [a link](https://example.com) here.\n\n| A | B |\n| --- | ---: |\n| 1 | 2 |\n\n- [ ] task one\n> quoted';
    const plain = plainPreviewText(md);
    assert.ok(!plain.includes('**'));
    assert.ok(!plain.includes(']('));
    assert.ok(!plain.includes('# Title'));
    assert.ok(plain.includes('Title'));
    assert.ok(plain.includes('bold'));
    assert.ok(plain.includes('a link'));
    assert.ok(plain.includes('A  ·  B'));
    assert.ok(plain.includes('task one'));
    assert.ok(plain.includes('quoted'));
  });
});
