import type { BrushMask, DatasetClassSpec, SegPolygon, YoloBox } from '../../api/types';

export interface StatusMeta {
  label: string;
  dot: string;
  bg: string;
  text: string;
}

export const STATUS_META: Record<string, StatusMeta> = {
  pending: { label: '未标注', dot: 'var(--text-3)', bg: 'var(--surface-2)', text: 'var(--text-2)' },
  annotating: { label: '标注中', dot: 'var(--warning)', bg: 'var(--warn-soft)', text: 'var(--warn)' },
  ai_draft: { label: 'AI 预标注', dot: 'var(--blue-400)', bg: 'var(--accent-soft)', text: 'var(--accent-text)' },
  in_review: { label: '待审核', dot: 'var(--blue-500)', bg: 'var(--accent-soft)', text: 'var(--accent-text)' },
  approved: { label: '已通过', dot: 'var(--success)', bg: 'var(--ok-soft)', text: 'var(--ok)' },
  rejected: { label: '需修改', dot: 'var(--danger)', bg: 'var(--danger-soft)', text: 'var(--danger-text)' },
};

export function getStatusMeta(status: string | undefined): StatusMeta {
  return (status && STATUS_META[status]) || { label: '未知状态', dot: 'var(--text-3)', bg: 'var(--surface-2)', text: 'var(--text-2)' };
}

export const SOURCE_LABEL: Record<string, string> = {
  human: '人工标注',
  ai_mcp: 'AI 预标注',
  rollback: '历史回滚',
};

export function getSourceLabel(source: string | undefined): string {
  return (source && SOURCE_LABEL[source]) || source || '人工标注';
}

export interface ClassColorStyle {
  stroke: string;
  fill: string;
  fillActive: string;
  tagBg: string;
}

const PALETTE: ClassColorStyle[] = [
  { stroke: '#3B82F6', fill: 'rgba(59, 130, 246, 0.12)', fillActive: 'rgba(59, 130, 246, 0.24)', tagBg: '#3B82F6' },
  { stroke: '#15803D', fill: 'rgba(21, 128, 61, 0.10)', fillActive: 'rgba(21, 128, 61, 0.22)', tagBg: '#15803D' },
  { stroke: '#D97706', fill: 'rgba(217, 119, 6, 0.10)', fillActive: 'rgba(217, 119, 6, 0.22)', tagBg: '#D97706' },
  { stroke: '#9333EA', fill: 'rgba(147, 51, 234, 0.10)', fillActive: 'rgba(147, 51, 234, 0.22)', tagBg: '#9333EA' },
  { stroke: '#DC2626', fill: 'rgba(220, 38, 38, 0.10)', fillActive: 'rgba(220, 38, 38, 0.22)', tagBg: '#DC2626' },
  { stroke: '#0891B2', fill: 'rgba(8, 145, 178, 0.10)', fillActive: 'rgba(8, 145, 178, 0.22)', tagBg: '#0891B2' },
  { stroke: '#EA580C', fill: 'rgba(234, 88, 12, 0.10)', fillActive: 'rgba(234, 88, 12, 0.22)', tagBg: '#EA580C' },
  { stroke: '#4F46E5', fill: 'rgba(79, 70, 229, 0.10)', fillActive: 'rgba(79, 70, 229, 0.22)', tagBg: '#4F46E5' },
];

function clampChannel(v: number, fallback: number): number {
  if (!Number.isFinite(v)) return fallback;
  return Math.max(0, Math.min(255, Math.round(v)));
}

/** Dataset class RGBA (0..255) -> canvas/list styles, with palette fallback. */
export function getClassColor(clsId: number, classes?: readonly DatasetClassSpec[]): ClassColorStyle {
  const spec = classes?.find((c) => c.id === clsId);
  if (spec && Array.isArray(spec.color) && spec.color.length >= 3) {
    const r = clampChannel(spec.color[0], 59);
    const g = clampChannel(spec.color[1], 130);
    const b = clampChannel(spec.color[2], 246);
    const rawAlpha = spec.color[3];
    const alphaNorm =
      typeof rawAlpha === 'number' && Number.isFinite(rawAlpha)
        ? rawAlpha > 1
          ? rawAlpha / 255
          : rawAlpha
        : 0.63;
    const alpha = Math.max(0, Math.min(1, alphaNorm));
    const rgb = `${r}, ${g}, ${b}`;
    const fillA = Math.min(0.32, Math.max(0.1, alpha * 0.35));
    const activeA = Math.min(0.5, Math.max(0.2, fillA * 1.8));
    return {
      stroke: `rgb(${rgb})`,
      fill: `rgba(${rgb}, ${fillA})`,
      fillActive: `rgba(${rgb}, ${activeA})`,
      tagBg: `rgb(${rgb})`,
    };
  }
  const idx = Math.abs(Math.trunc(clsId)) % PALETTE.length;
  return PALETTE[idx];
}

/** Solid RGB tuple for offscreen brush canvases; mirrors getClassColor's dataset colors. */
export function getClassColorRgb(
  clsId: number,
  classes?: readonly DatasetClassSpec[],
): [number, number, number] {
  const spec = classes?.find((c) => c.id === clsId);
  if (spec && Array.isArray(spec.color) && spec.color.length >= 3) {
    return [
      clampChannel(spec.color[0], 59),
      clampChannel(spec.color[1], 130),
      clampChannel(spec.color[2], 246),
    ];
  }
  const idx = Math.abs(Math.trunc(clsId)) % PALETTE.length;
  const hex = PALETTE[idx].tagBg.replace('#', '');
  return [
    parseInt(hex.slice(0, 2), 16),
    parseInt(hex.slice(2, 4), 16),
    parseInt(hex.slice(4, 6), 16),
  ];
}

export interface CanvasTransform {
  ox: number;
  oy: number;
  drawW: number;
  drawH: number;
}

export type HandleKind = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w';

export const HANDLE_CURSOR: Record<HandleKind, string> = {
  nw: 'nwse-resize',
  se: 'nwse-resize',
  ne: 'nesw-resize',
  sw: 'nesw-resize',
  n: 'ns-resize',
  s: 'ns-resize',
  e: 'ew-resize',
  w: 'ew-resize',
};

export function getBoxHandles(
  box: YoloBox,
  tf: CanvasTransform,
): Array<{ kind: HandleKind; sx: number; sy: number }> {
  const x1 = tf.ox + (box.cx - box.w / 2) * tf.drawW;
  const y1 = tf.oy + (box.cy - box.h / 2) * tf.drawH;
  const x2 = tf.ox + (box.cx + box.w / 2) * tf.drawW;
  const y2 = tf.oy + (box.cy + box.h / 2) * tf.drawH;
  const xm = (x1 + x2) / 2;
  const ym = (y1 + y2) / 2;
  return [
    { kind: 'nw', sx: x1, sy: y1 },
    { kind: 'n', sx: xm, sy: y1 },
    { kind: 'ne', sx: x2, sy: y1 },
    { kind: 'e', sx: x2, sy: ym },
    { kind: 'se', sx: x2, sy: y2 },
    { kind: 's', sx: xm, sy: y2 },
    { kind: 'sw', sx: x1, sy: y2 },
    { kind: 'w', sx: x1, sy: ym },
  ];
}

export function hitTestBoxHandle(
  box: YoloBox,
  localX: number,
  localY: number,
  tf: CanvasTransform,
  tolerancePx = 8,
): HandleKind | null {
  for (const h of getBoxHandles(box, tf)) {
    if (Math.abs(localX - h.sx) <= tolerancePx && Math.abs(localY - h.sy) <= tolerancePx) {
      return h.kind;
    }
  }
  return null;
}

export function hitTestBoxBody(boxes: YoloBox[], hiddenSet: Set<number>, normPt: [number, number]): number {
  let bestIdx = -1;
  let bestArea = Infinity;
  for (let i = 0; i < boxes.length; i++) {
    if (hiddenSet.has(i)) continue;
    const b = boxes[i];
    const x1 = b.cx - b.w / 2;
    const x2 = b.cx + b.w / 2;
    const y1 = b.cy - b.h / 2;
    const y2 = b.cy + b.h / 2;
    if (normPt[0] >= x1 && normPt[0] <= x2 && normPt[1] >= y1 && normPt[1] <= y2) {
      const area = b.w * b.h;
      if (area <= bestArea) {
        bestArea = area;
        bestIdx = i;
      }
    }
  }
  return bestIdx;
}

export function applyBoxResize(orig: YoloBox, handle: HandleKind, normPt: [number, number]): YoloBox {
  const minSize = 0.005;
  let x1 = orig.cx - orig.w / 2;
  let x2 = orig.cx + orig.w / 2;
  let y1 = orig.cy - orig.h / 2;
  let y2 = orig.cy + orig.h / 2;

  const px = Math.max(0, Math.min(1, normPt[0]));
  const py = Math.max(0, Math.min(1, normPt[1]));

  if (handle.includes('w')) x1 = Math.min(px, x2 - minSize);
  if (handle.includes('e')) x2 = Math.max(px, x1 + minSize);
  if (handle.includes('n')) y1 = Math.min(py, y2 - minSize);
  if (handle.includes('s')) y2 = Math.max(py, y1 + minSize);

  const w = Math.max(minSize, Math.min(1, x2 - x1));
  const h = Math.max(minSize, Math.min(1, y2 - y1));
  return {
    ...orig,
    cx: (x1 + x2) / 2,
    cy: (y1 + y2) / 2,
    w,
    h,
  };
}

export function hitTestPolyVertex(
  poly: SegPolygon,
  localX: number,
  localY: number,
  tf: CanvasTransform,
  tolerancePx = 9,
): number {
  for (let i = 0; i < poly.points.length; i++) {
    const [px, py] = poly.points[i];
    const sx = tf.ox + px * tf.drawW;
    const sy = tf.oy + py * tf.drawH;
    if (Math.hypot(localX - sx, localY - sy) <= tolerancePx) {
      return i;
    }
  }
  return -1;
}

export function pointInPolygon(pt: [number, number], points: Array<[number, number]>): boolean {
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const xi = points[i][0];
    const yi = points[i][1];
    const xj = points[j][0];
    const yj = points[j][1];
    const intersect = yi > pt[1] !== yj > pt[1] && pt[0] < ((xj - xi) * (pt[1] - yi)) / (yj - yi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

/** Closest point on segment AB to P (normalized coordinates), used by polygon edge editing. */
export function projectPointToSegment(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): { t: number; x: number; y: number; dist: number } {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 > 1e-12 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2)) : 0;
  const x = ax + dx * t;
  const y = ay + dy * t;
  return { t, x, y, dist: Math.hypot(px - x, py - y) };
}

export interface PolygonEdgeHit {
  segIdx: number;
  point: [number, number];
  t: number;
}

/** Hit-test the nearest visible polygon edge in screen pixels; returns the projected anchor. */
export function hitTestPolygonEdge(
  poly: SegPolygon,
  localX: number,
  localY: number,
  tf: CanvasTransform,
  tolerancePx = 8,
): PolygonEdgeHit | null {
  const n = poly.points.length;
  if (n < 3) return null;
  let best: (PolygonEdgeHit & { distPx: number }) | null = null;
  for (let i = 0; i < n; i++) {
    const a = poly.points[i];
    const b = poly.points[(i + 1) % n];
    const ax = tf.ox + a[0] * tf.drawW;
    const ay = tf.oy + a[1] * tf.drawH;
    const bx = tf.ox + b[0] * tf.drawW;
    const by = tf.oy + b[1] * tf.drawH;
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const t = len2 > 1e-9 ? Math.max(0, Math.min(1, ((localX - ax) * dx + (localY - ay) * dy) / len2)) : 0;
    const projX = ax + dx * t;
    const projY = ay + dy * t;
    const distPx = Math.hypot(localX - projX, localY - projY);
    if (distPx <= tolerancePx && (!best || distPx < best.distPx)) {
      best = {
        segIdx: i,
        t,
        point: [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t],
        distPx,
      };
    }
  }
  return best ? { segIdx: best.segIdx, point: best.point, t: best.t } : null;
}

export const MIN_POLYGON_VERTEX_DISTANCE = 1e-4;

/**
 * Insert a vertex into the polygon edge `segIdx` at `point`, preserving the polygon id.
 * Rejects out-of-range segments/points, zero-length inserts and near-duplicate vertices.
 */
export function insertPolygonVertexAt(
  poly: SegPolygon,
  segIdx: number,
  point: [number, number],
  minDistance = MIN_POLYGON_VERTEX_DISTANCE,
): SegPolygon | null {
  const n = poly.points.length;
  if (!Number.isInteger(segIdx) || segIdx < 0 || segIdx >= n) return null;
  const [px, py] = point;
  if (!Number.isFinite(px) || !Number.isFinite(py)) return null;
  if (px < 0 || px > 1 || py < 0 || py > 1) return null;
  const a = poly.points[segIdx];
  const b = poly.points[(segIdx + 1) % n];
  if (
    Math.hypot(px - a[0], py - a[1]) < minDistance ||
    Math.hypot(px - b[0], py - b[1]) < minDistance
  ) {
    return null;
  }
  // Guard against a degenerate/zero-length source edge producing an overlapping vertex.
  if (Math.hypot(b[0] - a[0], b[1] - a[1]) < minDistance) return null;
  const nextPoints = poly.points.map(([x, y]) => [x, y] as [number, number]);
  nextPoints.splice(segIdx + 1, 0, [px, py]);
  return { ...poly, points: nextPoints };
}

/** Delete one vertex, enforcing the minimum-3-point polygon invariant. */
export function deletePolygonVertexAt(poly: SegPolygon, ptIdx: number): SegPolygon | null {
  if (!Number.isInteger(ptIdx) || ptIdx < 0 || ptIdx >= poly.points.length) return null;
  if (poly.points.length <= 3) return null;
  const nextPoints = poly.points
    .filter((_, i) => i !== ptIdx)
    .map(([x, y]) => [x, y] as [number, number]);
  return { ...poly, points: nextPoints };
}

export function hitTestPolygonBody(polygons: SegPolygon[], hiddenSet: Set<number>, normPt: [number, number]): number {
  for (let i = polygons.length - 1; i >= 0; i--) {
    if (hiddenSet.has(i)) continue;
    if (polygons[i].points.length >= 3 && pointInPolygon(normPt, polygons[i].points)) {
      return i;
    }
  }
  return -1;
}

export function boxIoU(a: YoloBox, b: YoloBox): number {
  const ax1 = a.cx - a.w / 2;
  const ay1 = a.cy - a.h / 2;
  const ax2 = a.cx + a.w / 2;
  const ay2 = a.cy + a.h / 2;
  const bx1 = b.cx - b.w / 2;
  const by1 = b.cy - b.h / 2;
  const bx2 = b.cx + b.w / 2;
  const by2 = b.cy + b.h / 2;
  const iw = Math.max(0, Math.min(ax2, bx2) - Math.max(ax1, bx1));
  const ih = Math.max(0, Math.min(ay2, by2) - Math.max(ay1, by1));
  const inter = iw * ih;
  if (inter <= 0) return 0;
  const union = a.w * a.h + b.w * b.h - inter;
  return union > 0 ? inter / union : 0;
}

export function mergeBoxes(serverBoxes: YoloBox[], localBoxes: YoloBox[]): YoloBox[] {
  const merged = serverBoxes.map((b) => ({ ...b }));
  for (const lb of localBoxes) {
    const dup = merged.some((sb) => sb.cls === lb.cls && boxIoU(sb, lb) >= 0.92);
    if (!dup) merged.push({ ...lb });
  }
  return merged;
}

function samePolygon(a: SegPolygon, b: SegPolygon): boolean {
  if (a.id && b.id && a.id === b.id) return true;
  if (a.cls !== b.cls || a.points.length !== b.points.length) return false;
  return a.points.every(([ax, ay], i) => Math.hypot(ax - b.points[i][0], ay - b.points[i][1]) < 0.015);
}

function samePolygonContent(a: SegPolygon, b: SegPolygon): boolean {
  if (a.cls !== b.cls || a.conf !== b.conf || a.points.length !== b.points.length) return false;
  return a.points.every(([ax, ay], i) => ax === b.points[i][0] && ay === b.points[i][1]);
}

/**
 * Merge server and local polygons deterministically:
 *  - Same stable id: identical content dedupes (server clone kept); differing content is a local
 *    edit and replaces the matching server entry in place, preserving server order and additions.
 *  - No matching id: geometry-equal duplicates are skipped (existing tolerance dedupe), otherwise
 *    local-only regions are appended. Duplicate server ids keep the first occurrence so the result
 *    never emits repeated ids.
 */
export function mergePolygons(serverPolys: SegPolygon[], localPolys: SegPolygon[]): SegPolygon[] {
  const clonePoly = (p: SegPolygon): SegPolygon => ({
    ...p,
    points: p.points.map(([x, y]) => [x, y] as [number, number]),
  });
  const merged: SegPolygon[] = [];
  const idToIndex = new Map<string, number>();
  for (const sp of serverPolys) {
    if (sp.id && idToIndex.has(sp.id)) continue;
    const copy = clonePoly(sp);
    if (copy.id) idToIndex.set(copy.id, merged.length);
    merged.push(copy);
  }
  for (const lp of localPolys) {
    if (lp.id) {
      const existingIdx = idToIndex.get(lp.id);
      if (existingIdx !== undefined) {
        if (!samePolygonContent(merged[existingIdx], lp)) {
          merged[existingIdx] = clonePoly(lp);
        }
        continue;
      }
    }
    const dup = merged.some((sp) => samePolygon(sp, lp));
    if (!dup) {
      const copy = clonePoly(lp);
      if (copy.id) idToIndex.set(copy.id, merged.length);
      merged.push(copy);
    }
  }
  return merged;
}

export function brushMaskFingerprint(brush: BrushMask): string {
  // FNV-1a over class + dimensions + RLE payload; immutable RLE strings make this a cheap
  // geometry identity for conflict merge deduplication.
  const data = brush.mask?.data ?? '';
  const header = `${brush.cls}|${brush.mask?.format ?? ''}|${brush.mask?.width ?? 0}x${brush.mask?.height ?? 0}|`;
  let hash = 0x811c9dc5;
  for (let i = 0; i < header.length; i++) {
    hash ^= header.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  for (let i = 0; i < data.length; i++) {
    hash ^= data.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${header}${(hash >>> 0).toString(16)}`;
}

function cloneBrushMask(brush: BrushMask): BrushMask {
  return { ...brush, mask: { ...brush.mask } };
}

function sameBrushContent(a: BrushMask, b: BrushMask): boolean {
  return (
    a.cls === b.cls &&
    a.conf === b.conf &&
    a.mask.format === b.mask.format &&
    a.mask.width === b.mask.width &&
    a.mask.height === b.mask.height &&
    a.mask.data === b.mask.data
  );
}

/**
 * Merge server and local brush regions deterministically:
 *  - Same stable id: identical mask/class dedupes (server clone kept); a local edit replaces the
 *    matching server entry in place, preserving server order and server-only regions.
 *  - No matching id: mask/class fingerprint duplicates are skipped, otherwise local-only regions
 *    are appended. Duplicate server ids keep the first occurrence so the result never emits
 *    repeated ids.
 */
export function mergeBrushMasks(serverBrushes: BrushMask[], localBrushes: BrushMask[]): BrushMask[] {
  const merged: BrushMask[] = [];
  const idToIndex = new Map<string, number>();
  const fingerprintCounts = new Map<string, number>();
  const addFingerprint = (fp: string) => {
    fingerprintCounts.set(fp, (fingerprintCounts.get(fp) ?? 0) + 1);
  };
  const removeFingerprint = (fp: string) => {
    const next = (fingerprintCounts.get(fp) ?? 0) - 1;
    if (next > 0) fingerprintCounts.set(fp, next);
    else fingerprintCounts.delete(fp);
  };
  for (const sb of serverBrushes) {
    if (sb.id && idToIndex.has(sb.id)) continue;
    const copy = cloneBrushMask(sb);
    if (copy.id) idToIndex.set(copy.id, merged.length);
    merged.push(copy);
    addFingerprint(brushMaskFingerprint(copy));
  }
  for (const lb of localBrushes) {
    if (lb.id) {
      const existingIdx = idToIndex.get(lb.id);
      if (existingIdx !== undefined) {
        if (!sameBrushContent(merged[existingIdx], lb)) {
          removeFingerprint(brushMaskFingerprint(merged[existingIdx]));
          const copy = cloneBrushMask(lb);
          merged[existingIdx] = copy;
          addFingerprint(brushMaskFingerprint(copy));
        }
        continue;
      }
    }
    const fp = brushMaskFingerprint(lb);
    if (fingerprintCounts.has(fp)) continue;
    const copy = cloneBrushMask(lb);
    if (copy.id) idToIndex.set(copy.id, merged.length);
    merged.push(copy);
    addFingerprint(fp);
  }
  return merged;
}
