import type { RefObject } from 'react';
import { AppIcon } from '../../../../components/Icon';
import type { DatasetInfo } from '../../../../api/types';
import { getClassColor } from '../../labelHelpers';
import type { LabelPickerState, LabelState, ShapeTarget } from '../types';

export function LabelPickerPopover({
  dataset,
  isSeg,
  draft,
  labelPicker,
  pickerInput,
  onPickerInputChange,
  pickerInputRef,
  updateClassesPending,
  defaultClass,
  createOrFindClass,
  assignShapeClass,
  cancelNewPicker,
  duplicateShape,
  deleteShape,
  notify,
}: {
  dataset: DatasetInfo | undefined;
  isSeg: boolean;
  draft: LabelState;
  labelPicker: LabelPickerState | null;
  pickerInput: string;
  onPickerInputChange: (value: string) => void;
  pickerInputRef: RefObject<HTMLInputElement | null>;
  updateClassesPending: boolean;
  defaultClass: number;
  createOrFindClass: (rawLabel: string) => Promise<number | null>;
  assignShapeClass: (target: ShapeTarget, clsId: number, replacePrev?: boolean) => void;
  cancelNewPicker: () => void;
  duplicateShape: (target: ShapeTarget) => void;
  deleteShape: (target: ShapeTarget) => void;
  notify: (msg: string) => void;
}) {
  if (!labelPicker || !dataset) return null;

  const target = labelPicker.target;
  const currentClass =
    target.kind === 'box'
      ? draft.boxes[target.idx]?.cls
      : target.kind === 'polygon'
        ? draft.polygons.find((p) => p.id === target.id)?.cls
        : draft.brush_masks.find((b) => b.id === target.id)?.cls;

  const q = pickerInput.trim().toLowerCase();
  const filteredClasses = q
    ? dataset.classes.filter(
        (c) =>
          (c.label || '').toLowerCase().includes(q) ||
          (c.name || '').toLowerCase().includes(q) ||
          String(c.id) === q,
      )
    : dataset.classes;
  const exactMatch =
    q.length > 0 &&
    dataset.classes.some(
      (c) => (c.label || '').trim().toLowerCase() === q || (c.name || '').trim().toLowerCase() === q,
    );
  const confirmPickerInput = async () => {
    const raw = pickerInput.trim();
    if (raw) {
      try {
        const cid = await createOrFindClass(raw);
        if (cid !== null) assignShapeClass(target, cid, true);
      } catch (err) {
        notify(err instanceof Error && err.message ? `标签操作失败：${err.message}` : '标签操作失败');
      }
      return;
    }
    if (filteredClasses.length > 0) {
      assignShapeClass(target, filteredClasses[0].id, true);
    } else {
      assignShapeClass(target, defaultClass, true);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) cancelNewPicker();
      }}
    >
      <div
        className="mp-popover-menu fixed z-50 w-[248px]"
        style={{ left: labelPicker.x, top: labelPicker.y }}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="px-2.5 py-1.5 text-[12px] font-semibold text-[var(--ink-muted)] flex items-center justify-between">
          <span>{labelPicker.isNew ? '选择标签 (按 1-9)' : '修改标签'}</span>
          <button
            type="button"
            className="text-[var(--text-2)] hover:text-[var(--text)] cursor-pointer"
            onClick={cancelNewPicker}
            aria-label="关闭"
          >
            <AppIcon name="x" />
          </button>
        </div>

        <div className="px-1.5 pb-2">
          <input
            ref={pickerInputRef}
            type="text"
            className="mp-input w-full h-8 text-[13px]"
            placeholder="输入新标签或筛选，回车确认"
            value={pickerInput}
            onChange={(e) => onPickerInputChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                void confirmPickerInput();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                cancelNewPicker();
              }
            }}
          />
        </div>

        {pickerInput.trim() && !exactMatch && (
          <button
            type="button"
            disabled={updateClassesPending}
            onClick={() => void confirmPickerInput()}
            className="flex items-center gap-1.5 w-full px-2.5 py-2 mb-1 rounded-[8px] text-[13px] font-medium text-[var(--accent-text)] bg-[var(--accent-soft)] text-left cursor-pointer"
          >
            <AppIcon name="add" color="var(--accent-text)" />
            <span className="truncate">新建标签「{pickerInput.trim()}」并应用</span>
          </button>
        )}

        <div className="flex flex-col gap-0.5 max-h-[190px] overflow-y-auto">
          {filteredClasses.map((c) => {
            const origIdx = dataset.classes.indexOf(c);
            const col = getClassColor(c.id, dataset.classes);
            const isSel = currentClass === c.id;
            return (
              <button
                key={c.id}
                type="button"
                onClick={() => assignShapeClass(target, c.id, true)}
                className={`flex items-center justify-between gap-2 w-full px-2.5 py-2 rounded-[8px] text-[13px] text-left cursor-pointer ${
                  isSel ? 'bg-[var(--surface-2)] font-medium text-[var(--text)]' : 'text-[var(--text)] hover:bg-[var(--surface-2)]'
                }`}
              >
                <span className="inline-flex items-center gap-2 truncate">
                  <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ background: col.tagBg }} />
                  <span className="truncate">{c.label || c.name}</span>
                </span>
                <span className="mono text-[11px] text-[var(--ink-muted)] shrink-0">
                  {origIdx >= 0 && origIdx < 9 ? origIdx + 1 : ''}
                </span>
              </button>
            );
          })}
        </div>

        {labelPicker.canEditActions && (
          <div className="mt-1.5 pt-1.5 border-t border-[var(--line)] flex flex-col gap-0.5">
            <button
              type="button"
              onClick={() => duplicateShape(target)}
              className="flex items-center gap-2 w-full px-2.5 py-1.5 rounded-[8px] text-[13px] text-[var(--text)] hover:bg-[var(--surface-2)] cursor-pointer"
            >
              <AppIcon name="copy" />
              <span>复制标注</span>
            </button>
            <button
              type="button"
              onClick={() => deleteShape(target)}
              className="flex items-center gap-2 w-full px-2.5 py-1.5 rounded-[8px] text-[13px] text-[var(--danger-text)] hover:bg-[var(--danger-soft)] cursor-pointer"
            >
              <AppIcon name="trash" />
              <span>删除标注</span>
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
