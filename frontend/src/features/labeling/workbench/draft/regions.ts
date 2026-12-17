import type { BrushMask, SegPolygon } from '../../../../api/types';
import type { LabelState, ShapeTarget } from '../types';

export const REGION_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

let idCounter = 0;

function randomToken(): string {
  try {
    const cryptoObj = globalThis.crypto;
    if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
      return cryptoObj.randomUUID().replace(/-/g, '').slice(0, 16);
    }
  } catch {
    // fall through to deterministic-ish fallback
  }
  idCounter += 1;
  return `${Date.now().toString(36)}${idCounter.toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

export function generateRegionId(prefix: 'poly' | 'brush', existing?: ReadonlySet<string>): string {
  const base = `${prefix}_`;
  for (let attempts = 0; attempts < 100; attempts++) {
    const candidate = `${base}${randomToken()}`.slice(0, 64);
    if (!existing || !existing.has(candidate)) return candidate;
  }
  idCounter += 1;
  return `${base}fallback_${idCounter.toString(36)}`.slice(0, 64);
}

export function isValidRegionId(id: unknown): id is string {
  return typeof id === 'string' && REGION_ID_RE.test(id);
}

export function ensurePolygonIds(
  polygons: readonly SegPolygon[],
  usedIds: Set<string> = new Set(),
): SegPolygon[] {
  return polygons.map((p) => {
    let id = isValidRegionId(p.id) && !usedIds.has(p.id) ? p.id : undefined;
    if (!id) {
      id = generateRegionId('poly', usedIds);
    }
    usedIds.add(id);
    return {
      ...p,
      id,
      points: p.points.map(([x, y]) => [x, y] as [number, number]),
    };
  });
}

export function ensureBrushMaskIds(
  brushes: readonly BrushMask[],
  usedIds: Set<string> = new Set(),
): BrushMask[] {
  return brushes.map((b) => {
    let id = isValidRegionId(b.id) && !usedIds.has(b.id) ? b.id : undefined;
    if (!id) {
      id = generateRegionId('brush', usedIds);
    }
    usedIds.add(id);
    return {
      ...b,
      id,
      mask: { ...b.mask },
    };
  });
}

export function shapeTargetKey(target: ShapeTarget): string {
  return target.kind === 'box' ? `box:${target.idx}` : `${target.kind}:${target.id}`;
}

export function boxKey(idx: number): string {
  return `box:${idx}`;
}

export function polygonKey(id: string): string {
  return `polygon:${id}`;
}

export function brushKey(id: string): string {
  return `brush:${id}`;
}

export const targetKey = shapeTargetKey;

export function targetsEqual(a: ShapeTarget | null | undefined, b: ShapeTarget | null | undefined): boolean {
  if (!a || !b) return a === b;
  if (a.kind !== b.kind) return false;
  return a.kind === 'box' ? a.idx === (b as { idx: number }).idx : a.id === (b as { id: string }).id;
}

export function findPolygonById(
  polygons: readonly SegPolygon[],
  id: string,
): { polygon: SegPolygon; index: number } | null {
  const index = polygons.findIndex((p) => p.id === id);
  return index >= 0 ? { polygon: polygons[index], index } : null;
}

export function findBrushById(
  brushes: readonly BrushMask[],
  id: string,
): { brush: BrushMask; index: number } | null {
  const index = brushes.findIndex((b) => b.id === id);
  return index >= 0 ? { brush: brushes[index], index } : null;
}

/** Resolve a target to its live index inside the corresponding draft array. */
export function resolveTarget(
  draft: LabelState,
  target: ShapeTarget | null | undefined,
): { kind: ShapeTarget['kind']; index: number; key: string } | null {
  if (!target) return null;
  if (target.kind === 'box') {
    if (target.idx < 0 || target.idx >= draft.boxes.length) return null;
    return { kind: 'box', index: target.idx, key: boxKey(target.idx) };
  }
  if (target.kind === 'polygon') {
    const hit = findPolygonById(draft.polygons, target.id);
    return hit ? { kind: 'polygon', index: hit.index, key: polygonKey(target.id) } : null;
  }
  const hit = findBrushById(draft.brush_masks, target.id);
  return hit ? { kind: 'brush', index: hit.index, key: brushKey(target.id) } : null;
}

export function isTargetHidden(target: ShapeTarget, hiddenKeys: ReadonlySet<string>): boolean {
  return hiddenKeys.has(shapeTargetKey(target));
}

export function isTargetLocked(target: ShapeTarget, lockedKeys: ReadonlySet<string>): boolean {
  return lockedKeys.has(shapeTargetKey(target));
}

export function targetClass(
  draft: LabelState,
  target: ShapeTarget | null | undefined,
): number | null {
  if (!target) return null;
  if (target.kind === 'box') return draft.boxes[target.idx]?.cls ?? null;
  if (target.kind === 'polygon') return findPolygonById(draft.polygons, target.id)?.polygon.cls ?? null;
  return findBrushById(draft.brush_masks, target.id)?.brush.cls ?? null;
}

/** All view-state region keys currently present in the draft (used by hide/show all). */
export function allRegionKeys(draft: LabelState): string[] {
  const keys: string[] = [];
  for (let i = 0; i < draft.boxes.length; i++) keys.push(boxKey(i));
  for (const p of draft.polygons) {
    if (p.id) keys.push(polygonKey(p.id));
  }
  for (const b of draft.brush_masks) {
    if (b.id) keys.push(brushKey(b.id));
  }
  return keys;
}

/** Shift `box:<idx>` view-state keys after a box deletion (polygons/brushes are id-keyed). */
export function remapViewKeysAfterBoxDelete(keys: ReadonlySet<string>, deletedIdx: number): Set<string> {
  const next = new Set<string>();
  for (const key of keys) {
    if (!key.startsWith('box:')) {
      next.add(key);
      continue;
    }
    const idx = Number(key.slice(4));
    if (!Number.isFinite(idx) || idx === deletedIdx) continue;
    next.add(boxKey(idx > deletedIdx ? idx - 1 : idx));
  }
  return next;
}

export function removeTargetFromDraft(draft: LabelState, target: ShapeTarget): LabelState | null {
  if (target.kind === 'box') {
    if (target.idx < 0 || target.idx >= draft.boxes.length) return null;
    return { ...draft, boxes: draft.boxes.filter((_, i) => i !== target.idx) };
  }
  if (target.kind === 'polygon') {
    if (!findPolygonById(draft.polygons, target.id)) return null;
    return { ...draft, polygons: draft.polygons.filter((p) => p.id !== target.id) };
  }
  if (!findBrushById(draft.brush_masks, target.id)) return null;
  return { ...draft, brush_masks: draft.brush_masks.filter((b) => b.id !== target.id) };
}
