// @vitest-environment jsdom
import { fireEvent, render, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DatasetInfo, DatasetClassSpec } from '../../../../../api/types';
import type { WorkbenchState } from '../../session';
import { useKeyboardShortcuts } from '../useKeyboardShortcuts';
import { AnnotationPanel } from '../../ui/AnnotationPanel';
import type { LabelState, ShapeTarget } from '../../types';

function makeShortcutState(): Parameters<typeof useKeyboardShortcuts>[0]['state'] {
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
  };
  return state as unknown as Parameters<typeof useKeyboardShortcuts>[0]['state'];
}

function setupShortcuts() {
  const verifyAndNext = vi.fn(() => Promise.resolve());
  const deleteShape = vi.fn();
  const state = makeShortcutState();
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
      isSeg: true,
      lockedByOther: false,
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
  return { verifyAndNext, deleteShape };
}

afterEach(() => {
  document.body.innerHTML = '';
});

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
