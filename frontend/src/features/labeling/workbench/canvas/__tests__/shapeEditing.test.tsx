// @vitest-environment jsdom
import { useCallback, useRef, useState } from 'react';
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { BrushMask, YoloBox } from '../../../../../api/types';
import type { DraftAccess } from '../../draft';
import type { LabelPickerState, LabelState, ShapeTarget } from '../../types';
import { useShapeEditing } from '../useShapeEditing';

function box(cls: number, cx: number): YoloBox {
  return { cls, cx, cy: 0.5, w: 0.2, h: 0.2 };
}

function polygon(id: string, cls = 0) {
  return {
    id,
    cls,
    points: [
      [0.1, 0.1],
      [0.5, 0.1],
      [0.3, 0.5],
    ] as Array<[number, number]>,
  };
}

function brushMask(id: string, cls = 0, data = 'AAID'): BrushMask {
  return { id, cls, mask: { format: 'rle', width: 4, height: 1, data } };
}

function emptyDraft(): LabelState {
  return { boxes: [], polygons: [], brush_masks: [] };
}

function makeInitial(overrides: Partial<LabelState> = {}): LabelState {
  return { ...emptyDraft(), ...overrides };
}

function useHarness(
  initialDraft: LabelState,
  initialUndo: LabelState[] = [],
  options: {
    lockedByOther?: boolean;
    canvasReady?: boolean;
    drawingPoly?: Array<[number, number]>;
  } = {},
) {
  const [draft, setDraftState] = useState(initialDraft);
  const [undoStack, setUndoStack] = useState<LabelState[]>(initialUndo);
  const [redoStack, setRedoStack] = useState<LabelState[]>([]);
  const [hiddenKeys, setHiddenKeys] = useState<Set<string>>(new Set());
  const [lockedKeys, setLockedKeys] = useState<Set<string>>(new Set());
  const [selectedTarget, setSelectedTarget] = useState<ShapeTarget | null>(null);
  const [labelPicker, setLabelPicker] = useState<LabelPickerState | null>(null);
  const [drawingPoly, setDrawingPoly] = useState<Array<[number, number]>>(
    options.drawingPoly ?? [],
  );
  const draftRef = useRef(initialDraft);
  const seqRef = useRef(0);
  const accessRef = useRef<DraftAccess | null>(null);
  if (!accessRef.current) {
    accessRef.current = {
      read: () => draftRef.current,
      write: (next) => {
        draftRef.current = next;
      },
      bumpEditSeq: () => {
        seqRef.current += 1;
        return seqRef.current;
      },
      getEditSeq: () => seqRef.current,
    };
  }
  const setDraft = useCallback((next: LabelState) => {
    draftRef.current = next;
    setDraftState(next);
  }, []);

  const state = {
    draft,
    setDraft,
    undoStack,
    setUndoStack,
    redoStack,
    setRedoStack,
    setIsDirty: vi.fn(),
    selectedTarget,
    setSelectedTarget,
    setHoverTarget: vi.fn(),
    setHoverHandle: vi.fn(),
    setHoverVertex: vi.fn(),
    setHoverEdge: vi.fn(),
    hiddenKeys,
    setHiddenKeys,
    lockedKeys,
    setLockedKeys,
    setLabelPicker,
    labelPicker,
    setPickerInput: vi.fn(),
    setDefaultClass: vi.fn(),
    useDefaultLabel: true,
    defaultClass: 0,
    setDrawingPoly,
    drawingPoly,
    zoom: 1,
    pan: { x: 0, y: 0 },
  } as unknown as Parameters<typeof useShapeEditing>[0]['state'];

  const editing = useShapeEditing({
    state,
    canvasRef: { current: null },
    draftAccess: accessRef.current,
    imgRef: { current: null },
    isSeg: false,
    lockedByOther: options.lockedByOther ?? false,
    canvasReady: options.canvasReady ?? true,
  });

  return {
    state,
    editing,
    access: accessRef.current,
    getDraft: () => draftRef.current,
    getSeq: () => seqRef.current,
  };
}

describe('shape picker lifecycle', () => {
  it('closes an existing-shape picker without touching draft/undo, and reclassifies with an undoable step', () => {
    for (const spec of [
      {
        target: { kind: 'polygon', id: 'poly_a' } as ShapeTarget,
        initial: makeInitial({ polygons: [polygon('poly_a', 0)] }),
        clsOf: (d: LabelState) => d.polygons[0].cls,
      },
      {
        target: { kind: 'brush', id: 'brush_a' } as ShapeTarget,
        initial: makeInitial({ brush_masks: [brushMask('brush_a', 0)] }),
        clsOf: (d: LabelState) => d.brush_masks[0].cls,
      },
      {
        target: { kind: 'box', idx: 0 } as ShapeTarget,
        initial: makeInitial({ boxes: [box(0, 0.5)] }),
        clsOf: (d: LabelState) => d.boxes[0].cls,
      },
    ]) {
      const { result, unmount } = renderHook(() => useHarness(spec.initial));
      act(() => {
        result.current.state.setLabelPicker({
          target: spec.target,
          x: 0,
          y: 0,
          isNew: false,
          canEditActions: true,
        });
      });
      act(() => {
        result.current.editing.cancelNewPicker();
      });
      expect(result.current.getDraft()).toBe(spec.initial);
      expect(result.current.state.undoStack).toHaveLength(0);
      expect(result.current.state.labelPicker).toBeNull();
      expect(result.current.getSeq()).toBe(0);

      act(() => {
        result.current.state.setLabelPicker({
          target: spec.target,
          x: 0,
          y: 0,
          isNew: false,
          canEditActions: true,
        });
      });
      act(() => {
        result.current.editing.assignShapeClass(spec.target, 2, true);
      });
      expect(spec.clsOf(result.current.getDraft())).toBe(2);
      expect(result.current.state.undoStack).toHaveLength(1);
      expect(result.current.getSeq()).toBe(1);
      expect(result.current.state.labelPicker).toBeNull();

      act(() => {
        result.current.editing.undo();
      });
      expect(spec.clsOf(result.current.getDraft())).toBe(0);
      unmount();
    }
  });

  it('treats existing shapes flagged isNew as existing: cancel is a no-op and assign forms an undo step', () => {
    const initial = makeInitial({ polygons: [polygon('poly_a', 0)] });
    const prior = makeInitial({ polygons: [polygon('poly_a', 0)] });
    const { result } = renderHook(() => useHarness(initial, [prior]));

    act(() => {
      result.current.state.setLabelPicker({
        target: { kind: 'polygon', id: 'poly_a' },
        x: 0,
        y: 0,
        isNew: true,
        canEditActions: true,
      });
    });
    act(() => {
      result.current.editing.cancelNewPicker();
    });
    expect(result.current.getDraft().polygons.map((p) => p.id)).toEqual(['poly_a']);
    expect(result.current.state.undoStack).toHaveLength(1);
    expect(result.current.state.labelPicker).toBeNull();

    act(() => {
      result.current.state.setLabelPicker({
        target: { kind: 'polygon', id: 'poly_a' },
        x: 0,
        y: 0,
        isNew: true,
        canEditActions: true,
      });
    });
    act(() => {
      result.current.editing.assignShapeClass({ kind: 'polygon', id: 'poly_a' }, 3, true);
    });
    expect(result.current.getDraft().polygons[0].cls).toBe(3);
    expect(result.current.state.undoStack).toHaveLength(2);
    act(() => {
      result.current.editing.undo();
    });
    expect(result.current.getDraft().polygons[0].cls).toBe(0);
  });

  it('never deletes an existing shape when isNew is set but no undo snapshot exists', () => {
    const initial = makeInitial({ polygons: [polygon('poly_a', 0)] });
    const { result } = renderHook(() => useHarness(initial));
    act(() => {
      result.current.state.setLabelPicker({
        target: { kind: 'polygon', id: 'poly_a' },
        x: 0,
        y: 0,
        isNew: true,
        canEditActions: true,
      });
    });
    act(() => {
      result.current.editing.cancelNewPicker();
    });
    expect(result.current.getDraft().polygons.map((p) => p.id)).toEqual(['poly_a']);
    expect(result.current.state.undoStack).toHaveLength(0);
    expect(result.current.state.labelPicker).toBeNull();
  });

  it('assigns a newly drawn shape without pushing a duplicate undo entry', () => {
    const prev = makeInitial({ polygons: [polygon('poly_a', 0)] });
    const current = makeInitial({ polygons: [polygon('poly_a', 0), polygon('poly_new', 0)] });
    const { result } = renderHook(() => useHarness(current, [prev]));

    act(() => {
      result.current.state.setLabelPicker({
        target: { kind: 'polygon', id: 'poly_new' },
        x: 0,
        y: 0,
        isNew: true,
        canEditActions: false,
      });
    });
    act(() => {
      result.current.editing.assignShapeClass({ kind: 'polygon', id: 'poly_new' }, 4, true);
    });
    expect(result.current.getDraft().polygons[1].cls).toBe(4);
    expect(result.current.state.undoStack).toHaveLength(1);
    expect(result.current.getSeq()).toBe(1);
    // A single undo removes the freshly drawn shape.
    act(() => {
      result.current.editing.undo();
    });
    expect(result.current.getDraft().polygons.map((p) => p.id)).toEqual(['poly_a']);
  });
});

describe('box view-state remapping across delete/undo/redo', () => {
  it('keeps hidden/locked keys on the surviving box across first/middle/end deletes and undo/redo', () => {
    const A = box(0, 0.2);
    const B = box(1, 0.5);
    const C = box(2, 0.8);
    const { result } = renderHook(() => useHarness(makeInitial({ boxes: [A, B, C] })));

    act(() => {
      result.current.state.setHiddenKeys(new Set(['box:2']));
      result.current.state.setLockedKeys(new Set(['box:2']));
    });
    // Delete middle B: C shifts from index 2 to 1 and stays hidden/locked.
    act(() => {
      result.current.editing.deleteShape({ kind: 'box', idx: 1 });
    });
    expect(result.current.getDraft().boxes.map((b) => b.cls)).toEqual([0, 2]);
    expect(result.current.state.hiddenKeys).toEqual(new Set(['box:1']));
    expect(result.current.state.lockedKeys).toEqual(new Set(['box:1']));

    act(() => {
      result.current.editing.undo();
    });
    expect(result.current.getDraft().boxes.map((b) => b.cls)).toEqual([0, 1, 2]);
    expect(result.current.state.hiddenKeys).toEqual(new Set(['box:2']));
    expect(result.current.state.lockedKeys).toEqual(new Set(['box:2']));

    act(() => {
      result.current.editing.redo();
    });
    expect(result.current.getDraft().boxes.map((b) => b.cls)).toEqual([0, 2]);
    expect(result.current.state.hiddenKeys).toEqual(new Set(['box:1']));
    expect(result.current.state.lockedKeys).toEqual(new Set(['box:1']));

    // Undo once more, then delete the last box A at index 0: C (index 1) shifts to 0.
    act(() => {
      result.current.editing.undo();
    });
    expect(result.current.getDraft().boxes.map((b) => b.cls)).toEqual([0, 1, 2]);
    act(() => {
      result.current.editing.deleteShape({ kind: 'box', idx: 0 });
    });
    expect(result.current.getDraft().boxes.map((b) => b.cls)).toEqual([1, 2]);
    expect(result.current.state.hiddenKeys).toEqual(new Set(['box:1']));
    act(() => {
      result.current.editing.undo();
    });
    expect(result.current.getDraft().boxes.map((b) => b.cls)).toEqual([0, 1, 2]);
    expect(result.current.state.hiddenKeys).toEqual(new Set(['box:2']));

    // Delete trailing C (index 2) while B is hidden: B's key (index 1) is untouched.
    act(() => {
      result.current.state.setHiddenKeys(new Set(['box:1']));
      result.current.state.setLockedKeys(new Set());
    });
    act(() => {
      result.current.editing.deleteShape({ kind: 'box', idx: 2 });
    });
    expect(result.current.getDraft().boxes.map((b) => b.cls)).toEqual([0, 1]);
    expect(result.current.state.hiddenKeys).toEqual(new Set(['box:1']));
    act(() => {
      result.current.editing.undo();
    });
    expect(result.current.state.hiddenKeys).toEqual(new Set(['box:1']));
  });

  it('remaps duplicate and draw appends correctly across undo/redo', () => {
    const A = box(0, 0.2);
    const B = box(1, 0.8);
    const { result } = renderHook(() => useHarness(makeInitial({ boxes: [A, B] })));

    act(() => {
      result.current.state.setHiddenKeys(new Set(['box:1']));
      // Lock A (not the duplicate source B) so the append is allowed.
      result.current.state.setLockedKeys(new Set(['box:0']));
    });
    // Existing B remains index 1 after appending a duplicate.
    act(() => {
      result.current.editing.duplicateShape({ kind: 'box', idx: 1 });
    });
    expect(result.current.getDraft().boxes).toHaveLength(3);
    expect(result.current.state.hiddenKeys).toEqual(new Set(['box:1']));
    expect(result.current.state.lockedKeys).toEqual(new Set(['box:0']));

    act(() => {
      result.current.editing.undo();
    });
    expect(result.current.getDraft().boxes).toHaveLength(2);
    expect(result.current.state.hiddenKeys).toEqual(new Set(['box:1']));

    act(() => {
      result.current.editing.redo();
    });
    expect(result.current.getDraft().boxes).toHaveLength(3);
    expect(result.current.state.hiddenKeys).toEqual(new Set(['box:1']));

    // Hide the appended box too, then undo drops that appended slot while keeping B's key.
    act(() => {
      result.current.state.setHiddenKeys(new Set(['box:1', 'box:2']));
    });
    act(() => {
      result.current.editing.undo();
    });
    expect(result.current.getDraft().boxes).toHaveLength(2);
    expect(result.current.state.hiddenKeys).toEqual(new Set(['box:1']));
  });

  it('keeps view keys aligned when a drawn box is appended and undone/redone', () => {
    const A = box(0, 0.2);
    const { result } = renderHook(() => useHarness(makeInitial({ boxes: [A] })));
    act(() => {
      result.current.state.setHiddenKeys(new Set(['box:0']));
    });
    act(() => {
      result.current.editing.finalizeNewBox([0.6, 0.6], [0.8, 0.8]);
    });
    expect(result.current.getDraft().boxes).toHaveLength(2);
    expect(result.current.state.hiddenKeys).toEqual(new Set(['box:0']));

    act(() => {
      result.current.state.setLockedKeys(new Set(['box:1']));
    });
    act(() => {
      result.current.editing.undo();
    });
    expect(result.current.getDraft().boxes).toHaveLength(1);
    expect(result.current.state.hiddenKeys).toEqual(new Set(['box:0']));
    // The appended box's lock slot disappears on undo.
    expect(result.current.state.lockedKeys).toEqual(new Set());

    act(() => {
      result.current.editing.redo();
    });
    expect(result.current.getDraft().boxes).toHaveLength(2);
    expect(result.current.state.hiddenKeys).toEqual(new Set(['box:0']));
  });

  it('remaps even when deleting one of two identical boxes', () => {
    const A = box(0, 0.5);
    const duplicate = { ...A };
    const { result } = renderHook(() => useHarness(makeInitial({ boxes: [A, duplicate] })));
    act(() => {
      result.current.state.setHiddenKeys(new Set(['box:1']));
    });
    act(() => {
      result.current.editing.deleteShape({ kind: 'box', idx: 0 });
    });
    expect(result.current.getDraft().boxes).toHaveLength(1);
    expect(result.current.state.hiddenKeys).toEqual(new Set(['box:0']));
    act(() => {
      result.current.editing.undo();
    });
    expect(result.current.state.hiddenKeys).toEqual(new Set(['box:1']));
  });
});

describe('finishPolygon read-only / canvas readiness guard', () => {
  const PENDING: Array<[number, number]> = [
    [0.1, 0.1],
    [0.6, 0.1],
    [0.6, 0.6],
  ];

  it('commits a pending polygon when editable (positive control)', () => {
    const initial = emptyDraft();
    const { result } = renderHook(() =>
      useHarness(initial, [], { drawingPoly: PENDING }),
    );
    act(() => {
      result.current.editing.finishPolygon();
    });
    expect(result.current.getDraft().polygons).toHaveLength(1);
    expect(result.current.getDraft().polygons[0].points).toEqual(PENDING);
    expect(result.current.state.undoStack).toHaveLength(1);
    expect(result.current.getSeq()).toBe(1);
    expect(result.current.state.drawingPoly).toEqual([]);
    expect(result.current.state.selectedTarget).not.toBeNull();
  });

  it('drops the pending polygon without committing after the lease becomes read-only', () => {
    const initial = makeInitial({ polygons: [polygon('poly_existing', 0)] });
    const { result, rerender } = renderHook(
      ({ locked, ready }: { locked: boolean; ready: boolean }) =>
        useHarness(initial, [], {
          drawingPoly: PENDING,
          lockedByOther: locked,
          canvasReady: ready,
        }),
      { initialProps: { locked: false, ready: true } },
    );

    // Lease lost between vertex placement and the finish button/shortcut.
    rerender({ locked: true, ready: true });
    act(() => {
      result.current.editing.finishPolygon();
    });
    expect(result.current.getDraft()).toBe(initial);
    expect(result.current.getDraft().polygons.map((p) => p.id)).toEqual(['poly_existing']);
    expect(result.current.state.undoStack).toHaveLength(0);
    expect(result.current.getSeq()).toBe(0);
    expect(result.current.state.drawingPoly).toEqual([]);
    expect(result.current.state.selectedTarget).toBeNull();
    expect(result.current.state.labelPicker).toBeNull();

    // Regaining edit access must not resurrect the dropped pending outline as a ghost shape.
    rerender({ locked: false, ready: true });
    act(() => {
      result.current.editing.finishPolygon();
    });
    expect(result.current.getDraft().polygons.map((p) => p.id)).toEqual(['poly_existing']);
    expect(result.current.state.undoStack).toHaveLength(0);
    expect(result.current.getSeq()).toBe(0);
  });

  it('blocks finishPolygon when the canvas/image is not ready', () => {
    const initial = emptyDraft();
    const { result } = renderHook(() =>
      useHarness(initial, [], { drawingPoly: PENDING, canvasReady: false }),
    );
    act(() => {
      result.current.editing.finishPolygon();
      result.current.editing.finishPolygon(PENDING);
    });
    expect(result.current.getDraft()).toBe(initial);
    expect(result.current.state.undoStack).toHaveLength(0);
    expect(result.current.getSeq()).toBe(0);
    expect(result.current.state.drawingPoly).toEqual([]);
    expect(result.current.state.selectedTarget).toBeNull();
  });

  it('blocks finalizeNewBox and direct commitDraft while read-only', () => {
    const initial = emptyDraft();
    const { result } = renderHook(() =>
      useHarness(initial, [], { lockedByOther: true }),
    );
    act(() => {
      result.current.editing.finalizeNewBox([0.1, 0.1], [0.4, 0.4]);
      result.current.editing.commitDraft({
        boxes: [box(0, 0.5)],
        polygons: [],
        brush_masks: [],
      });
    });
    expect(result.current.getDraft().boxes).toHaveLength(0);
    expect(result.current.state.undoStack).toHaveLength(0);
    expect(result.current.getSeq()).toBe(0);
  });
});
