import type { DatasetItem, SegPolygon, YoloBox } from '../../../api/types';
import type { CanvasTransform } from '../labelHelpers';
import type { LabelState } from './types';

/**
 * Browsers cap `fetch(..., { keepalive: true })` request bodies at 64KiB and drop anything larger
 * silently. Complex segmentation polygons blow past that easily, so stay a little under the cap.
 */
export const KEEPALIVE_BODY_LIMIT = 60 * 1024;

/** Items fetched per request in the workbench list (the API caps `limit` at 120). */
export const PAGE_SIZE = 60;

export function workbenchItemsQueryKey(
  datasetId: string,
  statusFilter: string,
  pageOffset: number,
  clientSessionId: string,
) {
  return ['dataset-items', datasetId, statusFilter, pageOffset, true, clientSessionId] as const;
}

export function cloneLabelState(d: LabelState): LabelState {
  return {
    boxes: d.boxes.map((b) => ({ ...b })),
    polygons: d.polygons.map((p) => ({ ...p, points: p.points.map(([x, y]) => [x, y] as [number, number]) })),
  };
}

export const cloneDraft = cloneLabelState;

export function draftFromItem(item: DatasetItem): LabelState {
  return {
    boxes: (item.boxes || []).map((b: YoloBox) => ({ ...b })),
    polygons: (item.polygons || []).map((p: SegPolygon) => ({
      ...p,
      points: p.points.map(([x, y]) => [x, y] as [number, number]),
    })),
  };
}

export function computeTransform(
  rectWidth: number,
  rectHeight: number,
  natWidth: number,
  natHeight: number,
  zoom: number,
  pan: { x: number; y: number },
): CanvasTransform {
  const baseScale = Math.min((rectWidth - 48) / Math.max(1, natWidth), (rectHeight - 48) / Math.max(1, natHeight));
  const scale = baseScale * zoom;
  const drawW = natWidth * scale;
  const drawH = natHeight * scale;
  const ox = (rectWidth - drawW) / 2 + pan.x;
  const oy = (rectHeight - drawH) / 2 + pan.y;
  return { ox, oy, drawW, drawH };
}
