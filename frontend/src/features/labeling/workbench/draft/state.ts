import type { BrushMask, DatasetItem, SegPolygon, YoloBox } from '../../../../api/types';
import type { LabelState } from '../types';
import { ensureBrushMaskIds, ensurePolygonIds } from './regions';

/**
 * Clone draft state for undo/redo snapshots. RLE strings are immutable so mask clones only copy
 * the small object wrappers — bitmaps are never deep-copied into snapshot history.
 */
export function cloneLabelState(d: LabelState): LabelState {
  return {
    boxes: d.boxes.map((b) => ({ ...b })),
    polygons: d.polygons.map((p) => ({
      ...p,
      points: p.points.map(([x, y]) => [x, y] as [number, number]),
    })),
    brush_masks: (d.brush_masks || []).map((b) => ({ ...b, mask: { ...b.mask } })),
  };
}

export const cloneDraft = cloneLabelState;

export function draftFromItem(item: DatasetItem): LabelState {
  const usedIds = new Set<string>();
  const polygons = ensurePolygonIds(
    (item.polygons || []).map((p: SegPolygon) => ({
      ...p,
      points: p.points.map(([x, y]) => [x, y] as [number, number]),
    })),
    usedIds,
  );
  const brush_masks = ensureBrushMaskIds(
    (item.brush_masks || []).map((b: BrushMask) => ({
      ...b,
      mask: { ...b.mask },
    })),
    usedIds,
  );
  return {
    boxes: (item.boxes || []).map((b: YoloBox) => ({ ...b })),
    polygons,
    brush_masks,
  };
}
