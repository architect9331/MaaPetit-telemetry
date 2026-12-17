// @vitest-environment jsdom
import { cleanup, fireEvent, render, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DatasetInfo, DatasetClassSpec } from '../../../../../api/types';
import type { WorkbenchState } from '../../session';
import { useKeyboardShortcuts } from '../useKeyboardShortcuts';
import { AnnotationPanel } from '../../ui/AnnotationPanel';
import type { LabelState, ShapeTarget } from '../../types';

function makeShortcutState(
  overrides: Record<string, unknown> = {},
): Parameters<typeof useKeyboardShortcuts>[0]['state'] {
  const state = {
    pendingSwitchId: null,
    shortcutsOpen: false,
    historyOpen: false,
    classesModalOpen: false,
    conflictModal: null,
    labelPicker: null,
    tool: 'edit',
    selectedTarget: null,
    drawingPoly: [],
    twoClickAnchor: null,
    defaultClass: 0,
    setTool: vi.fn(),
    setBrushSize: vi.fn(),
    setHoverTarget: vi.fn(),
    setHoverHandle: vi.fn(),
    setHoverVertex: vi.fn(),
    setHoverEdge: vi.fn(),
    setHiddenKeys: vi.fn(),
    setLockedKeys: vi.fn(),
    setTwoClickAnchor: vi.fn(),
    setDrawingPoly: vi.fn(),
    setSelectedTarget: vi.fn(),
    setDefaultClass: vi.fn(),
    setZoom: vi.fn(),
    setPan: vi.fn(),
    setShowMaskOverlay: vi.fn(),
    ...overrides,
  };
  return state as unknown as Parameters<typeof useKeyboardShortcuts>[0]['state'];
}

function setupShortcuts({
  isSeg = true,
  stateOverrides = {},
  lockedByOther = false,
  verifyBlocked = false,
}: {
  isSeg?: boolean;
  stateOverrides?: Record<string, unknown>;
  lockedByOther?: boolean;
  verifyBlocked?: boolean;
} = {}) {
  const verifyAndNext = vi.fn(() => Promise.resolve());
  const deleteShape = vi.fn();
  const state = makeShortcutState(stateOverrides);
  const editing = {
    undo: vi.fn(),
    redo: vi.fn(),
    assignShapeClass: vi.fn(),
    cancelNewPicker: vi.fn(),
    duplicateShape: vi.fn(),
    deleteShape,
    finishPolygon: vi.fn(),
  } as unknown as Parameters<typeof useKeyboardShortcuts>[0]['editing'];
  renderHook(() =>
    useKeyboardShortcuts({
      state,
      classes: [],
      isSeg,
      lockedByOther,
      verifyBlocked,
      canvasReady: true,
      editing,
      commands: {
        saveDraftNow: vi.fn(() => Promise.resolve(true)),
        goPrev: vi.fn(),
        goNext: vi.fn(),
        claimNextAndSelect: vi.fn(() => Promise.resolve()),
        verifyAndNext,
        actualSize: vi.fn(),
      },
    }),
  );
  return { verifyAndNext, deleteShape, state };
}

afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
});

function makeCanvas() {
  const canvas = document.createElement('div');
  canvas.setAttribute('role', 'application');
  canvas.tabIndex = 0;
  document.body.appendChild(canvas);
  return canvas;
}

describe('region list keyboard ownership', () => {
  it('does not let Space/Delete on a role=option row trigger canvas shortcuts', () => {
    const { verifyAndNext, deleteShape } = setupShortcuts();
    const option = document.createElement('div');
    option.setAttribute('role', 'option');
    option.tabIndex = 0;
    document.body.appendChild(option);

    fireEvent.keyDown(option, { key: ' ', code: 'Space' });
    fireEvent.keyDown(option, { key: 'Delete' });
    fireEvent.keyDown(option, { key: 'Backspace' });
    fireEvent.keyDown(option, { key: 'Enter' });

    expect(verifyAndNext).not.toHaveBeenCalled();
    expect(deleteShape).not.toHaveBeenCalled();

    // Positive control: the same keys still work when focus is on the canvas.
    const canvas = document.createElement('div');
    canvas.setAttribute('role', 'application');
    canvas.tabIndex = 0;
    document.body.appendChild(canvas);
    fireEvent.keyDown(canvas, { key: ' ', code: 'Space' });
    expect(verifyAndNext).toHaveBeenCalledTimes(1);
  });

  it('AnnotationPanel rows select/delete without bubbling to global shortcuts', () => {
    const onSelectRow = vi.fn();
    const onDelete = vi.fn();
    const windowKeydown = vi.fn();
    window.addEventListener('keydown', windowKeydown);

    const draft: LabelState = {
      boxes: [],
      polygons: [{ id: 'poly-1', cls: 0, points: [[0.1, 0.1], [0.8, 0.1], [0.5, 0.8]] }],
      brush_masks: [],
    };
    const classes: DatasetClassSpec[] = [{ id: 0, name: 'cat', label: 'cat', color: [255, 0, 0, 255] }];
    const dataset = { id: 'ds1', classes, task_type: 'seg' } as DatasetInfo;

    const { getAllByRole } = render(
      <AnnotationPanel
        dataset={dataset}
        useDefaultLabel={true}
        onUseDefaultLabelChange={vi.fn()}
        defaultClass={0}
        onDefaultClassChange={vi.fn()}
        autoSave={true}
        onAutoSaveChange={vi.fn()}
        onOpenClassesModal={vi.fn()}
        isSeg={true}
        shapesCount={1}
        allHidden={false}
        draft={draft}
        imgRes={{ w: 640, h: 480 }}
        hiddenKeys={new Set()}
        lockedKeys={new Set()}
        selectedTarget={null}
        lockedByOther={false}
        clsLabelOf={() => 'cat'}
        onToggleHideAll={vi.fn()}
        onToggleHidden={vi.fn()}
        onToggleLocked={vi.fn()}
        onSelectRow={onSelectRow}
        onOpenShapePicker={vi.fn()}
        onDuplicate={vi.fn()}
        onDelete={onDelete}
      />,
    );

    const row = getAllByRole('option')[0];
    fireEvent.keyDown(row, { key: ' ', code: 'Space' });
    expect(onSelectRow).toHaveBeenCalledWith({ kind: 'polygon', id: 'poly-1' } satisfies ShapeTarget);
    expect(windowKeydown).not.toHaveBeenCalled();

    fireEvent.keyDown(row, { key: 'Delete' });
    expect(onDelete).toHaveBeenCalledWith({ kind: 'polygon', id: 'poly-1' } satisfies ShapeTarget);
    expect(windowKeydown).not.toHaveBeenCalled();

    window.removeEventListener('keydown', windowKeydown);
  });
});

describe('review action shortcuts vs annotation read-only', () => {
  it('keeps Space review available when annotation editing is read-only in review', () => {
    const { verifyAndNext, state } = setupShortcuts({
      lockedByOther: true,
      verifyBlocked: false,
    });
    const canvas = makeCanvas();

    fireEvent.keyDown(canvas, { key: 'w', code: 'KeyW' });
    expect(state.setTool).not.toHaveBeenCalled();

    fireEvent.keyDown(canvas, { key: ' ', code: 'Space' });
    expect(verifyAndNext).toHaveBeenCalledTimes(1);
  });

  it('blocks Space review when the review action itself is blocked', () => {
    const { verifyAndNext } = setupShortcuts({
      lockedByOther: true,
      verifyBlocked: true,
    });
    const canvas = makeCanvas();

    fireEvent.keyDown(canvas, { key: ' ', code: 'Space' });
    expect(verifyAndNext).not.toHaveBeenCalled();
  });
});

describe('Seg mask and zoom shortcuts', () => {
  it('toggles the Seg mask overlay with M on the canvas', () => {
    const { state } = setupShortcuts();
    const toggle = state.setShowMaskOverlay as unknown as ReturnType<typeof vi.fn>;
    const canvas = makeCanvas();

    fireEvent.keyDown(canvas, { key: 'm', code: 'KeyM' });

    expect(toggle).toHaveBeenCalledTimes(1);
    const updater = toggle.mock.calls[0][0] as (prev: boolean) => boolean;
    expect(updater(true)).toBe(false);
    expect(updater(false)).toBe(true);
  });

  it('ignores M outside Seg mode', () => {
    const { state } = setupShortcuts({ isSeg: false });
    const toggle = state.setShowMaskOverlay as unknown as ReturnType<typeof vi.fn>;
    const canvas = makeCanvas();

    fireEvent.keyDown(canvas, { key: 'm', code: 'KeyM' });

    expect(toggle).not.toHaveBeenCalled();
  });

  it.each([
    ['input', () => {
      const el = document.createElement('input');
      document.body.appendChild(el);
      return el;
    }],
    ['textarea', () => {
      const el = document.createElement('textarea');
      document.body.appendChild(el);
      return el;
    }],
    ['contenteditable', () => {
      const el = document.createElement('div');
      el.setAttribute('contenteditable', 'true');
      document.body.appendChild(el);
      return el;
    }],
    ['button', () => {
      const el = document.createElement('button');
      document.body.appendChild(el);
      return el;
    }],
  ])('does not toggle the mask with M while focused in a %s', (_name, makeTarget) => {
    const { state } = setupShortcuts();
    const toggle = state.setShowMaskOverlay as unknown as ReturnType<typeof vi.fn>;
    const target = makeTarget();

    fireEvent.keyDown(target, { key: 'm', code: 'KeyM' });

    expect(toggle).not.toHaveBeenCalled();
  });

  it.each([
    ['shortcuts modal', { shortcutsOpen: true }],
    ['classes modal', { classesModalOpen: true }],
    ['history drawer', { historyOpen: true }],
    ['conflict modal', { conflictModal: {} }],
    ['pending switch modal', { pendingSwitchId: 2 }],
  ])('does not toggle the mask with M while the %s is open', (_name, stateOverrides) => {
    const { state } = setupShortcuts({ stateOverrides });
    const toggle = state.setShowMaskOverlay as unknown as ReturnType<typeof vi.fn>;
    const canvas = makeCanvas();

    fireEvent.keyDown(canvas, { key: 'm', code: 'KeyM' });

    expect(toggle).not.toHaveBeenCalled();
  });

  it('keeps the +/- zoom shortcuts within the 25%-3200% range', () => {
    const { state } = setupShortcuts();
    const setZoom = state.setZoom as unknown as ReturnType<typeof vi.fn>;
    const canvas = makeCanvas();

    fireEvent.keyDown(canvas, { key: '+' });
    const zoomIn = setZoom.mock.calls[0][0] as (z: number) => number;
    expect(zoomIn(30)).toBe(32);
    expect(zoomIn(1)).toBe(1.2);

    fireEvent.keyDown(canvas, { key: '-' });
    const zoomOut = setZoom.mock.calls[1][0] as (z: number) => number;
    expect(zoomOut(0.3)).toBe(0.25);
    expect(zoomOut(1)).toBe(0.83);
  });
});
