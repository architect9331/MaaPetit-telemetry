// @vitest-environment jsdom
import type React from 'react';
import { renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { DragStateOrNull, LabelState } from '../../types';
import type { DraftAccess } from '../../draft';
import { usePointerInteraction } from '../usePointerInteraction';
import { useShapeEditing } from '../useShapeEditing';
import type { BrushPainting } from '../useBrushPainting';

function makeDraftAccess(initial: LabelState) {
  let current = initial;
  let seq = 7;
  const access: DraftAccess = {
    read: () => current,
    write: (next) => {
      current = next;
    },
    bumpEditSeq: vi.fn(() => {
      seq += 1;
      return seq;
    }),
    getEditSeq: () => seq,
  };
  return { access, bumpEditSeq: access.bumpEditSeq as ReturnType<typeof vi.fn>, getCurrent: () => current, setCurrent: (v: LabelState) => { current = v; } };
}

describe('gesture cancellation', () => {
  it('restores the pre-gesture draft and never commits on pointercancel', () => {
    const before: LabelState = {
      boxes: [],
      polygons: [{ id: 'p1', cls: 0, points: [[0.1, 0.1], [0.5, 0.1], [0.5, 0.5]] }],
      brush_masks: [],
    };
    const live: LabelState = {
      ...before,
      polygons: [{ id: 'p1', cls: 0, points: [[0.2, 0.2], [0.6, 0.2], [0.6, 0.6]] }],
    };
    const draftAccess = makeDraftAccess(live);
    const dragRef = { current: { kind: 'move-poly', polygonId: 'p1', start: [0.1, 0.1], origPoly: before.polygons[0], origDraft: before, moved: true } as DragStateOrNull };
    const setDraft = vi.fn();
    const setPan = vi.fn();
    const setCanvasCursor = vi.fn();
    const drawCanvas = vi.fn();
    const commitDraft = vi.fn();
    const brush = {
      beginStroke: vi.fn(),
      continueStroke: vi.fn(),
      endStroke: vi.fn(),
      abortStroke: vi.fn(),
    } satisfies BrushPainting;
    const state = {
      draft: live,
      setDraft,
      hiddenKeys: new Set(),
      lockedKeys: new Set(),
      selectedTarget: null,
      setSelectedTarget: vi.fn(),
      setHoverTarget: vi.fn(),
      setHoverHandle: vi.fn(),
      setHoverVertex: vi.fn(),
      setHoverEdge: vi.fn(),
      setCursorLocal: vi.fn(),
      setCursorNorm: vi.fn(),
      setCanvasCursor,
      tool: 'edit',
      twoClickAnchor: null,
      setTwoClickAnchor: vi.fn(),
      drawingPoly: [],
      setDrawingPoly: vi.fn(),
      labelPicker: null,
      pan: { x: 5, y: 5 },
      setPan,
    } as unknown as Parameters<typeof usePointerInteraction>[0]['state'];
    const { result } = renderHook(() =>
      usePointerInteraction({
        state,
        dragRef: dragRef as unknown as Parameters<typeof usePointerInteraction>[0]['dragRef'],
        draftAccess: draftAccess.access,
        isSeg: true,
        lockedByOther: false,
        canvasReady: true,
        editing: {
          commitDraft,
          getLocalAndTransform: vi.fn(),
          openPickerForShape: vi.fn(),
          finalizeNewBox: vi.fn(),
          finishPolygon: vi.fn(),
          insertPolygonVertex: vi.fn(),
          deletePolygonVertex: vi.fn(),
          cancelNewPicker: vi.fn(),
        } as unknown as Parameters<typeof usePointerInteraction>[0]['editing'],
        brush,
        drawCanvas,
        activeItemId: 1,
      }),
    );

    result.current.handlePointerCancel({
      pointerId: 1,
      currentTarget: { hasPointerCapture: () => true, releasePointerCapture: vi.fn() },
    } as unknown as React.PointerEvent<HTMLCanvasElement>);

    expect(dragRef.current).toBeNull();
    expect(draftAccess.getCurrent()).toBe(before);
    expect(setDraft).toHaveBeenCalledWith(before);
    expect(commitDraft).not.toHaveBeenCalled();
    expect(drawCanvas).toHaveBeenCalledTimes(1);
  });

  it('aborts an in-progress brush stroke and repaints on pointercancel', () => {
    const draft: LabelState = { boxes: [], polygons: [], brush_masks: [] };
    const draftAccess = makeDraftAccess(draft);
    const dragRef = { current: { kind: 'brush-stroke', targetId: 'b1' } as DragStateOrNull };
    const drawCanvas = vi.fn();
    const brush = {
      beginStroke: vi.fn(() => 'b1'),
      continueStroke: vi.fn(),
      endStroke: vi.fn(),
      abortStroke: vi.fn(),
    } satisfies BrushPainting;
    const state = {
      draft,
      setDraft: vi.fn(),
      hiddenKeys: new Set(),
      lockedKeys: new Set(),
      selectedTarget: null,
      setSelectedTarget: vi.fn(),
      setHoverTarget: vi.fn(),
      setHoverHandle: vi.fn(),
      setHoverVertex: vi.fn(),
      setHoverEdge: vi.fn(),
      setCursorLocal: vi.fn(),
      setCursorNorm: vi.fn(),
      setCanvasCursor: vi.fn(),
      tool: 'brush',
      twoClickAnchor: null,
      setTwoClickAnchor: vi.fn(),
      drawingPoly: [],
      setDrawingPoly: vi.fn(),
      labelPicker: null,
      pan: { x: 0, y: 0 },
      setPan: vi.fn(),
    } as unknown as Parameters<typeof usePointerInteraction>[0]['state'];
    const { result } = renderHook(() =>
      usePointerInteraction({
        state,
        dragRef: dragRef as unknown as Parameters<typeof usePointerInteraction>[0]['dragRef'],
        draftAccess: draftAccess.access,
        isSeg: true,
        lockedByOther: false,
        canvasReady: true,
        editing: {
          commitDraft: vi.fn(),
          getLocalAndTransform: vi.fn(),
          openPickerForShape: vi.fn(),
          finalizeNewBox: vi.fn(),
          finishPolygon: vi.fn(),
          insertPolygonVertex: vi.fn(),
          deletePolygonVertex: vi.fn(),
          cancelNewPicker: vi.fn(),
        } as unknown as Parameters<typeof usePointerInteraction>[0]['editing'],
        brush,
        drawCanvas,
        activeItemId: 1,
      }),
    );

    result.current.handlePointerCancel({
      pointerId: 1,
      currentTarget: { hasPointerCapture: () => false, releasePointerCapture: vi.fn() },
    } as unknown as React.PointerEvent<HTMLCanvasElement>);

    expect(dragRef.current).toBeNull();
    expect(brush.abortStroke).toHaveBeenCalledTimes(1);
    expect(brush.endStroke).not.toHaveBeenCalled();
    expect(drawCanvas).toHaveBeenCalledTimes(1);
  });

  it('cancelNewPicker rolls back a new shape, bumps edit seq and keeps prior dirty state', () => {
    const prev: LabelState = {
      boxes: [],
      polygons: [{ id: 'p1', cls: 0, points: [[0.1, 0.1], [0.5, 0.1], [0.5, 0.5]] }],
      brush_masks: [],
    };
    const current: LabelState = {
      ...prev,
      polygons: [...prev.polygons, { id: 'new', cls: 0, points: [[0.2, 0.2], [0.6, 0.2], [0.6, 0.6]] }],
    };
    const draftAccess = makeDraftAccess(current);
    const setDraft = vi.fn();
    const setUndoStack = vi.fn();
    const setIsDirty = vi.fn();
    const setLabelPicker = vi.fn();
    const state = {
      draft: current,
      setDraft,
      undoStack: [prev],
      setUndoStack,
      redoStack: [],
      setRedoStack: vi.fn(),
      setIsDirty,
      setSelectedTarget: vi.fn(),
      setHoverTarget: vi.fn(),
      setHoverHandle: vi.fn(),
      setHoverVertex: vi.fn(),
      setHoverEdge: vi.fn(),
      setHiddenKeys: vi.fn(),
      setLockedKeys: vi.fn(),
      setLabelPicker,
      labelPicker: {
        target: { kind: 'polygon' as const, id: 'new' },
        x: 0,
        y: 0,
        isNew: true,
        canEditActions: true,
      },
      setPickerInput: vi.fn(),
      setDefaultClass: vi.fn(),
      useDefaultLabel: true,
      defaultClass: 0,
      setDrawingPoly: vi.fn(),
      drawingPoly: [],
      zoom: 1,
      pan: { x: 0, y: 0 },
    } as unknown as Parameters<typeof useShapeEditing>[0]['state'];
    const { result } = renderHook(() =>
      useShapeEditing({
        state,
        canvasRef: { current: null },
        draftAccess: draftAccess.access,
        imgRef: { current: null },
        isSeg: true,
        lockedByOther: false,
        canvasReady: true,
      }),
    );

    result.current.cancelNewPicker();

    expect(draftAccess.getCurrent()).toBe(prev);
    expect(setDraft).toHaveBeenCalledWith(prev);
    expect(draftAccess.bumpEditSeq).toHaveBeenCalledTimes(1);
    expect(setIsDirty).toHaveBeenCalledWith(false);
    expect(setLabelPicker).toHaveBeenCalledWith(null);
  });
});
