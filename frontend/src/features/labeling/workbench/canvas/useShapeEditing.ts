import { useCallback } from 'react';
import type { RefObject } from 'react';
import { deletePolygonVertexAt, insertPolygonVertexAt } from '../../labelHelpers';
import {
  cloneLabelState,
  findBrushById,
  findPolygonById,
  generateRegionId,
  isTargetLocked,
  polygonKey,
  remapViewKeysAfterBoxDelete,
  removeTargetFromDraft,
  shapeTargetKey,
} from '../draft';
import type { DraftAccess } from '../draft';
import type { WorkbenchState } from '../session';
import type { LabelState, ShapeTarget } from '../types';
import { removeBrushBitmapEntryByBrushId } from './brushBitmapCache';
import { computeTransform } from './geometry';

export function useShapeEditing({
  state,
  canvasRef,
  draftAccess,
  imgRef,
  isSeg,
  lockedByOther,
  canvasReady,
}: {
  state: WorkbenchState;
  canvasRef: RefObject<HTMLCanvasElement | null>;
  draftAccess: DraftAccess;
  imgRef: RefObject<HTMLImageElement | null>;
  isSeg: boolean;
  lockedByOther: boolean;
  canvasReady: boolean;
}) {
  const {
    draft,
    setDraft,
    undoStack,
    setUndoStack,
    redoStack,
    setRedoStack,
    setIsDirty,
    setSelectedTarget,
    setHoverTarget,
    setHoverHandle,
    setHoverVertex,
    setHoverEdge,
    setHiddenKeys,
    setLockedKeys,
    setLabelPicker,
    labelPicker,
    setPickerInput,
    setDefaultClass,
    useDefaultLabel,
    defaultClass,
    setDrawingPoly,
    drawingPoly,
    zoom,
    pan,
  } = state;

  const commitDraft = useCallback(
    (next: LabelState, prevOverride?: LabelState) => {
      // Read the latest draft from a ref (not the render closure) so a fast pointerup never
      // commits a stale draft and snaps the last drag movement back.
      const base = prevOverride ?? draftAccess.read();
      setUndoStack((u) => [...u.slice(-29), cloneLabelState(base)]);
      setRedoStack([]);
      draftAccess.write(next);
      setDraft(next);
      draftAccess.bumpEditSeq();
      setIsDirty(true);
    },
    [draftAccess, setDraft, setRedoStack, setIsDirty, setUndoStack],
  );

  /**
   * Undo/redo intentionally clears only selection/hover/picker. Hidden/locked keys are view state
   * keyed by stable region ids and are deliberately not part of snapshot history.
   */
  const resetTransientSelection = useCallback(() => {
    setSelectedTarget(null);
    setHoverTarget(null);
    setHoverHandle(null);
    setHoverVertex(null);
    setHoverEdge(null);
    setLabelPicker(null);
  }, [
    setHoverEdge,
    setHoverHandle,
    setHoverTarget,
    setHoverVertex,
    setLabelPicker,
    setSelectedTarget,
  ]);

  const undo = useCallback(() => {
    if (undoStack.length === 0) return;
    const prev = undoStack[undoStack.length - 1];
    setUndoStack((u) => u.slice(0, -1));
    setRedoStack((r) => [...r, cloneLabelState(draft)]);
    draftAccess.write(prev);
    setDraft(prev);
    resetTransientSelection();
    draftAccess.bumpEditSeq();
    setIsDirty(true);
  }, [
    draft,
    draftAccess,
    resetTransientSelection,
    setDraft,
    setRedoStack,
    setIsDirty,
    setUndoStack,
    undoStack,
  ]);

  const redo = useCallback(() => {
    if (redoStack.length === 0) return;
    const next = redoStack[redoStack.length - 1];
    setRedoStack((r) => r.slice(0, -1));
    setUndoStack((u) => [...u, cloneLabelState(draft)]);
    draftAccess.write(next);
    setDraft(next);
    resetTransientSelection();
    draftAccess.bumpEditSeq();
    setIsDirty(true);
  }, [
    draft,
    draftAccess,
    redoStack,
    resetTransientSelection,
    setDraft,
    setRedoStack,
    setIsDirty,
    setUndoStack,
  ]);

  const getLocalAndTransform = useCallback(
    (clientX: number, clientY: number) => {
      const cvs = canvasRef.current;
      const img = imgRef.current;
      if (!cvs || !img) return null;
      const rect = cvs.getBoundingClientRect();
      const tf = computeTransform(rect.width, rect.height, img.naturalWidth, img.naturalHeight, zoom, pan);
      const lx = clientX - rect.left;
      const ly = clientY - rect.top;
      const nx = Math.max(0, Math.min(1, (lx - tf.ox) / Math.max(1, tf.drawW)));
      const ny = Math.max(0, Math.min(1, (ly - tf.oy) / Math.max(1, tf.drawH)));
      return { rect, tf, lx, ly, norm: [nx, ny] as [number, number] };
    },
    [canvasRef, imgRef, pan, zoom],
  );

  const canEditTarget = useCallback(
    (target: ShapeTarget) => {
      if (lockedByOther || !canvasReady) return false;
      return !isTargetLocked(target, state.lockedKeys);
    },
    [canvasReady, lockedByOther, state.lockedKeys],
  );

  const openPickerForShape = useCallback(
    (target: ShapeTarget, clientX: number, clientY: number, isNew: boolean, canEditActions: boolean) => {
      if (!isNew && isTargetLocked(target, state.lockedKeys)) return;
      const clampedX = Math.min(Math.max(12, clientX + 8), Math.max(12, window.innerWidth - 260));
      const clampedY = Math.min(Math.max(12, clientY + 8), Math.max(12, window.innerHeight - 340));
      setPickerInput('');
      setLabelPicker({ target, x: clampedX, y: clampedY, isNew, canEditActions });
    },
    [setLabelPicker, setPickerInput, state.lockedKeys],
  );

  const openPickerNearNorm = useCallback(
    (target: ShapeTarget, normX: number, normY: number, isNew: boolean) => {
      const cvs = canvasRef.current;
      const img = imgRef.current;
      if (!cvs || !img) return;
      const rect = cvs.getBoundingClientRect();
      const tf = computeTransform(rect.width, rect.height, img.naturalWidth, img.naturalHeight, zoom, pan);
      const sx = rect.left + tf.ox + normX * tf.drawW;
      const sy = rect.top + tf.oy + normY * tf.drawH;
      openPickerForShape(target, sx, sy, isNew, false);
    },
    [canvasRef, imgRef, openPickerForShape, pan, zoom],
  );

  const finalizeNewBox = useCallback(
    (p1: [number, number], p2: [number, number]) => {
      const w = Math.abs(p2[0] - p1[0]);
      const h = Math.abs(p2[1] - p1[1]);
      if (w < 0.008 || h < 0.008) return;
      const cx = (p1[0] + p2[0]) / 2;
      const cy = (p1[1] + p2[1]) / 2;
      const newBox = { cls: defaultClass, cx, cy, w, h };
      const current = draftAccess.read();
      const nextIdx = current.boxes.length;
      const target: ShapeTarget = { kind: 'box', idx: nextIdx };
      commitDraft({ ...current, boxes: [...current.boxes, newBox] });
      setSelectedTarget(target);
      if (!useDefaultLabel) {
        openPickerNearNorm(target, cx + w / 2, cy - h / 2, true);
      }
    },
    [commitDraft, defaultClass, draftAccess, openPickerNearNorm, setSelectedTarget, useDefaultLabel],
  );

  const finishPolygon = useCallback(
    (pts?: Array<[number, number]>) => {
      // A double-click to close adds the click position twice; drop the duplicate vertex so the
      // polygon does not carry a zero-length edge (which breaks mask rasterization and IoU).
      const raw = pts ?? drawingPoly;
      const polyPts = raw.filter((pt, i) => {
        if (i === 0) return true;
        const prev = raw[i - 1];
        return Math.abs(pt[0] - prev[0]) > 1e-6 || Math.abs(pt[1] - prev[1]) > 1e-6;
      });
      if (polyPts.length < 3) {
        setDrawingPoly([]);
        return;
      }
      const current = draftAccess.read();
      const usedIds = new Set<string>();
      for (const p of current.polygons) if (p.id) usedIds.add(p.id);
      for (const b of current.brush_masks) if (b.id) usedIds.add(b.id);
      const id = generateRegionId('poly', usedIds);
      const target: ShapeTarget = { kind: 'polygon', id };
      commitDraft({
        ...current,
        polygons: [...current.polygons, { id, cls: defaultClass, points: polyPts }],
      });
      setDrawingPoly([]);
      setSelectedTarget(target);
      if (!useDefaultLabel) {
        openPickerNearNorm(target, polyPts[0][0], polyPts[0][1], true);
      }
    },
    [commitDraft, defaultClass, draftAccess, drawingPoly, openPickerNearNorm, setDrawingPoly, setSelectedTarget, useDefaultLabel],
  );

  const deleteShape = useCallback(
    (target: ShapeTarget) => {
      if (!canEditTarget(target)) return;
      const current = draftAccess.read();
      const next = removeTargetFromDraft(current, target);
      if (!next) return;
      commitDraft(next);
      const key = shapeTargetKey(target);
      if (target.kind === 'box') {
        // Boxes stay index-keyed, so visibility/lock keys after the deleted index must shift.
        setHiddenKeys((prev) => remapViewKeysAfterBoxDelete(prev, target.idx));
        setLockedKeys((prev) => remapViewKeysAfterBoxDelete(prev, target.idx));
      } else {
        const dropKey = (prev: Set<string>) => {
          if (!prev.has(key)) return prev;
          const copy = new Set(prev);
          copy.delete(key);
          return copy;
        };
        setHiddenKeys(dropKey);
        setLockedKeys(dropKey);
        if (target.kind === 'brush') removeBrushBitmapEntryByBrushId(target.id);
      }
      setSelectedTarget(null);
      setHoverTarget(null);
      setHoverHandle(null);
      setHoverVertex(null);
      setHoverEdge(null);
      setLabelPicker(null);
    },
    [
      canEditTarget,
      commitDraft,
      draftAccess,
      setHiddenKeys,
      setHoverEdge,
      setHoverHandle,
      setHoverTarget,
      setHoverVertex,
      setLabelPicker,
      setLockedKeys,
      setSelectedTarget,
    ],
  );

  const duplicateShape = useCallback(
    (target: ShapeTarget) => {
      if (!canEditTarget(target)) return;
      const current = draftAccess.read();
      if (target.kind === 'polygon') {
        const hit = findPolygonById(current.polygons, target.id);
        if (!hit) return;
        const usedIds = new Set<string>();
        for (const p of current.polygons) if (p.id) usedIds.add(p.id);
        for (const b of current.brush_masks) if (b.id) usedIds.add(b.id);
        const id = generateRegionId('poly', usedIds);
        const cloned = {
          id,
          cls: hit.polygon.cls,
          points: hit.polygon.points.map(
            ([x, y]) => [Math.min(0.99, x + 0.015), Math.min(0.99, y + 0.015)] as [number, number],
          ),
        };
        commitDraft({ ...current, polygons: [...current.polygons, cloned] });
        setSelectedTarget({ kind: 'polygon', id });
      } else if (target.kind === 'brush') {
        const hit = findBrushById(current.brush_masks, target.id);
        if (!hit) return;
        const usedIds = new Set<string>();
        for (const p of current.polygons) if (p.id) usedIds.add(p.id);
        for (const b of current.brush_masks) if (b.id) usedIds.add(b.id);
        const id = generateRegionId('brush', usedIds);
        const cloned = {
          ...hit.brush,
          id,
          mask: { ...hit.brush.mask },
        };
        commitDraft({ ...current, brush_masks: [...current.brush_masks, cloned] });
        setSelectedTarget({ kind: 'brush', id });
      } else {
        const src = current.boxes[target.idx];
        if (!src) return;
        const cloned = {
          cls: src.cls,
          cx: Math.min(1 - src.w / 2, src.cx + 0.015),
          cy: Math.min(1 - src.h / 2, src.cy + 0.015),
          w: src.w,
          h: src.h,
        };
        const nextIdx = current.boxes.length;
        commitDraft({ ...current, boxes: [...current.boxes, cloned] });
        setSelectedTarget({ kind: 'box', idx: nextIdx });
      }
      setLabelPicker(null);
    },
    [canEditTarget, commitDraft, draftAccess, setLabelPicker, setSelectedTarget],
  );

  const assignShapeClass = useCallback(
    (target: ShapeTarget, clsId: number, replacePrev = true) => {
      if (!canEditTarget(target)) return;
      const current = draftAccess.read();
      let next: LabelState;
      if (target.kind === 'box') {
        if (!current.boxes[target.idx]) return;
        next = {
          ...current,
          boxes: current.boxes.map((b, i) => (i === target.idx ? { ...b, cls: clsId } : b)),
        };
      } else if (target.kind === 'polygon') {
        if (!findPolygonById(current.polygons, target.id)) return;
        next = {
          ...current,
          polygons: current.polygons.map((p) => (p.id === target.id ? { ...p, cls: clsId } : p)),
        };
      } else {
        if (!findBrushById(current.brush_masks, target.id)) return;
        next = {
          ...current,
          brush_masks: current.brush_masks.map((b) => (b.id === target.id ? { ...b, cls: clsId } : b)),
        };
      }
      if (replacePrev && labelPicker?.isNew) {
        // Newly drawn shape already pushed one undo entry when committed; class assignment at
        // picker-confirm time must not add a second undo step for the same shape.
        draftAccess.write(next);
        setDraft(next);
        draftAccess.bumpEditSeq();
        setIsDirty(true);
      } else {
        commitDraft(next);
      }
      setDefaultClass(clsId);
      setLabelPicker(null);
    },
    [
      canEditTarget,
      commitDraft,
      draftAccess,
      labelPicker?.isNew,
      setDefaultClass,
      setDraft,
      setIsDirty,
      setLabelPicker,
    ],
  );

  const insertPolygonVertex = useCallback(
    (polygonId: string, segIdx: number, point: [number, number]): boolean => {
      if (lockedByOther || !canvasReady) return false;
      if (state.lockedKeys.has(polygonKey(polygonId))) return false;
      const current = draftAccess.read();
      const hit = findPolygonById(current.polygons, polygonId);
      if (!hit) return false;
      const updated = insertPolygonVertexAt(hit.polygon, segIdx, point);
      if (!updated) return false;
      commitDraft({
        ...current,
        polygons: current.polygons.map((p) => (p.id === polygonId ? updated : p)),
      });
      setSelectedTarget({ kind: 'polygon', id: polygonId });
      setHoverEdge(null);
      return true;
    },
    [
      canvasReady,
      commitDraft,
      draftAccess,
      lockedByOther,
      setHoverEdge,
      setSelectedTarget,
      state.lockedKeys,
    ],
  );

  const deletePolygonVertex = useCallback(
    (polygonId: string, ptIdx: number): boolean => {
      if (lockedByOther || !canvasReady) return false;
      if (state.lockedKeys.has(polygonKey(polygonId))) return false;
      const current = draftAccess.read();
      const hit = findPolygonById(current.polygons, polygonId);
      if (!hit) return false;
      const updated = deletePolygonVertexAt(hit.polygon, ptIdx);
      if (!updated) return false;
      commitDraft({
        ...current,
        polygons: current.polygons.map((p) => (p.id === polygonId ? updated : p)),
      });
      setSelectedTarget({ kind: 'polygon', id: polygonId });
      setHoverVertex(null);
      setHoverEdge(null);
      return true;
    },
    [
      canvasReady,
      commitDraft,
      draftAccess,
      lockedByOther,
      setHoverEdge,
      setHoverVertex,
      setSelectedTarget,
      state.lockedKeys,
    ],
  );

  const cancelNewPicker = useCallback(() => {
    if (!labelPicker) return;
    const target = labelPicker.target;
    if (labelPicker.isNew) {
      // Revert the newly drawn shape cleanly without leaving a ghost entry in undoStack.
      if (undoStack.length > 0) {
        const prev = undoStack[undoStack.length - 1];
        setUndoStack((u) => u.slice(0, -1));
        draftAccess.write(prev);
        draftAccess.bumpEditSeq();
        setDraft(prev);
        // If any earlier undo entry remains, that earlier edit may still be unsaved; keep the
        // draft dirty. The single-entry case restores the state from before the new shape.
        setIsDirty(undoStack.length > 1);
      } else {
        const current = draftAccess.read();
        const next = removeTargetFromDraft(current, target);
        if (next) {
          draftAccess.write(next);
          draftAccess.bumpEditSeq();
          setDraft(next);
          // Removing a shape outside the undo stack always changes the draft relative to the
          // last synced snapshot.
          setIsDirty(true);
        }
      }
      if (target.kind === 'brush') removeBrushBitmapEntryByBrushId(target.id);
      setSelectedTarget(null);
    }
    setLabelPicker(null);
  }, [
    draftAccess,
    labelPicker,
    setDraft,
    setIsDirty,
    setLabelPicker,
    setSelectedTarget,
    setUndoStack,
    undoStack,
  ]);

  void isSeg;

  return {
    commitDraft,
    undo,
    redo,
    getLocalAndTransform,
    openPickerForShape,
    openPickerNearNorm,
    finalizeNewBox,
    finishPolygon,
    deleteShape,
    duplicateShape,
    assignShapeClass,
    insertPolygonVertex,
    deletePolygonVertex,
    cancelNewPicker,
    canEditTarget,
    resetTransientSelection,
  };
}

export type ShapeEditing = ReturnType<typeof useShapeEditing>;
