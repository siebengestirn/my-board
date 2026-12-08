import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  alignBoxIds,
  arrowControlPoint,
  arrowEndpoints,
  arrowPathD,
  boardBounds,
  boxEdgePoint,
  buildSpatialIndex,
  canvasToElements,
  distributeBoxIds,
  elementsToCanvas,
  parseWhiteboardElements,
  querySpatialBounds,
  distanceToStroke,
  strokePathD,
  templateElements,
  whiteboardExportSvg,
  whiteboardMirrorText,
  whiteboardThumbnailSvg,
  type WbElement,
} from '../src/whiteboard';

const sticky = (id: string, x: number, y: number, text = ''): WbElement => ({
  id,
  type: 'sticky',
  x,
  y,
  w: 180,
  h: 140,
  text,
  color: '#ffe58a',
});

describe('whiteboard model', () => {
  test('mirror text joins sticky and text content only', () => {
    const elements: WbElement[] = [
      sticky('a', 0, 0, 'First'),
      {
        id: 'b',
        type: 'rect',
        x: 0,
        y: 0,
        w: 10,
        h: 10,
        stroke: '#fff',
        fill: null,
        strokeWidth: 2,
      },
      { id: 'c', type: 'text', x: 0, y: 0, w: 100, h: 30, text: 'Second', size: 18, color: '#eee' },
      sticky('d', 0, 0, '  '),
    ];
    assert.equal(whiteboardMirrorText(elements), 'First\n\nSecond');
  });

  test('bounds cover boxes, arrows and strokes', () => {
    const elements: WbElement[] = [
      sticky('a', 100, 50),
      {
        id: 's',
        type: 'stroke',
        points: [
          [0, 200],
          [40, 260],
        ],
        color: '#fff',
        width: 3,
      },
      { id: 'r', type: 'arrow', x1: 500, y1: 10, x2: 400, y2: 90, color: '#fff', width: 2 },
    ];
    assert.deepEqual(boardBounds(elements), { x: 0, y: 10, w: 500, h: 250 });
    assert.equal(boardBounds([]), null);
  });

  test('boxEdgePoint exits on the correct side', () => {
    const box = { x: 0, y: 0, w: 100, h: 60 };
    assert.deepEqual(boxEdgePoint(box, 200, 30), [100, 30]);
    assert.deepEqual(boxEdgePoint(box, 50, -100), [50, 0]);
    const [bx, by] = boxEdgePoint(box, -100, 30);
    assert.equal(bx, 0);
    assert.equal(by, 30);
  });

  test('attached arrow endpoints resolve to box edges', () => {
    const a = sticky('a', 0, 0, 'A');
    const b = sticky('b', 400, 0, 'B');
    const arrow: WbElement = {
      id: 'arr',
      type: 'arrow',
      x1: 180,
      y1: 70,
      x2: 400,
      y2: 70,
      fromId: 'a',
      toId: 'b',
      color: '#fff',
      width: 2,
    };
    const byId = new Map([a, b, arrow].map((e) => [e.id, e]));
    const [[x1, y1], [x2, y2]] = arrowEndpoints(arrow as never, byId);
    assert.equal(x1, 180);
    assert.equal(y1, 70);
    assert.equal(x2, 400);
    assert.equal(y2, 70);
  });

  test('parse drops malformed entries and clamps sizes', () => {
    const parsed = parseWhiteboardElements([
      { id: 'ok', type: 'sticky', x: 1, y: 2, w: 1, h: 1, text: 'hi', color: '#fff' },
      { id: 'bad', type: 'nope' },
      { type: 'sticky' },
      'junk',
      {
        id: 's',
        type: 'stroke',
        points: [
          [0, 0],
          ['x', 1],
          [5, 5],
        ],
        color: '#fff',
        width: 2,
      },
    ]);
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0].type, 'sticky');
    if (parsed[0].type === 'sticky') assert.equal(parsed[0].w, 40);
    assert.equal(parsed[1].type, 'stroke');
  });

  test('parse keeps frame, embed, labels, bend, opacity, and lock clamped', () => {
    const parsed = parseWhiteboardElements([
      { id: 'f', type: 'frame', x: 0, y: 0, w: 300, h: 200, text: 'Section', color: '#74c0fc' },
      {
        id: 'e',
        type: 'embed',
        x: 0,
        y: 0,
        w: 240,
        h: 90,
        path: 'Notes/A.md',
        name: 'A.md',
        opacity: 9,
        locked: true,
      },
      {
        id: 'b',
        type: 'rect',
        x: 0,
        y: 0,
        w: 100,
        h: 80,
        stroke: '#fff',
        fill: null,
        strokeWidth: 2,
        text: 'Box',
        opacity: 0,
      },
      {
        id: 'a',
        type: 'arrow',
        x1: 0,
        y1: 0,
        x2: 100,
        y2: 0,
        color: '#fff',
        width: 2,
        bend: 2,
        label: 'goes',
      },
      { id: 'bad', type: 'embed', x: 0, y: 0 },
    ]);
    assert.equal(parsed.length, 4);
    const embed = parsed[1];
    assert.equal(embed.type, 'embed');
    if (embed.type === 'embed') {
      assert.equal(embed.opacity, 1);
      assert.equal(embed.locked, true);
    }
    const rect = parsed[2];
    assert.equal(rect.type, 'rect');
    if (rect.type === 'rect') {
      assert.equal(rect.text, 'Box');
      assert.equal(rect.opacity, 0.05);
    }
    const arrow = parsed[3];
    assert.equal(arrow.type, 'arrow');
    if (arrow.type === 'arrow') {
      assert.equal(arrow.bend, 0.45);
      assert.equal(arrow.label, 'goes');
    }
  });

  test('align and distribute compute shared edges and even spacing', () => {
    const elements: WbElement[] = [sticky('a', 0, 0), sticky('b', 100, 50), sticky('c', 300, 20)];
    const left = alignBoxIds(elements, ['a', 'b', 'c'], 'left');
    assert.equal(left.get('b')?.x, 0);
    const right = alignBoxIds(elements, ['a', 'b', 'c'], 'right');
    assert.equal(right.get('a')?.x, 300);
    const spread = distributeBoxIds(elements, ['a', 'b', 'c'], 'x');
    // Centers: a=90, b=190, c=390 -> b moves to center 240 -> x = 150.
    assert.equal(spread.get('b')?.x, 150);
    assert.equal(distributeBoxIds(elements, ['a', 'b'], 'x').size, 0);
  });

  test('curved arrows bend perpendicular and smooth strokes stay anchored', () => {
    const byId = new Map<string, WbElement>();
    const arrow: WbElement = {
      id: 'arr',
      type: 'arrow',
      x1: 0,
      y1: 0,
      x2: 200,
      y2: 0,
      color: '#fff',
      width: 2,
      bend: 0.25,
    };
    byId.set(arrow.id, arrow);
    assert.deepEqual(arrowControlPoint(arrow as never, byId), [100, 50]);
    assert.match(arrowPathD(arrow as never, byId), /^M0,0 Q100,50 200,0$/);
    const d = strokePathD([
      [0, 0],
      [10, 10],
      [20, 0],
      [30, 10],
    ]);
    assert.match(d, /^M0,0 Q10,10 15,5 Q20,0 25,5 L30,10$/);
    assert.ok(
      distanceToStroke(
        [
          [0, 0],
          [20, 0],
        ],
        10,
        3,
      ) < 3.1,
    );
    assert.ok(
      distanceToStroke(
        [
          [0, 0],
          [20, 0],
        ],
        10,
        30,
      ) > 29,
    );
  });

  test('spatial index finds intersecting bounds only', () => {
    const elements: WbElement[] = [sticky('near', 10, 10), sticky('far', 5000, 5000)];
    const index = buildSpatialIndex(elements, 256);
    assert.deepEqual(querySpatialBounds(index, { x: 0, y: 0, w: 50, h: 50 }), ['near']);
    assert.deepEqual(querySpatialBounds(index, { x: 9000, y: 9000, w: 10, h: 10 }), []);
  });

  test('templates build complete attached layouts', () => {
    const flow = templateElements('flow', 0, 0);
    const arrows = flow.filter((e) => e.type === 'arrow');
    assert.equal(flow.length, 5);
    assert.equal(arrows.length, 2);
    for (const arrow of arrows) {
      assert.equal(arrow.type, 'arrow');
      if (arrow.type === 'arrow') {
        assert.ok(arrow.fromId && flow.some((e) => e.id === arrow.fromId));
        assert.ok(arrow.toId && flow.some((e) => e.id === arrow.toId));
      }
    }
    const kanban = templateElements('kanban', 0, 0);
    assert.equal(kanban.filter((e) => e.type === 'frame').length, 3);
    assert.equal(kanban.filter((e) => e.type === 'sticky').length, 6);
    assert.equal(templateElements('brainstorm', 0, 0).length, 5);
    assert.equal(templateElements('meeting', 0, 0).filter((e) => e.type === 'frame').length, 2);
  });

  test('canvas export and import round-trip attachments and labels', () => {
    const elements: WbElement[] = [
      sticky('a', 0, 0, 'Alpha'),
      {
        id: 'e',
        type: 'embed',
        x: 300,
        y: 0,
        w: 240,
        h: 96,
        path: 'Inbox/Note.md',
        name: 'Note.md',
      },
      {
        id: 'arr',
        type: 'arrow',
        x1: 180,
        y1: 70,
        x2: 300,
        y2: 48,
        fromId: 'a',
        toId: 'e',
        color: '#fff',
        width: 2,
        label: 'links',
      },
    ];
    const canvas = elementsToCanvas(elements);
    assert.equal(canvas.nodes.length, 2);
    assert.equal(canvas.edges.length, 1);
    assert.equal(canvas.edges[0].label, 'links');
    const back = canvasToElements(canvas);
    const embed = back.find((e) => e.type === 'embed');
    assert.ok(embed);
    const arrow = back.find((e) => e.type === 'arrow');
    assert.equal(arrow?.type, 'arrow');
    if (arrow?.type === 'arrow') {
      assert.equal(arrow.fromId, 'a');
      assert.equal(arrow.toId, 'e');
      assert.equal(arrow.label, 'links');
    }
  });

  test('mirror text includes labels and embed wikilinks', () => {
    const mirror = whiteboardMirrorText([
      {
        id: 's',
        type: 'rect',
        x: 0,
        y: 0,
        w: 10,
        h: 10,
        stroke: '#fff',
        fill: null,
        strokeWidth: 2,
        text: 'Shape label',
      },
      { id: 'f', type: 'frame', x: 0, y: 0, w: 100, h: 80, text: 'Section', color: '#74c0fc' },
      { id: 'e', type: 'embed', x: 0, y: 0, w: 240, h: 96, path: 'Inbox/Note.md', name: 'Note.md' },
    ]);
    assert.equal(mirror, 'Shape label\n\nSection\n\n[[Inbox/Note.md]]');
  });

  test('export SVG is standalone and includes frames and embeds', () => {
    const svg = whiteboardExportSvg([
      { id: 'f', type: 'frame', x: 0, y: 0, w: 300, h: 200, text: '<b>Sec</b>', color: '#74c0fc' },
      { id: 'e', type: 'embed', x: 20, y: 40, w: 240, h: 96, path: 'A/B.md', name: 'B.md' },
    ]);
    assert.match(svg, /^<svg xmlns=/);
    assert.doesNotMatch(svg, /<b>/);
    assert.match(svg, /B\.md/);
    assert.equal(whiteboardExportSvg([]), '');
  });

  test('thumbnail SVG escapes text and draws elements', () => {
    const svg = whiteboardThumbnailSvg([
      sticky('a', 0, 0, '<script>alert(1)</script>'),
      {
        id: 'r',
        type: 'rect',
        x: 200,
        y: 0,
        w: 100,
        h: 80,
        stroke: '#f5c542',
        fill: null,
        strokeWidth: 3,
      },
    ]);
    assert.match(svg, /^<svg /);
    assert.match(svg, /<rect/);
    assert.doesNotMatch(svg, /<script>/);
    assert.match(svg, /&lt;script&gt;/);
    assert.equal(whiteboardThumbnailSvg([]), '');
  });
});
