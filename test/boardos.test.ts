import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { applyAutomationRule, applyAutomationsToNote, evaluateCondition } from '../src/automations';
import { parseQuickCapture } from '../src/capture';
import { makeNote, normalizeData, normalizeNote } from '../src/data';
import { buildInboundLinkCounts, rankFocusNotes, scoreNote, type FocusScore } from '../src/focus';
import { expandTemplateTokens, parseTemplate } from '../src/templates';
import type { AutomationRule, Note } from '../src/types';

function noteWith(partial: Partial<Note>): Note {
  const note = makeNote(1000);
  Object.assign(note, partial);
  return note;
}

function rule(partial: Partial<AutomationRule>): AutomationRule {
  return {
    id: 'r1',
    name: 'Test rule',
    enabled: true,
    conditionType: 'labelIncludes',
    conditionValue: 'work',
    actionType: 'addLabel',
    actionValue: 'inbox-zero',
    ...partial,
  };
}

describe('automations', () => {
  test('label condition and addLabel action are idempotent', () => {
    const note = noteWith({ labels: ['work'] });
    const r = rule({});
    assert.equal(evaluateCondition(r, note, new Date()), true);
    assert.equal(applyAutomationsToNote(note, [r], new Date()), 1);
    assert.deepEqual(note.labels, ['work', 'inbox-zero']);
    assert.equal(applyAutomationsToNote(note, [r], new Date()), 0);
  });

  test('status and priority conditions with setters', () => {
    const note = noteWith({ status: 'doing', priority: 3 });
    assert.equal(
      evaluateCondition(
        rule({ conditionType: 'statusIs', conditionValue: 'doing' }),
        note,
        new Date(),
      ),
      true,
    );
    assert.equal(
      evaluateCondition(
        rule({ conditionType: 'priorityAtLeast', conditionValue: '3' }),
        note,
        new Date(),
      ),
      true,
    );
    assert.equal(
      applyAutomationRule(rule({ actionType: 'setStatus', actionValue: 'done' }), note),
      true,
    );
    assert.equal(note.status, 'done');
    assert.equal(
      applyAutomationRule(rule({ actionType: 'setPriority', actionValue: '0' }), note),
      true,
    );
    assert.equal(note.priority, undefined);
  });

  test('checklist conditions and append action', () => {
    const note = noteWith({ checklist: [{ id: 'a', text: 'One', checked: true, indent: 0 }] });
    assert.equal(
      evaluateCondition(rule({ conditionType: 'checklistComplete' }), note, new Date()),
      true,
    );
    assert.equal(
      evaluateCondition(rule({ conditionType: 'hasOpenChecklist' }), note, new Date()),
      false,
    );
    assert.equal(
      applyAutomationRule(rule({ actionType: 'appendChecklist', actionValue: 'Follow up' }), note),
      true,
    );
    assert.equal(note.checklist.length, 2);
    assert.equal(
      applyAutomationRule(rule({ actionType: 'appendChecklist', actionValue: 'Follow up' }), note),
      false,
    );
  });

  test('reminder window and noLabels conditions', () => {
    const now = new Date(2026, 11, 7, 10, 0, 0);
    const soon = noteWith({ reminderAt: new Date(2026, 11, 9, 9, 0, 0).toISOString() });
    assert.equal(
      evaluateCondition(
        rule({ conditionType: 'reminderWithinDays', conditionValue: '3' }),
        soon,
        now,
      ),
      true,
    );
    assert.equal(
      evaluateCondition(
        rule({ conditionType: 'reminderWithinDays', conditionValue: '1' }),
        soon,
        now,
      ),
      false,
    );
    assert.equal(evaluateCondition(rule({ conditionType: 'noLabels' }), soon, now), true);
  });

  test('disabled rules are skipped', () => {
    const note = noteWith({ labels: ['work'] });
    assert.equal(applyAutomationsToNote(note, [rule({ enabled: false })], new Date()), 0);
  });
});

describe('focus scoring', () => {
  const now = new Date(2026, 11, 7, 10, 0, 0);

  test('overdue outranks pinned, done is excluded', () => {
    const overdue = noteWith({
      title: 'Overdue',
      reminderAt: new Date(2026, 11, 5, 9, 0, 0).toISOString(),
    });
    const pinned = noteWith({ title: 'Pinned', pinned: true, updatedAt: now.getTime() });
    const done = noteWith({ title: 'Done', status: 'done', pinned: true });
    const ranked = rankFocusNotes([pinned, done, overdue], now, new Map(), 8);
    assert.equal(ranked[0].note.title, 'Overdue');
    assert.ok(ranked[0].reasons.includes('overdue'));
    assert.ok(!ranked.some((r) => r.note.title === 'Done'));
  });

  test('inbound wikilinks raise the score and are counted', () => {
    const target = noteWith({ title: 'Target Note' });
    const linker = noteWith({
      title: 'Linker',
      text: 'See [[Target Note]] and [[Target Note|again]].',
    });
    const inbound = buildInboundLinkCounts([target, linker]);
    assert.equal(inbound.get(target.id), 2);
    const score = scoreNote(target, now, inbound.get(target.id) ?? 0);
    assert.ok(score.reasons.includes('linked'));
  });

  test('high priority and next status add named reasons', () => {
    const note = noteWith({ priority: 3, status: 'next' });
    const scored: FocusScore = scoreNote(note, now, 0);
    assert.ok(scored.reasons.includes('high-priority'));
    assert.ok(scored.reasons.includes('status-next'));
    assert.ok(scored.score >= 61);
  });
});

describe('smart capture', () => {
  const now = new Date(2026, 11, 7, 10, 0, 0);

  test('parses labels, priority, status and reminder tokens', () => {
    const parsed = parseQuickCapture('Email Ana !2 ~next @tomorrow #work #clients', now);
    assert.equal(parsed.title, 'Email Ana');
    assert.deepEqual(parsed.labels, ['work', 'clients']);
    assert.equal(parsed.priority, 2);
    assert.equal(parsed.status, 'next');
    assert.ok(parsed.reminderAt?.startsWith('2026-12-08'));
  });

  test('body after pipe splits text and checklist items', () => {
    const parsed = parseQuickCapture(
      'Trip plan | Book flights\n- [ ] Pack\n- [x] Renew passport\nBring charger',
      now,
    );
    assert.equal(parsed.title, 'Trip plan');
    assert.equal(parsed.text, 'Book flights\n\nBring charger');
    assert.deepEqual(parsed.checklist, [
      { text: 'Pack', checked: false },
      { text: 'Renew passport', checked: true },
    ]);
  });

  test('ISO date token and in-N-days token', () => {
    assert.ok(parseQuickCapture('Taxes @2026-12-31', now).reminderAt?.startsWith('2026-12-31'));
    assert.ok(parseQuickCapture('Review @in-3-days', now).reminderAt?.startsWith('2026-12-10'));
  });
});

describe('templates', () => {
  const now = new Date(2026, 11, 7, 10, 30, 0);

  test('frontmatter, heading title, tokens and checklist lines', () => {
    const content = [
      '---',
      'labels: work, planning',
      'color: blue',
      'priority: 2',
      'status: next',
      '---',
      '# Sprint {{weekday}}',
      '',
      'Notes for {{date}}.',
      '- [ ] First task',
      '- [x] Done task',
    ].join('\n');
    const parsed = parseTemplate(content, 'Fallback', now);
    assert.equal(parsed.title, 'Sprint Monday');
    assert.deepEqual(parsed.labels, ['work', 'planning']);
    assert.equal(parsed.color, 'blue');
    assert.equal(parsed.priority, 2);
    assert.equal(parsed.status, 'next');
    assert.deepEqual(parsed.checklist, [
      { text: 'First task', checked: false },
      { text: 'Done task', checked: true },
    ]);
    assert.ok(parsed.text.includes('Notes for'));
  });

  test('token expansion leaves unknown tokens intact', () => {
    const out = expandTemplateTokens('{{year}}-{{month}}-{{day}} {{unknown}}', now, 'T');
    assert.equal(out, '2026-12-07 {{unknown}}');
  });
});

describe('property normalization', () => {
  test('status and priority survive normalizeNote with clamping', () => {
    const note = normalizeNote({ id: 'x1', title: 'T', status: 'doing', priority: 9 });
    assert.equal(note?.status, 'doing');
    assert.equal(note?.priority, 3);
    const bad = normalizeNote({ id: 'x2', title: 'T', status: 'bogus', priority: -2 });
    assert.equal(bad?.status, undefined);
    assert.equal(bad?.priority, undefined);
  });

  test('automation rules normalize and drop invalid kinds', () => {
    const data = normalizeData({
      settings: {
        automations: [
          {
            id: 'ok',
            name: 'Rule',
            enabled: true,
            conditionType: 'labelIncludes',
            conditionValue: 'work',
            actionType: 'pin',
            actionValue: '',
          },
          {
            id: 'bad',
            name: 'Bad',
            conditionType: 'nope',
            actionType: 'pin',
          },
        ],
      },
      notes: [],
    });
    assert.equal(data.settings.automations?.length, 1);
    assert.equal(data.settings.automations?.[0].id, 'ok');
  });
});
