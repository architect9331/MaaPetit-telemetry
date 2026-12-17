import { useEffect, useRef } from 'react';
import type { RefObject } from 'react';
import type { BrushMask } from '../../../../api/types';
import {
  cloneLabelState,
  encodeMaskBitsToRle,
  findBrushById,
  generateRegionId,
  MAX_BRUSH_DIMENSION,
  MAX_BRUSH_MASKS,
  MAX_BRUSH_PIXELS_PER_MASK,
  shapeTargetKey,
} from '../draft';
import type { DraftAccess } from '../draft';
import type { WorkbenchState } from '../session';
import type { LabelState } from '../types';
import {
  clearBrushBitmapCache,
  createEmptyBrushBitmapEntry,
  getBrushBitmapEntry,
  markBrushBitmapDataSynced,
  markBrushBitmapDirty,
  removeBrushBitmapEntry,
} from './brushBitmapCache';
import type { BrushBitmapEntry } from './brushBitmapCache';
import { clampBrushSize, paintBrushDisk, paintBrushLine } from './brushRaster';
import type { ShapeEditing } from './useShapeEditing';

interface ActiveBrushStroke {
  targetId: string;
  isNew: boolean;
  entry: BrushBitmapEntry;
  value: 0 | 1;
  prevDraft: LabelState;
  width: number;
  height: number;
  lastX: number;
  lastY: number;
  lastNorm: [number, number];
  classId: number;
}

export interface BrushPainting {
  beginStroke: (norm: [number, number], eraser: boolean) => string | null;
  continueStroke: (norm: [number, number]) => void;
  endStroke: () => void;
  abortStroke: () => void;
}

/**
 * Label-Studio-style live brush/eraser strokes.
 *
 * While a stroke is active, only the decoded bitmap cache is mutated; React draft state keeps
 * the previous immutable RLE string and the page does not re-render per pointermove. RLE encoding
 * happens exactly once on pointerup, producing one undo entry for the whole stroke. Autosave
 * pauses via `strokeActiveRef` until then.
 */
export function useBrushPainting({
  state,
  draftAccess,
  strokeActiveRef,
  activeItemId,
  itemWidth,
  itemHeight,
  imgRef,
  lockedByOther,
  canvasReady,
  editing,
  drawCanvas,
  notify,
}: {
  state: WorkbenchState;
  draftAccess: DraftAccess;
  strokeActiveRef: { current: boolean };
  activeItemId: number | null;
  /** Backend-recorded natural dimensions; authoritative for brush masks when > 0. */
  itemWidth?: number;
  itemHeight?: number;
  imgRef: RefObject<HTMLImageElement | null>;
  lockedByOther: boolean;
  canvasReady: boolean;
  editing: ShapeEditing;
  drawCanvas: () => void;
  notify?: (msg: string) => void;
}): BrushPainting {
  const strokeRef = useRef<ActiveBrushStroke | null>(null);
  const rafRef = useRef<number | null>(null);
  const rafKindRef = useRef<'raf' | 'timeout'>('raf');
  const drawRef = useRef(drawCanvas);
  drawRef.current = drawCanvas;

  const cancelScheduledDraw = () => {
    if (rafRef.current === null) return;
    if (rafKindRef.current === 'raf' && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafRef.current);
    } else {
      window.clearTimeout(rafRef.current);
    }
    rafRef.current = null;
  };

  const scheduleDraw = () => {
    if (rafRef.current !== null) return;
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      rafKindRef.current = 'raf';
      rafRef.current = window.requestAnimationFrame(() => {
        rafRef.current = null;
        drawRef.current();
      });
    } else {
      rafKindRef.current = 'timeout';
      rafRef.current = window.setTimeout(() => {
        rafRef.current = null;
        drawRef.current();
      }, 16);
    }
  };

  const abortStroke = () => {
    const s = strokeRef.current;
    if (!s) return;
    strokeRef.current = null;
    cancelScheduledDraw();
    strokeActiveRef.current = false;
    removeBrushBitmapEntry(s.entry.itemId, s.entry.brushId);
    if (state.liveBrushRef.current?.id === s.targetId) {
      state.liveBrushRef.current = null;
    }
  };

  // Item switch clears live bitmaps so brushes are re-decoded from the new item's RLE.
  useEffect(() => {
    abortStroke();
    clearBrushBitmapCache();
    state.liveBrushRef.current = null;
    return () => {
      abortStroke();
      cancelScheduledDraw();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeItemId]);

  useEffect(() => {
    if (lockedByOther) {
      abortStroke();
      drawRef.current();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lockedByOther]);

  const beginStroke = (norm: [number, number], eraser: boolean): string | null => {
    if (lockedByOther || !canvasReady) return null;
    const img = imgRef.current;
    if (!img || activeItemId === null) return null;
    const current = draftAccess.read();

    let selectedBrush: BrushMask | undefined;
    const selected = state.selectedTarget;
    if (selected?.kind === 'brush') {
      const hit = findBrushById(current.brush_masks, selected.id);
      if (hit) {
        const key = shapeTargetKey(selected);
        if (!state.hiddenKeys.has(key) && !state.lockedKeys.has(key)) {
          selectedBrush = hit.brush;
        }
      }
    }
    // Eraser only ever affects the selected visible unlocked brush region.
    if (eraser && !selectedBrush) return null;

    let targetId: string;
    let classId: number;
    let isNew = false;
    let entry: BrushBitmapEntry;

    if (selectedBrush && selectedBrush.id) {
      targetId = selectedBrush.id;
      classId = selectedBrush.cls;
      try {
        entry = getBrushBitmapEntry(activeItemId, selectedBrush);
      } catch (err) {
        notify?.(err instanceof Error && err.message ? `画笔掩码解析失败：${err.message}` : '画笔掩码解析失败');
        return null;
      }
    } else {
      if (current.brush_masks.length >= MAX_BRUSH_MASKS) {
        notify?.(`画笔区域数量已达上限 (${MAX_BRUSH_MASKS})`);
        return null;
      }
      // The backend validates mask dimensions against the item's recorded width/height; prefer
      // those over browser naturalWidth/naturalHeight to avoid EXIF/rotation mismatches.
      const width = itemWidth && itemWidth > 0 ? itemWidth : img.naturalWidth;
      const height = itemHeight && itemHeight > 0 ? itemHeight : img.naturalHeight;
      if (
        !width ||
        !height ||
        width > MAX_BRUSH_DIMENSION ||
        height > MAX_BRUSH_DIMENSION ||
        width * height > MAX_BRUSH_PIXELS_PER_MASK
      ) {
        notify?.('图片尺寸超出画笔掩码限制，无法创建画笔区域');
        return null;
      }
      const usedIds = new Set<string>();
      for (const p of current.polygons) if (p.id) usedIds.add(p.id);
      for (const b of current.brush_masks) if (b.id) usedIds.add(b.id);
      targetId = generateRegionId('brush', usedIds);
      classId = state.defaultClass;
      isNew = true;
      entry = createEmptyBrushBitmapEntry(activeItemId, targetId, width, height);
    }

    const diameter = clampBrushSize(state.brushSize);
    const px = norm[0] * entry.width;
    const py = norm[1] * entry.height;
    const value: 0 | 1 = eraser ? 0 : 1;
    const dirty = paintBrushDisk(entry.bits, entry.width, entry.height, px, py, diameter, value);
    markBrushBitmapDirty(entry, dirty);

    if (isNew) {
      state.liveBrushRef.current = { id: targetId, cls: classId, width: entry.width, height: entry.height };
    } else {
      state.liveBrushRef.current = null;
    }

    strokeRef.current = {
      targetId,
      isNew,
      entry,
      value,
      prevDraft: cloneLabelState(current),
      width: entry.width,
      height: entry.height,
      lastX: px,
      lastY: py,
      lastNorm: [norm[0], norm[1]],
      classId,
    };
    strokeActiveRef.current = true;
    scheduleDraw();
    return targetId;
  };

  const continueStroke = (norm: [number, number]) => {
    const s = strokeRef.current;
    if (!s) return;
    if (lockedByOther || s.entry.itemId !== activeItemId) {
      // Lease lost / item switched mid-stroke: drop the live bitmap instead of painting on.
      abortStroke();
      drawRef.current();
      return;
    }
    const x = norm[0] * s.width;
    const y = norm[1] * s.height;
    const dirty = paintBrushLine(
      s.entry.bits,
      s.width,
      s.height,
      s.lastX,
      s.lastY,
      x,
      y,
      clampBrushSize(state.brushSize),
      s.value,
    );
    markBrushBitmapDirty(s.entry, dirty);
    s.lastX = x;
    s.lastY = y;
    s.lastNorm = [norm[0], norm[1]];
    scheduleDraw();
  };

  const endStroke = () => {
    const s = strokeRef.current;
    if (!s) return;
    if (lockedByOther || s.entry.itemId !== activeItemId) {
      // Never commit a stroke whose lease/read-only state invalidated mid-gesture; clean up the
      // offscreen bitmap cache and let the committed draft RLE stand.
      abortStroke();
      drawRef.current();
      return;
    }
    strokeRef.current = null;
    cancelScheduledDraw();

    let data: string;
    try {
      data = encodeMaskBitsToRle(s.entry.bits, s.width, s.height);
    } catch (err) {
      strokeActiveRef.current = false;
      removeBrushBitmapEntry(s.entry.itemId, s.entry.brushId);
      if (state.liveBrushRef.current?.id === s.targetId) {
        state.liveBrushRef.current = null;
      }
      notify?.(err instanceof Error && err.message ? `画笔掩码编码失败：${err.message}` : '画笔掩码编码失败');
      drawRef.current();
      return;
    }
    markBrushBitmapDataSynced(s.entry, data);

    const current = draftAccess.read();
    let next: LabelState;
    if (s.isNew) {
      const brush: BrushMask = {
        id: s.targetId,
        cls: s.classId,
        mask: { format: 'rle', width: s.width, height: s.height, data },
      };
      next = { ...current, brush_masks: [...current.brush_masks, brush] };
      if (state.liveBrushRef.current?.id === s.targetId) {
        state.liveBrushRef.current = null;
      }
    } else {
      next = {
        ...current,
        brush_masks: current.brush_masks.map((b) =>
          b.id === s.targetId
            ? { ...b, mask: { ...b.mask, format: 'rle', width: s.width, height: s.height, data } }
            : b,
        ),
      };
    }

    const target = { kind: 'brush' as const, id: s.targetId };
    editing.commitDraft(next, s.prevDraft);
    state.setSelectedTarget(target);
    if (s.isNew && !state.useDefaultLabel) {
      editing.openPickerNearNorm(target, s.lastNorm[0], s.lastNorm[1], true);
    }
    // Keep autosave paused through the commit render, then release it for the next tick.
    strokeActiveRef.current = false;
    drawRef.current();
  };

  return {
    beginStroke,
    continueStroke,
    endStroke,
    abortStroke,
  };
}
