import { useCallback, useRef } from 'react';
import type { RefObject } from 'react';
import type { YoloBox } from '../../../../api/types';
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

/** Index correspondence between adjacent box arrays; -1 marks deleted/appended slots. */
interface BoxIndexTransition {
  prevToNext: number[];
  nextToPrev: number[];
}

function sameBoxContent(a: YoloBox, b: YoloBox): boolean {
  return (
    a.cls === b.cls &&
    a.cx === b.cx &&
    a.cy === b.cy &&
    a.w === b.w &&
    a.h === b.h &&
    a.conf === b.conf
  );
}

/**
 * Derive how box slots were reindexed between two draft states. Boxes are index-keyed in view
 * state, so structural transitions (delete, draw/duplicate append, undo/redo) need this map to
 * keep hidden/locked keys attached to the same box without storing view state in history.
 */
function computeBoxIndexTransition(
  prevBoxes: readonly YoloBox[],
  nextBoxes: readonly YoloBox[],
  deletedIdx?: number,
): BoxIndexTransition {
  const prevToNext = new Array<number>(prevBoxes.length).fill(-1);
  const nextToPrev = new Array<number>(nextBoxes.length).fill(-1);
  if (
    deletedIdx !== undefined &&
    Number.isInteger(deletedIdx) &&
    deletedIdx >= 0 &&
    deletedIdx < prevBoxes.length &&
    nextBoxes.length === prevBoxes.length - 1
  ) {
    for (let i = 0; i < prevBoxes.length; i++) {
      const j = i < deletedIdx ? i : i === deletedIdx ? -1 : i - 1;
      prevToNext[i] = j;
      if (j >= 0) nextToPrev[j] = i;
    }
    return { prevToNext, nextToPrev };
  }
  if (prevBoxes.length === nextBoxes.length) {
    for (let i = 0; i < prevBoxes.length; i++) {
      prevToNext[i] = i;
      nextToPrev[i] = i;
    }
    return { prevToNext, nextToPrev };
  }
  // Order-preserving content match covers appends/removals and older history snapshots that were
  // created without a recorded transition (e.g. externally seeded state in tests).
  let nextCursor = 0;
  for (let i = 0; i < prevBoxes.length; i++) {
    for (let j = nextCursor; j < nextBoxes.length; j++) {
      if (sameBoxContent(prevBoxes[i], nextBoxes[j])) {
        prevToNext[i] = j;
        nextToPrev[j] = i;
        nextCursor = j + 1;
        break;
      }
    }
  }
  return { prevToNext, nextToPrev };
}

function remapBoxViewKeys(keys: ReadonlySet<string>, indexMap: readonly number[]): Set<string> {
  let changed = false;
  const next = new Set<string>();
  for (const key of keys) {
    if (!key.startsWith('box:')) {
      next.add(key);
      continue;
    }
    const idx = Number(key.slice(4));
    if (!Number.isInteger(idx) || idx < 0 || idx >= indexMap.length) {
      changed = true;
      continue;
    }
    const mapped = indexMap[idx];
    if (mapped < 0) {
      changed = true;
      continue;
    }
    if (mapped !== idx) changed = true;
    next.add(`box:${mapped}`);
  }
  return changed ? next : (keys as Set<string>);
}

function draftHasTarget(draft: LabelState, target: ShapeTarget): boolean {
  if (target.kind === 'box') return target.idx >= 0 && target.idx < draft.boxes.length;
  if (target.kind === 'polygon') return draft.polygons.some((p) => p.id === target.id);
  return draft.brush_masks.some((b) => b.id === target.id);
}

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

  // Structural box-slot transitions live alongside (not inside) snapshot history: snapshot
  // objects are WeakMap keys, so external undo/redo resets simply drop unreachable entries.
  const undoBoxTransitions = useRef(new WeakMap<LabelState, BoxIndexTransition>()).current;
  const redoBoxTransitions = useRef(new WeakMap<LabelState, BoxIndexTransition>()).current;

  const commitDraft = useCallback(
    (next: LabelState, prevOverride?: LabelState, deletedBoxIdx?: number) => {
      // Read-only/lease loss or an unloaded image can race an async handler (button click,
      // keyboard shortcut, pointerup); never commit a new edit in that state.
      if (lockedByOther || !canvasReady) return;
      // Read the latest draft from a ref (not the render closure) so a fast pointerup never
      // commits a stale draft and snaps the last drag movement back.
      const base = prevOverride ?? draftAccess.read();
      const snapshot = cloneLabelState(base);
      undoBoxTransitions.set(
        snapshot,
        computeBoxIndexTransition(base.boxes, next.boxes, deletedBoxIdx),
      );
      setUndoStack((u) => [...u.slice(-29), snapshot]);
      setRedoStack([]);
      draftAccess.write(next);
      setDraft(next);
      draftAccess.bumpEditSeq();
      setIsDirty(true);
    },
    [
      canvasReady,
      draftAccess,
      lockedByOther,
      setDraft,
      setRedoStack,
      setIsDirty,
      setUndoStack,
      undoBoxTransitions,
    ],
  );

  /**
   * Undo/redo intentionally clears only selection/hover/picker. Hidden/locked keys are view state
   * keyed by stable region ids and are deliberately not part of snapshot history; only the
   * index-keyed box slots are remapped structurally so view state stays attached to the same box.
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
    const current = draftAccess.read();
    const transition =
      undoBoxTransitions.get(prev) ?? computeBoxIndexTransition(prev.boxes, current.boxes);
    const currentSnapshot = cloneLabelState(current);
    redoBoxTransitions.set(currentSnapshot, transition);
    setUndoStack((u) => u.slice(0, -1));
    setRedoStack((r) => [...r, currentSnapshot]);
    const map = transition.nextToPrev;
    setHiddenKeys((keys) => remapBoxViewKeys(keys, map));
    setLockedKeys((keys) => remapBoxViewKeys(keys, map));
    draftAccess.write(prev);
    setDraft(prev);
    resetTransientSelection();
    draftAccess.bumpEditSeq();
    setIsDirty(true);
  }, [
    draftAccess,
    redoBoxTransitions,
    resetTransientSelection,
    setDraft,
    setHiddenKeys,
    setLockedKeys,
    setRedoStack,
    setIsDirty,
    setUndoStack,
    undoBoxTransitions,
    undoStack,
  ]);

  const redo = useCallback(() => {
    if (redoStack.length === 0) return;
    const next = redoStack[redoStack.length - 1];
    const current = draftAccess.read();
    const transition =
      redoBoxTransitions.get(next) ?? computeBoxIndexTransition(current.boxes, next.boxes);
    const prevSnapshot = cloneLabelState(current);
    undoBoxTransitions.set(prevSnapshot, transition);
    setRedoStack((r) => r.slice(0, -1));
    setUndoStack((u) => [...u, prevSnapshot]);
    const map = transition.prevToNext;
    setHiddenKeys((keys) => remapBoxViewKeys(keys, map));
    setLockedKeys((keys) => remapBoxViewKeys(keys, map));
    draftAccess.write(next);
    setDraft(next);
    resetTransientSelection();
    draftAccess.bumpEditSeq();
    setIsDirty(true);
  }, [
    draftAccess,
    redoBoxTransitions,
    redoStack,
    resetTransientSelection,
    setDraft,
    setHiddenKeys,
    setLockedKeys,
    setRedoStack,
    setIsDirty,
    setUndoStack,
    undoBoxTransitions,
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
      if (lockedByOther || !canvasReady) return;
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
    [
      canvasReady,
      commitDraft,
      defaultClass,
      draftAccess,
      lockedByOther,
      openPickerNearNorm,
      setSelectedTarget,
      useDefaultLabel,
    ],
  );

  const finishPolygon = useCallback(
    (pts?: Array<[number, number]>) => {
      // A button click / shortcut / double-click can race lease loss or image readiness after the
      // last vertex was placed. Drop the pending outline without committing, selecting or opening
      // a picker so read-only mode never leaves a ghost polygon or dangling picker.
      if (lockedByOther || !canvasReady) {
        setDrawingPoly([]);
        return;
      }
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
    [
      canvasReady,
      commitDraft,
      defaultClass,
      draftAccess,
      drawingPoly,
      lockedByOther,
      openPickerNearNorm,
      setDrawingPoly,
      setSelectedTarget,
      useDefaultLabel,
    ],
  );

  const deleteShape = useCallback(
    (target: ShapeTarget) => {
      if (!canEditTarget(target)) return;
      const current = draftAccess.read();
      const next = removeTargetFromDraft(current, target);
      if (!next) return;
      commitDraft(next, undefined, target.kind === 'box' ? target.idx : undefined);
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
      const lastUndo = undoStack.length > 0 ? undoStack[undoStack.length - 1] : null;
      const isFreshlyCreatedTarget =
        lastUndo !== null &&
        !draftHasTarget(lastUndo, target) &&
        draftHasTarget(current, target);
      if (replacePrev && labelPicker?.isNew && isFreshlyCreatedTarget) {
        // Newly drawn shape already pushed one undo entry when committed; class assignment at
        // picker-confirm time must not add a second undo step for the same shape. Existing shapes
        // must still go through commitDraft so reclassifying them forms a real undo step.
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
      undoStack,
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
      const current = draftAccess.read();
      if (draftHasTarget(current, target)) {
        if (undoStack.length > 0) {
          const prev = undoStack[undoStack.length - 1];
          if (!draftHasTarget(prev, target)) {
            // Genuine newly drawn shape: revert it cleanly without leaving a ghost undo entry.
            const transition =
              undoBoxTransitions.get(prev) ??
              computeBoxIndexTransition(prev.boxes, current.boxes);
            setHiddenKeys((keys) => remapBoxViewKeys(keys, transition.nextToPrev));
            setLockedKeys((keys) => remapBoxViewKeys(keys, transition.nextToPrev));
            setUndoStack((u) => u.slice(0, -1));
            draftAccess.write(prev);
            draftAccess.bumpEditSeq();
            setDraft(prev);
            // If any earlier undo entry remains, that earlier edit may still be unsaved; keep the
            // draft dirty. The single-entry case restores the state from before the new shape.
            setIsDirty(undoStack.length > 1);
            if (target.kind === 'brush') removeBrushBitmapEntryByBrushId(target.id);
            setSelectedTarget(null);
          }
          // Target already existed in the last snapshot: an existing shape was flagged
          // isNew by mistake. Only close the picker without touching draft/undo history.
        }
        // Without an undo snapshot there is no proof the target was newly drawn; closing the
        // picker is the only safe action (deleting here would destroy an existing shape).
      }
    }
    setLabelPicker(null);
  }, [
    draftAccess,
    labelPicker,
    setDraft,
    setHiddenKeys,
    setIsDirty,
    setLabelPicker,
    setLockedKeys,
    setSelectedTarget,
    setUndoStack,
    undoBoxTransitions,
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
