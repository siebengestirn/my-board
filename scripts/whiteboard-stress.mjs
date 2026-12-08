/**
 * Whiteboard stress benchmark: measures model operations at 10k-50k
 * elements so performance regressions are visible before they ship.
 * Run with: npx tsx scripts/whiteboard-stress.mjs
 */
import { performance } from 'node:perf_hooks';

import {
  alignBoxIds,
  buildSpatialIndex,
  canvasToElements,
  distributeBoxIds,
  elementsToCanvas,
  parseWhiteboardElements,
  querySpatialBounds,
  whiteboardExportSvg,
  whiteboardMirrorText,
  whiteboardThumbnailSvg,
} from '../src/whiteboard.ts';

function buildBoard(count) {
  const elements = [];
  const boxCount = Math.floor(count * 0.6);
  for (let i = 0; i < boxCount; i++) {
    const x = (i % 100) * 220 - 11000;
    const y = Math.floor(i / 100) * 180 - 9000;
    const mod = i % 4;
    if (mod === 0) {
      elements.push({
        id: `s${i}`,
        type: 'sticky',
        x,
        y,
        w: 180,
        h: 140,
        text: `note ${i}`,
        color: '#ffe58a',
      });
    } else if (mod === 1) {
      elements.push({
        id: `s${i}`,
        type: 'rect',
        x,
        y,
        w: 170,
        h: 110,
        stroke: '#e8e8e8',
        fill: null,
        strokeWidth: 3,
        text: `box ${i}`,
      });
    } else if (mod === 2) {
      elements.push({
        id: `s${i}`,
        type: 'ellipse',
        x,
        y,
        w: 170,
        h: 110,
        stroke: '#74c0fc',
        fill: null,
        strokeWidth: 3,
        text: '',
      });
    } else {
      elements.push({
        id: `s${i}`,
        type: 'embed',
        x,
        y,
        w: 240,
        h: 96,
        path: `Folder/Note ${i}.md`,
        name: `Note ${i}.md`,
      });
    }
  }
  for (let i = 0; i < boxCount - 1 && elements.length < count; i += 2) {
    elements.push({
      id: `a${i}`,
      type: 'arrow',
      x1: 0,
      y1: 0,
      x2: 100,
      y2: 0,
      fromId: `s${i}`,
      toId: `s${i + 1}`,
      color: '#e8e8e8',
      width: 3,
      bend: 0.2,
      label: `link ${i}`,
    });
  }
  for (let i = 0; elements.length < count; i++) {
    const points = [];
    for (let j = 0; j < 20; j++) points.push([j * 8, Math.sin(j) * 30 + i]);
    elements.push({ id: `d${i}`, type: 'stroke', points, color: '#f5c542', width: 3 });
  }
  return elements;
}

function timed(label, fn) {
  const start = performance.now();
  const result = fn();
  const ms = performance.now() - start;
  console.log(`${label.padEnd(46)} ${ms.toFixed(1).padStart(9)} ms`);
  return result;
}

for (const count of [10000, 50000]) {
  console.log(`\n--- ${count} elements ---`);
  const elements = buildBoard(count);
  const json = JSON.stringify(elements);
  const parsed = timed('parseWhiteboardElements (JSON stringify+parse+validate)', () => {
    return parseWhiteboardElements(JSON.parse(json));
  });
  console.log(`    parsed=${parsed.length} jsonBytes=${json.length}`);
  timed('buildSpatialIndex', () => buildSpatialIndex(parsed));
  const index = buildSpatialIndex(parsed);
  timed('querySpatialBounds x1000', () => {
    let total = 0;
    for (let i = 0; i < 1000; i++) {
      total += querySpatialBounds(index, {
        x: i * 10 - 5000,
        y: i * 7 - 5000,
        w: 400,
        h: 300,
      }).length;
    }
    return total;
  });
  timed('whiteboardMirrorText', () => whiteboardMirrorText(parsed).length);
  timed('alignBoxIds (all boxes)', () => {
    const ids = parsed.filter((e) => e.type !== 'arrow' && e.type !== 'stroke').map((e) => e.id);
    return alignBoxIds(parsed, ids, 'left').size;
  });
  timed('distributeBoxIds (all boxes)', () => {
    const ids = parsed.filter((e) => e.type !== 'arrow' && e.type !== 'stroke').map((e) => e.id);
    return distributeBoxIds(parsed, ids, 'x').size;
  });
  timed('undo snapshot (JSON.stringify)', () => JSON.stringify(parsed).length);
  if (count <= 10000) {
    timed('whiteboardThumbnailSvg', () => whiteboardThumbnailSvg(parsed).length);
    timed('whiteboardExportSvg', () => whiteboardExportSvg(parsed).length);
    timed('elementsToCanvas + canvasToElements', () => {
      const canvas = elementsToCanvas(parsed);
      return canvasToElements(canvas).length;
    });
  }
}
console.log('\nDone.');
