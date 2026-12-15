import type { SegPolygon, YoloBox } from '../../api/types';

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

export function getClassColor(clsId: number): ClassColorStyle {
  const idx = Math.abs(Math.trunc(clsId)) % PALETTE.length;
  return PALETTE[idx];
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

export function hitTestPolygonBody(polygons: SegPolygon[], hiddenSet: Set<number>, normPt: [number, number]): number {
  for (let i = polygons.length - 1; i >= 0; i--) {
    if (hiddenSet.has(i)) continue;
    if (polygons[i].points.length >= 3 && pointInPolygon(normPt, polygons[i].points)) {
      return i;
    }
  }
  return -1;
}

export function getTabSessionId(): string {
  const key = 'mp_label_tab_id';
  try {
    let id = window.sessionStorage.getItem(key);
    if (!id) {
      id = typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      window.sessionStorage.setItem(key, id);
    }
    return id;
  } catch {
    return `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  }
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
  if (a.cls !== b.cls || a.points.length !== b.points.length) return false;
  return a.points.every(([ax, ay], i) => Math.hypot(ax - b.points[i][0], ay - b.points[i][1]) < 0.015);
}

export function mergePolygons(serverPolys: SegPolygon[], localPolys: SegPolygon[]): SegPolygon[] {
  const merged = serverPolys.map((p) => ({ ...p, points: p.points.map(([x, y]) => [x, y] as [number, number]) }));
  for (const lp of localPolys) {
    const dup = merged.some((sp) => samePolygon(sp, lp));
    if (!dup) merged.push({ ...lp, points: lp.points.map(([x, y]) => [x, y] as [number, number]) });
  }
  return merged;
}
