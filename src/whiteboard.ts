/**
 * @fileoverview Whiteboard model: elements, geometry helpers, text mirror
 * and SVG thumbnails.
 *
 * A whiteboard note keeps its layout in a sidecar JSON file (see
 * MyBoardPlugin's whiteboard storage); the note's Markdown body carries a
 * regenerated text mirror of its sticky/text content so search, plain
 * previews and non-whiteboard views stay useful. Elements use world
 * coordinates; the view transform (pan/zoom) is per-session state.
 */

import { escapeHtml, makeId } from './util';
import { t } from './i18n';

/** Shared optional box styling: opacity and lock state. */
export interface WbBoxStyle {
  /** 0.05–1, default 1 (fully opaque). */
  opacity?: number;
  /** Locked elements cannot be moved, resized, edited, or erased. */
  locked?: boolean;
}

/** One sticky note on a whiteboard. */
export interface WbSticky extends WbBoxStyle {
  id: string;
  type: 'sticky';
  x: number;
  y: number;
  w: number;
  h: number;
  text: string;
  color: string;
}

/** One free text box on a whiteboard. */
export interface WbText extends WbBoxStyle {
  id: string;
  type: 'text';
  x: number;
  y: number;
  w: number;
  h: number;
  text: string;
  size: number;
  color: string;
}

/** One rectangle or ellipse shape, optionally labeled. */
export interface WbShape extends WbBoxStyle {
  id: string;
  type: 'rect' | 'ellipse';
  x: number;
  y: number;
  w: number;
  h: number;
  stroke: string;
  fill: string | null;
  strokeWidth: number;
  /** Centered label text, empty when unlabeled. */
  text?: string;
}

/** One connector arrow; endpoints may attach to box elements (by id). */
export interface WbArrow {
  id: string;
  type: 'arrow';
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  fromId?: string;
  toId?: string;
  color: string;
  width: number;
  /** Bend factor (–0.45–0.45); 0 draws a straight line. */
  bend?: number;
  /** Optional midpoint label. */
  label?: string;
}

/** One freehand stroke. */
export interface WbStroke {
  id: string;
  type: 'stroke';
  points: Array<[number, number]>;
  color: string;
  width: number;
}

/** One placed image (a vault file path). */
export interface WbImage extends WbBoxStyle {
  id: string;
  type: 'image';
  x: number;
  y: number;
  w: number;
  h: number;
  path: string;
  name: string;
}

/**
 * One labeled section box. Moving a frame also moves the elements whose
 * centers lie inside it, so sections act as lightweight groups.
 */
export interface WbFrame extends WbBoxStyle {
  id: string;
  type: 'frame';
  x: number;
  y: number;
  w: number;
  h: number;
  /** Section label shown at the frame's top-left corner. */
  text: string;
  color: string;
}

/** One card embedding a vault file (note, image, PDF, or other file). */
export interface WbEmbed extends WbBoxStyle {
  id: string;
  type: 'embed';
  x: number;
  y: number;
  w: number;
  h: number;
  /** Vault path of the embedded file. */
  path: string;
  /** Display name (file basename). */
  name: string;
}

/** Any element that can appear on a whiteboard. */
export type WbElement =
  WbSticky | WbText | WbShape | WbArrow | WbStroke | WbImage | WbFrame | WbEmbed;

/** Box-like elements carry x/y/w/h (arrows and strokes do not). */
export type WbBox = WbSticky | WbText | WbShape | WbImage | WbFrame | WbEmbed;

/** Effective opacity of a box (1 unless explicitly dimmed). */
export function elementOpacity(element: WbElement): number {
  if (!isBox(element) || element.opacity === undefined) return 1;
  return Math.min(1, Math.max(0.05, element.opacity));
}

/** True when a box element is locked against edits. */
export function isLocked(element: WbElement): boolean {
  return isBox(element) && element.locked === true;
}

/** Sticky note palette, light pastels that stay readable with dark text. */
export const STICKY_COLORS: readonly string[] = [
  '#ffe58a',
  '#ffd6e0',
  '#cde7ff',
  '#d3f8c5',
  '#e9d5ff',
  '#ffe3c2',
];

/** Stroke palette for shapes, arrows and pen (tuned for dark canvas). */
export const INK_COLORS: readonly string[] = [
  '#e8e8e8',
  '#f5c542',
  '#ff8787',
  '#74c0fc',
  '#8ce99a',
  '#d0bfff',
];

/** Returns true for elements with box geometry. */
export function isBox(element: WbElement): element is WbBox {
  return element.type !== 'arrow' && element.type !== 'stroke';
}

/** Bounds of an element in world coordinates, or null for strokes. */
export function elementBounds(
  element: WbElement,
): { x: number; y: number; w: number; h: number } | null {
  if (isBox(element)) return { x: element.x, y: element.y, w: element.w, h: element.h };
  if (element.type === 'arrow') {
    return {
      x: Math.min(element.x1, element.x2),
      y: Math.min(element.y1, element.y2),
      w: Math.abs(element.x2 - element.x1),
      h: Math.abs(element.y2 - element.y1),
    };
  }
  if (!element.points.length) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [x, y] of element.points) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

/** Overall bounds of a board, padded by the caller; null when empty. */
export function boardBounds(
  elements: WbElement[],
): { x: number; y: number; w: number; h: number } | null {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const element of elements) {
    const b = elementBounds(element);
    if (!b) continue;
    minX = Math.min(minX, b.x);
    minY = Math.min(minY, b.y);
    maxX = Math.max(maxX, b.x + b.w);
    maxY = Math.max(maxY, b.y + b.h);
  }
  if (!Number.isFinite(minX)) return null;
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

/**
 * Point where a line from the box center toward the target exits the box.
 * Used to resolve attached arrow endpoints when elements move.
 */
export function boxEdgePoint(
  box: { x: number; y: number; w: number; h: number },
  towardX: number,
  towardY: number,
): [number, number] {
  const cx = box.x + box.w / 2;
  const cy = box.y + box.h / 2;
  const dx = towardX - cx;
  const dy = towardY - cy;
  if (dx === 0 && dy === 0) return [box.x + box.w, cy];
  const scale = Math.min(
    box.w / 2 / Math.max(Math.abs(dx), 1e-9),
    box.h / 2 / Math.max(Math.abs(dy), 1e-9),
    1e9,
  );
  const clamped = Math.min(scale, 1e9);
  return [cx + dx * clamped, cy + dy * clamped];
}

/** Resolves an arrow's endpoints, honoring attachments to box elements. */
export function arrowEndpoints(
  arrow: WbArrow,
  byId: Map<string, WbElement>,
): [[number, number], [number, number]] {
  let [x1, y1] = [arrow.x1, arrow.y1];
  let [x2, y2] = [arrow.x2, arrow.y2];
  const from = arrow.fromId ? byId.get(arrow.fromId) : undefined;
  const to = arrow.toId ? byId.get(arrow.toId) : undefined;
  if (from && isBox(from)) [x1, y1] = boxEdgePoint(from, x2, y2);
  if (to && isBox(to)) [x2, y2] = boxEdgePoint(to, x1, y1);
  return [
    [x1, y1],
    [x2, y2],
  ];
}

/**
 * Quadratic control point for an arrow: the midpoint pushed perpendicular
 * by `bend` × length. Straight arrows return the midpoint.
 */
export function arrowControlPoint(arrow: WbArrow, byId: Map<string, WbElement>): [number, number] {
  const [[x1, y1], [x2, y2]] = arrowEndpoints(arrow, byId);
  const bend = arrow.bend ?? 0;
  if (!bend) return [(x1 + x2) / 2, (y1 + y2) / 2];
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = Math.hypot(dx, dy);
  if (len === 0) return [(x1 + x2) / 2, (y1 + y2) / 2];
  const off = bend * len;
  return [(x1 + x2) / 2 + (-dy / len) * off, (y1 + y2) / 2 + (dx / len) * off];
}

/** Point at parameter t on the arrow's quadratic curve (t=0.5 is the label spot). */
export function arrowPointAt(
  arrow: WbArrow,
  byId: Map<string, WbElement>,
  t: number,
): [number, number] {
  const [[x1, y1], [x2, y2]] = arrowEndpoints(arrow, byId);
  const [cx, cy] = arrowControlPoint(arrow, byId);
  const u = 1 - t;
  return [u * u * x1 + 2 * u * t * cx + t * t * x2, u * u * y1 + 2 * u * t * cy + t * t * y2];
}

/** SVG path data for an arrow shaft (straight or curved). */
export function arrowPathD(arrow: WbArrow, byId: Map<string, WbElement>): string {
  const [[x1, y1], [x2, y2]] = arrowEndpoints(arrow, byId);
  if (!arrow.bend) return `M${x1},${y1} L${x2},${y2}`;
  const [cx, cy] = arrowControlPoint(arrow, byId);
  return `M${x1},${y1} Q${cx},${cy} ${x2},${y2}`;
}

/**
 * Smoothed SVG path through freehand points. Interior points become
 * quadratic control points with segment midpoints as anchors, which
 * removes jitter without simplifying the stroke away.
 */
export function strokePathD(points: ReadonlyArray<readonly [number, number]>): string {
  if (!points.length) return '';
  if (points.length === 1) {
    const [x, y] = points[0];
    return `M${x},${y} L${x},${y}`;
  }
  if (points.length === 2) {
    return `M${points[0][0]},${points[0][1]} L${points[1][0]},${points[1][1]}`;
  }
  let d = `M${points[0][0]},${points[0][1]}`;
  for (let i = 1; i < points.length - 1; i++) {
    const mx = (points[i][0] + points[i + 1][0]) / 2;
    const my = (points[i][1] + points[i + 1][1]) / 2;
    d += ` Q${points[i][0]},${points[i][1]} ${mx},${my}`;
  }
  const last = points[points.length - 1];
  d += ` L${last[0]},${last[1]}`;
  return d;
}

/** Shortest distance from a point to a segment. */
export function pointSegmentDistance(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return Math.hypot(px - ax, py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
  return Math.hypot(px - (ax + dx * t), py - (ay + dy * t));
}

/** Shortest distance from a point to a freehand stroke's polyline. */
export function distanceToStroke(
  points: ReadonlyArray<readonly [number, number]>,
  x: number,
  y: number,
): number {
  if (!points.length) return Infinity;
  if (points.length === 1) return Math.hypot(x - points[0][0], y - points[0][1]);
  let best = Infinity;
  for (let i = 1; i < points.length; i++) {
    best = Math.min(
      best,
      pointSegmentDistance(x, y, points[i - 1][0], points[i - 1][1], points[i][0], points[i][1]),
    );
  }
  return best;
}

/**
 * Shortest distance from a point to an arrow, approximated by its two
 * control segments (exact for straight arrows).
 */
export function distanceToArrow(
  arrow: WbArrow,
  byId: Map<string, WbElement>,
  x: number,
  y: number,
): number {
  const [[x1, y1], [x2, y2]] = arrowEndpoints(arrow, byId);
  const [cx, cy] = arrowControlPoint(arrow, byId);
  return Math.min(
    pointSegmentDistance(x, y, x1, y1, cx, cy),
    pointSegmentDistance(x, y, cx, cy, x2, y2),
  );
}

/**
 * Regenerates the note-body text mirror from board content: sticky and
 * text bodies, shape and frame labels, connector labels, and embed
 * wikilinks (so Obsidian's link graph and backlinks see board links).
 */
export function whiteboardMirrorText(elements: WbElement[]): string {
  const parts: string[] = [];
  for (const element of elements) {
    if (element.type === 'sticky' || element.type === 'text' || element.type === 'frame') {
      const text = element.text.trim();
      if (text) parts.push(text);
    } else if (element.type === 'rect' || element.type === 'ellipse') {
      const text = element.text?.trim() ?? '';
      if (text) parts.push(text);
    } else if (element.type === 'arrow') {
      const text = element.label?.trim() ?? '';
      if (text) parts.push(text);
    } else if (element.type === 'embed') {
      const target = element.path.replace(/[\]]/g, ' ').trim();
      if (target) parts.push(`[[${target}]]`);
    }
  }
  return parts.join('\n\n');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finite(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** Validated optional box style (opacity clamped, lock only when true). */
function boxStyle(entry: Record<string, unknown>): WbBoxStyle {
  const style: WbBoxStyle = {};
  if (typeof entry.opacity === 'number' && Number.isFinite(entry.opacity)) {
    style.opacity = Math.min(1, Math.max(0.05, entry.opacity));
  }
  if (entry.locked === true) style.locked = true;
  return style;
}

/** Validated optional string (undefined unless non-empty after trim check). */
function optText(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** Validates unknown JSON into whiteboard elements, dropping malformed entries. */
export function parseWhiteboardElements(data: unknown): WbElement[] {
  if (!Array.isArray(data)) return [];
  const out: WbElement[] = [];
  for (const entry of data) {
    if (!isRecord(entry) || typeof entry.id !== 'string' || typeof entry.type !== 'string')
      continue;
    const base = { id: entry.id };
    switch (entry.type) {
      case 'sticky':
        out.push({
          ...base,
          ...boxStyle(entry),
          type: 'sticky',
          x: finite(entry.x),
          y: finite(entry.y),
          w: Math.max(40, finite(entry.w, 180)),
          h: Math.max(40, finite(entry.h, 140)),
          text: typeof entry.text === 'string' ? entry.text : '',
          color: typeof entry.color === 'string' ? entry.color : STICKY_COLORS[0],
        });
        break;
      case 'text':
        out.push({
          ...base,
          ...boxStyle(entry),
          type: 'text',
          x: finite(entry.x),
          y: finite(entry.y),
          w: Math.max(40, finite(entry.w, 220)),
          h: Math.max(24, finite(entry.h, 40)),
          text: typeof entry.text === 'string' ? entry.text : '',
          size: Math.max(10, finite(entry.size, 18)),
          color: typeof entry.color === 'string' ? entry.color : INK_COLORS[0],
        });
        break;
      case 'rect':
      case 'ellipse':
        out.push({
          ...base,
          ...boxStyle(entry),
          type: entry.type,
          x: finite(entry.x),
          y: finite(entry.y),
          w: Math.max(8, finite(entry.w, 160)),
          h: Math.max(8, finite(entry.h, 110)),
          stroke: typeof entry.stroke === 'string' ? entry.stroke : INK_COLORS[0],
          fill: typeof entry.fill === 'string' ? entry.fill : null,
          strokeWidth: Math.max(1, finite(entry.strokeWidth, 3)),
          text: typeof entry.text === 'string' ? entry.text : '',
        });
        break;
      case 'arrow': {
        const bend =
          typeof entry.bend === 'number' && Number.isFinite(entry.bend)
            ? Math.min(0.45, Math.max(-0.45, entry.bend))
            : undefined;
        const label = optText(entry.label);
        out.push({
          ...base,
          type: 'arrow',
          x1: finite(entry.x1),
          y1: finite(entry.y1),
          x2: finite(entry.x2),
          y2: finite(entry.y2),
          ...(typeof entry.fromId === 'string' ? { fromId: entry.fromId } : {}),
          ...(typeof entry.toId === 'string' ? { toId: entry.toId } : {}),
          color: typeof entry.color === 'string' ? entry.color : INK_COLORS[0],
          width: Math.max(1, finite(entry.width, 3)),
          ...(bend ? { bend } : {}),
          ...(label ? { label } : {}),
        });
        break;
      }
      case 'stroke': {
        const points = (Array.isArray(entry.points) ? entry.points : []).filter(
          (point): point is [number, number] =>
            Array.isArray(point) &&
            point.length === 2 &&
            typeof point[0] === 'number' &&
            typeof point[1] === 'number' &&
            Number.isFinite(point[0]) &&
            Number.isFinite(point[1]),
        );
        if (points.length >= 2) {
          out.push({
            ...base,
            type: 'stroke',
            points: points,
            color: typeof entry.color === 'string' ? entry.color : INK_COLORS[0],
            width: Math.max(1, finite(entry.width, 3)),
          });
        }
        break;
      }
      case 'image':
        if (typeof entry.path === 'string' && entry.path) {
          out.push({
            ...base,
            ...boxStyle(entry),
            type: 'image',
            x: finite(entry.x),
            y: finite(entry.y),
            w: Math.max(40, finite(entry.w, 240)),
            h: Math.max(40, finite(entry.h, 160)),
            path: entry.path,
            name:
              typeof entry.name === 'string'
                ? entry.name
                : (entry.path.split('/').pop() ?? 'image'),
          });
        }
        break;
      case 'frame':
        out.push({
          ...base,
          ...boxStyle(entry),
          type: 'frame',
          x: finite(entry.x),
          y: finite(entry.y),
          w: Math.max(60, finite(entry.w, 320)),
          h: Math.max(60, finite(entry.h, 220)),
          text: typeof entry.text === 'string' ? entry.text : '',
          color: typeof entry.color === 'string' ? entry.color : INK_COLORS[3],
        });
        break;
      case 'embed':
        if (typeof entry.path === 'string' && entry.path) {
          out.push({
            ...base,
            ...boxStyle(entry),
            type: 'embed',
            x: finite(entry.x),
            y: finite(entry.y),
            w: Math.max(120, finite(entry.w, 240)),
            h: Math.max(56, finite(entry.h, 96)),
            path: entry.path,
            name:
              typeof entry.name === 'string' ? entry.name : (entry.path.split('/').pop() ?? 'file'),
          });
        }
        break;
      default:
        break;
    }
  }
  return out;
}

/** Arrowhead polygon points at (x2,y2) pointing along the given direction. */
export function arrowHeadPoints(x1: number, y1: number, x2: number, y2: number, size = 14): string {
  const angle = Math.atan2(y2 - y1, x2 - x1);
  const spread = 0.42;
  const ax = x2 - size * Math.cos(angle - spread);
  const ay = y2 - size * Math.sin(angle - spread);
  const bx = x2 - size * Math.cos(angle + spread);
  const by = y2 - size * Math.sin(angle + spread);
  return `${x2},${y2} ${ax.toFixed(1)},${ay.toFixed(1)} ${bx.toFixed(1)},${by.toFixed(1)}`;
}

/** Alignment modes for box elements on a whiteboard. */
export type WbAlignMode = 'left' | 'center-x' | 'right' | 'top' | 'middle-y' | 'bottom';

/**
 * Computes new top-left positions aligning the given boxes to a shared
 * edge or center line derived from their combined bounds. Non-box ids
 * are ignored. Returns a map of id to new position for moved boxes.
 */
export function alignBoxIds(
  elements: WbElement[],
  ids: Iterable<string>,
  mode: WbAlignMode,
): Map<string, { x: number; y: number }> {
  const wanted = new Set(ids);
  const boxes = elements.filter((e): e is WbBox => isBox(e) && wanted.has(e.id));
  const out = new Map<string, { x: number; y: number }>();
  if (boxes.length < 2) return out;
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const b of boxes) {
    minX = Math.min(minX, b.x);
    maxX = Math.max(maxX, b.x + b.w);
    minY = Math.min(minY, b.y);
    maxY = Math.max(maxY, b.y + b.h);
  }
  for (const b of boxes) {
    let { x, y } = b;
    if (mode === 'left') x = minX;
    else if (mode === 'right') x = maxX - b.w;
    else if (mode === 'center-x') x = (minX + maxX) / 2 - b.w / 2;
    else if (mode === 'top') y = minY;
    else if (mode === 'bottom') y = maxY - b.h;
    else y = (minY + maxY) / 2 - b.h / 2;
    out.set(b.id, { x, y });
  }
  return out;
}

/**
 * Computes new positions spacing the given boxes evenly along an axis:
 * the first and last centers stay fixed, interiors space equally between
 * them. Fewer than three boxes returns an empty map.
 */
export function distributeBoxIds(
  elements: WbElement[],
  ids: Iterable<string>,
  axis: 'x' | 'y',
): Map<string, { x: number; y: number }> {
  const wanted = new Set(ids);
  const boxes = elements.filter((e): e is WbBox => isBox(e) && wanted.has(e.id));
  const out = new Map<string, { x: number; y: number }>();
  if (boxes.length < 3) return out;
  const center = (b: WbBox): number => (axis === 'x' ? b.x + b.w / 2 : b.y + b.h / 2);
  const sorted = [...boxes].sort((a, b) => center(a) - center(b));
  const first = center(sorted[0]);
  const last = center(sorted[sorted.length - 1]);
  sorted.forEach((box, i) => {
    const target = first + ((last - first) * i) / (sorted.length - 1);
    const delta = target - center(box);
    out.set(box.id, {
      x: axis === 'x' ? box.x + delta : box.x,
      y: axis === 'y' ? box.y + delta : box.y,
    });
  });
  return out;
}

/** Board starter layouts inserted around a center point. */
export type WbTemplateKind = 'brainstorm' | 'flow' | 'kanban' | 'meeting';

/** Display metadata for each template kind (labels used by the picker). */
export const WB_TEMPLATES: ReadonlyArray<{ kind: WbTemplateKind }> = [
  { kind: 'brainstorm' },
  { kind: 'flow' },
  { kind: 'kanban' },
  { kind: 'meeting' },
];

/**
 * Builds template elements centered at (cx, cy) with fresh ids. Arrows
 * in the flow template attach to their boxes by id.
 */
export function templateElements(kind: WbTemplateKind, cx: number, cy: number): WbElement[] {
  const sticky = (x: number, y: number, text: string, color: string): WbSticky => ({
    id: makeId(),
    type: 'sticky',
    x,
    y,
    w: 180,
    h: 140,
    text,
    color,
  });
  const title = (text: string, y: number): WbText => ({
    id: makeId(),
    type: 'text',
    x: cx - 180,
    y,
    w: 360,
    h: 40,
    text,
    size: 28,
    color: INK_COLORS[0],
  });
  if (kind === 'brainstorm') {
    return [
      title(t('wb.template.brainstorm.label'), cy - 200),
      sticky(cx - 200, cy - 130, '', STICKY_COLORS[0]),
      sticky(cx + 20, cy - 130, '', STICKY_COLORS[1]),
      sticky(cx - 200, cy + 30, '', STICKY_COLORS[2]),
      sticky(cx + 20, cy + 30, '', STICKY_COLORS[3]),
    ];
  }
  if (kind === 'flow') {
    const start: WbShape = {
      id: makeId(),
      type: 'ellipse',
      x: cx - 330,
      y: cy - 55,
      w: 170,
      h: 110,
      stroke: INK_COLORS[3],
      fill: null,
      strokeWidth: 3,
      text: t('wb.flowStart'),
    };
    const process: WbShape = {
      id: makeId(),
      type: 'rect',
      x: cx - 85,
      y: cy - 55,
      w: 170,
      h: 110,
      stroke: INK_COLORS[1],
      fill: null,
      strokeWidth: 3,
      text: t('wb.flowProcess'),
    };
    const done: WbShape = {
      id: makeId(),
      type: 'ellipse',
      x: cx + 160,
      y: cy - 55,
      w: 170,
      h: 110,
      stroke: INK_COLORS[4],
      fill: null,
      strokeWidth: 3,
      text: t('common.done'),
    };
    const link = (from: WbShape, to: WbShape): WbArrow => ({
      id: makeId(),
      type: 'arrow',
      x1: from.x + from.w,
      y1: cy,
      x2: to.x,
      y2: cy,
      fromId: from.id,
      toId: to.id,
      color: INK_COLORS[0],
      width: 3,
    });
    return [start, process, done, link(start, process), link(process, done)];
  }
  if (kind === 'kanban') {
    const cols: WbElement[] = [];
    const labels = [t('wb.kanbanTodo'), t('wb.kanbanDoing'), t('wb.kanbanDone')];
    labels.forEach((label, i) => {
      const fx = cx - 330 + i * 230;
      cols.push({
        id: makeId(),
        type: 'frame',
        x: fx,
        y: cy - 170,
        w: 210,
        h: 340,
        text: label,
        color: INK_COLORS[3],
      });
      cols.push(sticky(fx + 15, cy - 120, '', STICKY_COLORS[i % STICKY_COLORS.length]));
      cols.push(sticky(fx + 15, cy + 40, '', STICKY_COLORS[(i + 2) % STICKY_COLORS.length]));
    });
    return cols;
  }
  return [
    title(t('wb.template.meeting.label'), cy - 210),
    {
      id: makeId(),
      type: 'frame',
      x: cx - 330,
      y: cy - 150,
      w: 320,
      h: 300,
      text: t('wb.meetingAgenda'),
      color: INK_COLORS[3],
    },
    sticky(cx - 310, cy - 100, 'Topic 1', STICKY_COLORS[0]),
    sticky(cx - 310, cy + 60, 'Topic 2', STICKY_COLORS[2]),
    {
      id: makeId(),
      type: 'frame',
      x: cx + 10,
      y: cy - 150,
      w: 320,
      h: 300,
      text: t('wb.meetingNotes'),
      color: INK_COLORS[1],
    },
  ];
}

/** Uniform-grid spatial index over element bounds for hit testing. */
export interface SpatialIndex {
  cell: number;
  cells: Map<string, string[]>;
  bounds: Map<string, { x: number; y: number; w: number; h: number }>;
}

/** Builds a spatial index; strokes and arrows index by their bounds. */
export function buildSpatialIndex(elements: WbElement[], cell = 256): SpatialIndex {
  const index: SpatialIndex = { cell, cells: new Map(), bounds: new Map() };
  for (const element of elements) {
    const b = elementBounds(element);
    if (!b) continue;
    index.bounds.set(element.id, b);
    const cx0 = Math.floor(b.x / cell);
    const cx1 = Math.floor((b.x + b.w) / cell);
    const cy0 = Math.floor(b.y / cell);
    const cy1 = Math.floor((b.y + b.h) / cell);
    for (let cx = cx0; cx <= cx1; cx++) {
      for (let cy = cy0; cy <= cy1; cy++) {
        const key = `${cx},${cy}`;
        const list = index.cells.get(key);
        if (list) list.push(element.id);
        else index.cells.set(key, [element.id]);
      }
    }
  }
  return index;
}

/** Ids whose indexed bounds intersect the query rectangle, deduplicated. */
export function querySpatialBounds(
  index: SpatialIndex,
  q: { x: number; y: number; w: number; h: number },
): string[] {
  const cx0 = Math.floor(q.x / index.cell);
  const cx1 = Math.floor((q.x + q.w) / index.cell);
  const cy0 = Math.floor(q.y / index.cell);
  const cy1 = Math.floor((q.y + q.h) / index.cell);
  const seen = new Set<string>();
  const out: string[] = [];
  for (let cx = cx0; cx <= cx1; cx++) {
    for (let cy = cy0; cy <= cy1; cy++) {
      for (const id of index.cells.get(`${cx},${cy}`) ?? []) {
        if (seen.has(id)) continue;
        seen.add(id);
        const b = index.bounds.get(id);
        if (!b) continue;
        if (b.x + b.w >= q.x && b.x <= q.x + q.w && b.y + b.h >= q.y && b.y <= q.y + q.h) {
          out.push(id);
        }
      }
    }
  }
  return out;
}

/** One node in Obsidian Canvas (.canvas) JSON. */
export interface ObsidianCanvasNode {
  id: string;
  type: string;
  x: number;
  y: number;
  width: number;
  height: number;
  text?: string;
  file?: string;
  label?: string;
}

/** One edge in Obsidian Canvas (.canvas) JSON. */
export interface ObsidianCanvasEdge {
  id: string;
  fromNode: string;
  toNode: string;
  fromSide?: string;
  toSide?: string;
  label?: string;
}

/** The subset of Obsidian Canvas JSON this plugin reads and writes. */
export interface ObsidianCanvasData {
  nodes: ObsidianCanvasNode[];
  edges: ObsidianCanvasEdge[];
}

/** Side of a box an attached arrow endpoint exits toward the other box. */
function canvasSide(
  box: { x: number; y: number; w: number; h: number },
  towardX: number,
  towardY: number,
): string {
  const [ex, ey] = boxEdgePoint(box, towardX, towardY);
  const dx = Math.abs(ex - (box.x + box.w / 2));
  const dy = Math.abs(ey - (box.y + box.h / 2));
  if (dx >= dy) return ex >= box.x + box.w / 2 ? 'right' : 'left';
  return ey >= box.y + box.h / 2 ? 'bottom' : 'top';
}

/**
 * Converts board elements to Obsidian Canvas JSON. Stickies, texts, and
 * shapes become text nodes; frames become groups; images and embeds
 * become file nodes. Only arrows attached at both ends become edges,
 * because canvas edges connect nodes.
 */
export function elementsToCanvas(elements: WbElement[]): ObsidianCanvasData {
  const nodes: ObsidianCanvasNode[] = [];
  const nodeIds = new Set<string>();
  for (const element of elements) {
    if (element.type === 'arrow' || element.type === 'stroke') continue;
    nodeIds.add(element.id);
    if (element.type === 'frame') {
      nodes.push({
        id: element.id,
        type: 'group',
        x: element.x,
        y: element.y,
        width: element.w,
        height: element.h,
        label: element.text,
      });
    } else if (element.type === 'image' || element.type === 'embed') {
      nodes.push({
        id: element.id,
        type: 'file',
        x: element.x,
        y: element.y,
        width: element.w,
        height: element.h,
        file: element.path,
      });
    } else if (element.type === 'rect' || element.type === 'ellipse') {
      nodes.push({
        id: element.id,
        type: 'text',
        x: element.x,
        y: element.y,
        width: element.w,
        height: element.h,
        text: element.text ?? '',
      });
    } else {
      nodes.push({
        id: element.id,
        type: 'text',
        x: element.x,
        y: element.y,
        width: element.w,
        height: element.h,
        text: element.text,
      });
    }
  }
  const byId = new Map(elements.map((e) => [e.id, e]));
  const edges: ObsidianCanvasEdge[] = [];
  for (const element of elements) {
    if (element.type !== 'arrow' || !element.fromId || !element.toId) continue;
    if (!nodeIds.has(element.fromId) || !nodeIds.has(element.toId)) continue;
    const from = byId.get(element.fromId);
    const to = byId.get(element.toId);
    if (!from || !to || !isBox(from) || !isBox(to)) continue;
    edges.push({
      id: element.id,
      fromNode: element.fromId,
      toNode: element.toId,
      fromSide: canvasSide(from, to.x + to.w / 2, to.y + to.h / 2),
      toSide: canvasSide(to, from.x + from.w / 2, from.y + from.h / 2),
      ...(element.label ? { label: element.label } : {}),
    });
  }
  return { nodes, edges };
}

/** Obsidian canvas preset color ids mapped to closest sticky hexes. */
const CANVAS_COLORS: Record<string, string> = {
  '1': '#ffd6d6',
  '2': '#ffe3c2',
  '3': '#ffe58a',
  '4': '#d3f8c5',
  '5': '#cde7ff',
  '6': '#e9d5ff',
};

/**
 * Converts parsed Obsidian Canvas JSON into board elements. Text nodes
 * become stickies (or free text when short), groups become frames, and
 * file nodes become images or embeds by extension. Malformed entries
 * are dropped, matching parseWhiteboardElements.
 */
export function canvasToElements(data: unknown): WbElement[] {
  if (!isRecord(data)) return [];
  const rawNodes = Array.isArray(data.nodes) ? data.nodes : [];
  const rawEdges = Array.isArray(data.edges) ? data.edges : [];
  const out: WbElement[] = [];
  const nodeById = new Map<string, Record<string, unknown>>();
  for (const raw of rawNodes) {
    if (!isRecord(raw) || typeof raw.id !== 'string') continue;
    nodeById.set(raw.id, raw);
    const x = finite(raw.x);
    const y = finite(raw.y);
    const w = Math.max(16, finite(raw.width, 200));
    const h = Math.max(16, finite(raw.height, 120));
    const color =
      typeof raw.color === 'string'
        ? (CANVAS_COLORS[raw.color] ?? STICKY_COLORS[0])
        : STICKY_COLORS[0];
    if (raw.type === 'text') {
      const text = typeof raw.text === 'string' ? raw.text : '';
      if (h >= 90 && w >= 140) {
        out.push({ id: raw.id, type: 'sticky', x, y, w, h, text, color });
      } else {
        out.push({
          id: raw.id,
          type: 'text',
          x,
          y,
          w: Math.max(40, w),
          h: Math.max(24, h),
          text,
          size: 18,
          color: INK_COLORS[0],
        });
      }
    } else if (raw.type === 'group') {
      out.push({
        id: raw.id,
        type: 'frame',
        x,
        y,
        w,
        h,
        text: typeof raw.label === 'string' ? raw.label : '',
        color: INK_COLORS[3],
      });
    } else if (raw.type === 'file' && typeof raw.file === 'string' && raw.file) {
      const name = raw.file.split('/').pop() ?? raw.file;
      if (/\.(png|jpe?g|gif|webp|svg|avif)$/i.test(raw.file)) {
        out.push({
          id: raw.id,
          type: 'image',
          x,
          y,
          w: Math.max(40, w),
          h: Math.max(40, h),
          path: raw.file,
          name,
        });
      } else {
        out.push({
          id: raw.id,
          type: 'embed',
          x,
          y,
          w: Math.max(120, w),
          h: Math.max(56, h),
          path: raw.file,
          name,
        });
      }
    }
  }
  const centers = new Map<string, [number, number]>();
  for (const [id, raw] of nodeById) {
    centers.set(id, [
      finite(raw.x) + Math.max(16, finite(raw.width, 200)) / 2,
      finite(raw.y) + Math.max(16, finite(raw.height, 120)) / 2,
    ]);
  }
  for (const raw of rawEdges) {
    if (!isRecord(raw) || typeof raw.id !== 'string') continue;
    if (typeof raw.fromNode !== 'string' || typeof raw.toNode !== 'string') continue;
    const from = centers.get(raw.fromNode);
    const to = centers.get(raw.toNode);
    if (!from || !to) continue;
    if (!out.some((e) => e.id === raw.fromNode) || !out.some((e) => e.id === raw.toNode)) continue;
    out.push({
      id: raw.id,
      type: 'arrow',
      x1: from[0],
      y1: from[1],
      x2: to[0],
      y2: to[1],
      fromId: raw.fromNode,
      toId: raw.toNode,
      color: INK_COLORS[0],
      width: 3,
      ...(optText(raw.label) ? { label: optText(raw.label) } : {}),
    });
  }
  return out;
}

/**
 * Shared SVG body for board previews and exports. Images render as
 * placeholders in thumbnails and as <image> references in exports.
 */
function boardSvgInner(elements: WbElement[], forExport: boolean): string {
  const byId = new Map(elements.map((e) => [e.id, e]));
  const parts: string[] = [];
  const opacityAttr = (element: WbElement): string =>
    elementOpacity(element) < 1 ? ` opacity="${elementOpacity(element)}"` : '';
  for (const element of elements) {
    switch (element.type) {
      case 'frame':
        parts.push(
          `<g${opacityAttr(element)}>` +
            `<rect x="${element.x}" y="${element.y}" width="${element.w}" height="${element.h}" ` +
            `rx="12" fill="none" stroke="${escapeHtml(element.color)}" stroke-width="2" ` +
            `stroke-dasharray="10 7"/>` +
            (element.text
              ? `<text x="${element.x + 12}" y="${element.y + 24}" font-size="16" ` +
                `font-weight="600" fill="${escapeHtml(element.color)}">` +
                `${escapeHtml(element.text.slice(0, 40))}</text>`
              : '') +
            `</g>`,
        );
        break;
      case 'rect':
        parts.push(
          `<g${opacityAttr(element)}>` +
            `<rect x="${element.x}" y="${element.y}" width="${element.w}" height="${element.h}" ` +
            `rx="6" fill="${element.fill ? escapeHtml(element.fill) : 'none'}" ` +
            `stroke="${escapeHtml(element.stroke)}" stroke-width="${element.strokeWidth}"/>` +
            (element.text
              ? `<text x="${element.x + element.w / 2}" y="${element.y + element.h / 2 + 6}" ` +
                `font-size="16" fill="#e8e8e8" ` +
                `text-anchor="middle">${escapeHtml(element.text.slice(0, 32))}</text>`
              : '') +
            `</g>`,
        );
        break;
      case 'ellipse':
        parts.push(
          `<g${opacityAttr(element)}>` +
            `<ellipse cx="${element.x + element.w / 2}" cy="${element.y + element.h / 2}" ` +
            `rx="${element.w / 2}" ry="${element.h / 2}" ` +
            `fill="${element.fill ? escapeHtml(element.fill) : 'none'}" ` +
            `stroke="${escapeHtml(element.stroke)}" stroke-width="${element.strokeWidth}"/>` +
            (element.text
              ? `<text x="${element.x + element.w / 2}" y="${element.y + element.h / 2 + 6}" ` +
                `font-size="16" fill="#e8e8e8" ` +
                `text-anchor="middle">${escapeHtml(element.text.slice(0, 32))}</text>`
              : '') +
            `</g>`,
        );
        break;
      case 'sticky': {
        parts.push(
          `<g${opacityAttr(element)}>` +
            `<rect x="${element.x}" y="${element.y}" width="${element.w}" height="${element.h}" ` +
            `rx="8" fill="${escapeHtml(element.color)}"/>`,
        );
        const lines = element.text.split('\n').slice(0, 5);
        lines.forEach((line, i) => {
          parts.push(
            `<text x="${element.x + 12}" y="${element.y + 26 + i * 18}" font-size="15" ` +
              `fill="#3a3428">${escapeHtml(line.slice(0, 28))}</text>`,
          );
        });
        parts.push('</g>');
        break;
      }
      case 'text': {
        parts.push(`<g${opacityAttr(element)}>`);
        const lines = element.text.split('\n').slice(0, 4);
        lines.forEach((line, i) => {
          parts.push(
            `<text x="${element.x}" y="${element.y + element.size + i * (element.size + 6)}" ` +
              `font-size="${element.size}" ` +
              `fill="${escapeHtml(element.color)}">${escapeHtml(line.slice(0, 40))}</text>`,
          );
        });
        parts.push('</g>');
        break;
      }
      case 'arrow': {
        const [[_x1, _y1], [x2, y2]] = arrowEndpoints(element, byId);
        const [tcx, tcy] = arrowControlPoint(element, byId);
        let out =
          `<path d="${arrowPathD(element, byId)}" fill="none" ` +
          `stroke="${escapeHtml(element.color)}" ` +
          `stroke-width="${element.width}" stroke-linecap="round"/>` +
          `<polygon points="${arrowHeadPoints(tcx, tcy, x2, y2, 16)}" ` +
          `fill="${escapeHtml(element.color)}"/>`;
        if (element.label) {
          const [lx, ly] = arrowPointAt(element, byId, 0.5);
          out +=
            `<text x="${lx}" y="${ly - 8}" font-size="14" ` +
            `fill="${escapeHtml(element.color)}" ` +
            `text-anchor="middle">${escapeHtml(element.label.slice(0, 40))}</text>`;
        }
        parts.push(out);
        break;
      }
      case 'stroke':
        parts.push(
          `<path d="${strokePathD(element.points)}" fill="none" ` +
            `stroke="${escapeHtml(element.color)}" stroke-width="${element.width}" ` +
            `stroke-linecap="round" stroke-linejoin="round"/>`,
        );
        break;
      case 'image':
        if (forExport) {
          parts.push(
            `<g${opacityAttr(element)}><image href="${escapeHtml(element.path)}" ` +
              `x="${element.x}" ` +
              `y="${element.y}" width="${element.w}" height="${element.h}" ` +
              `preserveAspectRatio="xMidYMid slice"/></g>`,
          );
        } else {
          parts.push(
            `<g${opacityAttr(element)}>` +
              `<rect x="${element.x}" y="${element.y}" width="${element.w}" ` +
              `height="${element.h}" ` +
              `rx="8" fill="#2c2c30" stroke="#8a8a92" stroke-width="3"/>` +
              `<text x="${element.x + element.w / 2}" y="${element.y + element.h / 2 + 5}" ` +
              `font-size="16" fill="#bdbdc4" ` +
              `text-anchor="middle">${escapeHtml(element.name.slice(0, 24))}</text>` +
              `</g>`,
          );
        }
        break;
      case 'embed':
        parts.push(
          `<g${opacityAttr(element)}>` +
            `<rect x="${element.x}" y="${element.y}" width="${element.w}" height="${element.h}" ` +
            `rx="10" fill="#26262c" stroke="#8a8a92" stroke-width="2"/>` +
            `<text x="${element.x + element.w / 2}" y="${element.y + element.h / 2 - 2}" ` +
            `font-size="16" fill="#e8e8e8" ` +
            `text-anchor="middle">${escapeHtml(element.name.slice(0, 28))}</text>` +
            `<text x="${element.x + element.w / 2}" y="${element.y + element.h / 2 + 20}" ` +
            `font-size="12" fill="#9a9aa2" ` +
            `text-anchor="middle">${escapeHtml(element.path.slice(0, 36))}</text>` +
            `</g>`,
        );
        break;
    }
  }
  return parts.join('');
}

/**
 * Builds a small SVG thumbnail of the board for card previews. Returns an
 * empty string for an empty board (the card then shows its placeholder).
 */
export function whiteboardThumbnailSvg(elements: WbElement[]): string {
  const bounds = boardBounds(elements);
  if (!bounds) return '';
  const pad = 26;
  const vx = bounds.x - pad;
  const vy = bounds.y - pad;
  const vw = Math.max(40, bounds.w + pad * 2);
  const vh = Math.max(40, bounds.h + pad * 2);
  return (
    `<svg viewBox="${vx} ${vy} ${vw} ${vh}" preserveAspectRatio="xMidYMid slice" ` +
    `aria-hidden="true">${boardSvgInner(elements, false)}</svg>`
  );
}

/**
 * Builds a standalone SVG document for export (dark background, explicit
 * size, image references). Returns an empty string for an empty board.
 */
export function whiteboardExportSvg(elements: WbElement[]): string {
  const bounds = boardBounds(elements);
  if (!bounds) return '';
  const pad = 40;
  const vx = bounds.x - pad;
  const vy = bounds.y - pad;
  const vw = Math.max(40, bounds.w + pad * 2);
  const vh = Math.max(40, bounds.h + pad * 2);
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vx} ${vy} ${vw} ${vh}" ` +
    `width="${Math.round(vw)}" height="${Math.round(vh)}">` +
    `<rect x="${vx}" y="${vy}" width="${vw}" height="${vh}" fill="#202024"/>` +
    boardSvgInner(elements, true) +
    `</svg>`
  );
}
