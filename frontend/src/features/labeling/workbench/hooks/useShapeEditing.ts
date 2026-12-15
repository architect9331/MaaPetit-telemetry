import { useCallback } from 'react';
import type { RefObject } from 'react';
import { cloneLabelState, computeTransform } from '../workbenchUtils';
import type { WorkbenchState } from './useWorkbenchState';
import type { WorkbenchRefs } from '../useWorkbenchRefs';

export function useShapeEditing({
  state,
  refs,
  imgRef,
  isSeg,
  lockedByOther,
  canvasReady,
}: {
  state: WorkbenchState;
  refs: WorkbenchRefs;
  imgRef: RefObject<HTMLImageElement | null>;
  isSeg: boolean;
  lockedByOther: boolean;
  canvasReady: boolean;
}) {
  const { canvasRef, draftRef, editSeqRef } = refs;
  const {
    draft,
    setDraft,
    undoStack,
    setUndoStack,
    redoStack,
    setRedoStack,
    setIsDirty,
    setSelectedIdx,
    setLabelPicker,
    labelPicker,
    setPickerInput,
    setDefaultClass,
    useDefaultLabel,
    defaultClass,
    setDrawingPoly,
    drawingPoly,
    setHiddenSet,
    zoom,
    pan,
  } = state;

  const commitDraft = useCallback(
    (next: WorkbenchState['draft'], prevOverride?: WorkbenchState['draft']) => {
      // Read the latest draft from a ref (not the render closure) so a fast pointerup never
      // commits a stale draft and snaps the last drag movement back.
      const base = prevOverride ?? draftRef.current;
      setUndoStack((u) => [...u.slice(-29), cloneLabelState(base)]);
      setRedoStack([]);
      draftRef.current = next;
      setDraft(next);
      editSeqRef.current += 1;
      setIsDirty(true);
    },
    [draftRef, editSeqRef, setDraft, setRedoStack, setIsDirty, setUndoStack],
  );

  const undo = useCallback(() => {
    if (undoStack.length === 0) return;
    const prev = undoStack[undoStack.length - 1];
    setUndoStack((u) => u.slice(0, -1));
    setRedoStack((r) => [...r, cloneLabelState(draft)]);
    setDraft(prev);
    setSelectedIdx(null);
    setLabelPicker(null);
    editSeqRef.current += 1;
    setIsDirty(true);
  }, [draft, editSeqRef, setDraft, setLabelPicker, setRedoStack, setSelectedIdx, setIsDirty, setUndoStack, undoStack]);

  const redo = useCallback(() => {
    if (redoStack.length === 0) return;
    const next = redoStack[redoStack.length - 1];
    setRedoStack((r) => r.slice(0, -1));
    setUndoStack((u) => [...u, cloneLabelState(draft)]);
    setDraft(next);
    setSelectedIdx(null);
    setLabelPicker(null);
    editSeqRef.current += 1;
    setIsDirty(true);
  }, [draft, editSeqRef, redoStack, setDraft, setLabelPicker, setRedoStack, setSelectedIdx, setIsDirty, setUndoStack]);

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

  const openPickerForShape = useCallback(
    (idx: number, clientX: number, clientY: number, isNew: boolean, canEditActions: boolean) => {
      const clampedX = Math.min(Math.max(12, clientX + 8), Math.max(12, window.innerWidth - 260));
      const clampedY = Math.min(Math.max(12, clientY + 8), Math.max(12, window.innerHeight - 340));
      setPickerInput('');
      setLabelPicker({ idx, x: clampedX, y: clampedY, isNew, canEditActions });
    },
    [setLabelPicker, setPickerInput],
  );

  const openPickerNearNorm = useCallback(
    (idx: number, normX: number, normY: number, isNew: boolean) => {
      const cvs = canvasRef.current;
      const img = imgRef.current;
      if (!cvs || !img) return;
      const rect = cvs.getBoundingClientRect();
      const tf = computeTransform(rect.width, rect.height, img.naturalWidth, img.naturalHeight, zoom, pan);
      const sx = rect.left + tf.ox + normX * tf.drawW;
      const sy = rect.top + tf.oy + normY * tf.drawH;
      openPickerForShape(idx, sx, sy, isNew, false);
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
      const current = draftRef.current;
      const nextIdx = current.boxes.length;
      commitDraft({ ...current, boxes: [...current.boxes, newBox] });
      setSelectedIdx(nextIdx);
      if (!useDefaultLabel) {
        openPickerNearNorm(nextIdx, cx + w / 2, cy - h / 2, true);
      }
    },
    [commitDraft, defaultClass, draftRef, openPickerNearNorm, setSelectedIdx, useDefaultLabel],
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
      const current = draftRef.current;
      const nextIdx = current.polygons.length;
      commitDraft({
        ...current,
        polygons: [...current.polygons, { cls: defaultClass, points: polyPts }],
      });
      setDrawingPoly([]);
      setSelectedIdx(nextIdx);
      if (!useDefaultLabel) {
        openPickerNearNorm(nextIdx, polyPts[0][0], polyPts[0][1], true);
      }
    },
    [commitDraft, defaultClass, draftRef, drawingPoly, openPickerNearNorm, setDrawingPoly, setSelectedIdx, useDefaultLabel],
  );

  const deleteShape = useCallback(
    (idx: number) => {
      if (lockedByOther || !canvasReady) return;
      if (isSeg) {
        commitDraft({ ...draft, polygons: draft.polygons.filter((_, i) => i !== idx) });
      } else {
        commitDraft({ ...draft, boxes: draft.boxes.filter((_, i) => i !== idx) });
      }
      // Deleting shifts every later shape down by one, so the visibility set has to follow —
      // otherwise the wrong shape ends up hidden.
      setHiddenSet((prev) => {
        if (prev.size === 0) return prev;
        const next = new Set<number>();
        prev.forEach((i) => {
          if (i < idx) next.add(i);
          else if (i > idx) next.add(i - 1);
        });
        return next;
      });
      setSelectedIdx(null);
      setLabelPicker(null);
    },
    [canvasReady, commitDraft, draft, isSeg, lockedByOther, setHiddenSet, setLabelPicker, setSelectedIdx],
  );

  const duplicateShape = useCallback(
    (idx: number) => {
      if (lockedByOther || !canvasReady) return;
      if (isSeg) {
        const src = draft.polygons[idx];
        if (!src) return;
        const cloned = {
          cls: src.cls,
          points: src.points.map(([x, y]) => [Math.min(0.99, x + 0.015), Math.min(0.99, y + 0.015)] as [number, number]),
        };
        const nextIdx = draft.polygons.length;
        commitDraft({ ...draft, polygons: [...draft.polygons, cloned] });
        setSelectedIdx(nextIdx);
      } else {
        const src = draft.boxes[idx];
        if (!src) return;
        const cloned = {
          cls: src.cls,
          cx: Math.min(1 - src.w / 2, src.cx + 0.015),
          cy: Math.min(1 - src.h / 2, src.cy + 0.015),
          w: src.w,
          h: src.h,
        };
        const nextIdx = draft.boxes.length;
        commitDraft({ ...draft, boxes: [...draft.boxes, cloned] });
        setSelectedIdx(nextIdx);
      }
      setLabelPicker(null);
    },
    [canvasReady, commitDraft, draft, isSeg, lockedByOther, setLabelPicker, setSelectedIdx],
  );

  const assignShapeClass = useCallback(
    (idx: number, clsId: number, replacePrev = true) => {
      if (lockedByOther || !canvasReady) return;
      if (isSeg) {
        const next = {
          ...draft,
          polygons: draft.polygons.map((p, i) => (i === idx ? { ...p, cls: clsId } : p)),
        };
        if (replacePrev && labelPicker?.isNew) {
          setDraft(next);
          editSeqRef.current += 1;
          setIsDirty(true);
        } else {
          commitDraft(next);
        }
      } else {
        const next = {
          ...draft,
          boxes: draft.boxes.map((b, i) => (i === idx ? { ...b, cls: clsId } : b)),
        };
        if (replacePrev && labelPicker?.isNew) {
          setDraft(next);
          editSeqRef.current += 1;
          setIsDirty(true);
        } else {
          commitDraft(next);
        }
      }
      setDefaultClass(clsId);
      setLabelPicker(null);
    },
    [canvasReady, commitDraft, draft, editSeqRef, isSeg, labelPicker?.isNew, lockedByOther, setDefaultClass, setDraft, setIsDirty, setLabelPicker],
  );

  const cancelNewPicker = useCallback(() => {
    if (!labelPicker) return;
    if (labelPicker.isNew) {
      // Revert the newly drawn shape cleanly without leaving a ghost entry in undoStack
      if (undoStack.length > 0) {
        const prev = undoStack[undoStack.length - 1];
        setUndoStack((u) => u.slice(0, -1));
        setDraft(prev);
        setIsDirty(undoStack.length > 1);
      } else {
        deleteShape(labelPicker.idx);
      }
      setSelectedIdx(null);
    }
    setLabelPicker(null);
  }, [deleteShape, labelPicker, setDraft, setIsDirty, setLabelPicker, setSelectedIdx, setUndoStack, undoStack]);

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
    cancelNewPicker,
  };
}

export type ShapeEditing = ReturnType<typeof useShapeEditing>;
