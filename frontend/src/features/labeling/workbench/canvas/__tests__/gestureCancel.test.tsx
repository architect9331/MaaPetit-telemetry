// @vitest-environment jsdom
import { useState } from 'react';
import type React from 'react';
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { DragStateOrNull, LabelState } from '../../types';
import type { DraftAccess } from '../../draft';
import { usePointerInteraction } from '../usePointerInteraction';
import { useShapeEditing } from '../useShapeEditing';
import { useBrushPainting } from '../useBrushPainting';
import type { BrushPainting } from '../useBrushPainting';
import {
  clearBrushBitmapCache,
  getBrushBitmapEntryById,
} from '../brushBitmapCache';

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

function makePointerArgs(overrides: Record<string, unknown> = {}) {
  const draft: LabelState = { boxes: [], polygons: [], brush_masks: [] };
  const setDraft = vi.fn();
  const commitDraft = vi.fn();
  const finalizeNewBox = vi.fn();
  const finishPolygon = vi.fn();
  const drawCanvas = vi.fn();
  const brush: BrushPainting = {
    beginStroke: vi.fn(() => 'b1'),
    continueStroke: vi.fn(),
    endStroke: vi.fn(),
    abortStroke: vi.fn(),
  };
  const state = {
    draft,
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
    setCanvasCursor: vi.fn(),
    tool: 'edit',
    twoClickAnchor: null,
    setTwoClickAnchor: vi.fn(),
    drawingPoly: [],
    setDrawingPoly: vi.fn(),
    labelPicker: null,
    pan: { x: 0, y: 0 },
    setPan: vi.fn(),
  } as unknown as Parameters<typeof usePointerInteraction>[0]['state'];
  const editing = {
    commitDraft,
    getLocalAndTransform: vi.fn(),
    openPickerForShape: vi.fn(),
    finalizeNewBox,
    finishPolygon,
    insertPolygonVertex: vi.fn(),
    deletePolygonVertex: vi.fn(),
    cancelNewPicker: vi.fn(),
  } as unknown as Parameters<typeof usePointerInteraction>[0]['editing'];
  return {
    draft,
    state,
    setDraft,
    commitDraft,
    finalizeNewBox,
    finishPolygon,
    drawCanvas,
    brush,
    editing,
    ...overrides,
  };
}

describe('read-only / item-switch mid-gesture interruption', () => {
  it('rolls back an in-progress box drag when lock is lost and ignores stale pointerup', () => {
    const before: LabelState = {
      boxes: [{ cls: 0, cx: 0.5, cy: 0.5, w: 0.2, h: 0.2 }],
      polygons: [],
      brush_masks: [],
    };
    const live: LabelState = {
      ...before,
      boxes: [{ ...before.boxes[0], cx: 0.7 }],
    };
    const draftAccess = makeDraftAccess(live);
    const args = makePointerArgs();
    const dragRef = {
      current: {
        kind: 'move-box',
        idx: 0,
        start: [0.5, 0.5],
        orig: { ...before.boxes[0] },
        origDraft: before,
        moved: true,
      } as DragStateOrNull,
    };
    const { result, rerender } = renderHook(
      ({ locked }: { locked: boolean }) =>
        usePointerInteraction({
          state: args.state,
          dragRef: dragRef as unknown as Parameters<typeof usePointerInteraction>[0]['dragRef'],
          draftAccess: draftAccess.access,
          isSeg: false,
          lockedByOther: locked,
          canvasReady: true,
          editing: args.editing,
          brush: args.brush,
          drawCanvas: args.drawCanvas,
          activeItemId: 1,
        }),
      { initialProps: { locked: false } },
    );

    rerender({ locked: true });

    expect(dragRef.current).toBeNull();
    expect(draftAccess.getCurrent()).toBe(before);
    expect(args.setDraft).toHaveBeenCalledWith(before);
    expect(args.commitDraft).not.toHaveBeenCalled();
    expect(args.drawCanvas).toHaveBeenCalled();
    expect(args.state.setCanvasCursor).toHaveBeenCalledWith('default');

    result.current.handlePointerUp({
      pointerId: 1,
      clientX: 10,
      clientY: 10,
      currentTarget: { hasPointerCapture: () => false, releasePointerCapture: vi.fn() },
    } as unknown as React.PointerEvent<HTMLCanvasElement>);
    expect(args.commitDraft).not.toHaveBeenCalled();
  });

  it('discards an in-progress create-box drag on readonly and never finalizes on stale pointerup', () => {
    const before: LabelState = { boxes: [], polygons: [], brush_masks: [] };
    const draftAccess = makeDraftAccess(before);
    const args = makePointerArgs();
    const dragRef = {
      current: {
        kind: 'create-box',
        start: [0.1, 0.1],
        cur: [0.4, 0.4],
        startClient: { x: 10, y: 10 },
        moved: true,
      } as DragStateOrNull,
    };
    const { result, rerender } = renderHook(
      ({ locked }: { locked: boolean }) =>
        usePointerInteraction({
          state: args.state,
          dragRef: dragRef as unknown as Parameters<typeof usePointerInteraction>[0]['dragRef'],
          draftAccess: draftAccess.access,
          isSeg: false,
          lockedByOther: locked,
          canvasReady: true,
          editing: args.editing,
          brush: args.brush,
          drawCanvas: args.drawCanvas,
          activeItemId: 1,
        }),
      { initialProps: { locked: false } },
    );

    rerender({ locked: true });
    expect(dragRef.current).toBeNull();
    expect(args.finalizeNewBox).not.toHaveBeenCalled();
    expect(args.state.setTwoClickAnchor).toHaveBeenCalledWith(null);

    result.current.handlePointerUp({
      pointerId: 1,
      clientX: 40,
      clientY: 40,
      currentTarget: { hasPointerCapture: () => false, releasePointerCapture: vi.fn() },
    } as unknown as React.PointerEvent<HTMLCanvasElement>);
    expect(args.finalizeNewBox).not.toHaveBeenCalled();
    expect(args.commitDraft).not.toHaveBeenCalled();
  });

  it('clears pending polygon vertices on readonly and refuses to finish/commit them', () => {
    const draft: LabelState = { boxes: [], polygons: [], brush_masks: [] };
    const draftAccess = makeDraftAccess(draft);
    const finishPolygon = vi.fn();
    const commitDraft = vi.fn();
    const dragRef = { current: null as DragStateOrNull };
    const { result, rerender } = renderHook(
      ({ locked }: { locked: boolean }) => {
        const [drawingPoly, setDrawingPoly] = useState<Array<[number, number]>>([]);
        const [twoClickAnchor, setTwoClickAnchor] = useState<[number, number] | null>(null);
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
          tool: 'draw',
          twoClickAnchor,
          setTwoClickAnchor,
          drawingPoly,
          setDrawingPoly,
          labelPicker: null,
          pan: { x: 0, y: 0 },
          setPan: vi.fn(),
        } as unknown as Parameters<typeof usePointerInteraction>[0]['state'];
        const pointer = usePointerInteraction({
          state,
          dragRef: dragRef as unknown as Parameters<typeof usePointerInteraction>[0]['dragRef'],
          draftAccess: draftAccess.access,
          isSeg: true,
          lockedByOther: locked,
          canvasReady: true,
          editing: {
            commitDraft,
            getLocalAndTransform: (clientX: number, clientY: number) => ({
              rect: { width: 100, height: 100 },
              tf: { ox: 0, oy: 0, drawW: 100, drawH: 100 },
              lx: clientX,
              ly: clientY,
              norm: [clientX / 100, clientY / 100] as [number, number],
            }),
            openPickerForShape: vi.fn(),
            finalizeNewBox: vi.fn(),
            finishPolygon,
            insertPolygonVertex: vi.fn(),
            deletePolygonVertex: vi.fn(),
            cancelNewPicker: vi.fn(),
          } as unknown as Parameters<typeof usePointerInteraction>[0]['editing'],
          brush: makePointerArgs().brush,
          drawCanvas: vi.fn(),
          activeItemId: 1,
        });
        return { pointer, drawingPoly };
      },
      { initialProps: { locked: false } },
    );
    const pointerEvent = (x: number) =>
      ({
        button: 0,
        pointerId: 1,
        clientX: x,
        clientY: x,
        altKey: false,
        shiftKey: false,
        preventDefault: vi.fn(),
        currentTarget: { setPointerCapture: vi.fn() },
      }) as unknown as React.PointerEvent<HTMLCanvasElement>;

    act(() => {
      result.current.pointer.handlePointerDown(pointerEvent(10));
      result.current.pointer.handlePointerDown(pointerEvent(50));
      result.current.pointer.handlePointerDown(pointerEvent(30));
    });
    expect(result.current.drawingPoly).toEqual([
      [0.1, 0.1],
      [0.5, 0.5],
      [0.3, 0.3],
    ]);

    rerender({ locked: true });
    expect(result.current.drawingPoly).toEqual([]);
    expect(draftAccess.getCurrent()).toBe(draft);
    expect(finishPolygon).not.toHaveBeenCalled();
    expect(commitDraft).not.toHaveBeenCalled();

    // Further input while read-only cannot add vertices or finish a stale polygon.
    act(() => {
      result.current.pointer.handlePointerDown(pointerEvent(20));
      result.current.pointer.handleDoubleClick({
        clientX: 20,
        clientY: 20,
        preventDefault: vi.fn(),
      } as unknown as React.MouseEvent<HTMLCanvasElement>);
    });
    expect(result.current.drawingPoly).toEqual([]);
    expect(finishPolygon).not.toHaveBeenCalled();
    expect(commitDraft).not.toHaveBeenCalled();
  });

  it('aborts an in-progress brush stroke when lock is lost and never commits on stale pointerup', () => {
    const draft: LabelState = { boxes: [], polygons: [], brush_masks: [] };
    const draftAccess = makeDraftAccess(draft);
    const args = makePointerArgs();
    const dragRef = {
      current: { kind: 'brush-stroke', targetId: 'b1' } as DragStateOrNull,
    };
    const { result, rerender } = renderHook(
      ({ locked }: { locked: boolean }) =>
        usePointerInteraction({
          state: args.state,
          dragRef: dragRef as unknown as Parameters<typeof usePointerInteraction>[0]['dragRef'],
          draftAccess: draftAccess.access,
          isSeg: true,
          lockedByOther: locked,
          canvasReady: true,
          editing: args.editing,
          brush: args.brush,
          drawCanvas: args.drawCanvas,
          activeItemId: 1,
        }),
      { initialProps: { locked: false } },
    );

    rerender({ locked: true });
    expect(dragRef.current).toBeNull();
    expect(args.brush.abortStroke).toHaveBeenCalledTimes(1);
    expect(args.brush.endStroke).not.toHaveBeenCalled();
    expect(args.drawCanvas).toHaveBeenCalled();

    result.current.handlePointerUp({
      pointerId: 1,
      currentTarget: { hasPointerCapture: () => false, releasePointerCapture: vi.fn() },
    } as unknown as React.PointerEvent<HTMLCanvasElement>);
    expect(args.brush.endStroke).not.toHaveBeenCalled();
    expect(args.editing.commitDraft).not.toHaveBeenCalled();
  });

  it('discards a drag on item switch without overwriting the new item draft', () => {
    const oldBefore: LabelState = {
      boxes: [{ cls: 0, cx: 0.5, cy: 0.5, w: 0.2, h: 0.2 }],
      polygons: [],
      brush_masks: [],
    };
    const newItemDraft: LabelState = {
      boxes: [{ cls: 1, cx: 0.2, cy: 0.2, w: 0.1, h: 0.1 }],
      polygons: [],
      brush_masks: [],
    };
    const draftAccess = makeDraftAccess(newItemDraft);
    const args = makePointerArgs();
    const dragRef = {
      current: {
        kind: 'move-box',
        idx: 0,
        start: [0.5, 0.5],
        orig: { ...oldBefore.boxes[0] },
        origDraft: oldBefore,
        moved: true,
      } as DragStateOrNull,
    };
    const { result, rerender } = renderHook(
      ({ itemId }: { itemId: number }) =>
        usePointerInteraction({
          state: args.state,
          dragRef: dragRef as unknown as Parameters<typeof usePointerInteraction>[0]['dragRef'],
          draftAccess: draftAccess.access,
          isSeg: false,
          lockedByOther: false,
          canvasReady: true,
          editing: args.editing,
          brush: args.brush,
          drawCanvas: args.drawCanvas,
          activeItemId: itemId,
        }),
      { initialProps: { itemId: 1 } },
    );

    rerender({ itemId: 2 });
    expect(dragRef.current).toBeNull();
    expect(draftAccess.getCurrent()).toBe(newItemDraft);
    expect(args.setDraft).not.toHaveBeenCalled();
    expect(args.commitDraft).not.toHaveBeenCalled();

    result.current.handlePointerUp({
      pointerId: 1,
      currentTarget: { hasPointerCapture: () => false, releasePointerCapture: vi.fn() },
    } as unknown as React.PointerEvent<HTMLCanvasElement>);
    expect(args.commitDraft).not.toHaveBeenCalled();
    expect(draftAccess.getCurrent()).toBe(newItemDraft);
  });
});

describe('brush painting live stroke lock cleanup', () => {
  it('aborts the stroke, clears the bitmap cache and releases autosave pause on lock loss', () => {
    clearBrushBitmapCache();
    const initial: LabelState = { boxes: [], polygons: [], brush_masks: [] };
    const draftAccess = makeDraftAccess(initial);
    const setDraft = vi.fn();
    const commitDraft = vi.fn();
    const openPickerNearNorm = vi.fn();
    const liveBrushRef = { current: null as null | { id: string; cls: number; width: number; height: number } };
    const strokeActiveRef = { current: false };
    const drawCanvas = vi.fn();
    const state = {
      draft: initial,
      setDraft,
      hiddenKeys: new Set(),
      lockedKeys: new Set(),
      selectedTarget: null,
      setSelectedTarget: vi.fn(),
      liveBrushRef,
      brushSize: 4,
      defaultClass: 0,
      useDefaultLabel: true,
    } as unknown as Parameters<typeof useBrushPainting>[0]['state'];
    const { result, rerender } = renderHook(
      ({ locked }: { locked: boolean }) =>
        useBrushPainting({
          state,
          draftAccess: draftAccess.access,
          strokeActiveRef,
          activeItemId: 1,
          itemWidth: 10,
          itemHeight: 10,
          imgRef: { current: { naturalWidth: 10, naturalHeight: 10 } as HTMLImageElement },
          lockedByOther: locked,
          canvasReady: true,
          editing: { commitDraft, openPickerNearNorm } as unknown as Parameters<
            typeof useBrushPainting
          >[0]['editing'],
          drawCanvas,
          notify: vi.fn(),
        }),
      { initialProps: { locked: false } },
    );

    let targetId: string | null = null;
    act(() => {
      targetId = result.current.beginStroke([0.5, 0.5], false);
    });
    expect(targetId).toBeTruthy();
    expect(strokeActiveRef.current).toBe(true);
    expect(liveBrushRef.current).not.toBeNull();
    expect(getBrushBitmapEntryById(1, targetId!)).toBeTruthy();

    rerender({ locked: true });
    expect(strokeActiveRef.current).toBe(false);
    expect(liveBrushRef.current).toBeNull();
    expect(getBrushBitmapEntryById(1, targetId!)).toBeUndefined();
    expect(drawCanvas).toHaveBeenCalled();

    act(() => {
      result.current.endStroke();
    });
    expect(commitDraft).not.toHaveBeenCalled();
    expect(setDraft).not.toHaveBeenCalled();
    clearBrushBitmapCache();
  });
});
