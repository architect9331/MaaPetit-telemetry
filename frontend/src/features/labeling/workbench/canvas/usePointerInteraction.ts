import { useEffect, useRef } from 'react';
import type React from 'react';
import {
  applyBoxResize,
  HANDLE_CURSOR,
  hitTestBoxBody,
  hitTestBoxHandle,
  hitTestPolygonBody,
  hitTestPolygonEdge,
  hitTestPolyVertex,
  type CanvasTransform,
  type HandleKind,
} from '../../labelHelpers';
import type { SegPolygon } from '../../../../api/types';
import {
  boxKey,
  cloneLabelState,
  findPolygonById,
  polygonKey,
  brushKey,
} from '../draft';
import type { DraftAccess } from '../draft';
import type { WorkbenchState } from '../session';
import type { DragState, ShapeTarget } from '../types';
import { getBrushBitmapEntry } from './brushBitmapCache';
import type { CanvasRefs } from './useCanvasRefs';
import type { BrushPainting } from './useBrushPainting';
import type { ShapeEditing } from './useShapeEditing';

/** Canvas pointer interactions shared symmetrically by YOLO (box) and Seg (polygon/brush) modes. */
export function usePointerInteraction({
  state,
  dragRef,
  draftAccess,
  isSeg,
  lockedByOther,
  canvasReady,
  editing,
  brush,
  drawCanvas,
  activeItemId,
}: {
  state: WorkbenchState;
  dragRef: CanvasRefs['dragRef'];
  draftAccess: DraftAccess;
  isSeg: boolean;
  lockedByOther: boolean;
  canvasReady: boolean;
  editing: ShapeEditing;
  brush: BrushPainting;
  drawCanvas: () => void;
  activeItemId: number | null;
}) {
  const {
    draft,
    setDraft,
    hiddenKeys,
    lockedKeys,
    selectedTarget,
    setSelectedTarget,
    setHoverTarget,
    setHoverHandle,
    setHoverVertex,
    setHoverEdge,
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
  const {
    commitDraft,
    getLocalAndTransform,
    openPickerForShape,
    finalizeNewBox,
    finishPolygon,
    insertPolygonVertex,
    deletePolygonVertex,
    cancelNewPicker,
  } = editing;

  const cursorForTool = () => {
    if (tool === 'draw') return 'crosshair';
    if (tool === 'brush' || tool === 'eraser') return 'none';
    return 'default';
  };

  /**
   * Discard an in-progress pointer gesture without committing an undo step.
   * `restoreDraft` rolls back live move/resize/vertex writes to the pre-gesture draft; it must be
   * false when the active item changed because the draft now belongs to the new item.
   * `blocked` selects the read-only cursor instead of the tool cursor.
   */
  const finishGesture = (
    d: DragState,
    opts: { restoreDraft: boolean; blocked?: boolean },
  ) => {
    if (d.kind === 'pan') {
      if (opts.restoreDraft) setPan({ ...d.origPan });
      setCanvasCursor(opts.blocked ? 'default' : cursorForTool());
      return;
    }
    if (d.kind === 'brush-stroke') {
      // A cancelled/read-only stroke must not commit the partial stroke. Roll the bitmap back
      // (abortStroke clears the live bitmap cache/liveBrushRef/strokeActiveRef) and repaint.
      brush.abortStroke();
      setCanvasCursor(opts.blocked ? 'default' : cursorForTool());
      drawCanvas();
      return;
    }
    if (d.kind === 'create-box') {
      drawCanvas();
      return;
    }
    if (
      d.kind === 'move-box' ||
      d.kind === 'resize-box' ||
      d.kind === 'move-vertex' ||
      d.kind === 'move-poly'
    ) {
      // Live move/resize writes mutated the draft on every move; restore the pre-gesture draft
      // without adding an undo entry.
      if (opts.restoreDraft) {
        draftAccess.write(d.origDraft);
        setDraft(d.origDraft);
      }
      setCanvasCursor(
        opts.blocked ? 'default' : d.kind === 'move-vertex' ? 'move' : cursorForTool(),
      );
      drawCanvas();
    }
  };

  // Item that owned the current drag gesture; used to reject stale moves/ups after item switches.
  const gestureItemIdRef = useRef<number | null>(activeItemId);
  const prevItemIdRef = useRef<number | null>(activeItemId);

  // Read-only/lease loss or an item switch mid-gesture must cancel the active drag/stroke and
  // drop pending multi-click drawing state so a later pointermove/pointerup cannot mutate or
  // commit the previous gesture.
  useEffect(() => {
    const itemChanged = prevItemIdRef.current !== activeItemId;
    prevItemIdRef.current = activeItemId;
    if (!lockedByOther && !itemChanged) return;
    const d = dragRef.current;
    if (d) {
      dragRef.current = null;
      finishGesture(d, { restoreDraft: !itemChanged, blocked: lockedByOther });
    }
    setTwoClickAnchor(null);
    setDrawingPoly([]);
    setHoverTarget(null);
    setHoverHandle(null);
    setHoverVertex(null);
    setHoverEdge(null);
    if (lockedByOther) setCanvasCursor('default');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lockedByOther, activeItemId]);

  /** Whether the current drag was invalidated by lock loss/item switch (pointer handlers). */
  const dragInvalidated = (d: DragState): { itemStale: boolean; blocked: boolean } | null => {
    const itemStale = gestureItemIdRef.current !== activeItemId;
    // Pan is allowed while read-only, so it only invalidates on an item change.
    const blocked = d.kind !== 'pan' && lockedByOther;
    return itemStale || blocked ? { itemStale, blocked } : null;
  };

  const invalidateActiveDrag = (d: DragState, state: { itemStale: boolean; blocked: boolean }) => {
    dragRef.current = null;
    finishGesture(d, { restoreDraft: !state.itemStale, blocked: state.blocked });
    if (d.kind !== 'pan') {
      setTwoClickAnchor(null);
      setDrawingPoly([]);
    }
  };

  const hiddenBoxSet = (): Set<number> => {
    const set = new Set<number>();
    draft.boxes.forEach((_, i) => {
      if (hiddenKeys.has(boxKey(i))) set.add(i);
    });
    return set;
  };

  const polygonHidden = (poly: SegPolygon, idx: number): boolean => {
    const key = poly.id ? polygonKey(poly.id) : `polygon:${idx}`;
    return hiddenKeys.has(key);
  };

  const polygonLocked = (poly: SegPolygon, idx: number): boolean => {
    const key = poly.id ? polygonKey(poly.id) : `polygon:${idx}`;
    return lockedKeys.has(key);
  };

  const findVertexHit = (
    info: { lx: number; ly: number; tf: CanvasTransform },
    includeLocked: boolean,
  ): { polygonId: string; ptIdx: number; locked: boolean } | null => {
    const tryPoly = (poly: SegPolygon, idx: number): { polygonId: string; ptIdx: number; locked: boolean } | null => {
      if (!poly.id || polygonHidden(poly, idx) || poly.points.length === 0) return null;
      const locked = polygonLocked(poly, idx);
      if (locked && !includeLocked) return null;
      const ptIdx = hitTestPolyVertex(poly, info.lx, info.ly, info.tf, 11);
      return ptIdx >= 0 ? { polygonId: poly.id, ptIdx, locked } : null;
    };
    if (selectedTarget?.kind === 'polygon') {
      const hit = findPolygonById(draft.polygons, selectedTarget.id);
      if (hit) {
        const res = tryPoly(hit.polygon, hit.index);
        if (res) return res;
      }
    }
    for (let i = draft.polygons.length - 1; i >= 0; i--) {
      if (selectedTarget?.kind === 'polygon' && draft.polygons[i].id === selectedTarget.id) continue;
      const res = tryPoly(draft.polygons[i], i);
      if (res) return res;
    }
    return null;
  };

  const findBoxHandleHit = (
    info: { lx: number; ly: number; tf: CanvasTransform },
    includeLocked: boolean,
  ): { idx: number; kind: HandleKind; locked: boolean } | null => {
    const tryBox = (idx: number): { idx: number; kind: HandleKind; locked: boolean } | null => {
      const box = draft.boxes[idx];
      if (!box || hiddenKeys.has(boxKey(idx))) return null;
      const locked = lockedKeys.has(boxKey(idx));
      if (locked && !includeLocked) return null;
      const kind = hitTestBoxHandle(box, info.lx, info.ly, info.tf, 9);
      return kind ? { idx, kind, locked } : null;
    };
    if (selectedTarget?.kind === 'box') {
      const res = tryBox(selectedTarget.idx);
      if (res) return res;
    }
    for (let i = draft.boxes.length - 1; i >= 0; i--) {
      if (selectedTarget?.kind === 'box' && selectedTarget.idx === i) continue;
      const res = tryBox(i);
      if (res) return res;
    }
    return null;
  };

  const hitBrushAt = (norm: [number, number]): { id: string; locked: boolean } | null => {
    if (activeItemId === null) return null;
    for (let i = draft.brush_masks.length - 1; i >= 0; i--) {
      const b = draft.brush_masks[i];
      if (!b.id || hiddenKeys.has(brushKey(b.id))) continue;
      let entry;
      try {
        entry = getBrushBitmapEntry(activeItemId, b);
      } catch {
        continue;
      }
      const px = Math.max(0, Math.min(entry.width - 1, Math.floor(norm[0] * entry.width)));
      const py = Math.max(0, Math.min(entry.height - 1, Math.floor(norm[1] * entry.height)));
      if (entry.bits[py * entry.width + px]) {
        return { id: b.id, locked: lockedKeys.has(brushKey(b.id)) };
      }
    }
    return null;
  };

  const hitPolygonAt = (norm: [number, number]): { id: string; locked: boolean } | null => {
    const hiddenSet = new Set<number>();
    draft.polygons.forEach((p, i) => {
      if (polygonHidden(p, i)) hiddenSet.add(i);
    });
    const idx = hitTestPolygonBody(draft.polygons, hiddenSet, norm);
    if (idx < 0) return null;
    const poly = draft.polygons[idx];
    if (!poly.id) return null;
    return { id: poly.id, locked: polygonLocked(poly, idx) };
  };

  const hitSegTargetAt = (
    norm: [number, number],
  ): { kind: 'brush'; id: string } | { kind: 'polygon'; id: string } | null => {
    // Brush bitmaps composite after polygons, so they are visually on top for canvas picking.
    const brushHit = hitBrushAt(norm);
    if (brushHit) return { kind: 'brush', id: brushHit.id };
    const polyHit = hitPolygonAt(norm);
    if (polyHit) return { kind: 'polygon', id: polyHit.id };
    return null;
  };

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
      gestureItemIdRef.current = activeItemId;
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // ignore: capture is best-effort (e.g. pointer already released)
      }
    };

    const info = getLocalAndTransform(e.clientX, e.clientY);

    // Alt+click on a polygon vertex deletes it (min-3 guard), before Alt+drag pan handling.
    if (e.button === 0 && e.altKey && isSeg && tool === 'edit' && info) {
      const vertexHit = findVertexHit(info, true);
      if (vertexHit) {
        e.preventDefault();
        if (!vertexHit.locked && !lockedByOther) {
          deletePolygonVertex(vertexHit.polygonId, vertexHit.ptIdx);
        }
        return;
      }
    }

    // Middle-click, Shift+drag or Alt+drag pans in any mode
    if (e.button === 1 || (e.button === 0 && (e.altKey || e.shiftKey))) {
      e.preventDefault();
      capturePointer();
      dragRef.current = { kind: 'pan', startX: e.clientX, startY: e.clientY, origPan: { ...pan } };
      setCanvasCursor('grabbing');
      return;
    }
    if (e.button !== 0 || lockedByOther) return;
    if (!info) return;

    if (isSeg && (tool === 'brush' || tool === 'eraser')) {
      const targetId = brush.beginStroke(info.norm, tool === 'eraser');
      if (targetId) {
        capturePointer();
        dragRef.current = { kind: 'brush-stroke', targetId };
      }
      return;
    }
    if (tool === 'brush' || tool === 'eraser') return;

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
      setSelectedTarget(null);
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

    // Edit Mode: check handles / vertices first (selected first, then any visible shape), then bodies
    if (!isSeg) {
      const handleHit = findBoxHandleHit(info, false);
      if (handleHit) {
        setSelectedTarget({ kind: 'box', idx: handleHit.idx });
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
      const hitIdx = hitTestBoxBody(draft.boxes, hiddenBoxSet(), info.norm);
      if (hitIdx >= 0) {
        setSelectedTarget({ kind: 'box', idx: hitIdx });
        // Locked regions may be selected for inspection but never moved or resized.
        if (lockedKeys.has(boxKey(hitIdx))) return;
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
      setSelectedTarget(null);
      return;
    }

    // Seg Edit Mode — vertex drag
    const vertexHit = findVertexHit(info, false);
    if (vertexHit) {
      setSelectedTarget({ kind: 'polygon', id: vertexHit.polygonId });
      setCanvasCursor('move');
      capturePointer();
      dragRef.current = {
        kind: 'move-vertex',
        polygonId: vertexHit.polygonId,
        ptIdx: vertexHit.ptIdx,
        origDraft: cloneLabelState(draft),
        moved: false,
      };
      return;
    }

    // Selected polygon edge click inserts a vertex at the projected segment point.
    if (selectedTarget?.kind === 'polygon') {
      const hit = findPolygonById(draft.polygons, selectedTarget.id);
      if (hit && !polygonHidden(hit.polygon, hit.index) && !polygonLocked(hit.polygon, hit.index)) {
        const edgeHit = hitTestPolygonEdge(hit.polygon, info.lx, info.ly, info.tf, 8);
        if (edgeHit) {
          insertPolygonVertex(selectedTarget.id, edgeHit.segIdx, edgeHit.point);
          return;
        }
      }
    }

    // Body: brush regions are on top of polygons and are selected by edit-click (then painted via
    // brush/eraser tool). Locked bodies may be selected but not moved.
    const brushHit = hitBrushAt(info.norm);
    if (brushHit) {
      setSelectedTarget({ kind: 'brush', id: brushHit.id });
      return;
    }
    const polyHit = hitPolygonAt(info.norm);
    if (polyHit) {
      setSelectedTarget({ kind: 'polygon', id: polyHit.id });
      if (polyHit.locked) return;
      const hit = findPolygonById(draft.polygons, polyHit.id);
      if (!hit) return;
      capturePointer();
      dragRef.current = {
        kind: 'move-poly',
        polygonId: polyHit.id,
        start: info.norm,
        origPoly: { ...hit.polygon, points: hit.polygon.points.map(([x, y]) => [x, y]) },
        origDraft: cloneLabelState(draft),
        moved: false,
      };
      return;
    }
    setSelectedTarget(null);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const info = getLocalAndTransform(e.clientX, e.clientY);
    if (info) {
      setCursorLocal({ x: info.lx, y: info.ly });
      setCursorNorm(info.norm);
    }

    const d = dragRef.current;
    if (d) {
      const invalidated = dragInvalidated(d);
      if (invalidated) {
        invalidateActiveDrag(d, invalidated);
        return;
      }
      if (d.kind === 'pan') {
        setPan({ x: d.origPan.x + (e.clientX - d.startX), y: d.origPan.y + (e.clientY - d.startY) });
        return;
      }
      if (!info) return;
      if (d.kind === 'brush-stroke') {
        brush.continueStroke(info.norm);
        return;
      }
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
        const prev = draftAccess.read();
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
        draftAccess.write(next);
        setDraft(next);
      } else if (d.kind === 'resize-box') {
        d.moved = true;
        const resized = applyBoxResize(d.orig, d.handle, info.norm);
        const prev = draftAccess.read();
        const next = {
          ...prev,
          boxes: prev.boxes.map((b, i) => (i === d.idx ? resized : b)),
        };
        draftAccess.write(next);
        setDraft(next);
      } else if (d.kind === 'move-vertex') {
        d.moved = true;
        const prev = draftAccess.read();
        const next = {
          ...prev,
          polygons: prev.polygons.map((p) =>
            p.id === d.polygonId
              ? { ...p, points: p.points.map((pt, vi) => (vi === d.ptIdx ? info.norm : pt)) }
              : p,
          ),
        };
        draftAccess.write(next);
        setDraft(next);
      } else if (d.kind === 'move-poly') {
        const dx = info.norm[0] - d.start[0];
        const dy = info.norm[1] - d.start[1];
        d.moved = true;
        const prev = draftAccess.read();
        const next = {
          ...prev,
          polygons: prev.polygons.map((p) =>
            p.id === d.polygonId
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
        draftAccess.write(next);
        setDraft(next);
      }
      return;
    }

    // Hover feedback when not dragging
    if (!info) return;
    if (lockedByOther) {
      setHoverHandle(null);
      setHoverVertex(null);
      setHoverEdge(null);
      if (isSeg) {
        const target = hitSegTargetAt(info.norm);
        setHoverTarget(target);
      } else {
        const hit = hitTestBoxBody(draft.boxes, hiddenBoxSet(), info.norm);
        setHoverTarget(hit >= 0 ? { kind: 'box', idx: hit } : null);
      }
      setCanvasCursor('default');
      return;
    }
    if (tool === 'draw') {
      setHoverTarget(null);
      setHoverHandle(null);
      setHoverVertex(null);
      setHoverEdge(null);
      setCanvasCursor('crosshair');
      return;
    }
    if (tool === 'brush' || tool === 'eraser') {
      setHoverTarget(null);
      setHoverHandle(null);
      setHoverVertex(null);
      setHoverEdge(null);
      setCanvasCursor('none');
      return;
    }

    if (!isSeg) {
      const handleHit = findBoxHandleHit(info, false);
      if (handleHit) {
        setHoverTarget({ kind: 'box', idx: handleHit.idx });
        setHoverHandle({ idx: handleHit.idx, kind: handleHit.kind });
        setHoverVertex(null);
        setHoverEdge(null);
        setCanvasCursor(HANDLE_CURSOR[handleHit.kind]);
        return;
      }
      setHoverHandle(null);
      setHoverVertex(null);
      setHoverEdge(null);
      const hit = hitTestBoxBody(draft.boxes, hiddenBoxSet(), info.norm);
      setHoverTarget(hit >= 0 ? { kind: 'box', idx: hit } : null);
      setCanvasCursor(hit >= 0 && !lockedKeys.has(boxKey(hit)) ? 'move' : 'default');
    } else {
      setHoverHandle(null);
      const vertexHit = findVertexHit(info, false);
      if (vertexHit) {
        setHoverTarget({ kind: 'polygon', id: vertexHit.polygonId });
        setHoverVertex({ polygonId: vertexHit.polygonId, ptIdx: vertexHit.ptIdx });
        setHoverEdge(null);
        setCanvasCursor('move');
        return;
      }
      setHoverVertex(null);

      // Edge-hover anchor on the selected unlocked visible polygon
      if (selectedTarget?.kind === 'polygon') {
        const hit = findPolygonById(draft.polygons, selectedTarget.id);
        if (hit && !polygonHidden(hit.polygon, hit.index) && !polygonLocked(hit.polygon, hit.index)) {
          const edge = hitTestPolygonEdge(hit.polygon, info.lx, info.ly, info.tf, 8);
          if (edge) {
            setHoverTarget({ kind: 'polygon', id: selectedTarget.id });
            setHoverEdge({ polygonId: selectedTarget.id, segIdx: edge.segIdx, point: edge.point });
            setCanvasCursor('crosshair');
            return;
          }
        }
      }
      setHoverEdge(null);

      const brushHit = hitBrushAt(info.norm);
      if (brushHit) {
        setHoverTarget({ kind: 'brush', id: brushHit.id });
        setCanvasCursor(brushHit.locked ? 'default' : 'pointer');
        return;
      }
      const polyHit = hitPolygonAt(info.norm);
      if (polyHit) {
        setHoverTarget({ kind: 'polygon', id: polyHit.id });
        setCanvasCursor(polyHit.locked ? 'default' : 'move');
        return;
      }
      setHoverTarget(null);
      setCanvasCursor('default');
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

    // A stale pointerup after lock loss or an item switch must not finalize/commit the gesture.
    const invalidated = dragInvalidated(d);
    if (invalidated) {
      finishGesture(d, { restoreDraft: !invalidated.itemStale, blocked: invalidated.blocked });
      if (d.kind !== 'pan') {
        setTwoClickAnchor(null);
        setDrawingPoly([]);
      }
      return;
    }

    if (d.kind === 'pan') {
      setCanvasCursor(cursorForTool());
      return;
    }
    if (d.kind === 'brush-stroke') {
      brush.endStroke();
      setCanvasCursor(cursorForTool());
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
        commitDraft(draftAccess.read(), d.origDraft);
      }
    }
    void e;
  };

  const handlePointerCancel = (e: React.PointerEvent<HTMLCanvasElement>) => {
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // ignore: capture may already be gone
    }
    const d = dragRef.current;
    dragRef.current = null;
    if (!d) return;

    // Preserve pointercancel semantics: cancel the pending gesture and restore pre-gesture state
    // without committing an undo entry.
    finishGesture(d, { restoreDraft: true, blocked: false });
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
    if (isSeg) {
      const target = hitSegTargetAt(info.norm);
      if (target) {
        setSelectedTarget(target);
        const locked =
          target.kind === 'brush' ? lockedKeys.has(brushKey(target.id)) : lockedKeys.has(polygonKey(target.id));
        if (locked) return;
        openPickerForShape(target, e.clientX, e.clientY, false, true);
      }
      return;
    }
    const hit = hitTestBoxBody(draft.boxes, hiddenBoxSet(), info.norm);
    if (hit >= 0) {
      const target: ShapeTarget = { kind: 'box', idx: hit };
      setSelectedTarget(target);
      if (lockedKeys.has(boxKey(hit))) return;
      openPickerForShape(target, e.clientX, e.clientY, false, true);
    }
  };

  const handleDoubleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (isSeg && drawingPoly.length >= 3) {
      if (lockedByOther || !canvasReady) {
        // Drop the pending outline instead of finishing it while read-only/unloaded.
        setDrawingPoly([]);
        return;
      }
      finishPolygon();
      return;
    }
    if (tool === 'edit' && !lockedByOther && canvasReady) {
      const info = getLocalAndTransform(e.clientX, e.clientY);
      if (!info) return;
      if (isSeg) {
        const target = hitSegTargetAt(info.norm);
        if (target) {
          setSelectedTarget(target);
          const locked =
            target.kind === 'brush' ? lockedKeys.has(brushKey(target.id)) : lockedKeys.has(polygonKey(target.id));
          if (locked) return;
          openPickerForShape(target, e.clientX, e.clientY, false, true);
        }
        return;
      }
      const hit = hitTestBoxBody(draft.boxes, hiddenBoxSet(), info.norm);
      if (hit >= 0) {
        const target: ShapeTarget = { kind: 'box', idx: hit };
        setSelectedTarget(target);
        if (lockedKeys.has(boxKey(hit))) return;
        openPickerForShape(target, e.clientX, e.clientY, false, true);
      }
    }
  };

  return {
    handlePointerDown,
    handlePointerMove,
    handlePointerUp,
    handlePointerCancel,
    handleContextMenu,
    handleDoubleClick,
  };
}
