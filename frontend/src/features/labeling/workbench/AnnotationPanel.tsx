import { AppIcon } from '../../../components/Icon';
import { Select } from '../../../components/Select';
import type { DatasetInfo } from '../../../api/types';
import { getClassColor } from '../labelHelpers';
import type { LabelState } from './types';

export function AnnotationPanel({
  dataset,
  useDefaultLabel,
  onUseDefaultLabelChange,
  defaultClass,
  onDefaultClassChange,
  autoSave,
  onAutoSaveChange,
  onOpenClassesModal,
  isSeg,
  shapesCount,
  allHidden,
  draft,
  hiddenSet,
  selectedIdx,
  lockedByOther,
  clsLabelOf,
  onToggleHideAll,
  onToggleHidden,
  onSelectRow,
  onOpenShapePicker,
  onDuplicate,
  onDelete,
}: {
  dataset: DatasetInfo | undefined;
  useDefaultLabel: boolean;
  onUseDefaultLabelChange: (checked: boolean) => void;
  defaultClass: number;
  onDefaultClassChange: (clsId: number) => void;
  autoSave: boolean;
  onAutoSaveChange: (checked: boolean) => void;
  onOpenClassesModal: () => void;
  isSeg: boolean;
  shapesCount: number;
  allHidden: boolean;
  draft: LabelState;
  hiddenSet: Set<number>;
  selectedIdx: number | null;
  lockedByOther: boolean;
  clsLabelOf: (id: number) => string;
  onToggleHideAll: () => void;
  onToggleHidden: (idx: number) => void;
  onSelectRow: (idx: number) => void;
  onOpenShapePicker: (idx: number, clientX: number, clientY: number, canEditActions: boolean) => void;
  onDuplicate: (idx: number) => void;
  onDelete: (idx: number) => void;
}) {
  return (
    <div className="flex-1 min-h-0 flex flex-col overflow-y-auto border-b border-[var(--border)]">
      <div className="p-3 border-b border-[var(--border)] space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <label className="inline-flex items-center gap-1.5 text-[13px] text-[var(--text)] cursor-pointer shrink-0">
            <input
              type="checkbox"
              className="accent-[var(--accent-solid)]"
              checked={useDefaultLabel}
              onChange={(e) => onUseDefaultLabelChange(e.target.checked)}
            />
            <span>默认标签</span>
          </label>

          {dataset && (
            <div className="flex items-center gap-1.5 flex-1 min-w-0">
              <Select
                className="h-8 text-[13px] flex-1 min-w-0"
                value={String(defaultClass)}
                onChange={(v) => onDefaultClassChange(Number(v))}
                ariaLabel="默认标注类别"
                options={dataset.classes.map((c, idx) => ({
                  value: String(c.id),
                  label: `${idx + 1}. ${c.label || c.name}`,
                }))}
              />
              <button
                type="button"
                className="mp-btn h-8 w-8 px-0 shrink-0"
                title="添加或编辑标签类别"
                aria-label="管理标签"
                onClick={onOpenClassesModal}
              >
                <AppIcon name="add" />
              </button>
            </div>
          )}
        </div>

        <div className="flex items-center justify-between gap-2">
          <label className="inline-flex items-center gap-1.5 text-[13px] text-[var(--text)] cursor-pointer">
            <input
              type="checkbox"
              className="accent-[var(--accent-solid)]"
              checked={autoSave}
              onChange={(e) => onAutoSaveChange(e.target.checked)}
            />
            <span>自动保存</span>
          </label>
          <span className="text-[12px] text-[var(--text-3)]">
            {autoSave ? '离开当前图自动保存' : '手动 Ctrl+S'}
          </span>
        </div>
      </div>

      <div className="px-3 py-2 border-b border-[var(--border)] flex items-center justify-between">
        <span className="text-[13px] font-medium text-[var(--text)]">标注列表 ({shapesCount})</span>
        {shapesCount > 0 && (
          <button
            type="button"
            className="text-[12px] text-[var(--text-2)] hover:text-[var(--text)] cursor-pointer"
            onClick={onToggleHideAll}
          >
            {allHidden ? '全部显示' : '全部隐藏'}
          </button>
        )}
      </div>

      <div className="flex-1 overflow-y-auto p-2 space-y-1">
        {shapesCount === 0 ? (
          <div className="py-8 text-center text-[13px] text-[var(--ink-muted)]">
            {isSeg ? '在画布单击即可描绘多边形区域' : '在画布拖拽即可绘制目标框'}
          </div>
        ) : isSeg ? (
          draft.polygons.map((p, i) => {
            const col = getClassColor(p.cls);
            const isHidden = hiddenSet.has(i);
            const isSel = selectedIdx === i;
            return (
              <div
                key={i}
                data-active={isSel ? 'true' : undefined}
                onClick={() => onSelectRow(i)}
                onDoubleClick={(e) => {
                  if (lockedByOther) return;
                  onOpenShapePicker(i, e.clientX, e.clientY, true);
                }}
                className={`intent-host flex items-center justify-between gap-2 px-2.5 py-2 rounded-[8px] text-[13px] cursor-pointer ${
                  isSel ? 'bg-[var(--accent-soft)] text-[var(--accent-text)]' : 'hover:bg-[var(--surface)]'
                } ${isHidden ? 'opacity-45' : ''}`}
              >
                <div className="flex items-center gap-2 min-w-0">
                  <button
                    type="button"
                    className="text-[var(--text-2)] hover:text-[var(--text)] cursor-pointer shrink-0"
                    title={isHidden ? '显示' : '隐藏'}
                    onClick={(e) => {
                      e.stopPropagation();
                      onToggleHidden(i);
                    }}
                  >
                    <AppIcon name={isHidden ? 'eyeOff' : 'eye'} />
                  </button>
                  <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ background: col.tagBg }} />
                  <span className="truncate font-medium">
                    #{i + 1} {clsLabelOf(p.cls)} ({p.points.length}点)
                  </span>
                </div>

                <div className="intent-actions flex items-center gap-0.5 shrink-0">
                  <button
                    type="button"
                    disabled={lockedByOther}
                    className="p-1 text-[var(--text-2)] hover:text-[var(--text)] cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed"
                    title={lockedByOther ? '只读模式，请先接管编辑权' : '修改标签'}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (lockedByOther) return;
                      onOpenShapePicker(i, e.clientX, e.clientY, false);
                    }}
                  >
                    <AppIcon name="pen" />
                  </button>
                  <button
                    type="button"
                    disabled={lockedByOther}
                    className="p-1 text-[var(--text-2)] hover:text-[var(--text)] cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed"
                    title={lockedByOther ? '只读模式，请先接管编辑权' : '复制'}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (lockedByOther) return;
                      onDuplicate(i);
                    }}
                  >
                    <AppIcon name="copy" />
                  </button>
                  <button
                    type="button"
                    disabled={lockedByOther}
                    className="p-1 text-[var(--danger)] cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed"
                    title={lockedByOther ? '只读模式，请先接管编辑权' : '删除'}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (lockedByOther) return;
                      onDelete(i);
                    }}
                  >
                    <AppIcon name="trash" />
                  </button>
                </div>
              </div>
            );
          })
        ) : (
          draft.boxes.map((b, i) => {
            const col = getClassColor(b.cls);
            const isHidden = hiddenSet.has(i);
            const isSel = selectedIdx === i;
            return (
              <div
                key={i}
                data-active={isSel ? 'true' : undefined}
                onClick={() => onSelectRow(i)}
                onDoubleClick={(e) => {
                  if (lockedByOther) return;
                  onOpenShapePicker(i, e.clientX, e.clientY, true);
                }}
                className={`intent-host flex items-center justify-between gap-2 px-2.5 py-2 rounded-[8px] text-[13px] cursor-pointer ${
                  isSel ? 'bg-[var(--accent-soft)] text-[var(--accent-text)]' : 'hover:bg-[var(--surface)]'
                } ${isHidden ? 'opacity-45' : ''}`}
              >
                <div className="flex items-center gap-2 min-w-0">
                  <button
                    type="button"
                    className="text-[var(--text-2)] hover:text-[var(--text)] cursor-pointer shrink-0"
                    title={isHidden ? '显示' : '隐藏'}
                    onClick={(e) => {
                      e.stopPropagation();
                      onToggleHidden(i);
                    }}
                  >
                    <AppIcon name={isHidden ? 'eyeOff' : 'eye'} />
                  </button>
                  <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ background: col.tagBg }} />
                  <span className="truncate font-medium">
                    #{i + 1} {clsLabelOf(b.cls)}
                    {b.conf !== undefined ? ` ${(b.conf * 100).toFixed(0)}%` : ''}
                  </span>
                </div>

                <div className="intent-actions flex items-center gap-0.5 shrink-0">
                  <button
                    type="button"
                    disabled={lockedByOther}
                    className="p-1 text-[var(--text-2)] hover:text-[var(--text)] cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed"
                    title={lockedByOther ? '只读模式，请先接管编辑权' : '修改标签'}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (lockedByOther) return;
                      onOpenShapePicker(i, e.clientX, e.clientY, false);
                    }}
                  >
                    <AppIcon name="pen" />
                  </button>
                  <button
                    type="button"
                    disabled={lockedByOther}
                    className="p-1 text-[var(--text-2)] hover:text-[var(--text)] cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed"
                    title={lockedByOther ? '只读模式，请先接管编辑权' : '复制'}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (lockedByOther) return;
                      onDuplicate(i);
                    }}
                  >
                    <AppIcon name="copy" />
                  </button>
                  <button
                    type="button"
                    disabled={lockedByOther}
                    className="p-1 text-[var(--danger)] cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed"
                    title={lockedByOther ? '只读模式，请先接管编辑权' : '删除'}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (lockedByOther) return;
                      onDelete(i);
                    }}
                  >
                    <AppIcon name="trash" />
                  </button>
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
