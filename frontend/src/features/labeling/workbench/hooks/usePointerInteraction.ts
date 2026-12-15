import type React from 'react';
import type { RefObject } from 'react';
import {
  applyBoxResize,
  HANDLE_CURSOR,
  hitTestBoxBody,
  hitTestBoxHandle,
  hitTestPolygonBody,
  hitTestPolyVertex,
  type HandleKind,
} from '../../labelHelpers';
import { cloneLabelState } from '../workbenchUtils';
import type { WorkbenchState } from './useWorkbenchState';
import type { WorkbenchRefs } from '../useWorkbenchRefs';
import type { ShapeEditing } from './useShapeEditing';

/** Canvas pointer interactions shared symmetrically by YOLO (box) and Seg (polygon) modes. */
export function usePointerInteraction({
  state,
  refs,
  isSeg,
  lockedByOther,
  canvasReady,
  editing,
  drawCanvas,
}: {
  state: WorkbenchState;
  refs: WorkbenchRefs;
  isSeg: boolean;
  lockedByOther: boolean;
  canvasReady: boolean;
  editing: ShapeEditing;
  drawCanvas: () => void;
}) {
  const { draftRef, dragRef } = refs;
  const {
    draft,
    setDraft,
    hiddenSet,
    selectedIdx,
    setSelectedIdx,
    setHoverIdx,
    setHoverHandle,
    setHoverVertex,
    setCursorLocal,
    setCursorNorm,
    setCanvasCursor,
    tool,
    twoClickAnchor,
    setTwoClickAnchor,
    drawingPoly,
    setDrawingPoly,
    labelPicker,
    pan,
    setPan,
  } = state;
  const { commitDraft, getLocalAndTransform, openPickerForShape, finalizeNewBox, finishPolygon, cancelNewPicker } =
    editing;

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (labelPicker) {
      cancelNewPicker();
      return;
    }
    if (!canvasReady) return;

    /**
     * Capture the pointer for every drag so the matching pointerup is still delivered to the
     * canvas when the button is released outside of it. Without this the drag state in
     * `dragRef` is never cleared and the canvas stays stuck mid-gesture.
     */
    const capturePointer = () => {
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // ignore: capture is best-effort (e.g. pointer already released)
      }
    };

    // Middle-click or Alt+drag pans in any mode
    if (e.button === 1 || (e.button === 0 && e.altKey)) {
      e.preventDefault();
      capturePointer();
      dragRef.current = { kind: 'pan', startX: e.clientX, startY: e.clientY, origPan: { ...pan } };
      setCanvasCursor('grabbing');
      return;
    }
    if (e.button !== 0 || lockedByOther) return;

    const info = getLocalAndTransform(e.clientX, e.clientY);
    if (!info) return;

    if (tool === 'draw') {
      if (isSeg) {
        // Magnetic close on vertex 0
        if (drawingPoly.length >= 3) {
          const sx0 = info.tf.ox + drawingPoly[0][0] * info.tf.drawW;
          const sy0 = info.tf.oy + drawingPoly[0][1] * info.tf.drawH;
          if (Math.hypot(info.lx - sx0, info.ly - sy0) <= 12) {
            finishPolygon();
            return;
          }
        }
        setDrawingPoly((prev) => [...prev, info.norm]);
        return;
      }

      // YOLO Draw: check if completing a 2-click box
      if (twoClickAnchor) {
        const anchor = twoClickAnchor;
        setTwoClickAnchor(null);
        finalizeNewBox(anchor, info.norm);
        return;
      }
      setSelectedIdx(null);
      capturePointer();
      dragRef.current = {
        kind: 'create-box',
        start: info.norm,
        cur: info.norm,
        startClient: { x: e.clientX, y: e.clientY },
        moved: false,
      };
      return;
    }

    // Edit Mode: check handles / vertices first (selected first, then any visible shape), then shape bodies
    if (!isSeg) {
      let handleHit: { idx: number; kind: HandleKind } | null = null;
      if (selectedIdx !== null && draft.boxes[selectedIdx] && !hiddenSet.has(selectedIdx)) {
        const h = hitTestBoxHandle(draft.boxes[selectedIdx], info.lx, info.ly, info.tf, 9);
        if (h) handleHit = { idx: selectedIdx, kind: h };
      }
      if (!handleHit) {
        for (let i = draft.boxes.length - 1; i >= 0; i--) {
          if (hiddenSet.has(i)) continue;
          const h = hitTestBoxHandle(draft.boxes[i], info.lx, info.ly, info.tf, 9);
          if (h) {
            handleHit = { idx: i, kind: h };
            break;
          }
        }
      }
      if (handleHit) {
        setSelectedIdx(handleHit.idx);
        capturePointer();
        dragRef.current = {
          kind: 'resize-box',
          idx: handleHit.idx,
          handle: handleHit.kind,
          orig: { ...draft.boxes[handleHit.idx] },
          origDraft: cloneLabelState(draft),
          moved: false,
        };
        return;
      }
      const hitIdx = hitTestBoxBody(draft.boxes, hiddenSet, info.norm);
      if (hitIdx >= 0) {
        setSelectedIdx(hitIdx);
        capturePointer();
        dragRef.current = {
          kind: 'move-box',
          idx: hitIdx,
          start: info.norm,
          orig: { ...draft.boxes[hitIdx] },
          origDraft: cloneLabelState(draft),
          moved: false,
        };
        return;
      }
      setSelectedIdx(null);
      return;
    }

    // Seg Edit Mode
    let vertexHit: { polyIdx: number; ptIdx: number } | null = null;
    if (selectedIdx !== null && draft.polygons[selectedIdx] && !hiddenSet.has(selectedIdx)) {
      const vIdx = hitTestPolyVertex(draft.polygons[selectedIdx], info.lx, info.ly, info.tf, 11);
      if (vIdx >= 0) vertexHit = { polyIdx: selectedIdx, ptIdx: vIdx };
    }
    if (!vertexHit) {
      for (let i = draft.polygons.length - 1; i >= 0; i--) {
        if (hiddenSet.has(i)) continue;
        const vIdx = hitTestPolyVertex(draft.polygons[i], info.lx, info.ly, info.tf, 11);
        if (vIdx >= 0) {
          vertexHit = { polyIdx: i, ptIdx: vIdx };
          break;
        }
      }
    }
    if (vertexHit) {
      setSelectedIdx(vertexHit.polyIdx);
      setCanvasCursor('crosshair');
      capturePointer();
      dragRef.current = {
        kind: 'move-vertex',
        polyIdx: vertexHit.polyIdx,
        ptIdx: vertexHit.ptIdx,
        origDraft: cloneLabelState(draft),
        moved: false,
      };
      return;
    }
    const polyHit = hitTestPolygonBody(draft.polygons, hiddenSet, info.norm);
    if (polyHit >= 0) {
      setSelectedIdx(polyHit);
      capturePointer();
      dragRef.current = {
        kind: 'move-poly',
        polyIdx: polyHit,
        start: info.norm,
        origPoly: { ...draft.polygons[polyHit], points: draft.polygons[polyHit].points.map(([x, y]) => [x, y]) },
        origDraft: cloneLabelState(draft),
        moved: false,
      };
      return;
    }
    setSelectedIdx(null);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const info = getLocalAndTransform(e.clientX, e.clientY);
    if (info) {
      setCursorLocal({ x: info.lx, y: info.ly });
      setCursorNorm(info.norm);
    }

    const d = dragRef.current;
    if (d) {
      if (d.kind === 'pan') {
        setPan({ x: d.origPan.x + (e.clientX - d.startX), y: d.origPan.y + (e.clientY - d.startY) });
        return;
      }
      if (!info) return;
      if (d.kind === 'create-box') {
        d.cur = info.norm;
        if (Math.hypot(e.clientX - d.startClient.x, e.clientY - d.startClient.y) >= 6) {
          d.moved = true;
        }
        drawCanvas();
      } else if (d.kind === 'move-box') {
        const dx = info.norm[0] - d.start[0];
        const dy = info.norm[1] - d.start[1];
        d.moved = true;
        const prev = draftRef.current;
        const next = {
          ...prev,
          boxes: prev.boxes.map((b, i) =>
            i === d.idx
              ? {
                  ...b,
                  cx: Math.max(b.w / 2, Math.min(1 - b.w / 2, d.orig.cx + dx)),
                  cy: Math.max(b.h / 2, Math.min(1 - b.h / 2, d.orig.cy + dy)),
                }
              : b,
          ),
        };
        draftRef.current = next;
        setDraft(next);
      } else if (d.kind === 'resize-box') {
        d.moved = true;
        const resized = applyBoxResize(d.orig, d.handle, info.norm);
        const prev = draftRef.current;
        const next = {
          ...prev,
          boxes: prev.boxes.map((b, i) => (i === d.idx ? resized : b)),
        };
        draftRef.current = next;
        setDraft(next);
      } else if (d.kind === 'move-vertex') {
        d.moved = true;
        const prev = draftRef.current;
        const next = {
          ...prev,
          polygons: prev.polygons.map((p, i) =>
            i === d.polyIdx
              ? { ...p, points: p.points.map((pt, vi) => (vi === d.ptIdx ? info.norm : pt)) }
              : p,
          ),
        };
        draftRef.current = next;
        setDraft(next);
      } else if (d.kind === 'move-poly') {
        const dx = info.norm[0] - d.start[0];
        const dy = info.norm[1] - d.start[1];
        d.moved = true;
        const prev = draftRef.current;
        const next = {
          ...prev,
          polygons: prev.polygons.map((p, i) =>
            i === d.polyIdx
              ? {
                  ...p,
                  points: d.origPoly.points.map(([px, py]) => [
                    Math.max(0, Math.min(1, px + dx)),
                    Math.max(0, Math.min(1, py + dy)),
                  ] as [number, number]),
                }
              : p,
          ),
        };
        draftRef.current = next;
        setDraft(next);
      }
      return;
    }

    // Hover feedback when not dragging
    if (!info) return;
    if (lockedByOther) {
      setHoverHandle(null);
      setHoverVertex(null);
      const hit = isSeg
        ? hitTestPolygonBody(draft.polygons, hiddenSet, info.norm)
        : hitTestBoxBody(draft.boxes, hiddenSet, info.norm);
      setHoverIdx(hit >= 0 ? hit : null);
      setCanvasCursor('default');
      return;
    }
    if (tool === 'draw') {
      setHoverIdx(null);
      setHoverHandle(null);
      setHoverVertex(null);
      setCanvasCursor('crosshair');
      return;
    }

    if (!isSeg) {
      let handleHit: { idx: number; kind: HandleKind } | null = null;
      if (selectedIdx !== null && draft.boxes[selectedIdx] && !hiddenSet.has(selectedIdx)) {
        const h = hitTestBoxHandle(draft.boxes[selectedIdx], info.lx, info.ly, info.tf, 9);
        if (h) handleHit = { idx: selectedIdx, kind: h };
      }
      if (!handleHit) {
        for (let i = draft.boxes.length - 1; i >= 0; i--) {
          if (hiddenSet.has(i)) continue;
          const h = hitTestBoxHandle(draft.boxes[i], info.lx, info.ly, info.tf, 9);
          if (h) {
            handleHit = { idx: i, kind: h };
            break;
          }
        }
      }
      if (handleHit) {
        setHoverIdx(handleHit.idx);
        setHoverHandle(handleHit);
        setHoverVertex(null);
        setCanvasCursor(HANDLE_CURSOR[handleHit.kind]);
        return;
      }
      setHoverHandle(null);
      setHoverVertex(null);
      const hit = hitTestBoxBody(draft.boxes, hiddenSet, info.norm);
      setHoverIdx(hit >= 0 ? hit : null);
      setCanvasCursor(hit >= 0 ? 'move' : 'default');
    } else {
      let vertexHit: { polyIdx: number; ptIdx: number } | null = null;
      if (selectedIdx !== null && draft.polygons[selectedIdx] && !hiddenSet.has(selectedIdx)) {
        const v = hitTestPolyVertex(draft.polygons[selectedIdx], info.lx, info.ly, info.tf, 11);
        if (v >= 0) vertexHit = { polyIdx: selectedIdx, ptIdx: v };
      }
      if (!vertexHit) {
        for (let i = draft.polygons.length - 1; i >= 0; i--) {
          if (hiddenSet.has(i)) continue;
          const v = hitTestPolyVertex(draft.polygons[i], info.lx, info.ly, info.tf, 11);
          if (v >= 0) {
            vertexHit = { polyIdx: i, ptIdx: v };
            break;
          }
        }
      }
      if (vertexHit) {
        setHoverIdx(vertexHit.polyIdx);
        setHoverVertex(vertexHit);
        setHoverHandle(null);
        setCanvasCursor('move');
        return;
      }
      setHoverHandle(null);
      setHoverVertex(null);
      const hit = hitTestPolygonBody(draft.polygons, hiddenSet, info.norm);
      setHoverIdx(hit >= 0 ? hit : null);
      setCanvasCursor(hit >= 0 ? 'move' : 'default');
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // ignore
    }
    const d = dragRef.current;
    dragRef.current = null;
    if (!d) return;

    if (d.kind === 'pan') {
      setCanvasCursor(tool === 'draw' ? 'crosshair' : 'default');
      return;
    }

    if (d.kind === 'create-box') {
      if (d.moved) {
        finalizeNewBox(d.start, d.cur);
      } else {
        // LabelImg 2-click box mode: lock first corner
        setTwoClickAnchor(d.start);
        drawCanvas();
      }
      return;
    }

    if (d.kind === 'move-vertex') {
      setCanvasCursor('move');
    }
    if (d.kind === 'move-box' || d.kind === 'resize-box' || d.kind === 'move-vertex' || d.kind === 'move-poly') {
      if (d.moved) {
        commitDraft(draftRef.current, d.origDraft);
      }
    }
    void e;
  };

  const handleContextMenu = (e: React.MouseEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    if (lockedByOther || !canvasReady) return;
    if (twoClickAnchor) {
      setTwoClickAnchor(null);
      return;
    }
    if (drawingPoly.length > 0) {
      setDrawingPoly([]);
      return;
    }
    const info = getLocalAndTransform(e.clientX, e.clientY);
    if (!info) return;
    const hit = isSeg
      ? hitTestPolygonBody(draft.polygons, hiddenSet, info.norm)
      : hitTestBoxBody(draft.boxes, hiddenSet, info.norm);
    if (hit >= 0) {
      setSelectedIdx(hit);
      openPickerForShape(hit, e.clientX, e.clientY, false, true);
    }
  };

  const handleDoubleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (isSeg && drawingPoly.length >= 3) {
      finishPolygon();
      return;
    }
    if (tool === 'edit' && !lockedByOther && canvasReady) {
      const info = getLocalAndTransform(e.clientX, e.clientY);
      if (!info) return;
      const hit = isSeg
        ? hitTestPolygonBody(draft.polygons, hiddenSet, info.norm)
        : hitTestBoxBody(draft.boxes, hiddenSet, info.norm);
      if (hit >= 0) {
        setSelectedIdx(hit);
        openPickerForShape(hit, e.clientX, e.clientY, false, true);
      }
    }
  };

  return {
    handlePointerDown,
    handlePointerMove,
    handlePointerUp,
    handleContextMenu,
    handleDoubleClick,
  };
}
