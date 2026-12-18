// @vitest-environment jsdom
import { fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DatasetClassSpec, DatasetInfo } from '../../../../../api/types';
import type { LabelState, ShapeTarget } from '../../types';
import { AnnotationPanel } from '../AnnotationPanel';
import { LabelPickerPopover } from '../LabelPickerPopover';

const classes: DatasetClassSpec[] = [{ id: 0, name: 'cat', label: 'cat', color: [255, 0, 0, 255] }];

function renderPanel(overrides: {
  isSeg: boolean;
  draft: LabelState;
  shapesCount: number;
  onOpenShapePicker: (
    target: ShapeTarget,
    clientX: number,
    clientY: number,
    canEditActions: boolean,
  ) => void;
  lockedByOther?: boolean;
  autoSave?: boolean;
  onAutoSaveChange?: (checked: boolean) => void;
}) {
  const dataset = {
    id: 'ds1',
    classes,
    task_type: overrides.isSeg ? 'seg' : 'yolo',
  } as DatasetInfo;
  return render(
    <AnnotationPanel
      dataset={dataset}
      useDefaultLabel={true}
      onUseDefaultLabelChange={vi.fn()}
      defaultClass={0}
      onDefaultClassChange={vi.fn()}
      autoSave={overrides.autoSave ?? true}
      onAutoSaveChange={overrides.onAutoSaveChange ?? vi.fn()}
      onOpenClassesModal={vi.fn()}
      isSeg={overrides.isSeg}
      shapesCount={overrides.shapesCount}
      allHidden={false}
      draft={overrides.draft}
      imgRes={{ w: 640, h: 480 }}
      hiddenKeys={new Set()}
      lockedKeys={new Set()}
      selectedTarget={null}
      lockedByOther={overrides.lockedByOther ?? false}
      clsLabelOf={() => 'cat'}
      onToggleHideAll={vi.fn()}
      onToggleHidden={vi.fn()}
      onToggleLocked={vi.fn()}
      onSelectRow={vi.fn()}
      onOpenShapePicker={overrides.onOpenShapePicker}
      onDuplicate={vi.fn()}
      onDelete={vi.fn()}
    />,
  );
}

afterEach(() => {
  document.body.innerHTML = '';
});

describe('AnnotationPanel autosave control read-only state', () => {
  const emptyDraft: LabelState = { boxes: [], polygons: [], brush_masks: [] };

  it('disables the autosave checkbox and explains why in read-only mode', () => {
    const onAutoSaveChange = vi.fn();
    const { getByRole } = renderPanel({
      isSeg: false,
      draft: emptyDraft,
      shapesCount: 0,
      onOpenShapePicker: vi.fn(),
      lockedByOther: true,
      onAutoSaveChange,
    });
    const autoSave = getByRole('checkbox', { name: '自动保存' }) as HTMLInputElement;
    expect(autoSave.disabled).toBe(true);
    expect(autoSave.title).toBe('只读模式下不可修改自动保存设置');
    fireEvent.click(autoSave);
    expect(onAutoSaveChange).not.toHaveBeenCalled();
    expect(
      (getByRole('checkbox', { name: '默认标签' }) as HTMLInputElement).disabled,
    ).toBe(false);
  });

  it('keeps the autosave checkbox interactive when editable', () => {
    const onAutoSaveChange = vi.fn();
    const { getByRole } = renderPanel({
      isSeg: false,
      draft: emptyDraft,
      shapesCount: 0,
      onOpenShapePicker: vi.fn(),
      onAutoSaveChange,
    });
    const autoSave = getByRole('checkbox', { name: '自动保存' }) as HTMLInputElement;
    expect(autoSave.disabled).toBe(false);
    expect(autoSave.title).toBe('');
    fireEvent.click(autoSave);
    expect(onAutoSaveChange).toHaveBeenCalledWith(false);
  });
});

describe('AnnotationPanel existing-row double-click', () => {
  it('opens the picker for existing polygon and brush rows as existing (not new)', () => {
    const onOpenShapePicker = vi.fn();
    const draft: LabelState = {
      boxes: [],
      polygons: [{ id: 'poly-1', cls: 0, points: [[0.1, 0.1], [0.8, 0.1], [0.5, 0.8]] }],
      brush_masks: [{ id: 'brush-1', cls: 0, mask: { format: 'rle', width: 4, height: 1, data: 'AAID' } }],
    };
    const { getAllByRole, getByText } = renderPanel({
      isSeg: true,
      draft,
      shapesCount: 2,
      onOpenShapePicker,
    });
    const rows = getAllByRole('option');
    expect(rows).toHaveLength(2);
    // Row summary keeps the class label visible and moves type/count metadata below it.
    expect(getByText('#1 cat')).toBeTruthy();
    expect(getByText(/^多边形 · 3点/)).toBeTruthy();
    expect(getByText('#2 cat')).toBeTruthy();
    expect(getByText(/^画笔 · /)).toBeTruthy();

    fireEvent.doubleClick(rows[0]);
    expect(onOpenShapePicker).toHaveBeenLastCalledWith(
      { kind: 'polygon', id: 'poly-1' },
      expect.any(Number),
      expect.any(Number),
      true,
    );

    fireEvent.doubleClick(rows[1]);
    expect(onOpenShapePicker).toHaveBeenLastCalledWith(
      { kind: 'brush', id: 'brush-1' },
      expect.any(Number),
      expect.any(Number),
      true,
    );
    expect(onOpenShapePicker).toHaveBeenCalledTimes(2);
  });

  it('opens the picker for existing box rows as existing and ignores child-target double-clicks', () => {
    const onOpenShapePicker = vi.fn();
    const draft: LabelState = {
      boxes: [{ cls: 0, cx: 0.5, cy: 0.5, w: 0.2, h: 0.2 }],
      polygons: [],
      brush_masks: [],
    };
    const { getByRole, getByText } = renderPanel({
      isSeg: false,
      draft,
      shapesCount: 1,
      onOpenShapePicker,
    });
    const row = getByRole('option');

    // Double-click landing on a child span must not open the picker.
    fireEvent.doubleClick(getByText('#1 cat'));
    expect(onOpenShapePicker).not.toHaveBeenCalled();

    fireEvent.doubleClick(row);
    expect(onOpenShapePicker).toHaveBeenCalledTimes(1);
    expect(onOpenShapePicker).toHaveBeenLastCalledWith(
      { kind: 'box', idx: 0 },
      expect.any(Number),
      expect.any(Number),
      true,
    );
  });

  it('enables copy/delete picker actions for existing-row double-clicks', () => {
    const onOpenShapePicker = vi.fn();
    const draft: LabelState = {
      boxes: [{ cls: 0, cx: 0.5, cy: 0.5, w: 0.2, h: 0.2 }],
      polygons: [],
      brush_masks: [],
    };
    const { getByRole } = renderPanel({
      isSeg: false,
      draft,
      shapesCount: 1,
      onOpenShapePicker,
    });
    fireEvent.doubleClick(getByRole('option'));

    const canEditActions = onOpenShapePicker.mock.calls[0][3] as boolean;
    expect(canEditActions).toBe(true);
    const dataset = { id: 'ds1', classes, task_type: 'yolo' } as DatasetInfo;
    const picker = render(
      <LabelPickerPopover
        dataset={dataset}
        isSeg={false}
        draft={draft}
        labelPicker={{
          target: { kind: 'box', idx: 0 },
          x: 0,
          y: 0,
          isNew: false,
          canEditActions,
        }}
        pickerInput=""
        onPickerInputChange={vi.fn()}
        pickerInputRef={{ current: null }}
        updateClassesPending={false}
        defaultClass={0}
        createOrFindClass={async () => null}
        assignShapeClass={vi.fn()}
        cancelNewPicker={vi.fn()}
        duplicateShape={vi.fn()}
        deleteShape={vi.fn()}
        notify={vi.fn()}
      />,
    );
    expect(picker.getByText('复制标注')).toBeTruthy();
    expect(picker.getByText('删除标注')).toBeTruthy();
  });
});
